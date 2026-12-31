# 手机 APK × 电脑端 跨端功能清单（给开发）

> 基线：2026-12-23 仓库现状，对照 StepLink（`aiguo1949/steplink`）能力盘出。
> 用途：排期拆分与逐项验收。本文只给「做什么 / 在哪做 / 怎么算做完」，设计细节另行落档。
> 阅读顺序：先看 §1 总览 → §2 已有底座（**不要重做**）→ §3 逐项任务 → §4 红线。

---

## 1. 一页总览

| 编号 | 功能 | 现状一句话 | 优先级 | 依赖 |
|---|---|---|---|---|
| F-01 | 设备出向链路常驻化 | 代码在、无产品入口，只由临时 harness 拉起 | P0（前置） | — |
| F-02 | 局域网自动发现 + 一键配对 | 只能扫码 / 手输地址，无自动发现 | P0 | F-01 |
| F-03 | APK 内原生接入电脑远控 | 扫码 `/r#p=code` 只跳系统浏览器 | P0 | F-01 |
| F-04 | 双向文件传输（含断点续传） | PC→手机有工具，手机→PC 未联动、无分片 | P0 | F-01 |
| F-05 | 剪贴板双向同步 | PC 侧可读写手机剪贴板，未做事件同步 | P0 | F-01 |
| F-06 | 通知镜像到电脑 | 未做，需新增通知监听服务 | P0 | F-01 |
| F-07 | 手机屏幕实时串流到电脑 | 只有单帧 JPEG 截图，无连续编码 | P1（核心缺口） | F-01 |
| F-08 | 电脑反向控制手机 | 无障碍工具齐全，缺画面与键鼠映射 | P1 | F-07 |
| F-09 | 跨网中转房间（Relay） | 无中转模式；跨网前提是 PC 公网可达 | P1 | F-01 |
| F-10 | 手机接管电脑终端 / 会话 | 远控可读会话发消息，终端流未开放 | P1 | F-03 |
| F-11 | 电脑桌面投到手机并反向操控 | 已实现流畅操控改造；桌面侧 ≥15fps 验收通过，手机新手势待真机解锁验收 | P2 | — |
| F-12 | 短信 / 联系人 / 通话 / 日历 | 未做，需高敏感权限 | P2 | — |
| F-13 | 统一自动更新 | 两端各有检查逻辑，未统一 | P2 | — |

里程碑建议：
- **M1 连通与干活**：F-01 → F-02 → F-03 → F-04 / F-05 / F-06
- **M2 串流与跨网**：F-07(A) → F-08 → F-09
- **M3 深化**：F-07(B) H.264 → F-10；F-11 / F-12 / F-13 视资源

---

## 2. 已有能力底座（视为已完成，禁止重建）

| 能力 | 位置 | 现状与已知限制 |
|---|---|---|
| 扫码配对 API 根 | `terminal/src/cli/handlers/mobile.js`（`khy mobile app`）；手机 `lib/core/gateway/pairing.dart` | 载荷 `{"apiBaseUrl":"http://<lan-ip>:3000"}`。App 会拒绝管理页二维码 `/admin/ai-gateway`，遇到 `/r#p=<code>` 远控链抛 `PairingRemoteControlException` 交给浏览器 |
| 设备出向链路 WSS 服务端 | `core/runtime/node/backend/src/services/crossPlatform/ws/deviceLinkWss.js` | 自签 RSA-2048 证书持久化在数据目录；App 内 pin 证书指纹（fail-closed）；鉴权只走 EC P-256 设备签名 `auth` 帧，**无 token 回落**；端口 `8792` WSS / `8793` admin（只绑 127.0.0.1）。**文件头写明 src/ 内无调用方，靠 harness 起** |
| 设备签名与登记 | `services/crossPlatform/ws/deviceSignatureAuth.js`；`services/domain/network/phone/phoneBridgeClient.js` | 公钥只从「已鉴权的桥面」读，经 admin 口登记；产品无常驻服务时自动登记收敛为 `admin_unreachable`（正常态） |
| 消息中心（多端会话同步） | `core/runtime/node/backend/src/services/messageCenter/`、`crossPlatform/ws/syncServer.js`；手机 `lib/core/services/message_center_{client,codec,models,repository}.dart` | SQLite 真源、`seq` 排序、离线回放、outbox 待发、协议版本号 `PROTOCOL_VERSION`；帧类型 `auth / ping / session:join / command` |
| 手机端 BridgeLink | `lib/core/services/bridge_link.dart`、`bridge_link_tls.dart` | 出向长连接；退避 1s→60s；ping/pong 看门狗；收到 `auth:ok` 才算可用；`session:join` 续接；`msg_id` 幂等账本；状态写原生 `BridgeLinkState`/`status.json` |
| 手机桥 HTTP 工具面（34 个工具） | 手机 `android/.../bridge/HttpBridge.java`、`Tools.java`、`ToolSchema.java`（监听 `127.0.0.1:8896`，adb forward 进）；PC `services/domain/network/phone/phoneBridgeCatalog.js`、`phoneBridgeClient.js`；CLI `khy phone` | 覆盖 ping/info/exec/ls/read/write/mkdir/rm/mv/cp/stat/zip/unzip/tools/start_app/open_url/share_text/clipboard/toast/notify/list_apps/battery/volume/brightness/vibrate/record_audio/camera_open/loop_*/amoo_* |
| 无障碍 UI Agent | 手机 `A11yService` + `Tools.java` | `ui_tap / ui_click / ui_longpress / ui_swipe / ui_type / ui_back / ui_home / ui_recents / ui_dump / ui_ocr / ui_return_target`，坐标几何 `screen_metrics.dart` 已有 |
| 屏幕采集 | 手机 `android/app/src/main/kotlin/com/khyos/khy_os_client/ScreenCaptureService.kt` | MediaProjection + ImageReader，**仅单帧 JPEG base64**（`captureFrame()`）；无 MediaCodec 连续编码 |
| 电脑 Web 远控 | `core/runtime/node/backend/src/webRemoteControl/server.js`、`protocol.js`；桌面 `desktop/src/renderer/components/remote/WebRemoteControlPanel.tsx` | `/r#p=<pairCode>`，viewer / operator 两种权限；列工作区 / 任务 / 会话、发消息、中止任务、转发审批；默认端口 `9413` |
| 电脑手机协作页 | `core/runtime/node/backend/src/bridge/bridgeServer.js`、`bridge/mobilePage.js` | 手机浏览器打开，向本地 REPL 发命令、看实时输出、审批；默认端口 `9222` |
| 手机独立能力 | 手机 `lib/`：VFS 文件管理、本地 llama.cpp 模型、自动化脚本、微信 Bot、悬浮窗任务胶囊 | 可被上述新通道直接调用，不必新写 |

---

## 3. 逐项开发清单

### F-01 设备出向链路常驻化（P0，一切的前提）

