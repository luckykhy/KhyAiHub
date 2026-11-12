# [DESIGN-ARCH-208] 凭据密钥链迁移与主口令回退方案

> 状态：**待评审**（只提案，未实施；本文件不读写任何真实凭据、不改任何存储实现）。
> 范围：所有「落盘后可被他人读到、且读到即等于拿到权限」的凭据——
> 渠道 API Key、API Key 池、配置同步中的敏感字段、MCP OAuth token。
> 不在范围：CLI 账号口令（已单向哈希，见 §1.1 第 5 行）、模型文件、日志。
> 上位约束：`AGENTS.md` §安全须知（API key 存 `~/.khyquant/config.json`，已 gitignore）、
> 红线 `SECURITY-001`（密钥防泄露）、`RUNTIME-001`（零硬编码：密钥不得写进源码）。
> 相关事实记录：`[DESIGN-ARCH-207]` §1（版本轨道，与本文无关，仅同批交付）。

## 1. 现状（2026-11-12 实测，五类凭据、四套保护强度）

| # | 凭据 | 落点 | 现有保护 | 强度判定 |
|---|---|---|---|---|
| 1 | 渠道 API Key | 配置数据库字段 | AES-256-GCM 双层信封（KEK 包 DEK），`v2:` 格式，支持退役 KEK 与逐条重包（`channelApiCrypto.js:41-51` `KHY_CHANNEL_KEY_SECRET` / `_PREVIOUS` / `_STRICT`，`:120` `resolveKeyRing`，`:311-323` `needsRewrap`/`reEncryptApiKey`） | **可用**，但 KEK 默认来自「主机名派生」（`:65` `_fallbackSecret`，盐 `khy-channel-api-key:v1`）——拿到数据库文件的人在同一台机器上能解出明文；文件头注释已如实承认这一点 |
| 2 | API Key 池 | `~/.khyquant/api_keys.json`（`apiKeyPool.js:30`） | **明文 JSON**，默认 `0600`（`:49`，可用 `KHY_CREDENTIALS_FILE_MODE=666` 显式回退）；有 legacy 迁移 | **弱**：备份、同步盘、误提交、管理员读取都会直接泄露 |
| 3 | 配置同步敏感字段 | 数据库 | AES-256-GCM（`configSyncService.js:27`），但 KEK = `pbkdf2Sync(salt, salt, 10000, 32, 'sha256')`，`salt = sha256("khy-config-sync-<userId>-<hostname>")`（`:33-40`） | **仅混淆**：密钥不含任何秘密成分，能读库 + 知道 userId/hostname 的人可离线复算 |
| 4 | MCP OAuth token | 默认文件；可选 keychain | keychain 后端：darwin `security`、linux `secret-tool`（`oauthTokenStore.js:485-509` / `:511-535`），**win32 走 `else` 分支回退文件**（`:500-506`） | **平台不均**：三平台里最主流的 Windows 没有钥匙串支持 |
| 5 | CLI 账号口令 | `~/.khyquant/credentials.json`（`cliAuthService.js:38`） | PBKDF2 哈希 + `0600`（`:104-106`）；服务端优先 | **合规**（单向），无需迁移 |

### 1.1 已有资产（本方案不重造）

- 信封格式与轮换机制（DEK 每条独立、KEK 环、逐条重包）是**现成的、可复用的**。
  `channelApiCrypto.js` 的 7 段 `v2:` 格式已经解决了「换钥不丢数据」这个最难的问题。
- 平台钥匙串命令已有先例（`oauthTokenStore` 的 `security` / `secret-tool`）。
- 端口/平台探测、`KHY_DATA_HOME`、便携部署判定（`utils/dataHome.js`）都已存在。

### 1.2 结论：不需要新的密码学，需要「把 KEK 从弱来源搬到强来源」+「把明文池纳入信封」

## 2. 问题陈述

1. 主 KEK 的**默认来源**是主机名，不是秘密。`KHY_REQUIRE_CHANNEL_KEY_SECRET=1`
   能强制拒绝弱回退，但默认关——绝大多数安装不会设置它。
2. `api_keys.json` 根本不加密，信封机制没覆盖到它。
3. 配置同步的「加密」在密码学上等于编码（密钥可推导）。
4. 便携部署是常态（`D:\Portable`、U 盘），而操作系统钥匙串是**本机用户作用域**：
   U 盘换机器后 DPAPI/Keychain 密文解不开，必须有主口令回退，否则就是把数据锁死。

## 3. 决策

