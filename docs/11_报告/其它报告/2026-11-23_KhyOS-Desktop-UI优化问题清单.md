# KhyOS Desktop UI 优化问题清单

> 建立：2026-11-23 | 来源：UI 评审（截图 + `apps/khyos-desktop` 源码静态走查）
> 口径：问题条目 = 一个可独立执行、可独立验收的任务。派发到子会话（StepFun）执行，
> **完成后回填本清单**（结论、实际改动文件、门禁结果），完成后从待办清单移除。
> 仓库：`D:\Portable\1-code\Khyaihub`；范围：`apps/khyos-desktop`（Electron + React + Tailwind 4）。

## 0. 总览

| ID | 优先级 | 标题 | 主要文件 | 状态 |
|---|---|---|---|---|
| P0-1 | P0 | 发送按钮禁用态对比度约 1.9:1 | `theme/globals.css`、`composer/Composer.tsx` | ✅ 已完成 |
| P0-2 | P0 | 空态「模型未选」无引导，首屏不可用 | `ui/EmptyState.tsx`、模型状态 | ✅ 已完成 |
| P1-3 | P1 | 输入区工具栏「读数 / 动作」视觉等权 | `composer/Composer.tsx` | ✅ 已完成（对比度已修正并复验） |
| P1-4 | P1 | 权限等级切换无确认、无影响说明 | `composer/ModeSelector.tsx` | ✅ 已完成 |
| P1-5 | P1 | 会话标题是裸 id，且混入动作按钮 | `message/AppHeader.tsx` | ✅ 已完成 |
| P1-6 | P1 | 侧栏标题截断后悬停取不回全文 | `layout/WorkspaceSidebar.tsx` | ✅ 已完成 |
| P1-7 | P1 | 空态右上水印斜杠像渲染瑕疵 | `ui/EmptyState.tsx` | ✅ 已完成 |
| P1-8 | P1 | 桌宠浮窗压标题栏、10px 文字、术语裸露 | `pet/KhyPet.tsx` | ✅ 已完成 |
| P2-9 | P2 | 品牌串三写并存 + 通知层泄漏 ZCode | 跨文件 + `main`/`host` | 🔄 两阶段收口中（第一阶段完成） |
| P2-10 | P2 | 空态副标题中文词内断行、快捷动作语义混排 | `ui/EmptyState.tsx` | ✅ 已完成 |
| P2-11 | P2 | 发送后输入框硬跳变，焦点/内容易丢 | `App.tsx`、`composer/Composer.tsx` | ✅ 已完成 |
| P2-12 | P2 | 侧栏快捷键显示不一致 | `layout/WorkspaceSidebar.tsx` | ✅ 已完成 |
| R-13 | — | 复评：六维评分 + P0/P1/P2 分级问题表 | 只读（verifier） | 待处理 |

> 并发约束：同一文件同一时刻只允许一个任务写。派发按波次进行——
> 波次 1 = P0-1 / P0-2 / P1-5 / P1-8；波次 2 = P1-3 / P1-4 / P1-6 / P1-7；
> 波次 3 = P2-10 / P2-11 / P2-12；波次 4 = P2-9（跨文件，收口）；波次 5 = R-13（只读复评）。

---

## P0-1 发送按钮禁用态对比度约 1.9:1

**现象**：`composer/Composer.tsx:1441-1448` 发送按钮用 `disabled:opacity-40` 整体降透明度；
浅色主题 `--color-primary: #9c4116`（`globals.css` 的 `.theme-zai-light` 块）压到 40% 后底色约
`#d7b3a2`，白字对比度约 **1.93:1**（AA 需 4.5:1）。截图上「发送」呈淡肉色、字几乎不可读。

**矛盾点**：`globals.css:57-58` 注释已写明「替代此前的 `hover:opacity-90`（那会让整块按钮一起变淡）」——
同一坑在禁用态上又踩了一遍。

**影响**：主行动在空态首屏（无输入即禁用）几乎不可见，用户无法确认按钮存在。

**建议**：新增「主按钮禁用态」语义令牌（`@theme` / `:root` / `.theme-zai-light` 三层同登记），
禁用态改用该令牌、禁用整块 opacity；保留 `disabled:cursor-not-allowed`，补 `aria-disabled`。

**验收**：`node --test` 对应契约测试通过；发送按钮 class 不含 opacity 修饰；
给出实测底色/前景色与对比度比值；三守卫全绿。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/theme/globals.css
  （@theme L63-72 / :root 暗色 L213-214 / .theme-zai-light 浅色 L354-355）
- apps/khyos-desktop/src/renderer/components/composer/Composer.tsx
  （L631-633 sendDisabled 单一真源；L1444-1449 发送按钮）
- apps/khyos-desktop/tests/uiSendButtonDisabledState.test.cjs（新建，13 条断言）

关键改动：新增 --color-primary-disabled-bg / -fg 语义令牌并在 @theme / :root / .theme-zai-light
三层同登记（@theme 默认取暗色值，遵循本文件双主题惯例）；发送按钮弃用 disabled:opacity-40，
改走禁用态令牌并补 aria-disabled，禁用态悬停钉在禁用底色（防 hover 漏进禁用态），
保留 cursor-not-allowed，hover/active 沿用既有 --color-primary-hover / --color-primary-active。
契约测试走源码扫描约定（同 desktopUiContract / composerInputFrame），并把对比度判据做成真算而非抄数。

门禁：npm run typecheck ✅（既有 4 条基线错误，无新增）
      node --test uiSendButtonDisabledState.test.cjs ✅ 13/13
      check-change-safety（显式路径扫本任务 3 文件）✅ no safety findings
      check-agent-rules（显式路径）✅ passed, no violations
      check-gov-rules ✅
      check-repo-layout ❌（dangling-task 104>101、domain-direction 202>199、
        shadow-dir-subtree runtime/node/backend/.khy —— 全部来自工作树既有脏改，
        输出零处提及 khyos-desktop，本任务零贡献）

对比度实测（WCAG 2.2 相对亮度实算；算法先用现状数字校准：#9c4116@40% 叠浅色面板
  = #d7b3a2，白字 = 1.93:1，与题述一致）：
  暗色 #b08a66 on #2a1f18 = 5.10:1
  浅色 #9c4116 on #f2e0d4 = 5.15:1
  常态参考 白 on #9c4116 = 6.60:1

遗留：① check-repo-layout 三项红归属他人（.khy 影子目录 / commandSchema.js+prompts.js
        跨域 require / docs 失效 npm 目标引用），需归属方处理；
      ② 新测试文件尚未登记进 apps/khyos-desktop/package.json 的 test 脚本（编排方统一登记）；
      ③ 本机 git/npm 不在 PATH，子任务改用 D:\Portable\2-tools\git-portable 与
        node 直跑 npm-cli.js 完成等效验证，--changed 类门禁按守卫提示改为显式路径扫描。
```

---

## P0-2 空态「模型未选」无引导，首屏不可用

**现象**：`ui/EmptyState.tsx:98-121` 空态问候「下午好呀，接下来交给我吧」，但工具栏模型选择器仍是
占位「选择模型」，发送键禁用，首屏无任何一步指引。

**影响**：首次打开面对一个不能用的输入框，承诺与能力脱节。

**建议**：读 `utils/useModelCatalog.ts` 与选中模型状态判定「是否真的没有可用模型」；
无模型时给一步明确指引并把「选择模型」提为该状态下的主行动；有模型未选时自动选中默认模型
（优先设置里的偏好，其次清单第一个），并在注释写明选择依据；状态切换用 KhyOS 自己的 toast 提示。

**验收**：「无模型 / 有模型未选 / 已选」三态的实际表现；三守卫全绿。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/utils/useModelCatalog.ts（265 行，CRLF）
  L138-176 新增选中态单一真源：selectModel（只置状态，供启动恢复）、
  subscribeModelSelection / getModelSelection / useSelectedModel（useSyncExternalStore 订阅）、
  chooseModel（selectModel + 既有 persistModelSelection 落盘通道）、
  纯函数 pickDefaultModelId(persistedId, options)。原有 persistModelSelection /
  loadPersistedModelSelection / reconcileModelSelection / useModelCatalog / groupByProvider 未动。
- apps/khyos-desktop/src/renderer/App.tsx（994 行，CRLF）
  L184  const selectedModel = useSelectedModel() —— 取代原 useState，不再存第二份状态
  L199-217 恢复 effect 增加 persistedIdRef + persistedModelLoaded，恢复走 selectModel(id)（不回写）
  L250-263 首屏自动选择 effect：autoSelectNotifiedRef once 守卫；门槛为
    「持久化未加载完 / 采集中 / 已选中 / 无可用模型」时 return；chooseModel(id) 落盘 +
    addToast({type:'info', title:'已自动选择模型「…」，可随时点击模型按钮更换'})
  L269-270 handleModelChange 改走 chooseModel。stale 对账 effect（228-242）与主界面渲染未动。
- apps/khyos-desktop/src/renderer/components/ui/EmptyState.tsx（216 行，CRLF）
  L81-83 接 useModelCatalog() + useSelectedModel() 真源，needsModelPrompt = !catalog.loading && !selectedId
  L118-128 输入卡上方引导块，文案按有无选项二分布局
    （有选项 →「先选一个模型即可开始」；无选项 → 复用既有 key chat.error.noAvailableModel）
  L150-213 ModelPromptPicker：primary 按钮复用 chat.toolbar.model.label，弹层经 groupByProvider
    与 composer 同源，选中走 chooseModel(o.id) 落盘，空目录分支诚实显示 error || t(...)
- apps/khyos-desktop/tests/uiEmptyStateModelPrompt.test.cjs（新建，237 行 CRLF，17 条断言）
  纯逻辑层（esbuild 转译后单测 pickDefaultModelId / 选中态存储 / chooseModel 落盘通道）
  + 源码契约层（引导门槛与位置、二分布局、primary 按钮、App 自动选择与 once 守卫、单一真源）
  + 硬边界层（复用 key 在 zh-CN.json 真实存在、无「已就绪」式承诺、空目录不给空面板）

三态均由真实数据源驱动、无写死分支：
  采集中（catalog.loading）  → 不引导（不把「还没采回来」说成「没有模型」）
  有可用模型未选中            → 引导块 + primary「选择模型」；App 首屏自动选择随即使之消失，
                                此态为其生效前的瞬时态，picker 兜底
  无可用模型                  → 引导块 chat.error.noAvailableModel；picker 展开给出采集失败原因或事实本身
  持久化 id 失效（stale）     → 不改选，保留原值 + 既有 stale toast（P3-7 设计不变）

门禁：npm run typecheck ✅（既有 4 / 实际 4，0 新增）
      node --test uiEmptyStateModelPrompt.test.cjs ✅ 17/17
      node --test 全量第一组（28 个 .mjs）✅ 378/378
      契约测试组（含 desktopUiContract / composerInputFrame / modelsUiContract /
        uiSendButtonDisabledState / brandMark / 本测试）✅ 93/93
      check-change-safety（显式路径 4 文件）✅ exit 0
      check-agent-rules（显式路径 4 文件）✅ no violations
      check-gov-rules ✅ exit 0
      khy doctor ✅ exit 0（6 通过 / 2 警告：本机无 Python、SQLite 未初始化，均环境项）
      archDebtScan（R4）✅ 本任务 4 个文件全部 clean，行数 216/265/994/237 远低于 2500
      CRLF/BOM 字节核验 ✅ 4 文件全 CRLF、无 BOM、无混合换行
      check-repo-layout ❌（4 条 spawnSync git ENOENT（git 不在本会话 PATH）+
        B8 影子目录 runtime/node/backend/.khy，今日 12:50 创建、早于本会话 14:46，
        内含 khyquant/data/khy-quant.db，归属外，未擅自清理；
        2 条 warning functional-unit 277 / entry-buffer 2435 均低于基线 290/2470）

关键设计判断（值得留档）：子任务在自检中发现自己最初写的 needsModelPrompt 门槛
  （要求 options.length === 0）会让 picker 的选项列表分支永远不可达 —— 即死代码。
  最终改为「未加载中且未选中」为门槛、文案按有无选项二分布局，使 picker 可达、
  无死代码，且无模型时仍诚实。这一处是子任务自查发现的，不是评审指出的。

遗留：① 新测试文件未登记进 package.json 的 test 脚本（编排方统一登记）；
      ② check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账；
      ③ khyos-desktop 未安装 jsdom，故 7 个既有 DOM 测试文件在本环境失败，
        本任务因此没有引入依赖 jsdom 的 DOM 层测试。
```

