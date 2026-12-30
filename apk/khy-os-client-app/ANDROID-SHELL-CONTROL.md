# Android Shell 2000 管控模块（android_shell_control）

> 落点：`android/app/src/main/java/com/khyos/khy_os_client/mgmt/`
> 工具入口：`Tools.java` 的 `android_shell_control`
> 设计日期：2026-12-24
> 前置约束：不 root、不引入 Shizuku / Dhizuku；**唯一特权来源是自带的 uid 2000 shell sidecar**。

## 1. 架构位置与特权抽象

```
agent / PC / HTTP bridge / Amoo loop
        │  tool: android_shell_control (action + args)
        ▼
Tools.dispatch ──▶ AndroidShellControl.dispatch(JSONObject)
                        │ 组装真实依赖
                        ├─ SidecarShellExecutor ──▶ ShellSidecarClient（uid 2000，唯一特权面）
                        ├─ AndroidDeviceOwnerBridge ─▶ DevicePolicyManager（可选增强层）
                        ├─ SettingsJournal(FileStore) ─▶ app 私有 filesDir/android_shell_control/journal.json
                        └─ LocalFileReader.FileReader ─▶ app 进程读取私有 APK（分块上传用）
                        ▼
                  ShellControlEngine（纯 Java，可裸 JVM 单测）
                        │
                        ├─ 命令拼装 / 校验 / 引号（ShellText）
                        ├─ pm 输出解析（PmResultParser）
                        ├─ 能力探测（CapabilityProbe）
                        └─ UserRestrictionPolicy（别名 → UserManager 限制 key）
```

### 1.1 为什么单独包 `mgmt/`

- `ShellControlEngine` 只依赖四个接口（`ShellExecutor`、`DeviceOwnerBridge`、`SettingsJournal.Store`、`LocalFileReader`），不 import `android.*`。
- 手机端真实实现集中在 `AndroidShellControl` / `SidecarShellExecutor` / `AndroidDeviceOwnerBridge`，以及 `KhyDeviceAdminReceiver`（Device Admin Receiver）。
- 这样所有命令序列、错误码、冲突分类、原值还原都能在裸 JVM 单测里跑；不在测试里假装有手机。

### 1.2 Shell 2000 通道

- `ShellExecutor.exec(cmd, timeoutSec)` / `execWithInput(cmd, stdin, timeoutSec)` 是**唯一**命令入口。
- 默认实现 `SidecarShellExecutor`：
  - 检查 `ElevationState.isEnabled(ctx)`（提权开关是用户意图门；默认关）；
  - 调 `ShellSidecarClient.exec` / `execWithInput`（现有 uid 2000 sidecar，8897 回环端口）；
  - sidecar 不可用时返回 `available=false, error_code=needs_shell`，**绝不回落到 App uid**——`pm/settings/appops/dpm` 以 App uid 执行会失败或退出 0 却什么都不做。
- sidecar 超时协议上限 120 秒（`ShellSidecarProtocol.MAX_TIMEOUT_SEC`）；超时如实回 `*_timeout` 且清理暂存文件，不假装成功。
- `ShellCommandPolicy` / `LoopModes` 的命令串白名单不覆盖本模块：本模块收的是**结构化字段**（包名、权限名、设置项、appops、限制 key、APK 路径），每个字段先校验再 POSIX 单引号转义，不接收任意命令串。`install_apk` 的 `pm install` 等命令由引擎拼装，用户可控部分只作为引号包裹的参数。

### 1.3 状态机：Device Owner 激活前后

`probe_capabilities` 会输出 `mode`；`capabilities_snapshot` 每次附带当前模式（轻量快照）。

```
unavailable
   │ 打开提权开关 + 配对/拉起 sidecar（elevate op=on/raise，或 App 引导页）
   ▼
shell_only  ── install_apk/install_split/uninstall_package/settings/appops/pm revoke|grant/package state 可用
   │ activate_device_owner（dpm set-device-owner 成功）
   ▼
shell_and_device_owner
   │ 重启后 sidecar 消失（Device Owner 持久化在系统里，DPM 调用不依赖 shell）
   ▼
device_owner_only ── set_user_restriction / list_user_restrictions 仍可用；shell 类动作回 needs_shell
   │ 再次拉起 sidecar
   ▼
shell_and_device_owner
```

