# KhyAiHub 仓库勘察地图（只读）

> 生成时间：2026-12-21（基于本地工作副本快照；只读勘察，未修改/移动/删除任何现有文件，未安装依赖、未运行构建/测试）。
> 仓库：`https://github.com/luckykhy/KhyAiHub`（本地 `D:\Portable\1-code\Khyaihub`）。
> 分支：`feat/terminal-structure-hybrid`（main=`main`）。远端：`origin ssh://git@ssh.github.com:443/luckykhy/KhyAiHub.git`，`gitee-private https://gitee.com/luckyhaoyunkhy/khy_os_private.git`。
> 约束遵守：已读根 `AGENTS.md`；根目录无 `.aiignore`。未枚举/读取 `node_modules`、`dist`、`build`、`out`、`release`、`delivery/` 下的依赖/产物内容，也未读取 `*.apk/*.exe/*.dmg` 二进制；仅读取了必要的清单/配置/入口源码用于判定。
> 本轮唯一新建文件：`docs/architecture/MAP.md`（为写入本文件创建了 `docs/architecture/` 目录）。

## 证据基线（命令/来源）

- 顶层体积：`powershell Get-ChildItem -Force <root> | Measure-Object Length -Sum`（排除 `.git`、`node_modules` 统计口径）。
- Git：`git ls-files | find /c /v ""` => **15,557** 跟踪文件；`git count-objects -vH` => `count 13488, size 109.55 MiB, in-pack 70662, packs 7, size-pack 408.59 MiB`。
- 版本真源：`node scripts/ci/check-version-sync.js` **通过**（Main 1.3.3；AI-backend 生态 1.6.5；Browser UI shared 0.1.0）。同时警告 4 处 `bundle.mjs` stale（见 D14）。
- 工作树（会话开始快照）：已修改 6 个文件（`runtime/node/backend/src/cli/tui/*`、`src/utils/terminal/{mouseButtons,mouseMode}.*`），未跟踪 5 个文件（`tuiStdoutProxy.*`、`frameEraseLedger.*`、`terminal/khy.module.json`）；最近提交 `7388670a1 ... d5335ed97 chore(release): 发布 1.3.3`。

---

## A. 目录地图

### A1. 顶层目录表

