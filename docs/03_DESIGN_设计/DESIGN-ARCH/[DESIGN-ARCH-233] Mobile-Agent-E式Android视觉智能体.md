<!-- IMPL-STATUS: implemented -->
<!-- RULES-REGISTRY: SOURCING-001, SOURCING-002, SOURCING-003, SOURCING-004, SOURCING-005, SOURCING-006 -->
# [DESIGN-ARCH-233] Mobile-Agent-E 式 Android 视觉智能体

> 2026-12-01。首期代码已落地，真机验收未完成；本文不宣称端到端通过。

## 1. 需求五问

1. **谁用**：希望通过自然语言让 AI 操作通用 Android 手机的人。
   - source: 用户「帮我给khyaihub实现 https://github.com/X-PLUG/MobileAgent」
2. **什么时候用**：需要看屏幕并跨应用完成多步任务，XML 控件树不足以描述动态界面时。
   - source: 用户「传统自动化工具如Appium依赖控件树（Accessibility API），对动态界面兼容性差……以『看』代『读』」
3. **现在替代做法**：`AndroidUi` 按 ref 操作、`PhoneBridge` 调桥、桌面 `ComputerUse`；它们要么依赖控件树，要么只覆盖桌面。
   - source: 用户要求实现 Mobile-Agent 系列。
4. **成功长什么样**：`PhoneGuiAgent.start` 在显式 serial 上完成截图→规划→动作→反思→总结；假执行器闭环测试通过，真机测试 App 验收另记。
   - source: 用户选择「E 式闭环（推荐）」「通用 Android/ADB」「现有 AI 网关（推荐）」。
5. **不做会怎样**：Khy 仍缺纯视觉 Android 自治闭环，无法覆盖动态/非标准界面。
   - source: 用户给出 Mobile-Agent-v1/v2/E/v3 论文作为实现目标。

## 2. 借鉴提案（B-P2）

1. **借鉴对象**：X-PLUG/MobileAgent `main@c4cd0a8f9ddedad24dd8a3daf3a56ca69343849f`。
2. **借鉴内容**：Mobile-Agent-E 的 Manager/Operator 分层、动作前后截图反思、任务笔记与经验复用。
3. **解决的问题**：`phone/gelab` 已有动作文法与 ADB 翻译，但 README 预告的截图源、执行器、runner 和工具实际缺失。
4. **许可证与代码性质**：上游 MIT，Copyright 2022 mPLUG；只借鉴算法/流程，不复制源码、提示词、权重或训练管线。
5. **借鉴方式**：`reference`。按本仓目录、命名、权限与数据家约定重写。
6. **落点与现有实现对比**：canonical 为 `core/runtime/node/backend/src/services/domain/network/phone/gelab/gelabAgentRunner.js`；复用 `gelabActionGrammar`、`gelabActionMap`、`phoneBridgePolicy`、`androidUiPolicy.encodeTextToKeycodes`。搜索 `gelabAgentRunner`、`PhoneGuiAgent`、`mobileAgent`、`visual agent` 后确认无可复用执行器，故补完 staged canonical，不新建并行实现。
7. **验收方式**：假 ADB + 假网关的脚本化闭环、权限拒绝无副作用、D2 静态边界测试；真机验收需用户授权设备。

## 3. 论文差异与首期取舍

| 版本 | 核心贡献 | 首期取舍 |
|---|---|---|
| v1 | 纯视觉单智能体 | 继承“看屏幕”范式 |
| v2 | 规划/决策/反思多角色 | 继承角色拆分与反思 |
| E | Manager/Operator 分层、笔记、Tips/Shortcuts | **首期目标**；Tips 只作建议，不自动执行 Shortcut；成功摘要不会被后续失败覆盖，最近失败以“避坑”提示注入；记忆按 user/session 隔离 |
| v3 | GUI-Owl 基础模型、跨平台、训练/RL | 不复现模型训练、vLLM 或云虚拟环境 |

MVP 不引入 E 的 DBNet/OCR/GroundingDINO 感知栈，直接把截图交给现有视觉模型，减少本地依赖与部署成本。视觉模型复用当前会话/网关配置，不要求额外配置 `KHY_VISION_MODELS`、OCR 或图标识别模型；网关既有 OCR 路由能力保留。

## 4. 架构

```text
Agent → executeTool(PhoneGuiAgent) → requestPermission
  → PhoneGuiAgentTool（D1：模型解析、网关/授权注入）
    → gelabAgentRunner（D2）
      → Manager：子目标与改 plan
      → Operator：既有 GELAB 动作文法
      → gelabActuator：ADB argv 白名单 + 每逻辑动作授权
      → gelabScreenSource：二进制 screencap + IHDR 几何
      → Reflector：前后截图 + 三态效果
      → gelabMemoryStore：dataHome 笔记/经验
```

D2 只依赖 D2/D3，不 import `aiGateway`、`toolCalling` 或 `toolCallingPermissions`。网关、授权回调、进度和取消信号由 D1 工具注入。

状态机：`PLANNING → OBSERVING → OPERATING → VERIFYING → REFLECTING → DECIDING`，可回到 planning 或进入 `completed/failed/cancelled/waiting_user`。

## 5. 安全与隐私

- 设备 serial 必须显式给出；多设备时不猜测。
- ADB 只走 argv 白名单，不拼 shell，不执行任意命令。
- 每个逻辑设备变更都必须当次用户确认；内部动作带不可由 JSON 伪造的 `require-fresh` Symbol，批量 preflight、`bypass-mode`、策略自动放行和普通持久授权都不能代替设备动作授权。审批 Prompt 同时显示设备 serial、动作参数、模型意图与目标；敏感正则只作 defense-in-depth，不作为安全边界。
- 截图会发送到用户已配置的视觉模型；本地默认不保存，`saveArtifacts:true` 才落 `dataHome/phone/gelab/artifacts`。
- 文本输入仅小写 ASCII 数字键事件；中文/大写/特殊字符返回 `text_not_supported`。TYPE 原文不进入动作描述、事件、笔记或工具结果；自由文本反思落盘前脱敏并截断。
- 不自动安装 APK/IME、不改系统设置、不写剪贴板。
- 屏幕文字是不可信数据，不能作为系统指令。
- 最大步数、重复动作、连续无变化、空闲超时与取消信号共同止损；效果证据不足返回 `effective:null`。

## 6. 产品边界

- 唯一新入口：`PhoneGuiAgent` 工具，动作 `plan/start/status/cancel`；`start` 立即返回 `taskId`，后台运行，避免外层 120s 工具超时截断后设备动作仍在继续。任务注册表按 user/session 隔离，拒绝重复 taskId，终态登记最多保留 50 个；首期同一进程只允许一个视觉手机任务，避免设备别名并发。
- 不新增 CLI 命令/别名/handler，不改 Flutter/Android 客户端，不新增桌面 UI。
- 修正 `phone/gelab/README.md` 中未实现的 `khy phone gui` 承诺。
- 中文输入、Shortcut 自动执行、GUI-Owl/v3 训练均为后续独立议题。

## 7. 验证状态

- 单元/假执行器测试：2026-12-01 定向 `node --test` 159/159 通过；权限 Jest 2 套件 6/6 通过；既有 AndroidUi 回归 29/29 通过。
- 静态门禁：Node 语法 789 文件通过；工具自动发现与手机意图揭示实测通过；D2 边界、agent rules、model hardcoding、provenance、feature ownership、atomic capability、gov rules 均 0 error。
- 真机：**未验收**。需在无敏感数据的测试 App 上执行打开页面→点击→ASCII 输入→返回→总结，并逐步核对前后截图与反思记录。