---

## P1-3 输入区工具栏「读数 / 动作」视觉等权

**现象**：`composer/Composer.tsx:1367-1452`。代码已分「状态簇（只读读数）」与「动作簇（可点控件）」，
但渲染上同字号同色、簇间仅 `gap-2`（8px），用户分不清「上下文已用 0 / 总量 128K」与
「安全访问 / 最高 / 选择模型」的性质。

**约束**：框内零线条是 2026-10-26 人定决策，不得加分隔线 → 只能靠层次与间距区分。

**建议**：读数与控件必须**都**满足信息性文字的 ≥4.5:1 门槛 —— `globals.css` 文字阶梯里
`foreground-muted` 是信息级（4.5:1）、`foreground-subtle` 是装饰级（3:1，且该文件明确写着
「占位符是文字，按 4.5:1 走 muted，不给豁免」），读数是文字，**不得降到 subtle**。
层次靠色阶以外的手段实现：簇间距 `gap-2` → `gap-3/4`、读数用 `tabular-nums`、读数不带 chevron、
hover 反馈区分；窄窗换行时状态簇整体让位、发送按钮不被拆散。框内零线条仍是硬约束。

**验收**：浅/暗两主题下的工具栏表现说明；读数前景色对 input 底与 card 底**实测 ≥4.5:1**；三守卫全绿。

**执行记录**：

```
状态：已完成（读数对比度修正轮亦已完成，见文末「修正轮记录」）
改动文件：
- apps/khyos-desktop/src/renderer/components/composer/Composer.tsx
  L133  ContextUsageButton 触发按钮：foreground-muted → foreground-subtle，tabular-nums、
        hover affordance、aria-haspopup="dialog" 原样（可点读数按读数渲染）
  L231  BackgroundTasksButton 触发按钮：同上，补 tabular-nums（3s 轮询刷新不抖动）
  L1394 字数读数 span：foreground-muted → foreground-subtle
  L1389 右侧容器：簇间距 gap-2 → gap-3；flex-wrap / justify-end / min-w-0、动作簇 shrink-0、
        发送按钮 shrink-0 whitespace-nowrap 原样，窄窗换行让位行为零退化
  L1366-1380 / L1390 / L1406 注释重写为层次说明（色阶 + 间距分层、不画线、两类令牌各自取值）
  P0-1 成果未动：L633 sendDisabled、L1446-1454 发送按钮禁用态逐字保持
- apps/khyos-desktop/tests/uiComposerToolbarHierarchy.test.cjs（新建，220 行 CRLF，15 条断言）
  H1 读数/控件前景令牌分层（含互不串色）；H2 globals.css 三层同登记 + 工具类存在 +
  工具栏行无硬编码色值；H3 簇间距 gap-3 + 行内无 border-t/border-b；H4 换行结构不退化 +
  P0-1 不回归
- apps/khyos-desktop/src/renderer/theme/globals.css：未改（foreground-subtle/-muted 已三层登记，
  .text-foreground-subtle 与 .gap-3 工具类均已存在）

门禁：npm run typecheck ✅（既有 4 / 实际 4，0 新增）
      node --test uiComposerToolbarHierarchy.test.cjs ✅ 15/15
      node --test composerInputFrame.test.cjs ✅ 10/10
      另跑 8 个扫描 Composer.tsx 的既有测试全绿（uiSendButtonDisabledState 13/13、
        pasteImageScale 5、toolExecutionTurn 13、slashCommandMerge 24、turnPhaseBroadcast 12、
        uiAgentModeConfirm 12、uiEmptyStateModelPrompt 17）
      check-change-safety（显式路径 2 文件，含便携 Python）✅ no safety findings，密钥检查实跑零命中
      check-agent-rules ✅ no violations (2 files)
      check-gov-rules ✅ exit 0
      check-repo-layout ❌（shadow-dir-subtree runtime/node/backend/.khy；dangling-task 104/101；
        domain-direction 202/199 —— --list 全量清单核对，khyos-desktop / 新测试 / Composer.tsx
        命中数均为 0；两条 warning functional-unit 277<290、entry-buffer 2434<2470 均低于基线）
      变异验证：把字数读数改回 muted → 测试 13 过 2 红（正是「字数读数」与「互不串色」两条），
        恢复后 SHA256 与基线逐字节一致（ADAC78B2…），证明测试守得住、恢复无痕

修正轮记录（已完成）：读数前景色选错了一档 —— 上一轮按「读数退后」把三处读数从 foreground-muted 改成
  foreground-subtle，但按 globals.css 自己的文字阶梯（L72-88），subtle 是**装饰级**（门槛 3:1），
  且该文件明确写着「占位符是文字，按 4.5:1 走 muted，不给豁免」。而「上下文已用 0 / 总量 128K」
  「字数」「Bash 3 个，子智能体 0 个」是**信息性文字**，应按 4.5:1 走 muted。
  实测：底部形态 input 底 暗色 4.03:1 / 浅色 3.63:1；card 形态 暗色 3.67:1 / 浅色 4.03:1 —— 全部 < 4.5:1。
  **这是编排方给的提示词的错**（提示词让读数用 subtle）。修正轮走路线 (a)：三处读数前景色
  foreground-subtle → foreground-muted，其余类名（tabular-nums / hover:text-foreground /
  hover:bg-surface-hover / aria-haspopup）逐字未动；层次由已在位的非对比度手段承载
  （gap-3 vs gap-1、tabular-nums、读数无 chevron、控件有 chevron）；
  未新增中间档令牌，globals.css 零改动（该文件的 M 状态是 P0-1 禁用态令牌，非本轮）。
  判据同时引 works/ui-beautify/specs/text-contrast-spec.md §1。
  实算工具：仓库既有 check-contrast.mjs（2026-11-19 根清理时从 works/ui-beautify/ 归档至
  works/data/khy/T4-transient/tmp/2026-11-19-root-cleanup/），修正轮用其同公式探针从
  globals.css 现文解析令牌实算，未手算未抄数，与上一轮实测值逐项一致（交叉验证同源）：
    muted 暗 #a8a8b2 → input 底 6.51:1 / card 底 5.92:1 ✅
    muted 浅 #5c5c63 → input 底 5.97:1 / card 底 6.63:1 ✅
    subtle（已否）暗 #82828c → 4.03:1 / 3.67:1 ✗；浅 #7e7e85 → 3.63:1 / 4.03:1 ✗
  修正轮门禁：契约测试 18/18（原 15 条 + 新增 H5 两节对比度实算：muted ≥4.5:1 且
    subtle 在同些底色 <4.5:1 —— 钉住"不回退即红"）、composerInputFrame 10/10、
    uiSendButtonDisabledState 13/13、typecheck 0 新增、change-safety（便携 Python 入 PATH 后
    出厂件密钥检查真跑）exit 0、agent-rules exit 0、gov-rules exit 0、
    repo-layout 红但本轮 3 文件 0 命中。
  本条目的「建议」段落已同步更正为正确判据。

另一观察项：15:06:40 的提交 287a4268（他人 ARCH-225 G5）已把 Composer.tsx 的上一轮改动带入 HEAD，
  故 `git diff` 可能显示为空；该子任务本身未执行任何 git 写操作（R1 遵守），
  其新建的测试文件保持未跟踪。

遗留：① 新测试文件待登记进 package.json 的 test 脚本（已登记，npm test 第二段含本条测试）；
      ② check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账。
```

---

## P1-4 权限等级切换无确认、无影响说明

**现象**：权限模式（安全访问 / 完全访问）只是工具栏里的普通下拉，与只读读数视觉等权，
切换无确认、无影响说明；`main/settingsStore.ts:108` 默认 `desktopAgentMode: 'fullAccess'`。

**影响**：安全敏感开关被弱化成"另一个下拉"，易被无意提升。

**建议**：读 `composer/ModeSelector.tsx` 与权限 slice 的真实等级枚举（不另造）；
提升到更宽松等级时弹一次确认并说明后果，确认后才落盘；降级直接生效；
弹窗复用既有组件与令牌；切换结果用 toast 回报（success / warning）。

**验收**：三守卫全绿；补契约测试断言「提升权限需经确认」。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/state/permissionSlice.ts（L94-116 追加，BOM/CRLF 保留）
  新增 AGENT_MODE_RANK（confirm 0 < plan 1 < autoEdit 2 < fullAccess 3，按「逐步确认严格程度」
  排序；等级 id 真源仍是 ModeSelector 的 AGENT_MODES，不另造一套）与纯函数
  isAgentModeElevation(from, to)；未知 id 保守按提升处理。原 slice 逻辑一字未动。
- apps/khyos-desktop/src/renderer/components/composer/ModeSelector.tsx（全文重写，93→228 行）
  L28-33 新增 AGENT_MODE_IMPACT：四档各一句真实后果（fullAccess =「文件写入与命令执行不再
  逐步确认，请仅在可信任务中使用」）；
  L45-104 新增 AgentModeConfirmOverlay：复用 CheckpointRewindDialog 同款浮层形态与语义令牌
  （fixed inset-0 + bg-popover / border-popover-border / rounded-2xl / animate-slide-down +
  bg-warning/10 / text-warning），零硬编码色值，Esc/遮罩/取消钮均按取消；
  L130-159 commitModeChange（唯一调用 onModeChange 处 + success toast）、
  requestModeChange（提升→挂起不落盘；降级/同级→直接提交）、cancelModeConfirm（warning toast）；
  L164-174 Shift+Tab 循环同走确认闸，弹层打开时忽略循环；
  L196-215 菜单中会被判为提升的档位标「需确认」（warning 色），与只读读数区分。
- apps/khyos-desktop/tests/uiAgentModeConfirm.test.cjs（新建，137 行 CRLF，12 条断言）
  行为级（typescript 转译装载 permissionSlice）：rank 与 AGENT_MODES 四项一一对应、
  6 条提升为 true、6 条降级/同级为 false、未知 id 保守为 true；
  源码级：闸接线（菜单与 Shift+Tab 都过 requestModeChange、onModeChange 仅提交路径调用一次、
  闸内不落盘）、弹层形态与令牌、toast success/warning 分流、四档影响文案、禁用 console.log。

