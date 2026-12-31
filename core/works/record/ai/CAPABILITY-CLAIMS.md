# CAPABILITY-CLAIMS — 能力自评三级清单

> **为什么有这份文件**：2026-11-30 的 22 维竞品对标表把 khyaihub 11 行判错，
> 根因是自评凭文档与印象、不查代码（表中「未宣称」「未实测」即痕迹）。
> 本文件是**能力判断的事前查阅点**：回答「khy 有没有 X」之前先查这里；
> 查不到再 grep；**不许凭印象写「未宣称」**。
>
> **三级口径**（引用必须标注是哪一级）：
> - **宣称** —— 文档 / README 说了什么（最弱，不单独作为结论）
> - **实现** —— 代码里有什么（路径:行号）
> - **实测** —— 跑起来是什么行为（命令 + 输出/测试读数）
>
> **判据学自 `docs/10_规范/registry/CAPABILITY-VOCAB.json`：实测，不是愿望。**
> 行号随时间漂移，判据以符号名为准。首建：2026-11-30（[MGMT-PLAN-012] 轮）。
> 维护：任何「能力新增 / 接线 / 退役」落地时同步更新对应行。

## 使用规则（四条）

1. 写任何能力结论前先查本文件；没有对应行先 grep 再落笔。
2. 结论必须带级（宣称/实现/实测）与证据；拿不出证据的结论降级为「待核」。
3. 「文档没写」≠「没有」；「函数没接线」≠「没有函数」——两者都要写清楚是哪一等。
4. 跨项目对标至少做到「对方宣称 vs 我方实现」；要下「谁强」的结论，须双方实测。

---

## 一、22 维对标表纠正记录（2026-11-30 核实，对星瑶 Y-code v1.4.4）

> 原表 = 人提供的 22 维对比表（khyaihub 列为自评/宣称级）。「核实后」列全部有证据。
> 完整论证（含星瑶侧公开设计逐条对账）见 [MGMT-PLAN-012]。