`mode` 取值固定四个：`unavailable`、`shell_only`、`shell_and_device_owner`、`device_owner_only`。
状态判定是现读的：

- shell 层：`id` 输出含 `uid=2000`；
- Device Owner：`DevicePolicyManager.isDeviceOwnerApp(package)`，辅以 shell 侧 `dpm list-owners` / `dumpsys device_policy` 预检。

降级语义（`degraded_from`）：

| 失败/降级 | `error_code` | `degraded_from` | 行为 |
|---|---|---|---|
| 提权开关关 / sidecar 不在 | `needs_shell` | `shell_2000` | 拒绝执行，不落 App uid |
| 用户限制但未激活 Device Owner | `device_owner_required` | `device_owner` | 拒绝，给 `activate_device_owner` 引导；绝不用 settings 伪装 |
| 设备 pm 无 install-create/write/commit | `install_session_unsupported` | `pm_install_session` | 多 APK 不可用，明确提示改用单 APK |
| dpm 成功但 DPM 复核未通过 | `device_owner_unverified` | `device_owner` | 不宣称已生效 |
| SELinux 拒绝 | `selinux_denied` | 视动作 | 明确说 selinux 限制不可用，不重试、不建议 root |

## 2. 能力探测矩阵（`action=probe_capabilities`）

实现：`CapabilityProbe.probe(shell, owner, probeId)`；每一行输出 `{available, reason, error_code}`。探测本身无持久副作用（随机 key 会删除；appops 探测只动本应用的 `VIBRATE` 并还原）。

| 能力 key | 探测命令 | 成功判据 | 失败/降级 |
|---|---|---|---|
| `shell_2000` | `id` | 输出含 `uid=2000` | 整个 shell 类动作回 `needs_shell`；Device Owner 动作仍可读 App 侧状态 |
| `selinux` | `getenforce; cat /proc/self/attr/current` | 解析 mode + context | 记录当前域限制；遇到 `avc: denied` 一律回 `selinux_denied` |
| `tmp_writable` | `printf khy-probe > /data/local/tmp/.khy-probe-<id> && cat ... && rm -f ...` | 读到 `khy-probe` | 无暂存能力时单/多 APK 安装不可用，明确失败原因 |
| `pm_install` | `pm path android` + `pm help 2>&1`（空则试 `pm`） | help 含 `install` | 提示用测试 APK 验证或检查 `pm` 可用性 |
| `pm_install_session` | 同一份 help | 同时含 `install-create` / `install-write` / `install-commit` | `install_split` 回 `install_session_unsupported` + `degraded_from=pm_install_session` |
| `pm_permission` | help | 同时含 `grant` / `revoke` | 权限变更可能不可用，执行时回 pm 解析错误 |
| `pm_package_state` | help | 含 `disable-user` / `hide` / `suspend` 任一（并分别给布尔） | 不支持的子命令执行时回 `pm_subcommand_unavailable` |
| `settings_get` / `settings_put` | `settings put global khy_probe_<id> 1` → `get` → `delete` | put 成功且回读 `1`；`cleanup_ok` 检验 delete | 失败记录 `error_code`（`selinux_denied` / `settings_put_failed` / `settings_probe_readback_mismatch`） |
| `appops_set` | 先 `appops get <自己包名> VIBRATE`，切到相反模式并回读，再还原原模式 | 切换回读一致且还原成功 | 记录 `original_mode`、`restored`、失败 `error_code` |
| `dpm_set_device_owner` | `dpm list-owners`（不支持则 `dumpsys device_policy`）+ `dumpsys account` + `pm list users` + OEM `getprop` | 无既有 owner/账户/额外用户；或已是本应用 owner | 输出 `blockers[]`、`existing_owner`、`accounts`、`users`、`oem`、`miui_security_hint`；`available=false` 并给出原因 |