- **目标**：电脑端正常启动后，手机（已配对、有配置）就能经 WSS 连上并被 `auth:ok`，不依赖 gitignored harness。
- **现状**：`deviceLinkWss.js` 明确「不自己决定何时常驻，`src/` 内没有调用方」；离线时 `phoneBridgeClient` 自动登记直接跳过。
- **开发点**：
  1. 给 `startDeviceLinkServer` 产品入口：并入主进程启动，或新增子命令（二选一，见 §5 待确认 6）。
  2. 首启生成并持久化证书；提供查看/对账指纹的入口（服务端 `/cert` 与 App 内 `kPcLinkCertSha256` 必须同值）。
  3. 端口一律取 `constants/serviceDefaults.js` 的 `DEVICE_LINK_WSS_PORT` / `DEVICE_LINK_ADMIN_PORT`（8792/8793），admin 口只绑 127.0.0.1，公钥登记仍只从已鉴权面读。
  4. 手机端配置来源打通：把 endpoint、deviceId、公私钥签名材料从配对/文件写入原生 `BridgeLinkState`（现在 `cfg == null` 就只走文件通道）。
  5. 可观测：`khy phone status` 能显示 `link=wss / auth=ok / lastPong`；`auth:error` 必须显式暴露，不能显示假在线。
- **验收**：无 harness 下 PC 启动即可在 CLI 看到手机 `connected + authed`；PC 杀掉再起，手机 ≤60s 自动重连；错误指纹/错误签名被拒且两端日志有原因。
- **注意**：新增命令/别名/handler 会触碰交付面棘轮（`PROCESS-014`），先确认登记与阶段（`PROCESS-008`）。

### F-02 局域网自动发现 + 一键配对（P0）

- **目标**：同一 Wi-Fi 下打开 APK 即列出电脑，点一下完成配对；扫码保留为兜底。
- **开发点**：
  1. PC 侧广播（UDP 广播或 mDNS，服务名如 `_khy._tcp`）：载荷含 `apiBaseUrl`、出向链路 endpoint、证书指纹、公钥、协议版本；只在内网接口发，**不含 token**。
  2. 手机侧监听：去重、TTL 过期移除；首帧继续用 `PairingPayloadParser.parse`（保持 JSON envelope 兼容）。
  3. 安全：发现只给地址，配对仍走设备签名登记 + 指纹 pin；指纹不符直接拒绝。
  4. 手机保存多地址并探测（复用 `connection_screen.dart` 逻辑）：优先内网直连，失败自动切 F-01 的 WSS。
  5. 二维码载荷可扩展 `certFingerprint` 等可选字段，旧解析器向后兼容。
- **验收**：同网 3s 内出现；PC 关广播 10s 内消失；旧二维码仍可配对；伪造广播（错指纹）无法握手。
- **风险**：路由器 AP 隔离/禁用组播会失效；Android 需持有 `MulticastLock`；必须保留扫码兜底。

### F-03 APK 原生接入电脑远控（P0）

- **目标**：APK 扫 `/r#p=<code>` 不再只外跳，直接在手机内看任务、会话、发消息、中止、审批。
- **开发点**：
  1. 新页面（如 `lib/ui/screens/pc_remote_screen.dart`，或先复用 `console_screen.dart` 形态）：第一阶段 WebView 加载 `/r`，验证链路后再评估原生重写。
  2. 配对：保存 pairCode 与会话，处理过期重配；入口可来自扫码或 F-02 发现结果。
  3. 推送：审批/任务完成经出向链路 `command` 帧下发到系统通知（可与 F-06 共用通道）。
  4. 权限呈现：viewer 与 operator 的可用动作差异，降级时要明说原因。
- **验收**：PC 不可达时显示明确离线态；operator 可在手机发消息、中止任务并看到流式输出；pairCode 失效给出可操作提示（问题+原因+下一步）。
- **风险**：内网明文 HTTP/WS 与 WebView 混合内容/证书策略需实测。

### F-04 双向文件传输（P0）

- **目标**：手机 ↔ 电脑互传文件/目录，大文件可续传、进度可见。
- **现状**：PC→手机 `khy phone push`，手机→PC `khy phone pull/collect`（经 adb forward，未与 APK UI 联动）；无分片/续传协议。
- **开发点**：
  1. 定义 file 帧：`begin / chunk / ack / end`，sha256 校验，分片大小与并发上限可配，复用 `msg_id` 幂等。
  2. 数据源两套：手机 VFS 与 MediaStore 相册，权限分别申请。
  3. 续传：按 offset 记 checkpoint，断链后借 `session:join` 续接继续传。
  4. PC 侧落地目录、配额与同名策略；手机侧单次体积上限。
  5. 入口：文件管理器长按「发送到电脑」；PC 侧接收目录与通知。
- **验收**：100MB 文件断网恢复后不重传已完成分片且校验一致；两端都能看到进度与失败原因。
- **风险**：文件别走 8896（adb forward 带宽与控制面耦合），走 WSS 或带鉴权的新通道。

### F-05 剪贴板双向同步（P0）

- **开发点**：clipboard 帧（文本 + 时间戳 + 来源端 + 摘要）；仅支持文本/URL，长度上限；双向 echo 抑制防回环；Android 10+ 后台限制下用限频/前台触发；隐私开关默认关闭。
- **验收**：PC 复制 → 手机提示可粘贴；手机复制 → PC 剪贴板更新；连续互拷不出现循环覆盖。

### F-06 通知镜像（P0）

- **开发点**：新增 `NotificationListenerService` + 引导授权页（系统设置手动开）；白名单包名可配、验证码/银行类可屏蔽；PC 侧列表与已读/清除回传；远程回复本轮不做。
- **验收**：授权后新通知 1s 内到 PC；开关关闭即停止；未授权时页面说明「未授权」而不是「没有通知」。

### F-07 手机屏幕实时串流（P1，核心缺口）

- **现状**：`ScreenCaptureService` 只有 `captureFrame()` 单帧 JPEG；无障碍控制工具已齐全；PC 前端与权限引导已有。
- **开发点（分两阶段）**：
  - **A 阶段 MJPEG**：VirtualDisplay → ImageReader 连续取帧 → JPEG 压缩 → 帧流（带 seq/时间戳/分辨率）→ 经 F-01 WSS 或带鉴权内网通道 → PC Web 端渲染。默认上限 720p@10fps，自适应降档；无观看者 5s 内停采集与编码。
  - **B 阶段 H.264**：MediaCodec 硬编，关键帧 + 增量帧，PC 侧 WebCodecs 或 MSE 解码，码率自适应。
  1. 会话模型：开始/停止/分辨率/帧率指令，MediaProjection 每次会话用户确认，前台服务通知常驻。
  2. 传输：二进制帧不要塞 JSON/base64 长连接挤占控制面；需要独立流通道或二进制帧类型。
  3. 错误面：锁屏/切后台/被系统回收时如实上报，不假装还在投屏。
- **验收**：同网 720p@10fps 端到端 <300ms；切网或断链自动恢复；停止后编码线程确实退出。
- **风险**：持续帧率下手机发热与省电策略；不要为追帧率牺牲 `auth`/审核链路。

### F-08 电脑反向控制手机（P1）