| # | 维度 | 原表判定 | 核实后 | 级 | 证据 |
|---|---|---|---|---|---|
| 1 | 双形态界面 | 星瑶更完整 | 误判（khy 三形态：TUI + Electron 桌面 + Web UI） | 实现 | `apps/khyos-desktop/`、`cli/` 192+ 文件 |
| 2 | 终端体验 | 星瑶领先 | 部分误判：主题/Markdown/思考流/@挂载/Tab 全在，**仅缺 tokens/s** | 实现+实测 | `themeRegistry.js:210`（8 主题，jest 过）、`markdownRenderer.js:823/892`、`atMentionInject.js:97`、`router.js:3429`；`turnStats.js:104`（14/14 过，无速率） |
| 3 | 工具数量 | 星瑶 94 占优 | **误判-反向：khy 198** | 实测 | `src/tools` loadTools 后 `getAll().size = 198`（2026-11-30 运行时） |
| 4 | 多模型网关 | khy 领先 | 确认（16 适配器级联 + 熔断 + 人民币计价） | 实现 | `gateway/aiGateway.js` |
| 5 | 子代理编排 | 平手 | 互有胜负：khy 30 类型 vs 星瑶 5+；深度默认 2 vs 3 | 实现 | `agents/` 42 文件、`AgentTool/index.js:183-186`、`subAgentOrchestrator.js:324` |
| 6 | 计划/工作流 | 星瑶更完整 | 误判（khy：PlanTool 族 + JSON 图 DAG 执行器 1000 步 + 节点 parity 守卫） | 实现 | `tools/PlanTool.js`、`workflowExecutor.js:2/49`、`check-workflow-node-parity.js` |
| 7 | 内核状态机 | 星瑶领先 | 部分误判：FSM 已驱动热路径且默认开；差异是 fail-soft vs fail-loud 语义 | 实现+实测 | `fsm.js:133-137`、`flagRegistry/index.js:3283`（运行时实测 default-on=true）、`toolUseLoopCore.js:196-208`、`replSession.js:1860` |
| 8 | 崩溃恢复 | 星瑶领先 | 部分误判：WAL+CAS/租约+心跳/interrupted 不重放/incomplete-run 检测全有；**缺 AI 回合事件 Journal** | 实现+实测 | `taskBoard.js:195-198/285-289/622-646`、`ownerLease.js:363-378/417-438`、`toolLoopJournal.js:313-335`（19/19 过）、`resumeAdvisor.js:19-21` |
| 9 | 上下文缓存 | 星瑶领先 | **误判-反向**：命中率可观测/稳定前缀/插入式折叠/前缀指纹+归因/golden 字节锁五要素全有 | 实现+实测 | `cacheWarning.js:85-92`、`claudeAdapter.js:2944-2957`、`compactionStages.js:68-116`、`promptPrefixShape.js`、`systemPromptBoundary.test.js`（6/6 过）；数学设计 `[DESIGN-MATH-005]` |
| 10 | 长期记忆 | 星瑶领先 | 部分误判：四类+Dream 双引擎+画像+自演化+日志+索引全在；**recall 契约缺 + memoryCompressor 零调用方** | 实现 | `memoryBridge.js:32-38`、`memoryDreaming.js:24-44`、`projectProfile/index.js:28-64`、`evoEngine/index.js:29-51`、`memdir.js:482` |
| 11 | 撤销机制 | 星瑶领先 | 部分误判：/turn-rollback 两阶段零写 + durable manifest + /undo 全在；**recorder-coverage 启动门未接生产** | 实现+实测 | `turnCheckpointService.js:289-315/461-504`（15/15 过，含两条 validateRecorderCoverage 用例）；生产调用方 grep 零命中 |
| 12 | 移动端 | khy 领先 | 部分确认：mobile 客户端/桥已存在；新增 PC 侧通用 Android 视觉 Agent（E 式闭环） | 实现+单测 | `tools/PhoneGuiAgentTool`、`phone/gelab/gelabAgentRunner.js`；定向 159/159、权限 6/6；**真机未验收** |
| 13 | 量化能力 | khy 独家 | 确认 | 宣称 | khyquant 独立项目 |
| 14 | 扩展生态 | 星瑶略领先 | **误判-反向**：43 技能 + 12 插件子命令 + 19 MCP 预设（OAuth/HTTP） | 实现 | `skills/built-in/` 43 manifest、`router.js:2192-2213`、`mcpServerPresets.js:55` |
| 15 | 自动化任务 | 星瑶更完整 | 部分真缺口：定时/周期双端齐备；**补跑 + 延迟执行真缺** | 实现 | `cronScheduler.js:361-373`（只去重无 backfill）、`automationStore.ts:101-118` |
| 16 | 测试体系 | khy 领先 5.2× | 确认（4,201 vs 813） | 宣称 | — |
| 17 | CI/质量门 | khy 领先 | 确认（20+ check:*） | 宣称 | `scripts/ci/` |
| 18 | 文档体系 | khy 领先 | 确认（1,083 篇编号轴） | 宣称 | `docs/` |
| 19 | 部署分发 | khy 领先 | 确认 | 宣称 | PyPI + npm + Docker |
| 20 | 社区影响 | 星瑶领先 | 真差距-非代码（0 vs 49 star），归运营面 | — | — |
| 21 | License | 星瑶领先 | 需人拍板：无 LICENSE 文本载体（B-S4.1 未闭合） | 实现 | `backend/package.json:91` 声明 LicenseRef-Source-Available 无文本 |
| 22 | 版本管理 | 星瑶领先 | 部分真缺口：9 tag 最新 v1.1.15，版本已 1.3.0（断更 2 个 minor） | 实测 | `git tag` + `pyproject.toml`（2026-11-30） |

**统计**：完全误判 5 行（1/3/6/9/14，其中 3 行反向）、部分误判 5 行（2/7/8/10/11）、
部分真缺口 2 行（15/22）、非代码 1 行（20）、需人拍板 1 行（21）、确认领先 7 行、互有胜负 1 行（5）。

---

## 二、内核可靠性五件套（对等实现速查）

| 件套 | 状态 | 一句话证据 |
|---|---|---|
| 严格状态机 | 有，且驱动热路径、默认开 | `fsm.js` + `toolLoopPhases.js`；`toolUseLoopCore.js:196-208` 8 处 fire、`replSession.js:1860` 约 50 处；门控运行时实测 default-on |
| SQLite journal 崩溃恢复 | 机制全有；缺 AI 回合事件 Journal | `taskBoard.js` WAL+CAS 同事务、`ownerLease.js` 心跳 fail-closed、`agenticHarnessService.js:211-212` interrupted 不重放、`toolLoopJournal.js` 19/19 |
| 按回合撤销 | 全在；启动红线门未接生产 | `turnCheckpointService.js` 两阶段零写 15/15；`validateRecorderCoverage` 仅定义+导出 |
| 四级水位线压缩 | 有且更深（数学建模公开设计） | `compactionStages.js` 四层递价 + `[DESIGN-MATH-005]` + microcompact 47/47 |
| 请求指纹防漂移 | 有 | `promptPrefixShape.js` SHA-256 + 命中率跌破归因 + golden 字节锁 6/6 |