探测输出是机器可读 JSON，字段直接挂在 `capabilities_snapshot` 根上（`shell_2000`、`tmp_writable`、`pm_install`、`pm_install_session`、`pm_permission`、`pm_package_state`、`settings_put`、`settings_get`、`appops_set`、`dpm_set_device_owner`、`selinux`、`mode`、`device_owner`、`probed_at`）。

## 3. 静默安装与卸载

### 3.1 单 APK（`install_apk`）

1. 参数：`path`（绝对 `.apk`，禁 `..`）、`replace`（默认 true）、`downgrade`（默认 true）、`timeout`（15–120s，默认 120）。
2. 暂存到 `/data/local/tmp/khy-install-<token>-<uuid>.apk`：
   - 源在 shell 可直接读的根（`/sdcard/`、`/storage/emulated/0/`、`/storage/self/primary/`、`/data/local/tmp/`）：`cp -- '<src>' '<staged>'`，再 `stat -c %s` 验证大小 > 0。
   - 源在 app 私有目录（`/data/user/0/<包>/...`）或 shell 读不到：由 App 进程按 1 MiB 分块读取，base64 后通过 `EXEC_IN` 送到 sidecar 的 `base64 -d >> '<staged>'` 追加，最后 `stat -c %s` 比对本地字节数。shell 不直接读 app 私有路径。
3. 安装：`pm install -r -d '<staged>'`（被 `dpm`/`pm` 原样执行的路径永远在 `/data/local/tmp`）。
4. 无论成功失败 `finally` 都 `rm -f '<staged>'`（`staged_cleaned` 字段回报）。
5. 结果解析：同时看退出码、stdout、stderr；`Failure [INSTALL_FAILED_*]` 即使退出码 0 也判失败。
6. 超时：`install_timeout`，不假装成功；暂存清理仍会执行。

错误码映射（`PmResultParser.classifyInstallCode`，全部带中文说明 + 原始码）：

| pm 码 | `error_code` | 中文要点 |
|---|---|---|
| `INSTALL_FAILED_ALREADY_EXISTS` | `install_already_exists` | 加 `replace=true` 或先卸载 |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | `install_update_incompatible` | 签名不一致，先卸载或同签名重打 |
| `INSTALL_FAILED_VERSION_DOWNGRADE` | `install_version_downgrade` | `downgrade=true` 或先卸载 |
| `INSTALL_FAILED_INSUFFICIENT_STORAGE` | `install_insufficient_storage` | 存储空间不足 |
| `INSTALL_FAILED_NO_MATCHING_ABIS` / `CPU_ABI_INCOMPATIBLE` | `install_abi_incompatible` | ABI 不兼容 |
| `INSTALL_FAILED_OLDER_SDK` / `NEWER_SDK` | `install_sdk_incompatible` | minSdk/targetSdk 不兼容 |
| `INSTALL_FAILED_INVALID_APK` / `INVALID_URI` / `BAD_SIGNATURE` | `install_invalid_apk` | 包损坏或签名损坏 |
| `INSTALL_PARSE_FAILED_*` | `install_parse_failed` | 解析失败，重打包/重下载 |
| `INSTALL_FAILED_USER_RESTRICTED` / `ABORTED` | `install_user_restricted` | 未知来源/MIUI/HyperOS 安装校验/设备策略限制，给操作指引 |
| `INSTALL_FAILED_CONFLICTING_PROVIDER` / `DUPLICATE_PERMISSION` | `install_conflict` | provider/权限冲突 |
| `INSTALL_FAILED_DUPLICATE_PACKAGE` / `BLOCKED_BY_BASE_APK` | `install_duplicate_package` | 包冲突 |
| `INSTALL_FAILED_TEST_ONLY` | `install_test_only` | 仅测试包被拒 |
| `INSTALL_FAILED_MISSING_SHARED_LIBRARY` / `SHARED_USER_INCOMPATIBLE` | `install_shared_user_incompatible` | 共享库/共享 UID 不兼容 |
| `INSTALL_FAILED_CONTAINER_ERROR` / `MEDIA_UNAVAILABLE` / `INVALID_INSTALL_LOCATION` | `install_storage_error` | 安装位置不可用 |
| `INSTALL_FAILED_VERIFICATION_FAILURE` / `TIMEOUT` | `install_verification_failed` | 安装校验失败/超时 |
| `INSTALL_FAILED_DEXOPT` / `INTERNAL_ERROR` / `PACKAGE_CHANGED` / `REPLACE_COULDNT_DELETE` | `install_internal_error` | 系统内部错误，卸载旧版重试 |
| 未知 `INSTALL_FAILED_*` | `install_failed_<suffix>` | 保留原始码，不吞掉 |
| `avc: denied` | `selinux_denied` | SELinux shell 域不可执行，不重试、不建议 root |
| Permission Denial / SecurityException | `permission_denied` | 权限不足，检查 sidecar |

