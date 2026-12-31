# 优化前基线（2026-12-30）

- 桌面控制器轮询：固定 200ms，采集与输入轮询串行。
- 契约上限：默认 5 fps，最高 10 fps。
- 采集：每帧 `desktopCapturer.getSources()` + 主线程 `thumbnail.toJPEG()`。
- 输入：每个事件启动一次 PowerShell 并重新 `Add-Type`。
- 手机 UI：每帧整页 `setState`，且每帧接收 `desktop:state` 再次触发重建。
- 输入协议：仅绝对归一化 x/y；无相对触控板、无键盘/文本 UI、无光标回传。
- Relay：100 msg/s，全部消息进入 200 条/2MiB/1 小时持久离线队列。
- 上一轮真机：5 fps、1280×720 可见，反向点按成功；未测持续输入 RTT。