---

## 三、已知「名义具备、生产未接线」（自评最易漏的一类，逐条跟踪）

| # | 位置 | 名义能力 | 实际状态 | 首录 |
|---|---|---|---|---|
| 1 | `turnCheckpointService.js:396` `validateRecorderCoverage` | 启动校验撤销覆盖无死角 | 函数 15/15 测试在（含正反两分支）；**生产零调用**（grep 第一手复验） | 2026-11-30 |
| 2 | `memoryCompressor.js` | 压缩边界推进（recall 契约的数据基础） | **全 src 零调用方**（仅 `memoryBridge.js:7` 注释提及） | 2026-11-30 |
| 3 | `tests/.../stateMachine/__tests__/fsm.test.js` | FSM 测试覆盖 | **quarantine 空壳**（原始测试因编码损坏全损，覆盖记为债务见 `docs/05_TEST_测试/tests-debt/DEBT.md`）；FSM 本体在跑但无覆盖 | 2026-11-30 |

> 这一节是「有实现 ≠ 在生效」的登记处。新增一条的标准：grep 证实生产无调用方，
> 且测试或注释能说清它本来该在哪被调用。

---

## 四、实测基线（2026-11-30，可复跑）

```bash
# 工具计数（运行时，Map.size）
cd runtime/node/backend && node -e "const t=require('./src/tools');console.log(t.getAll().size)"   # 198

# FSM 门控默认值（运行时）
cd runtime/node/backend && node -e "console.log(require('./src/utils/flagRegistry').isFlagEnabled('KHY_FSM_ENABLED',{}))"  # true

# 可靠性套件（node:test 方言，共 54 断言）
cd runtime/node/backend && node --require ./tests/nodeTestEnvPin.cjs --test tests/tui/turnStats.test.js tests/services/turnCheckpointService.test.js tests/services/toolLoopJournal.test.js tests/services/systemPromptBoundary.test.js
# turnStats 14/14 · turnCheckpointService 15/15 · toolLoopJournal 19/19 · systemPromptBoundary 6/6

# jest 方言（共 47 断言）
cd runtime/node/backend && npx jest tests/themeRegistry.test.js tests/services/contextMicrocompact.test.js
# 2 suites passed · 47 tests passed
```

注意两条跑法陷阱（2026-11-30 实测踩到）：① `getAll()` 返回 **Map**，
用 `.size` 不是 `Object.keys().length`（后者恒 0）；② node:test 输出经 cmd 管道
给 findstr 时 `#` 汇总行可能因编码不匹配而退出码 1——**以汇总行读数为准，
别以管道退出码判红**。

---

## 五、与其它文档的分工

| 问题 | 真源 |
|---|---|
| 22 维核实的完整论证、星瑶侧公开设计对账、6 项收口方案 | [MGMT-PLAN-012]（本文只存结论与证据指针） |
| 「先查机械等价物再判断是否真缺」的方法论 | [MGMT-RPT-029] |
| 一核多终端的能力状态判据（available/degraded/missing） | `docs/10_规范/registry/CAPABILITY-VOCAB.json`（本文三级口径的范式来源） |
| 仓库结构 / 契约 / 红线（AI 必读三件套） | `core/works/record/ai/` 下的 `MAP.md` / `CONTEXT.yaml` / `GUARDS.md` |

---

## 六、社区资源 API（2026-12-02）

| 能力 | 状态 | 证据 |
|---|---|---|
| 资源创建、查询、编辑、删除 | 实现 | `runtime/node/backend/src/routes/community.js`；`server.js` 挂载 `/api/community` |
| 成员与角色权限 | 实现 | `CommunityMember` + 路由 `canView` / `canEdit`；仅 owner 可删除和管理成员 |
| 收藏与克隆 | 实现 | `CommunityFavorite`；`POST /resources/:id/favorite` / `clone` |
| 公开/私有/分享隔离 | 实现 | `visibility` + `membershipFor`；无成员时私有/分享资源拒绝读取 |
| live 验收 | 未测 | 无专项测试、迁移验证或 HTTP smoke 记录 |

结论：记为**实现级**，不得据此宣称“社区功能已上线”。完整契约与验收门槛见 [IMPL-DOC-005]。

---

## 七、2026-12-12 复测与补录

