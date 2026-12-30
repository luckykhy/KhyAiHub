<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-004 | 阶段: 设计 -->
# [DESIGN-MATH-004] 记忆引擎与意图精准裁决 — 数学建模与实现映射

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明了哪条性质、性质对应哪段代码」。不讲动机，不复述背景。
> 所有命题编号为 `004.x`；代码锚点以 `core/runtime/node/backend/src/services/` 为根，
> 测试锚点以 `core/runtime/node/backend/` 为根。统一目标 $J$ 沿用
> [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。

本域在数学上是**三件东西的复合**，且三件都已部分成形：

1. **双度量点集上的凸组合核检索器** —— 记忆库 $\mathcal M$ 同时活在词法空间（集合相似度）
   与语义空间（球面余弦）两种度量下；召回被写成两个 top-$k$ 池的**并集**上的一个凸组合。
2. **指数生存族 + 阈值图上的贪心代表选择** —— 保留层把半衰期参数化（`permanent` $\Rightarrow$
   生存函数恒 $1$），蒸馏在 Jaccard 阈值上建近重复图并保留 value 最高者。
3. **有界理性的信息获取策略 + 带硬约束的线性判别门** —— `contextScope` 的满意度停止是
   satisficing 的确定化形式；意图裁决是线性评分经分段常量路由到三沙箱，
   `NO_VERB_CAP` 是先验硬上限。

---

## 0. 一页纸总览

本域的全局问题不是「最大化相关性」，而是**在预算与安全约束下，用最小读取量把下游决策的
不确定性压到可行动水平**。但必须说清楚：**这个全局问题在本代码里没有被写成一个优化问题**，
它是三个各自有良构目标的**串行阶段**：

$$
\boxed{\;
\big(\mathcal P(q),\,S^\*,\,\sigma^\*\big)=\Big(
\underbrace{\mathcal P_\text{lex}(q)\cup\mathcal P_\text{sem}(q)}_{\text{阶段 1：双度量并集池}},\quad
\underbrace{\mathrm{AcceptGreedy}_{\mathrm{sc}}\big(\mathcal F,\,N_{\max},\,B_{\max},\,\alpha,\,\theta\big)}_{\text{阶段 2：顺序接受 + 首个满足即停}},\quad
\underbrace{\mathrm{band}\circ\mathrm{round}_2\circ\mathrm{clamp}_{[0,1]}\circ\mathrm{lin}_{W}}_{\text{阶段 3：线性评分 + 硬上限 + 分段路由}}
\Big)
\;}
$$

三个阶段的**输入互不为参数**：阶段 1 的打分对象是记忆 $\mathcal M$ 与查询词法/语义表示，
阶段 2 的打分对象是候选文件 $\mathcal F$ 与任务信号，阶段 3 的特征来自**当前用户消息**。
因此不存在联合最优解 $(S^\*,q^\*,\sigma^\*)$，也不存在跨阶段权衡 —— 这正是在 §8 C 档登记的
缺口（见 C 档第 12 条）。三条硬约束分别对应 `budgetController` 的字节/条数天花板、
`NO_VERB_CAP`/`BAND_EDGES` 的决策门、以及「无显式确认不放行」的二段确认约束。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 混合召回 | 双度量并集上的凸组合核 | 零重叠 $\Rightarrow$ 空集；凸组合保序；降级逐字节 | `domain/memory/memoryEngine/scoring.js` | `vectorRecallQuality.test.js` (13) + `embeddingDegrade.test.js` (7) |
| 语义召回 | 球面余弦 + 有界嵌入预算 | **侧车缓存子集**（非词法子集，也非全量候选）；单回合预算有界 | `.../memoryEngine/vectorRecall.js` | 同上 |
| 余弦 | $\cos=(a\cdot b)/(\|a\|\|b\|)$，退化判据返 $0$ | 维度不等/零向量 $\Rightarrow 0$ | `embeddingClient.js` | `vectorRecallQuality.test.js` |
| 时间衰减 | 指数生存函数 $0.5^{t/H}$，$H$ 按保留层分档 | `permanent` $\Rightarrow$ 恒 $1$ | `.../memoryEngine/scoring.js` `recencyMultiplier` | `rankForPriming.test.js` |
| 遗忘算子 | 阈值图贪心代表选择 + 三项价值分 | 永久层硬免疫；遗忘可逆 | `.../memoryEngine/distiller.js` | `distiller.test.js` (23) |
| 开场浮现 | 查询无关乘积排序 | 对 $q$ 恒定，补零重叠缺口 | `.../memoryEngine/scoring.js` `rankForPriming` | `rankForPriming.test.js` (4) |
| 换话题 | overlap coefficient $\vert A\cap B\vert/\min(\vert A\vert,\vert B\vert)$ | 主导 Jaccard（长短不对称鲁棒） | `.../memoryEngine/topicSwitch.js` | `topicSwitch.test.js` (7) |
| 意图置信度 | 线性评分 + 疑问衰减 + 硬上限 + 二端量化 | 无主动特权动词 $\Rightarrow$ $\le 0.69$ | `domain/state/intentArbiter/intentSpectrumAnalyzer.js` | `intentArbiter.test.js` (32) |
| 意图光谱 | 三段分段常量路由到三沙箱 | 副作用沿带非降；确认沙箱零风险 | `.../intentArbiter/tieredResponseRouter.js` | `intentArbiter.test.js` |
| 历史校准 | 字符 bigram Jaccard + 单向降档 | 结构上绝无升档路径 | `.../intentArbiter/intentCalibration.js` | `intentCalibration.test.js` (10) |
| 上下文规划 | 线性可加打分 + 指数 CDF 满意度停止 | 五态终止枚举恒存在；模型精修不越界 | `domain/session/contextScope/` | `contextScopePlanner.test.js` (22) |

**统一性论断**：三件复合物没有各自的目标函数，它们全是对同一个 $J$ 的**分量观测**或
**可行性裁剪**。检索层把 $J$ 的 $\lambda_\text{tok}\Delta\text{tok}$、$\lambda_\$\Delta\$$、
$\lambda_\text{time}\Delta t$ 三个分量变成可测、有界、可断崖降级的局部代价；意图层把
$\lambda_\text{risk}\mathrm{Risk}$ 变成可判定的硬门；压缩层给 $\Delta\text{tok}$ 封顶。
三者第一次对着同一个 $J$ 说话（§7）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $\mathcal M=\{m_1,\dots,m_n\}$ | 全量记忆点集 | `memdir.listMemories()` |
| $T(m)$ | 记忆的词法表示（token 集，经 CJK bigram + 别名哨兵富化） | `memoryRecallTokens.enrichTokens` / `memdir._tokenizeForRecall` |
| $v(m)\in\mathbb{R}^d$ | 记忆的语义表示（侧车缓存向量） | `vectorStore` + `embeddingClient` |
| $\mathrm{kw}(m)$ | 词法重叠分 = $\sum_f w_f\vert T_q\cap T_f\vert$，$w=(3,2,1,1)$ | `scoring.js :: keywordScore`，`WEIGHT_NAME/DESC/TYPE/BODY` |
| $\cos(m)$ | 查询-记忆余弦相似度 | `embeddingClient.js :: cosine` |
| $\mathcal P_\text{lex}$ | 词法池 $\{m:\mathrm{kw}(m)\ge \mathrm{minScore}\}$ | `scoring.js:359` `lexPool` |
| $\mathcal P_\text{sem}$ | 语义池 = **侧车已有向量的候选**（内容 hash 命中者）上 $\cos$ 的 top-$K$，$K=\max(\text{limit},\lfloor\text{limit}\cdot 4\rfloor)$ | `scoring.js:385-389` `semTopK` + `vectorRecall.js:214-219` |
| $\mathcal P=\mathcal P_\text{lex}\cup\mathcal P_\text{sem}$ | 并集池（截断发生在并集**之后**） | `scoring.js:391-403` `pooled` |
| $\mathrm{lexNorm}$ | 词法归一化 $\mathrm{kw}/(\max\mathrm{kw}+L)$，$L=6$ | `scoring.js :: _lexNorm`，`LEX_SOFT_DEFAULT` |
| $\mathrm{semNorm}$ | 语义仿射重标定 $\max(0,(\cos-f)/(1-f))$，$f=0.35$ | `scoring.js:414`，`SEM_FLOOR_DEFAULT` |
| $w_\text{sem}$ | 语义权重（词法得 $1-w_\text{sem}$），默认 $0.5$ | `scoring.js :: semWeight` |
| $\rho(m)$ | 新近度乘子 $0.5^{\text{ageDays}/H(\text{tier})}$ | `scoring.js :: recencyMultiplier` / `_halfLifeDays` |
| $\mathrm{score}(m)$ | 混合分 $(w_\text{lex}\mathrm{lexNorm}+w_\text{sem}\mathrm{semNorm})\rho(m)$ | `scoring.js:416` |
| $\pi(m)$ |  priming 分（查询无关）$\mathrm{tierRank}\cdot\rho\cdot\mathrm{typeBonus}$ | `scoring.js:511`，`TIER_RANK` / `PRIMING_TYPE_BONUS` |
| $\mathrm{ovl}(A,B)$ | overlap coefficient $\vert A\cap B\vert/\min(\vert A\vert,\vert B\vert)$ | `topicSwitch.js :: overlapCoefficient` |
| $J(A,B)$ | Jaccard $\vert A\cap B\vert/(\vert A\vert+\vert B\vert-\vert A\cap B\vert)$ | `distiller.js :: jaccard`、`intentCalibration.js :: lexicalSimilarity` |
| $\mathrm{val}(m)$ | 保留价值 $D(\text{type})\,(0.5+0.5\rho)\,(0.4+0.6\,\mathrm{rich})$ | `distiller.js :: _valueScore`（**模块私有**，见 §3 接入点注） |
| $H_\tau(\text{type})$ | 老化视界（保鲜期，天） | `distiller.js :: staleThresholdDays` |
| $c$ | 意图置信度 $\in[0,1]$，二端量化到 $0.01$ | `intentSpectrumAnalyzer.js :: _score` |
| $\mathrm{band}(c)$ | 光谱段 $\in\{\texttt{chat},\texttt{confirm},\texttt{execution}\}$ | `intentSpectrumAnalyzer.js :: bandOf`（判据常量在 `intentLexicon.js :: BAND_EDGES`） |
| $\mathrm{sc}(f)$ | 候选文件分 = 线性可加加权和 | `scopeRanker.js :: WEIGHTS` |
| $\mathrm{conf}(S)$ | 满意度 $1-\exp(-\sum_{f\in S}\mathrm{sc}(f)/18)$ | `budgetController.js :: _confidence`（**模块私有**，见 §6 接入点注） |
| $W$ | 上下文窗口（token 硬顶） | `domain/memory/cognitiveSnapshot/index.js :: DEFAULT_WINDOW` = 131072 |

> **量纲提示**：$\mathcal P_\text{sem}$ 的定义随侧车状态变化（§2 有界性一节），
> 它不是 $\mathcal M$ 的固定子集。凡引用 $\mathcal P_\text{sem}$ 的命题都隐含「固定侧车状态」这一前提。

---

## 2. 混合召回 —— 双度量点集上的凸组合核

**定义.** 给定查询 $q$，其词法表示 $T_q$ 与语义表示 $v_q$。对每条 $m\in\mathcal M$：

$$
\mathrm{kw}(m)=\sum_{f\in\{\text{name},\text{desc},\text{type},\text{body}\}} w_f\,\big|T_q\cap T_f(m)\big|,
\qquad w=(3,2,1,1)
$$

$$
\mathrm{lexNorm}(m)=\frac{\mathrm{kw}(m)}{\max_{m'\in\mathcal P}\mathrm{kw}(m')+L},\qquad
\mathrm{semNorm}(m)=\max\!\left(0,\frac{\cos(m)-f}{1-f}\right)
$$

$$
\mathrm{score}(m)=\big(w_\text{lex}\,\mathrm{lexNorm}(m)+w_\text{sem}\,\mathrm{semNorm}(m)\big)\cdot\rho(m),
\qquad w_\text{lex}=1-w_\text{sem}
$$

召回结果 $\;R(q)=\mathrm{sort}_{\succ}\{m\in\mathcal P:\mathrm{score}(m)>0\}\big[1:\text{limit}]\;$，
其中 $\succ$ 为 $(\mathrm{score}\downarrow,\ \mathrm{modifiedAt}\downarrow,\ \text{filename}\uparrow)$。

**命题 004.1（召回空集判据）.**
若 $\forall m\in\mathcal P:\ \mathrm{kw}(m)=0\ \wedge\ \cos(m)\le f$，则 $R(q)=[]$。
*证明要点*：$\mathrm{kw}\equiv0\Rightarrow\max\mathrm{kw}=0\Rightarrow\mathrm{lexNorm}=0/(0+L)=0$；
$\cos\le f\Rightarrow\mathrm{semNorm}=0$；故 $\mathrm{score}\equiv0$，被 `score > 0` 过滤器整体剔除
（`scoring.js:419`）。这正是「零重叠不召回」契约，且**语义层不放宽该门槛**。

**命题 004.2（凸组合的值域与保序）.**
$w_\text{sem}\in[0,1]$ 且 $w_\text{lex}=1-w_\text{sem}\Rightarrow(w_\text{lex},w_\text{sem})$ 落在单纯形上；
又 $\mathrm{lexNorm}\in[0,1]$、$\mathrm{semNorm}\in[0,1]$（后者由 `Math.max(0,·)` 与前段 `cos∈[0,1]` 钳位保证），
故 $\mathrm{score}(m)\in[0,\rho(m)]\subseteq[0,1]$，且 $\mathrm{score}$ 对两个归一化信号分别单调不降。
*证明要点*：$L>0$ 时 $\mathrm{kw}\le\max\mathrm{kw}<\max\mathrm{kw}+L\Rightarrow\mathrm{lexNorm}<1$；
$L=0$ 时取等。凸组合不引入交叉项，故单信号退化（$w_\text{sem}\in\{0,1\}$）不改变该信号内部的次序。

**命题 004.3（加性平滑 $L$ 是池级共同正因子，故保序；但它不保 $\mathrm{kw}$ 序）.**
固定池 $\mathcal P$ 与 `nowMs`。对纯词法条目（$\mathrm{semNorm}=0$，即 $\cos\le f$）：

$$
\mathrm{score}(m)=w_\text{lex}\cdot\frac{\mathrm{kw}(m)}{\max\mathrm{kw}+L}\cdot\rho(m)
=\frac{w_\text{lex}}{\max\mathrm{kw}+L}\cdot\big(\mathrm{kw}(m)\rho(m)\big),
$$

而 $(\max\mathrm{kw}+L)$ 是**不依赖于 $m$ 的池级正常数**（$L\ge0$）。故对任意 $L,L'\ge0$，
纯词法子集上由 $\mathrm{score}$ 诱导的次序与由 $\mathrm{kw}(m)\rho(m)$ 诱导的次序**完全相同**；
$L$ 的改变只平移词法/语义两个子池之间的配比，不动任一子池的内部次序。
*证明要点*：单调递增的正仿射变换 $x\mapsto x/(\max\mathrm{kw}+L)$ 保序。
*反向声明（重要，勿误读）*：$\mathrm{kw}_1>\mathrm{kw}_2$ **不保证** $\mathrm{score}_1>\mathrm{score}_2$ ——
$\rho(m)=0.5^{\mathrm{ageDays}/H(\text{tier})}$ 逐条不同，排序键是 $\mathrm{kw}(m)\rho(m)$ 而非 $\mathrm{kw}(m)$；
当 $\rho_1\ll\rho_2$ 时次序必然反转。只有 $\rho$ 在池内恒定（同 tier、同龄、同 `nowMs`）时
$\mathrm{score}$ 序才退化为 $\mathrm{kw}$ 序。强版本未证、无测试，见 §8 B 档第 17 条。
*意义*：$L=6$ 的可核实作用是把「三条虚词重叠」从满分 $1.0$ 压到 $3/9\approx0.33$，
从而让一次完美语义命中（$\mathrm{kw}=0,\cos=1.0\Rightarrow\mathrm{semNorm}=1$）在同分竞争中胜出。

**命题 004.4（F4 逐字节降级）.**
当 `enableVector=false` 或 `vectorRecall.recall` 返回 `null`（后端不可达 / 查询为空 / 抛错）时，
$\mathrm{score}(m)=\mathrm{kw}(m)\cdot\rho(m)$ —— 与改造前**同一个表达式**，不是归一化近似。
*证明要点*：`scoring.js:372-378` 在 `!sims` 分支上直接对 `lexPool` 赋原式并返回，
不经过 $\mathcal P$ 的构造、不经过 $\mathrm{lexNorm}$ 的归一化，故绝对分与 `minScore` 边界逐字节不变。

**命题 004.5（两段确定性：降级段是纯函数，混合段只在固定侧车状态下确定）.**
*（a）降级段*：`!sims` 分支不触网、不读盘、无随机源，$\mathrm{score}=\mathrm{kw}\cdot\rho$ 是
$(\text{query},\ \text{entries},\ \text{nowMs})$ 的纯函数；$\succ$ 的第三键 `localeCompare`
断开所有并列，故同输入必得同输出。
*（b）混合段*：$\mathrm{sims}$ 来自 `vectorRecall.recall(query, all, {nowMs})`（`scoring.js:366`），
其调用路径上依次有 `embeddingClient.embedText` 网络请求（`vectorRecall.js:129`）、
侧车 `load/put/prune/save`（`:143,206-208`）与按 `embedBudget()`=32 的**有界补嵌**（`:174-201`）。
于是 $\mathcal P_\text{sem}$ = top-$K$ over `cached`（侧车里有匹配内容 hash 的向量的条目，
`:214-219`），而 `cached` 的基数随调用增长：冷启动时 $n$ 条里只有 $\le32$ 条有向量。
⇒ **相同输入在不同侧车状态下可给出不同排序**；`rankMemories` 的确定性是「相对固定侧车状态」的，
不是跨调用的。这不是缺陷而是刻意的热启动语义，且正是 `vectorRecallQuality.test.js:595`
所断言的跃变（首次调用嵌 20 条记忆，第二次只嵌 query 本身）。
*证明要点*：`nowMs` 可注入（`scoring.js:312`），但**不能**注入侧车状态；
「无时钟注入外的 IO 竞态」在混合段为假（网络 + 磁盘写都在调用路径上）。

**不变量 / 复杂度.**
- 时间复杂度：Pass 1 对 $n$ 条记忆各读一次 ⇒ $O(n)$ 次 IO；`vectorRecall.recall` 只对
  **`cached` 子集**算余弦 ⇒ $O(\vert\text{cached}\vert\cdot d)$，冷启动
  $\vert\text{cached}\vert\le\texttt{embedBudget}()=32$，故上界 $O(n\cdot d)$ 而非常数；
  排序 $O(\vert\mathcal P\vert\log\vert\mathcal P\vert)$。
- 空间复杂度：侧车缓存持有全量向量 ⇒ $O(n\cdot d)$；**无 ANN 索引**（缺口，见 §8 B 档）。
- 有界性：单回合最多嵌 `embedBudget()`=32 条尚无缓存向量的记忆（clamp $[1,512]$），
  参与嵌入的正文截断到 `_snippetChars()`=500 字符（clamp $[80,8000]$）—— 冷启动不一次嵌完，
  语义池因此是**缓存子集**的 top-$K$ 而非全量候选的 top-$K$。
- 统计隔离不变量：`vectorRecall.noteHits` 全路径 `try/catch` 包裹，且默认关
  （`KHY_MEMORY_VECTOR_HITS`）⇒ 统计字段**结构上不可能**影响检索结果。

**测试锚点**（`core/runtime/node/backend/tests/services/memoryEngine/`）：

| 性质 | 测试文件 | 具体断言 |
|---|---|---|
| 004.1 | `vectorRecallQuality.test.js:668` | 「零重叠且零语义相关的查询仍然返回空（向量层不放宽召回门槛）」 |
| 004.1 | `recallUnified.test.js:55` | 「无查询重叠 → null」 |
| 004.1 | `embeddingDegrade.test.js:201` | 「后端断掉 ⇒ 零重叠查询仍然返回空（降级不放宽召回门槛）」 |
| 004.2 / 004.3 | `vectorRecallQuality.test.js:536,560` | 「弱词法池不该把噪声抬到满分：完美语义命中必须压过 kw=3 的虚词重叠」；「加性平滑只动词法/语义的配比，不动纯词法结果的顺序（单调性）」—— 后者固定 `nowMs=NOW`，比较的是 `vectorScore===0` 的纯词法条目在 `LEX_SOFT∈{0,6,50}` 下的相对次序不变 |
| 004.2 | `vectorRecallQuality.test.js:497` | 「语义地板：低于 KHY_MEMORY_VECTOR_FLOOR 的候选拿 0 分并被丢弃」 |
| 004.2（并集非后置重排） | `vectorRecallQuality.test.js:472` | 「纯语义候选真的是"从词法池外"被捞进来的（并集，而非后置重排）」 |
| 004.2（不倒退） | `vectorRecallQuality.test.js:657` | 「原本词法就命中的查询，开着向量也照样命中（单调，不倒退）」 |
| 004.4 | `embeddingDegrade.test.js:145,166` | 「后端断掉 ⇒ rankMemories 与 enableVector:false 深相等（F4 逐字节降级）」；「与总开关 KHY_MEMORY_VECTOR_RECALL=off 深相等」 |
| 004.4 | `embeddingDegrade.test.js:179,193,209` | 注入块一致、不写侧车、单次 `rankMemories` 不拖慢对话 |
| 004.5（a） | `vectorRecallQuality.test.js:566-572` | `LEX_SOFT` 改动对降级路径的输出**深相等无影响** ⇒ 降级段不经归一化、是纯函数 |
| 004.5（b） | `vectorRecallQuality.test.js:595,613,633` | 侧车缓存二次查询不重嵌（状态跃变）、内容 hash 变更只重嵌一条、单回合嵌入预算有界 |
| fixture 有效性 | `vectorRecallQuality.test.js:373,680` | 20 记忆/5 改述查询自校验；概念轴词表两半不相交 |

**接入点**：
`domain/memory/memoryEngine/scoring.js`（`rankMemories` / `_lexNorm` / `recencyMultiplier` /
`rankForPriming` / `keywordScore` / `_sortAndCap`）、
`domain/memory/memoryEngine/vectorRecall.js`（`recall` / `memoryText` / `embedBudget` / `noteHits`）、
`domain/memory/memoryEngine/memoryRecallTokens.js`（`enrichTokens`）、
`services/embeddingClient.js`（`cosine`）。

---

## 3. 遗忘算子 —— 指数生存族 + 阈值图贪心代表选择

**定义.** 三条遗忘规则按优先级施加，每条都被 `forgetEligible` 前置门控：

$$
S(m,t)=0.5^{\,\mathrm{ageDays}(m,t)/H_\tau(\text{type})},\qquad
\mathrm{val}(m)=D(\text{type})\cdot\big(0.5+0.5\,S(m)\big)\cdot\big(0.4+0.6\,\mathrm{rich}(m)\big)
$$

$$
\mathrm{rich}(m)=\min\!\left(1,\frac{|m|_\text{body}}{400}\right),\qquad
D=(1.0,\,0.9,\,0.6,\,0.5)\ \text{for}\ (\text{user},\text{feedback},\text{reference},\text{project})
$$

近重复图 $G=(\mathcal V,E)$，$E=\{(a,b):J(T_a,T_b)\ge\tau\}$，$\tau=0.82$。
**规则 1**（empty）：$|m|_\text{body}<12$ ⇒ forget。
**规则 2**（duplicate）：按 $\mathrm{val}$ 降序扫描，每个 $m$ 与已保留集合逐一比 $J$，
首个代表 $k$ 满足 $J\ge\tau$ 则 $m$ 被 $k$ 吸收。
**规则 3**（stale）：$\mathrm{ageDays}>H_\tau(\text{type})$ ⇒ forget。

**命题 004.6（价值分的区间与可比性）.**
$S\in(0,1]$（因 $H_\tau\ge1$、$\mathrm{ageDays}\ge0$）$\Rightarrow$
$\mathrm{val}(m)\in[\,0.2\,D(\text{type}),\ D(\text{type})\,] \subseteq [0.1,\,1.0]$。
*证明要点*：两个折扣因子分别落在 $[0.5,1]$ 与 $[0.4,1]$，乘积下界 $0.5\times0.4=0.2$。
$\mathrm{val}$ 因此可在**同一 store 内**跨类型比较，但 $D$ 是查表常数而非导出量（缺口）。

**命题 004.7（permanent 层硬免疫）.**
$\mathrm{forgetEligible}(m)=\texttt{false}\Rightarrow m\notin\text{forget}$，对三条规则**同时**成立。
*证明要点*：三条规则的入队条件分别是
`bodyLen < minBody && m.forgetEligible`、`absorbedInto && m.forgetEligible`、
`ageDays > horizon && m.forgetEligible` —— 同一个布尔量出现在每个分支的合取项里
（`distiller.js:178,210,241`），故一次为假即三规则全免疫。
`KHY_MEMORY_TIERS=0` 时 `isForgetEligible` 恒真 ⇒ 免疫消失，行为逐字节回退到 per-type 老化。

**命题 004.8（近重复聚类是贪心代表选择，顺序依赖未证）.**
规则 2 是 single-linkage 的**贪心变体**：代表集在扫描过程中只增不减，$m$ 归入**首个**匹配的代表。
当 $J(a,b)\ge\tau$、$J(b,c)\ge\tau$ 但 $J(a,c)<\tau$ 时，$c$ 的归属取决于 $a,b$ 的 $\mathrm{val}$ 相对次序
（即取决于 `modifiedAt` 与文件名决胜）——**顺序无关性未被证明，也未被测试**。
*证明要点*：算法不是对 $G$ 求连通分量（那才与顺序无关），而是对排序后序列做一次在线代表匹配。
复杂度 $O(n^2\cdot\vert T\vert)$（全对 Jaccard，无倒排、无阈值传递性分析）。

**命题 004.9（遗忘可逆）.**
forget $\equiv$ 归档（移入 `<memoryDir>/.archive/` 并写 `manifest.json`），**绝不硬删**；
`restore` 可整体或按文件名恢复，且恢复时不覆盖同名活文件
⇒ 自动遗忘的不可逆分量 $\mathrm{Irrev}\equiv0$。

**测试锚点**（`core/runtime/node/backend/tests/services/memoryEngine/distiller.test.js`，共 23 个 `test(`、跨 7 个 `describe`）：

| 性质 | 具体断言 |
|---|---|
| 004.6 相关 | 「jaccard returns 1 for identical sets and 0 for disjoint」；「staleThresholdDays honors per-type env overrides」 |
| 004.7 | 「on (default): stale permanent stays in keep, stale plain ages out」；「off (KHY_MEMORY_TIERS=0): permanent loses immunity and ages out like any project note」；「an empty-bodied permanent memory is not flagged "empty" while enabled」 |
| 规则 1/2 | 「flags an empty / near-empty body as "empty"」；「flags a near-duplicate and keeps the higher-value (newer) survivor」 |
| 规则 3 | 「ages out a stale project note but keeps a same-age durable user memory」 |
| 004.9 | 「archives the forget set: moves file, writes manifest, drops index entry, invisible to listMemories」；「restores all archived memories and clears the manifest」；「restores a single memory by filename, leaving others archived」；「does not clobber a live file with the same name on restore」 |
| 门控 | 「maybeDistill default mode is report-only」；「dry-run leaves the state file byte-identical and the gate open」；「intervalElapsed is true on a fresh store and false right after a run」 |

**接入点**：`domain/memory/memoryEngine/distiller.js`（`analyze` / `jaccard` /
`staleThresholdDays` / `applyPlan` / `restore` / `maybeDistill` / `intervalElapsed` / `formatPlan`）、
`services/memoryTier.js`（`classifyTier` / `isForgetEligible` / `TIERS` / `TIER_ORDER` /
`forgetPolicy` / `isPermanent`）。

> **私有符号注（锚点真实性）**：`_valueScore`、`dupThreshold`、`minBodyChars` 在 distiller.js 内
> 定义但**未随 `module.exports` 导出**（导出表见文件末 `module.exports = { VALID_TYPES, analyze,
> jaccard, staleThresholdDays, applyPlan, restore, listArchived, distill, maybeDistill,
> intervalElapsed, formatPlan }`）。本仓有此惯例的对照是 `scoring.js:550` 的
> `_internals:{ _halfLifeDays, _vecPoolFactor, _lexNorm, _sortAndCap }`。故本文只把这三个符号当
> **读码锚点**，不当「接入点」；同理 `memoryTier.js` 位于 `src/services/` 而非
> `src/services/domain/memory/`。

---

## 4. 开场浮现与换话题 —— 查询无关排序 + 非对称集合相似度

**定义.** priming 排序（query-independent）：

$$
\pi(m)=\mathrm{tierRank}(\text{tier})\cdot\rho(m)\cdot\mathrm{typeBonus}(\text{type}),\qquad
\mathrm{tierRank}=(3,2,1),\ \ \mathrm{typeBonus}=(1.3,1.2,1.1,0.9,1.0)
$$

换话题判据 —— **大小门控读未筛停用词的原始集合，相似度读筛后集合**（与代码逐字对应，
不要写成「两侧均先筛停用词再比大小」）：

$$
A=\mathrm{sw}(A_\text{raw}),\quad B=\mathrm{sw}(B_\text{raw}),\qquad
\mathrm{ovl}(A,B)=\frac{|A\cap B|}{\min(|A|,|B|)}
$$

$$
\text{isTopicSwitch}\iff |A_\text{raw}|\ge \mu\ \wedge\ |B_\text{raw}|>0\ \wedge\ \mathrm{ovl}(A,B)<\theta,
\qquad \mu=2,\ \theta=0.12
$$

*与实现的逐字对应*：`isTopicSwitch`（`topicSwitch.js:206-220`）的门控是
`const cur=_toSet(curTokens); if (cur.size < _minTokens(env)) return false; if (prev.size === 0) return false;`
—— 读的是 `_toSet` 之后的**原始** token 数；停用词筛选只发生在 `overlapCoefficient` 内部
（`:164-179`）。因此 $A_\text{raw}=\{\texttt{的},\texttt{了}\}$（2 个原始 token、筛后 $A=\varnothing$）时，
代码走 $\min=0\Rightarrow\mathrm{ovl}=0<0.12\Rightarrow$ **true**，而「先筛后比大小」的写法会给 false。
两种形式**不等价**，本文按代码写。若要把「绝不因空输入放行」做成真，需把 `_minTokens` 门控移到
筛选之后 —— 那是行为变更，未落码（见 §8 B 档第 19 条）。

**命题 004.10（priming 的查询无关性）.**
$\pi$ 的支承集不含 $T_q$ 中任何变量 $\Rightarrow$ 对查询恒定；它是 `rankMemories` 在
$T_q=\varnothing$ 时返回 `[]` 这一缺口的**正交割补**（而非近似）。
*证明要点*：`rankMemories` 入口 `queryTokens.size === 0 → return []`（`scoring.js:315-317`）；
`rankForPriming` 不构造 `queryTokens`，仅用 `tierRank/recency/typeBonus` 三项乘积，
且额外经 `memoryStaleness.assessStaleness` 剔除过期条目。

**命题 004.11（overlap coefficient 主导 Jaccard）.**
设 $|A|\le|B|$，$i=|A\cap B|$，则
$$
J(A,B)=\frac{i}{|A\cup B|}\le\frac{i}{|A|}=\mathrm{ovl}(A,B),
$$
等号成立 $\iff B\subseteq A$。
*证明要点*：$|A\cup B|\ge|A|$。故在「短消息 vs 长话题基线」这一本域的典型形态下，
Jaccard 被并集规模稀释而 overlap 不会 —— 这正是刻意不用 Jaccard 的数学理由
（`topicSwitch.js:14-15` 注释给实测间隔：同话题 $\ge0.14$、新话题 $\le0.08$，阈值 $0.12$ 落在该
间隔内并「干净切分」）。**注意**：$0.12$ **不是**两端点的算术中点 —— $(0.14+0.08)/2=0.11\ne0.12$；
源码注释没有「中点」二字，早期文档版本误记，现已更正（见 §8 B 档第 6 条）。

**不变量.**
- `overlapCoefficient` 对**筛后**空集返 $0$（$\min=0$ 时无从判断包含）。这**不**等价于
  「判定绝不因空输入放行」：筛后为空的当前消息会得到 $\mathrm{ovl}=0<\theta\Rightarrow$ true。
  真正保证不放行的是**原始**集大小门控：$|A_\text{raw}|<\mu$ 或 $|B_\text{raw}|=0$ ⇒ false。
- `isTopicSwitch` 全路径 `try/catch`，异常返 `false`（fail-soft：检测坏不得破坏提示装配）。
- 停用词表是**最小**高频功能词集合（结构助词/代词/连词/介词），刻意不覆盖内容词。

**测试锚点**（`core/runtime/node/backend/tests/services/memoryEngine/topicSwitch.test.js`，共 7 个 `test(`）：
「jaccard: 同集=1, 不相交=0, 双空=1」「同话题(高重叠)→ 不换」「不相交 token → 换话题」
「单 token(< MIN_TOKENS)被抑制 → 不换」「空基线 → 不换(首 prime 由会话边界负责)」
「阈值可调:JACCARD=0.9 使中等重叠也算换话题」「坏输入 → false(fail-soft)」。
`rankForPriming.test.js`（4 个 `test(`）：「rankForPriming: 空库 → []」
「tier×typeBonus 序 — user(permanent) 在 project 之前,stale reference 被剔除」「limit 截断」
「REGRESSION: rankMemories("") 仍返回 []（空查询缺口不变）」。
`memoryRecallEnrich.test.js`（9 个 `test(`）：「enrichTokens 恒为 base 的超集(单调:绝不丢既有 token)」
「CJK 二元组」「规范别名哨兵:中英触发词映射到同一哨兵」「总门控关 → 逐字节回退」
「子门控独立:BIGRAM 关只去二元组、ALIAS 关只去哨兵」「绝不抛:坏入参 fail-soft」
「跨语言召回:英文提问召回原本硬零重叠的纯中文记忆」「CJK 二元组提精度」「单调:富化开的召回集是富化关的超集」。

**接入点**：`domain/memory/memoryEngine/topicSwitch.js`（`overlapCoefficient` / `isTopicSwitch` /
`DEFAULT_OVERLAP` / `DEFAULT_MIN_TOKENS`）、
`domain/memory/memoryEngine/scoring.js`（`rankForPriming` / `TIER_RANK` / `PRIMING_TYPE_BONUS`）、
`domain/memory/memoryEngine/memoryRecallTokens.js`（`enrichTokens` / `ALIAS_GROUPS`）。

---

## 5. 意图光谱 —— 线性判别 + 分段路由 + 单向历史校准

**定义.** 设特征指示量 $f_i\in\{0,1\}$（主动特权动词 / 弱动词 / 目标宾语 / 强调副词 / 祈使引导），
记 $\mathrm{av}=\mathrm{privilegedVerbs}\setminus\mathrm{negatedVerbs}$（主动特权动词集），
$[x]_+=\max(0,x)$，则

$$
c=\mathrm{round}_2\!\left(\mathrm{clamp}_{[0,1]}\!\left(
\mathrm{BASE}+\delta\,\textstyle\sum_i w_i f_i
-\big(1-\mathbb{1}[\mathrm{av}\neq\varnothing]\big)\cdot
\big[\,\mathrm{BASE}+\delta\textstyle\sum_i w_i f_i-\mathrm{NO\_VERB\_CAP}\,\big]_+
\right)\right)
$$

其中 $\mathrm{BASE}=0.1$，$w=(0.45,\,0.2,\,0.2,\,0.2,\,0.1)$；
$\delta=\tfrac12\,\mathbb{1}[\text{isQuestion}]+\mathbb{1}[\neg\text{isQuestion}]$（疑问句把提权项整体减半）；
弱动词与特权动词**互斥**（`else if`，`intentSpectrumAnalyzer.js:115-121`）。
*与实现的逐字对应*（`intentSpectrumAnalyzer.js:110-155`，顺序不可交换）：
`escalation` 先累加 $\sum_i w_i f_i$ → `if (f.isQuestion) escalation *= W.QUESTION_DAMPEN`（=0.5）
→ `let confidence = W.BASE + escalation` → `if (!activeVerbs.length && confidence > W.NO_VERB_CAP)
confidence = W.NO_VERB_CAP` → `Math.max(0, Math.min(1, ·))` → `Math.round(·*100)/100`。
即**疑问衰减在硬上限之前**，硬上限只作用在已经衰减过的值上。
分段路由：$[0,0.3)\to\texttt{chat}$，$[0.3,0.7)\to\texttt{confirm}$，$[0.7,1]\to\texttt{execution}$
（`intentLexicon.js:14-19` `BANDS` / `BAND_EDGES`）。
历史校准：$\mathrm{sim}=J(G(A),G(B))$（CJK 字符 bigram Jaccard）$\ge0.6\Rightarrow c:=0.15$ 且 band 恒为 `chat`。

**命题 004.12（NO_VERB_CAP 是活性硬约束，且确实被触发）.**
若 $\neg\,\mathrm{activeVerbs}$，则未截断的置信度上界为
$\mathrm{BASE}+w_\text{weak}+w_\text{target}+w_\text{emphasis}+w_\text{imperative}=0.8$
（疑问情形下为 $0.1+0.5\times0.7=0.45<0.69$，上限不触发）。
故 $0.8>0.69=\mathrm{NO\_VERB\_CAP}\ge 0.7=\mathrm{EXECUTION\_MIN}-\epsilon$
$\Rightarrow$ 该上限**把可达的 $0.8$ 压到 $0.69$**，从而 $c<0.7$，$\mathrm{band}(c)\ne\texttt{execution}$。
*意义*：执行带的入场券必须含动词类强意图特征；单凭「本地模式」这类目标关键词永不能入执行带。
这不是装饰性不等式 —— 若无此上限，$0.8$ 本可越界。
*算术核对*：`chat→confirm` 只需 $0.1+0.2=0.3$（一个弱动词或一个目标宾语即可跨过），
`confirm→execution` 必须含 $0.45$ 的主动特权动词（$0.1+0.45+0.2=0.75\ge0.7$）——
**抬升需要强证据、下降只需要弱证据**，这才是代价不对称在本域的落地形式（§7.2）。

**命题 004.13（疑问衰减保序，且不触及硬上限）.**
$\mathrm{isQuestion}$ 把 $\sum_i w_i f_i$ 整体乘 $0.5$ 后再加 $\mathrm{BASE}$
（`escalation *= W.QUESTION_DAMPEN`，`:141-144`），即 $\delta=1/2$；
因 $\mathrm{clamp}$ 与 $\mathrm{round}_2$ 均为单调函数，故对同一特征向量，
$c_\text{question}\le c_\text{statement}$（祈使 $\gg$ 疑问）。
又疑问情形下无主动特权动词时的可达上界为 $0.1+0.5\times0.7=0.45<0.69$，
故 $\mathrm{NO\_VERB\_CAP}$ 在疑问分支上**恒不触发**；该上限只对陈述/祈使分支有约束力。

**命题 004.14（否定降级是集投影）.**
$\mathrm{activeVerbs}=\mathrm{privilegedVerbs}\setminus\mathrm{negatedVerbs}$
（`intentNegation.selectNegatedVerbs` 以前向否定标记 + 后向无能情态做严格邻接判定）
$\Rightarrow$ 被否定的特权动词被剥夺 $w=0.45$ 的提权项，$\mathrm{isImperative}$ 中的句首动词判据同样只认
`activeVerbs`。`KHY_INTENT_NEGATION=off` 时 `negatedVerbs=[]` ⇒ 评分逐字节回退。

**命题 004.15（历史校准结构上单向降档）.**
`selectCalibration` 的任一返回路径要么 `{adjusted:false}`，要么 `band = BANDS.CHAT`；
且入口即要求 `analysis.band === BANDS.CONFIRM`（CHAT 已最安全、EXECUTION 是强意图，均不插手）。
故对 band 全序 $\texttt{chat}\prec\texttt{confirm}\prec\texttt{execution}$，
$\mathrm{calibrate}\circ\mathrm{dispatch}$ **单调不增**；`miss`（漏判）样本被调用方预先过滤，
不参与自动路由（仅留人工审阅）。
*证明要点*：源码 `intentCalibration.js:16-19` 的注释不变式与 `:115` 的 CONFIRM 前置判定合取；
facade 侧 `index.js:126-128` 再兜一道「`c.band === EXECUTION` 直接丢弃」。

**命题 004.16（三沙箱的副作用单调性）.**
沿 $\texttt{chat}\to\texttt{confirm}\to\texttt{execution}$，
$\mathrm{sideEffectsAllowed}=(F,F,T)$、$\mathrm{toolsAllowed}=(F,F,T)$，均非降；
`ConfirmSandbox` 额外受 `assertZeroRisk` 断言保护（任何副作用接口字段渗入即抛
`ZeroRiskViolationError`），`ExecutionGateway` 的 `downstream` 恒为
`['data-sovereignty','permission-approval']`（声明式，本路由器只裁定「可入闸」，不代执行）。

**命题 004.17（意图闸零介入契约）.**
`toolCalling.js:2155` 的闸仅在 `process.env.KHY_INTENT_ARBITER === 'on'` 且
`traceContext.intentText` 为非空串时求值；两者任一不满足 ⇒ arbiter 整段跳过，
工具调用逐字节回退到既有管线（能力/网关/审批仍各自把关）。
*证明要点*：`if (intentText && !alreadyApproved)` 是唯一的介入条件；
`alreadyApproved`（上游已盖 `EXEC_APPROVED` 戳）为真同样跳过。

**测试锚点**：

| 性质 | 测试文件 | 具体断言 |
|---|---|---|
| 004.12 | `tests/services/intentArbiter/intentArbiter.test.js:73,78` | 「防呆①：单一目标关键词『本地模式』绝不进入执行带」；「防呆①：无特权动词时即便堆叠多关键词也封顶 0.69，绝不放行执行」 |
| 004.13 | `intentArbiter.test.js:62` | 「§3.2 祈使 >> 疑问：同特征疑问句整体衰减」 |
| 004.14 | `intentArbiter.test.js:89,96,103,109` | 「别执行本地模式」否定降级、「立刻执行本地模式」未否定对照、后向情态「执行不了这个」、门控关字节回退 |
| 004.15 | `intentCalibration.test.js:43,58,66` + `intentArbiter.test.js:284,296` | 相似误触样本降 CHAT（:43）、仅对 CONFIRM 生效（:58）、「绝无升档路径 —— 任何返回 band 非 EXECUTION」（:66）；漏判(miss)历史绝不让歧义带升档到 execution（`intentArbiter.test.js:284`）、明确执行带输入不被任何历史改写（`intentArbiter.test.js:296`） |
| 004.16 | `intentArbiter.test.js:152,161,173` | 「ConfirmSandbox 零副作用、零工具、无下游执行管道」「副作用接口渗入确认沙箱即抛 ZeroRiskViolationError」「ExecutionGateway 放行声明下游主权网关 + 权限审批」 |
| 004.17 | `tests/services/toolCalling.intentArbiterWiring.test.js:62,71,79,87` | chat 拦截 handler 不执行、execution 放行、无 intentText 零介入、门控关逐字节回退 |
| 生产侧接线 | `tests/services/toolUseLoop.intentTextWiring.test.js:49` | 「executeTool 收到的 traceContext.intentText === 原始 userMessage」 |
| 光谱场景表 | `intentArbiter.test.js:43,49,55` | 自指疑问 $\to$ chat、弱动词+目标 $\to$ confirm、特权动词+目标+强调 $\to$ execution |
| 账本 | `intentArbiter.test.js:239,304` | 淬火需求落入不可变账本；账本哈希链完整可校验 |

**接入点**：`domain/state/intentArbiter/index.js`（`IntentArbiter.dispatch` / `confirm` /
`feedback` / `_calibrate` / `pool` / `verifyPool`）、
`.../intentSpectrumAnalyzer.js`（`analyze` / `_score` / `bandOf` —— 均为 `IntentSpectrumAnalyzer`
的实例方法，模块只导出该类）、
`.../intentLexicon.js`（`WEIGHTS` / `BAND_EDGES` / `BANDS` / `PRIVILEGED_VERBS` /
`WEAK_VERBS` / `FALSE_TRIGGER_SIGNALS` / `MISS_SIGNALS` / `NEGATION_MARKERS` / `FAILURE_MODALS`）、
`.../intentNegation.js`（`selectNegatedVerbs` / `_occurrenceNegated`）、
`.../intentPreprocess.js`（`canonicalize` / `isEnabled`）、
`.../intentCalibration.js`（`lexicalSimilarity` / `selectCalibration` / `isEnabled` /
`DEFAULT_MIN_SIMILARITY`）、
`.../tieredResponseRouter.js`（`TieredResponseRouter.route` / `assertZeroRisk` /
`ZeroRiskViolationError` / `EXECUTION_DOWNSTREAM`）、
`.../misjudgmentQuencher.js`（`MisjudgmentQuencher` / `MISJUDGMENT_KIND`）、
`tool/toolCalling.js:2155-2244`（意图前置路由，fail-open 收于 `:2241-2243`）。

---

## 6. contextScope —— 有界理性的信息获取策略

**定义.** 候选文件线性可加打分（每项非零即留一条 `reason`，可解释归因）：

$$
\mathrm{sc}(f)=\sum_j w_j\,\mathbb{1}[\text{signal}_j\mapsto f],\qquad
w=(10,9,7,6,5,3,3,2,2,2)
$$

（依次为 `aiSymbol` / `fileHintExact` / `partialSymbol` / `filenameId` / `aiKeyword` /
`dirHint` / `aiKeywordWord` / `extHint` / `recentFile` / `multiSignal`；
权重表在 `scopeRanker.js:25-36`，`Object.freeze` 且**不经 env**。）
满意度与停止规则：

$$
\mathrm{conf}(S)=1-\exp\!\left(-\frac{\sum_{f\in S}\mathrm{sc}(f)}{\kappa}\right),\qquad \kappa=18
$$

在按 $\mathrm{sc}$ 降序的候选表上顺序接受，遇**首个**满足者即停：
(1) $|S|\ge N_\max$ ⇒ `budget_full`；
(1b) $\sum_{f\in S}|f|+\mathrm{size}>B_\max$（仅 `minFiles` 已满足且 size 已知）⇒ `budget_full`；
(2) $\mathrm{sc}(\text{next})<\alpha\cdot\mathrm{sc}_\text{top}$，$\alpha=0.18$ ⇒ `diminishing_returns`；
(3) $\mathrm{conf}(S)\ge\theta=0.85$ ⇒ `confidence_satisfied`；
(4) 候选耗尽 ⇒ `exhausted`；空候选 ⇒ `no_candidates`。

> **量纲注**：式 (1b) 左端两项都是**字节**（`budgetController.js:87` 的
> `usedBytes + size > cfg.maxBytes`），$\sum_{f\in S}|f|$ 是已用字节累加量。
> $|S|$ 是文件计数（无量纲整数），与字节不可相加 —— 早期文档误写成 $|S|+\mathrm{size}>B_\max$，
> 现已更正。

**命题 004.18（线性可加打分的可解释归因）.**
$\mathrm{sc}(f)$ 的每一项贡献都同时写入 `reasons` 集合（`bump(file, amount, reason, kind)`），
且 `multiSignal` 项由 $|\mathrm{kinds}|\ge2$ 派生 ⇒ **每个非零分数都可逐项溯源**，
不存在无归因的黑箱权重。这是把线性判别式变成可审计对象的充分条件。

**命题 004.19（五态终止与全终止）.**
$\forall$ 输入，`applyBudget` 必终止，$\mathrm{stopReason}$ 恒存在且
$\in\{\texttt{budget\_full},\texttt{diminishing\_returns},\texttt{confidence\_satisfied},\texttt{exhausted},\texttt{no\_candidates}\}$，
并恒有 $|S|\le N_\max$。
*证明要点*：循环上界为 `list.length`，每轮或 break 或接受一个；
`stopReason` 初值即 `exhausted`；(1) 在循环体首行检查，
故天花板在 accept 之前生效。五态枚举覆盖了「绝不读全部文件」的全部出口。
（注：`model_refined` 是 `contextScope/index.js:94` 在模型精修成功后覆写的第六个值，
不在 `budgetController` 的五态枚举内，见 §8 B 档第 11 条。）

**命题 004.20（模型精修不得越界）.**
`enforceBudget(universe, chosenPaths, budget)` 的输出满足
$\mathrm{out}\subseteq\mathrm{universe}\ \wedge\ |\mathrm{out}|\le N_\max$，
且保序去重；模型失败/超时（`__timeout` / `__error`）或返回非法形状 ⇒
`chosen=null` ⇒ 完全落回确定性选择。
*证明要点*：`byPath` 映射把 `universe` 之外的路径（如 `ghost.js`）结构性滤除，
`out.length >= maxFiles` 即 break ⇒ 模型既不能增补候选也不能突破天花板。

**不变量 / 复杂度.**
- 管线五段确定性：`extractSignals → aiMapIndex.buildIndex → rankCandidates → applyBudget
  → buildSearchPlan`，无模型、无 IO 竞态（`.ai/` 索引带 mtime 缓存）。
- `contextScope/index.js:33` 的 `MODEL_TIMEOUT_MS = 4000` 是**唯一不经 env 的硬编码时长**，
  但它**有调用方注入通道**（见 §9 诚实的偏离）。
- 置信度模型是指数分布（rate $=1/\kappa$）的 CDF 在 $\sum\mathrm{sc}$ 处的值；
  它**不是校准过的概率**（无 Platt / isotonic），且 $\sum\mathrm{sc}$ 的量纲随候选集规模漂移
  ⇒ $0.85$ 在不同任务上不是同一个概率（缺口，见 §8 B 档）。

**测试锚点**（`core/runtime/node/backend/tests/contextScopePlanner.test.js`，共 22 个 `test(`）：

| 性质 | 具体断言 |
|---|---|
| 004.19 (1) | 「hard ceiling caps file count」—— `maxFiles:3, satisfiedConfidence:2` ⇒ `selected.length===3` 且 `stopReason==='budget_full'` |
| 004.19 (2) | 「diminishing returns stops before the ceiling」—— `marginalFloorRatio:0.2` 下 $2\le|S|<4$ 且 `stopReason==='diminishing_returns'` |
| 004.19 (3) | 「confidence satisfied stops early on a strong hit」—— `confidenceScale:18` ⇒ `stopReason==='confidence_satisfied'` 且 `r.confidence >= 0.85` |
| 004.19 (4) | 「always emits a stopReason; empty → no_candidates」—— `applyBudget([])` 得 `no_candidates`；单候选 + 不可达满足线得 `exhausted` |
| 004.20 | 「enforceBudget clamps an external selection within the ceiling & universe」—— `['c.js','a.js','ghost.js','b.js']` + `maxFiles:2` ⇒ `['c.js','a.js']`，`ghost.js` 被结构性滤除 |
| 004.20 | 「model refinement stays within candidate universe & budget」「model planner failure falls back to deterministic floor」 |
| 004.18 | 「exact symbol hit ranks above filename-only match」「partial symbol match maps a base identifier to its longer .ai symbol」「directory + extension hints add to score, recentFiles boosts」 |
| 管线 | 「end-to-end deterministic plan maps task → .ai/ files with a stop」「no .ai/ → still produces a plan from signals + globs」「absent .ai/ → ok:false, never throws」 |
| 搜索计划 | `src/services/domain/session/contextScope/searchPlanBuilder.test.js`（**与源码同目录**，共 15 个 `test(`）+ `tests/contextScope/taskSignalExtractorAnchorHoist.test.js`（6 个 `test(`） |

**接入点**：`domain/session/contextScope/index.js`（`planScope`；`MODEL_TIMEOUT_MS` 是模块级
常量、**未导出**）、
`.../taskSignalExtractor.js`（`extractSignals` / `STOPWORDS`）、
`.../aiMapIndex.js`（`buildIndex` / `lookup`）、
`.../scopeRanker.js`（`rankCandidates` / `WEIGHTS`）、
`.../budgetController.js`（`applyBudget` / `enforceBudget` / `DEFAULTS`）、
`.../searchPlanBuilder.js`（`buildSearchPlan` / `_escapeRe`）。

> **私有符号注（锚点真实性）**：以下符号在源码中存在但**未随 `module.exports` 导出**，
> 本文只把它们当**读码锚点**，不当「接入点」：
> `taskSignalExtractor.js` 的 `classifyIntent`（:216，仅在 :289 内部调用）与
> `RE_CAMEL`/`RE_SNAKE`/`RE_FILE`（:115-118）—— 导出表为 `{ extractSignals, STOPWORDS }`（:293）；
> `budgetController.js` 的 `_confidence`（:36）—— 导出表为 `{ applyBudget, enforceBudget, DEFAULTS }`（:151）；
> `searchPlanBuilder.js` 的 `EXTERNAL_MARKERS`（:18）—— 导出表为 `{ buildSearchPlan, _escapeRe }`（:103）；
> `scopeRanker.js` 的 `PARTIAL_MIN_LEN`（:38）—— 导出表为 `{ rankCandidates, WEIGHTS }`（:197）。
> 对照 `scoring.js:550` 的 `_internals{…}` 与 `contextScope/index.js:121` 的
> 「re-export internals for targeted testing」可见本仓确有开放内部符号的惯例，但这几处未跟进。

---

## 7. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\$\Delta\$+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}
$$

### 7.1 本域的哪些局部度量是 $J$ 的**分量**

| $J$ 分量 | 本域载体 | 有界化手段 | 守住它的测试 |
|---|---|---|---|
| $\lambda_\text{tok}\Delta\text{tok}$ | 读取集 $S$ 的 token 量、注入块长度 | `budgetController` 的 `maxBytes`=256KiB 与 `maxFiles`=8；`cognitiveSnapshot` `DEFAULT_WINDOW`=131072；`compact` `DEFAULT_PRESERVE_RECENT`=10 / `MIN_MESSAGES_FOR_COMPACTION`=20 / `compressionEngine` `MAX_ENTITIES`=12 | 「hard ceiling caps file count」；`embeddingDegrade` 「注入块在后端断掉时与旧行为一致」 |
| $\lambda_\$\Delta\$$ | embedding 调用次数 | 侧车缓存按内容 hash 失效 ⇒ 只为新/改动记忆付费；单回合 `embedBudget`=32 | 「侧车缓存：第二次查询只嵌入 query 本身，不重嵌任何记忆」「内容改了 ⇒ 只重嵌改动的那一条」 |
| $\lambda_\text{time}\Delta t$ | 检索与嵌入耗时 | 单回合嵌入预算（防冷启动卡顿）；`embeddingClient` 可用性带 TTL 缓存；后端不可达即快速失败 | 「单回合嵌入预算有界：冷启动不会把全部记忆一次嵌完」「后端断掉 ⇒ 一次 rankMemories 不会拖慢对话（快速失败，非超时等待）」 |
| $\lambda_\text{risk}\mathrm{Risk}$ | 工具误触概率 | 意图三段光谱 = Risk 的离散化；chat/confirm 拦截即把该步 Risk 归零 | 「门控开 + chat 带意图 → 拦截,handler 绝不执行」「歧义带不自动执行，dispatch 仅产出确认请求」 |

### 7.2 哪些是**约束**（即可行性集 $A(s)$ 的裁剪，不是 $J$ 的加项）

- `budgetController.DEFAULTS` 的 `maxFiles` / `maxBytes` / `marginalFloorRatio` / `satisfiedConfidence`
  —— 本域对应 CB-SSP 的 $a_t\in A(s_t)$，是**硬**天花板而非软罚分。
- `enforceBudget` 的「候选全集」限制 —— 与 CB-SSP 的约束投影 $\Pi_{\mathcal C}$ 同型：
  外部（模型）选择被裁回可行集内，且失败即回退确定性选择。
- `NO_VERB_CAP`=0.69 与 `BAND_EDGES` 的 $\{0.3,0.7\}$ —— **先验硬约束**，
  不是从数据学到的门。它们**不是**似然比检验门，也与 Neyman-Pearson 引理**不等价**：
  $c$ 是 `intentSpectrumAnalyzer._score` 里指示特征的线性加权和（权重 `intentLexicon.js:22-32`），
  既不是似然比，也没有 $H_0/H_1$ 两个假设与两个分布，引理在此无可施对象（正面版见 §8 C 档第 7 条）。
  可核实的算术事实是三段**并不窄**：
  $\mathrm{width}(\texttt{chat})=0.3$、$\mathrm{width}(\texttt{confirm})=0.4$、
  $\mathrm{width}(\texttt{execution})=0.3$ —— 最宽的是 confirm 带，execution 与 chat **等宽**。
  任何「execution 带更窄所以更保守」的宽度对比都是与算术相反的循环论证。
  真正的不对称在**门的位置与上限的方向**（命题 004.12 的算术核对）：
  跨过 $0.3$ 只需一个 $0.2$ 权重的弱特征，跨过 $0.7$ 必须含 $0.45$ 权重的主动特权动词且被 $0.69$ 兜底；
  这个不对称再由 `intentCalibration` 的单向降档算子在运行时加强。
- `intentCalibration` 的单向降档 —— 约束的**单调收紧算子**：校准只能把可行集裁小，不能放大。
- `_envNum` 的 clamp 区间（如 `SEM_FLOOR∈[0,0.99]`、`SEM_WEIGHT∈[0,1]`）——
  保证凸组合系数恒在单纯形上，是 $J$ 分量合法性的前置条件。

### 7.3 哪些是**终势** $\Phi(s_T)$

本域**没有**显式命名的 $\Phi$。最接近的两个终止判据是：

- `stopReason ∈ {exhausted, confidence_satisfied}` —— 「证据已充分」作为读取阶段的终止势；
- `distiller.analyze` 的 `keep` 集 —— 「值得保留」作为遗忘阶段的终止势。

二者都未与 CB-SSP 的 $\Phi$ 对齐（后者是「未满足验收项数 × 大常数」），
故本域的终止判据目前**不能**折算成 $J$ 的同一量纲单位（缺口，见 §8 C 档）。

### 7.4 一句话

本域是 CB-SSP 的**观测算子与前置决策门**：它不产生新的目标函数，
只把 $g$ 的四个代价分量变成可测、有界、可断崖降级的局部度量（§7.1），
把 $\lambda_\text{risk}$ 变成可判定的硬门（§7.2），并留下一个尚未闭合的 $\Phi$（§7.3）。

---

## 8. 未建模项与缺口台账

### A 档 —— 已实现且有性质证明（有测试锚点）

| # | 性质 | 证明载体 |
|---|---|---|
| 004.1 | 零词法重叠 ∧ 余弦不越地板 ⇒ 召回空集 | `vectorRecallQuality.test.js:668`、`recallUnified.test.js:55`、`embeddingDegrade.test.js:201` |
| 004.2 | 凸组合值域 $[0,\rho]$、并集非后置重排、开向量不倒退 | `vectorRecallQuality.test.js:497,472,657` |
| 004.3 | 加性平滑 $L$ 是池级共同正因子 ⇒ 只动配比、不动两个子池的内部次序 | `vectorRecallQuality.test.js:560`（固定 `nowMs`，比较 `vectorScore===0` 条目） |
| 004.4 | F4 逐字节降级（同式非近似） | `embeddingDegrade.test.js:145,166` |
| 004.5(a) | 降级段是纯函数：`LEX_SOFT` 改动对输出深相等无影响 | `vectorRecallQuality.test.js:566-572` |
| 有界性 | 单回合嵌入预算、侧车按内容 hash 失效 | `vectorRecallQuality.test.js:595,613,633` |
| 004.7 | permanent 层三条规则统一硬免疫；门控关逐字节回退 | `distiller.test.js` 三条 |
| 004.9 | 遗忘可逆（归档 + 不覆盖同名活文件） | `distiller.test.js` 四条 |
| 004.10 | priming 查询无关；`rankMemories("")` 仍空 | `rankForPriming.test.js` |
| 004.11 | overlap coefficient $\ge$ Jaccard | `topicSwitch.test.js` |
| 004.12 | 无主动特权动词 ⇒ $c\le0.69$，绝不单关键词入执行带 | `intentArbiter.test.js:78` |
| 004.13 | 疑问句整体衰减，祈使 $\gg$ 疑问 | `intentArbiter.test.js:62` |
| 004.14 | 否定语境剥夺特权动词提权；门控关字节回退 | `intentArbiter.test.js:89,96,103,109` |
| 004.15 | 历史校准结构上单向降档，绝无升档路径 | `intentCalibration.test.js:66`、`intentArbiter.test.js:284,296` |
| 004.16 | 三沙箱副作用沿带非降；确认沙箱零风险 | `intentArbiter.test.js:152,161` |
| 004.17 | 意图闸零介入契约（无 intentText / 门控关 ⇒ 逐字节回退） | `toolCalling.intentArbiterWiring.test.js:79,87` |
| 生产侧闭环 | `traceContext.intentText === originalUserMessage` | `toolUseLoop.intentTextWiring.test.js:49` |
| 004.19 | 五态终止枚举恒存在，$|S|\le N_\max$ | `contextScopePlanner.test.js:145,152,162,169` |
| 004.20 | 模型精裁回候选全集与硬天花板；失败回退确定性 | `contextScopePlanner.test.js:175,227,242` |
| 004.18 | 每个非零分数可逐项溯源 | `contextScopePlanner.test.js:112,124,135` |

### B 档 —— 已实现但性质未证明

1. **`confidence` 不是概率。** $\mathrm{conf}=1-e^{-\sum\mathrm{sc}/18}$ 有 CDF 解释，
   但未做任何概率校准（无 Platt scaling / isotonic）；且 $\sum\mathrm{sc}$ 无上界、无归一化，
   量纲随候选集规模漂移 ⇒ `satisfiedConfidence=0.85` 在不同任务上不是同一个概率。
2. **`scopeRanker.WEIGHTS` 不可跨任务比较。** 线性可加、无归一化、无上界；
   权重是 `Object.freeze` 常量（`scopeRanker.js:25-36`），**不经 env**（调用方只能整份传 `budget`
   覆盖 `budgetController`）；`PARTIAL_MIN_LEN=5`（:38）同为未导出私有常量。
3. **近重复聚类的顺序无关性未证。** 命题 004.8：$A\approx B$、$B\approx C$ 但 $A\not\approx C$ 时
   归属取决于 $\mathrm{val}$ 序；算法是对阈值图的贪心代表匹配而非连通分量分解，$O(n^2\cdot|T|)$。
4. **`LEX_SOFT=6` 无理论来源。** `scoring.js:124-131` 自述是拿「20 记忆 / 5 改述查询」固定用例
   实测拍定的（$\mathrm{kw}=3/\cos=0$ 与 $\mathrm{kw}=0/\cos=1.0$ 曾同得 $0.5$ 导致语义命中掉出 Top-3），
   无灵敏度分析、无分布推导。
5. **`SEM_FLOOR=0.35` / `SEM_WEIGHT=0.5` 无出处论证。** 遵守零硬编码（env 可覆写），
   但默认值本身在代码与设计文档中都找不到论证链条。
6. **`topicSwitch` 阈值 $0.12$ 是经验间隔内的取值，不是中点。** 注释给的同话题 $\ge0.14$、
   新话题 $\le0.08$ 是点估计，无分布模型、无 ROC。注意 $0.12$ **不是**两端点的算术中点
   （$(0.14+0.08)/2=0.11\ne0.12$）；源码注释（`topicSwitch.js:14-15`）只写「干净切分」，
   没有「中点」二字 —— 早期文档版本误加且算错，现已按源码更正。
7. **意图权重和超出值域。** $0.1+0.45+0.2+0.2+0.2+0.1=1.25>1$（互斥分支使可达上界为 $0.8$），
   靠 `Math.min(1,·)` 截断 ⇒ 线性叠加模型本身超出 $[0,1]$。
8. **在线校准是单边的。** `intentCalibration` 只消费 `FALSE_TRIGGER_SIGNALS` 样本、只降档；
   `MISS_SIGNALS`（漏判）样本被注释明确写为「仅留人工审阅」，不参与自动路由。
9. **BM25 / TF-IDF 的概率排序原理未落地。** `keywordScore` 只有字段权重 $(3,2,1,1)$ 与词频重叠，
   无 IDF 文档频率项、无 BM25 的 $k_1/b$ 饱和与长度归一化参数。
10. **ANN 结构不存在。** `vectorRecall` 是全量线性扫 + 侧车全量缓存，`embeddingClient` 无 HNSW；
    「向量空间几何」目前只用到余弦一个算子。
11. **`model_refined` 分支的语义不一致（读码可见）。** `contextScope/index.js:94` 把 `stopReason`
    覆写成 `'model_refined'`，但返回的 `confidence` 仍是确定性 $\sum\mathrm{sc}$ 的值
    ⇒ 精修后的置信度与 `selected` 集合不再对应。`'model_refined'` 也不在
    `budgetController` 的五态枚举内。
12. **意图闸是 fail-open。** `toolCalling.js:2241-2243` 的 catch 在意图层加载/裁决异常时
    落回既有管线（下游权限/网关/锁仍把关），而非 fail-closed。这是明确的注释设计决策，
    但与 CB-SSP 约束格的 fail-closed 姿态不同，残留「意图层故障即静默失效」的窗口。
13. **`MODEL_TIMEOUT_MS = 4000` 是唯一不经 env 的硬编码时长**（`contextScope/index.js:33`）。
    但它**有调用方注入通道** `input.modelTimeoutMs`（`index.js:78-81`）——「无注入通道」的说法不成立。
14. **`compact` 阈值不经 env。** `DEFAULT_PRESERVE_RECENT=10` / `MIN_MESSAGES_FOR_COMPACTION=20` /
    `windowSize=10` / `MAX_ENTITIES=12` 是命名常量 + 调用方注入，无 env 覆写通道。
15. **`noteHits` 只写不读。** `vectorRecall.noteHits` 全路径 try/catch 且默认关
    （`KHY_MEMORY_VECTOR_HITS`），注释明确写「冷落降权第 3 档不实施，先积累数据」
    ⇒ 为期望增益准备的数据尚未被任何读者消费。
16. **`dreamPromote` 门槛无推导。** `DEFAULT_MIN_SCORE=0.9` / `DEFAULT_MAX_PER_RUN=3`
    无出处论证（env 可覆写）。
17. **「$\mathrm{score}$ 序 ≡ $\mathrm{kw}$ 序」不成立（读码可见）。** 命题 004.3 已按代码收紧为
    「$L$ 是池级共同正因子」；剩下的强版本需要 $\rho$ 在池内恒定（同 tier、同龄、同 `nowMs`）。
    一般情形下排序键是 $\mathrm{kw}(m)\rho(m)$，$\rho$ 逐条不同 ⇒ 次序可被新近度反转。
    `vectorRecallQuality.test.js:560` 只断言了不同 `LEX_SOFT` 下纯词法条目**之间**的次序不变
    （固定 `nowMs`），从未断言「次序等于 $\mathrm{kw}$ 次序」；文档早期版本把该弱结论写成了强命题。
18. **`rankMemories` 的跨调用确定性不存在（读码可见）。** 命题 004.5 已收紧为「固定侧车状态下确定」。
    混合路径首次冷调用会走网络补嵌与侧车读写，$\mathcal P_\text{sem}$ 从「≤32 条已有向量」跳到
    「全量」，故相同 $(\text{query},\text{entries},\text{nowMs})$ 在不同侧车状态下可给出不同排序。
    这是设计上的热启动语义而非缺陷，但「两次相同输入必得相同输出」的强表述为假。
19. **换话题门控的原始/筛后不对称（读码可见）。** `isTopicSwitch` 的大小门控读**未筛停用词**的
    原始集合，相似度读**筛后**集合（§4 已按代码写定义）。于是「当前消息筛后为空」
    （如 $A_\text{raw}=\{\texttt{的},\texttt{了}\}$）会得到 $\mathrm{ovl}=0<\theta\Rightarrow$ **true**，
    而非 false。若要把「绝不因空输入放行」做成真，需把 `_minTokens` 门控移到筛选之后 ——
    那是行为变更，未落码。
20. **`NO_VERB_CAP` 与 `BAND_EDGES` 无推导。** 二者是 `intentLexicon.js:19-31` 的
    `Object.freeze` 先验常数，**不经 env**、无代价模型、无 ROC（§7.2 已把「Neyman-Pearson 等价」
    的错误说法删去；正面推导见 C 档第 7 条）。

### C 档 —— 仅是提案（**不是事实，未落码**）

1. **精度加权凸组合。** 用「词法证据强度」自适应 $w_\text{lex}/w_\text{sem}$
   （等价于精度加权平均或 Dempster-Shafer 证据合成），替代当前常数 $0.5/0.5$。
   `_lexNorm` 的加性平滑已是在模糊地做这件事，但无理论名目、无自适应律。
2. **生存函数的参数估计。** 用 `vectorRecall.noteHits` 的命中数据对 $H_\tau(\text{type})$
   做 MLE，替代当前查表常数。
3. **阈值图的传递性分析。** 用连通分量或传递闭包替代贪心代表选择，
   使聚类结果与遍历顺序无关（命题 004.8 的正面版）。
4. **价值分的信息论下界。** 把 $\mathrm{val}(m)$ 写成「保留该记忆的期望信息量」的下界。
5. **KL 偏离度量。** 查询分布 vs 记忆库分布的偏离度。
   **全仓 `memory/` 与 `intentArbiter/` 域目前没有任何香农熵、互信息、KL 散度实现** ——
   本域只有 Jaccard / overlap / cosine / 指数衰减四类算子。
6. **期望信息增益最大化的主动召回。** 目标函数
   $\arg\max_m \mathbb{E}[\text{下游决策不确定性的减少}]$；当前 `rankMemories` 是静态加权和，
   不估计「再读一条记忆能改变多少下游决策」。
7. **Neyman-Pearson 重述三段光谱。** 把 $\{0.3,0.7\}$ 与 $0.69$ 上限推导为
   代价不对称下的似然比检验门，而非先验常数。
   **为什么现在证不了**：(a) 需要先把 $c$ 变成似然比，而它是线性加权和，须另设 $H_0/H_1$
   与两个分布；(b) 需要两类错误的代价比，代码与文档中都没有标定；(c) 需要似然比在
   $H_0/H_1$ 下的分布，本域无任何分布模型（见 B 档第 6 条）。
8. **`confidence` 的概率校准。** Platt scaling / isotonic regression，
   使 `satisfiedConfidence` 成为跨任务可比的真概率。
9. **BM25 的 $k_1/b$。** 词频饱和与长度归一化参数落地。
10. **HNSW / 分层导航。** 替换全量线性扫。
11. **终势 $\Phi$ 的对齐。** 把本域的终止判据折算成 CB-SSP $J$ 的同量纲单位。
12. **联合装决目标函数（提案，非实现）。** 一个诚实的联合形式必须先把量纲不同的目标折进同一个 $J$：
    $$
    \max_{S,q,\sigma}\;
    \lambda_\text{tok}\Delta\text{tok}(S)+\lambda_\$\Delta\$(q)+\lambda_\text{time}\Delta t(q)
    +\lambda_\text{risk}\mathrm{Risk}(\sigma)+\lambda_\text{irrev}\mathrm{Irrev}(S)
    \quad\text{s.t.}\quad |S|\le N_{\max},\ \sum_{m\in S}|m|\le B_{\max},\ \sigma\in\{\texttt{chat},\texttt{confirm},\texttt{execution}\}
    $$
    **目前证明不了它是代码在解的问题**，三条理由：
    (1) `_confidence(sumScore, scale)=1-e^{-sum/scale}` 的唯一实参是 scopeRanker 的候选文件分
    $\mathrm{sc}(f)$（`scopeRanker.js:25-36`），全仓没有任何地方把记忆 $\mathrm{score}_q(m)$
    代进这个指数 ⇒ 「证据累积」的对象在两层之间被偷换了；
    (2) 约束 $\sigma\ne\texttt{chat}\ \wedge\ \sigma\ne\texttt{confirm}$ 在数学上等于
    $\sigma=\texttt{execution}$，与 §5 的三段路由（`BAND_EDGES` 0.3/0.7）和「chat 带占 $[0,0.3)$」
    直接冲突；
    (3) 即便只留前两条预算约束，目标 $1-e^{-\sum\mathrm{sc}/\kappa}$ 对 $\sum\mathrm{sc}$
    严格单调递增 ⇒ argmax 退化为「在 $|S|\le N_{\max}$ 内取 $\mathrm{sc}$ 最大的若干条」这一
    **平凡贪心解**，不含任何权衡，因而不可能是代码实际在做的事（代码做的是顺序接受 + 首个满足即停）。
    故 §0 的总览按「三个串行阶段」书写，不写联合 argmax。

---

## 9. 零硬编码原则

**原则**：本域所有阈值、权重、时长、预算上限一律经 **env + 命名常量默认值** 两层落地，
且默认值与旧行为**逐点等价**（门控关闭时返回原式的副本 / 原分值，而非近似值）。
以下为已逐条核实的 env 清单（默认值即旧行为）：

| 模块 | env | 默认 | clamp |
|---|---|---|---|
| `scoring.js` | `KHY_MEMORY_VECTOR_FLOOR` | 0.35 | $[0,0.99]$ |
| `scoring.js` | `KHY_MEMORY_VECTOR_WEIGHT` | 0.5 | $[0,1]$ |
| `scoring.js` | `KHY_MEMORY_VECTOR_POOL_FACTOR` | 4 | $[1,50]$ |
| `scoring.js` | `KHY_MEMORY_LEX_SOFT` | 6 | $[0,1000]$ |
| `scoring.js` | `KHY_MEMORY_HALFLIFE_DAYS` | 30 | $\ge0.001$ |
| `scoring.js` | `KHY_MEMORY_HALFLIFE_SHORT_DAYS` | 1 | $\ge0.001$ |
| `scoring.js` | `KHY_MEMORY_TIER_HALFLIFE` | on | on/off |
| `vectorRecall.js` | `KHY_MEMORY_VECTOR_RECALL` | on | on/off |
| `vectorRecall.js` | `KHY_MEMORY_VECTOR_EMBED_PER_TURN` | 32 | $[1,512]$ |
| `vectorRecall.js` | `KHY_MEMORY_VECTOR_SNIPPET_CHARS` | 500 | $[80,8000]$ |
| `vectorRecall.js` | `KHY_MEMORY_VECTOR_HITS` | **off** | on/off |
| `distiller.js` | `KHY_MEMORY_MIN_BODY_CHARS` | 12 | $\ge0$ |
| `distiller.js` | `KHY_MEMORY_DUP_THRESHOLD` | 0.82 | $>0$ |
| `distiller.js` | `KHY_MEMORY_DISTILL_INTERVAL_DAYS` | 7 | $>0$ |
| `distiller.js` | `KHY_MEMORY_STALE_DAYS_{USER,FEEDBACK,REFERENCE,PROJECT}` | 3650/540/365/180 | $>0$ |
| `distiller.js` | `KHY_MEMORY_STALE_DAYS` | 365 | $>0$ |
| `memoryTier.js` | `KHY_MEMORY_TIERS` | on | on/off |
| `topicSwitch.js` | `KHY_MEMORY_TOPIC_SWITCH_OVERLAP` | 0.12 | $[0,1]$ |
| `topicSwitch.js` | `KHY_MEMORY_TOPIC_SWITCH_MIN_TOKENS` | 2 | $>0$ |
| `dreamPromote.js` | `KHY_MEMORY_DREAM_PROMOTE` / `_MIN_SCORE` / `_MAX` | on / 0.9 / 3 | — |
| `intentSpectrumAnalyzer.js` | `KHY_INTENT_NEGATION` / `KHY_INTENT_PREPROCESS` | on | on/off |
| `intentCalibration.js` | `KHY_INTENT_CALIBRATION` / `_MIN` | on / 0.6 | $(0,1]$ |
| `toolCalling.js` | `KHY_INTENT_ARBITER` | **off** | 仅 `'on'` 启用 |
| `cognitiveSnapshot` | `KHY_CONTEXT_TOKEN_LIMIT` | 131072 | $\ge1$ |

**诚实的偏离（登记在案，不假装合规）**：
`MODEL_TIMEOUT_MS=4000`（`contextScope/index.js:33`）、`scopeRanker.WEIGHTS`（含未导出的
`PARTIAL_MIN_LEN`）、`budgetController.DEFAULTS`、`searchPlanBuilder` 的 `maxGrep/maxGlob`
（默认 8/8，`searchPlanBuilder.js:48-49`）、`compact` 的四组阈值
均为命名常量但**不经 env**。其中除 `MODEL_TIMEOUT_MS` 外四者**均有调用方注入通道**
（`input.modelTimeoutMs` 亦然，见 `contextScope/index.js:78-81` 的
`Number(input.modelTimeoutMs) || MODEL_TIMEOUT_MS`）—— 故 §8 B 档第 13 条「唯一不经 env 的
硬编码时长」的措辞成立，但「无注入通道」不成立，此处按实测更正。
这些是 §8 B 档第 2、13、14 条的实体，不是零硬编码的反例而被忽略，而是已知待收敛项。

---

## 附：命题 → 测试 索引

| 命题 | 测试文件（`core/runtime/node/backend/tests/`） | 关键断言 |
|---|---|---|
| 004.1 | `services/memoryEngine/vectorRecallQuality.test.js` + `recallUnified.test.js` + `embeddingDegrade.test.js` | 零重叠 ∧ 零语义 ⇒ 空；降级不放宽门槛 |
| 004.2 | `services/memoryEngine/vectorRecallQuality.test.js` | 并集非后置重排、地板丢弃、开向量不倒退 |
| 004.3 | `services/memoryEngine/vectorRecallQuality.test.js:560` | 加性平滑 $L$ 是池级共同正因子 ⇒ 不动纯词法条目之间的次序（**不**等于「序 ≡ $\mathrm{kw}$ 序」，见 B 档第 17 条） |
| 004.4 | `services/memoryEngine/embeddingDegrade.test.js:145,166` | 与 `enableVector:false` / 总开关 off 深相等 |
| 004.5 | `services/memoryEngine/embeddingDegrade.test.js:145,166` + `vectorRecallQuality.test.js:595,613` | 降级段纯函数；混合段跨调用有状态跃变（固定侧车状态下确定） |
| 004.7 | `services/memoryEngine/distiller.test.js` | permanent 免疫 + 门控关失去免疫 |
| 004.9 | `services/memoryEngine/distiller.test.js` | 归档/恢复/不覆盖同名活文件 |
| 004.10 | `services/memoryEngine/rankForPriming.test.js` | 查询无关排序 + `rankMemories("")` 仍空 |
| 004.11 | `services/memoryEngine/topicSwitch.test.js` | overlap 门控判定 |
| 004.12 | `services/intentArbiter/intentArbiter.test.js:78` | 堆叠多关键词仍封顶 0.69 |
| 004.13 | `services/intentArbiter/intentArbiter.test.js:62` | 同特征疑问句整体衰减 |
| 004.14 | `services/intentArbiter/intentArbiter.test.js:89,109` | 否定降级 + 门控关字节回退 |
| 004.15 | `services/intentArbiter/intentCalibration.test.js:43,58,66` + `intentArbiter.test.js:284,296` | 绝无升档路径；漏判不升档；执行带不被改写 |
| 004.16 | `services/intentArbiter/intentArbiter.test.js:152,161` | 确认沙箱零风险 + 副作用渗入即抛 |
| 004.17 | `services/toolCalling.intentArbiterWiring.test.js:79,87` | 无 intentText 零介入；门控关逐字节回退 |
| 生产侧 | `services/toolUseLoop.intentTextWiring.test.js:49` | `intentText === originalUserMessage` |
| 004.19 | `contextScopePlanner.test.js:145,152,162,169` | 四态逐一 + `no_candidates` |
| 004.20 | `contextScopePlanner.test.js:175,227,242` | clamp 回全集与天花板；失败回退确定性 |
