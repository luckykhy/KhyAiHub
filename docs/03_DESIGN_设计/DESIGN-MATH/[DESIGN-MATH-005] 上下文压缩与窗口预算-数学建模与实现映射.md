<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-005 | 阶段: 设计 -->
# 上下文压缩与窗口预算 —— 数学建模与实现映射（落地规格）

本文讲「上下文压缩与窗口预算这个域**现在是什么数学对象**、每个构件满足什么性质、哪条测试证明哪条性质、性质对应哪段代码」。不讲动机，不复述背景。代码锚点以 `core/runtime/node/backend/src/` 为根（`services/` 前缀可省写），测试锚点以 `core/runtime/node/backend/` 为根；本文所有锚点均经 Grep/Read 一手确认存在，未确认的符号一律进 §10 缺口台账，不进公式。统一目标 $J$ 的定义沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。

勘察口径（2026-11-30 逐目录复核，纠正旧版一处 4/5 失真的表述）：`services/` 下被点名的五个目录里，`compact/`、`context/`、`contextScope/`、`output/` **四个**是 re-export shim（各自 `index.js` 首行即 `// Auto-generated shim - re-exports from new domain location`，正文只有 `require`/`exports.x = require(...)`），真实实现分别在 `domain/memory/compact/`、`domain/session/context/`、`domain/session/contextScope/`、`domain/structured/output/`；而 **`services/compression/index.js` 不是 shim**——它第 9 行 `function compressText`、第 51 行 `function compressContext` 都是真实实现，全文无一条 re-export，而 `services/compression/` 下只有一个 `index.js`、无任何 `*.test.js`。它是一个与四层管道**并列但不相交**的独立模块，本文只把它当缺口登记（§10 B-3），不当管道一层。

---

## 0. 一页纸总览

本域被建模为**有限容量信道上的有损信源编码 + 在线背包**：上下文窗口 $W$ 是信道容量，消息序列 $s=(m_1,\dots,m_n)$ 是信源，四层压缩器是编码器族 $\mathcal C$，模型后续任务表现是失真 $D$，而「留给下一段的空间」由输出预留与缓冲显式划分。

一次压缩决策在**建模层面**写成带保留约束的率失真问题：

$$
\boxed{\;
c^{*}=\arg\min_{c\in\mathcal C(s)}\ D(c)
\quad\text{s.t.}\quad
R(c)\le \rho(W),\qquad
\Pi_{\mathcal P}(c)=c,\qquad
\text{fits}(c,W)=\top
\;}
$$

其中 $\rho(W)=W-\mathrm{res}-\beta$ 是可写区容量（`computeEffectiveWindowTokens`）。

**这个 boxed 问题是建模目标，不是代码正在解的对象。** 实现解的是它的一阶松弛，两条约束在全链都没有载体：

- **$\text{fits}(c,W)=\top$ 无载体。** `routeContextStrategy`（`services/contextRouter.js:101-134`）只在**未压缩**的 `messages` / `systemPrompt` / `userPrompt` 上算 `totalTokens` 并判 overflow；压缩产物 $c$ 产生之后，没有任何一处把它代回 `fits` 复核。这不是猜测——`compressContext` / `pruneContext` 的现有断言全是「短内容不动」「阈值以下原样返回」这类边界，没有一条断言「压完 $\le$ 预算」（§10 B-19）。
- **$\Pi_{\mathcal P}(c)=c$ 无载体。** 代码里的 pin 不是作用于压缩输出的投影算子：`adjustSplitForPins`（`services/contextCompressor.js:2238-2248`）只把切点**下标**反向调低，:798 再 `clamp` 回 $[\text{firstNonSystem},\text{maxSplit}]$。且该函数**全仓零调用方**——`services/clueVault.js:17` 自证「`contextCompressor.js:1508 adjustSplitForPins`（工作集/报错 pinning）全仓零调用方」，对 `src` 全目录 Grep `adjustSplitForPins` 只命中定义处 :2238 与导出处 :2347。`clueVault` 自身停在 **S1 观察者**阶段：`KHY_CLUE_VAULT_STAGE='S1'`（`clueVault.js:87`），其 ROLLOUT 段明文「本机制**不拦截**：三处接缝全是**只增不改**（不调 splitIndex、**不消费 adjustSplitForPins**、不改任何既有字段）」（:43-44）。故 $\Pi_{\mathcal P}$ 目前只有「线索台账只增不改」这一半，pin 投影那一半**未接线**（§10 B-17）。

外层滞回控制器在 **§6**（冷却 + $N$ 连击），pin 与 clue 台账在 **§5.3**——本文交叉引用以此两节为准。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 容量划分 | 窗口三分：$W=\text{可写区}\oplus\text{输出预留}\oplus\text{缓冲}$ | 触发线 $\le$ 70% 比例线；预留随窗口钳制 | `services/contextCompressor.js` / `services/contextProfile.js` | `tests/services/contextMicrocompact.test.js` §T-040、`tests/services/compactShouldCompactReserve.test.js` |
| UI/行为同源 | 从 $\text{fits}$ 判据代数反解阈值 | $\theta_{\text{ui}}=\lfloor\eta b/\tau\rfloor$，与精确逆解相差 $\le1$ 个量化格 | `services/contextRouter.js` | 无直接测试；同族反解纪律由 `tests/contextScopePlanner.test.js` 侧面覆盖 |
| 四层递价管道 | 四个**各自带本层率度量**的编码器 | 模型调用次数 $0,0,0,1$ 单调不减；失真代理单调升 | `utils/sourceTextCompressor.js` / `services/contextMicrocompact.js` / `services/contextPruner.js` / `services/contextCompressor.js` | `tests/services/contextMicrocompact.test.js` §T-039、`tests/services/contextPruner.test.js` |
| 保留投影 $\Pi_{\mathcal P}$ | **建模目标**；现状是 clue 台账只增不改 | pin 单调下压（定义在，零调用）；线索跨轮不丢不涨 | `services/contextCompressor.js` + `services/clueVault.js` | `tests/services/clueVault.test.js` 21 条；pin 投影**零覆盖** |
| 反抖动 | 带滞回的 1-bit 控制器（冷却 + $N$ 连击） | 冷却期内不动作；$N=2$ 连击暂停一轮 | `services/contextCompressor.js` | `tests/services/contextMicrocompact.test.js`（编排面） |
| 读取侧背包 | **模**集函数上的贪心 + 边际下限 | 全序确定性；恒返 `stopReason` | `services/domain/session/contextScope/scopeRanker.js` / `budgetController.js` | `tests/contextScopePlanner.test.js` |
| 观测层 | 占用率纯函数 + 100 格网格量化 | 钳位不抛；来源诚实标注 | `services/domain/session/context/ctxWindowStats.js` / `contextBreakdown.js` | `tests/services/context/ctxWindowStats.test.js` 13 例 |