> 读数日期 2026-12-12，均为本机读数；审计日志约 7 天滚动，引用前复核窗口。
> 取证探针与口径说明隔离在 `works/data/khy/T4-transient/tmp/housekeeping/2026-12-12/audit-stitched-20261212/`（附 `MANIFEST.md`）。

**复测**（对应 §一 / §四 的 2026-11-30 读数；旧读数是带日期的记录，原样保留）：

| 项 | 2026-11-30 | 2026-12-12 | 级 | 证据 |
|---|---|---|---|---|
| 工具数量 | 198 | **200** | 实测 | `cd runtime/node/backend && node -e "const t=require('./src/tools');console.log(t.getAll().size)"` |
| 版本管理 | 9 tag，最新 v1.1.15，版本已 1.3.0 | 本地 28 个 tag，版本 tag 仍只有 5 个（v1.1.8 / 1.1.9 / 1.1.12 / 1.1.14 / 1.1.15），版本已 1.3.2 | 实测 | `git tag` + `pyproject.toml` |

**补录**（此前无行）：

| 能力 | 状态 | 级 | 证据 |
|---|---|---|---|
| 公开发布 | 停在 1.1.7（2026-07-14）：PyPI `khy-os` 仅此 1 版，npm `@khy-os/khy-os` 24 版、末版同日；两处 homepage / 仓库 / issue 链接都指向已 404 的 `github.com/kodehu03/khy-os` | 实测（网络查询） | `packages.cjs` |
| 工具能力探针 | 审计日志窗口 12-06~12-12 共 873 次，成功 27 次（3.1%）；其中 634 次被 T-044 `envPinValidator` 以 `env_pin_invalid` 挡在本地（报「钉选通道 relay_api 未注册」） | 实测 | `works/data/khy/T1-domains/telemetry/audit/trace-events.jsonl`，按 `promptPreview` 前缀分组（`telemetry-prompts.cjs` / `telemetry-probe.cjs`） |
| 图片转述 | 同窗口 103 次，成功 0 次 | 实测 | 同上 |
| 会员等级 | 名义具备、生产未接线：`requireMembershipTier` 只有定义与导出，源码内零调用点 | 实现 | `runtime/node/backend/src/middleware/auth.js`（`:247` 定义、`:321` 导出） |
| 支付通道 | 只有 `mock` 一个 provider（`DEFAULT_PROVIDER` 亦然） | 实现 | `runtime/node/backend/src/services/gateway/paymentGatewayService.js:14-18` |
| 许可证文本 | 仓库根与 `core/works/ship/` 均无 LICENSE 文件（同 §一 第 21 行，仍待人拍板） | 实现 | 目录实测 |

---

## 八、2026-12-30 Android 系统桌宠

| 能力 | 状态 | 级 | 证据 |
|---|---|---|---|
| Android 系统桌宠 | 已实现：原生 `PetOverlayService` 跨应用悬浮，默认关闭，授权后启用，支持拖动/点按/长按菜单 | 实现+自动化实测 | `apk/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/PetOverlayService.java`；`PetPolicyTest` 通过 |
| Khy 状态联动 | 已实现：任务执行、待审批、完成/失败、电脑连接、通知、桥状态映射为动作与气泡 | 实现+自动化实测 | `PetPolicy.java`；`PetPolicyTest` 5 项通过 |
| Amoo 素材复用 | 已实现：31 个 WebP 动作/表情资产并入 Flutter 资产，来源与授权记录在 `SOURCE.json` | 实现+安装包核对 | `apk/khy-os-client-app/assets/brand/pet/amoo/`；debug APK 内核对到 31 个 WebP |
| 应用内桌宠保留 | 已实现：原 `KhyPetOverlay` 保留；修复卡片高度漏算边框导致的 2px 溢出 | 自动化实测 | `flutter test test/khy_pet_test.dart` → 27 pass |
| 真机显示与触控 | 未测 | 待验 | 本轮只构建 debug APK，未安装真机 |

---

## 九、2026-12-31 手机流畅操控电脑（F-11）

