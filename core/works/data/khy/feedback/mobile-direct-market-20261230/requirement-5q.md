# 需求五问 — 手机插件市场直连源与 Agent 调用

- 任务：mobile-direct-market-20261230
- 触发规则：`RUNTIME-008` 新增先提问（S1 观察者档）
- 来源：用户 2026-12-30 原话与选项

## 五问

1. **谁用？**
   - 没有电脑或不想开电脑、希望在手机上直接发现并安装插件/技能的 Khy 用户。
   - source: 用户「插件市场也要能不链接电脑直接连接插件源」。

2. **什么时候用？**
   - 手机打开插件市场、添加自定义源、安装/卸载、让 Agent 调用已装插件时。
   - source: 用户选择「内置源 + 自定义 URL」「手机本地独立安装」「本次接入 Agent 调用」。

3. **现在的替代做法是什么？**
   - 必须启动 PC 后端、扫码/填地址、登录账号，再由 PC `git clone` 技能或写 PC `mcp.json`。
   - source: 读码核实 `apk/khy-os-client-app/lib/ui/screens/plugin_market_screen.dart`、`lib/core/gateway/market_catalog.dart`、`core/runtime/node/backend/src/services/marketInstallService.js`。

4. **成功长什么样？**
   - 无 PC 连接时手机能加载内置源、添加自定义源、安装 Skill 与 QuickJS 插件、在对话里让 Agent 调用；校验失败/超时/不支持类型有明确成功或失败回执。
   - source: 用户本次选择与上述原话。

5. **不做会怎样？**
   - 手机市场继续是 PC 遥控器，无法独立发现和安装插件。
   - source: 用户「不链接电脑直接连接插件源」。

## 压缩复述（3 行）

- 我理解你要的是：手机直连内置/自定义插件源，支持本地安装卸载，并让 Agent 调用已装 QuickJS 插件。
- 影响：新增手机直连市场客户端、本地安装台账、Skill 安装、QuickJS 生产 loader 与 `plugin` 工具；PC 模式保持不变。
- 验收：无 PC 真机完成内置源浏览、自定义源添加、Skill/插件安装、Agent 调用、失败回滚与卸载；Amoo 保持 HEALTHY。