门禁：npm run typecheck ✅（既有 4 / 实际 4，无新增；首跑曾因并发写入者正在改 EmptyState.tsx
        报 3 条新错，全量 tsc 证明本任务两文件零错误，对方落盘后复跑转绿）
      node --test uiAgentModeConfirm.test.cjs ✅ 12/12
      check-change-safety（显式路径扫 3 文件）✅ EXIT=0（Python 缺失致内置 key 检查未跑，属环境限制）
      check-agent-rules（显式路径扫 3 文件）✅ EXIT=0, no violations
      check-gov-rules ✅
      npm run check:node-syntax ✅ 736 个 JS 文件全过
      check-repo-layout ❌（shadow-dir-subtree runtime/node/backend/.khy 建于今日 12:50:23，
        早于本会话启动 14:46，非本任务所建；另 4 条 git ENOENT 扫描失败属环境无 git 二进制；
        全量输出无一提及 ModeSelector / permissionSlice / 新测试文件）

关键设计判断：仓库无共享通用对话框基元（ui/ 无 Dialog，@radix-ui/react-dialog 已装但 src 无人用），
  故按既有风格在文件内最小实现浮层（任务允许的「既有组件不够用时的最小实现」路径）。
  落盘仍在 App.tsx 的 handleModeChange（归属外未改）：因提升时 onModeChange 只在确认后调用，
  「确认后才落盘」由调用时序保证。
  注意语义：默认档即 fullAccess（settingsStore.ts:108），故全新配置下所有切换都是降级、
  不弹确认；用户先降到保守档后再提升才会触发确认 —— 这是「相对提升」语义的必然结果，非缺陷。

遗留：① 新测试文件已交由独立任务登记进 package.json 的 test 脚本；
      ② check-repo-layout 红灯需在装有 git 的环境复跑对账；
      ③ 无 UI 自动化渲染测试基建（本仓组件测试均为源码扫描），确认弹窗的渲染行为靠源码断言 +
        行为级判定覆盖，真机可视化确认未跑。
```

---

## P1-5 会话标题是裸 id，且混入动作按钮

**现象**：主区域顶部显示「选择模型 · 会话 491e96b2」——裸会话 id 当标题，
且「选择模型」这个动作混在标题位，读起来像面包屑。

**建议**：定位 `message/AppHeader.tsx` 与 session title 来源（AppLayout 的 `listSessions` 映射）；
有可读标题则显示；只有 id 时用首条用户消息前若干字兜底（≤20 字 + 省略号），绝不把裸 id 当主标题；
「选择模型」移出标题位；裸 id 若仍需暴露则收进二级（hover / 次要信息行）并补 `title`。

**验收**：三守卫全绿；三种会话状态（有标题 / 仅 id / 空会话）的实际显示文案。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/message/AppHeader.tsx（202 → 225 行，CRLF）
  L3-5   import 增加 useAppSelector 与 type-only 的 Message
  L7-15  AppHeaderProps 移除 modelName、新增 sessionTitle（host loadSession 的 res.title 为真源）
  L17-32 新增导出纯函数 resolveSessionHeaderTitle(sessionTitle, firstUserText)：
         自包含无模块级依赖（契约测试可抽块转译求值）；只收两个参数，
         结构上不可能把裸 id 当标题；截断用 Array.from 防 emoji 代理对断裂
  L34    组件签名去掉 modelName、加入 sessionTitle
  L43-48 从 redux messageSlice 读首条用户消息（入栈前已过 sanitizeUserContent），算出 headerTitle
  L127-139 标题块重写：标题位只渲染 headerTitle（truncate + title hover）；
         原始 id 仅存于二级 span（# + 8 位短显、text-foreground-subtle 读数档、
         title="会话 ID：${sessionId}" 全量提示）。删掉原「模型 label · 会话 id」组合。
         未动 canary 行、溢出菜单全部动作（含「复制会话 ID」）、CRLF 行尾
- apps/khyos-desktop/src/renderer/App.tsx（994 → 995 行）
  L888-894 <AppHeader> 去掉 modelName={modelDisplayName}、新增 sessionTitle={sessionTitle}；
         P0-2 改动原样保留；modelDisplayName 仍供两处 Composer 使用，无未用变量
- apps/khyos-desktop/tests/uiSessionTitle.test.cjs（新建，CRLF，13 条断言）
  双层契约，同 uiAgentModeConfirm.test.cjs 成例：① 行为级——用仓内 typescript 正规转译
  抽块装载 resolveSessionHeaderTitle 真身做 7 组断言（优先级、≤20 字截断加省略号、
  正好 20 字不截、空白折叠、中性兜底、emoji 代理对、签名 arity）；
  ② 源码级——标题 span 不引用 sessionId、id 只在二级信息位且带 title 属性、
  modelName 与「选择模型」不在标题位、App.tsx 接线、兜底文案与 20 字上限钉死、
  无硬编码 hex、标题位不引用路径。无 jsdom 依赖。未改 package.json。

三态实际显示文案（标题位 / 二级信息）：
  有标题（加载历史会话，host 返回 title）→ 显示 title 全文，如「修复登录页报错」；
        二级信息 #491e96b2（hover「会话 ID：491e96b2…」全量）
  仅 id（title 为空但有消息流）→ 显示首条用户消息，如「帮我把 CI 超时改成 30 秒」；
        超过 20 字截为前 19 字 + …（总长 ≤20）
  空会话（新任务首页，无标题无消息）→ 显示「未命名会话」，无二级 id（sessionId 为空时整段不渲染）

门禁：npm run typecheck ✅ 通过（既有 4 / 实际 4，无新增）
      node --test uiSessionTitle.test.cjs ✅ 13/13
      node --test desktopUiContract.test.cjs ✅ 27/27（D11 对 AppHeader 的 unconfigured
        回落断言未受影响；并交叉确认只有 D11 引用 AppHeader，无其他测试断言模型标签）
      check-change-safety（显式路径 2 文件）✅ exit 0
      check-agent-rules ✅ exit 0, no violations (2 files)
      check-gov-rules ✅ exit 0
      check-repo-layout ❌（本任务文件域零贡献：--list=dangling-task 在 khyos-desktop 0 命中、
        --list=domain-direction 0 命中；shadow-dir-subtree 命中 runtime/node/backend/.khy，
        属他人脏树的 B8 影子目录，非本任务文件）

关键设计判断：「选择模型」动作的归宿取第一选项 —— 输入区 Composer 工具栏本就有模型选择器
  （空态卡片态与底部态两处 Composer 均带 modelName/modelId/onModelChange），
  故 AppHeader 直接移除该 prop，未新增动作位。
  新任务首页显示「未命名会话」而 TitleBar 仍显示「新任务」——两处口径不同但各自符合既有约定。
  测试用「typescript 转译抽块求值」而非源码正则镜像，行为断言跑的是出厂函数真身；
  未来函数改名或引入模块级依赖，测试会以明确信息失败而非静默假绿。

遗留：① 新测试文件待登记进 package.json 的 test 脚本（第 2 轮登记任务在跑）；
      ② check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账；
      ③ 「未命名会话」与 TitleBar「新任务」的口径差异，属既有约定，非本条目引入。
```

---

## P1-6 侧栏标题截断后悬停取不回全文

**现象**：`layout/WorkspaceSidebar.tsx:1276` 与 `:1396` 标题 span 用 `truncate` 但**没有 `title` 属性**
（截断样例：「Khyaihub的auto模式…」「电脑上的环境怎么消…」）。

**建议**：给所有会被 truncate 的用户可见名称补 `title`（用同一真实标题）；
一并检查本文件其他 truncate 元素（项目名、分组名、菜单项）；装饰性元素不补；不改截断策略与行高。

**验收**：三守卫全绿；补契约测试断言标题带 `title`。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/layout/WorkspaceSidebar.tsx
  （7 处单行新增 title，0 净增行，1827→1827 行，CRLF 保持）
    :1106 项目名 → title={folder.name}
    :1276 活动任务标题 → title={task.title}
    :1348 「移入分组」菜单项 → title={g.name}
    :1396 归档任务标题 → title={task.title}
    :1429 账户名 → title={accountName}
    :1616 登记弹窗「默认项目名」→ title={`默认项目名：${baseName(projectDialog.path) || '—'}`}
           （与可见文本同串，无额外说明文字）
    :1792 账户菜单 MenuItem 标签 → title={label}
  :1159 的推断项目路径 sub-row 原本已带 title={folder.projectPath}，未动。
  未改任何截断策略、行高与样式；git diff 确认仅上述 7 个 hunk。
- apps/khyos-desktop/tests/uiSidebarTitleTooltip.test.cjs（新建，247 行 CRLF，6 条断言）
  源码扫描契约：引号/花括号深度感知的 JSX 开标签提取、子节点表达式/文本分类
  （纯图标/纯标点判装饰性豁免）、title 非空、title 标识符必须被渲染子节点覆盖（禁说明性 prose）、
  7 个已知站点的精确 title 表达式钉住。

门禁：npm run typecheck ✅（既有 4 / 实际 4，无新增）
      node --test uiSidebarTitleTooltip.test.cjs ✅ 6/6
        —— 另做阴性对照：临时摘掉 :1276 的 title → 通用扫描 + 钉住两条测试转红，
           文件字节级还原后复跑仍 6/6（证明测试真能抓回归，不是空断言）
      node --test sidebarProjectClassify.test.cjs ✅ 30/30
      check-change-safety（scoped 2 文件）✅ scanned 2, 0 finding（仅本机无 Python 的环境 warning）
      check-agent-rules（scoped）✅ passed, no violations
      check-gov-rules ✅
      check-repo-layout ❌（dangling-task 104>101、unresolved-require 1、domain-direction 202>199、
        shadow-dir-subtree runtime/node/backend/.khy —— --list 全量清单中本任务两文件 0 命中；
        cross-layer-require 37=37、functional-unit 277<290、entry-buffer 2434<2470 均在基线内）
      R4 ✅ 文件 1827 行，改动前后一致

遗留：① 新测试文件待登记进 package.json 的 test 脚本（编排方统一登记）；
      ② check-repo-layout 红灯需在共享工作树收敛后统一处置，非本任务引入。
