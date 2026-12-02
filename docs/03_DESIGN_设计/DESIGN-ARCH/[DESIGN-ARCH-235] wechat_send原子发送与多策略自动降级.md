# [DESIGN-ARCH-235] wechat_send 原子发送与多策略自动降级

> 状态：已实现并通过 Android 16 真机场景 A–D 验收（2026-12-01）。
> 关联：[DESIGN-ARCH-234] VirtualDisplay 后台执行、KhyAppFunctions 桥、PhoneBridge。

## 1. 问题

模型自行编排 `start_app → ui_dump → ui_click → ui_type → 发送` 时，微信不在前台或控件树为空会在第一步失败，并产生“找不到会话”的模糊转述。真机确认该微信版本在物理屏与 VirtualDisplay 下都不暴露可读无障碍节点。

## 2. 决策

新增唯一复合工具 `wechat_send(contact, text, allow_create=false)`，显式分阶段并返回统一回执：

```json
{"ok":false,"stage":"contact","code":"session_not_found","hint":"...","dump":"...","shot":"..."}
```

策略链自动选择，共享 8 秒总预算：

1. VirtualDisplay + 无障碍节点；
2. 节点不可用时切换截图 OCR + shell 点击/剪贴板粘贴；
3. 发送前阶段才允许切换；点击发送后或回读不确定时不切换、不重发。

截图策略使用 bundled ML Kit 中文 OCR，不调用外部视觉服务、不新增权限。顶部搜索/添加图标使用本仓库真机截图制作的模板匹配；联系人结果采用模糊 OCR 匹配并排除搜索框、键盘与剪贴板建议区域；发送按钮优先 OCR 定位右下角“发送”文本，绿色像素检测仅作为输入栏右下区域的兜底，避免误点绿色消息气泡；发送后跨 OCR 元素归一化回读正文。

## 3. 安全边界

- 发送点击最多一次。
- `send_not_confirmed` 是终态，不自动重试。
- 冷启动且结果未就绪返回 `foreground/wechat_not_ready`，不误报 `session_not_found`。
- 不允许策略链回退到已经可能发送的物理屏动作。
- 不改 `WeChatBotService` 接收逻辑，不改 `net_capture`，不新增权限。

## 4. 真机验收

设备：StepX PZ261A，Android 16，包 `com.khyos.khy_os_client`，versionName 1.1.54 / versionCode 44。

| 场景 | 起始状态 | 结果 |
| --- | --- | --- |
| A | 微信前台 | `send_verified`，OCR 回读命中 |
| B | 桌面 | 自动拉起微信，`send_verified` |
| C | `am force-stop com.tencent.mm` | `foreground/wechat_not_ready`，未发送 |
| D | 热启动，搜索 `不存在的联系人XYZ123` | `contact/session_not_found`，附 dump 与 shot |

ADB 原始输出与截图归档：`works/data/khy/T4-transient/tmp/wechat-send-acceptance-20261201/`。

## 5. 第三方与溯源

- ML Kit Text Recognition Chinese 16.0.1：bundled OCR 依赖，Apache-2.0；不复制其源码。
- 图标模板来自本机真机截图，仅用于当前微信版本的 UI 识别。
- Mika / DSH-Go / ShadowAuto 仅作为行为参考，不复制代码。