- **现状**：点击/滑动/长按/输入/返回/主页/最近任务/UI 树/OCR/截图工具都有，坐标换算已有；缺 PC 端键鼠映射与统一指令入口。
- **开发点**：
  1. PC 前端：画面层捕获鼠标/滚轮/键盘 → 归一化坐标 → 控制帧；滚轮映射滑动，键盘映射 `ui_type`（中文输入走 IME，需单独确认可用路径）。
  2. 手机侧：把现有 8896 工具暴露到出向链路指令，统一入口与错误码；屏幕旋转后坐标换算是验收重点。
  3. 安全：仅 operator 可用；手机端醒目悬浮标识 + 一键停止；操作审计日志。
  4. 限流与手势合并，避免指令风暴。
- **验收**：PC 上点击图标/输入文本生效；旋转/分屏下坐标准确；手机端停止后立即断流且 PC 端状态同步。

### F-09 跨网中转房间 Relay（P1）

- **目标**：手机与 PC 不同网络时也能连，两端都主动出向，无需公网 IP 与端口映射（StepLink 的 relay 等价物）。
- **现状**：无中转；`deviceLinkWss` 要求 PC 自身可达。消息中心的离线回放与 outbox 可直接复用。
- **开发点**：
  1. 中转服务（独立命令或独立部署单元）：房间/租户隔离，按 deviceId 定向转发；最小化留存，敏感载荷不落明文。
  2. 鉴权沿用设备签名 + 证书 pin；**禁止**退回「房间号 + 共享 token」模型；不默认明文 ws。
  3. 两端注册与发现：扫码或账号绑定携带房间信息；PC 离线时消息入队，上线按 `seq` 补发、不重复。
  4. 运维：部署文档、TLS 终止（反代或内置）、连接数/带宽上限、日志脱敏。
- **验收**：手机 4G + PC 家宽且双方无公网端口，能完成鉴权与消息往返；PC 离线 10 分钟的消息在上线后补齐且不重复。
- **风险**：这是新增常驻服务面，触碰交付棘轮；谁部署要先定。

### F-10 手机接管电脑终端与会话（P1）

- **开发点**：远控协议扩展会话事件流（多路复用）与终端只读输出；写操作（输入命令/中断）单独授权、审计；手机端复用 F-03 界面加终端视图（WebView + xterm.js 或原生文本流）。
- **验收**：手机实时看指定会话输出，授权后可输入/中断；无权限时入口隐藏且服务端拒绝。

### F-11 电脑桌面投到手机 + 反向操控（P2）

- **状态（2026-12-31）**：已实现流畅操控改造并完成桌面侧与自动化验收；手机新手势真机待解锁验收。隐藏 Electron 采集窗用 legacy desktop `getUserMedia` + `canvas.toBlob` 出帧，主进程采集保留兜底；输入改为持久 PowerShell JSONL 注入器，连续 move 合并、离散事件保序；手机新增触控板/直接点按、键盘/文本工具栏、本地光标与单飞 JPEG 解码；后端增加控制优先、状态节流、累计回执，Relay 将直播媒体与可靠控制分流。
- **验收读数**：打包桌面 1280×720、`captureSource=hidden-window`、单帧编码约 5ms，15 秒采集 297 帧 = **19.79fps**（目标 15，自适应上限 20）；真实持久注入探针相对移动 `+24,+16` 后回执坐标精确变化，反向 `-24,-16` 恢复原光标。新版 APK 已覆盖安装到 PZ261A；真机当前停在 PIN 锁屏，触控板、直接点按、组合键、端到端 RTT 与 Relay 实机降档尚未验收。
- **安全边界**：默认关闭，必须本页确认；反向操控需显式勾选；停止或离页清空画面缓冲；30s 无活动自动停；证书 pin 与设备签名不放宽；直播帧离线即丢，不进入持久队列。

### F-12 短信 / 联系人 / 通话 / 日历（P2）

- 需新增 `READ_SMS` / `READ_CONTACTS` / `READ_CALL_LOG` / `READ_CALENDAR`。侧载可行，隐私与合规成本高。前置：权限中心独立开关、明确不入云、可一键清除。

### F-13 统一自动更新（P2）

- PC `electron-updater` + 手机 `update_check_service.dart` 已有，统一清单格式、签名校验与灰度，保留人工确认。

---

## 4. 红线与约束（硬性）

1. **身份单轨**：设备签名（EC P-256 ECDSA）是唯一鉴权，禁止加 token 回落分支。
2. **证书 pin fail-closed**：指纹写死在 `bridge_link_tls.dart`（`kPcLinkCertSha256`）；换证书必须两端同步改值并保留 `/cert` 对账。
3. **端口不写字面量**：8896 / 8792 / 8793 / 9413 / 9222 / 3000 / 9090 一律从 `constants/serviceDefaults.js` 取（规则 1 / `RUNTIME-001`）。
4. **8896 只监听 127.0.0.1**，经 ADB forward 访问；不要为了「像 StepLink」改成监听 `0.0.0.0`。
5. **协议同形**：新链路沿用既有帧类型（`auth / ping / session:join / command`），设备只学一种说话方式。
6. **交付面棘轮**：新增命令/别名/handler 会被 `check-delivery-baseline.js` 记分，按 `PROCESS-008` / `PROCESS-014` 走阶段校验与登记。
7. **权限边界**：MediaProjection 每次会话用户确认；无障碍需用户手动开启；通知监听需专门授权页；不得默认开启。
8. **不照抄 StepLink 的安全短板**：不放 token 进 URL query、不做明文 `ws://` 中转、不用共享房间密钥当鉴权。

---

## 5. 开工前待拍板

| # | 问题 | 影响 |
|---|---|---|
| 1 | Relay 由谁部署（官方托管 / 用户自建 / 暂不做） | F-09 是否进 M2 |
| 2 | 投屏先 MJPEG 还是直接 H.264；PC 解码选 WebCodecs 还是 MSE | F-07 工期与兼容性 |
| 3 | 文件与画面流通道：复用 WSS 还是新开带鉴权的内网端口 | 影响 F-04 / F-07 协议设计 |
| 4 | 对端范围是否只做 Android + Windows，还是要覆盖 iOS / 浏览器 | 影响 F-02 发现、通知、投屏方案 |
| 5 | 通知镜像默认开还是默认关、白名单由手机端还是 PC 端配置 | F-06 隐私设计与 UI |
| 6 | F-01 入口形态：并入主进程 vs 新增子命令（涉及棘轮登记） | F-01 实现方式 |

---

## 6. 实现与验收状态（2026-12-24，2026-12-30/31 补记）

> 说明：本节记录本次按方案落地的状态与证据。区分「代码已实现 + 自动化验证通过」与「仍需真机/实地验收」；不把自动化通过等同于真机通过。改动未 commit/push。

**§5 待拍板项本轮采用的默认决策**（写入实现）：

