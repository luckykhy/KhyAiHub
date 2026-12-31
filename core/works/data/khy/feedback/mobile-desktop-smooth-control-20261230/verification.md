# 手机流畅操控电脑 — 验证记录

日期：2026-12-31

## 桌面打包态采集

- 构建：`desktop/npm run build` + `npx electron-builder --dir --win` 成功。
- 会话：`desktop:start`，`fps=15`、`quality=60`、`max_width=1280`、`frame_ack=true`。
- 15 秒采样：297 帧，19.79fps。
- `captureSource=hidden-window`，1280×720，`lastCaptureMs=5ms`，`bufferedBytes=0`。

## 真实持久输入注入

探针：`probe-persistent-input.mjs`（执行后已清理）。

```json
{"ok":true,"before":{"x":712,"y":457},"moved":{"x":736,"y":473},"restored":{"x":712,"y":457},"delta":{"x":24,"y":16},"restoreDelta":{"x":0,"y":0}}
```

## 自动化

- 桌面：`node --experimental-strip-types --test tests/desktopInputInjector.test.mjs tests/deviceDesktopMirror.test.mjs` → 12 pass / 0 fail。
- 后端：`node --test --test-concurrency=1 tests/deviceLink/deviceDesktopMirrorService.test.js src/services/crossPlatform/relay/relayServer.test.js` → 26 pass / 0 fail。
- Flutter：`test/desktop_touchpad_test.dart test/desktop_mirror_test.dart test/bridge_link_transport_test.dart` → 16 pass / 0 fail。
- Flutter 契约/帧门：`test/device_link_contract_test.dart test/device_link_frame_gate_test.dart` → 22 pass / 3 skip。
- `check-agent-rules`：18 个源码 + 7 个测试文件，0 violation。
- `flutter analyze` 改动文件：0 error / 53 info。
- `docs:verify`：1796 Markdown / 1797 HTML，24139 个本地链接全部通过。

## 已知基线红

- `deviceLinkWss.test.js`：26/27；唯一失败为既有 `DELETE /devices/<id>` 被 sensitive-data 404 兜底遮蔽。
- 桌面 typecheck：renderer 1 条既有 `SettingsPage.tsx` 图标枚举错误；main 7 条既有错误。
- `check-repo-layout`：既有跨层/功能单元/入口缓冲棘轮超基线。
- `check-delivery`：0 error / 4 warning（仓库对象洞、发布物缺失、工作树未收口、任务面棘轮）。
- `size:audit`：项目体积与既有产物路径超基线；未执行删除。

## APK

- 文件：`apk/khy-os-client-app/build/app/outputs/flutter-apk/app-release.apk`
- 大小：103,046,448 B
- SHA256：`CB1189AB7CB967A26E14FAF1F8DD57519AE2EE94B574E8FCC4D42E89B2F2EFAE`
- `adb install -r` 覆盖安装成功。

## 待真机验收

手机当前 PIN 锁屏，未绕过锁屏。解锁后需验证：触控板移动/点击/滚动、直接点按、文本与组合键、本地光标、端到端 RTT、停止清屏、桌面重启恢复、Relay 实机降档。
