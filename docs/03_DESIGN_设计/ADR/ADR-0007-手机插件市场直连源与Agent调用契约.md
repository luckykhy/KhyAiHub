# ADR-0007: 手机插件市场直连源、本地安装与 Agent 调用契约

- 状态: Accepted
- 日期: 2026-12-30
- 决策人: 项目所有者（2026-12-30「插件市场也要能不链接电脑直接连接插件源」；并选择内置源 + 自定义 URL、手机本地独立安装、本次接入 Agent 调用）
- 关联: `RUNTIME-008`（`core/works/data/khy/feedback/mobile-direct-market-20261230/requirement-5q.md`）、`RUNTIME-001/003/009`、`PROCESS-013/014`、ADR-0003/0006、DESIGN-ARCH-195

## 背景

手机插件市场当前必须连接电脑后端：目录来自 `GET /api/eco-markets`，安装/卸载来自 `/api/skills/install|uninstall`，已安装状态来自 PC `market-installed.json`。用户要求手机不连电脑也能直连插件源，并已明确选择：

1. 来源 = 内置公共源 + 自定义 URL；
2. 安装 = 手机本地独立管理，不与 PC 同步；
3. 本次同时接入 Agent 调用。

已核实的可复用事实：

- StepFun、Open VSX、Kimi、MCP Registry 均为公开可直连接口，但只有 Skill/MCP 声明可较直接映射；Open VSX 需要 VS Code 宿主，StepFun 多数插件需要适配。
- 手机已有 `LocalSkillStore`、QuickJS 插件安全运行时、`LocalModelStore` 下载器、VFS 安全解包、Ed25519 校验与 API 错误信封。
- QuickJS 运行时目前只有 debug self-test 调用者；生产磁盘 loader、持久化 store、Agent 调用工具均不存在。
- 上游安装规格普遍不带可消费的 checksum/signature；不能把“同一下载地址给出的 hash”当成发布方 authenticity。

## 选项

| 选项 | 做法 | 收益 | 代价 / 风险 |
|---|---|---|---|
| A | 手机继续通过 PC 后端市场，只做 UI 优化 | 改动最小 | 不满足“不连电脑直连源” |
| B | 手机直连四个上游并本地安装 Skill/MCP/QuickJS 插件，复用现有安全运行时 | 满足无 PC 主路径，改动面可控，Agent 可调用 | 需新增源适配、安装台账、生产 loader 与工具接线；上游签名缺失需明确信任模型 |
| C | 在手机内跑完整 PC 后端或复制市场服务 | 表面能力最全 | 重复实现、APK 体积与维护面失控，违背单一实现原则 |

## 结论

选 B。

1. **源适配**：手机内置源清单与 PC `serviceDefaults` 的地址做契约测试；Dart 适配器将四个上游规范化为 `khy-market/1` 目录模型。自定义源使用版本化 `khy-market-source/v1` JSON。
2. **安装范围**：Skill 全链路本地安装/卸载；QuickJS 插件按既有 `PluginManifest` 格式本地安装/装载；MCP 仅保存远程 HTTP/SSE 配置，stdio/npm/pypi/oci 明确不支持；Open VSX 仅浏览。
3. **信任模型**：内置源使用 HTTPS + 固定源白名单 + 用户安装确认，UI 明示上游未提供签名；自定义源必须 HTTPS、显式信任，清单条目必须带 SHA-256，可选 Ed25519 签名。下载过程流式计算 SHA-256，校验通过后才解包。
4. **存储**：App 私有 `<applicationSupport>/market/` 保存来源、安装台账、暂存包、MCP 配置；Skill 放 managed skills 根并并入 `LocalSkillStore`；插件放版本化目录，active 切换原子化，失败回滚。
5. **QuickJS 契约**：插件入口导出 `globalThis.khyPlugin.invoke(action, args)`；原生 `PluginManager` 负责磁盘装载、句柄生命周期、持久化 store 与每次调用能力校验。
6. **Agent 工具**：新增单个 `plugin` 工具，`op=list|invoke`。安装时完成能力同意，调用不逐次弹窗；原生仍按 manifest 逐次校验。禁止新增文件系统、凭据、桥工具、剪贴板读取等 capability。
7. **兼容**：保留 PC 市场模式；无 PC 连接时默认直连。本地安装数据不写 PC 台账，不做双向同步。

## 影响

- 正: 手机获得独立插件市场与 Agent 插件调用能力；Skill 安装复用既有注册表；QuickJS 复用已有能力沙箱。
- 负: 新增源适配与本地存储 schema；上游未签名条目只能做到传输认证 + 固定源 + 安装确认 + hash 记录，不能声称发布方签名验证。
- 必须同步改动: 手机 `lib/core/market/`、`lib/core/skills/`、`lib/core/tools/`、`lib/core/services/device_control.dart`、`lib/ui/screens/plugin_market_screen.dart`、原生 `plugin/PluginManager.kt`、`plugin/FilePluginStore.kt`、`engine/KhyJs.kt`、`MainActivity.kt`、`assets/market_sources.json`、测试；ADR 索引；DESIGN-ARCH-195 实施状态；FEATURE-OWNERSHIP；DATA-SSOT 授权镜像。
- 回滚方式: 关闭直连市场入口并还原对应提交；PC 模式不受影响；用户已装本地资产保留，不执行删除。

## 实施状态

- 2026-12-30: 方案获批并完成首轮实现：直连源适配、自定义源管理、下载/哈希/台账、Skill 安装、QuickJS 生产 loader/持久化 store、`plugin` Agent 工具与直连 UI。
- Skill 安装/卸载后立即重扫 `LocalSkillStore`，安装成功即可供 Agent 使用；UI 明确“安装到手机”，QuickJS 插件标明自动装载，MCP 标明仅保存配置。
- 目录缓存 TTL 15 分钟，手动刷新绕过；四个源并发拉取。安装包缓存 TTL 24 小时，按 URL + SHA-256/大小校验复用，二次安装不重复下载。
- 真机集成：无 PC 加载内置源通过；QuickJS 插件安装/add/toast/卸载通过。原生 JVM 插件安全测试与 Flutter 直连市场回归通过。
- 已知边界：MCP 仅保存远程 HTTP/SSE 配置；stdio/npm/pypi/oci 不支持；Open VSX 仅浏览；`net.fetch` 仍为同步有界实现。