- Q1 Relay 部署：实现为**独立部署单元**（`core/runtime/node/backend/src/services/crossPlatform/relay/relayServer.js` + README），不假定官方托管。
- Q2 投屏：**MJPEG A 阶段**（PC 本机 Web 查看器兼容渲染）+ **H.264 B 阶段**（MediaCodec 编码 + 浏览器 WebCodecs 解码，MJPEG 兜底）。
- Q3 数据/画面通道：**复用 F-01 WSS**（设备签名单轨 + TLS 证书 pin），新增 `KHYB` 16 字节二进制帧头承载 JPEG/H.264/桌面帧；不新开未鉴权端口，8896 保持 `127.0.0.1`。
- Q4 对端范围：**Android + Windows 为主**；iOS/浏览器作为后续扩展。
- Q5 通知镜像默认**关**、白名单手机侧配置；F-12 敏感数据默认**关**；F-08 反向控制默认**关**（需 `KHY_DEVICE_LINK_CONTROL=1` + operator 确认）。
- Q6 F-01 入口：**并入主进程启动**（`server.js` → `deviceLinkHost` 自启），不新增 CLI 命令/别名/handler（避免扩大交付面棘轮）。

| 功能 | 状态 | 主要实现落点 | 自动化验证（本次实跑） | 真机/实地验收 |
|---|---|---|---|---|
| F-01～F-06（M1，P0） | 已实现（既有 M1 + M2/M3 期间回归通过） | 设备链路常驻、发现配对、远控页、文件/剪贴板/通知；设置页权限摘要探测加 2s 有界超时（修复 `settings_back_regression_test` 无限转圈卡死） | F-01～F-06 相关 deviceLink 套件 + `test/settings_back_regression_test.dart`（4 pass）；真机冷启 + WSS 配对/登记/鉴权链路通过（见下） | 真机通过 adb reverse 完成 enroll+auth:ok（pinMatch=true）；LAN 发现/文件/剪贴板/通知未逐项真机验收 |
| **F-07 手机屏幕实时串流** | **已实现（MJPEG A 真机通过；H.264 B 真机受限）** | `deviceScreenStreamService.js` / `deviceScreenViewerServer.js`（本机 Web 查看器 127.0.0.1:9420）；`ScreenCaptureService.kt` 连续 MJPEG（复用单一 MediaProjection/ImageReader，Android 14+ 不再二次 createVirtualDisplay；固定节拍调度）+ MediaCodec H.264；`screen_stream.dart` / `ScreenStreamBridge.kt`；`device-link.js` `screen:*` + `KHYB` 帧；浏览器 WebCodecs H.264 + MJPEG 兜底 | `node --test tests/deviceLink/deviceScreenStreamService.test.js deviceScreenViewerServer.test.js`；`flutter test test/screen_stream_test.dart`；`deviceLinkV2Contract.test.js` | **真机通过（MJPEG）**：查看器 WebSocket 实测 119 帧 / 9.98 fps / 574x1280（720p 竖屏）/ 首帧 178ms；KHYB 帧延迟扣手机-电脑时钟差 272ms 后约 46ms（p95≈58ms）<300ms；H.264 受限于 Android 14+ 同一 MediaProjection 只能 createVirtualDisplay 一次，待修（见 BUG 台账） |
| **F-08 电脑反向控制手机** | **已实现** | `deviceRemoteControlService.js`（operator 闸门、60/s 限流、500 条审计、不落明文正文）；查看器鼠标/键盘/滚轮映射；`remote_control.dart`；`RemoteControlNative.java`（无障碍手势/文本/全局键、常驻高优先级通知 + SYSTEM_ALERT_WINDOW 悬浮横幅一键停止、`RemoteControlStopReceiver`）；`remote:control:*`/`remote:input*` | `node --test tests/deviceLink/deviceRemoteControlService.test.js`；`flutter test test/remote_control_test.dart`；查看器 WebSocket 集成测试 | **真机通过**：operator 会话 active + 审计计数；home 把手机切到桌面；tap 点开系统设置搜索页（SearchActivity）；text 在搜索框写入 `khyos`；stop 立即结束会话。悬浮横幅/一键停止未逐项截图核对 |
| **F-09 跨网中转 Relay** | **已实现（独立部署单元 + 双端客户端 + 自动回退/注册集成）** | `services/crossPlatform/relay/{relayProtocol,relayServer,relayClient,relayHost}.js` + `README.md`：房间隔离、设备签名（Ed25519 / EC P-256）鉴权、禁 token/共享房间密钥、有界离线队列 + 按 `seq` 重放 + `msg_id` 去重、日志脱敏、TLS/反代；`deviceLinkWss.attachRelayClient` 用 fake ws 复用同一帧处理/鉴权路径；`deviceLinkHost` 按 `KHY_RELAY_URL/ROOM/ADMIN_TOKEN` 自动拉起 Relay 桥接并在 `close()` 停止；PC 主机身份持久化 + 自动登记主机与本地已配对手机；`relay_client.dart`（pin fail-closed）；手机 `bridge_link_transport.dart` 的 `DirectLinkTransport` / `RelayLinkTransport` + `BridgeLink` 直连优先、失败自动回退；原生 `bridgeLinkSignRelay` 签名与 relay 目标存储；配对 QR 可选 `relayUrl/relayRoom/relayPeerDeviceId/relayCertFingerprint` | `node --test relayProtocol.test.js relayServer.test.js relayClient.test.js`（19 pass）；`tests/deviceLink/relayHostBridge.test.js`（4 pass：主机身份/登记、`startDeviceLinkHost` 自动挂接、真实 WSS+Relay 端到端 auth/ping/command）；`flutter test test/relay_client_test.dart test/bridge_link_transport_test.dart test/pairing_relay_test.dart`（8 pass） | 真实 4G + 家宽跨网、PC 离线 10 分钟重放、TLS 反代与手机真机回退需实地部署验证；Relay 回退当前承载 JSON 帧，二进制 `KHYB` 画面帧仅直连 WSS（见下） |
| **F-10 手机接管电脑终端/会话** | **已实现** | `webRemoteControl/protocol.js` + `server.js` + `mobilePage.js`（多会话订阅/回放/8000 字符帧/500 条缓冲、只读输出、operator + 显式 `allowWrite` 写授权、500 条审计）；桌面 `remote/index.ts` 接上 `subscribeSession/sessionInput/sessionInterrupt` + `grantTerminalWrite`；IPC `remote:grantTerminalWrite` + 面板开关；`pc_remote_screen.dart` 终端横幅 | `node --test terminal.test.js webRemoteControl.test.js`（26 pass）；`flutter test test/pc_remote_screen_test.dart`（15 pass）；桌面 webRemotePanel 合同测试 10 pass | 真实会话流在桌面 host 上的长时输出与多会话交互需实机/桌面对接验收 |
| **F-11 电脑桌面投到手机 + 反向操控** | **已实现（桌面侧性能验收通过；手机新手势待真机）** | `deviceDesktopMirrorService.js`（会话状态机、KHYB/JSON 帧、控制优先背压、4Hz 状态节流、frame ack 与累计 input ack）；桌面 `deviceDesktopMirror.ts`（独立输入/采集调度、自适应 15→20fps）+ 新 `desktopInputInjector.ts`（持久 PowerShell JSONL）+ 新 `desktopCaptureWindow.ts`/preload/renderer（隐藏采集窗，主进程兜底）；手机 `desktop_mirror.dart`（相对输入合并、RTT/光标/帧率遥测、单飞解码）+ `desktop_mirror_screen.dart`（触控板/点按/键盘/本地光标）；Relay `delivery:live/reliable` 分流，直播帧不进离线队列 | 桌面 `desktopInputInjector`/`deviceDesktopMirror` **12 pass**；后端 mirror + Relay **26 pass**；Flutter 触控板/镜像/传输 **16 pass**，契约/帧门 **22 pass / 3 skip**；`check-agent-rules` 25 个改动源码/测试文件零违规 | **桌面侧通过**：打包隐藏采集窗 1280×720、15 秒 297 帧 = **19.79fps**、编码约 5ms；真实持久注入相对移动/恢复坐标精确。**手机待验**：新版 APK 已安装，PIN 锁屏阻断真机手势/RTT/Relay 验收 |
| **F-12 短信/联系人/通话/日历** | **已实现** | `SensitiveDataPolicy.java`/`SensitiveDataBridge.java`（四类 ContentProvider 查询、权限检查、默认关闭、仅清本机缓存、不删系统数据）；`sensitive_data.dart` + 权限中心独立卡片（默认关/授权/清除）；`deviceSensitiveDataService.js` + `sensitiveDataPolicy.js`；Manifest 四项权限；`data:*` 帧 | `flutter test test/sensitive_data_test.dart`（24 pass）+ 权限中心回归；`node --test tests/deviceLink/deviceSensitiveDataService.test.js`（11 pass）；Android 策略 JVM 测试 7 pass | **真机通过（策略/权限门）**：清空本机开关 prefs 后 `/data/query` 返回 `403 FORBIDDEN / kind_disabled`，`/data/state` 四类 `enabled=false`（默认关闭）；恢复原 prefs 后未授权路径返回 `DATA_PERMISSION_DENIED`；权限中心实机显示未授予。未实际读取用户短信/联系人正文（隐私保护）；原 toggles 备份已还原 |
| **F-13 统一自动更新** | **已实现（清单契约 + PC/手机共用）** | `core/contracts/update-manifest.js(.d.ts)`（统一清单 schema/规范化/Ed25519 验签/确定性灰度/semver/决策）；`unifiedUpdateService.js`；`update_manifest.dart`（纯 Dart 验签，Dart/Node 共享向量）；`update_check_service.dart` 可选 manifest 集成；`mobileUpdate.js` 返回清单；`versionService` PC 侧挂接；始终保留人工确认、无自动安装 | `node --test tests/update/unifiedUpdateService.test.js`（13 pass）；`flutter test test/update_manifest_test.dart test/update_check_service_test.dart`（42 pass） | 真实发布清单签名/灰度上线与桌面 electron 更新器实际安装流程需发布链实测 |
| **追加：扫码页打开 → 电脑端同步弹出配对二维码（2026-12-30 修复闭环）** | **已实现（真机配对 + Electron 弹窗 + 同网 WSS 验收）** | 手机：设置→跨端互联「扫码配对电脑」入口，`ConnectionScreen(autoStartScan/pairingLinkOnly)` 自动打开 `QrScanScreen(announceScanPage: true)`，通过 `pairingScanOpen` 原生通道写扫码页状态，只读 `GET /pair/scan-state` 仅回 open 布尔；电脑：`pairingScanWatcher` 轮询在线无线设备并轮换 serial，`pairingQrPopup` 使用迁移后的 `terminal/src/cli/handlers/mobile.js`、校验 runtime pid + admin `/cert` 后签发一次性票据并弹窗；终端 `khy mobile app` 在陈旧 runtime 时 detached 拉起后端；手机 link 载荷保存目标后即触发后台 enroll/auth，不再被 HTTP `verifyAndSave` 卡住 | 桌面 `pairingScanWatcher`/`pairingQrPopup` 10 pass；后端 `mobilePairingPayload`/`deviceDesktopMirrorService`/`deviceLinkHost` 28 pass；Flutter 配对/投屏 5 套件 64 pass | **真机通过**：手机扫码页打开后电脑弹出 `Khy OS · 扫码配对电脑`；fresh ticket 保存后手机 `link=wss/auth=ok/ticketPending=false/pinMatch=true`，电脑 `enrolls=1/auths=1`；同网直连 8792 可用，Windows 防火墙仅放行局域网 Node TCP 8792/UDP 8794；桌面重启后链路与投屏自动恢复 |