**统一性论断**：本域没有一个共同的目标函数名，但**每一个局部度量都是同一个标量 $J$ 的分量或约束**——四层管道按「每 token 省下的 $\lambda_{\$}\Delta\$+\lambda_{\text{tok}}\Delta\text{tok}$」递价排序（这是 $J$ 的资源分量），`stopReason`/边际下限是 $J$ 的一阶最优性条件的离散版，保留集 $\Pi_{\mathcal P}$ 与 `fits` 判据是 $J$ 的**约束**，而「压缩后还能不能完成这个任务」是 $J$ 的**终势 $\Phi$**——$\Phi$ 在全仓没有显式载体（§10 B-1）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $s=(m_1,\dots,m_n)$ | 消息序列（信源），$n=\lvert s\rvert$ | `compress(messages, opts)` 的 `messages`（`contextCompressor.js:1145`） |
| $W$ | 上下文窗口容量 | `resolveFallbackWindow`（`constants/contextWindowDefaults.js:44`）/ adapter 上报 limit；`computeContextStats` 的 `input.limit` |
| $m$ | 单轮最大输出 token | `computeOutputReserveTokens(maxOutputTokens)` |
| $\mathrm{res}(W,m)=\min(m,21000)$ | 输出预留 | `computeOutputReserveTokens`；常量 `COMPACT_OUTPUT_RESERVE_CAP`；env `KHY_COMPACT_OUTPUT_RESERVE` |
| $\beta=13000$ | 触发线缓冲 | `computeBufferTokens`；`COMPACT_BUFFER_TOKENS_DEFAULT`；env `KHY_COMPACT_BUFFER_TOKENS` |
| $\rho(W,m)=W-\mathrm{res}-\beta$ | effective window（可写区容量） | `computeEffectiveWindowTokens`（:327） |
| $\theta=0.7$ | legacy 比例触发线 | `TOOL_LOOP_COMPACT_RATIO`（`contextRouter.js:61`）→ `COMPRESSION_TOKEN_THRESHOLD`（`contextCompressor.js:43`） |
| $\theta_{\text{trig}}=\min(\theta W,\ \rho(W,m))$ | 实际编排触发线（绝对 token） | `resolveCompactTriggerTokens`（:345） |
| $\hat t(x)$ | token 估算原子（一族，三种口径） | `simpleTokenEstimate` / `estimateWeightedChars` / `utils/sourceTextCompressor.js :: estimateTokens` |
| $\tau=1.2$ | 估算安全边际（**非 env 可调**，`contextRouter.js:45` 字面常量） | `SAFETY_MARGIN` |
| $\eta\in(0,1]$ | 抢占比例，默认 $0.9$ | `PREEMPTIVE_RATIO`（`contextRouter.js:51-54`）；env `KHY_CONTEXT_PREEMPTIVE_RATIO` |
| $b$ | 本轮 context budget | 调用方传入 `contextBudget` |
| $\theta_{\text{ui}}=\big\lfloor\eta b/\tau\big\rfloor$ | 底栏倒计时触发点 | `autoCompactTriggerTokens`（`contextRouter.js:340-346`） |
| $\underline b=\min(32768,\lfloor0.15b\rfloor)$ | 硬地板（保护 prefix cache） | `getHardFloor`（:70）；`HARD_FLOOR_TOKENS_DEFAULT`；env `KHY_CONTEXT_HARD_FLOOR` |
| $\tilde R=\big\lceil\tau\cdot\hat t(\text{msg}+\text{sys}+\text{user})\big\rceil$ | 放大后的本轮需求 | `routeContextStrategy` 的 `totalTokens`（:105） |
| $\mathrm{ovf}=\tilde R-\lfloor\eta b\rfloor$ | 溢出量 | `routeContextStrategy` 的 `overflow`（:113） |
| $T_{\text{tool}}=\sum\hat t(\text{tool msg})$ | 工具结果 token 总量 | `sumToolResultTokens`（:82） |
| $\mathrm{red}=\big\lfloor 0.5\cdot T_{\text{tool}}\big\rfloor$ | 可回收量 | `SINGLE_RESULT_SHARE` / `sumToolResultTokens` |
| $\mathrm{res}'(W,q)=\min\!\big(\max(256,\lfloor q\rfloor),\ \max(512,\lfloor0.3W\rfloor)\big)$ | 随窗口钳制的预留 | `deriveReserveTokens`（`contextProfile.js:154-161`）；`RESERVE_CAP_RATIO=0.3` |
| $\kappa'(W,d)=\begin{cases}\max(500,\lfloor d\rfloor)& W\le0\ \lor\ \neg\text{short}(W)\\ \max\!\big(800,\min(\max(500,\lfloor d\rfloor),\lfloor0.1\cdot4W\rfloor)\big)&\text{short}(W)\end{cases}$ | 单条工具结果字符上限 | `deriveToolResultCap`（`contextProfile.js:171-179`）；`TOOL_RESULT_WINDOW_CHAR_RATIO=0.1`、`CHARS_PER_TOKEN=4` |
| $\mathcal L=\{L_0,L_1,L_2,L_3\}$ | 四层压缩层（无损→微压缩→截断→摘要） | `utils/sourceTextCompressor.js` / `services/contextMicrocompact.js` / `services/contextPruner.js` / `services/contextCompressor.js` |
| $R(c),D(c)$ | 码率与失真 | $R$ 有载体（token 估算）；$D$ **无载体**（§10 B-1） |
| $\alpha=0.3,\ \gamma=0.05,\ \kappa_r=2$ | 摘要保留比例 / 最小压缩量 / 保留工具轮数 | `COMPRESSION_PRESERVE_RATIO`（:44）/ `MIN_COMPRESSION_FRACTION`（:45）/ `TOOL_ROUND_RETAIN_COUNT`（:46） |
| $k=\min(5,\max(1,g-1)),\ \underline\Delta=256$ | 微压缩保留组数 / 最小节省 | `DEFAULT_KEEP_RECENT_GROUPS=5` / `DEFAULT_MIN_SAVINGS_TOKENS=256`（`contextMicrocompact.js:30-31`） |
| $\rho_{\text{soft}}=0.3,\ \rho_{\text{hard}}=0.5,\ h=t=1500,\ \bar c=4000,\ \bar a=3$ | pruner 两级触发线与头尾配比 | `DEFAULT_SETTINGS`（`contextPruner.js:25-43`：`softTrimRatio`/`hardClearRatio`/`softTrim.headChars`/`softTrim.tailChars`/`softTrim.maxChars`/`keepLastAssistants`） |
| $e=(T_0-T_1)/T_0,\ \underline e=0.1,\ N=2,\ \Delta t_c=30000$ | 压缩效率 / 低效阈值 / 连击数 / 冷却 | `LOW_EFFICIENCY_THRESHOLD`（:75）/ `MAX_CONSECUTIVE_LOW_EFF`（:76）/ `COMPRESSION_COOLDOWN_MS`（:74）——**三者均无 env 门** |
| $\sigma(f)=\sum_k w_k$ | 候选文件的相关性分数 | `WEIGHTS`（`scopeRanker.js:25-36`，最大 $w_{\text{aiSymbol}}=10$） |
| $\Sigma=\sum_{f\in S}\sigma(f)$ | 已选集累积分 | `applyBudget` 的 `sumScore`（`budgetController.js:71,101`） |
| $c(\Sigma)=1-e^{-\Sigma/18},\ \underline c=0.85,\ \underline\mu=0.18$ | 饱和置信度 / 满足线 / 边际下限 | `_confidence` / `satisfiedConfidence` / `marginalFloorRatio`（`budgetController.js:22-42`） |
| $H(x)=\min\big(1,\sum_j\alpha_j\,\mathrm{sat}(x_j,k_j)\big),\ \mathrm{sat}(x,k)=1-e^{-x/k}$ | 加权熵分（**类比锚点，非本域**） | `assess`（`services/domain/structured/structuredFurnace/entropyAssessor.js:69`，`sat` 在 :79，`Math.min(1,…)` 在 :80） |

> **符号表纪律（本次修订新增）**：凡钳制公式，一律把代码里**每一层** `Math.max`/`Math.min` 写全，包括那些只在极端入参下才显形的内层。旧版漏写 `max(256,·)` 与 `max(500,·)`，直接导致 005.3/005.4 两条命题的证明步骤无效。

---

## 2. 容量划分 —— 窗口是一个三分量向量

**定义（effective window）.** 给定窗口 $W$ 与单轮最大输出 $m$，可写区容量与触发线为

$$
\rho(W,m)=W-\underbrace{\min(m,\,21000)}_{\mathrm{res}}-\underbrace{13000}_{\beta},
\qquad
\theta_{\text{trig}}=\min\big(\theta W,\ \rho(W,m)\big),\quad \theta=0.7 .
$$

$W\le0$、门关（`KHY_COMPACT_EFFECTIVE_WINDOW=0`）、或 $\rho\le0$ 时 `resolveCompactTriggerTokens` 返回 `null`，调用方退化走 $\theta W$ 比例路径。

**命题 005.1（触发线永不晚于 legacy 线）.** $\theta_{\text{trig}}\le\theta W$ 恒成立。
*证明要点*：`Math.min` 的直接语义（`contextCompressor.js:357`）；代码注释给出动机——外部触发点（`autoCompactTriggerTokens`）不可动，纯公式在大窗口会晚于 $0.75b$ 触发，造成「每轮空跳一次压缩 + 刷跳过通知」。

**命题 005.2（比例线占先区的预留不变式）.** 记 $M=\mathrm{res}+\beta$。则

$$
\theta_{\text{trig}}=\theta W
\iff \theta W\le\rho(W,m)
\iff M\le(1-\theta)W=0.3W .
$$

默认值下 $M=21000+13000=34000$，故比例线占先区恰好是

$$
W\ \ge\ \Big\lceil \frac{34000}{0.3}\Big\rceil=113334
$$

（整数边界：$0.3\cdot113333=33999.9<34000$，$0.3\cdot113334=34000.2\ge34000$）。

*证明要点*：$\theta_{\text{trig}}=\min(\theta W,\rho)$ 取到 $\theta W$ 的定义条件正是 $\theta W\le W-\mathrm{res}-\beta$，移项即 $M\le0.3W$。**这个 $\iff$ 是定义的直接推论，本身没有独立内容**——旧版把它当作「代码里唯一被显式写出的代数不变量」是过度包装。真正有内容的是**单向那一半**：在比例线占先区，$0.7W$ 触发 ⇒ 剩 $0.3W\ge M$，即输出预留加缓冲一定放得下；这是「大窗口行为与 legacy 逐字节相同」的充分条件。反方向（$W<113334$ 时公式前移触发点）不需要也不保证该不变式。

*两个必须一起读的限定*：① $M=34000$ 只在默认值且 $m\ge21000$（使 $\mathrm{res}$ 吃到 cap）时成立，`KHY_COMPACT_OUTPUT_RESERVE` / `KHY_COMPACT_BUFFER_TOKENS` 任一被改，$113334$ 这个数就不再是边界；② 代码注释（`contextCompressor.js:341`）写的是「b ≥ 113K」，是同一件事的粗略说法，且它把窗口 $W$ 与预算 $b$ 混用了——注释自身的口径不严，本文按 $W$ 重述。
**测试锚点**：`tests/services/contextMicrocompact.test.js` §`T-040 effective window 阈值数学` 的「编排阈值取 70% 线与 effective window 的较早者；128K 窗口下比例线仍占先（行为不变）」只逐点断言 128K 落在占先区，**没有**把 $113334$ 作为 property 钉住——见 §10 B-20。

**不变量 / 复杂度.** 三函数均为 $O(1)$ 纯函数，`computeEffectiveWindowTokens` 不抛；`_envInt`（`contextCompressor.js:299`）对非有限/越界值回退默认。

**接入点.** `services/contextCompressor.js` :: `computeOutputReserveTokens` / `computeBufferTokens` / `computeEffectiveWindowTokens` / `resolveCompactTriggerTokens`；env `KHY_COMPACT_OUTPUT_RESERVE`、`KHY_COMPACT_BUFFER_TOKENS`、`KHY_COMPACT_EFFECTIVE_WINDOW`。

---

## 3. 窗口分档钳制 —— 小窗口不被固定值吃掉一半

**定义.** 窗口分档与两个钳制函数（公式与代码逐字对齐，含全部内层钳制）：

$$
\mathcal T(W)=\begin{cases}\texttt{very\_short}& W\le16384\\ \texttt{short}& W\le32768\\ \texttt{normal}& \text{其余}\end{cases},
$$

$$
\mathrm{res}'(W,q)=\min\!\big(\underbrace{\max(256,\lfloor q\rfloor)}_{\text{req}},\ \underbrace{\max(512,\lfloor0.3W\rfloor)}_{\text{cap}}\big)\quad(W>0),
$$