### 3.2 多 APK / split（`install_split`）

1. 参数：`paths[]`（1–32 个绝对 `.apk`；兼容单 `path`）、`replace`、`downgrade`、`timeout`。
2. 逐个按 3.1 的暂存规则落到 `/data/local/tmp/khy-split-<token>-<uuid>-<i>.apk`；split 名取原文件名净化后（保证 `.apk` 后缀并去重），没有合法名则 `split-<i>.apk`。
3. 建会话：`pm install-create -r -d`。若设备报 `Unknown option`/`usage`，退一次 `pm install-create`（无 flag）；仍不支持则 `install_session_unsupported`，清理暂存并明确提示只能用 `install_apk`。
4. 解析 session id：优先 `[123456]`，否则 `session ... 123456`。
5. 逐个写入：`pm install-write -S <size> <sessionId> '<splitName>' - < '<staged>'`（通过 stdin 重定向喂给 pm，避免把 app 私有路径交给 pm；同时避免 `pm install-multiple` 在设备 shell 上不存在的问题）。
6. 全部成功：`pm install-commit <sessionId>`；失败/写失败均调用 `pm install-abandon <sessionId>`（`session_abandoned` 回报）。
7. 无论成功失败清理全部暂存文件；失败在 `writes[]` 里逐 split 标记。
8. `pm install-write` 失败文本中的 `INSTALL_FAILED_*` 也走同一套 `parseInstall` 错误码映射（例如存储不足 → `install_insufficient_storage`）。

### 3.3 卸载（`uninstall_package`）

- `pm uninstall [--user 0] [-k] '<package>'`；默认 `user=0`，`user=-1` 不传 `--user`，`keep_data=true` 加 `-k`。
- 解析 `DELETE_FAILED_*`：`uninstall_blocked_by_device_policy` / `uninstall_owner_blocked` / `uninstall_internal_error`；`Unknown package` → `package_not_installed`；SELinux/权限拒绝同上。

## 4. Device Owner 激活（`activate_device_owner`）

激活组件：`com.khyos.khy_os_client/com.khyos.khy_os_client.mgmt.KhyDeviceAdminReceiver`（manifest 已声明 receiver + `res/xml/device_admin_khy.xml`）。

流程：

1. 若 `DevicePolicyManager.isDeviceOwnerApp` 已为真：幂等成功（`already_owner=true`），即便 shell 不在也直接成功（激活是持久化的）。
2. 检查 shell 2000（`id` 含 `uid=2000`），否则 `needs_shell` + `degraded_from=shell_2000`。
3. 预检 `CapabilityProbe.preflightDeviceOwner`：
   - 既有 owner：`dpm list-owners`，不支持时回退 `dumpsys device_policy`；解析 `Device Owner:` / `Profile Owner:` 的 `ComponentInfo{...}` 或 `pkg/Class`；若已有其他所有者，**硬拒绝** `device_owner_conflict` / `profile_owner_conflict`，不调 dpm；
   - 账户：`dumpsys account` 解析 `Accounts: N` 与 `Account {name=..., type=...}`；有账户记 `accounts_conflict`；命令不可解析记 warning `accounts_unknown`；
   - 多用户：`pm list users` 解析 `UserInfo{id:name:flags}`；任何 `id != 0`（工作资料、私密空间、应用分身、第二用户）记 `users_conflict`；
   - OEM：一次 `getprop` 组合读 `ro.miui.ui.version.name`、`ro.mi.os.version.name`、`ro.product.manufacturer/brand/model`、`ro.build.version.release/sdk`，判 `hyperos` / `miui` / `miui_family` / `other`，并在小米系给 `miui_security_hint`。
