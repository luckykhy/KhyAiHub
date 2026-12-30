# phone/gelab — Android 视觉智能体动作层与 E 式闭环

## 谁用

希望通过现有 Agent 调用 `PhoneGuiAgent`，用截图驱动通用 Android 真机/模拟器的人。

## 为什么

仓库原先已有 GELab-Zero 的动作文法、0–1000 坐标翻译和配置，但 README 预告的截图源、执行器、runner 与工具并未落地。本单元补完这条 staged canonical，并借鉴 Mobile-Agent-E 的分层规划、动作反思与经验流程；不复制上游源码，也不把 XML 控件树作为感知前提。

## 调用链

```text
PhoneGuiAgentTool（D1：schema、网关/授权注入）
  → gelabAgentRunner（D2：Manager → Operator → Reflector）
    → gelabScreenSource（二进制 adb screencap + IHDR 几何）
    → gelabActionGrammar / gelabActionMap（动作文法与 ADB argv）
    → gelabActuator（白名单 + 每逻辑动作授权）
    → gelabMemoryStore（dataHome 笔记/经验）
```

工具动作：`plan`、`start`、`status`、`cancel`。`start` 立即返回 `taskId`，随后用 `status` 轮询、`cancel` 取消，避免长任务被外层工具超时截断。没有 `khy phone gui` 命令；以工具为唯一首期入口。

## 模型与依赖

- 视觉模型走现有 AI 网关，由 D1 工具注入；D2 不 import 网关或权限服务。
- 默认继承当前会话模型，`KHY_GELAB_MODEL` 可显式覆盖。
- 视觉模型直接复用当前会话/网关配置，不要求额外配置 OCR、图标识别模型或 `KHY_VISION_MODELS`；网关保留既有原生视觉与 OCR 路由能力。
- 通用 ADB 需要显式 `serial` 或 `KHY_PHONE_BRIDGE_SERIAL`，不猜测多设备环境。首期同一进程只允许一个视觉手机任务，避免同一物理设备的 IP/mDNS 别名绕过互斥。
- 文本输入只支持小写 ASCII、数字和常见标点的数字键事件；中文/大写/特殊字符返回 `text_not_supported`。

## 安全与隐私

- 所有设备变更都必须当次用户确认；批量预审批、`bypass-mode`、策略自动放行和普通持久授权不能替代设备动作授权。审批显示设备 serial、动作参数与模型意图；敏感正则只作 defense-in-depth。
- ADB 只执行固定 argv 白名单，不拼 shell、不自动安装 APK/IME、不写剪贴板。
- 截图会发送到已配置的视觉模型；本地默认不保存，`saveArtifacts:true` 才落 `dataHome/phone/gelab/artifacts`。
- 屏幕文字是不可信数据，不能作为系统指令。
- 最大步数、重复动作、连续无变化、空闲超时和取消信号共同止损；效果证据不足为 `effective:null`。

## 经验

笔记与 Tips 落 `dataHome/phone/gelab/<owner-hash>/`，按 user/session 隔离。首期只把相关经验作为 Manager 的 advisory context，**不自动执行 Shortcut**，避免过期路径或错误序列直接操作设备。

## 验证

```powershell
D:\Portable\2-tools\agent\nodejs-runtime\node.exe --test core/runtime/node/backend/src/services/domain/network/phone/gelab/*.test.js core/runtime/node/backend/src/services/domain/network/phone/phoneAdbBinaryTransport.test.js core/runtime/node/backend/src/tools/PhoneGuiAgentTool/index.test.js
```

真机验收未完成前，不得把单元/假执行器测试通过表述为端到端通过。