$$
\kappa'(W,d)=\begin{cases}
\max(500,\lfloor d\rfloor) & W\le0\ \lor\ \neg\text{short}(W)\\[2pt]
\max\!\big(800,\ \min(\max(500,\lfloor d\rfloor),\ \lfloor0.1\cdot4W\rfloor)\big) & \text{short}(W)
\end{cases}
$$

**命题 005.3（预留钳制的精确边界）.** 设 $\text{req}=\max(256,\lfloor q\rfloor)$、$\text{cap}=\max(512,\lfloor0.3W\rfloor)$，则 $\mathrm{res}'=\min(\text{req},\text{cap})$，且

$$
\text{(i)}\ \ \mathrm{res}'(W,q)\ge512 \iff q\ge512;\qquad
\text{(ii)}\ \ \mathrm{res}'(W,q)\le0.3W \iff W\ge1707\ \lor\ \text{req}\le0.3W;
$$

$$
\text{(iii) 大窗直通：}\ \text{req}\le\lfloor0.3W\rfloor \Rightarrow \mathrm{res}'=\text{req}.
$$

*证明要点*：$\text{cap}\ge512$ 恒成立，故 $\min(\text{req},\text{cap})\ge512 \iff \text{req}\ge512 \iff q\ge512$——这就是 (i)。当 $W\ge1707$ 时 $\lfloor0.3W\rfloor\ge512$，$\text{cap}=\lfloor0.3W\rfloor\le0.3W$，$\min$ 不超过它，上界成立；当 $W<1707$ 时 $\text{cap}=512$，而 $512>0.3W$，上界只在 $\text{req}\le0.3W$（此时 $\min$ 取 $\text{req}$）时成立——这就是 (ii)。(iii) 是 $\min$ 的直接语义。

*旧版错在哪*：旧版写「外层 $\min$ 给出 $\le\max(512,0.3W)$，内层 $\max(512,\cdot)$ 给出 $\ge512$」。后半句无效：`contextProfile.js:160` 是 `Math.min(req, Math.max(512, …))`，当 `req<512` 时外层 $\min$ 会把值拉到 512 **以下**——实测 `deriveReserveTokens(8000, 100)=min(256,2400)=256`、`deriveReserveTokens(8000, 300)=300`，都 $<512$。旧版测试锚点 `contextProfile.test.js:114-116`「never returns below the 512 hard floor」跑的是 `deriveReserveTokens(1000, 4096)`，`requested=4096\ge512`，** structurally 覆盖不到 $q<512$ 这一支**。这是潜伏而非现网故障：仓内唯一生产调用方 `domain/memory/compact/index.js:239`（`shouldCompact(messages, contextWindowTokens, reserveTokens = 4096)`）默认传 4096，永远 $\ge512$。缺的覆盖见 §10 B-21。
**测试锚点**：`tests/services/contextProfile.test.js` `deriveReserveTokens` 组 4 条（大窗直通 / 小窗钳到 30% / unknown 窗返请求值 / 512 地板）+ `tests/services/compactShouldCompactReserve.test.js` 3 条（8k 不过压 / 200k 行为不变 / 真满的短窗仍触发）。

**命题 005.4（单条结果字符上限的精确边界）.** 对短窗 $W$（$\text{short}(W)$）有 $\kappa'(W,d)\le0.1\cdot4W\iff W\ge2000\ \lor\ \max(500,\lfloor d\rfloor)\le0.1\cdot4W$；对 `normal`/`unknown`/$W\le0$ 窗，$\kappa'=\max(500,\lfloor d\rfloor)$ 而**不是** $d$。

*证明要点*：短窗分支 `Math.max(800, Math.min(dflt, windowCap))`，`windowCap=⌊0.1·4W⌋`。当 $W\ge2000$ 时 `windowCap≥800`，$\max$ 不显形，$\kappa'\le$ `windowCap`$\le0.1\cdot4W$；当 $W<2000$ 时 `windowCap<800`，$\max$ 把 800 顶回来，而 $800>0.1\cdot4W$，上界破裂——**这正是测试自己钉住的行为**：`contextProfile.test.js:128-130`「never returns below the 800-char floor」跑 `deriveToolResultCap(1000, 5000)=800`，而 $0.1\cdot4\cdot1000=400$，该断言本身就是「$\kappa'>0.1\cdot4W$」的实例。旧版把它写成无条件上界，与 005.3 自己承认的「地板突破占比上界」自相矛盾。`normal`/`unknown` 分支的 `Math.max(500, …)`（:173）同样只在 $d<500$ 时显形，旧版符号表漏写后误写成「逐字节回退到 $d$」。

**接入点.** `services/contextProfile.js` :: `classifyWindow` / `deriveReserveTokens` / `deriveToolResultCap` / `isShortContext`；常量 `RESERVE_CAP_RATIO=0.3`、`TOOL_RESULT_WINDOW_CHAR_RATIO=0.1`、`CHARS_PER_TOKEN=4`、`DEFAULT_VERY_SHORT_CONTEXT_TOKENS=16384`、`DEFAULT_SHORT_CONTEXT_TOKENS=32768`。下游消费者两处：`domain/memory/compact/index.js:239`（`shouldCompact`，经 `deriveReserveTokens` 钳预留后算 `usage = est/max(1, W-reserve)`，$\ge0.9$ → `now`、$\ge0.7$ → `soon`；这是 `deriveReserveTokens` 的唯一生产调用方）与 `domain/project/projectBlueprint/milestonePlanner.js:106`（`deriveToolResultCap(contextWindow, catalog.thresholds.defaultSliceChars)`）。

---

## 4. 触发点与 UI 倒计时同源 —— 代数反解而非另写常数

**定义.** 路由判据与 UI 触发点（$\hat t$ 记未放大的原始估算）：

$$
\text{不 fits}\iff \tilde R>\lfloor\eta b\rfloor,\qquad \tilde R=\big\lceil\tau\cdot\hat t\big\rceil,\qquad
\theta_{\text{ui}}=\Big\lfloor\frac{\eta b}{\tau}\Big\rfloor .
$$

**命题 005.5（UI 阈值的精确逆解与量化偏差上界）.** 对任意整数 $n$ 有 $\lceil x\rceil>n\iff x>n$，故

$$
\boxed{\ \big\lceil\tau\cdot\hat t\big\rceil>\lfloor\eta b\rfloor
\iff \hat t>\frac{\lfloor\eta b\rfloor}{\tau}\ }
$$

即**精确逆解是 $\lfloor\eta b\rfloor/\tau$，不是 $\eta b/\tau$**。记 $A=\big\lfloor\lfloor\eta b\rfloor/\tau\big\rfloor$（不 fits $\iff \hat t>A$，整数 $\hat t$ 下即 $\hat t\ge A+1$），则

$$
A\ \le\ \theta_{\text{ui}}=\Big\lfloor\frac{\eta b}{\tau}\Big\rfloor\ \le\ A+1\qquad(\tau>1).
$$

*证明要点*：第一行是 $\lceil\cdot\rceil$ 的定义。第二行：由 $\lfloor\eta b\rfloor\le\eta b$ 与 $\lfloor\cdot\rfloor$ 的单调性得 $A\le\theta_{\text{ui}}$；由 $\eta b<\lfloor\eta b\rfloor+1$ 得 $\theta_{\text{ui}}\le\big\lfloor(\lfloor\eta b\rfloor+1)/\tau\big\rfloor\le A+1$（$\tau>1$ 时 $1/\tau<1$）。故 UI 阈值与真实触发点**相差至多 1 个 token 量化格**，且方向为 $\theta_{\text{ui}}\le A+1$，即底栏承诺的触发点**不会晚于**真实首次触发。

*旧版错在哪*：旧版写 $\lceil\tau\hat t\rceil>\lfloor\eta b\rfloor\iff\hat t>\eta b/\tau=0.75b$，并引入一个**未定义的** $\epsilon$（「$\tau x>\eta b-1+\epsilon$」），据此宣称「结构上不可能漂移」。反例（$\eta=0.9,\tau=1.2$）：$b=101\Rightarrow\lfloor\eta b\rfloor=90$，精确逆解 $\hat t>90/1.2=75$（最小整数 76），而 $\eta b/\tau=90.9/1.2=75.75$——取 $\hat t=75.2$ 则 $\lceil1.2\cdot75.2\rceil=91>90$ 为真而 $75.2<75.75$ 为假，旧版等价式破裂。另需注意 $\theta_{\text{ui}}=\lfloor0.75b\rfloor$ 只在默认 $\eta=0.9$ 下成立；$\eta$ 可经 `KHY_CONTEXT_PREEMPTIVE_RATIO` 改，一般式是 $\lfloor\eta b/\tau\rfloor$。
**测试锚点（诚实版）**：`tests/contextScopePlanner.test.js` :: `enforceBudget clamps an external selection within the ceiling & universe` 是同族「精化结果必被钳回同一真源」纪律的验证，**不是**本条同源性质的回归——UI/行为同源在全仓没有直接测试（§10 B-22）。`tests/services/contextMicrocompact.test.js` §T-040 的「编排阈值取 70% 线与 effective window 的较早者」覆盖的是 §2 的编排线，与底栏倒计时是另一条路径。

**命题 005.6（硬地板随预算缩放）.** $\underline b=\min(32768,\lfloor0.15b\rfloor)$；$\tilde R<\underline b$ 时 `routeContextStrategy` 在 :108 直接返回 `fits`，任何压缩都不触发。
*证明要点*：比例型而非绝对值，使小预算不被 32768 的绝对地板淹没；`HARD_FLOOR_TOKENS_DEFAULT`（`contextRouter.js:66-69`）用 `Number.isFinite` 判定使 `KHY_CONTEXT_HARD_FLOOR=0` 合法（原 `Number(...) || 32768` 会把 0 吞成 32768、永远关不掉）。
**测试锚点（更正）**：旧版引 `tests/contextWarningThreshold.test.js`，但该文件测的是 `services/contextWarningThreshold.js` 的 `contextWarningThresholdGuardEnabled` / `guardBandThreshold`（**警告带**守卫），与 `getHardFloor`（**硬地板**）是两个函数、两条链；对该文件 Grep `getHardFloor|HardFloor` 零命中。故 `getHardFloor` **无测试锚点**（§10 B-23）。该文件仍值得引用的部分是它自己的内容：「大窗口 threshold−buffer、小窗口 threshold」「门关/非数 → null」「16k 窗口达到 $0.8\cdot16000=12800$ 才报，不再从 token 0 误报」——这三条属于 `contextWarning` 域，不属本条。