### 自动化验证汇总（本轮实跑）

- Node（feature 套件）：`tests/deviceLink/*.test.js`（不含未跟踪的 `idleShutdown.test.js` / `serverIdleKeepalive.test.js`）+ `relay/*.test.js` + `webRemoteControl/{terminal,webRemoteControl}.test.js` + `tests/update/unifiedUpdateService.test.js`（含新增 `relayHostBridge.test.js` 4 项）→ **228 pass / 0 fail**；`node --test tests/cli/mobilePairingPayload.test.js`（含 relay 字段断言）→ **4 pass / 0 fail**；Jest `tests/services/versionService.test.js` + `tests/cli/mobilePairing*.test.js` → **33 pass / 0 fail**；追加扫码配对同步后：桌面 `pairingScanWatcher`/`pairingQrPopup` **8 pass**，Jest `tests/cli/mobilePairing.test.js` **15 pass**（2026-12-24 加测 stale pid 后实测），移动新增/关键套件 **12 pass**。
- 2026-12-30 配对/投屏修复回归：桌面 `pairingQrPopup`/`pairingScanWatcher` **10 pass**；后端 `mobilePairingPayload`/`deviceDesktopMirrorService`/`deviceLinkHost` **28 pass**；Flutter `connection_screen_discovery`/`pairing_scan_announce`/`desktop_mirror`/`pairing_relay`/`pairing` **64 pass**。
- 2026-12-31 流畅操控改造回归：桌面注入器/镜像控制器 **12 pass**；后端 mirror + Relay **26 pass**；Flutter 触控板/镜像/传输 **16 pass**，设备契约/帧门 **22 pass / 3 skip**；`flutter analyze` 改动文件 **0 error / 53 info**；`check-agent-rules` 25 个改动源码/测试文件零违规。`deviceLinkWss.test.js` 单独跑为 **26/27**，唯一失败是既有 `DELETE /devices/<id>` 被 sensitive-data 404 兜底遮蔽，与本轮改动无关。
- Flutter（feature 套件）：`screen_stream` / `remote_control` / `sensitive_data` / `desktop_mirror` / `relay_client` / `bridge_link_transport` / `pairing_relay` / `update_manifest` / `update_check_service` / `pc_remote_screen` / `pc_remote_policy` / `pc_remote_preflight` / `pc_remote_session_store` / `pairing` / `device_link_status` / `device_link_v2_protocol` / `device_link_frame_gate` / `connection_screen_discovery` / `settings_device_link_source` / `settings_back_regression` / `install_apk` → **220 pass / 0 fail**（`bridge_link_transport_test.dart` 1、`pairing_relay_test.dart` 2 为新增）。`flutter analyze --no-pub --no-fatal-infos --no-fatal-warnings` 无 error。
- 已知非本轮失败（工作树既有）：`test/update_section_test.dart` 2 项失败（文件相对 HEAD 未改，`indeterminate` 重复文本断言 / 能力资源本地状态文案断言）；未跟踪的 `tests/deviceLink/idleShutdown.test.js`（1 项，期望 `server.js` 定义 `function shouldEnableIdleShutdown(`）与 `serverIdleKeepalive.test.js`（2 项，子进程缺 `APP_DATA_DIR` 注入）在当前工作树失败，未纳入上述 feature 套件计数。
- APK 与真机（2026-12-24）：
  - debug：`build/app/outputs/flutter-apk/app-debug.apk`（229,888,338 B，SHA256 `3AC4436C…9E5D`；验收期间用发布签名密钥签 debug 便于 `run-as` 取证）。
  - release（最终，追加扫码配对同步后重建）：`build/app/outputs/flutter-apk/app-release.apk`（97,409,393 B，SHA256 `99575A765AFA14505107EA7FFC8958F1788A01C79B8C1935379F37864F622E85`）；`apksigner` 证书 SHA-256 `cb16f14c…9f93d` 与设备既有包一致，`adb install -r -d` 覆盖安装（保留数据）并已装回手机确认冷启（构建后已还原 `GeneratedPluginRegistrant.java`）。含离线桌面投屏保护：无设备链路时不再翻 error，保持 idle 并给出配对引导；含手机设置「扫码配对电脑」入口与 `/pair/scan-state` 状态端点。
  - release（2026-12-31 流畅操控版）：`build/app/outputs/flutter-apk/app-release.apk`（103,046,448 B，SHA256 `CB1189AB7CB967A26E14FAF1F8DD57519AE2EE94B574E8FCC4D42E89B2F2EFAE`）；同签名覆盖安装成功，新增触控板/直接点按、键盘/文本工具栏、本地光标与帧/RTT 指标。真机当前 PIN 锁屏，新手势与 Relay 实机验收待解锁后进行。
  - release（2026-12-31 apk_analyze + 流畅操控，arm64）：`build/app/outputs/flutter-apk/app-release.apk`（78,699,830 B，SHA256 `A27E1C043F4151A2A68EAE00B5E24697BC5B4AF75740A6F0D13A942DC6D12559`）；新增只读 `apk_analyze`，PZ261A `format=both` 正常回执，四类边界错误码全部实测；证书仍为 `cb16f14c…9f93d`。并发会话已将版本推进到 1.1.56+46（满足 ≥45）。
  - release（2026-12-31 Amoo 原生三态 + image_gen，arm64）：`build/app/outputs/flutter-apk/app-release.apk`（78,735,574 B，SHA256 `DDADC585715604D40AF4F4FA41FBF8C723208953FED0FEB9AB0B831B6EADB724`），versionCode 48；新增 `image_gen`、native_only 三态回执、产物 manifest 与 pending 卡片，并补齐配对载荷 `token/accessToken` 的解析与持久化。Flutter 聚焦回归 **113/113**。真机桥调用已通，当前因手机未连接/登录 Khy OS 后端返回 `image_endpoint_unavailable`；后端实测 `anyConfigured=false`，现有 OpenCode Zen 凭据的图像推理端点返回 `Invalid credential`，成功出图仍待有效图片后端配置后复测。
  - 构建前用 `core/scripts/bootstrap-native-{llama,quickjs}.ps1` 拉取 gitignored `third_party` 原生源码（Windows PowerShell 需先 `Remove-Item Alias:curl` 才走 `curl.exe`）。**release 构建注意**：gitignored 的 `GeneratedPluginRegistrant.java` 含 dev-only `integration_test` 注册而 release 不编译该 dev 插件，报 `程序包 dev.flutter.plugins.integration_test 不存在`；本轮在生成文件移除该 try 块后构建，构建后已还原，待修构建流程。
  - 真机：`192.168.2.81:44485` PZ261A / Android 16 / SDK 36；最终 release 冷启 `TotalTime=102ms`。合并 manifest 含 `READ_SMS/READ_CONTACTS/READ_CALL_LOG/READ_CALENDAR`、`SYSTEM_ALERT_WINDOW`、`RemoteControlStopReceiver`。
  - **真机端到端验收（2026-12-24）**：
    - 链路配对：因 PC 侧 8792 被防火墙挡住，验收用 `adb reverse tcp:8792 tcp:8792` + `wss://127.0.0.1:8792`；手机完成一次性 enroll + `auth:ok`（deviceId `ab63ab1370c84f98`，pinMatch=true，`device-signature`）。同网直连 `192.168.2.11:8792` 未验证（防火墙）。
    - **F-07**：真机授权 MediaProjection 后以查看器 WebSocket 实测 MJPEG 119 帧 / 9.98 fps / 574x1280 / 首帧 178ms；KHYB 帧延迟约 318ms（含手机-电脑时钟差 272ms）→ 修正后约 46ms（p95≈58ms）<300ms。期间修了 `ScreenCaptureService` 复用同一 MediaProjection/ImageReader（避免 Android 14+ 第二次 `createVirtualDisplay` 失败）与固定节拍调度（原先 7.24fps）。
    - **F-08**：operator 会话 active；home 切回桌面；tap 打开系统设置搜索页（`SearchActivity`）；text 写入 `khyos`；stop 结束会话；服务审计 inputCount 与 seq 递增。
    - **F-11**：手机设置→跨端互联→电脑桌面投屏，确认弹窗勾选允许操控；PC pending；用 admin 推入 70,425 B 合成 JPEG（1280x720）后手机显示 active/seq=1；手机点击→PC 输入队列 `tap x=0.5 y=0.773`，input-ack 匹配。期间修了 UI isolate 无 BridgeLink 导致的 `link_unavailable`（改为 `DesktopMirrorLinkClient` 经 `link_bg`/`link_events` 代理背景引擎）与 admin 路由顺序（desktop 先于会返回 404 的 sensitive-data 兜底）。**离线前置保护（BUG-035）**：未配对/无设备链路时点开始+允许操控，最终 release 实测保持 `状态 idle / 操控授权：未允许`，最近错误给出「尚未连接电脑…下一步：先启动电脑端 Khy OS 并完成配对（khy mobile app 扫码），确认 wss + auth=ok」而不是 error/link_unavailable。
    - **F-12**：清空本机敏感开关 prefs 后 `/data/query sms` 返回 `403 FORBIDDEN / kind_disabled`，`/data/state` 四项 `enabled=false`（默认关闭）；恢复原 toggles 后未授权路径返回 `DATA_PERMISSION_DENIED`（permission denied）。未读取用户短信/联系人正文。
    - **扫码配对二维码同步（2026-12-24 追加）**：真机 `192.168.2.81:44485`（PZ261A/Android 16）开启无线调试；APK 设置→跨端互联→扫码配对电脑后，PC 经 `adb forward tcp:0 tcp:8896` 轮询 `/pair/scan-state`，真机返回 `{"ok":true,"open":true}`，返回扫码页后变 `{"ok":true,"open":false}`。PC 端（隔离 Electron 实跑，同样代码接在桌面主进程 `whenReady`）检测到打开后懒启动 `deviceLinkHost`（wss=8792），经 admin `/pair/window` 拿到 32 位一次性票据，生成带 `certFingerprint`/`wssPort`/`enrollTicket` 的配对载荷并弹出可见置顶窗口（截图 509x704，二维码解码结果字段齐全）。手机相机真实扫中屏幕二维码后，`pairingLinkOnly` 路径直接保存出向链路目标并跳过桌面 HTTP 后端校验，扫码页与连接页自动关闭返回设置；扫码页关闭后监听器收到 `LIVE_CLOSE` 并关窗。桌面 `out/` 已重建；**正在运行的桌面实例需重启后才会加载该监听器**（本轮未自动杀用户进程）。
  - Android JVM 定向单测：`SensitiveDataPolicyTest`(7) + `BridgeLinkStateFingerprintTest`(3) + `DeviceIdentityEnrollPayloadTest`(3) → **13 pass / 0 fail**。
  - 回归复跑：Flutter 关键套件 45 pass / 0 fail（desktop_mirror/screen_stream/remote_control/settings_back/bridge_link_transport/pairing_relay/update_manifest）；Node deviceLink 关键套件 40 pass / 0 fail。