4. `auto_bypass`（默认 true）：
   - 账户/用户冲突时仍允许**非破坏性**试跑一次 `dpm set-device-owner '<component>'`，看 OEM 是否接受；**绝不删除账户/用户/应用**；
   - 若 `auto_bypass=false`：直接返回结构化冲突错误，不调 dpm；
   - 已有其他 owner 不触发试跑。
5. 执行 `dpm set-device-owner '<component>'`（plain 形式；不依赖 Shizuku）。
6. 成功判定：退出码 0、输出无 Failure/Error/Exception，出现 Success/Device owner set/set to 之类回执，且尽量用 `DevicePolicyManager.isDeviceOwnerApp` + shell 侧 owner 复核（`verified`）。
7. 失败分类：

| 现象 | `error_code` | 说明与 `guidance` 要点 |
|---|---|---|
| 输出含 `MANAGE_DEVICE_ADMINS` 或 `SecurityException` + permission/admin | `oem_manage_device_admins_denied` | MIUI/HyperOS：开发者选项打开「USB 调试（安全设置）」+ 保持「USB 调试」；选项不可用说明该路径不可用；降级纯 shell 2000；不装 Shizuku/Dhizuku、不 root |
| 输出含 account 或预检 `accounts_conflict` | `accounts_conflict` | 设置 → 账户删除全部账户（含工作资料/私密空间/应用分身）；重启再试；不要删/冻结系统关键应用硬绕；失败后降级纯 shell 2000 |
| 预检 `users_conflict` | `users_conflict` | 移除多用户/工作资料/私密空间/应用分身，仅留 user 0 |
| 已有 owner / Profile Owner | `device_owner_conflict` / `profile_owner_conflict` | 同机只能一个 Device Owner；先移除现有管理应用/管理员权限 |
| `unknown command` / 找不到 service | `dpm_unavailable` | 设备无可用 dpm，无法激活，降级纯 shell 2000 |
| `Unknown admin` / 组件找不到 | `admin_component_invalid` | 确认 APK 含 `KhyDeviceAdminReceiver` 与 manifest/xml 声明 |
| 输出含 provision | `device_not_provisioned` | 完成开机向导/确认 `device_provisioned=1` 后重试 |
| `avc: denied` | `selinux_denied` | SELinux 限制，不重试不建议 root |
| 超时 | `device_owner_timeout` | 稍后查管理员状态再试 |
| 其余失败 | `device_owner_failed` / `device_owner_unverified` | 带原始输出与 `preflight`/`attempts`，降级纯 shell 2000 |

8. 成功回复明确写出持久化语义：后续 `set_user_restriction` 由 App 进程以 Device Owner 身份调用 DPM，**不再依赖每次 shell 2000 上下文**（重启后 sidecar 消失仍可用）。

## 5. 设置 / appops / 权限 / 包状态管控

### 5.1 settings（`get_setting` / `set_setting` / `restore_changes`）

- 命名空间白名单：`system` / `secure` / `global`；key 只允许 `[A-Za-z0-9_.-]`；value 上限 4096 且禁换行/CR/NUL（防止破坏 sidecar 行协议）。
- `set_setting` 顺序：
  1. `settings get <ns> '<key>'` 读原值（读失败则**不修改**，回 `setting_read_failed` / `selinux_denied`）；
  2. 原值记入 `SettingsJournal`（第一次记录为准；同一 key 后续修改保留第一次原值，`null` 表示原来不存在）；
  3. `settings put <ns> '<key>' '<value>'`；
  4. 再 `settings get` 回读，`verified` 回报是否等于目标值。
