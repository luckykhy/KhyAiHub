# 候选病因

## A. 桌面二维码加载了迁移前路径

- `desktop/src/main/pairingQrPopup.ts` require `backend/src/cli/handlers/mobile.js`，实际文件已迁到 `terminal/src/cli/handlers/mobile.js`。
- 可证伪预测：直接调用 `generateDesktopPairingQr()` 会在 host 启动前返回 `MODULE_NOT_FOUND`；已复现。

## B. 终端二维码信任陈旧 runtime

- `handlePairing()` 只读 runtime 文件，不校验 pid/admin 是否存活。
- 可证伪预测：runtime pid=25588 已不存在，但命令仍提示「出向链路在线」并生成二维码；已复现。

## C. 普通扫码被 HTTP 后端验证卡住

- `ConnectionScreen._usePairing()` 只在 `pairingLinkOnly=true` 时跳过后端验证。
- 可证伪预测：普通 Scan QR 保存 link 目标后仍调用 `verifyAndSave`；HTTP 后端不在线时扫码表现为无效。

## D. 桌面运行的是旧打包产物

- `app.asar` 早于 `out/main/index.js`，且 self-heal 只检查 `out/host/index.js`。
- 可证伪预测：运行中的桌面 main 不含当前 pairing watcher/device link 接线；端口 8792/8793 无监听印证宿主未启动。

## E. 设备链路宿主没有产品启动入口

- `server.js` 与 daemon 启动链均未调用 `startDeviceLinkHost()`。
- 可证伪预测：即使二维码路径修好，若 desktop host 未启动，WSS 仍不可达。

## F. Relay 不能承载桌面二进制帧

- 手机 Relay transport `supportsBinary=false`，桌面帧走 KHYB binary。
- 可证伪预测：Relay 配对可成功但投屏无帧；需 JSON `desktop:frame` 兜底。