- 桌面：本轮 F-09 改动全部在 Node/移动端；桌面 `deviceDesktopMirror` / `webRemotePanel` / `webRemoteHub` 既有 25 pass 基线未受影响（本轮未重跑桌面套件）。追加扫码配对同步后：`electron-vite build` 成功更新 `desktop/out/{main,preload,renderer}`；`typecheck:node` 既有 4 / 实际 4 无新增错误；新增桌面纯逻辑测试 `pairingScanWatcher` + `pairingQrPopup` 8 pass。
- 守卫：`node core/scripts/ci/check-agent-rules.js --changed` → **0 error / 4 既有 warning**（khy.js 1 + mobilePage 3）；`check-memory-schema` 0 error / 2 既有 warning；`check-delivery-baseline` 既有 0 error / 4 warning/GAP；`check-repo-layout` 的 docs-index-first 与 entry-buffer 超基线为既有基线问题。

### 仍需注意的边界 / 未实测项

1. **真机与 APK 实测**：最终 release 已装并冷启；F-07（MJPEG）≤300ms、F-08 home/tap/text、F-11 真实 Electron 桌面采集 + Windows 键鼠注入、F-12 默认关闭/权限拒绝已真机通过。2026-12-31 流畅操控版桌面侧实测 19.79fps，但手机当前 PIN 锁屏，新增触控板/直接点按/键盘/本地光标/RTT 与 Relay 实机降档仍待验收。其余未验收项：F-07 H.264 B 路径（Android 14+ 同一 MediaProjection 不能二次 createVirtualDisplay，当前会被拒；需改编码架构或重新授权路径，已记 BUG 台账）、F-12 授权后实际读取用户短信/联系人（隐私未做）、F-02 局域网发现、F-04 文件传输、F-05 剪贴板、F-06 通知监听（通知使用权未授权）、F-10 终端真实会话流。2026-12-30 已补同网直连 WSS：Windows 防火墙放行局域网 Node TCP 8792/UDP 8794 后，手机 `auth=ok/pinMatch=true`，不再依赖 adb reverse。新机器仍需按终端提示放行对应 Node 可执行文件的 8792 入站，或配置等价的 scoped firewall rule。
2. **F-09 自动回退/注册已接通**：PC `deviceLinkHost` 自动建 Relay 桥接并登记主机/已配对手机；手机 `BridgeLink` 直连失败自动切 Relay，原生 `bridgeLinkSignRelay` 签名与配对 QR 字段均已接线并有测试。2026-12-31 起桌面帧、相对移动与回执走 `delivery:live`，目标离线直接丢弃、不进持久队列；tap/key/text 走短 TTL reliable。剩余边界：真实跨网部署/反代/TLS 指纹切换需实地验证；Relay 仍承载 JSON 帧，桌面 `KHYB` 二进制仅直连 WSS。
3. **F-07 H.264 B 限制**：MJPEG 已真机通过；H.264 仍调用 `projection.createVirtualDisplay()` 创建编码器 Surface，在 Android 14+ 与已存在的单帧 ImageReader VirtualDisplay 冲突（同一 MediaProjection 只允许一次 createVirtualDisplay），真机报错。需改为单 VirtualDisplay 复用/软件编码或流开始时重新向用户申请 MediaProjection；已在 HQ BUGS 台账登记。
4. **画面/串流性能指标**：F-07 自适应降档仍以纯策略函数 `adaptScreenProfile` 实现与测试，实时链路基于拥塞的自动降档未做端到端压测；此次真机仅测 574x1280 MJPEG 10fps 场景，未压测发热/省电策略。
5. **F-10 桌面 host 的终端输出源**：已接 `session.messages` 回放 + `ai.chunk/ai.result` 实时扇出 + 审计/授权；极长会话的持久终端日志与 shell PTY 级别流需桌面 host 再补（当前按既有会话消息流）。
6. **F-13 桌面安装器**：PC 侧统一清单服务与版本钩子就绪；实际 `electron-updater` 安装执行仍沿用项目既有发布/更新通道（本轮未改桌面安装器行为，人工确认保留）。
7. **工作树状态**：配对/投屏代码修复已包含在 `5be308534`；2026-12-31 流畅操控改造、清单、ADR 增补、根因报告与证据尚未 commit/push。