- 若 put 失败且该 key 是本次新登记的，会移除 journal 记录。
- journal 持久化到 app 私有文件 `filesDir/android_shell_control/journal.json`（临时文件写入 + rename，防写一半损坏）；损坏文件按空 journal 启动。

### 5.2 appops（`set_appop`）

- 校验包名、op（安全 token）、mode（`allow` / `ignore` / `deny` / `default` / `foreground`）。
- 先 `appops get '<pkg>' '<op>'` 解析原 mode（`No operations.` 视为无显式覆盖，原 mode 为空），记入 journal（含原始输出）；再 `appops set '<pkg>' '<op>' <mode>`；回读验证 `verified`。
- 还原：有原 mode 用 `appops set pkg op <prevMode>`；无原 mode 用 `appops reset pkg op`。

### 5.3 一键还原（`restore_changes`）

- 默认还原 journal 里全部 settings + appops；可用 `namespace`/`key`（要求 namespace）或 `package`/`op` 过滤。
- settings 原值为 `null` 时用 `settings delete`，否则 `settings put` 还原原值；appops 按 5.2。
- 成功逐项从 journal 移除并返回 `restored[]`；失败保留并进 `failed[]`；有失败则 `ok=false`（部分失败 `restore_partial_failed`，shell 不在 `needs_shell`）。

### 5.4 权限与包状态

- `revoke_permission` / `grant_permission`：`pm revoke|grant [--user N] '<pkg>' '<permission>'`；完整权限名（如 `android.permission.CAMERA`）；`not a changeable permission type` → `permission_not_changeable`。
- `set_package_state`：`state` 取 `disable` → `pm disable-user`、`enable` → `pm enable`、`hide` → `pm hide`、`unhide` → `pm unhide`、`suspend` → `pm suspend`、`unsuspend` → `pm unsuspend`，均可带 `--user`（默认 0）。

## 6. Device Owner 用户限制（`set_user_restriction` / `list_user_restrictions`）

- **未激活 Device Owner 时直接回 `device_owner_required` + `degraded_from=device_owner`**，不操作 settings，不假装生效。
- 激活后 `AndroidDeviceOwnerBridge` 调 `DevicePolicyManager`：
  - `addUserRestriction(admin, key)` / `clearUserRestriction(admin, key)`；
  - `camera` → key `no_camera` + `setCameraDisabled(admin, enabled)`（双路径兼容，回读 `getCameraDisabled`）；
  - `screenshot` → key `no_screenshot` + `setScreenCaptureDisabled(admin, enabled)`（回读 `getScreenCaptureDisabled`）；
  - `usb_file_transfer` → `no_usb_file_transfer`（`DISALLOW_USB_FILE_TRANSFER`）；
  - `bluetooth` → `no_bluetooth`（`DISALLOW_BLUETOOTH`）；
  - `nfc` → `no_near_field_communication_radio`（`DISALLOW_NEAR_FIELD_COMMUNICATION_RADIO`）；
  - `sms` → `no_sms`（`DISALLOW_SMS`）；
  - `outgoing_calls` → `no_outgoing_calls`（`DISALLOW_OUTGOING_CALLS`）；
  - 也接受合法原始 key `^[a-z][a-z0-9_]*$`（别名表外扩展）。
- 返回 `ok/verified/message`；若一条路径被系统拒绝但另一路径成功，返回 `warning`；两条都失败则 `dpm_call_failed` / `device_owner_permission_denied`。
- `list_user_restrictions` 读 `getUserRestrictions(admin)` + 相机/截屏 getter，返回 `restrictions` 布尔表与 `raw_keys`。

## 7. 限制清单（Android 版本 / SELinux / OEM）

