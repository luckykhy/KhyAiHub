# KhyAiHub

Khy-OS 生态的统一多端 App：**打开即用、默认免登录**。界面按 `luckykhy/KhyAiHub` 仓库 `apk/khy-os-client-app` 的六页签结构复刻（聊天 / 文件 / 控制台 / 能力 / 设备 / 设置），并新增「信任环」作为设备页里的一个小功能——一个 APK、一个项目，不是两个应用。

## 页面与功能（与原 APK 对齐）

- **聊天**（默认首页）：顶部品牌栏 `khy-os`、Amoo 与助手桥状态、能力条与远程 / 独立模式切换；欢迎页带示例问题与「打开应用 / 截屏分析」入口；消息区区分用户气泡与 khy-os 回复（支持复制）；菜单内置历史对话（切换 / 新增 / 删除，最多保留 20 个对话，仅存本机）；底部输入坞带目录、对话目标、附件、发送按钮与快捷入口。远程且主机在线时通过 A2A 派发任务并轮询结果；已配置模型时直接调用 OpenAI 兼容的 `/chat/completions`；本地支持四则运算、时间、页面跳转与帮助等快捷技能。
- **文件**：本机工作区 `/khy-os`，支持目录导航、搜索、书签、新建目录 / 文本文件、导入文件（≤8 MB）、重命名、删除、文本与图片预览、下载与大小统计；文本内容可一键复制后进入信任环流转。
- **控制台**：命令 / 对话切换；输入 JSON 命令本地解析执行，支持 `help`、`devices`、`apps`、`host`、`connectors`、`calc`、`time`、`open`、`ring`、`clear`；保留历史记录、上下键翻阅、工具面板与「AI 面板」跳转。
- **能力**：项目工作台入口、快捷技能网格（截屏分析、计算、读取剪贴板、文件管理、设备能力、连接器）、**插件市场入口与已安装技能**、桥的权限边界说明、10 个连接器目录、本机工具说明与智能体一览，支持搜索。
- **项目工作台**：`/abilities/projects` 本机沙箱，支持新建 / 重命名 / 删除项目、新建 / 重命名 / 删除 / 编辑文件、保存与恢复快照（最多 20 个）、隔离预览（`sandbox` 无脚本无网络）、导出 ZIP（内置 ZIP 写入器，不依赖第三方库）、一键把项目上下文交给 AI。
- **任务状态**：流转记录页顶部显示 Khy-OS 任务（提示词、状态、结果），可刷新状态与取消未完成任务。
- **设备**：按宿主能力如实标记扫码 / 定位 / 相册 / 剪贴板 / 系统分享 / 权限设置；快捷操作宫格；Amoo（Khy-OS 主机）状态卡；**Shell 命令、权限中心、跨端互联、屏幕串流 / 电脑桌面投屏入口（未接入项如实标注）**；**信任环小卡片**（进入信任环、添加设备、流转记录）；设备信息与系统信息。
- **权限中心**：`/device/permissions` 汇总所有文件访问、无障碍、悬浮窗、通知、通知使用权、屏幕捕获 6 个授权位与电池白名单；敏感数据（短信 / 联系人 / 通话记录 / 日历）默认全部关闭，支持原生选择联系人与拨号（宿主支持时）与清除本机缓存；提权代理单独说明、不计入授权位。
- **跨端互联**：`/settings/cross-device` 支持扫码或粘贴电脑配对 JSON / `/r#p=` 远控链接，保存多台电脑地址、出向链路端口、证书指纹与 Relay 字段；可把配对地址用作 KhyAiHub 主机、打开电脑远控，并如实展示文件传输 / 剪贴板同步 / 通知镜像 / 屏幕串流 / 桌面投屏 / 敏感数据的原生依赖状态。
- **视觉与本地模型**：`/settings/vision` 可配置 OpenAI 兼容视觉端点（默认本机回环 `http://localhost:11434/v1`、模型 `gelab-zero-4b`）并测试连接；说明内置 llama.cpp 本地模型（约 2.7 GB）需要 Khy 客户端，当前独立 Web APK 不包含本地引擎。
- **设置**：本地 khyaihub 账号、本机设备、KhyAiHub 主机、**Khy-OS 助手（模型与 API 配置、助手桥、Shell 提权、插件市场、桌宠）**、**跨端与系统（跨端互联、权限中心、视觉与本地模型、项目工作台）**、配对设备、流转记录、本机应用、已信任设备、隐私与合规（隐私政策 / 权限清单 / 个人信息收集清单 / 撤回隐私同意）。
- **信任环（小功能入口）**：从「设备」页进入，保持沉浸式全屏。本机在中心并带呼吸灯，中心默认显示当前设备屏幕缩影，点按可切真实屏幕镜像；周围设备按类型与系统显示；Wi-Fi / 蓝牙 / 同窗口 / 同账号 / KhyAiHub 多通道自动合流；拖设备到中心配对，拖图片 / 剪贴板 / 屏幕 / 任务 / 应用到目标设备流转；应用清单双向主动同步。
- **连接器**：能力页「连接器」分组收录 10 项能力（东方证券期货知识库、同花顺 iFinD、Tushare、高德地图、支付宝、FastMoss、八爪鱼数据采集、天眼查、XMind 思维导图、百度网盘），**全部默认不连接、不预加载、不弹授权**，首次使用时才连接。当前东方证券期货知识库已通过只读云函数 `connector-orient` 接入，点开「打开知识库」后才读取书目、选书才读目录、点章节才读正文；其余 9 项保持「用时连接」，OAuth 型在首次使用时打开官方授权页，API Key 型凭据由平台连接器配置代持，APK 内不保存密钥。
- **模型与 API 配置**：`设置 → 模型与 API 配置` 内置 6 个兼容 OpenAI 的提供商预设（OpenCode Zen、Command Code、OpenCode Go、OpenRouter、智谱 GLM、Ollama）与本机 Amoo 端点；可填 Base URL、API Key、模型、System Prompt，刷新 `/models` 模型列表、测试连接、保存 / 切换 / 删除 API 方案。密钥只保存在本机。
- **Khy-OS 助手桥**：`设置 → Khy-OS 助手桥` 支持 ws / wss / http / https 地址与访问令牌，显示连接状态、协作模式、出向链路、最近心跳与消息；支持手机桥开关、Amoo 连接保活、自动重连（1s 起最长 30s 退避），WebSocket 定时 ping，HTTP 每 20 秒健康检查。
- **Shell 提权**：`设备 → Shell 命令` 完整列出需要 shell 层（uid 2000）的白名单命令（`input`、`am`、`pm`、`cmd`、`content`、`dumpsys`、`settings`、`setprop`、`svc`、`wm`、`appops`、`device_config`）与开启步骤；独立 Web APK 没有 Android Shell 代理，页面明确标注「未接入提权通道」，不伪造执行结果。
- **插件市场**：`能力 → 插件市场` 提供「手机直连」与「电脑连接」两种模式。手机直连内置阶跃水产市场、Open VSX（仅浏览）、Kimi Code、官方 MCP Registry 与本机精选技能，支持搜索、来源与类型筛选、安装 / 卸载记录、查看远程 MCP 配置，并可添加需显式信任的 HTTPS `.json` 自定义源；电脑连接读取 khy-os 后端的 `/api/eco-markets` 统一生态编目，连接前先探活 `/api/health`，登录走 `/api/auth/login` 并在过期时自动用 `/api/auth/refresh` 续期，安装 / 卸载走 `/api/skills/install|uninstall`，与终端和桌面端共享同一份后端台账。令牌与密码只保存在本机。
- **品牌主标**：聊天、能力、设备、控制台页头与聊天欢迎页、助手头像、桌宠御守与折叠徽标统一使用 Khy OS「内核环」品牌主标（墨黑底板 + 琥珀渐变，几何取自上游品牌真源），不再使用通用 Sparkles 图标代替。
- **桌宠**：全局悬浮桌宠，可拖动并记住位置；点角色说随机台词，御守按钮按日期与角色确定性抽每日一签（大吉 / 吉 / 小吉 / 平稳 + 建议 + 幸运色），右上角收起为品牌徽标，点击徽标唤出；支持「澪 / 凯 / 锦鲤」三角色切换，切到锦鲤时签态复用 idle 立绘（上游暂无 koi lucky 资源）。设置页提供「桌宠（应用内）」开关；「系统桌宠」跨应用悬浮需要 Khy 客户端的悬浮窗能力，当前如实标注需在 Khy 客户端内使用。