### D1 引入统一的 `credentialKeyService`，按优先级解析根密钥（CMK）

```
OS 钥匙串（win32 DPAPI / darwin Keychain / linux libsecret）
  → 显式 env（KHY_CHANNEL_KEY_SECRET，operator 握有）
  → 主口令（用户输入，scrypt 派生）
  → 拒绝（默认）
  → 主机名弱回退（仅 KHY_ALLOW_WEAK_KEK=1 时允许，且每次启动打 WARN）
```

- 解析出的 32 字节**主密钥（CMK）**缓存在进程内存，只在启动时解析一次。
- 现有 `channelApiCrypto` 的 KEK 概念与 CMK 合并：`resolveKeyRing()` 的「主 KEK」
  即 CMK；退役 KEK 列表保持不变，以兼容已加密的存量数据。
- 删除「静默弱回退」：默认改为**要求**上述任一来源；解析失败时给出三行中文指引
  （设置 env / 初始化主口令 / 显式允许弱回退），绝不静默用主机名加密。

### D2 信封格式不变，覆盖面扩大

- 继续使用 `v2:<wIv>:<wTag>:<wDek>:<iv>:<tag>:<ct>`（7 段）。**不新增 v3**：
  迁移期新旧记录共存，`needsRewrap()` 已经能识别待重包记录。
- 纳入范围：
  - `api_keys.json` 的 `key` / `secret` 字段值改为信封串（保留文件与字段名，
    值是 `v2:` 前缀则解密，否则按明文读并标记待迁移）——离线可用性不变；
  - `configSyncService` 的 `_deriveKey(userId)` 改为 `credentialKeyService.resolve()`，
    存量密文用旧的「可推导密钥」解密一次后重包（一次性迁移，见 D4）；
  - MCP OAuth token 的 `keychain` 后端补 win32 实现，`file` 后端默认改为信封加密。
- 键名/账号命名沿用 `khy-mcp-oauth` 等既有约定，不另起前缀。

### D3 Windows 钥匙串实现选择（不引入原生依赖）

| 方案 | 优点 | 代价 | 结论 |
|---|---|---|---|
| `keytar` 原生模块 | API 统一 | 需要按平台编译，仓库 `deliveryValidator.js:24-47` 已把 keytar 列为「已知原生模块」；独立可执行产物会多一份二进制 | 不采纳 |
| DPAPI via PowerShell（`[System.Security.Cryptography.ProtectedData]`） | 零依赖、用户作用域、系统级保护 | 每次启动多一次进程调用（约数百毫秒）；脚本需 base64 传参避免引号注入 | **采纳**（仅在 win32，且仅在需要读/写 CMK 时调用一次） |
| `cmdkey` | 系统自带 | 只写不读，无法取回密钥 | 不采纳 |
| 纯主口令（不做钥匙串） | 实现最简 | 每次启动都要用户输入，便携场景可接受但桌面场景打扰 | 作为回退，不单独采用 |

PowerShell 调用约束：参数一律经 stdin 传 base64，不拼接用户输入；失败只返回
「不可用」，由上层按 D1 顺序降级，**不允许 fail-open 成弱密钥**（对齐
`RUNTIME-010` A2-3「授权解析禁止 fail-open」的精神）。

### D4 迁移（幂等、可中断、可回滚）

1. **准备**：启动时解析 CMK；若不存在，引导用户选择「使用系统钥匙串」或
   「设置主口令」；两者都失败且未显式允许弱 KEK → 拒绝启动加密写入路径
   （读取旧明文仍可用，避免把用户锁在门外）。
2. **扫描**：列出待迁移项——`api_keys.json` 中非 `v2:` 的值、配置同步中
   `needsRewrap()` 为真的记录、OAuth 文件后端中的 token。
3. **重包**：逐条用 `reEncryptApiKey()` 的同一逻辑写入新信封；每成功一条立即落盘
   （journal 记 `id + 旧格式指纹`），中断后从 journal 续跑，重复执行无副作用。
4. **切换**：全部迁移完成后，才允许从 env/钥匙串移除旧 KEK；
   旧 KEK 在 `KHY_CHANNEL_KEY_SECRET_PREVIOUS` 里保留至少一个发布周期。
5. **回滚**：把 `KHY_CHANNEL_KEY_SECRET` 指回旧值 + 保留退役环即可解密；
   **任何一步都不删除已迁移数据**，只追加新信封。
6. **撤销弱回退**：迁移完成后打一条 WARN 提示可移除 `KHY_ALLOW_WEAK_KEK`。

### D5 主口令与首次改口令语义