| 目录/文件 | 所属端（判断） | 本地估算文件数 | 本地估算体积 | 是否应入库 | 证据 |
|---|---:|---:|---:|---:|---|
| `runtime/` | core（运行时/后端/平台/内核资产） | 10,713 | 123.34 MB | ✅ 源码入库；本地运行数据不入库 | `runtime/node/backend`、`runtime/node/ai-backend`、`runtime/substrate/platform`、`runtime/boot` |
| `apps/khyos-desktop/` | desktop | 19,181（apps 总） | 657.95 MB（apps 总） | ✅ 源码/配置入库；构建产物不入库 | `apps/khyos-desktop/package.json`（Electron 44 + electron-vite + React 19） |
| `delivery/channel/web/ai-frontend/` | web（AI 管理前端） | 1,951（delivery git 总的一部分） | 19,088.86 MB（delivery 本地总） | ✅ 源码入库；dist 不入库 | `delivery/channel/web/ai-frontend/package.json`、`vite.config.js` |
| `delivery/channel/web/provider-hub/` | web/桌面小工具（Electron） | 同上 | 同上 | ✅ 源码入库 | `delivery/channel/web/provider-hub/package.json` |
| `delivery/channel/khyquant/frontend/` | web + 移动壳（Capacitor APK 载体，量化） | 同上 | 同上 | ✅ 源码入库；android 构建产物不入库 | `capacitor.config.ts`（`com.khy.quant.mobile`，`webDir: dist`） |
| `delivery/channel/mobile/khy-os-client-app/` | mobile（Flutter 原生客户端） | 同上（git 跟踪 android/* 298 文件样本） | 同上 | ✅ 源码入库；`.dart_tool/`/`build/` 不入库 | `pubspec.yaml`（`khy_os_client` Flutter）、`android/app/build.gradle` |
| `delivery/channel/akshare_scripts/` | 公共/数据脚本（量化） | 同上 | 同上 | ⚠ 脚本可入库；数据/缓存不入库 | 目录存在（未读内容，遵守 delivery 约束） |
| `delivery/extension/` | 公共扩展（L5/L6） | 同上 | 同上 | ✅ 源码入库；打包 exe 不应入库 | `delivery/extension/tools/khy-markdown/KhyosMarkdown.exe` **已被 git 跟踪**（风险） |
| `works/` | 工程产物/数据/证据（横切） | 75,414 | 2,473.99 MB | ⚠ 仅必要证据/清单入库；`works/data` 不应入库 | `works/data` 2,134.46MB/69,995 文件 |
| `entries/` | 构建产物单一根（横切） | 288 | 518.17 MB | ❌ 可再生构建产物不应入库（登记表/README 例外） | `entries/electron` 418.52MB，`entries/pip` 69.74MB，`entries/executables` 23.72MB |
| `dist/` | 产物 | 8 | 434.75 MB | ❌ 不应入库 | `.gitignore` 已忽略 `dist/` |
| `docs/` | 公共文档（横切） | 2,315 | 64.49 MB | ✅ 文档入库；站点生成物按规则 | `docs/00_INDEX_文档索引.md` |
| `scripts/` | 公共工程脚本（横切） | 680 | 7.47 MB | ✅ 入库 | `scripts/ci/*`、`scripts/release/*` |
| `.github/` | 公共 CI/治理 | 31 | 0.30 MB | ✅ 入库 | `dual-channel-release.yml`、`docker.yml`、`pr-gate.yml` 等 |
| `.cache/` | 缓存 | 180 | 39.92 MB | ❌ 不应入库 | 顶层存在 |
| `.workbuddy/` / `.zcode/` / `.stepcode/` / `.clinerules` / `.cursor/` | AI 工具本地态/配置 | 54 / 107 / 2 / 1 / 1 | 11.21 / 2.30 / 0.02 / 0 / 0 MB | ⚠ 个人工具态不应入库；团队约定再定 | 顶层存在 |
| `node_modules/` | 依赖（本地） | 未枚举（禁止） | 未测 | ❌ 不应入库 | 根目录存在；`.gitignore` 忽略 |
| `package-lock.json` / `pnpm-lock.yaml` | 锁文件 | 1 / 1 | 0.95 / 0.49 MB | ⚠ 取决于包管理器决策（E10/E11） | 根目录并存 |
| `vibe_images/` | 素材/不明 | 9 | 16.78 MB | ⚠ 建议移出主仓库或 LFS | 顶层存在 |
| 根入口/配置（`khy.bat`/`khy.sh`/`docker-compose.yml`/`Dockerfile`/`pyproject.toml`/`README.md` 等） | 公共入口/发布 | 若干 | <0.2 MB 合计 | ✅ 入库 | 根目录清单 |

> 体感说明：`delivery/` 本地 19GB 但 git 仅 1,951 文件；`works/` 本地 75k 文件但 git 仅 697。说明大量本地依赖/产物/数据未入库但污染工作区与扫描成本。

### A2. 体积来源 Top 20（本地实测）

| # | 路径 | 体积 | 文件数 | 判定 | 建议 |
|---:|---|---:|---:|---|---|
| 1 | `delivery/` | 19,088.86 MB | 21,736 | 源码 + 本地依赖/产物/数据混杂 | 保留源码；清理未跟踪依赖/产物；输出统一到可忽略目录 |
| 2 | `works/data/` | 2,134.46 MB | 69,995 | 运行时/本机数据 | **不入库**；迁到 `KHY_DATA_HOME`/数据盘，按 DATA-LOCATIONS 管理 |
| 3 | `apps/` | 657.95 MB | 19,181 | 桌面端源码 + 本地构建残留 | 保留源码；清理 out/dist-electron/node_modules 缓存 |
| 4 | `entries/electron/` | 418.52 MB | 96 | 构建产物 | 可删除重建 |
| 5 | `dist/` | 434.75 MB | 8 | 构建产物 | 可删除重建 |
| 6 | `works/brand/` | 169.43 MB | 4,812 | 品牌素材 | 评估是否必须留主仓；可 LFS/独立资产仓 |
| 7 | `works/design/` | 123.45 MB | 264 | 设计资产 | 同上 |
| 8 | `runtime/` | 123.34 MB | 10,713 | 核心源码（含少量本地数据） | 保留源码；排查本地数据目录 |
| 9 | `entries/pip/` | 69.74 MB | 27 | 构建产物 | 可删除重建 |
| 10 | `docs/` | 64.49 MB | 2,315 | 文档 | 保留；注意 html 孪生/站点资产体积 |
| 11 | `.cache/` | 39.92 MB | 180 | 缓存 | 可删除 |
| 12 | `entries/executables/` | 23.72 MB | 2 | 构建产物 | 可删除重建 |
| 13 | `works/ship/` | 20.03 MB | 31 | 发布/打包清单与脚本资产 | 保留清单；产物不留 |
| 14 | `vibe_images/` | 16.78 MB | 9 | 素材/不明 | 建议移出主仓库 |
| 15 | `.workbuddy/` | 11.21 MB | 54 | 工具本地态 | 不入库 |
| 16 | `scripts/` | 7.47 MB | 680 | 工程脚本 | 保留 |
| 17 | `works/record/` | 5.76 MB | 172 | 记录证据 | 按治理规则保留必要部分 |
| 18 | `entries/apk-unpack/` | 4.45 MB | 63 | 解包产物 | 可删除 |
| 19 | `.zcode/` | 2.30 MB | 107 | 工具本地态 | 不入库 |
| 20 | `entries/workflow-out/` | 1.26 MB | 7 | 工作流产物 | 可删除 |

**已确认的 Git 跟踪可疑产物（`git ls-files` 命中）**：
- `delivery/extension/tools/khy-markdown/KhyosMarkdown.exe`
- `runtime/node/ai-backend/test/fixtures/coze/sample-linear.zip`
- `delivery/channel/khyquant/frontend/public/wasm/khy-math-demo.wasm`（二进制 wasm，是否算源码/资产需决策）

---

## B. 四端与核心

### B3. 每一端的技术栈 / 入口 / 命令 / 输出

| 端 | 技术栈 | 入口文件（证据） | 开发/构建/打包命令（证据） | 输出目录（证据） |
|---|---|---|---|---|
| Core / CLI / Backend（连接核心） | Node.js (CJS) + Express 4 + ws + Sequelize/SQLite/PG + Ink/React(TUI)；Python launcher | `runtime/node/backend/bin/khy.js`（CLI）；`runtime/node/backend/server.js`（HTTP+WS，`server.listen`）；`runtime/substrate/platform/khy_platform/cli.py`（Py 入口） | `npm start/dev/cli`（`runtime/node/backend/package.json`）；根 `khy.bat`/`khy.sh`；`docker compose up -d --build` | 运行时无固定 dist；发布由 `scripts/release/*`、`works/ship/*` 产出到 `entries/`/`dist/` |
| Core / AI Backend（daemon） | Node.js + Express + ws，独立版本轨道 | `runtime/node/ai-backend/server.js`（package main/exports） | `npm run dev/start`（`runtime/node/ai-backend/package.json`）；compose profile `ai/web` | 运行进程/镜像 |
| Web（AI 管理前端） | Vue 3 + Vite 5 + Pinia + Element Plus + xterm | `delivery/channel/web/ai-frontend/src/*`；`vite.config.js` | `npm run dev/build/preview/test/lint`（`delivery/channel/web/ai-frontend/package.json`） | Vite 默认 `dist/`（前端目录） |
| Web（Provider Hub） | Electron + electron-vite + TS | `delivery/channel/web/provider-hub/package.json`（`main: dist/main/index.js`） | `npm run dev/build/start/test` | `delivery/channel/web/provider-hub/dist` |
| Desktop（KhyOS Desktop） | Electron 44 + electron-vite 5 + React 19 + TS + xterm/monaco | `apps/khyos-desktop/src/main/index.ts`；`src/preload/index.ts`；`src/renderer/*`；`electron.vite.config.ts` | `npm run dev/build/electron:build/test/typecheck`（`apps/khyos-desktop/package.json`） | `out/`（app 内，electron-vite）；安装包 `../../entries/electron/dist-electron`（package.json build.directories.output） |
| Mobile A（KhyOS Flutter 客户端） | Flutter/Dart + Riverpod/GoRouter/Dio/WS/sqflite + Android Kotlin/Gradle + CMake(原生) | `delivery/channel/mobile/khy-os-client-app/lib/*`；`pubspec.yaml`；`android/app/build.gradle` | `flutter run`（README）；发布 `scripts/release/build-android.ps1 -ApkOnly`（README） | Flutter/Gradle `build/`（本地，gitignore）；APK 由脚本产出 |
| Mobile B（KHY-Quant Capacitor） | Vue 3 + Vite + Capacitor 8 Android | `delivery/channel/khyquant/frontend/src/*`；`capacitor.config.ts`（`webDir: dist`） | `npm run dev/build/mobile:sync/mobile:apk:debug/mobile:apk:release`（`delivery/channel/khyquant/frontend/package.json`） | Web `dist/`；Android Gradle 输出 |

### B4. APK 是如何生成的？

**仓库存在两条 APK 路线（并存，不是同一个产品壳）：**

1. **KhyOS Client（Flutter 原生）** —— `delivery/channel/mobile/khy-os-client-app/`
   - 证据：`pubspec.yaml`（Flutter SDK、Riverpod、Dio、web_socket_channel、sqflite 等）；`android/app/build.gradle`（`com.android.application` + Kotlin + Flutter Gradle Plugin + CMake 外部原生构建 `src/main/cpp/CMakeLists.txt`；`abiFilters 'arm64-v8a'` cmake；packaging 排除 `lib/x86_64/**`）；`android/settings.gradle.kts`。
   - 形态：**原生 Flutter 应用**（不是网页套壳）。README 说明原生侧含 llama.cpp/mtmd/quickjs-ng 等，日常用 `flutter run` 热重载；发布才走 `build-android.ps1`。

2. **KHY-Quant Mobile（Capacitor 套壳）** —— `delivery/channel/khyquant/frontend/`
   - 证据：`capacitor.config.ts`（`appId: com.khy.quant.mobile`, `appName: KHY-Quant`, `webDir: 'dist'`, `cleartext: true`，注释“Load from local webDir... Users configure backend URL on login page”）；`package.json` 脚本 `mobile:apk:debug` = `npm run mobile:sync && cd android && ./gradlew assembleDebug`。
   - 形态：**Capacitor Web 套壳**。复用同一套 Vue 前端源码（`src/` + Vite build 到 `dist/`，再 `cap sync android`）。

### B5. “连接核心”目前是什么形态？四端如何连接？

**没有单独叫“连接核心”的目录；实际核心是分层运行时：**

| 层 | 形态 | 证据 | 职责（代码可见） |
|---|---|---|---|
| Python 启动器 | PyPI 包入口/引导层 | `runtime/substrate/platform/khy_platform/cli.py`；`pyproject.toml`（`khy-os` 1.3.3，`khy = khy_platform.cli:main`） | 找 Node/后端、初始化、启动 Node CLI |
| Node 主后端（产品本体） | 服务 + CLI 运行时（同一代码基） | `runtime/node/backend/bin/khy.js`；`server.js`（Express+WS，`/api/*` 挂载，`WebSocket.Server`，listen） | CLI/TUI、HTTP API、WebSocket、AI 网关、会话/任务/记忆/插件/MCP/通道/管理 |
| AI 管理 daemon（ai-backend） | 独立服务（独立版本轨道） | `runtime/node/ai-backend/server.js`；compose service `ai-backend:9090`；前端代理分流 | 管理面 daemon（workflow/marketplace/plugins/user-gateway 等） |
| AI Gateway（后端内模块） | 进程内服务模块 | `runtime/node/backend/src/services/gateway/aiGateway.js` + `adapters/*` + `aiGatewayGenerateMethod.js` | 多供应商路由、熔断/限流/故障转移/协议适配 |
| 共享包 | workspace 包 | `pnpm-workspace.yaml`/根 package.json：`@khy/shared`、`@khy/ui-shared`、`@khy/plugin-sdk`、`@khy/core` | 共享基础设施、UI 契约、插件 SDK |

**四端连接方式（证据）：**

| 端 | 连接方式 | 证据 |
|---|---|---|
| CLI/TUI | 进程内调用 + 本地 Node 运行时 | `khy` -> Python launcher -> `runtime/node/backend/bin/khy.js`；`router.js`/`repl.js` |
| Web AI-Frontend | HTTP `/api` + WS `/ws`（Vite 代理分流到 web backend 3000 / daemon 9090） | `delivery/channel/web/ai-frontend/vite.config.js`：daemon-only namespaces、`/api` -> web backend、`/ws` -> daemon、`/ws/cross-platform` -> web backend |
| Desktop | Electron 主进程拉起/监督本地 host/scheduler/gateway；读取本地运行时文件；IPC | `apps/khyos-desktop/src/main/index.ts`（`startHostProcess/startSchedulerProcess`、`gatewayWatchdog`、`proxyStatus`、`hostSupervisor`）；`keyManager/proxyStatus.ts` 读 dataHome `proxy_server_runtime.json`/auth 文件 |
| Khyquant Web 前端 | HTTP `/api` + WS `/ws` 代理到后端 | `delivery/channel/khyquant/frontend/vite.config.js`（`/api` http proxy，`/ws` ws proxy，目标 `VITE_BACKEND_HOST/PORT`） |
| KhyOS Flutter Mobile | 出向 WebSocket/桥接（BridgeLink）+ 本地服务/日志/消息中心；HTTP 能力（dio） | `delivery/channel/mobile/khy-os-client-app/lib/core/services/bridge_link.dart`（出向 WS、auth/pong/状态上报）；`bridge_link_tls.dart`；`pubspec.yaml`（`dio`/`web_socket_channel`） |
| KHY-Quant Capacitor Mobile | WebView 加载本地 `dist`，运行时配置后端 URL 访问 API/WS | `capacitor.config.ts`（`webDir: dist`，cleartext true；登录页配置 backend URL） |

### B6. 四端重复代码 / 同功能多份实现

| 重复点 | 文件/位置（证据） | 观察 | 哪一份更完整（初判） |
|---|---|---|---|
| 移动端两套 | `delivery/channel/mobile/khy-os-client-app/`（Flutter） vs `delivery/channel/khyquant/frontend/android` + `capacitor.config.ts`（Capacitor） | 都能产 APK，但技术栈/产品对象不同 | **不应合并**；先决策产品边界（Khy OS 客户端 vs KhyQuant 交易端） |
| Web 前端两套 | `delivery/channel/web/ai-frontend/`（Vue 管理台） vs `delivery/channel/khyquant/frontend/`（Vue 量化前端） | 都是 Vue+Vite，业务域不同 | 各自领域完整；可抽 `@khy/ui-shared`/协议层 |
| “后端”两套 | `runtime/node/backend/`（主） vs `runtime/node/ai-backend/`（daemon） | 都是 Node/Express/WS；版本轨道不同（1.3.3 vs 1.6.5） | `runtime/node/backend` 更完整（CLI/网关/大量 routes/services）；ai-backend 是管理面/daemon 子集 |
| Electron 两套 | `apps/khyos-desktop/`（主桌面） vs `delivery/channel/web/provider-hub/`（provider hub） | 都是 Electron | desktop 更完整；provider-hub 是专用工具 |
| 网关/代理状态逻辑 | `runtime/node/backend/src/services/gateway/*` vs `apps/khyos-desktop/src/main/keyManager/*` | desktop 有本地 proxy 发现/拉起 | 后端 gateway 为运行真源；desktop 为编排/消费侧（应保持薄） |
| 品牌资产同步 | `apps/khyos-desktop` predev/build 调 `sync-pet-assets`；`delivery/channel/web/ai-frontend` predev/build 也调 `scripts/brand/sync-pet-assets.mjs` | 同资产多端同步 | `scripts/brand/*` 作为真源更合理 |
| API/WS 连接配置 | `runtime/node/backend/src/constants/serviceDefaults.js` vs `web/ai-frontend/backendDiscovery.mjs`（注释称“镜像”） vs `khyquant/frontend/vite.config.js` env 注入 | 已出现“需锁步镜像值”注释 | `serviceDefaults.js`/env/运行时发现为真源；前端镜像应生成或集中 |

---

## C. 必须保持不变的不变量

### C7. 对外 API / 协议 / 事件定义所在文件（抽样）

- 后端 HTTP 挂载：`runtime/node/backend/server.js`（大量 `app.use('/api/...')`）。
- WS 协议/升级：`runtime/node/backend/server.js`（`WebSocket.Server`、upgrade/path 分发）；desktop 注释表明 daemon `/ws` 期望 `auth_ok` + `khyos_*` frames（`apps/khyos-desktop/src/main/index.ts`）。
- AI 网关协议/适配器：`runtime/node/backend/src/services/gateway/aiGateway.js`、`adapters/*`、`aiGatewayGenerateMethod.js`、`*_routing*`。
- CLI 命令契约：`runtime/node/backend/src/cli/router.js`、`aliases.js`、`commandAutoRegistry.js`、`repl.js`。
- OAuth/SSO/生态契约：`runtime/node/backend/src/routes/oauth.js`、`sso.js`、`.env.example`（`KHY_OAUTH_*`/`KHYOS_SSO_*`）。
- Desktop IPC：`apps/khyos-desktop/src/main/index.ts`（ipc 注册）+ `src/preload/index.ts`。
- Mobile 桥接协议：`delivery/channel/mobile/khy-os-client-app/lib/core/services/bridge_link.dart`、`bridge_link_tls.dart`、`message_center_codec.dart`。

### C8. 配置文件路径 / 用户数据目录 / 环境变量清单

- 环境变量模板：根 `.env.example`（端口、JWT、AI keys、Amoo/OpenClaw、OAuth/SSO、生态注册表、desktop update URL）。
- 端口/域名真源：`runtime/node/backend/src/constants/serviceDefaults.js`（`CLOUD_DEFAULT_ENDPOINT`、`AI_BACKEND_DEFAULT_PORT`、`BACKEND_PORT/HOST`、`REMOTE_DEFAULT_PORT` 等）。
- 数据家：`runtime/node/backend/src/utils/dataHome.js`（README/AGENTS 指向）；便携模式 `.portable` + `works/data/khy/*`；旧 `~/.khyquant/` 兼容。
- Python/后端 env 加载：`khy_platform/cli.py`（canonical env / dataHome pin）；`server.js`（dotenv + pinDataHome + ensureJwtSecret）。
- Desktop 设置/数据：`apps/khyos-desktop/src/main/settingsStore.ts`、`keyManager/keyStore.ts`、`main/index.ts` 使用 dataHome/proxy runtime。
- 关键 env（样本）：`KHY_HTTP_PORT/KHY_AI_PORT/KHY_WEB_PORT`、`JWT_SECRET`、`KHY_DATA_HOME`、`KHY_ENV_FILE`、`PORT`、`AI_FRONTEND_HOST/PORT`、`VITE_BACKEND_HOST/PORT`、`KHY_REMOTE_PORT`、`KHY_OPENCLAW_*`、`KHY_AMOO_*`、`DESKTOP_UPDATE_URL`。

### C9. Android / Electron 打包配置文件与硬编码路径

- Electron desktop：`apps/khyos-desktop/package.json`（appId `com.khy-os.desktop`，产物 `../../entries/electron/dist-electron`，win nsis/portable，publish `${env.DESKTOP_UPDATE_URL}`）；`electron.vite.config.ts`。
- Flutter Android：`delivery/channel/mobile/khy-os-client-app/android/app/build.gradle`（namespace/appId、compileSdk 36、CMake、ABI 过滤、canary）；`android/settings.gradle.kts`。
- Capacitor Android（KHY-Quant）：`delivery/channel/khyquant/frontend/capacitor.config.ts`（appId/name/webDir）；`android/*` 存在。
- 硬编码/耦合风险点：desktop 输出路径硬编码到 `../../entries/electron/dist-electron`；desktop main 硬编码回溯 `runtime/node/backend/.../resolveGatewayEnvPaths.js`；web frontend 代理硬编码 daemon/web 分流名单；Capacitor 默认 local dist + cleartext。

### C10. CI / 发布脚本 / 版本号来源

- CI workflows：`.github/workflows/dual-channel-release.yml`、`docker.yml`、`pr-gate.yml`、`native-ci.yml`、`frontend-ci.yml`、`codeql-analysis.yml`、`build-executables.yml` 等（共 12 个 yml）。
- 发布脚本：`scripts/release/*`（`publish-dual.sh`、`release-gate.js`、`build-pip-dist.js`、`build-platform-wheel.*`、`sync-dist.js` 等）。
- 版本真源（`scripts/ci/check-version-sync.js`）：主轨道 4 源（`pyproject.toml`、`works/ship/npm/package.json`、`runtime/node/backend/package.json`、`works/ship/modules/modules.json`）= 1.3.3；ai-backend 生态 3 源 = 1.6.5；ui-shared 3 源 = 0.1.0。

---

## D. 现状与风险

### D11. 现有测试与冒烟方式 / “能启动+核心流程跑通”命令

| 端/层 | 现有测试/检查（证据） | 冒烟/启动命令（证据） |
|---|---|---|
| Backend | `npm test`/`test:node`/`test:node:src`/`test:tui`/`test:all`（`runtime/node/backend/package.json`） | `node runtime/node/backend/bin/khy.js`；`npm run cli`；`node server.js`；`khy doctor` |
| AI Backend | `npm run dev/start`；未见 test 脚本 | `npm --prefix runtime/node/ai-backend start`；compose profile `ai` |
| Web AI-Frontend | `npm run dev/build/test/test:node/lint/check:env` | `npm --prefix delivery/channel/web/ai-frontend run dev`（需后端/daemon） |
| Khyquant Frontend | `npm run dev/build/test/lint/mobile:*` | `npm run dev`；`npm run mobile:apk:debug` |
| Desktop | `npm run dev/build/test/typecheck/typecheck:all`（大量 node tests） | `npm run dev`（electron-vite） |
| Flutter Mobile | `flutter_test`/`integration_test` 依赖；README 给出流程 | `flutter run`；发布 `scripts/release/build-android.ps1 -ApkOnly` |
| Repo 门禁 | `check:layout`/`check:structure-lock`/`check:hygiene`/`rules:gate`/`check-agent-rules.js --changed` | AGENTS/README 建议提交前跑 |

> 未运行任何测试/构建（只读约束）。结论基于清单与源码静态证据。

### D12. 已提交进 Git 历史的大文件/产物

- 当前跟踪可疑产物：`delivery/extension/tools/khy-markdown/KhyosMarkdown.exe`、`runtime/node/ai-backend/test/fixtures/coze/sample-linear.zip`、`delivery/channel/khyquant/frontend/public/wasm/khy-math-demo.wasm`。
- 历史层面：pack 408.59 MiB / 70,662 in-pack objects。**未做全历史大对象枚举**（`git rev-list --objects --all` + 尺寸排序可能较慢/输出大，本轮未执行）。
- 风险：若历史曾提交 apk/安装包/依赖/数据，只有 `git filter-repo` 能真正瘦身；删当前文件不减 pack。

### D13. 包管理器 / TS 配置 / 工作区现状

- **包管理器混用**：根声明 `packageManager: pnpm@10.18.0` + `pnpm-workspace.yaml` + `pnpm-lock.yaml`；同时根有 `package-lock.json`（0.95MB）。AGENTS 说明独立构建子项目仍可能用 npm。
- **工作区部分存在**：pnpm workspace 覆盖 shared/core/ui-shared/plugin-sdk、backend、ai-backend、ai-frontend、provider-hub、khyquant/frontend、khy-markdown；**不含** `apps/khyos-desktop`、Flutter mobile。
- **TypeScript 配置**：`tsconfig*.json` 13 个（排除 node_modules）。
- **多语言并存**：Node/TS + Python（PyPI launcher）+ Flutter/Dart + Android Gradle/Kotlin/CMake。

### D14. 隐式依赖 / 动态 require / 硬编码路径 / 现场风险

- 动态加载/自愈：`bin/khy.js` 早期注入 compile cache / windows spawn hardening / module self-heal；`server.js` 大量延迟 require。
- 跨目录硬编码路径：desktop main 读取 `runtime/node/backend/src/utils/resolveGatewayEnvPaths.js`（绝对回溯路径）；desktop 打包输出 `../../entries/electron/dist-electron`。
- 前端代理硬编码分流：`ai-frontend/vite.config.js` 把 daemon-only namespaces 与 `/ws` 固定分流到 9090/3000。
- 运行时/产物污染：`works/data` 2.13GB、`entries/` 518MB、`dist/` 435MB、`.cache/` 40MB。
- 版本/产物漂移：`check-version-sync.js` 报告 4 处 `bundle.mjs` stale（`KHY_BUNDLE_STRICT=1` 才 fail）。
- **工作树已脏**：TUI/mouse 相关 6 个已改 + 5 个未跟踪文件；整理前必须先决定隔离/提交/暂存策略。
- 编码观测：部分中文源码文件在终端 `type/findstr` 输出出现 mojibake（疑 Windows 代码页显示问题）；本次未改文件编码。

---

## E. 需要你决策的问题（按重要性排序）

| # | 问题 | 可选项 | 推荐 | 为什么 |
|---:|---|---|---|---|
| 1 | “连接核心”边界指什么？ | A) `runtime/node/backend` + `runtime/substrate/platform` + shared packages 作为核心；B) 只抽 `gateway+session+provider` 新 SDK；C) backend+ai-backend 合并成一个核心服务 | **A（第一阶段）** | 现有代码已围绕 backend 运行；先物理分层，不先做语义重构 |
| 2 | Core 是“可独立部署服务”还是“可嵌入库”？ | A) 服务优先；B) 库优先；C) 双形态（服务 + SDK） | **C** | 现状已是双形态：CLI/desktop 本地拉起，web/mobile 远程接入 |
| 3 | 四端最终是哪四个？ | A) Web / Desktop / CLI / Mobile(Flutter)；B) Web / Desktop / CLI / Mobile(KHY-Quant Capacitor)；C) 5 端并存（两种 Mobile） | **先定 A 或 C，别默认 B** | Flutter 客户端与 Capacitor 量化 APK 产品对象不同 |
| 4 | Desktop/Mobile 与 Web 的共享目标 | A) 只共享协议/SDK/类型/配置真源；B) 共享业务逻辑+UI 组件；C) Web 套壳复用同一前端 | **A 起步，Vue 系局部 B** | Desktop=React/Electron，Web=Vue，Mobile=Flutter；UI 强共享成本高 |
| 5 | “拆 4 个项目”的含义 | A) Monorepo 内 4 个 app/package；B) 4 个独立仓库；C) Monorepo + 按需镜像发布仓库 | **C** | 你需要降耦合/降上下文/可发版；完全独立仓库会放大版本与契约漂移 |
| 6 | `delivery/`（19GB 本地）怎么处理？ | A) 保留源码，清理依赖/产物并强化 ignore；B) 拆子仓/子模块；C) 只留源码子集，资产外置 | **A 短期，C 中期** | git 仅 1,951 文件，但本地 19GB 影响体验 |
| 7 | `works/data`（2.13GB/70k 文件）怎么处理？ | A) 本地保留但严格 ignore；B) 迁到独立数据盘并用 `KHY_DATA_HOME`；C) 清理历史快照 | **B** | 运行/证据数据，不是源码；最大体积源 |
| 8 | APK/安装包发布渠道 | A) GitHub Releases；B) 自家服务器/对象存储；C) 两者都要 | **请明确指定** | desktop 有 `DESKTOP_UPDATE_URL`；mobile 有 build 脚本但发布落点未闭环 |
| 9 | 整理期间是否冻结功能开发？ | A) 冻结 2-4 周，仅整理+冒烟；B) 半冻结（只修阻断 bug）；C) 不冻结 | **A 或 B** | 当前工作树已脏、结构复杂，不冻结不可验证 |
| 10 | Git 历史/旧 clone 地址是否必须保留？ | A) 必须保留历史与地址；B) 保留旧仓库只读，新仓承载整理；C) 可重写历史（filter-repo） | **B（若要瘦身）/A（若要零风险）** | pack 已 409MB；真正瘦身需改历史，影响 clone/fork |
| 11 | 包管理器统一策略 | A) 统一 pnpm；B) 保留 npm lock 并行；C) 分治（pnpm + flutter + gradle，边界写清） | **C** | 根已是 pnpm workspace，但 Flutter/Android/npm 遗留真实存在 |
| 12 | 根 `package-lock.json` 与 `pnpm-lock.yaml` 并存如何处置？ | A) 以 pnpm 为准删 package-lock；B) 反之；C) 暂时双留但禁止新增 | **C -> A（确认后）** | 先确认 CI/发布实际依赖哪一个 |
| 13 | 是否保留 `runtime/node/ai-backend` 独立服务？ | A) 保留独立（独立版本轨道）；B) 并入 backend；C) 保留契约后替换实现 | **A（短期）** | 已有 1.6.5 轨道、compose profile、前端代理分流 |
| 14 | KHY-Quant 是 Khy OS 内部产品还是外部独立产品？ | A) 内部一等公民；B) 独立产品但连接 Khy OS；C) 完全拆出仓库 | **B（按 AGENTS/定位）** | AGENTS 明确“khyquant 是独立项目，连接 Khy OS 使用，非内置组成” |
| 15 | `entries/`、`dist/`、`.cache/`、`works/data` 的清理权限 | A) 只给清理脚本不执行；B) 允许可逆清理（隔离到 housekeeping，不删除）；C) 禁止动 | **B** | 24GB 体感主要来源；AGENTS 要求只隔离不删除 |

---

## 直接回答你的 6 个问题

### 1) “连接核心”的业务职责是什么？是否需要独立部署（服务端）还是作为库被四端引入？

**业务职责（证据）**：它不是一个单独命名的包，而是以 `runtime/node/backend` 为主体的 Khy OS 运行时：CLI/TUI 入口（`runtime/node/backend/bin/khy.js`、`src/cli/router.js`）+ HTTP/WS 服务（`server.js`，`/api/*` + `WebSocket.Server`）+ AI 网关/多供应商路由与容错（`src/services/gateway/aiGateway.js`、`adapters/*`）+ 会话/任务/记忆/插件/MCP/通道/管理路由（`src/routes/*`、`src/services/*`）。`runtime/substrate/platform/khy_platform/cli.py` 负责 Python 启动引导；`runtime/node/ai-backend` 是独立管理 daemon（1.6.5 轨道）。README 也定义为“壳（CLI/TUI）→ 漏斗（工具唯一出口）→ 网关（多供应商路由）”。

**部署形态**：**双形态**（既服务又可被本地引入/拉起）。
- 独立部署：`node server.js` / Docker Compose（默认 backend 服务，`/health`）。
- 本地嵌入/拉起：CLI 由 Python launcher 拉 Node；Desktop 主进程监督 host/scheduler/gateway（`apps/khyos-desktop/src/main/index.ts`）；Web/Mobile 通过 HTTP+WS 接入。
结论：不应把它设计成“纯前端 SDK”；应是“可独立部署的核心服务 + 可本地编排的运行时 + 可复用的协议/SDK 层”。

### 2) 四端的关系：桌面端 / 移动端是“网页套壳”，还是各自独立实现？希望整理后它们共享多少代码（UI 共享？仅共享逻辑？）？

- **Desktop**：**独立 Electron 实现**（Electron main/preload/renderer + React/Vite + xterm/monaco），不是简单网页套壳；但会编排本地后端/网关。
- **Mobile**：**两套并存**。
  - `delivery/channel/mobile/khy-os-client-app`：**Flutter 原生实现**（Dart + Android Kotlin/Gradle + CMake 原生），不是套壳。
  - `delivery/channel/khyquant/frontend`：**Vue Web + Capacitor 套壳**（`webDir: dist`，gradlew assemble）。
- **Web**：Vue Web 前端（管理台）与 Khyquant Web 前端各自独立实现。
- **共享建议**：优先共享**协议/SDK/配置真源/鉴权/接口类型**（A）；Vue 系（AI 前端 + Khyquant web/capacitor）可局部共享 UI/组件（B 的局部）；Flutter 与 React/Vue 不做 UI 共享。

### 3) “拆 4 个项目”的目的是什么？（供他人单独 clone、单独发版、减少 AI 上下文、团队分工）——这决定用 Monorepo + 镜像仓库，还是真正独立仓库。

从现状看（24GB 本地、15,557 跟踪文件、19GB delivery 本地混杂、双后端/双移动/多前端、pnpm+flutter+gradle 并存），最实际的目的应是：**减少 AI 上下文与构建干扰 + 明确发版边界**，其次才是单独 clone。

**建议：Monorepo 主仓 + 清晰子项目边界 + 按需镜像发布仓库（C）**。
- Monorepo 解决共享契约/版本同步/原子改动。
- 镜像仓库解决“只想 clone 某一端/对外发布”。
- 真正独立仓库只建议给边界已清晰的外部产品（如 KhyQuant）在契约版本化之后再做。

### 4) 团队与工具：只有你一个人吗？用哪些 AI 编码工具（Claude Code / Codex / Cursor / GLM Coding 等）？本机包管理器偏好？

仓库内可见痕迹（不能等同团队事实）：`CLAUDE.md`、`AGENTS.md`、`.clinerules`、`.cursor/`、`.zcode/`、`.workbuddy/`、`.stepcode/`，说明项目至少兼容/使用过多种 AI 编码工具；但**无法从仓库证明当前团队规模**。

包管理器现状：根 `packageManager: pnpm@10.18.0` + `pnpm-workspace.yaml` + `pnpm-lock.yaml`，同时存在 `package-lock.json`；移动端是 Flutter/Gradle。建议：**JS 主包管理器以 pnpm 为准（与根声明一致），npm 仅限遗留子项目且不再新增 lock；Flutter/Gradle 保持原生工具链**（分治，但边界写清）。

### 5) 可以接受的代价：整理期间是否允许几周内冻结功能开发？是否必须保留全部 Git 历史与旧 clone 地址可用？

这是需要你拍板的业务约束。我基于现状给建议：
- **建议半冻结 2 周**：只修阻断 bug，禁止功能并行；否则当前脏工作树 + 大体量本地产物 + 双移动/双后端会让迁移无法验证。
- **建议默认保留 Git 历史与旧 clone 地址**。若要真正瘦身 409MB pack/清理历史大文件，再单独立项做 `git filter-repo`（会破坏旧 clone/fork，需要迁移公告与强制同步）。

### 6) 发布渠道：APK / 安装包现在放哪里（GitHub Release？自家服务器？），delivery/ 是否必须留在仓库里？

**仓库内可见线索**：
- `.github/workflows/dual-channel-release.yml`、`docker.yml`、`build-executables.yml` 等。
- Desktop `apps/khyos-desktop/package.json` publish 使用 `${env.DESKTOP_UPDATE_URL}`；根 `.env.example` 默认 `DESKTOP_UPDATE_URL=https://update.khyquant.top/desktop`。
- Flutter README：发布走 `scripts/release/build-android.ps1 -ApkOnly`。
- Capacitor：有 `mobile:apk:debug/release` 脚本。
但仓库里**没有一份明确的“APK/安装包最终发布落点清单（哪个渠道发哪个制品）”**。

**`delivery/` 是否必须留仓库**：`delivery/channel` 与 `delivery/extension` 的**源码/配置**应留（它们是 L4/L5/L6 代码）；但 `delivery/` 下 19GB 的本地依赖/构建产物/数据不应作为仓库内容存在。建议把“源码必须留”和“本地产物必须清”分开决策。  

（需要你明确：APK 是发 GitHub Releases、对象存储/自家服务器，还是两者都发；desktop 是否继续走 `update.khyquant.top`。） 

---

## 下一步（建议，未实施）

1. 你先拍板 E1-E5（核心边界、四端定义、拆分目标、共享策略、Monorepo/独立仓）。
2. 冻结/半冻结后做可逆清理：只隔离 `entries/`、`dist/`、`.cache/`、`works/data` 等本地大目录（不删除、不改历史）。
3. 输出目标 Monorepo 树与包边界（含版本/CI/发布映射）后，再做迁移与冒烟。