## 与原 KhyAiHub / Khy-OS APK 的关系

- 六页签、页头、欢迎卡、底部导航、深空琥珀配色与「霓虹果冻 / Calm Task Cockpit」规范对齐 `apk/khy-os-client-app` 的 `DESIGN-UI.md` 与六屏源码；信任环不占主页面，只在设备页提供入口。
- 原 APK 依赖 Android 原生壳的「屏幕控制 / 无障碍 / 本地设备 shell」等能力无法在普通 Web 容器伪造：设备页会如实显示「当前环境不支持 / 需在 Khy 客户端内使用」，其余 Web 可承载的能力使用平台壳原生接口（扫码、定位、选图、剪贴板、系统分享、权限设置、蓝牙、系统信息等）。
- **独立 APK 与内嵌模式共用一套页面**：`npm run build:embed` 生成 `dist/khy-embed/` 可供 Khy 客户端 WebView 加载，详细说明见 [docs/khy-client-integration/README.md](docs/khy-client-integration/README.md)。

## 连接 KhyAiHub（Khy-OS）主机

在「设置 → KhyAiHub 主机」填入电脑上 Khy-OS 的地址（默认 `http://127.0.0.1:13000`），聊天页即可把消息通过 A2A 派发给主机执行；主机状态、`/api/apps` 应用清单双向同步、任务查询与取消沿用原实现。完整接口、配置与排查见 [docs/khyaihub-connection.md](docs/khyaihub-connection.md)。