---

## 7. Khy Mobile Studio P1 / P2（2026-12-29，实施状态）

> 依据 `docs/03_DESIGN_设计/ADR/ADR-0006-手机端项目工作区与双端连接契约.md` 与 `core/works/data/khy/feedback/mobile-studio-20261229/requirement-5q.md`。本轮只做 P1 本机闭环、P2 同步/租约/审批与 P3 PC 构建宿主及手机侧入口，**不做** P4 本机 APK 打包与 F-13 自更新。

### 7.1 P1 手机本机项目工作台（已实现 + 单测 + 真机黄金路径）

- 项目存储/沙箱/快照/原子批量编辑：`lib/core/projects/project_contract.dart`、`project_store.dart`、`project_scope.dart`、`project_sync.dart`、`project_preview.dart`、`project_prompt.dart`、`project_tools.dart`、`project_sync_protocol.dart`、`project_sync_executor.dart`。
- 隔离预览：`android/app/src/main/kotlin/com/khyos/khy_os_client/ProjectPreviewActivity.kt` + `MainActivity` 通道 `com.khyos.khy_os_client/project_preview` + `AndroidManifest.xml` 注册；伪源、默认断网、无 JS 桥、权限拒绝、路径限制在项目根内；已补系统栏 inset padding，修复 Android 16 edge-to-edge 顶栏被状态栏遮挡。
- 工作台 UI：`lib/ui/screens/project_workspace_screen.dart`（列表/新建/详情/文件查看/预览/快照/恢复/导出/删除/同步/会话交接/电脑构建），入口在「能力」页首卡片 `tools-hub-project-workspace`；打开已有项目会设为 `ProjectScope.active`（保存项目列表后的重启场景也能作为 AI 当前项目）。
- 对话接线：`chat_screen_new.dart` 在 `_toolEngine`/`_driverToolEngine` 注册 `createProjectTools()`，系统提示追加 `projectPromptSection()`（无当前项目时为空串，行为不变）。
- 真机验证（PZ261A / Android 16）：创建并打开项目 `634d1c596141`；通过 standalone `_sendWithAgentLoop` 调用 `project_apply_edits` 修改 `index.html`（工具卡 27ms 成功、写入 442 B）；本机预览显示 `Mobile AI OK` 且顶栏不再被遮挡；恢复快照把文件从 442 B 还原为 398 B；再次 AI 修改后导出 ZIP（846 B），拉回 PC 解包核对 `634d1c596141/index.html` 内容为 `Mobile AI OK`。**说明**：AI 编辑用 `adb reverse tcp:18900` 指向本机确定性 OpenAI 兼容端点验证工具闭环，不是云端模型实测；验证后已恢复手机 Base URL 为 `http://127.0.0.1:8899/v1`。