- **派生**：`scrypt(password, perInstallSalt, N=2^15, r=8, p=1, 32B)` → 口令密钥（PK）。
  每安装随机盐（32B）与参数一起存于本地 `keyring.json`（不含口令、不可逆推）。
- **包裹**：随机生成 CMK（32B），用 PK 做 AES-256-GCM 包裹后存 `keyring.json`。
  **数据只依赖 CMK**，改口令 = 用新 PK 重包 CMK，**不触碰任何数据密文**。
- **首次设置**：用户首次选择主口令时生成 salt + CMK + 包裹体；若此前已有
  弱 KEK 加密的数据，按 D4 迁移到 CMK。
- **改口令**：验证旧口令 → 解出 CMK → 用新口令派生 PK' → 写新包裹体（原子替换
  `keyring.json`，旧文件保留为 `.bak` 一个周期）。**改口令与数据重加密解耦**，
  因而不会出现「改到一半断电导致一半数据用旧钥、一半用新钥」。
- **忘记口令**：CMK 不可恢复，这是设计选择而非缺陷。如实提示：「已加密的渠道密钥
  无法找回，需要重新填写；未加密的本地文件不受影响。」不得伪造「重置」路径。

## 4. 备选方案

| 方案 | 说明 | 取舍 |
|---|---|---|
| 只做 env KEK，不做钥匙串 | 现有机制 + 文档要求生产必配 | 不解决「默认安装是弱密钥」与便携场景 |
| 全量搬到数据库并统一信封 | 单一存储，最干净 | 离线/后端未启动时读不到 Key，违反 `configSyncService` 的离线兜底契约 |
| **本方案：KEK 分层解析 + 信封扩面 + 主口令回退** | 兼容存量格式与离线语义 | 需要新增一个启动期密钥解析器与一次迁移 |

## 5. 测试计划（实施后）

1. **信封**：固定向量（KEK/DEK/IV 注入）验证 `v2:` 加解密、篡改 tag 返回空、
   v1 三段落仍可读。
2. **KEK 解析顺序**：注入假适配器，断言六种组合的解析结果与 WARN 文案；
   「全部失败且未允许弱回退」必须抛错而不是返回主机名密钥（回归当前默认行为）。
3. **钥匙串适配器**：darwin/linux 用假命令桩；win32 用假 PowerShell 桩，
   断言 base64 stdin 传递与失败降级；断言失败不会写出任何密文。
4. **迁移**：构造 3 条明文 + 2 条旧 KEK 记录，在「第 2 条后中断」再续跑，
   断言终态全部为 CMK 信封、journal 无重复、数据字节可解回原文。
5. **改口令**：改口令前后所有数据可解；`keyring.json.bak` 可用旧口令解出 CMK；
   断在「新包裹体已写、旧文件未删」时仍可读。
6. **便携跨机模拟**：把数据目录复制到另一 `KHY_DATA_HOME`（模拟换机器），
   钥匙串密文不可用 → 主口令路径可解；弱回退关闭时必须明确报错。

## 6. 风险与非目标

**风险**

- DPAPI 密文与「当前 Windows 用户」绑定：换用户/换机器即不可解。文档必须写清楚
  「钥匙串 = 本机用户作用域」，并把主口令作为便携场景的一等公民。
- 迁移期间两套 KEK 并存，若用户同时用旧版本客户端写入，会产生新的旧格式记录——
  journal 续跑必须能识别并重包，不能假设「一次跑完」。
- 配置同步的存量密文由可推导密钥保护，迁移窗口内仍可被离线解出；
  建议在迁移完成的同一版本里删除该派生函数（否则等于留着后门）。

**非目标**

- 不引入 keytar 或任何需要编译的原生模块。
- 不改 CLI 账号口令的 PBKDF2 方案（单向哈希已足够）。
- 不在本轮触碰真实用户数据、不写迁移脚本（属实现阶段，需人批准后单独立项）。
- 不改 `~/.khyquant` 目录结构（属 `[DESIGN-ARCH-209]` 的兼容期方案）。

## 7. 待裁项

1. 默认是否要求显式 KEK（即 `KHY_REQUIRE_CHANNEL_KEY_SECRET` 默认改为开）——
   会影响现有安装的启动行为，必须由人拍板。
2. 主口令的最小长度/强度策略（是否强制 ≥12 位、是否允许纯数字）。
3. Windows 是否接受「每次启动调用一次 PowerShell」的延迟（实测值需在实现阶段测）。
4. 旧 KEK 在退役环里保留几个发布周期。