| 能力 | 状态 | 级 | 证据 |
|---|---|---|---|
| 桌面高帧率采集 | 已实现：隐藏 Electron 渲染进程 legacy desktop `getUserMedia` + `canvas.toBlob`，主进程采集兜底；打包态 1280×720 实测 19.79fps | 实现+实测 | `desktop/src/main/desktopCaptureWindow.ts`、`desktop/src/renderer/desktopCapture.ts`、`desktop/src/main/deviceDesktopMirror.ts`；15 秒 297 帧，`captureSource=hidden-window`、`lastCaptureMs=5` |
| 持久键鼠注入 | 已实现：PowerShell JSONL 子进程复用 C# P/Invoke，move 合并、离散事件保序、累计回执 | 实现+实测 | `desktop/src/main/desktopInputInjector.ts`；真实探针 `+24,+16` 后光标精确移动，`-24,-16` 恢复原坐标 |
| 手机触控板/点按/键盘 | 已实现：相对触控板、绝对点按、键盘/文本工具栏、本地光标、单飞 JPEG 解码 | 实现+自动化实测 | `apk/khy-os-client-app/lib/ui/screens/desktop_mirror_screen.dart`、`lib/core/services/desktop_mirror.dart`；Flutter 16 pass，契约/帧门 22 pass / 3 skip |
| 控制优先与 Relay 直播分流 | 已实现：输入/缓冲压力时丢旧媒体，状态 4Hz 节流；Relay live 帧离线即丢，可靠控制短 TTL | 实现+自动化实测 | `deviceDesktopMirrorService.js`、`deviceLinkWss.js`、`relayServer.js`；后端 mirror + Relay 26 pass |
| 手机新手势真机闭环 | 待验：APK 已覆盖安装，真机 PIN 锁屏，未完成触控板/组合键/RTT/Relay 实机验收 | 待验 | `FEATURE-CHECKLIST.md` F-11；不得据桌面侧读数宣称手机真机已通过 |

---

## 十、2026-12-31 apk_analyze 只读 APK 分析

| 能力 | 状态 | 级 | 证据 |
|---|---|---|---|
| App 内 APK 拆包分析 | 已实现：纯 `java.*` 解析 ZIP、二进制 AndroidManifest、DEX 头、.so/ABI、res/assets、APK Signing Block v2/v3/v3.1、证书与整包 SHA-256；不依赖 aapt/apktool/python/root/网络 | 实现+JVM 实测 | `apk/khy-os-client-app/android/app/src/main/java/com/khyos/khy_os_client/bridge/ApkAnalyzer.java`；真实 release APK 读出包名/versionCode/30 权限/DEX/v2 证书；v3 真签名夹具与 v3.1 合成元数据夹具均读出证书和算法，证书 SHA-256 `cb16f14c…9f93d` |
| 桥工具入口 | 已实现：`apk_analyze` 支持 md/json/both 与 max_md，四类错误码带修法，不占读预算 | 实现+自动化实测 | `ApkAnalyzeTool.java`、`Tools.java`、`ToolSchema.java`、`LoopModes.java`、`SelfDesc.java`、`khy_bridge_guide.md/.html`；聚焦单测通过 |
| 真机执行 | 已验收：PZ261A 覆盖安装 1.1.56+46，`format=both` 正常回执；不存在/不可读/非 zip/format 错误分别返回 not_found/permission_denied/apk_unreadable/invalid_arguments，均不崩 | 实测 | `core/works/data/khy/feedback/apk-analyze-20261231/device-output.json`；证书 SHA-256 `cb16f14c…9f93d`，permission_count=30 |

---

## 十一、2026-12-31 Amoo 原生工具三态与 image_gen

| 能力 | 状态 | 级 | 证据 |
|---|---|---|---|
| 桥内图片生成 | 已实现：`image_gen` 走 Khy OS `/api/image/generate`，落盘后回 path/bytes/sha256/mime，并触发媒体扫描 | 实现+JVM 实测 | `ImageGenSpec.java`、`ImageGenTool.java`；同一 prompt 两次路径不同、哈希回读一致；四类错误码单测通过 |
| Amoo 原生工具证据 | 已实现：native_only 透传，verified/pending/failed 三态；pending 不判失败，产物落盘自动翻 verified | 实现+自动化实测 | `AmooToolCallAdapter.java`、`AmooOpenAiServer.java`、`tool_verdict.dart`、`amoo_native_turn_runner.dart`；三份 fixture 仅第三份 failed |
| 产物导入 | 已实现：导入到 amoo-artifacts/<日期>/，写 manifest.json，失败批次 ok=false | 实现+自动化实测 | `amoo_artifact_importer.dart`；PNG fixture 的 MIME 与 SHA-256 清单一致 |
| 真机图片成功路径 | 待验：桥调用已通，当前手机未连接/登录 Khy OS 后端，回执明确缺少 apiBaseUrl/accessToken | 待验 | `core/works/data/khy/feedback/amoo-native-image-20261231/`；需 `/api/image/backends` 显示 anyConfigured=true 后复测 |

