# 真机记录

日期：2026-12-03  
设备：StepX PZ261A / Android 16 / `pandora`  
ADB：`adb-ZYPZ261A01M6870010L-R9QdlL._adb-tls-connect._tcp`  
最终 APK：`app-debug-amoo-unified-v1-signed.apk`

> 真机过程中另一会话曾并发改 UI/构建；本记录对应的已安装 APK SHA-256 与签名产物一致，为 `c2a03390f42158c8dc3d6616ab32175f13ecc8393c769dc90dbc1aa48c2659d5`。

## 1. 单入口与模型选择器

操作：安装后从「控制台 → 对话」进入 ChatScreenNew。

UIAutomator 观测：

```text
khy-os
Amoo · openclaw/main
```

消息区没有 `问 amoo` 卡片；底部只有一个 composer。

打开目的地选择器后：

```text
助手 driver（通道，不是模型）
本机模型 / local
电脑桥 / pc-bridge
本地脚本 / script
Amoo
openclaw/default
openclaw/main
openclaw/proactive
openclaw/task-bot
```

判定：**pass**。Amoo 只出现一个模型组，driver 组无 Amoo。

## 2. Amoo 普通对话

操作：选择 `openclaw/main`，输入 `AMOO_UNIFIED_OK` 并发送。

顶栏与目的地按钮更新为：

```text
Amoo · openclaw/main
```

25 秒内收到助手回复：

```text
收到，通道正常，可以开始。需要我做什么？
```

判定：**pass**。普通对话走 8899/AgentBus/SSE，不依赖 Amoo 前台或无障碍。

## 3. 设置页迁移提示

设置页提供商区域显示：

```text
提供商
Amoo · 本机助手
已统一到 AI 页模型选择器
```

通用提供商下拉的 Amoo 过滤由代码与 `settings_provider_dropdown_test.dart` 覆盖；该 widget 套件被 WDAC 阻断，未单独真机点开下拉复核。

判定：**部分通过**。迁移提示真机可见；下拉过滤为静态/测试覆盖。

## 4. Amoo 总开关

操作：设置 → 「Amoo 助手与设备自动化」关闭。

结果：

- 开关文案变为「关：Amoo 对话、8899、高级工具与保活停用……」。
- 8899 listener 停止；无鉴权 GET `/v1/models` 得到 `ECONNRESET`（连接被关闭）。
- 重新开启后 listener 恢复；无鉴权请求返回 401（鉴权门正常）。
- `status.json`：`enabled=true / state=STARTING / listener_healthy=true / backend_healthy=true`。

判定：**pass**。总开关覆盖提供商、8899、高级工具与保活；启用后自动恢复。

## 5. 保活与 MITM 独立性

总开关关闭/开启期间：

```text
AmooMitmVpnService=0
VPN network=0
```

保活卡在重新开启后显示：

```text
Amoo 连接保活
健康
HTTP listener 正常
Amoo 后端 正常
解冻闹钟 是
唤醒锁 是
```

判定：**pass**。MITM 未被总开关自动开启，保活 opt-out 未被删除。

## 6. 手机重启恢复

操作：`adb reboot`，等待无线调试恢复。

20 秒时：

```json
{"pid":"7162","enabled":true,"state":"LISTENER_ONLY","listener_healthy":true,"backend_healthy":false,"consecutive_failures":8,"error_code":"probe_failed"}
```

AgentBus 启动期间按退避继续探测，最终：

```json
{"enabled":true,"state":"HEALTHY","listener_healthy":true,"backend_healthy":true,"last_probe_at_ms":1796264942601,"last_success_at_ms":1796264942601,"consecutive_failures":0,"reconnect_count":1,"error_code":""}
```

判定：**pass**。重启后桥自动启动，listener 先就绪；AgentBus 恢复后 backend 自动回到健康。本次约 2–3 分钟，符合 300 秒封顶退避边界，不冒充秒级恢复。

## 7. 高级原生自动化

- `amoo_ask/amoo_result/amoo_stop/loop_*` 工具族保留。
- 原生 JVM `AmooMasterGateTest` 覆盖总开关关闭时七个工具全部拒绝。
- Apex/无障碍路径未在本次合并验收中单独真机触发；普通 Amoo 对话不依赖该路径。

判定：**JVM 通过；真机高级自动化未单独复测**。

## 8. 安全审计

- 未自动开启 MITM、未安装 CA、未 root、未修改持久全局设置。
- 日志与状态接口不输出 token/prompt/body。
- 旧 AmooTurnStore 未结算轮次只在启动时标记 interrupted，不自动重发。

判定：**pass（本次审计范围）**。