## 账号、云同步与管理后台

- **账号登录**：平台内置后端手机号双模式（密码 / 验证码）；没有登录时自动进入局域网免登录模式，功能不受影响。
- **云同步**：`trust_devices` / `trust_links` 保存账号下的设备与信任关系；实时流转仍走局域网 WebRTC / 蓝牙，不经过云端。
- **管理后台**：独立入口 `admin.html`（产物 `dist/admin/`），含概览、设备与信任、用户管理；云函数 `admin-users`。迁移 `supabase/migrations/20261231090000_trust_ring_saas.sql` 只读保留，由平台执行。
- **连接器云函数**：`supabase/functions/connector-orient/` 提供东方证券期货知识库只读代转，固定能力白名单与参数校验；页面不持有平台运行期地址。

## 开发与构建

```bash
npm run dev         # 本地开发（依赖自愈 + Vite）
npm run typecheck   # tsc --noEmit
npm run build       # 依赖自愈 + native + PWA + 按需 Admin
npm run build:embed # 生成可放进 Khy 客户端的嵌入版 dist/khy-embed/
```

## 目录

- `src/app/pages/`：`ChatPage`（聊天 / 首页）、`FilesPage`、`ConsolePage`、`AbilitiesPage`、`DevicePage`（含信任环小入口）、`TrustRingPage`、`ConnectorsPage`、`ModelConfigPage`、`BridgePage`、`ShellPage`、`PluginMarketPage`、`ProjectsPage`、`PermissionCenterPage`、`CrossDevicePage`、`VisionPage`、设置 / 登录 / 配对 / 流转 / 隐私。
- `src/app/khy-os/`：Khy-OS 本地快捷技能（安全四则运算）、模型配置与聊天调用、助手桥、插件市场与电脑连接、项目工作台（含 ZIP 导出）、跨端配对解析、桌宠与每日一签。
- `src/app/connectors/`：10 个连接器目录与东方证券知识库按需调用客户端。
- `src/app/trust-ring/`：信任环状态中心、配对、WebRTC / 蓝牙、Khy-OS 主机 A2A 与 Khy 客户端桥接。
- `src/app/layout/`：六页签外壳与按需顶栏。
- `src/shared/`：认证、桥接、样式 token、通用 UI；App UI 的深空琥珀 token 在 `.ui-app` 覆盖，管理后台保持原配色。
- `supabase/`：只读迁移、`admin-users` 与 `connector-orient` 云函数。
- `docs/`：Khy-OS 主机对接方案、客户端兼容嵌入说明与 `/api/apps` 最小实现。