| 边界 | 影响 | 降级/回报 |
|---|---|---|
| **shell 2000 ≠ root** | 不能突破 SELinux `shell` 域、不能改只读 `/system`/`/vendor`、不能绕过 OEM 框架权限检查 | 失败输出如实带 `selinux_denied` / `permission_denied`，不重试、不建议 root |
| `pm install-multiple` 在设备 shell 上不存在 | 多 APK 不能走该子命令 | 走 `install-create/write/commit`；若某版本仍不支持 → `install_session_unsupported`，仅单 APK |
| `/sdcard` FUSE 对 system_server 读取拒绝（`avc: denied`） | 直接 `pm install /sdcard/...` 失败 | 一律先暂存 `/data/local/tmp`（与 adb install 内部做法一致） |
| `/data/local/tmp` 不可写 | 无法暂存/上传 | 探测 `tmp_writable=false`，安装失败带原因 |
| app 私有目录 shell 不可读 | 直接给 pm 私有路径必失败 | App 进程分块 base64 上传到 `/data/local/tmp` |
| sidecar 单命令超时上限 120s | 超大 APK 安装/commit 可能超时 | 返回 `install_timeout`/`install_commit_timeout`，清理暂存，不假装成功；请重试或改用分拆包 |
| 设备 pm help 缺少某子命令 | 对应能力不可用（如 `suspend` 在旧版本/部分 ROM 缺失） | 探测 `pm_package_state` 对应布尔 false；执行时 `pm_subcommand_unavailable` |
| `pm hide` / `pm suspend` / `pm disable-user` 被 OEM 限制 | 操作失败 | 原样返回 pm 错误/权限拒绝，不隐瞒 |
| `settings` 某些 key 只读或被 OEM 拦截 | put 失败或回读不一致 | `setting_put_failed` / `verified=false` 明确回报 |
| `appops` 某 op 在该版本不可查询/写入 | 探测/执行失败 | 探测 `appops_set.available=false`；执行回 `appop_*` 错误 |
| `dpm list-owners` 在旧版本缺失 | 无法直接列所有者 | 自动回退 `dumpsys device_policy`；都不可用则 `owner_probe_unparsed` |
| 已有账户 | AOSP `dpm set-device-owner` 拒绝 | `accounts_conflict` + 清账户引导；`auto_bypass=true` 仅非破坏性试跑，不删账户 |
| 多用户 / 工作资料 / 私密空间 / 应用分身 | 额外 Android 用户阻止 Device Owner | `users_conflict` + 移除引导 |
| MIUI / HyperOS 缺少 `MANAGE_DEVICE_ADMINS` | shell 2000 调 dpm 抛 `SecurityException` | `oem_manage_device_admins_denied` + 打开「USB 调试（安全设置）」引导；不可用则降级纯 shell |
| OEM 其他限制 / 已存在 Device Owner / Profile Owner | 激活失败 | `device_owner_conflict` / `device_owner_failed` 等 + 原始输出；降级纯 shell |
| `no_camera` / `no_screenshot` 隐藏 key 在个别 OEM 不接受 | 仅一条 DPM 路径生效 | 同时调用公开 setter + restriction key，`warning` 回报部分失败 |
| 重启后 sidecar 消失 | shell 2000 类动作不可用 | 回到 `device_owner_only`：DPM 用户限制仍可用（Device Owner 持久化）；shell 动作回 `needs_shell` |

## 8. 用户引导（中文，不含 Shizuku/Dhizuku/root 引导）

### 8.1 账户冲突导致 Device Owner 激活失败

1. 到 **设置 → 账户**（部分 ROM 叫「用户和账户」）删除本机全部账户；工作资料、私密空间、应用分身里的账户也要清掉。
2. 清理后**不需要卸载本应用**，重新执行 `android_shell_control action=activate_device_owner`；仍失败时重启手机再试。
3. 不要删除/冻结系统关键应用来强行绕过账户检查：设备会不稳定，且激活仍可能失败。
4. 失败后自动降级为**纯 shell 2000 能力**：静默安装/卸载、settings、appops 仍可用；Device Owner 用户限制不可用。

### 8.2 MIUI / HyperOS 权限限制

