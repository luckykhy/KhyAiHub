# KhyAiHub 功能归属与合并审计

> 本文件由 `node scripts/merge-khy.mjs --apply` 自动生成；用于避免 Web 端与 APK 端重复实现同一功能。

## 工程入口

- Web 端：仓库根目录（`src/`、`index.html`、`package.json`、`scripts/`、`supabase/`）
- Android 客户端：`apk/khy-os-client-app/`（Flutter + Kotlin/Java）
- 内嵌 Web 资源：`apk/khy-os-client-app/assets/trust_ring/`（只由 `npm run build:embed` 同步）

## 功能归属表

| 功能 | Web 端实现 | APK 端实现 | 维护规则 |
| --- | --- | --- | --- |
| 聊天 / AI 对话 | `src/app/pages/ChatPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/chat_screen_new.dart` | Web 端维护界面与模型对话；APK 提供宿主与原生工具通道 |
| 文件管理器 | `src/app/pages/FilesPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/file_manager_screen.dart` | Web 端维护 VFS 与页面；APK 提供系统文件访问与提权 |
| 控制台 | `src/app/pages/ConsolePage.tsx` | `apk/khy-os-client-app/lib/ui/screens/console_screen.dart` | Web 端维护命令面板；APK 负责白名单 Shell 与原生工具 |
| 设备控制 | `src/app/pages/DevicePage.tsx` | `apk/khy-os-client-app/lib/ui/screens/device_screen_new.dart` | Web 端展示能力状态；APK 负责无障碍、截屏、振动等系统能力 |
| 设置 | `src/app/pages/SettingsPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/settings_screen_new.dart` | Web 端维护账号/模型/主机/隐私；APK 额外提供系统级开关 |
| 能力 / 技能 / 工具 | `src/app/pages/AbilitiesPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/skills_screen_new.dart` | Web 端统一入口；APK 提供本地技能目录与桥工具清单 |
| 插件市场 | `src/app/pages/PluginMarketPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/plugin_market_screen.dart` | Web 端维护市场界面与源管理；APK 复用同一后端台账 |
| 模型与 API 配置 | `src/app/pages/ModelConfigPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/settings_screen_new.dart` | Web 端维护配置与方案；APK 仅消费配置 |
| Khy-OS 助手桥 | `src/app/pages/BridgePage.tsx` | `apk/khy-os-client-app/lib/ui/screens/connection_screen.dart` | Web 端维护连接状态；APK 提供原生桥与出向链路 |
| 信任环 | `src/app/pages/TrustRingPage.tsx + src/app/trust-ring/` | `apk/khy-os-client-app/lib/ui/screens/trust_ring_screen.dart` | Web 端唯一实现；APK 只通过 WebView 与 TrustRingChannel 提供宿主 |
| 权限中心 | `src/app/pages/PermissionCenterPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/permission_center_screen.dart` | Web 端展示与引导；APK 负责实际授权 |
| 项目工作台 | `src/app/pages/ProjectsPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/project_workspace_screen.dart` | Web 端维护项目/文件/快照；APK 只提供工作区目录 |
| 流转记录 / 任务 | `src/app/pages/TasksPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/task_status_screen.dart` | Web 端维护记录视图；APK 执行后台任务 |
| 跨端互联 / 配对 | `src/app/pages/CrossDevicePage.tsx + ConnectPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/connection_screen.dart` | Web 端维护配对与状态；APK 负责原生传输与出向链路 |
| 连接器 | `src/app/pages/ConnectorsPage.tsx` | `apk/khy-os-client-app/lib/ui/screens/tools_hub_screen.dart` | Web 端统一连接器入口；APK 仅暴露宿主工具 |

## 未登记的 Web 页面

- 无（平台专属页面：Login / Privacy / Vision / Shell 不在双端映射表）

## 未登记的 APK 屏幕

- `apk/khy-os-client-app/lib/ui/screens/agent_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/amoo_mirror_detail_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/amoo_mirror_list_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/app_data_browser_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/app_manager_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/arena_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/automation_scripts_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/battery_guide_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/chat_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/container_apps_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/desktop_mirror_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/family_vault_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/home_shell.dart`
- `apk/khy-os-client-app/lib/ui/screens/independent_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/linux_environment_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/log_viewer_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/longcat_chat_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/message_center_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/message_thread_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/network_diagnostic_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/notification_mirror_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/pc_remote_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/plugin_market_sources_sheet.dart`
- `apk/khy-os-client-app/lib/ui/screens/qr_scan_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/settings_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/skills_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/storage_analysis_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/tags_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/task_replay_screen.dart`
- `apk/khy-os-client-app/lib/ui/screens/trajectory_screen.dart`

## 维护规则

1. 同一功能只在归属端修改，不在两端各写一套；
2. Web 端更新后执行 `npm run build:embed` 并同步 `apk/khy-os-client-app/assets/trust_ring/`；
3. 新增功能先更新本表的归属，再写代码；
4. 合并或同步后执行 `npm run merge:check`，确保没有嵌套工程与重复页面。