```

---

## P1-7 空态右上水印斜杠像渲染瑕疵

**现象**：`ui/EmptyState.tsx:93-96` 渲染 120px「／」水印，`text-foreground/[0.04]`；
浅色暖渐变上仍可辨，截图右上那道斜线观感像没清干净的画布。

**建议**：先查品牌几何真源 `works/brand/khy-brand-geometry.js`（PALETTE 与主标构造）判断斜杠是否属品牌形；
属则复用 `components/ui/BrandMark.tsx` 的品牌形并把不透明度调到"明确是装饰"，不属则移除；
保持 `pointer-events-none` 与 `select-none`。**不允许保留"既像装饰又像 bug"的中间态。**

**验收**：浅/暗两主题空态表现说明；三守卫全绿。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/ui/EmptyState.tsx
  删除右上角水印 div（text-[120px] 的「／」字符 + text-foreground/[0.04] 叠加，原 4 行），
  原位替换为 8 行判据注释（真源举证 + 结论 + 未来若加装饰必须复用 <BrandMark> 的指引）。
  未触碰 P0-2 的模型引导块（现 L122-128）与 ModelPromptPicker（现 L158-216）；
  外层 relative 类按最小改动原则保留。文件 220 行。
- apps/khyos-desktop/tests/uiEmptyStateWatermark.test.cjs（新建，92 行，8 条断言）
  ① 判据举证：真源 markParts() 路径与 BrandMark 组件中无斜杠字形
  ② 验收核心：剥注释后断言无「／」字符水印、无 ≥40px 字号文字字形（阈值避开合法微文案
     text-[10px]）、无 text-foreground/[0.0x] 极低透明度叠加
  ③ 装饰契约：绝对定位装饰层若存在必须 import 并渲染 <BrandMark> 且带
     pointer-events-none / select-none
  ④ 外科手术验证：问候语 / 输入卡 / 快捷卡片 / P0-2 门槛渲染路径未被动

判据链（为什么是「移除」而不是「复用品牌形」）：
  works/brand/khy-brand-geometry.js 的主标是**内核环**（四段弧叶 + 菱形内核 + K 形负槽），
  几何真源中没有任何斜杠笔画；BrandMark.tsx 是其副本，同样无斜杠。
  EmptyState.tsx 原注释自述该「／」是「ZCode 首页的大号水印」—— 外来产品的装饰习惯，
  不属于 Khy OS 品牌形。故按「不属品牌形 → 移除而非调透明度」处理，
  杜绝「既像装饰又像 bug」的中间态。

门禁：npm run typecheck ✅ exit 0（既有 4 条基线、无新增）
      node --test uiEmptyStateWatermark.test.cjs ✅ 8/8
      node --test uiEmptyStateModelPrompt.test.cjs ✅ 17/17（P0-2 未回归）
      node --test brandMark.test.cjs ✅ 4/4
      check-change-safety（显式路径 2 文件）✅ exit 0（仅本机无 Python 的环境 warning）
      check-agent-rules ✅ 通过，2 文件零违规
      check-gov-rules ✅ 通过
      check-repo-layout ❌（共享脏树：runtime/node/backend/.khy 影子树、dangling-task 104 vs 101、
        domain-direction 202 vs 199 —— --list 全量展开后 khyos-desktop 命中数
        dangling-task 120 行 0 处 / domain-direction 218 行 0 处 / shadow-dir 17 行 0 处）
      R4 ✅ 两文件分别 220 / 92 行，远低于 2500

遗留：① 新测试文件待登记进 package.json 的 test 脚本（第 2 轮登记任务在跑）；
      ② 注释语言用中文（跟随该文件既有约定），若编排方要求全英文可一键改；
      ③ check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账。
```

---

## P1-8 桌宠浮窗压标题栏、10px 文字、术语裸露

**现象**：`pet/KhyPet.tsx:548` 为 `fixed z-40 w-[160px]` 卡片，截图里顶到窗口上缘、跨过标题栏与内容区分界；
`:560/:568/:570` 用 `text-[10px]`；头部直接暴露内部术语「立绘 / 漂」。

**建议**：几何上约束浮窗不得越过内容区（初始位置与拖拽边界都算），而不是靠 z-index 压最上；
正文性文字 ≥11px，10px 只留纯装饰图形；形态名保留但补中文说明与写清动作的 `aria-label`；
保留既有诚实边界标注（「3D 模型待生成」「真人模型待生成」）；位置记忆沿用 `khy_pet_home` 键。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/pet/KhyPet.tsx
  （L85-95 PET_FORM_EXPLANATIONS；L130-140 CONTENT_TOP；L207-218 clampIntoView；
   L258-268 默认锚点；L424-430 避让目标；L524-527 拖拽边界；
   L595/604/612/620/631/637/643 字号 9/10px→11px；L602 形态按钮 title）
- apps/khyos-desktop/tests/uiKhyPetOverlay.test.cjs（新建，8 条断言，CRLF）

关键改动：用**几何闸**替代 z-index 手法 —— 新增 CONTENT_TOP=48（镜像 layout/TitleBar.tsx:11 的
  TITLEBAR_HEIGHT，注释写明是几何约束不是压层手法），所有写位置的路径（挂载恢复 / 默认锚点 /
  resize / 拖拽 / 自动避让）统一过 clampIntoView，卡片仍是 fixed z-40 未抬 z-index，
  因而不再压住标题栏与内容区的分界；字号 text-[9px]/[10px] 全部升至 11px（含两条诚实标注，
  文本逐字未改）；形态按钮保留短名与动作型 aria-label，另补中文说明 title。
  存储契约 khy_pet_pos / khy_pet_hidden / khy_pet_home 三键未动。

门禁：npm run typecheck ✅（既有 4 / 实际 4，无新增；中途因他人并发编辑 ModeSelector.tsx
        瞬时报 1 条，重跑即消失，与本任务无关）
      node --test uiKhyPetOverlay.test.cjs ✅ 8/8
      node --test khyPet.test.cjs（连同 khyPetModel.contract + desktopUiContract）✅ 67/67
        —— 既有契约零回归
      check-agent-rules --changed ✅ 0 error
      check-gov-rules ✅
      check-change-safety --changed ❌（字面命令因共享脏树 166 个改动文件判 changed-count-error，
        flagged 全是他人 gateway/prompts/docs；scoped 跑法仅扫本任务两文件 ✅ EXIT=0。
        另注：git 不在 PATH 时该命令只扫 0 个文件，属环境假绿，必须先入 git 路径）
      check-repo-layout ❌（shadow-dir-subtree runtime/node/backend/.khy 今日 12:50 由其他进程创建；
        dangling-task 104>101；domain-direction 202>199 —— --list 展开后与本任务文件 0 命中）

遗留：① 新测试文件未登记进 apps/khyos-desktop/package.json 的 test 脚本（编排方统一登记）；
      ② 未在真实 Electron 窗口做视觉验证（无显示环境），几何正确性由契约测试 + 与 TitleBar
        高度的一致性锁定，建议在桌面端实际把浮窗拖到顶部确认一次；
      ③ 本机无 Python 解释器，出厂件明文密钥检查（check_builtin_keys.py）无法运行（warning，
        属环境限制，本次 diff 不含任何密钥）。
```

---

## P2-9 品牌串三写并存 + 通知层泄漏 ZCode

**现象**：同屏出现「Khy OS」（桌宠）、「KhyOS」（输入区占位符）、「khyos-desktop」（工作区名）；
右下角任务通知弹层标题直接显示「ZCode」。

**判定**：「ZCode」来自宿主/运行时侧注入（渲染层代码中 `ZCode` 仅作为插件生态名出现），
属跨边界品牌泄漏，不能只在渲染层遮盖。

**建议**：grep 全库列出面向用户的品牌串，分三类（应用名 / 工作区与包名 / 外部生态名）；
定唯一产品名写法（建议「Khy OS」）写入共享常量（如 `renderer/shared/brand.ts`），用户可见处一律取它；
定位通知标题的注入路径（`main`/`host` 侧）改为产品名常量或中性来源名；
触及产品名即触发章程 B6 → 必跑 `node scripts/ci/check-copyright-readiness.js`（0 error），
并核对 `docs/10_规范/registry/COPYRIGHT.json` 与证据材料命名一致；版本只建议 PATCH，不自行 bump。

**验收**：全库已无面向用户的手写品牌串（外部生态名除外）；三守卫 + 版权就绪检查全绿。

**执行记录**：

```
第一阶段（已完成，2026-11-23）：
改动文件：
- apps/khyos-desktop/src/renderer/shared/brand.ts（新建）：品牌名单一真源
  export const APP_BRAND_NAME = 'Khy OS'；注释落命名依据（PyPI khy-os / npm @khy-os/khy-os
  官方分发名 + BrandMark aria-label 与 pet-fortune.json 同款写法；软著登记名与产品 UI 名不互绑），
  并声明技术标识与外部生态名不进来。
  **后续由编排方迁到 apps/khyos-desktop/src/shared/brand.ts** —— src/shared/ 是跨进程共享层
  （renderer 与 main/host 都 import，参照 shared/commandGroup.ts、shared/fileAssociation.ts），
  主进程侧才能用同一个真源。
- apps/khyos-desktop/src/renderer/components/pet/KhyPet.tsx（2 处）：L35 import、
  L568 aria-label fallback 'Khy OS' → APP_BRAND_NAME
- apps/khyos-desktop/tests/uiBrandStrings.test.cjs（新建，约 200 行 CRLF，4 条契约）
  brand.ts 真源存在且取值正确；KhyPet 接入真源且自身零手写；
  全 renderer（.ts/.tsx，注释按字节位置挖空保留行号）的 Khy?OS / ZCode 命中与 PENDING 清单
  **双向一致**（清单外新字面量红、清单内收口未删条目亦红 → 清单只能收敛）；
  brand.ts 自身跳过扫描避免循环。

**重要发现：「ZCode 通知标题」在当前代码树中不存在注入点。**
  子任务穷尽排查了：renderer 全部 toast 派发点（ToastContainer 是唯一的右下角弹层，
  fixed bottom-4 right-4；逐个反查了 App.tsx ×6、openWorkspace、WebRemoteControlPanel、
  WorkspaceSidebar、TitleBar、FileAssociationSettings、CommandCenter、AppHeader、ModeSelector、
  Composer 的 dispatch 栈）；main/host 全部 webContents.send 通道（ai 流 / env / theme /
  remote / amoo / agentbus）；main 侧无 Electron Notification 调用；settings.taskNotifications
  开关无任何消费方；runtime/node 的 notificationPort.emitNotification 全部 6 处调用点标题均为中文；
  crossPlatformNotifier 的 title 由调用方传入、无 ZCode 字面量；src 下所有 'ZCode' 均在注释里。
  最可能：(a) 截图里那道「ZCode」通知来自本机**另行安装的 ZCode 原版应用**的操作系统通知，
  与 KhyOS Desktop 代码无关；(b) 已被替换的旧路径残留。
  → **未做任何渲染层遮盖**（遮盖只会掩盖真因），已在下方「待人决断」里列出。

门禁：npm run typecheck ✅（既有 4 / 实际 4，无新增；中途曾因在 JSX 属性区插入注释报错，已删）
      node --test uiBrandStrings.test.cjs ✅ 4/4
      node --test brandMark + khyPet + uiSidebarTitleTooltip ✅ 31/31
      check-copyright-readiness ✅ **0 error / 7 warning**（7 条均为存量/环境：
        2 处 name-consistency 不一致在 assets/khyos/khyos-desktop.html 与 entries/apk-unpack/
        DeepSeek Harness，非本任务文件；C-M3 因仓库无 upstream 分支未检提交署名；
        其余 5 条为已核验通过类。我的改动未新增 finding，「Khy OS」不是占位名）
      check-change-safety（显式 3 文件）✅ 零 finding（1 条 warning：本机无可用 Python，
        出厂件明文密钥检查未跑 —— 属环境阻塞，我的文件为 .ts/.tsx/.cjs 源码，不含密钥形态）
      check-agent-rules ✅ 零违规
      check-repo-layout ⚠️ 共享脏树存量红，本任务 3 文件零贡献（--list 全量展开 124 行中
        apps/khyos-desktop 零命中）
      check-gov-rules ✅ 通过

