# KhyAiHub Web 端 × Khy 客户端兼容嵌入说明

> 2026-12-31 起，本工程 Web 端已按 `apk/khy-os-client-app` 的六页签结构实现（聊天 / 文件 / 控制台 / 能力 / 设备 / 设置），首页为聊天页，信任环只作为设备页里的一个小入口。页面自身已包含完整底部导航与原 APK 风格，不再需要把它拆成「第 7 个信任环页签」。

## 方式一：独立 APK（推荐）

直接使用平台构建的 KhyAiHub APK：`npm run build`。打开即进入默认免登录的聊天首页，底部六个页签与 Khy-OS 一致；从「设备 → 信任环」进入信任环功能页。

## 方式二：作为整页 WebView 嵌入 Flutter 客户端

如果仍希望从 `luckykhy/KhyAiHub` 的 Flutter 客户端加载本 Web 端：

1. 本工程执行 `npm run build:embed`，产出 `dist/khy-embed/`（相对路径、无平台壳 SDK）。
2. 把内容复制到 `apk/khy-os-client-app/assets/khyaihub/`（`index.html` 与 `assets/`）。
3. `pubspec.yaml` 增加 `flutter_inappwebview: ^6.1.5` 与资源 `assets/khyaihub/`，执行 `flutter pub get`。
4. 复制 `docs/khy-client-integration/khy_aihub_screen.dart` 到 `lib/ui/screens/khy_aihub_screen.dart`，`docs/khy-client-integration/trust_ring_channel.kt` 到 `android/app/src/main/kotlin/com/khyos/khy_os_client/TrustRingChannel.kt`。
5. 在 `MainActivity.configureFlutterEngine` 注册 `TrustRingChannel.register(applicationContext, flutterEngine)`。
6. 把 `KhyAiHubScreen` 作为**整页根界面**（`MaterialApp.home` 或单一 Scaffold body），并**不要再叠加 Flutter 原生底部导航**，因为 Web 端已经有六页签底部导航，否则会出现两套导航。原仓库的旧聊天 / 文件 / 控制台页面如仍需保留，可在 `onOpenNativeScreen('chat' | 'files' | 'console')` 中用 `Navigator.push` 打开，而不是放进 `IndexedStack`。

```dart
KhyAiHubScreen(
  hostBaseUrl: () => connection?.apiBaseUrl,
  deviceId: () => connection?.deviceId,
  onOpenNativeScreen: (screen, payload) async {
    // 可选：打开保留的 Flutter 原生页面
    return false;
  },
)
```

## 桥接能力（仅在 Khy 客户端内嵌时生效）

| 桥接方法 | 用途 |
| --- | --- |
| `getInstalledApps` | 读取手机已安装的可启动应用，供应用识别与流转 |
| `launchApp` | 在应用列表中启动原生 App |
| `getDeviceInfo` | 读取品牌 / 型号 / Android 版本 |
| `getHostConfig` | 复用客户端已连接的 Khy-OS 主机地址 |
| `httpRequest` | 原生侧代发 HTTP，绕过 WebView CORS 与明文限制 |
| `openNativeScreen` | 切到客户端原生页签（`chat` / `files` / `console` / `device` / `settings`） |
| `openExternalUrl` | 用系统浏览器打开知识库业务链接 |

## 验证清单

- 独立 APK：打开直接进入聊天首页；六个底部页签顺序为 聊天 / 文件 / 控制台 / 能力 / 设备 / 设置。
- 聊天：输入 `358×27` 返回 `9666`；未连接主机时给出连接引导，不伪造 AI 回复。
- 文件：可新建目录 / 文本、导入文件、搜索、重命名、删除与预览。
- 控制台：`{"tool":"help"}`、`{"tool":"calc","args":{"expression":"358*27"}}` 正常返回。
- 能力：连接器全部默认未连接；东方证券期货知识库可打开并读取目录与正文。
- 设备：来源能力如实显示可用性；信任环小卡片可进入信任环并返回设备页。
- 设置：账号、主机、配对、流转记录、本机应用、隐私入口全部可达。

## 已知边界

- `khy_aihub_screen.dart` 按 `flutter_inappwebview` 6.x 编写，其他主版本按需调整 `InAppWebViewSettings`。
- Android WebView 是否支持 `getDisplayMedia` / `navigator.bluetooth` 取决于系统 WebView；不支持时信任环保持设备缩影并如实降级。
- 原 APK 的部分原生专有能力（无障碍控制、原生 shell、任意路径文件系统）需要 Khy 客户端桥接；Web 端会禁用并标明，不会伪装成功。

> 仓库合并、双端目录边界与同步规则见 [`../MERGE-GUIDE.md`](../MERGE-GUIDE.md)。