**命题 005.7（四路路由的完整代数刻画）.** 记 $\mathrm{ovf}=\tilde R-\lfloor\eta b\rfloor$、$T_{\text{tool}}=\sum\hat t(\text{tool})$、$\mathrm{red}=\lfloor0.5\,T_{\text{tool}}\rfloor$。`routeContextStrategy` 的五种返回可完整写成

$$
\begin{aligned}
&\texttt{fits} &&\iff \tilde R<\underline b\ \ \lor\ \ \mathrm{ovf}\le0,\\
&\texttt{compact\_only} &&\iff \mathrm{ovf}>0\ \wedge\ T_{\text{tool}}=0,\\
&\texttt{truncate\_tool\_results\_only} &&\iff \mathrm{ovf}>0\ \wedge\ T_{\text{tool}}>0\ \wedge\ \mathrm{red}\ge\mathrm{ovf}+512,\\
&\texttt{compact\_then\_truncate} &&\iff \mathrm{ovf}>0\ \wedge\ T_{\text{tool}}>0\ \wedge\ \mathrm{red}<\mathrm{ovf}+512 .
\end{aligned}
$$

*证明要点*：四行依次对应 :108-110（硬地板）、:115-117（$\mathrm{ovf}\le0$）、:122-124（无工具结果）、:129-131（截断上界够用）、:133（其余）。**一阶最优性论证只对后两行成立**：截断是唯一零模型调用的降载手段，若它的上界 $\mathrm{red}$ 已覆盖溢出加缓冲余量 `TRUNCATION_BUFFER=512`，就无需付出模型摘要的 $\lambda_{\$}$ 与 $\lambda_{\text{time}}$——最便宜的手段够用就不用更贵的。前两行（`fits`、`compact_only`）**没有**代数最优性内容，它们只是判据的分支定义。

*旧版错在哪*：旧版写「$\mathrm{red}\ge\mathrm{ovf}+512\Rightarrow\texttt{truncate\_tool\_results\_only}$，**否则** $\texttt{compact\_then\_truncate}$」。代码在两者之间还有第三路 :122-124 `if (toolResultTokens === 0) return { route: 'compact_only' }`，故无工具结果时「否则」为假；且旧版自称覆盖四路，实际只刻画两路，`fits` 与 `compact_only` 两支无代数表述。
**测试锚点**：`tests/services/contextMicrocompact.test.js` §`compress 微压缩编排（T-039）` 的「微压缩达标 → 不发生模型摘要调用（mock 对拍）」是同一递价原则在更便宜一层上的实证。

**接入点.** `services/contextRouter.js` :: `autoCompactTriggerTokens` / `toolLoopCompactTriggerTokens` / `routeContextStrategy` / `getHardFloor` / `sumToolResultTokens` / `preCompressToolResults`；常量 `SAFETY_MARGIN=1.2`、`PREEMPTIVE_RATIO=0.9`、`SINGLE_RESULT_SHARE=0.5`、`TRUNCATION_BUFFER=512`、`TOOL_LOOP_COMPACT_RATIO=0.7`、`HARD_FLOOR_TOKENS_DEFAULT=32768`。

---

## 5. 四层递价管道 —— 四个各自带本层率度量的编码器

**定义.** 压缩器族 $\mathcal C=\{L_0,L_1,L_2,L_3\}$，按「每 token 省下的代价」从低到高编排：

| 层 | 载体 | 本层率度量 | 失真代理 | 模型调用 |
|---|---|---|---|---|
| $L_0$ 无损空白 | `utils/sourceTextCompressor.js :: compress` | $\text{ratio}=\text{compressedBytes}/\text{originalBytes}$（**字节**比，:61） | $D=0$ | 无 |
| $L_1$ 微压缩 | `services/contextMicrocompact.js` | `savedTokens`（**token** 差） | 白名单工具内容不可再读 | 无 |
| $L_2$ 有损截断 | `services/contextPruner.js` | 保留 $(h+t)/\bar c=3000/4000$（**字符**比） | 中段丢失 | 无 |
| $L_3$ 模型摘要 | `services/contextCompressor.js :: compress` | 旧段 → `<compressed_context>`（**无量化率**） | 高（依赖模型） | 有 |

$L_0$ 的「值得压吗」门：`length≥100` 且命中 `\n\s*\n\s*\n` 或行尾空白（`wouldCompress`，`utils/sourceTextCompressor.js:98-105`）。

**命题 005.8（可证的跨层性质只有代价序；率不可跨层比较）.**

$$
\#\{\text{模型调用}\}_{L_0\ldots L_3}=(0,0,0,1)\ \text{单调不减};\qquad
D\text{ 的粗糙序：} L_0<L_1<L_2<L_3 .
$$

*证明要点*：模型调用次数的单调性是四层载体的事实（前三层无 `callModelFn`，`L_3` 有）；失真序是构造性的（$L_0$ 只改空白不改语义；$L_1$ 用固定占位符替换正文；$L_2$ 保留头尾、丢中段；$L_3$ 全段重写）。

**「沿 $L_0\to L_3$ 码率 $R$ 单调不增」不可陈述，本文删除该命题。** 理由：上表四个率度量**单位互不相同**（字节比 / token 差 / 字符比 / 无），跨层谈单调缺共同单位；且 $L_1$、$L_3$ 两格在旧版表里写的是「内容不可再读」「旧段→`<compressed_context>`」这类文字而非数值。$L_0$ 的 $\text{ratio}$ 可以 $>1$（空白极少时 `compressedBytes/originalBytes` 仍可能为 1，不会更小），所以连「层内单调」都没有可证内容。

**旧版的范畴错误（一并更正）**：旧版称代码中的 `ratio` / `softTrimRatio` / `hardClearRatio` / `efficiency` 「全部是率失真操作特征曲线上的操作点参数」。四者的真实身份是：

| 名字 | 真实身份 | 载体 |
|---|---|---|
| `ratio` | $L_0$ 的**输出**字节比 | `utils/sourceTextCompressor.js:61` |
| `softTrimRatio=0.3` | **输入占用率触发线**（加权字符 $\div$ 字符窗） | `services/contextPruner.js:246-247` |
| `hardClearRatio=0.5` | **输入占用率触发线**（同上，Phase 2 前再判一次） | `services/contextPruner.js:280-281` |
| `efficiency` | **节省比例** $=(T_0-T_1)/T_0$，反抖动判据 | `services/contextCompressor.js:1572` |

把两个触发线与一个节省比例称作 $R(D)$ 曲线上的操作点参数，是**范畴错误**：触发线是输入侧的阈值，节省比例是同一层的输出/输入差，都不是输出码率 $R$。用 $R(D)$ 把四层画成操作特征曲线的框架性提案降级为 §10 C-1。
**未证**：失真 $D$ 在全仓无载体（§10 B-1），故连本层内的 $R$-$D$ 折衷都不可能被现有断言证明。

### 5.1 $L_1$ 微压缩：保守性与幂等

**定义.** 按「发起调用的 assistant 轮次」分组得 $g$ 组，保留组数与最小节省：

$$
k=\min\big(5,\ \max(1,\ g-1)\big),\qquad \text{改判条件：}\ \Delta_{\text{saved}}\ge\underline\Delta=256 .
$$

触发为双轨：token 压力 $\hat t\ge\theta_{\text{trig}}$，或闲时（最后助手完成 $\ge60$ 分钟，`DEFAULT_IDLE_MINUTES=60`）。

**命题 005.9（保守底线）.** 仅剩 1 组时保留全部；$k\ge1$ 恒成立，故绝不清空最后一个可对照的工具上下文。
*证明要点*：$\max(1,g-1)\ge1$ 且 $\min(5,\cdot)$ 不破坏下界；`resolveOptions` 另有 `Math.max(1, ...)` 二次钳制 env 输入。

**命题 005.10（纯度与幂等）.** `applyMicrocompactPlan` 不 mutate 入参；`changed=false` 时返回**同一引用**；已清结果不重清；`estimateTokensFn` / `readContent` / `env` 全部由调用方注入，叶子不碰 `process.env`。
*测试锚点*：`tests/services/contextMicrocompact.test.js` 断言「`below_min_savings` 原样返回」「已清的不重清（幂等）」「`keepRecentGroups` 钳到 ≥1（2 组场景全保留不动）」「孤儿结果自成组，且断链后不再赖给更早的调用轮次」「错误结果默认不清」「媒体结果不清」「白名单外工具不清」。

**接入点.** `services/contextMicrocompact.js` :: `computeMicrocompactPlan` / `applyMicrocompactPlan` / `groupToolResults` / `evaluateTokenPressure` / `evaluateIdleTrigger` / `resolveOptions` / `DEFAULT_CLEARABLE_TOOLS`；编排侧 `services/contextCompressor.js :: _tryMicrocompact`（:477）。

### 5.2 $L_2$ 有损截断：两级触发与不可动集

**定义.** 占用率 $\text{ratio}=\hat t_{\text{weighted}}(s)/\text{charWindow}$，$\text{charWindow}=W\cdot4$；软截断保头 $h=1500$ + 尾 $t=1500$（$\le\bar c=4000$），硬清换占位符。