品牌串盘点结论（分类）：
  a) 应用名（用户可见，须统一为「Khy OS」）：renderer 内 20+ 处代码 + i18n zh-CN.json 100+ 处；
     main 侧 13 处错误串 + 2 处窗口标题 + host 侧 8 处。
  b) 技术标识（判定不改）：package.json name 'khyos-desktop'；src 内全部 'khyos-desktop' 路径/注释；
     KHY_OS_DIR / __KHYOS__ / KHY_CC_TUI；'.zcode/v2' 路径后缀；'KhyOS-Desktop' 临时目录名；
     package.json productName 'KhyOS Desktop'（打包件名）。
  c) 外部生态名 / 历史引用（保留，不得冒充本产品名）：插件市场生态 label 'ZCode'
     （与 DeepSeek Harness / Codex 并列，pending 文案自明「编目尚未收录该生态」）；
     i18n 的 zcode.* 错误码 key（键名非文案，value 已中文化）；
     runtime/node 的 zcodeAdapter.js（外部应用 ~/.zcode 配置适配）、ccSwitch/constants.js
     [APPS.ZCODE]、channelApiService.js 的 ZCode 渠道表、zcodeCatalogImporter.js；
     apps/khyos-desktop/zcode-analysis/（只读参考产物）；docs/[ZC-ALIGN-*] 对齐文档。