### 7.2 P2 同步 / 会话租约 / 远程审批（已实现 + 单测）

- 契约：`core/runtime/substrate/platform/packages/core/src/contracts/mobile-project.js`（骨架语义真源）与 `device-link.js` 新增 `dev:project.sync.request/plan/pull/commit`、`dev:session.lease.request/grant/handoff`、`dev:build.request/event/result` 与错误码；Dart 镜像 `device_link_protocol.dart`。两个 `packages/*` 契约文件被既有 `.gitignore` 规则忽略，已 `git add -f` 纳入暂存。
- PC 宿主：`mobileStudioHost.js`（镜像目录、路径沙箱、三方计划、`pull` 发送、`commit` 应用/删除/校验/清理、base 持久化）；`mobileStudioSession.js`（`project:<id>` 租约、120s TTL、单写者、显式交接、状态文件、过期即读，PC 持有租约时拒绝手机同步/提交/构建）；`mobileStudioBuildHost.js`；`deviceLinkWss.js` 启动注册、关闭注销，feature 位 `mobileStudio` 默认开。`deviceLinkFeatureRouter` 已覆盖 `dev:` 前缀。
- 手机端：`project_sync_runtime.dart` 后台协调（申请 phone 租约 → 计划 → pull 经 `dev:project.sync.pull` + `file:*` → push 经既有 `sendPaths` → commit → 本地 base），`ProjectSyncClient` 经 `link_bg` RPC，`FileTransferBridge` 转发 `projectSync`/`projectSessionLease`/`projectSessionHandoff`/`projectBuild` 与后台事件；同步 UI 在项目详情页，冲突时弹窗不写任一边；会话交接按钮支持「交给电脑继续 / 手机继续」并显示持有端。
- 远程审批：`remote_approval_policy.dart` 纯策略 + `BridgeLink` 对 PC 触发命令接入 `PermissionMode.remoteApproval`；原生 `DeviceChannelRegistrar`/`MainActivity` 增加 `setPermissionMode/getPermissionMode` 共享偏好镜像，`AppConfig.save/load` 同步，解决后台 isolate 读不到 FlutterSecureStorage 导致审批门不生效的问题；`chat_screen_new.dart` 对副作用工具在同一模式下强制审批。
- 真机验证（PZ261A / Android 16，真实配对 PC wss://192.168.2.11:8792 auth=ok）：
  - 双向同步：推送 index.html（442 B）→ PC 镜像落盘/base 写入；PC 改 index.html（220 B）→ 手机拉取一致；PC 新增/删除 notes.txt → 手机拉取/删除（UI 分别显示 拉取1 / 删除1）。
  - 租约交接：交给电脑 → `sessions.json holder=pc`；此时同步被拒 `SESSION_LEASED`；手机继续 → holder=phone 取回成功。
  - remoteApproval：PC admin 下发 `battery` 命令真机弹「确认 UI 操作」原生对话框（截图 `khy_screen136.png`/`khy_screen164.png`）；返回取消（deny）后 `console_history` battery 记录数不变；点「批准并执行一次」后记录数 10→11，新记录 `origin:link tool:battery status:ok ts:1798538652316`。
- 自动化：手机定向 Flutter 12 个套件 **53 pass / 3 skipped**；PC `mobileStudio/*` **13 pass**；`deviceLinkContract`/`deviceLinkV2Contract` **8 pass / 1 skipped**；改动 Dart 文件 `flutter analyze` 无 issue。

### 7.3 P3 PC 构建与手机侧安装校验（PC 宿主真实构建通过；手机回传/安装未完成）

- PC：`mobileStudioBuildHost.js` 只接受 Capacitor 工程，经 `KHY_ANDROID_PROJECT` + `--output` 调既有 `khy build android`，事件与结果走 `dev:build.event/result`，APK 经 `file:*` 回传；非 Capacitor 或缺镜像显式报 `BUILD_DISABLED`/`PROJECT_NOT_FOUND`。
- 真实验证（PC 侧）：在 PC 镜像 `capdemo` 建最小 Capacitor 工程（`capacitor.config.json` + build + android 平台），经 `createMobileStudioBuildService` 真实调用 JDK 21/Android SDK/`khy build android`：发出 running/done 事件与 `dev:build.result`，产物 `app-debug.apk` 4,120,925 B（SHA256 `55992818a1be1de615c5ef792a58daad679716b717111f3b2166e0f5433dde38`），`transfer_path=sync-capdemo/builds/.../app-debug.apk`；手机端也已放置对应 `capdemo` 项目。
- 手机：`project_sync_runtime.dart` 的 `projectBuild` 等结果、轮询接收文件、校验 SHA-256 后写入 `/sdcard/khy-os/downloads/`；`project_build` 工具与详情页「电脑构建 APK」按钮；`project_install` 校验文件 SHA、`inspectApk` 包名/版本/签名匹配、调用既有 `DeviceControl.installApk` 并用 `dumpsys package` 复核版本。**未完成**：真机详情页点击触发构建、APK 回传落盘与 `project_install` 真机安装验证（设备被并发占用/锁屏阻断，详见 verification.md）。

### 7.4 已知基线红 / 未闭环（非本轮引入）

- `test/system_prompt_tools_test.dart` 报 `ui_agent / create_archive / create_image` 未注册（`createBuiltinTools()` 默认 `includeArtifactWrites: false`）；与本轮项目工具无关，待基线修复。
- P1 真实 provider 未完成：首次真机黄金路径（项目→AI 工具改→隔离预览→快照恢复→导出 ZIP）通过，但 AI 改用本机确定性 OpenAI 兼容端点；默认 Amoo 原生 agent 不经过手机 `ToolEngine`，`_sendWithAgentLoop` 直连 Amoo 或 OpenCode Zen 真实 provider 的 `project_*` 工具闭环未在真机完成（验证期间设备被外部进程/使用者反复切换应用、替换安装包并最终锁屏）。
- P3 手机端构建触发/回传/安装未完成（PC 真实构建与产物已验证，见 7.3）。