**命题 005.11（pruner 不可动集）.** system 消息与最后 $\bar a=3$ 个 assistant 轮次永不被裁。
*证明要点*：`_findAssistantCutoff(workingMessages, keepLastAssistants)` 返回第 $\bar a$ 个 assistant 的下标，prunable 索引区间 $[\text{pruneStart},\text{cutoffIndex})$ 不含其后任何消息；`pruneStart` 从首个 user 消息起，头部 system 天然在区间外。
**测试锚点**：`tests/services/contextPruner.test.js`（9 条）断言 `estimateWeightedChars`（ASCII 记 1、CJK 记 2、混合加权正确）、`estimateTokensFromChars`、`takeHead`/`takeTail` 字符预算、`softTrimToolResult` 短内容不裁/长内容保头尾、`pruneContext` 在 soft 阈值以下原样返回。
**已知缺陷（被该测试固化）**：`contextPruner.test.js` 把 CJK 加权限当作正确行为断言，而其分母口径有误——见 §10 B-2。

**接入点.** `services/contextPruner.js` :: `pruneContext` / `softTrimToolResult` / `takeHead` / `takeTail` / `estimateWeightedChars` / `estimateTokensFromChars` / `DEFAULT_SETTINGS`。

### 5.3 $L_3$ 模型摘要：切点选择与保留夹紧

**定义.** 四阶段切点搜索（跳过头部 system → 保留最后 $\alpha=0.3$ → 保留最后 $\kappa_r=2$ 轮完整工具调用 → pin 反向下压）：

$$
\text{targetTokens}=T_0\,(1-\alpha),\qquad
\text{maxSplit}=n-\max\big(2,\ \lceil\alpha n\rceil\big),\qquad
\text{MIN\_COMPRESSION\_FRACTION}=\gamma=0.05 .
$$

**命题 005.12（绝不全压）.** $\text{splitIdx}\le\text{maxSplit}$，故保留侧至少 $\max(2,\lceil0.3n\rceil)$ 条消息；且 $\gamma=0.05$ 保证「不白压」。
*证明要点*：`contextCompressor.js:798` `return Math.max(firstNonSystem, Math.min(splitIdx, maxSplit))` 是显式双向夹紧；`Math.max(rawTarget, firstNonSystem + 1)` 是下界夹紧（至少压一条）。Phase 2 的前向/后向扫描只在 $[\text{firstNonSystem}+1,\text{maxSplit})$ 内寻找干净 user 边界，不突破夹紧。$\gamma$ 的判据在 :1334（`oldTokens/totalTokens < MIN_COMPRESSION_FRACTION` 即跳过）。

**命题 005.13（pin 单调下压）.** `adjustSplitForPins` 从 `splitIdx` 反向扫描，命中工作集提及或错误模式即 `adjusted=i`，故 $\text{adjusted}\le\text{splitIdx}$：错误消息与工作集 pin 消息必落保留侧。
*证明要点*：循环 `for (let i = splitIdx-1; i >= 1; i--)` 单向递减，赋值只在更小下标发生。
**这条命题的性质是「定义在、零调用、零测试」三缺一，本文明确标注其为建模性质而非已实现性质**：对 `src` 全目录 Grep `adjustSplitForPins` 只命中 `contextCompressor.js:2238`（定义）与 :2347（导出），**无任何调用点**；`clueVault.js:17` 亦自证「全仓零调用方」；对 `tests/` 全目录 Grep `adjustSplitForPins|_isWorkingSetMention` **零命中**（§10 B-17）。
**测试锚点（更正）**：旧版把 `tests/contextCompressionAssetPreservation.test.js` 当作「pin 消息必落保留侧」的证明——**它不是**。该文件 11 个 test 分属 describe A（图片落盘 + 字节保真）、B（`snapshots/`、`reports/tool-outputs/` 资产目录）、C（`maybePersistLargeResult` 落会话目录）、D（增量摘要不带 base64）、E-live（`executeTool` 串 sessionId）、隔离有效性，全部是图片/大输出落盘与资产目录回归；对该文件 Grep `clue|pin|workingSet|adjustSplitForPins` 只命中 :346 一句无关注释（「TMP_HOME 本来就在 OS 临时目录里」）。clue 台账的真实回归是 `tests/services/clueVault.test.js` 21 条（含「两轮连续压缩：最初定的规矩仍在台账里」「gate off → 与基线版 compress() 逐字节一致」）。另：`tests/services/contextMicrocompact.test.js` §T-041 断言 `isError` 结果 8000 字符不再被 5000 截断、`is_error`/`exitCode≠0`/`error` 字段同样豁免、超 20K 仍截断、门关逐字节回退——这覆盖的是 `slimForCompression`，与 pin 投影无关。

**接入点.** `services/contextCompressor.js` :: `findCompressSplitPoint`（:719）/ `_retainTrailingToolRounds`（:810）/ `adjustSplitForPins`（:2238）/ `_isWorkingSetMention`（:2134）/ `_isErrorMessage`（:2159）/ `ERROR_PIN_PATTERNS`（:2124）/ `deduplicateToolResults`（:2174）/ `slimForCompression`（:1007）/ `stripBase64`（:1066）/ `buildConversationBridge`（:1093）/ `enforceRoleAlternation`（:2266）/ `_clueVaultDigest`（:144）/ `_clueVaultDigestWithCarry`（:160）/ `_clueLedgerLineCount`（:173）/ `_clueLedgerSection`（:185）；`services/clueVault.js` :: `buildDigest`（:439）/ `buildDigestWithCarry`（:464）/ `renderLedger`（:372）/ `extractClues`（:281）/ `CLUE_LEDGER_TAG` / `CLUE_KINDS` / `PER_KIND_LIMIT`。

**命题 005.14（去冗余的一次近似）.** `deduplicateToolResults` 以前 200 字符为指纹，重复项保留**最后一次**完整出现、旧的换指针。
*未证*：该策略与「较早出现被折叠」可能产生悬空指针（§10 B-8）。

**接入点.** `services/contextCompressor.js :: deduplicateToolResults`。

---

## 6. 反抖动 —— 带滞回的 1-bit 控制器

**定义.** 状态 $(z_t,\ n_t)$，$z_t\in\{0,1\}$ 为「是否允许本轮自动压缩」，$n_t$ 为连续低效计数：

$$
z_t=0\iff (t-t_{\text{last}}<\Delta t_c)\ \vee\ (n_{t-1}\ge N),
\qquad
e=\frac{T_0-T_1}{T_0},\qquad
n_t=\big(e<\underline e\ ?\ n_{t-1}+1\ :\ 0\big).
$$

常量：$\Delta t_c=30000$ ms、$\underline e=0.1$、$N=2$（三者均为字面常量，无 env 门，见 §11 反例）。

**命题 005.15（冷却期不动作）.** 非 `force` 且非恢复临界强压时，距上次压缩 $<\Delta t_c$ 必跳过。
*证明要点*：`compress` 的 :1189 直接比较；`T-043` 的 `_resumeForce`（:1184，判定在 `_resumeCriticalForceActive` :432）是唯一旁路，且它自身由 `_resumeCriticalForceActive` 单独判定。

**命题 005.16（$N$ 连击暂停且计数归零）.** $n_{t-1}\ge N$ 时本轮跳过并把 $n$ 置 0，故下一轮必再试一次。
*证明要点*：:1201-1203 显式 `_consecutiveLowEff = 0`。**这是滞回控制器缺少「退出条件」的签名**——若低效是结构性的（会话本无可压），系统进入「暂停→试→低效→暂停」的极限环，每两轮消耗一次模型调用 + 一条 degrade 通知。§10 B-5 登记为缺口，本文**不**把它写成已证明的稳定性性质。

**接入点.** `services/contextCompressor.js` :: `compress`（:1145 起，:1186-1216 入口门、:1568-1592 状态更新）、`resetAntiJitter`（:1943）、常量 `COMPRESSION_COOLDOWN_MS` / `LOW_EFFICIENCY_THRESHOLD` / `MAX_CONSECUTIVE_LOW_EFF`；透明度层 `services/compactionUiPort.js` :: `emitCompactionResult` / `signalCompactingStart` / `signalCompactingDone` / `emitCompactionNotice`。

**cycle boundary.** `CYCLE_THRESHOLD_TOKENS = 192000`（env `KHY_CYCLE_THRESHOLD_TOKENS`，:2004），携带预算 `CARRY_FORWARD_BUDGET_TOKENS = 4000`（$\approx4000\times4=16000$ 字符，:2009/2048）。三层携带：自动保留（system/workspace/todos/working set）→ 模型策划简报（$\le$ 预算）→ 全量归档 JSONL。**该阈值与模型窗口无关**，见 §10 B-6。

---

## 7. 读取侧 —— 模集函数上的贪心背包

**定义.** 候选宇宙 $\mathcal U$，集函数 $f(S)=\sum_{u\in S}\sigma(u)$ 为**加权加法分数**（代码 :101 `sumScore += score`，是**模**函数而非真次模）；贪心在 $\sigma$ 降序排列下逐项加入，四道停止线（前三道均以「已选数 $\ge$ `minFiles=1`」为前提，`maxBytes` 另要求 `size>0`）：

$$
\text{stop}\iff
\underbrace{|S|\ge 8}_{\text{maxFiles}}
\ \vee\ \underbrace{\text{usedBytes}+\text{size}>256\,\text{KiB}}_{\text{maxBytes}}
\ \vee\ \underbrace{\sigma(u_{i+1})<0.18\,\sigma_{\max}}_{\text{marginalFloor}}
\ \vee\ \underbrace{c(\Sigma)\ge0.85}_{\text{satisfiedConfidence}},
\qquad c(\Sigma)=1-e^{-\Sigma/18}.
$$

退出值恒为五种之一：`budget_full` / `diminishing_returns` / `confidence_satisfied` / `exhausted` / `no_candidates`。