第二阶段 A（已完成，2026-11-23）：渲染层收口
  真源迁移：src/shared/brand.ts 为唯一真源（编排方就位）；src/renderer/shared/brand.ts 改为
  **再导出 shim**（`export { APP_BRAND_NAME } from '../../shared/brand'`）——
  选再导出而非删除，是因为 KhyPet.tsx:35 的 import 不在 A 阶段归属清单内，删文件会断其 import。
  （后续已单独派任务让 KhyPet 直落真源并删除该 shim。）
  15 个组件 26 处用户可见字面量改走常量（每个文件 1 行 import + 字面量行）：
  Composer（:1391 等待文案、:1402 输入区占位符）、BrandMark、AutomationsPage、LoginPage、
  KeyManagerPage、ModelsPage、EnvironmentsPage（4 处）、SelectionChatPane、SettingsPage、
  OnboardingDialog、PluginMarketplace（3 处，**:189 的 ZCode 生态 label 保留**）、
  FileAssociationSettings、GeneralSettings、ProcessMonitorDialog、TitleBar
  数据层：src/renderer/i18n/zh-CN.json 85 处值内 'KhyOS' → 'Khy OS'（81 行原位替换、行数不变；
  已实证 key 零含 'KhyOS'、无拼接标识符，替换天然只碰值；数据层无法引用常量，按允许的例外直写值）
  契约测试 tests/uiBrandStrings.test.cjs 重写：BRAND_PATH 指真源 src/shared/brand.ts；
  新增 shim 断言（存在则必须再导出真源且零字面量，不强制存在）；
  PENDING_APP_NAME 与新增的 PENDING_I18N_APP_NAME 均清空；
  PENDING_ZCODE 保留 PluginMarketplace.tsx:189 生态 label 显式豁免（行号因 import 插入 +1 已同步）；
  新增 i18n 值扫描（按行取冒号后值域，结构性排除 key，不用黑名单）
  门禁：typecheck ✅（既有 4/实际 4）、六个 node --test ✅ 81/81（uiBrandStrings 6 条新断言全过）、
    change-safety ✅（显式 18 路径，Python 前置 PATH 后密钥检查真跑、0 命中）、
    agent-rules ✅、gov-rules ✅、**版权就绪 0 error / 7 warning**（name-consistency 2 处不一致在
    assets/khyos/khyos-desktop.html 与 apk-unpack 的 html，均非本任务文件，编排方决策区）、
    check-repo-layout ❌ 但我的范围零贡献（--list 举证：dangling-task 104 条无一在我范围；
    domain-direction 对 apps/khyos-desktop 零命中；shadow-dir 在 runtime/node/backend/.khy）
  保留未改：PluginMarketplace.tsx:189 ZCode 生态 label（外部生态名）；注释中的 KhyOS
    （Composer:626/1100、EnvironmentsPage:202、Terminal:11、EmptyState:126 等，非用户可见）；
    package.json productName、agentbusProtocol displayName、assets html 标题、runtime/**、docs/**
  一处跨归属连带失败（**已闭环**）：tests/turnPhaseBroadcast.test.cjs:217 精确断言了 Composer:1390 的
    旧字面量，收口后必红且该测试已登记进 npm test 第二段。
    修法：:217-220 展开为 4 行 —— ① 断言改为匹配模板串形态
    `/\{turnPhaseLabel \|\| `等待 \$\{APP_BRAND_NAME\} 网关回复（多通道重试中）`\}/`；
    ② 新增 import 存在性断言 `/import\s*\{\s*APP_BRAND_NAME\s*\}\s*from\s*['"][^'"]*brand['"]/`，
    防止将来改回手写字面量仍被放行。两条断言**各自独立兜底**、互不依赖。
    沙箱变异验证：基线 12/12 绿 → 变异一（改回手写字面量）转红（失败信息：等待态兜底文案
    必须引用品牌单一真源）→ 变异二（删 import、保留模板串）转红（失败信息：Composer 必须
    import APP_BRAND_NAME）→ 还原 12/12 绿，真实 Composer.tsx 哈希前后一致。
    门禁：turnPhaseBroadcast 12/12、uiComposerTransition 9/9、uiComposerToolbarHierarchy 18/18、
    typecheck 无新增、三守卫全绿、node --check exit 0。
  一处收尾清理（已闭环）：KhyPet.tsx 直落真源 + 删除 renderer/shared/brand.ts 中间层。
    KhyPet.tsx:35 的 import 由 '../../shared/brand'（解析到 shim）改为 '../../../shared/brand'
    （pet/ 上溯三级直达 src/shared/brand.ts），纯行内替换、CRLF 与 663 行不变；
    shim 经**受信回收站**删除（可恢复，未用破坏性命令）；删前全仓 glob 限定 grep 确认消费方
    仅 KhyPet.tsx:35 与该契约测试（main/host 的 '../shared/brand.ts' 形式解析到真源，
    docs 里的提及是历史记载非消费方）。
    契约测试同步：KhyPet import 断言改新路径；原「shim 存在则必须再导出真源」改为
    **断言 shim 保持不存在**（复活即回归）；真源存在性断言仍指向 src/shared/brand.ts；
    双向清单机制原样未动。
    门禁：typecheck ✅（既有 4/实际 4）、uiBrandStrings 6/6 ✅、khyPet 17/17 ✅、
    khyPetModel.contract 23/23 ✅、brandMark 4/4 ✅、change-safety ✅（密钥检查真跑、
    vacuously 通过）、agent-rules ✅、gov-rules ✅；check-repo-layout ❌ 但全量输出检索
    khyos-desktop|KhyPet|uiBrandStrings|renderer/shared 零命中。

待人决断（P2-9 相关，均未擅自动）：
  ① 「ZCode 通知标题」在当前代码树中不存在注入点 —— 若持有复现条件，按「ToastContainer 反查
     dispatch 栈」定位；本仓已把 renderer 内唯一 ZCode 字面量（插件市场生态 label）钉死在契约测试里，
     任何新增的 ZCode 用户可见串会直接红。
  ② package.json 的 productName 'KhyOS Desktop' 与 agentbusProtocol.ts 的 displayName
     'KhyOS Desktop'（协议握手、手机端可见）—— 分属打包件名与协议字段，另议。
  ③ src/renderer/assets/khyos/khyos-desktop.html 的标题 —— 牵动软著截图证据，属编排方决策。
     **复评补充（2026-11-23 收官复评实测）**：该标题已被更早的提交 7f344635 改为「Khy OS 桌面」，
     工作区与 HEAD 一致（即不是「未改」）；现状是它与软著登记全称「基于执行轨迹记录与链路校验技术的
     AI助手平台」不一致，被 check-copyright-readiness 的 name-consistency 点名（warning，非 error）。
     即待决 ③ 的性质已从「要不要改」变成「改了是否牵动已拍板的截图证据」。
  ④ 版本：本条为用户可见文案收口，**建议 PATCH**，未自行 bump（B7）。

第二阶段 B（已完成，2026-11-23）：main/host 侧收口
  改动文件（6 个源文件 + 1 个新测试）：
  - src/main/index.ts：:72 新增 import '../shared/brand.ts'；16 处用户可见错误串改为
    `请重启 ${APP_BRAND_NAME} Desktop 后重试` 模板串（含 :1588 的会话列表变体）；
    文件 2420 行 < 2500（R4 通过）
  - src/main/keyManagerWindow.ts：:11 import；:29 窗口标题 → `${APP_BRAND_NAME} 密钥与端点管理`
  - src/main/modelsWindow.ts：:16 import；:47 窗口标题 → `${APP_BRAND_NAME} 模型管理`
  - src/main/amooSecretaryBridge.ts：:4 import；:67 hostUnavailableReply 消息改模板串
  - src/main/remote/index.ts：:17 import '../../shared/brand.ts'（按实际层级）；:112/:161 两处改模板串
  - src/host/amooSecretary.ts：:29 import；7 处「与 KhyOS 桥后重试」→「与 ${APP_BRAND_NAME} 桥后重试」
  - tests/uiBrandStringsMain.test.cjs（新建，纯源码扫描、无 jsdom，3/3 绿）：
    ① 真源存在且取值正确；② 6 个归属文件各自从正确相对路径 import 且确有使用；
    ③ 扫 src/main/** 与 src/host/** 全部 .ts（注释按字节位置挖空保行号），
       命中与豁免清单双向比对（与 phase-1 的 uiBrandStrings.test.cjs 同构）
  门禁：npm run typecheck ✅（既有 4/实际 4）、uiBrandStringsMain 3/3、health 3/3、
    keyManagerContract 11/11、desktopUiContract 27/27、change-safety ✅（Python 前置 PATH 后
    密钥检查真跑、零 finding）、agent-rules ✅（7 files）、gov-rules ✅、
    check-repo-layout ❌ 但我的文件零命中（--list 展开零命中）、版权就绪 0 error。
  附加尽调：加载过我改模块的 4 个 strip-types 测试（amooSecretary / wiringRuntime /
    webRemoteHub / amooSecretaryLedger）✅ 94/94 —— 验证 `.ts` 扩展 import 在 Node 类型剥离下可解析；
    check-node-syntax 736 文件通过。
  保留未改：index.ts:133/:1343 的 'KhyOS-Desktop' 临时目录路径（技术标识，改名会孤立既有缓存）；
    agentbusProtocol.ts:766 displayName（协议字段，另议）；agentWriters.ts:226 'KhyOS 聚合网关'
    （当时不在归属清单，已另派任务收口）；package.json productName（打包件名，另议）；注释中的 KhyOS。
  遗留：① typecheck:node 基线行号漂移（619→620、678→679）—— **已闭环**：
        tsconfig.node-baseline.json 两处行号已更新，且按仓内惯例在 _comment 补了
        「2026-11-23（四）」漂移记录（前三次均有）；核验：JSON 合法、known 仍 6 条、
        index.ts 行号 [620,679]、CRLF 69 / 裸 LF 0。
        ② agentWriters.ts:226「KhyOS 聚合网关」—— **已闭环**：改走 APP_BRAND_NAME，
        测试双向豁免清单里的 [DEFERRED] 条目已移除（清单现仅剩 2 条 [TECH] 临时目录路径
        + 1 条 [PROTOCOL] agentbus displayName）；两个动态加载它的 strip-types 测试 50/50 绿。
        ③ EnvironmentsPage.tsx:201 的注释仍引用旧文案（归阶段 A 处置）。
        ④ 新测试 uiBrandStringsMain.test.cjs 待登记进 package.json（最终登记任务在跑）。
        ⑤ 阶段 B 过程中曾因 import 层级写浅一层（`../shared/` 解析到 `src/main/shared/`）
        导致 strip-types 测试 ERR_MODULE_NOT_FOUND，已改为 `../../shared/brand.ts`
        （与 src/main/remote/index.ts:17 先例一致）—— 记录此点是因为 strip-types 直接加载
        源码时，**import 必须带 .ts 扩展名且层级必须算准**，两者错了都只在运行时炸。
```

---

## P2-10 空态副标题中文词内断行、快捷动作语义混排

**现象**：`ui/EmptyState.tsx:101` 的 `max-w-sm` 使中文断成「…调试问题、重」/「构项目。」；
`QUICK_ACTIONS` 前 5 个是"填入预设提示词"，第 6 个「闲时任务」（`:54 toAutomations`）是跳转到别的页面。

**建议**：断行优先改宽度/断行策略，不牺牲文案含义；快捷动作分两组呈现
（"填入提示词" 与 "跳转到别的页面"），沿用既有 pill 样式加区隔，不另造控件；
不改预设提示词文案内容；保持令牌制与既有组件风格。

**验收**：三守卫全绿。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/ui/EmptyState.tsx（244 行，CRLF 保持）
  L105-119 新增局部 renderActionPill(item)：两组共用的既有 pill 样式（类名与改前逐字一致），
         点击统一走 handleCard(item)；仅跳转类追加 muted 语义令牌尾缀「→ 自动化」
         （与侧边导航该路由同词汇，WorkspaceSidebar.tsx:886）
  L134-142 副标题 <p>：max-w-sm → max-w-lg，追加 text-balance；附判据注释。文案一个字节未动
  L161-175 快捷动作由单容器改为外层 flex flex-wrap justify-center gap-4 + 两个内层组容器
         （均 gap-2）：prompt 组经 QUICK_ACTIONS.map（保留该字面以不破 P1-7 测试契约）
         + toAutomations ? null 排除，跳转组经 filter((item) => item.toAutomations).map(renderActionPill)
  未触碰：P0-2 模型引导块与 ModelPromptPicker、P1-7 判据注释、QUICK_ACTIONS 文案、handleCard 分支
- apps/khyos-desktop/tests/uiEmptyStateTypography.test.cjs（新建，187 行 CRLF，11 条契约）
  副标题文案未动且含「重构」、容器 max-w 像素 ≥ 单行估算 + 余量且不用 xs/sm 窄档、带 text-balance；
  快捷动作恰为两组容器且组间 gap > 组内 gap、分组由 toAutomations 旗标派生且渲染区无写死 id、
  跳转 pill 带去处提示、QUICK_ACTIONS 六条文案逐字未动、单一 onClick 入口与 handleCard 分支原样、
  无十六进制/默认调色板色值、P0-2 块与 P1-7 注释原样保留

断行修复的依据（子任务自己算的，不是估读）：
  默认副标题 31 个全角字符 × text-sm 14px ≈ 434px > max-w-sm(384px)；
  改前中文按字换行被拦腰斩断成「…调试问题、重」/「构项目。」
  改后 max-w-lg(512px) 留约 5 字余量可单行放下；窄视口由 text-balance 均分两行。
  选 512px 而非 448px(max-w-md)：余量仅约 1 字，不足以抗字体替换；
  512px 仍窄于输入卡 560px，视觉同列不变。Tailwind v4.2.2 内建 text-balance。
  P0-2 的同款副标题保留其自有 max-w-sm：其两种文案为 10/24 字（≈140/336px）本可容于 384px。

门禁：npm run typecheck ✅（既有 4 / 实际 4，无新增）
      node --test uiEmptyStateTypography.test.cjs ✅ 11/11
      node --test uiEmptyStateModelPrompt + uiEmptyStateWatermark ✅ 25/25（两个兄弟契约未破）
      check-change-safety（显式 2 文件，便携 Python 3.12.16 入 PATH 后密钥检查真跑）✅ no safety findings
      check-agent-rules ✅ no violations (2 files)
      check-gov-rules ✅ 通过
      check-repo-layout ❌（共享脏树，我的两个文件零贡献，举证：
        --list=dangling-task 全量 104 条 bullet 均为 npm 脚本名、零处提及我的文件；
        --list=domain-direction 全量 202 条 bullet 中 khyos-desktop 零条目；
        shadow-dir-subtree 命中 runtime/node/backend/.khy（他人脏树，
        本任务临时探针只落 B8 许可的 works/data/khy/T4-transient/tmp/））
      反向验证（一次性探针，已落 T4-transient/tmp）：旧形态下宽度门（384px<482px）、两组件门、
        去处提示门、text-balance 门**全部会红** —— 证明测试非空断言
      R4 ✅ 244 行

遗留：① 新测试文件待登记进 package.json 的 test 脚本（编排方统一登记）；
      ② check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账；
      ③ 共享脏树实测 720 个条目（其中 34 个在 apps/khyos-desktop 下，均为并发任务产物）。
```

---

## P2-11 发送后输入框硬跳变，焦点/内容易丢

**现象**：`App.tsx:900` 以 `messageCount === 0` 决定是否传卡片版 Composer（`variant="card"`）；
发送后卡片版卸载、底部版挂载，输入框从屏幕中部瞬间落到底部，欢迎语与快捷动作同时消失。

**建议**：先确认底部 composer 的渲染条件与"同一时刻只有一个实例响应重试"的既有约定不被破坏；
方案二选一——同一实例用位置过渡，或换实例但补位置过渡；**两种方案都必须保证发送后焦点不丢、
光标不跳、已输入内容不丢**；尊重 `prefers-reduced-motion`（该设置下直接切换不做位移动画）；
用 CSS 过渡或既有动画工具类，不引入动画库。

**验收**：三守卫全绿；补契约测试断言发送前后输入内容保留。

**执行记录**：

```
状态：已完成（2026-11-23）
路线：**b（换实例 + 位置过渡）**。先确认两个 Composer 的真实挂载点 —— 卡片版在
  MessageBubble.tsx:421 的 ChatEmptyState（MessageList 子树内），底部版在 App.tsx:975 的
  flex-col 底部，**跨不同父容器**，React 必然卸载/重挂。保留同一实例做 FLIP 需要把两个挂载点
  统一到一个父容器，那要改 MessageBubble.tsx / EmptyState.tsx（归属外），故选 b。

改动文件：
- apps/khyos-desktop/src/renderer/components/composer/Composer.tsx
  L1237-1263 新增：P2-11 注释 + reducedMotion 状态（fail-soft 读
        matchMedia('(prefers-reduced-motion: reduce)')）+ MediaQueryList change 订阅。
        内联而不 import pacedProgress.ts 的 prefersReducedMotion()，避免给 App 首屏冷闭包
        新增静态边（check-core-layers visual-budget 守卫）。
  L1276-1280 outerClass 底部分支改为 `bg-panel px-4 py-3${reducedMotion ? '' : ' animate-slide-up'}`
        —— 卡片分支字节不变（C1 的 ring-1 断言不受影响）
  L1209-1218 新增：底部形态挂载即聚焦的 effect（variant !== 'bottom' 守卫，挂载级 []）
- apps/khyos-desktop/src/renderer/App.tsx（L966-974 仅注释）：在底部区挂载点说明路线 b 的
  裁定与职责划分（逻辑零改动，messageCount 切换条件原样保留）
- apps/khyos-desktop/tests/uiComposerTransition.test.cjs（新建，127 行 CRLF 无 BOM，9 条断言）
  G1 挂载条件 / G2 位置过渡且不引动画库 / G3 reduced-motion 分支 / G4 焦点交接 /
  G5 重试信号唯一消费 / G6 发送时序

三项保证的机制：
  焦点 —— 底部形态挂载 effect 聚焦 textarea，卡片→底部切换后焦点有人接管
  光标 —— 发送按产品语义清空输入，新实例光标落在空框起点，无跳动
  内容 —— sendPrompt（Composer.tsx:1085-1093）**先同步 dispatch 入 Redux**（addMessage 等）
         **之后才 setInput('')**，卸载发生在这些 dispatch 触发的重渲染之后，消息必进 store，
         动画/实例切换吞不掉已发送内容（G6 断言把该时序钉住）

门禁：node --test uiComposerTransition.test.cjs ✅ 9/9
      node --test composerInputFrame + uiComposerToolbarHierarchy + uiSendButtonDisabledState ✅ 41/41
      check-change-safety（3 个显式路径，便携 Python 3.12.16 入 PATH 后密钥检查真跑）✅ no safety findings
      check-agent-rules ✅ no violations
      check-gov-rules ✅ exit 0
      typecheck ⚠️ 唯一新增错误在 KhyPet.tsx:569（并发宠物/品牌任务的在途半成品），**非本任务文件**；
        本任务两个文件零错误 —— 编排方后续复核确认该处为中途态、最终已修
      check-repo-layout ⚠️ 脏树红（影子目录 runtime/node/backend/.khy、dangling-task 104 vs 101、
        domain-direction 202 vs 199）—— --list 全量展开检索本任务路径零命中；
        本任务三个文件含零条 `npm run` 引用 → 对各项 finding 零贡献

已知边界（如实记录，不掩盖）：
  ① 出场侧（卡片消失）仍是瞬切 —— 真正的双向共享元素过渡需改 MessageBubble.tsx /
     EmptyState.tsx 的挂载点，超出本任务归属；
  ② 边缘场景：若在空态卡片输入后**未经发送**就有消息到来（外部事件），已输入文字随卡片实例
     卸载丢失（焦点仍被新 effect 保住）；任务约定的内容保障针对发送路径。

遗留：① 新测试文件待登记进 package.json 的 test 脚本（补登记任务在跑）；
      ② typecheck / repo-layout 的脏树红需在并发任务收口后复跑对账。
```

---

## P2-12 侧栏快捷键显示不一致

**现象**：侧栏「新建任务 Ctrl+N」「搜索 Ctrl+K」显示快捷键，其余四个入口
（自动化 / 插件市场 / 开发环境 / 模型管理）没有 → 用户误以为只有前两项有快捷键。

**建议**：查真实注册（`main` 侧快捷键注册 + renderer 的 keymap 契约，参考 `keymapContract.test.cjs`）；
有则全部显示且位置字号与现有两处一致；没有则不硬凑，也不留半截信息，
改为在侧栏底部或帮助入口统一汇总可用全局快捷键；**文案以真实注册为准**。

**验收**：三守卫全绿；补契约测试断言显示的快捷键与真实注册一致。

**执行记录**：

```
状态：已完成（2026-11-23）
改动文件：
- apps/khyos-desktop/src/renderer/components/layout/WorkspaceSidebar.tsx（1827 → 1856 行，R4 内）
  L15-17   新增 import { KEY_BINDINGS, keyLabelFor } from '../../shared/keymap'
  L859-863 顶部导航区注释更新：徽标只给有绑定的入口、一律 keyLabelFor 派生
  L871     新建任务徽标：硬编码 'Ctrl+N' → {keyLabelFor('newTask')}（位置与 className 不变）
  L879     搜索徽标：硬编码 'Ctrl+K' → {keyLabelFor('commandCenter')}
  L913     模型管理新增行尾徽标 {keyLabelFor('openModels')}（Ctrl+Shift+M）
  L1419-1437 账户区上方新增 <details>「全局快捷键」汇总块：KEY_BINDINGS.map 逐条渲染
            b.label + b.keys，复用仓内既有 details 形态（KeyManagerPage:564 /
            PluginMarketplace:1137 同款 cursor-pointer select-none），颜色全用语义令牌
- apps/khyos-desktop/tests/uiSidebarShortcutHints.test.cjs（新建，8 组源码扫描断言）

真实注册已查清（真源唯一）：main 侧无 accelerator 注册（src/main/index.ts:75 注释明示
  accelerators 移至 renderer），唯一真源 = renderer/shared/keymap.ts 的 KEY_BINDINGS（12 条），
  消费点 App.tsx:526 全局链。
「侧栏显示」vs「真实注册」对照：
  新建任务   Ctrl+N        newTask → Ctrl+N (App.tsx:532)        一致
  搜索       Ctrl+K        commandCenter → Ctrl+K (App.tsx:527)  一致
  模型管理   Ctrl+Shift+M  openModels → Ctrl+Shift+M (App.tsx:555) 本次新增，一致
  自动化 / 插件市场 / 开发环境  不显示        表内零绑定          一致
  底部汇总   全部 12 条    KEY_BINDINGS 12 条（同数组 map 派生）   一致
不一致点：无。原先显示的 Ctrl+N / Ctrl+K 与注册表本就一致；唯一修掉的是「实现方式」不一致
  —— 原两处为手写字符串，违背 keymap.ts 头部与 C3 测试确立的 keyLabelFor 派生规约，
  已改为派生（键位文案本身未变）。

门禁：npm run typecheck ✅（既有 4 / 实际 4，0 新增；基线 4 条在 BrowserPane.tsx / i18n/index.ts）
      node --test uiSidebarShortcutHints.test.cjs ✅ 8/8
      node --test sidebarProjectClassify.test.cjs ✅ 30/30
      node --test keymapContract.test.mjs ✅ 12/12
      node --test uiSidebarTitleTooltip.test.cjs（P1-6 回归）✅ 6/6，title 属性未破坏
      check-change-safety（显式路径 2 文件）✅ 0 error（仅本机无 Python 的环境 warning）
      check-agent-rules ✅ passed
      check-gov-rules ✅ passed
      check-repo-layout ❌（共享脏树既有红：shadow-dir-subtree 命中 runtime/node/backend/.khy；
        dangling-task 104 vs 基线 101；domain-direction 202 vs 基线 199
        —— --list=dangling-task 与 --list=domain-direction 展开后本任务两文件各 0 命中）

遗留：① 新测试文件待登记进 package.json 的 test 脚本（已派第 2 轮登记任务）；
      ② 汇总块置于任务视图的账户区上方，fileTree 视图不显示（跟随主任务视图，未动该分支）；
      ③ check-repo-layout 红灯与 --changed 假绿（git 不在 PATH）需在装有 git 的环境复跑对账。
```

---

## R-13 复评（只读）

**任务**：浅/暗两主题，覆盖空态首页、输入区工具栏、侧栏、标题栏、主区域标题、桌宠浮窗、
任务通知弹层、设置页与弹层。

**方法**：读 `theme/globals.css` 令牌体系核对是否有硬编码色值、令牌是否三层齐备；
对每个文本/图标组合**实测**对比度（给底色与比值，不给估算；正文 ≥4.5:1、大字与图形 ≥3:1、
占位符按 4.5:1）；查可访问性（字号下限、aria-label/role、键盘可达、focus-visible、
只靠颜色传达的信息）；查一致性（同类控件样式/间距/圆角/状态表达、用户可见品牌串是否唯一）；
查信息层级（每屏能否一眼分出读数/控件/动作/主行动，主行动是否唯一突出）；
查诚实边界（未接线能力是否如实说明，有无假数/假百分比/假状态）。

**输出**：P0/P1/P2 分级问题表，每条写「现象（含文件:行号或截图位置）→ 用户影响 → 建议改法 → 验收方式」，
每条都要能落到具体文件与行，不接受"建议优化一下交互"式描述；附六维评分表与一句总体结论；
结论用 KhyOS 自己的 toast 呈现。

**执行记录**：_（待回填）_

---

## 附录 A：测试登记收口（2026-11-23）

本轮 UI 优化产出的契约测试此前只落在磁盘上，未登记进 `apps/khyos-desktop/package.json` 的
`test` 脚本——仓库自己的 `_test_note` 警告过「node --test 对缺失路径静默跳过，登记在脚本里
不等于被执行」。已单独收口：

- `apps/khyos-desktop/package.json`：仅在 test 脚本第二段（纯 `node --test` 的 cjs 组）末尾追加
  `tests/uiAgentModeConfirm.test.cjs`、`tests/uiKhyPetOverlay.test.cjs`、
  `tests/uiSendButtonDisabledState.test.cjs` 三条，沿用既有「按批次追加、组内排序」约定，
  既有条目顺序零改动，未动依赖与脚本名。
- 实跑：三个文件逐个全绿（12/12、8/8、13/13）；`npm run typecheck` 无新增；
  check-change-safety / check-agent-rules / check-gov-rules 全绿。

**第 2 轮登记（补登 P1-3 / P0-2 / P1-7 / P1-6 / P2-12 产出的 5 个）**：
`tests/uiComposerToolbarHierarchy` / `uiEmptyStateModelPrompt` / `uiEmptyStateWatermark` /
`uiSidebarShortcutHints` / `uiSidebarTitleTooltip` —— 全部先过 `node --check` 与单独 `node --test`
（6/8/8/17/15 pass、0 fail）才追加进第二段；改前程序化查重，改后验证 8 条 ui 路径各出现一次。
`npm test` 第二段 **424 tests / 417 pass / 7 fail**，7 个失败全部是既有 jsdom 缺口文件；
本轮 8 个 ui 测试在套内全绿、互不干扰。

**第 3 轮登记（补登复核点名的两个遗漏 + 当时已定稿的两个）**：
`uiSessionTitle`（P1-5，13 测）、`uiEmptyStateTypography`（P2-10，11 测）—— 这两个是独立复核
点名「漏登记、npm test 静默不跑」的；`uiBrandStrings`（P2-9 第一阶段，4 测）、
`uiComposerTransition`（P2-11，9 测）—— 登记时已存在且自跑全绿。四条均经 `node --check` +
单独 `node --test` 双过才登记，程序化查重 0 命中。第二段文件数 38 → 42。
累计登记 **13 个 ui 测试**。

**第 4 轮登记（补登 P2-9 第二阶段 B 产出的 1 个）**：`uiBrandStringsMain.test.cjs`（直跑 3/3 绿）。
改前程序化核验「磁盘上 13 个 ui*.test.cjs、12 个已在册、唯一未登记即此」，改后核验「全脚本
恰好 1 次出现、仅在第二段、无重复」。第二段文件数 42 → 43。
该轮还按前两轮的既有模式，在 `package.json` 的 `_test_note` 末尾追加了一条日期登记记录
（保持「笔记与登记状态一致」）。`npm test` 第一段 378/378 全绿，第二段 466 测 / 458 过 / 8 败：
7 个已知 jsdom 环境缺口 + 1 个 `turnPhaseBroadcast` 过期断言（该失败由登记任务**独立发现并复现**，
确认是存量、且与本轮无关——它已被单独派任务修）。

**一个值得记住的排错陷阱**：该轮首次用 `spawnSync('node', <文件列表>)` 复跑第二段时**漏传
`--test` 旗标**，于是 `node <file1> <file2>...` 只把首个文件当入口、其余当 argv ——
"11 测 exit 0" 是**假绿**。显式带 `--test` 重跑才是真结果：461 tests / 454 pass / 7 fail。
凡用 node 直接跑多文件，必须显式带 `--test`。

**三个需要人决断的遗留（不属于 UI 问题本身，但影响验收可信度）**：

1. **`npm test` 整体仍红，且与本轮无关**：7 个既有登记文件
   （`agentbusPanel` / `amooPanel` / `amooSecretaryUiContract` / `commandCenterGroups` /
   `commandPageGroups` / `toolExecutionPlacement` / `webRemotePanel`）逐条直跑均报
   `Cannot find module 'jsdom'`——`jsdom` 既不在 `node_modules` 也不在 `devDependencies`，
   属既有登记/环境缺口。直跑完全不经过 `package.json`，可复现，证明与本轮登记无关。
   修复需往 devDependencies 加 jsdom 并装包（要联网），超出 UI 优化范围，等人授权。
2. **8 个新测试文件在 git 中仍是 untracked**（`??`）：按章程 R1 未自行 `git add`。
   当前磁盘存在故 `npm test` 确实执行了它们，但若文件后续丢失，`node --test` 会静默跳过造成假绿。
3. **`npm test` 两段之间是 `&&`，第一段失败会短路掉第二段**：本轮实测到 `webRemoteHub.test.mjs`
   一条约 10s 的测试在高负载下抖动失败，导致整个第二段（417 项）**根本没执行**，
   表面看像"没输出"。直跑该文件 4/4 全过，属负载抖动而非回归，但这个短路结构会让
   "第二段是否真的跑过"无法从退出码判断 —— 建议后续把两段改成 `;` 或独立脚本再各自判码。

---

## 附录 B：独立复核结果（2026-11-23）

由**未参与实现**的 verifier 子会话执行，范围是本批已完成的 8 个条目
（P0-1 / P0-2 / P1-4 / P1-6 / P1-7 / P1-8 / P2-12 / 测试登记）。

**方法**：逐条读源文件 + grep 关键符号与行号比对 → **10 次变异测试**
（7 次真文件 + 3 次沙箱，每次「备份 SHA256 → 变异 → 跑测试 → 还原 → 校验字节级一致 → 复跑转绿」）
→ 21 个测试文件逐个 `node --test` → typecheck 基线 → 色值扫描 / 令牌三层登记人工核对 /
R4 行数 / git 溯源 → 四守卫 + 三个 finding 的 `--list` 全量展开举证。
沙箱建在 `works/data/khy/T4-transient/tmp/verifier-ui/sandbox/`，用完已删，工作树无残留。

**VERDICT：PASS**

**结论要点**：7 个条目的改动全部真实落地、行号与声明相符（P1-6 因 P2-12 追加 29 行产生的
行号平移已解释）；21 个测试文件全绿；硬约束合规（零硬编码色值、令牌三层同登记、R4、R1 子任务零提交）；
对比度数字与诚实标注经**独立复算**为真（暗 5.10:1 / 浅 5.15:1 / 常态 6.60:1 / 旧态 1.93:1 全部吻合）；
守卫红灯全部归属共享脏树且经 `--list` 举证零贡献。

**复核揪出的 2 条可执行缺陷（已派修复）**：

1. **[中] 门槛断言的正则是前缀匹配，子任务明确防过的死代码变体可漏检。**
   把 `const needsModelPrompt = !catalog.loading && !selectedId` 改回
   `… && catalog.options.length === 0`（即 P0-2 当初自查修掉的死代码变体：picker 选项分支变不可达）
   → `uiEmptyStateModelPrompt.test.cjs:127` 与 `uiEmptyStateWatermark.test.cjs:104` **仍全绿**，CI 会放生。
   根因：正则缺行尾锚（`\b` 不阻止追加 `&& …`）；对照变异（删 `!catalog.loading`）能被捕获，
   说明断言本身非空转，只是锚点太松。**现行源码是正确版本，非产品缺陷，是测试强度缺口。**
2. **[低] 两个测试文件漏登记进 package.json**：`uiSessionTitle.test.cjs`（P1-5）与
   `uiEmptyStateTypography.test.cjs`（P2-10）——`npm test` 静默不跑它们，
   正是附录 A 自己警告的假绿形态。

**两条缺陷的修复结果（已闭环）**：

- **缺陷 1 已修复**：改法是**结构化判据**而非单纯补行尾锚 —— 新增辅助函数
  `needsModelPromptDecl(src)`，取出整条 `const needsModelPrompt = …` 声明（含换行续写行）、
  归一化空白后与唯一合法形态 `const needsModelPrompt = !catalog.loading && !selectedId`
  做**全等比对**。
  为什么不只用行尾锚（子任务的判据）：该行加条件后约 96 字符会超过 prettier 80 列，
  真实回归形态很可能是**换行续写**，单纯 `$` 锚会漏；结构化判据对「同行追加 / 删条件 /
  换行续写追加」三种形态统一转红，且对 prettier 可能的重排不假红。
  沙箱变异矩阵（未碰真实文件，源文件 SHA256 与会话开始时逐字节一致）：
    基线 none → 25 pass / 0 fail（无假红）
    append-same-line（缺陷 1 指定变异）→ 23 pass / **2 fail**（两条门槛断言转红）
    append-wrapped（80 列换行续写形态）→ 23 pass / **2 fail**
    drop-loading（对照）→ 2 fail；drop-negation（对照）→ 2 fail（未退化）
  前后对比探针（旧 `\b` 判据 vs 新判据跑同一变异副本）：旧判据 **MATCH → 放生回归**，
  新判据不等 → **红**；转红消息为 `AssertionError: 门槛必须恰好是「未加载中 且 未选中」两个条件…`。
- **缺陷 1 的第三处同款缺陷（已闭环）**：加固任务自查发现 `uiEmptyStateTypography.test.cjs:181`
  也有同款 `\b` 前缀匹配 —— 该文件不在其归属内，它**没有越权修改**，如实上报，
  随后单独派任务用同一手法补修（沿用兄弟文件同款同命名的 `needsModelPromptDecl`）。
  沙箱验证：基线 36/36 绿 → 死代码变体**精准 3 红**（三处门槛断言同时转红）→
  用旧正则复测变异源码 = **true**（坐实旧断言会放生）→ 删条件对照变异同样 3 红（不过紧）
  → 还原后 36/36 复绿，真实 `EmptyState.tsx` 哈希 `f20d2593…` 与开工时一致（源文件零改动）。
  该任务还验证了一个细节：`edit` 工具能完整保持 CRLF（210 对 CRLF、0 裸 LF），
  所以 CRLF 文件的改动不会引入混合行尾。
- **缺陷 2 已修复**：第 3 轮登记已补进 package.json test 脚本第二段
  （`uiSessionTitle` / `uiEmptyStateTypography` / `uiBrandStrings` / `uiComposerTransition`），
  累计登记 12 个 ui 测试；`npm test` 第二段 461/454/7 fail，7 个失败全是已知 jsdom 缺口，
  4 个新登记文件的测试名在执行输出中全部命中（证明真被跑到了）。
- **缺陷 3（次要）**：装饰层正则改为**类名集合**判定（`includes('absolute') &&
  includes('pointer-events-none')`），顺序不敏感；沙箱变异 `deco-reversed-bad` 转红，
  对照 `deco-normal-ok` 仍绿（未来锁不过紧）。

**另两条次要/信息项**：

3. **[低] `uiEmptyStateWatermark.test.cjs:75` 装饰层正则类名序敏感**（要求 `absolute` 在
   `pointer-events-none` 之前，序反则漏检）。仅影响「未来锁」类次要断言；P1-7 的三条核心验收断言
   已被变异证明有效。
4. **[信息] 行数口径小差**：P1-5 记录称 App.tsx「994 → 995」，复核读取时为 994（15:42 又被他人改动）；
   `uiComposerToolbarHierarchy` 现值 18 过（清单写 15 过）系 P1-3 修正轮改写，均非缺陷。
5. **[信息] 环境边界**：三个并发文件（Composer.tsx / EmptyState.tsx / package.json）按指令未下最终结论、
   未做真文件变异，以沙箱等价验证其测试守卫力（沙箱变异 A 证明 P0-1 的 S1 组守得住）。
   品牌串现状（仅记录，属 P2-9 范围）：Khy OS 5 处 / KhyOS 424 处 / ZCode 113 处，
   本轮文件中 ZCode 全在注释（设计溯源），无新增用户可见泄漏；`desktopUiContract` D9
   （主进程/preload 不出现 ZCode）断言通过。

---

## 附录 C：收官复评结果（2026-11-23）

由**未参与实现**的 verifier 子会话做最终核验：逐条读源码核实 13 条 → 对比度**独立实算**
（把仓库既有 check-contrast.mjs 的颜色函数与令牌解析逻辑逐字移植为探针，从 globals.css 现文解析
实测，未手算未抄数）→ 14 个 ui 测试合跑 + `npm test` 整跑 → **5 条关键契约变异抽查** →
五道门禁 → git 现状。

**VERDICT：PASS**

**13 条逐条核实结论**：全部真实落地且**真解决了**当初描述的现象。
对比度声称值经独立实算逐项吻合：禁用态暗 5.10:1 / 浅 5.15:1 / 常态 6.60:1 / 旧态 1.93:1；
读数 muted 在 12 种底色最差 5.12（暗）/ 5.81（浅）全部 ≥4.5，而被否决的 subtle 最差仅
3.17/3.53 —— 证明 P1-3 修正轮确有必要、不是吹毛求疵。
空态门槛是修正后的正确形态（`!catalog.loading && !selectedId`）而非死代码变体；
权限闸的 Shift+Tab 路径同样被拦住；桌宠 CONTENT_TOP=48 与 TitleBar 高度一致且**测试动态比对两者**；
zh-CN.json 现存 **0 处 'KhyOS'**。

**5 条契约变异抽查全部闭环**（沙箱字节副本 + node_modules junction；真实项目文件全程零改动）：

| 变异 | 结果 | 还原校验 |
|---|---|---|
| 发送按钮禁用态改回 `disabled:opacity-40`（P0-1 原 bug 形态） | 红 | SHA256 F439017B… 一致 → 复绿 |
| 门槛追加 `&& catalog.options.length === 0`（死代码变体） | 红（23 过 / 2 败） | SHA256 F20D2593… 一致 → 25/25 绿 |
| 空态加回 120px 斜杠水印 | 红（4 条核心断言同红） | 字节一致 → 8/8 绿 |
| 摘掉侧栏任务标题的 `title` | 红（扫描 + 钉住 2 条） | 字节一致 → 6/6 绿 |
| 品牌串占位符改回手写「向 KhyOS 提问」 | 红（双向清单抓住，5 过 / 1 红） | 字节一致 → 6/6 绿 |

**未发现守不住的契约。**

**六维重新打分**（与最初评审对比）：

| 维度 | 初始 | 复评 | 依据 |
|---|---|---|---|
| 设计系统 | 8.0 | **8.5** | 禁用态令牌三层同登记且实算达标；读数分层靠间距/tabular-nums/chevron 而非降对比度，遵守本仓自己的文字阶梯纪律 |
| 信息架构 | 7.0 | **8.0** | 空态从「不可用首屏」变为三态数据驱动引导 + 诚实无模型文案；标题兜底链；快捷动作按点击后果分组；快捷键汇总补齐可发现性 |
| 布局节奏 | 7.0 | **7.5** | 桌宠五条写位置路径几何钳制在标题栏之下；副标题 512px + text-balance；簇间距 gap-3。未更高：出场侧仍瞬切（如实边界） |
| 交互反馈 | 6.5 | **7.5** | 本批最大行为增量：提升确认闸（含 Shift+Tab）+ 四档影响文案 + toast 分流、发送后焦点交接、自动选择提示、reduced-motion 尊重。未更高：确认弹层无焦点陷阱、无 DOM 层行为测试 |
| 可访问性 | 5.5 | **7.0** | 禁用态 1.93→5.10/5.15 经独立复算为真；读数 12 底色全 ≥4.5；aria-disabled/title/role=dialog/11px 下限俱补。压住不上 8：jsdom 缺失致 7 个 DOM 测试全红、无焦点陷阱 |
| 一致性与品牌 | 6.0 | **7.5** | 单一真源覆盖 renderer + main/host + i18n，双向契约经变异证明有效，ZCode 生态 label 豁免合理。压住：productName/displayName 未统一、html 标题与软著登记名不一致 |
| **综合** | **6.7** | **7.7** | 六维均值 7.67，**+1.0** |

复评的诚实说明：初始 6.7 定得公平（可访问性 5.5 有 1.9:1 实测失败支撑），不存在初始高估；
六个维度**无一退化**；提升最小的是布局节奏（+0.5），最大的是一致性与品牌（+1.5）与交互反馈（+1.0）；
剩余短板集中在**测试基建**而非已交付的 UI 本身。

**测试与门禁现状**：14 个 ui 测试 132/132 绿；`npm test` 第一段 378/378、第二段 466 测 / 459 过 /
7 败（7 败直跑复现均为 `Cannot find module 'jsdom'`，已知环境缺口；turnPhaseBroadcast 已修绿）；
change-safety 显式路径零 safety finding；agent-rules 47 文件零违规；gov-rules 通过；
**版权就绪 0 error / 7 warning**；repo-layout 红但 `--list` 全量展开后 khyos-desktop **零命中**；
R4：全部触及文件 <2500 行（最大 main/index.ts 2320）。

**5 条待人决断（按复评给出的风险排序）**：

1. **【需立刻处理】名称三处**：`agentbusProtocol.ts:766 displayName 'KhyOS Desktop'`（协议握手字段、
   **手机端可见**）、`package.json productName 'KhyOS Desktop'`（打包件名）、html 标题已呈「Khy OS 桌面」
   但与软著登记全称不一致（版权门禁点名，牵动截图证据）。
   → 对外可见 + 申报材料一致性，需人拍板统一写法（或给协议字段留兼容注释 + 豁免登记），改后重跑
   check-copyright-readiness 对账。
2. **【会持续放火（潜在）】14 个新文件仍未跟踪**（13 个 ui 测试 + `src/shared/brand.ts`）。
   → `node --test` 对缺失路径**静默跳过**：文件一旦丢失，npm test 假绿而无人知晓，
   正是仓库 `_test_note` 自己警告的形态。修复成本仅一次 `git add` + commit（R1 禁 AI 自动提交）。
3. **【可延后但腐蚀信号】`npm test` 两段 `&&` 短路** → 第一段抖动失败时第二段 459 项根本不执行，
   且退出码无法区分「第二段过了」与「没跑」。建议拆成两个脚本或改 `;` 再各自判码。
4. **【可延后（环境授权）】7 个既有文件缺 jsdom** → 需联网装包，超 UI 优化范围。
5. **【可延后（缺复现条件）】右下角「ZCode」通知** → 复评独立支持「非本代码树」结论
   （renderer 内唯一 ZCode 用户可见字面量被契约钉死在插件生态 label；main/host 无 Electron Notification
   调用）。最可能是本机常驻的 ZCode 原版应用的系统通知。→ 需复现时机或截图。

---

## 回填约定

任务完成后在对应条目的「执行记录」写：

```
状态：已完成 | 部分完成 | 阻塞
改动文件：<路径>（<行号区间>）
关键改动：<两三句，说明做法>
门禁：check-change-safety ✅ / check-agent-rules ✅ / check-repo-layout ✅ / check-gov-rules ✅ /
      node --test <文件> ✅ / 对比度实测 <比值>
遗留：<未完成项或无>
```

回填后从待办清单移除该条，只在本清单留档。