1. 到 **设置 → 更多设置 → 开发者选项**，打开 **「USB 调试（安全设置）」**，并保持 **「USB 调试」** 开启，然后重新执行 `activate_device_owner`。
2. 若没有该选项或开启后仍报 `MANAGE_DEVICE_ADMINS` / `SecurityException`：当前设备该路径不可用，自动降级为纯 shell 2000（安装/卸载/设置/appops 可用，用户限制不可用）。
3. **不要为此安装或激活 Shizuku / Dhizuku，也无需 root**：本模块只用 KhyAiHub 自带 uid 2000 sidecar 与可选的 Device Owner。

### 8.3 多用户 / 工作资料 / 私密空间 / 应用分身

1. 到系统设置移除工作资料、私密空间、应用分身或第二用户（它们本质上是额外 Android 用户）。
2. 只保留主用户（user 0）后重新执行 `activate_device_owner`；失败则自动降级为纯 shell 2000。

### 8.4 已有其他 Device Owner / Profile Owner

- 同一台设备只能有一个 Device Owner。先卸载或移除现有管理应用，或在系统设置中取消其设备管理员权限，再重新执行 `activate_device_owner`；当前自动降级为纯 shell 2000。

### 8.5 提权未开启（`needs_shell`）

- 在 App 的「激活提权」页打开提权开关，并按引导完成配对/拉起 uid 2000 提权代理；或用工具 `elevate`：先 `op=on`，再 `op=raise`。代理未就绪时**不会**以 App 身份假执行，也不会自动安装第三方提权应用。

### 8.6 SELinux / OEM 拒绝

- 若返回 `selinux_denied` 或 `avc: denied`：该操作在当前 SELinux shell 域不可执行，**不要重复重试，也不要建议 root**；改用其它允许的能力或诚实告知用户不可用。

## 9. 工具回执契约

`android_shell_control` 所有动作返回：

```json
{
  "action": "install_apk",
  "ok": true,
  "stdout": "...",
  "stderr": "...",
  "error_code": "",
  "error": "",
  "message": "中文可读说明",
  "degraded_from": "",
  "capabilities_snapshot": { "mode": "shell_only", "shell_available": true, "...": "..." }
}
```

- 失败时 `ok=false` + `error_code`（机判）+ `message`（中文）+ `degraded_from`；
- 动作特有字段（如 `staged_path`、`session_id`、`previous`、`verified`、`restrictions`、`preflight`、`attempts`、`guidance`）按动作附加；
- `probe_capabilities` 的 `capabilities_snapshot` 是完整探测矩阵；其它动作附轻量快照（一次 `id` 探测 + DPM 状态），避免每次动作都跑完整探测。

## 10. 测试与验证

- 新增单测（`android/app/src/test/java/com/khyos/khy_os_client/mgmt/`）：
  - `PmResultParserTest`：退出 0 的 Failure、INSTALL_FAILED/INSTALL_PARSE_FAILED、DELETE_FAILED、权限/SELinux、权限不可变更。
  - `ShellTextTest`：引号注入、字段校验、路径穿越、shell 可读根、split 名净化。
  - `SettingsJournalTest`：首次原值去重、文件往返、损坏文件容错。
  - `CapabilityProbeTest`：happy path、owner 激活前后模式、shell 不可用只读 Device Owner、账户/多用户/已有 owner 冲突、MIUI 识别与提示、SELinux 拒绝。
  - `ShellControlEngineTest`：单 APK（shell cp 与私有路径 base64 上传）、split 会话与失败 abandon、退出 0 Failure 映射、needs_shell 降级、settings/appops 原值还原（含 null 删除与 reset）、权限/包状态、Device Owner 成功/幂等/冲突/auto_bypass/MIUI SecurityException/已有 owner/未知组件、用户限制 owner 门控与 key 映射、probe 与未知 action。
- 回归：`ToolCatalogTest` / `NetRuleSplitTest` / `KhyConsoleValidateTest` / `AmooSelfDescTest` / `CapabilitySnapshotTest` / `ToolsAvailabilityTest` 通过（工具面 NAMES 70，ROUTING/CATALOG/Schema/level 同步）。