**命题 005.17（排序是全序）.** $\sigma\downarrow\ \|\ \text{path.length}\uparrow\ \|\ \text{localeCompare}$ 是 $\mathcal U$ 上的全序，故 `rankCandidates` 输出确定性、可复现。
*证明要点*：三级 tie-break 中末级 `localeCompare`（`scopeRanker.js:192`）在相同字符串上恒返回 0 ⇒ 稳定。
**测试锚点**：`tests/contextScopePlanner.test.js` :: `exact symbol hit ranks above filename-only match`（$w_{\text{aiSymbol}}=10>w_{\text{filenameId}}=6$ 的全序性）、`partial symbol match maps a base identifier to its longer .ai symbol`、`directory + extension hints add to score, recentFiles boosts`。

**命题 005.18（模目标下贪心精确最优；提前停止无任何保证）.**

**(a)** 若目标就是 $f(S)=\sum_{u\in S}\sigma(u)$、约束只有 $|S|\le\text{maxFiles}$，则按 $\sigma$ 降序取前 `maxFiles` 项即**精确最优**。模函数下 NWF 界 $f(S_g)\ge(1-1/e)f(S^\*)$ 退化为等式，$(1-1/e)$ 虽然不假但**完全空洞**（$1-1/e<1$，等式比它强）。

**(b)** 实现的算法在到达 `maxFiles` 之前就因 `marginalFloor`（:94）与 `satisfiedConfidence`（:107）提前 `break`。NWF 定理的前提是「贪心一路跑到约束收紧」，对**实现的算法**不成立，故任何近似保证均不可主张。

**(c)** 「$\Delta f/\Delta R$」中的 $\Delta R$ **无定义**：目标函数里没有每文件代价，`size` 只是 :87 的硬字节上限，不是资源的边际。边际下限的正确表述是**下一位候选的绝对分数下限** $\sigma(u_{i+1})<\underline\mu\cdot\sigma_{\max}$（$\underline\mu=0.18$），它是一阶最优性条件的**离散替代物**，不是该条件的推论。

*旧版错在哪*：旧版标题写「贪心 + 边际下限的 $(1-1/e)$ 保证」，并把边际下限说成「$\Delta f/\Delta R<\mu\cdot\sigma_{\max}$ 即停」。三条全错：对象错（$f$ 是模函数不是真次模，NWF 用错对象）、前提错（提前 break 使定理前提不成立）、量错（$\Delta R$ 不存在）。本条改为只陈述可证的部分，其余降级为 §10 B-4 / C-2。

**命题 005.19（恒返 stopReason；模型精化无法越界）.** `applyBudget` 对空输入返 `no_candidates`，对非空输入必返五种之一；`enforceBudget(candidates, chosenPaths, budget)` 的输出 $\subseteq$ `candidates` 且 $|{\cdot}|\le\text{maxFiles}$。
*证明要点*：`byPath` Map（:135）把 `chosenPaths` 限制在 `universe` 内，`if (out.length >= maxFiles) break`（:144-146）硬截断。
**测试锚点**：`tests/contextScopePlanner.test.js` :: `hard ceiling caps file count`、`diminishing returns stops before the ceiling`、`confidence satisfied stops early on a strong hit`、`always emits a stopReason; empty → no_candidates`、`enforceBudget clamps an external selection within the ceiling & universe`、`model planner failure falls back to deterministic floor`。

**命题 005.20（饱和函数族一致）.** $c(\Sigma)=1-e^{-\Sigma/18}$ 与 `entropyAssessor.assess` 的 $\mathrm{sat}(x,k)=1-e^{-x/k}$ 属同一饱和族：强命中快速趋 1、弱散点不饱和。
*证明要点*：$\Sigma$ 是多个正权重之和，$e^{-\Sigma/18}$ 随 $\Sigma$ 指数衰减。
**未配平**：尺度 18 与权重表（最大 10、典型命中 2–3 个 → $\Sigma\approx6$ → $c\approx0.28$）之间没有做过标定，实际能否一步冲到 0.85 取决于命中数；见 §10 B-15。
**良构性警告**：$\mathrm{sat}$ 在代码里**没有下钳**（`entropyAssessor.js:79` 就是 `1 - Math.exp(-x/k)`），而 :83 传的是 `sat(sentences - 1, 2)`——0 句时 $1-e^{0.5}=-0.6487<0$，`assess('')` 实测 $=0.16\times(-0.6487)=-0.1038$。故 §1 的 $H(x)=\min(1,\sum\alpha_j\mathrm{sat}(x_j,k_j))$ **不是** $[0,1]$ 上的良构加权平均，负参数问题见 §10 B-18。

**接入点.** `services/domain/session/contextScope/scopeRanker.js` :: `rankCandidates` / `WEIGHTS` / `PARTIAL_MIN_LEN=5`；`services/domain/session/contextScope/budgetController.js` :: `applyBudget` / `enforceBudget` / `_confidence` / `DEFAULTS`；门面 `services/domain/session/contextScope/index.js` :: `planScope` / `MODEL_TIMEOUT_MS=4000` / `_normaliseChosen`；`services/domain/session/contextScope/taskSignalExtractor.js` :: `extractSignals`；`services/domain/session/contextScope/aiMapIndex.js` :: `buildIndex`；`services/domain/session/contextScope/searchPlanBuilder.js` :: `buildSearchPlan`（后三个仅从调用点确认存在，未读本体）。

---

## 8. 观测层 —— 占用率纯函数与网格量化

**定义.**

$$
q=\min\Big(100,\ \mathrm{round}\big(\tfrac{\text{used}}{W}\cdot100\big)\Big),\qquad
r=\max(0,\ W-\text{used}),\qquad
\text{status}=\begin{cases}\texttt{critical}&q\ge\texttt{critPct}\\ \texttt{warning}&q\ge\texttt{warnPct}\\ \text{else}& \texttt{healthy}\end{cases}
$$

（`ctxWindowStats.js:81` 的 else 分支返回字面量 `'healthy'`，**不是** `'ok'`；`critPct` 被 :76 `Math.max(warnPct, …)` 强制不低于 `warnPct`。）

$$
\text{exact}_i=\tfrac{\text{tokens}_i}{W}\cdot 100,\qquad
\text{count}_i=\begin{cases}\mathrm{round}(\text{exact}_i)&\text{Free space}\\ \max\big(1,\mathrm{round}(\text{exact}_i)\big)&\text{其余}\end{cases}
\qquad
\text{fullness}_{\text{末格}}=\mathrm{frac}(\text{exact}_i)>0\ ?\ \mathrm{frac}(\text{exact}_i)\ :\ 1.0,\qquad
\text{字形阈值}=0.7 .
$$

**命题 005.21（钳位与零 IO）.** `computeContextStats` 不抛（除已知缺陷）、`limit` 来源必标注 `adapter` / `env-fallback`、`used>limit` 时 $q=100, r=0$。
**测试锚点**：`tests/services/context/ctxWindowStats.test.js` **13 例**（旧版写 14 有误）：适配器真值优先、env 回退、无 env 回退 128000、百分比与余量、超限截顶、`healthy`/`warning`/`critical` 三级、阈值 env 覆盖、crit 被夹到 ≥warn、会话累计透传、负/非有限/缺字段归零、空入参不抛。**其中没有一条字面标记 `KNOWN-DEFECT`**——§10 B-9 的两条缺陷是被测试**固化为当前行为**的（:69 断言 crit≥warn、:93 只传 `undefined` 不传 `null`），不是测试自己宣布的已知缺陷标签。

**命题 005.22（网格展示量的构造恒等式与截断损失）.** 设各类按 `cats` 次序展开、遇 `squares.length < total` 即停，则实际展示的方块多重集满足

$$
\#\{\text{类别方块}\}=\min\!\Big(\textstyle\sum_i \text{count}_i,\ \text{total}\Big),\qquad
\#\{\text{Free space}\}=\max\Big(0,\ \text{total}-\textstyle\sum_i \text{count}_i\Big),
$$

从而「类别方块 + Free space $=\text{total}=\text{width}\times\text{height}=100$」。

*证明要点*：:231 的 `for (let k = 0; k < count && squares.length < total; k++)` 是**构造性截断**，:248-250 的 `while (squares.length < total)` 是**构造性补齐**；两者合起来使总数恒等于 `total`。**这是构造强制的同义反复，不是被证明的量化性质**——旧版把它立成「网格量化守恒」命题是装饰性的。

真正有内容而旧版完全没覆盖的两点：
- **舍入偏差被静默吸收**：$\sum_i\text{count}_i$ 与 $100$ 的差没有任何断言检查；偏差靠 Free space 补齐或尾部截断吞掉，方向上不可预期。
- **超限时被丢的是「次序在后的类别」，不区分重要性**：截断只按 `cats` 的数组顺序（:222 的 `for (const cat of cats)`），`reserved` / `free` 标记（:242-243）不参与优先级；被丢的是哪一类完全由调用方传参顺序决定。
这两点移入 §10 B-24。

**接入点.** `services/domain/session/context/ctxWindowStats.js` :: `computeContextStats`（:69）；`services/domain/session/context/contextBreakdown.js` :: `analyzeContextBreakdown`（:113）/ `buildContextGrid`（:210）/ `renderContextBreakdownLines`（:289）/ `_squareGlyph`（:264）；`constants/contextWindowDefaults.js` :: `UNKNOWN_MODEL_CONTEXT_WINDOW=128000`（:22）/ `LARGE_FAMILY_CONTEXT_WINDOW=200000`（:25）/ `MAX_PLAUSIBLE_CONTEXT_WINDOW=1048576`（:28）/ `resolveFallbackWindow`（:44，注释理由：「宁可写小不可写大」）。

---

## 9. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [DESIGN-ARCH-002] §1：

$$
g(s,a,s')=\lambda_{\text{time}}\Delta t+\lambda_{\text{tok}}\Delta\text{tok}+\lambda_{\$}\Delta\$+\lambda_{\text{risk}}\mathrm{Risk}+\lambda_{\text{irrev}}\mathrm{Irrev}.
$$

本域把 $g$ 的**两个资源分量做实、一个约束做实、终势留空**：

| 角色 | 本域局部度量 | 载体 |
|---|---|---|
| $J$ 的分量 $\lambda_{\text{tok}}\Delta\text{tok}$ | 压缩释放量 $\Delta\text{tok}=T_0-T_1$、微压缩 `savedTokens`、`freedTokens` | `compress`（:1568）、`computeMicrocompactPlan` |
| $J$ 的分量 $\lambda_{\$}\Delta\$$ | 模型摘要调用次数：$L_0/L_1/L_2$ 为 0，$L_3$ 为 1（`callModelFn`） | `_tryMicrocompact` 的 mock 对拍 |
| $J$ 的分量 $\lambda_{\text{time}}\Delta t$ | 冷却 $\Delta t_c=30000$ ms、`MODEL_TIMEOUT_MS=4000`、cycle boundary 归档 IO | `COMPRESSION_COOLDOWN_MS`、`planScope` |
| $J$ 的**约束**（非分量） | 容量约束 $R(c)\le\rho(W)$、`fits` 判据、保留投影 $\Pi_{\mathcal P}$（pin / clue 台账）、`maxFiles=8` / `maxBytes=256KiB` | `computeEffectiveWindowTokens`、`routeContextStrategy`、`adjustSplitForPins`（**零调用**）、`clueVault`、`enforceBudget` |
| $J$ 的**终势 $\Phi$** | 「压缩后这个任务还能不能完成」——对应 B5 保留清单四类（已改文件完整路径 / 失败测试及堆栈 / 剩余步骤 / 已跑守卫结论） | 机制载体是 `clueVault` 的确定性台账（`_clueVaultDigest` / `buildDigest`），但**没有任何一处把「任务完成度」折成标量** |

**统一性论断（精确版）.** 本域只优化了 $J$ 的资源分量与硬约束，$\Phi$ 仅有**定性**载体（clue 台账行数 `clueCount`），没有**定量**载体。这与 §10 的失真缺口是同一件事的两面：$D$ 不存在，$\Phi$ 就无法被折进 $J$。

---

## 10. 未建模项与缺口台账

### A 档：已实现且有性质证明

- `resolveCompactTriggerTokens` 的 $\min(\theta W,\rho)$ 结构（命题 005.1）——测试逐点覆盖（128K 窗口下比例线占先、env 覆盖、退化路径、门关、64K 前移）。
- `deriveReserveTokens` / `deriveToolResultCap` 的钳制区间（命题 005.3/005.4）——`contextProfile.test.js` + `compactShouldCompactReserve.test.js`。
- `budgetController.applyBudget` 的五种 `stopReason` 与 `enforceBudget` 的宇宙/上限钳制（命题 005.19）——`contextScopePlanner.test.js` 6 条直接对应。
- `computeContextStats` 的钳位与来源标注（命题 005.21）——`ctxWindowStats.test.js` 11 条正向 + 2 条固化缺陷行为。
- `contextPruner` 的不可动集与软截断头尾行为（命题 005.11）——`contextPruner.test.js` 9 条。
- `contextMicrocompact` 的分组/保守/幂等/双触发（命题 005.9/005.10）——`contextMicrocompact.test.js` 31 条。
- `clueVault` 的确定性/幂等/回流/门控回退（非 pin 投影）——`clueVault.test.js` 21 条。

### B 档：已实现但性质未证明

- **B-1 失真 $D$ 不存在。** 全仓效率指标 $e=(T_0-T_1)/T_0$ 是**率**不是失真；$R(D)$ 曲线上的 $D$ 无载体。唯一间接样本计数是 `clueCount = _clueLedgerLineCount(digest)`，且它只数「保留了多少」不数「丢了多少」。
- **B-2 CJK 估 token 三处口径不一致，且 pruner 分母用错单位。** `contextPruner` 注释写「CJK ≈ 2 tokens vs ASCII ≈ 0.25 tokens」，但代码是 `weightedChars`（CJK 记 2，:21/:62）再 `÷4` → CJK 实际按 0.5 token/char，与注释差 4 倍；更严重的是 :246 `ratio = totalChars / charWindow` 把**加权字符**除以**未加权字符窗口**（`contextWindowTokens * 4`），纯中文会话的 ratio 被系统性放大约 2 倍（本该 30% 触发、实际 15% 就触发）。`utils/sourceTextCompressor.js :: estimateTokens` 是第三种口径（CJK 1 token/char + 非 CJK /4），`simpleTokenEstimate` 完全不分 CJK。同一段文本在三个估算器下有三个大小。
- **B-3 `compressContext` 不校验结果 ≤ `maxTokens`。** `services/compression/index.js :: compressContext`（:51-70）按 `ratio = maxTokens/totalTokens` 给每条消息同一个 ratio 抽句子，抽完直接返回；句子不等长，均匀标量量化没有总量保证。同文件 `compressText`（:9-48）的整数权重（首句 +3、末句 +2、中等长度 +1、关键词 +2 each）无推导、无校准，且 `services/compression/` 下无任何 `*.test.js`。**该目录不是 re-export shim，是与四层管道并列的独立模块**（见开头勘察口径）。
- **B-4 无次模性 / 近似保证的论证或测试。** §7 的 $(1-1/e)$ 已按命题 005.18 降级；实现的提前停止算法没有任何近似保证。
- **B-5 反抖动无不振荡证明。** 命题 005.16 的极限环未消除。
- **B-6 `CYCLE_THRESHOLD_TOKENS=192000` 与模型窗口无关。** 128k 窗口上永远不可能触发（:2036 `totalTokens < CYCLE_THRESHOLD_TOKENS` 恒真）；1Mi 窗口上 18% 占用即触发。旁边就有 `contextProfile` / `constants/contextWindowDefaults.js` 一整套窗口推导机制却没接上。
- **B-7 两个死常量且互相矛盾（计数已更正）。** `contextPruner.IMAGE_CHAR_ESTIMATE=8000` 与 `contextCompressor.IMAGE_DATA_ESTIMATE_CHARS=6400`。实测命中：前者 3 处（`contextPruner.js:15` 文档注释、:22 定义、:342 导出），后者 3 处（`contextCompressor.js:28` 文档注释、:47 定义、:2353 导出）。**结论「无内部使用」仍成立**（定义之外只有导出），但旧版「各只有两处命中」的计数是错的。
- **B-8 `deduplicateToolResults` 指纹宽度 200 字符。** 前 200 相同、后续不同会被误判重复；且保留**最后一次**，若较晚那次落在被折叠的旧段，指针指向即将被摘要掉的内容（未追到运行时数据，属未验证）。
- **B-9 `ctxWindowStats` 两个被测试固化的缺陷行为（无 KNOWN-DEFECT 字面标记）。** ① :76 `critPct` 被 `Math.max(warnPct, …)` 强制不低于 `warnPct`，env 想设 crit<warn 无效（`ctxWindowStats.test.js:69` 把该行为断言为正确）；② `computeContextStats(null)` 抛 TypeError（:70 `_nonNegInt(input.used)`，默认参数 `input = {}` 不兜 `null`），违反文件头「绝不抛」契约，而 :93 的「空入参不抛」只传 `undefined`、覆盖不到 `null`。
- **B-10 `domain/memory/compact` 两套量纲并存。** 跳过阈值是**消息条数**（`<20` 不压、`microCompact` 需 ≥ `windowSize+5`），而 `shouldCompact` 用 token。
- **B-11 `minPrunableToolChars=50000` 的单位语义可疑。** 它与加权字符比较（:290 `prunableChars < settings.minPrunableToolChars`），但名字和语义都像 token；50000 加权字符 ≈ 12500 token，与 0.5 触发线的关系未论证。
- **B-12 无测试断言 T-040 代数不变量的边界。** 命题 005.2 的 $W\ge113334$ 没有 property 测试；改 `COMPACT_BUFFER_TOKENS_DEFAULT` 或 `COMPACT_OUTPUT_RESERVE_CAP` 时该不变量会静默破裂。
- **B-13 无测试断言输出真的落回预算内。** `compressContext` / `pruneContext` 的现有断言全是「短内容不动」「阈值以下原样返回」这类边界，缺「压完必须 ≤ maxTokens」的事后不变量。
- **B-14 一次压缩结束后总量是否 ≤ 触发线，未验证。** `contextCompressor.js` 的 `compress()` 主体（:1145–1664）与 `_incrementalUpdate`（:1665–1936）本轮未全量读。
- **B-15 `budgetController` 三个魔数无测量依据。** `marginalFloorRatio=0.18`、`satisfiedConfidence=0.85`、`confidenceScale=18` 与 `maxFiles=8` / `maxBytes=256KiB` 均无标定；尺度 18 与权重表之间未配平。
- **B-16 `toolUseLoopCore` 走 `autoCompactTriggerTokens(budget)=budget×0.75` 这句是二手引用。** 来自 `contextCompressor.js:338` 注释，未一手确认（`toolUseLoopCore.js` 10,799 行，仓规禁止整读）。
- **B-17 保留投影 $\Pi_{\mathcal P}$ 未接线（本次新增，原 §0 boxed 公式的支柱缺口）。** `adjustSplitForPins`（`contextCompressor.js:2238`）**全仓零调用方**——对 `src` 全目录 Grep 只命中定义处 :2238 与导出处 :2347，`clueVault.js:17` 亦自证「全仓零调用方」；对 `tests/` 全目录 Grep `adjustSplitForPins|_isWorkingSetMention` 零命中，pin 投影性质**零测试覆盖**。`clueVault` 自身停在 S1 观察者阶段（`KHY_CLUE_VAULT_STAGE='S1'`，`clueVault.js:87`），ROLLOUT 段明文「不调 splitIndex、不消费 `adjustSplitForPins`、不改任何既有字段」（:43-44），S2 才允许把判据接进压缩决策、S3 才允许 pin 强制，「均须人工裁决」。故 §0 的 $\Pi_{\mathcal P}(c)=c$ 是建模目标，不是现状。
- **B-18 `entropyAssessor` 的 $\mathrm{sat}$ 无下钳，$H$ 不是良构加权平均（本次新增）。** `entropyAssessor.js:79` `const sat = (x, k) => 1 - Math.exp(-x / k)`，而 :83 传 `sat(sentences - 1, 2)`；0 句时 $1-e^{0.5}=-0.6487<0$，实测 `assess('') = 0.16 × (-0.6487) = -0.1038`。该缺陷登记在同目录 `khy.module.json` 的 B31-F5；本文 §1/§7 引用 $H$ 与 $\mathrm{sat}$ 时只作**同族饱和函数的类比锚点**，不构成本域主链。
- **B-19 压缩产物从不代回 `fits` 复核（本次新增）。** `routeContextStrategy`（`contextRouter.js:101-134`）只在未压缩的 `messages`/`systemPrompt`/`userPrompt` 上算 `totalTokens` 并判 overflow；全链没有任何一处把压缩产物 $c$ 代回 `fits(c,W)`。这与 B-13 是同一缺口的两面：没有事后不变量，也没有事后校验。
- **B-20 命题 005.2 的 $113334$ 无 property 测试（由 B-12 拆分细化）。** `contextMicrocompact.test.js` §T-040 只逐点断言 128K 落在比例线占先区。
- **B-21 `deriveReserveTokens` 的 $q<512$ 支无覆盖（本次新增）。** 命题 005.3 (i) 的逆否（$q<512\Rightarrow\mathrm{res}'<512$）实测成立（`deriveReserveTokens(8000,100)=256`、`deriveReserveTokens(8000,300)=300`），但 `contextProfile.test.js:114-116` 只跑 `deriveReserveTokens(1000, 4096)`。生产侧唯一调用方 `domain/memory/compact/index.js:239` 默认传 4096，故是潜伏而非现网故障。
- **B-22 UI/行为同源无直接测试（本次新增）。** 命题 005.5 的量化偏差上界（$\le1$ 个 token）与 $\theta_{\text{ui}}=\lfloor\eta b/\tau\rfloor$ 的反解关系，全仓没有 property 测试；`KHY_CONTEXT_PREEMPTIVE_RATIO` 一改，$\theta_{\text{ui}}=\lfloor0.75b\rfloor$ 这个具体数值即失效，也没有测试会红。
- **B-23 `getHardFloor` 无测试锚点（本次新增）。** 命题 005.6 旧版引的 `tests/contextWarningThreshold.test.js` 测的是 `services/contextWarningThreshold.js` 的 `contextWarningThresholdGuardEnabled` / `guardBandThreshold`（警告带守卫），与 `getHardFloor`（硬地板）是两个函数、两条链；对该文件 Grep `getHardFloor|HardFloor` 零命中。
- **B-24 网格量化无舍入偏差/丢弃优先级断言（本次新增）。** 命题 005.22 已把旧版的「守恒」同义反复替换为构造恒等式；$\sum_i\text{count}_i$ 与 100 的偏差、以及超限时按 `cats` 次序被静默丢弃的是哪些类别，全仓无断言。
- **B-25 `deriveReserveTokens` / `deriveToolResultCap` 的 env 缺位（本次新增）。** `RESERVE_CAP_RATIO=0.3`、`TOOL_RESULT_WINDOW_CHAR_RATIO=0.1`、以及 `res'` 的 512 地板与 `κ'` 的 800 地板、256/500 内层钳位，全部是字面常量、无 env 逃逸口；§11 的 env 清单里没有对应名字（对比 `KHY_SHORT_CONTEXT_TOKENS` / `KHY_VERY_SHORT_CONTEXT_TOKENS` 有）。

### C 档：仅是提案（不得当作事实）

- **C-1 用 $R(D)$ 把四层画成操作特征曲线。** 框架性提案；四层率度量单位互不相同（命题 005.8 已证不可跨层比较），$D$ 无载体前不可实施。
- **C-2 把 `budgetController` 写成次模覆盖问题并证明 $(1-1/e)$。** 提案；$f$ 实为模函数（命题 005.18a），且实现提前停止（005.18b）。
- **C-3 把 `clueVault` 保留清单定义为信息瓶颈里的充分统计量。** 提案；当前停在 S1 观察者（B-17）。
- **C-4 把 30s 冷却 + 低效暂停建模为带滞回的 1-bit 控制器并给出不振荡条件。** 提案；§6 只给出了当前实现的**状态机**，没给出稳定性条件。
- **C-5 任务书提到的三个相邻编号不属本域。** `[DESIGN-ARCH-029]`（有限窗口降级与强制兜底，budget-floor 10% / `MAX_FALLBACK_DEPTH=3` / `MAX_RETRY_PER_PLAN=1`）确属本域且已实现于 `domain/security/resilience/`，但其设计文档 §5「接入方式」本轮未读，**是否被主压缩链调用未确认**；`[DESIGN-ARCH-062]`（后台常驻与按需加载生命周期，`serviceLifecyclePolicy.js`）与 `[DESIGN-ARCH-036]`（万物结构化熔炉，默认关闭、`KHY_STRUCTURED_FURNACE=1` 开启）与上下文压缩**相邻但不同域**，不得当作本域已实现功能。`entropyAssessor.assess` 与 `anomalyHandler.adjudicate` 在本文中只作为「同族饱和函数」与「拒损降级置信地板」的**类比锚点**出现，不构成本域主链。

---

## 11. 零硬编码原则

本域所有阈值、权重、比例、时间片、字符上限全部经 **env + 命名常量默认值**两层，且默认值与旧行为逐点等价：

- **env 旋钮**：`KHY_COMPACT_OUTPUT_RESERVE`、`KHY_COMPACT_BUFFER_TOKENS`、`KHY_COMPACT_EFFECTIVE_WINDOW`、`KHY_COMPACT_KEEP_ERROR_RESULTS`、`KHY_COMPACT_RESUME_CRITICAL_FORCE`（`contextCompressor.js:418`）、`KHY_CYCLE_THRESHOLD_TOKENS`、`KHY_MICROCOMPACT_KEEP_GROUPS`、`KHY_MICROCOMPACT_MIN_SAVINGS`、`KHY_MICROCOMPACT_CLEAR_ERRORS`、`KHY_MICROCOMPACT_IDLE_MINUTES`、`KHY_CONTEXT_MICROCOMPACT`、`KHY_CONTEXT_HARD_FLOOR`、`KHY_CONTEXT_PREEMPTIVE_RATIO`（`contextRouter.js:52`）、`KHY_CONTEXT_WINDOW`、`KHY_SHORT_CONTEXT_TOKENS`、`KHY_VERY_SHORT_CONTEXT_TOKENS`、`KHY_CTX_WARN_PCT`、`KHY_CTX_CRIT_PCT`、`KHY_CONTEXT_WARNING_THRESHOLD_GUARD`、`KHY_CLUE_VAULT`、`KHY_CLUE_VAULT_STAGE`。
- **读取纪律**：`_envInt(name, fallback, {min})`（`contextCompressor.js:299`）对非有限 / 越界值回退默认；`HARD_FLOOR_TOKENS_DEFAULT`（`contextRouter.js:66-69`）用 `Number.isFinite` 判定使 `0` 合法（原 `Number(...) || 32768` 会把 0 吞掉、永远关不掉）。
- **纯度纪律**：`contextMicrocompact` 与 `ctxWindowStats` 的 env 由调用方注入，叶子不碰 `process.env`，从而可在测试中逐点对拍。
- **逐字节回退（每条都落到具体文件与行号）**：

| 编号 | 门 | 关时断言 | 所在文件 |
|---|---|---|---|
| T-039 | `KHY_CONTEXT_MICROCOMPACT` | 「逐字节回退今日行为（直接走模型摘要）」 | `tests/services/contextMicrocompact.test.js:588` |
| T-040 | `KHY_COMPACT_EFFECTIVE_WINDOW` | 「→ null → 70% 比例路径」 | `tests/services/contextMicrocompact.test.js:428` |
| T-041 | `KHY_COMPACT_KEEP_ERROR_RESULTS` | 「→ 恢复 5000 一刀切（逐字节回退）」 | `tests/services/contextMicrocompact.test.js:510` |
| T-043 | `KHY_COMPACT_RESUME_CRITICAL_FORCE` | 「门控关 + 超线 → 逐字节回退今日顺延跳过」 | `tests/contextCompressor.resumeCriticalForce.test.js:96` |
| A5 | **无门** | 无从谈「门关时的 byte-revert 断言」 | — |

  旧版把 T-043 归到 `contextMicrocompact.test.js`（对该文件 Grep `T-043` = 零命中），又把 A5 与四个有门的编号并列——两处都不成立。A5 之所以无门：对 `contextCompressor.js` Grep `LOW_EFFICIENCY_THRESHOLD|MAX_CONSECUTIVE_LOW_EFF`，命中只有 :75/:76 两行常量定义与 :1201/:1206/:1209/:1573/:1579/:1582/:1584/:1591/:2356/:2357 的使用与导出，**没有任何 `_envInt` 读取**，§11 的 env 清单里也没有对应名字。
- **反例（违反本条的在册项）**：① `LOW_EFFICIENCY_THRESHOLD=0.1` / `MAX_CONSECUTIVE_LOW_EFF=2` / `COMPRESSION_COOLDOWN_MS=30000` 三个反抖动常数无 env 门（A5 无 byte-revert 断言的根因）；② `CYCLE_THRESHOLD_TOKENS=192000` 虽可经 env 改，但它是**与模型窗口无关的绝对常数**（B-6）；③ `services/compression/index.js` 的句子权重是硬编码整数且无 env、无测试（B-3）；④ `contextProfile` 的 512/800 地板与 0.3/0.1 两个比例无 env 逃逸口（B-25）。
