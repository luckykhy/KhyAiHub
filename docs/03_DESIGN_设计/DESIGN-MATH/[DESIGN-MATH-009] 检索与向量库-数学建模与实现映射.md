<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-009 | 阶段: 设计 -->
# [DESIGN-MATH-009] 检索与向量库 — 数学建模与实现映射

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、哪条测试证明哪条性质、性质对应哪段代码」。
> 不讲动机，不复述背景。
>
> 代码锚点以仓库根为基准，前缀 `core/runtime/node/backend/src/` 与 `core/runtime/node/backend/` 在文中分别缩写为
> `src/` 与 `tests/`。$J$ 的定义沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。
>
> **本轮对抗复核后的更正纪律**：凡被复核判为假/无载体/类型不良构的断言，一律**就地改写为可证版本**，
> 并在 §15「撤回与更正登记」留下原措辞、错在哪、改成什么。删除装饰公式、补真实锚点、收窄定义域，
> 三者都算修复；**不许把假命题留在正文里当已证性质**。

---

## 0. 一页纸总览

本域不是「一个向量数据库」，而是**一条代价敏感的多路异构排序级联**：先按查询形态决定要不要付嵌入成本，再并行扇出四条结构互不相同的检索链，各自产出一个局部序，然后跨源按**源优先级键**分块合并，最后在去重门限与结果上限下截断。它外加**两个不完整的度量空间**——余弦空间真实存在于记忆域（有 embedding、有侧车缓存、有地板阈值），但索引是 $O(N)$ 全表扫描而非度量索引；词项空间是纯函数定义的有限集，没有几何结构。

### 0.1 主公式（跨源合并的字典序，不是标量全序）

$$
\begin{aligned}
S(q)\;&=\;\{\texttt{web}\;\mid\;\texttt{deps.webSearch}\}\;\cup\;\{\texttt{local-file}\;\mid\;\texttt{deps.grepSearch}\wedge\texttt{grepPattern}(q)\neq\emptyset\}\\
&\qquad\cup\;\{\texttt{local-history}\;\mid\;\texttt{deps.historySearch}\}\;\cup\;\{\texttt{local-memory}\;\mid\;\mathrm{classify}(q)=\texttt{semantic}\wedge\texttt{deps.memorySearch}\}\\[4pt]
U(q)\;&=\;\textstyle\bigcup_{s\in S(q)}\operatorname*{Top}_{\mathrm{cap}_s}\mathcal{D}_s(q),\qquad
\mathrm{cap}_{\texttt{local-*}}=10,\quad \mathrm{cap}_{\texttt{web}}=\texttt{limit}\in[1,30]\\[4pt]
\preceq_{\text{src}}\;&:\;x\preceq_{\text{src}}y\iff
\kappa_{\text{src}}(x)<\kappa_{\text{src}}(y)\ \vee\ \big(\kappa_{\text{src}}(x)=\kappa_{\text{src}}(y)\ \wedge\ x\preceq_{\mathrm{src}(x)}y\big)\\[4pt]
\mathcal{R}^{*}(q)\;&=\;\operatorname*{Top}_{k}\!\Big(\mathrm{Absorb}_{\theta}\big(\mathrm{Dedup}^{\mathrm{exact}}_{1}(\operatorname*{sort}^{\mathrm{stable}}_{\preceq_{\text{src}}}U(q))\big)\Big),\qquad k=\texttt{totalCap}=40
\end{aligned}
$$

符号说明（全部有代码载体，见 §1）：

- $\mathcal{D}_s$ 是第 $s$ 路的**候选集**（不是排序函数）——`unifiedSearch.js:198-202` 的 `normalizeWeb / normalizeLocalFiles / normalizeHistory / _normalizeMemories`。（原主公式对排序函数 $\rho_s(q,\cdot)$ 取 $\bigcup$，类型不良构，撤回登记 R-12。）
- $\operatorname*{Top}_{\mathrm{cap}_s}$ 是各路**自己的**截断：三条本地链各 `.slice(0, localCap)`（`:200-202`），web 链在 `webSearchService.js:2416` 按 `limit` 截断。**截断发生在并集之前**，这是代码的真实算子顺序。
- $\kappa_{\text{src}}(x)=\mathrm{SOURCE\_PRIORITY}[\mathrm{src}(x)]\ ??\ 9\in\{0,1,2,9\}$（`crossSourceMerge.js:31, :268`）——**整个域唯一的跨源比较键**，一个四值整数。
- $\operatorname*{sort}^{\mathrm{stable}}_{\preceq_{\text{src}}}$ 是按 $\kappa_{\text{src}}$ 的**稳定**排序（`:268`）：同源块内保留该源自己的次序。
- $\mathrm{Dedup}^{\mathrm{exact}}_{1}$ 是 Tier 1 源内精确键去重（`:282-286`，保留先到者）；$\mathrm{Absorb}_{\theta}$ 是 Tier 2 跨源 Jaccard 吸收（`:290-305`，只有 web 条目可被本地存活者吸收）；$\operatorname*{Top}_{40}$ 是 `totalCap`（`:320`）。
- $\preceq_s$ 是源 $s$ 的内部序：web 块是 $\Phi_{\text{web}}(x)=\varphi_{\text{fuse}}(x)\cdot\big(1+(Q(x)-\tfrac12)\beta\big)$ 降序（§8，注意它**不保 $\varphi$ 的序**）；三个本地块分别是 grep / FTS5 / `rankMemories` 的原序。

### 0.2 只有 web 块内部有统一标量，跨源没有

$$
\boxed{\;\Phi_{\text{web}}(x)=\varphi_{\text{fuse}}\!\left(\{r_e(x)\}_{e\in E(x)}\right)\cdot\Big(1+\big(Q(x)-\tfrac12\big)\beta\Big),\qquad \beta=0.5\;}
$$

$\varphi_{\text{fuse}}$ 与 $Q$ **只在 web 链内部计算**：`webSearchService.js:2296` 先 `_fuseRankedLists(perEngine)`，`:2327` 再 `_applyQualityRerank(merged, query)`、`:2329` `_applyAdversarialVerify(...)`，随后 `:2416` `pipelined.slice(0, limit)`。`unifiedSearch.js:204-207` 拿到四条链后只调 `merge.mergeAndDedupe(...)` 然后直接 return，**没有任何跨源重新打分**；`crossSourceMerge.js:268` 的排序键是 `(SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9)`，即纯源优先级分块，**从不比较分数**。故最终序是
`local-file → local-history → web → local-memory`（记忆条目的 $\kappa_{\text{src}}=9$，见缺口 B-10），不是任何标量的全序。

### 0.3 构件总表

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 词项代数 | 纯函数 $\mathcal{T}:\Sigma^{*}\to 2^{\mathcal{V}}$ | 确定性；$n$ 字 CJK 产出 $2n-1$ 项 | `src/services/searchTokenizer.js` | `tests/services/searchTokenizer.test.js` (7) |
| 余弦核 | 部分相似度 $\cos:\mathbb{R}^{d}\times\mathbb{R}^{d}\to[-1,1]$，维度/零向量不匹配返哨兵 $0$ | 非度量（哨兵塌缩）；三处独立实现 | `src/services/embeddingClient.js` / `src/services/vectorStore/index.js` | `tests/services/memoryEngine/vectorStore.test.js` (14) |
| 记忆混合排序 | 凸组合 $\times$ 乘性衰减 | 零分即丢弃；降级路径逐字节等价 | `src/services/domain/memory/memoryEngine/scoring.js` | `tests/services/memoryEngine/vectorRecallQuality.test.js` (13) |
| 分层半衰期 | $\rho(a,\text{tier})=2^{-a/H(\text{tier})}$ | 对年龄单调不增；permanent $\Rightarrow\rho\equiv1$ | `scoring.js :: recencyMultiplier` | 同上 |
| 代价敏感路由 | 7 条正则的 OR（无偏单层感知机） | exact $\Rightarrow$ 嵌入成本为 $0$（不是「花了再扔」） | `src/services/domain/query/search/unifiedSearch.js` | `tests/services/unifiedSearch.test.js` (19) |
| RRF 融合 | $\sum_e w_e/(K+r_e)$，$r_e$ 从 $0$ 起 | 有界、对 $r_e$ 单调降、共现增益 $K$-自由 | `src/services/webSearchService.js :: _fuseRankedLists` | `tests/webSearchParsers.test.js` (43，其中 RRF 共识 5 项) |
| 质量重排 | 乘性调节 $\varphi\cdot(1+(Q-\frac12)\beta)$ | 相对扰动 $\le\beta/2$；**非保序，可逆转** | `src/services/domain/query/search/searchQualityEnhancer.js` | 无直接单测（缺口 B-2） |
| 多样性指数 | Gini-Simpson $1-\sum_i p_i^{2}$ | 全同源 $\to0$、全异源 $\to1-\frac1N$ | `src/services/domain/query/search/searchAdversarialVerifier.js` | 无直接单测（缺口 B-2） |
| 跨源去重 | Jaccard 门限 $\theta$ + 源优先全序 | 本地必胜，与输入顺序无关 | `src/services/domain/query/search/crossSourceMerge.js` | `tests/services/crossSourceMerge.test.js` (12) |
| RAG 双打分 | 两条线性形式，会话形式权重和为 $1$ | 覆盖率门限：$<0.5$ 丢、$<1$ 降权 | `src/services/ragRetrievalService.js` | `tests/ragRetrievalService.test.js` (14) + `tests/services/ragRetrievalService.test.js` (3) |
| token 装箱 | 贪心首次适应 + 页脚预留 | $\mathrm{tokenCount}\le B$ | `src/services/domain/build/repoMap/repoMapRenderer.js` | `tests/services/repoMap/repoMapRenderer.test.js` (7) |
| 范围打分 | 整数权重线性打分 | 可解释（每条得分带 `reason`） | `src/services/domain/session/contextScope/scopeRanker.js` | 无直接单测（缺口 B-2） |
| 有界与缓存 | 内容寻址缓存 + 四道 env 钳位上限 | 越界即降级而非崩溃 | `memoryEngine/vectorStore.js` / `vectorRecall.js` | 同上 vectorStore.test.js / vectorRecallQuality.test.js |

### 0.4 统一性论断（更正后）

原文的「十二条链上的所有权重最终折成一个可全序比较的标量 $\Phi$，整条级联是保序复合」是**假的**，已撤回（撤回登记 R-3）。准确表述分三层：

1. **每条链内部**各自把一个局部证据折成**一个局部可比的标量**：词项重叠强度（$\mathrm{kw}$）、余弦超出地板的部分（$\operatorname{semNorm}$）、半衰期衰减（$\rho$）、RRF+质量（$\Phi_{\text{web}}$）、参考分（$|\mathrm{symbols}|$）、整数权重和（`scopeRanker`）。这些标量**互不可比**——它们的分母、定义域、单位全都不同。
2. **跨源**唯一的比较键是四值整数 $\kappa_{\text{src}}\in\{0,1,2,9\}$（`crossSourceMerge.js:268`）。这是**分块字典序的第一键**，不是分数。
3. 因此整条级联**不是保序复合**，而是「局部标量序 → 源优先级分块 → 截断」的复合。「证据更强 ⇒ 排名不降」在本域**不是定理**：它在 web 块内部尚且被质量重排打破（命题 009.14），跨源则被 $\kappa_{\text{src}}$ 完全推翻——一条满分的 `local-memory` 条目排在任意 web 条目之后，只因为 $9>2$（缺口 B-10）。

**它与 CB-SSP 的 $J$ 共享的骨架**仅在于：两侧都把「代价」与「风险」做成显式标量、把「预算」做成上限（§14）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $q$ | 查询原文（未经分词，路由信号必须在分词前读） | `unifiedSearch(query, deps)` 的 `query`；`classifyQuery` 的入参 |
| $\mathcal{T}(\cdot)$ | 词项化：字符串 $\to$ 去重词项集合（**仅三处消费者，见 §2**） | `searchTokenizer.js :: tokenizeForSearch` |
| $\mathcal{D}_s$ | 第 $s$ 路检索的候选域（集合，非排序函数） | `deps.webSearch` / `deps.grepSearch` / `deps.historySearch` / `deps.memorySearch`（`localBrainService.js:2362-2405` 注入真身） |
| $\rho_s$ | 第 $s$ 路的局部排序函数 | `webSearchService.searchUnified` / `grep.execute` / `sessionSearchIndex.searchMessages` / `memoryEngine.retrieveProactive` |
| $\cos(u,v)$ | 余弦相似度 | `embeddingClient.js :: cosine`；`vectorStore/index.js :: _cosineSimilarity`（两份逐字重复） |
| $\kappa_{\text{src}}$ | 源优先级键，跨源唯一比较键，取值 $\{0,1,2,9\}$ | `crossSourceMerge.js :: SOURCE_PRIORITY`（:31）+ `?? 9`（:268） |
| $F$ | 语义地板：余弦低于它 ⇒ 语义项贡献 $0$ | `scoring.js :: semFloor()`，默认 `SEM_FLOOR_DEFAULT=0.35`，钳 $[0,0.99]$ |
| $W_{\text{lex}},W_{\text{sem}}$ | 混合权重，$W_{\text{lex}}=1-W_{\text{sem}}$ | `scoring.js :: semWeight()`，默认 `0.5`，钳 $[0,1]$ |
| $L$ | 词法归一化的加法平滑常数 | `scoring.js :: lexSoft()`，默认 `LEX_SOFT_DEFAULT=6`，钳 $[0,1000]$ |
| $H(\text{tier})$ | 分保留层的衰减半衰期（天） | `scoring.js :: _halfLifeDays(tier)`（:174-186），permanent $=\infty$ / cross_session $=30$ / short_term $=1$ |
| $K$ | RRF 融合常数 | `webSearchService.js :: _rrfK()`（:689-692），默认 `60`（`KHY_SEARCH_RRF_K`） |
| $w_e$ | 引擎先验权重 | `webSearchService.js :: ENGINE_REGISTRY`（**定义在 :2170**，权重表 :2171-2176：baidu 1.0 / bing-cn 0.95 / duckduckgo 0.9 / mojeek 0.88 / sogou 0.85 / so360 0.8）；`mojeekEngine.js :: MOJEEK_WEIGHT=0.88` |
| $\theta$ | 跨源近重复 Jaccard 门限 | `crossSourceMerge.js:250`，`KHY_XSRC_DEDUP_JACCARD` 默认 `0.82`，钳 $[0,1]$ |
| $k$ | 结果截断上限 | `scoring` `limit=5`；`vectorStore` `topK=10`；`unifiedSearch` `localCap=10` / `totalCap=40`；`webSearchService` `limit` 钳 $[1,30]$ |
| $B$ | token 预算 | `repoMapRenderer.js :: renderRepoMap({tokenBudget})`；`FOOTER_RESERVE_TOKENS=32` |
| $\beta$ | 质量调节强度 | `searchQualityEnhancer.js:597-599`，`KHY_QUALITY_BOOST_FACTOR` 默认 `0.5`，钳 $[0,2]$ |
| $Q(x)$ | 单条质量总分 $\in[0,1]$ | `searchQualityEnhancer.js :: qualityScore`（:492-570），权重 env 名见 §8 |
| $D$ | Gini-Simpson 源多样性 | `searchAdversarialVerifier.js :: sourceDiversity` |
| $\delta_i$ | 第 $i$ 名位置衰减 | `searchAdversarialVerifier.js:400`，$1-i\cdot0.03$ |
| $\nu$ | 词覆盖率降权因子 | `ragRetrievalService.js :: TERM_COVERAGE_DEMOTE=0.6`（丢弃线 `TERM_COVERAGE_DROP=0.5`） |
| $b$ | 单回合嵌入预算 | `vectorRecall.js :: embedBudget()`，默认 `32`，钳 $[1,512]$ |
| $M$ | 侧车字节上限 | `vectorStore.js :: maxBytes()`，默认 $32\,\text{MB}$，钳 $[64\text{KB},512\text{MB}]$ |
| $p$ | 侧车量化小数位 | `vectorStore.js :: _precision()`，默认 `6`，钳 $[2,17]$ |
| $\tau_c$ | 参与嵌入的正文截断 | `vectorRecall.js :: _snippetChars()`，默认 `500`，钳 $[80,8000]$ |

**零硬编码原则**：上表每一个数值都经 `env` + 命名常量双轨落地（`_envNum` / `_envInt` / `_float` + `*_DEFAULT` 常量），默认值与旧行为逐点等价；凡有合法区间的量一律 clamp（如 `semFloor` 钳 $[0,0.99]$、`embedBudget` 钳 $[1,512]$、`maxBytes` 钳 $[64\text{KB},512\text{MB}]$、`boostFactor` 钳 $[0,2]$、`rrfK` 要求 $>0$），越界取值退化为默认值而非抛错。

---

## 2. 词项代数 $\mathcal{T}$（web 侧三处共用的词项真源，**不是**全域真源）

**定义.** 设 $\Sigma$ 为 Unicode 字符集，$\mathcal{V}$ 为词项集。词项化是一个确定性纯函数
$$
\mathcal{T}:\Sigma^{*}\to 2^{\mathcal{V}},\qquad
\mathcal{T}(x)=\bigcup_{p\in\mathrm{parts}(x)}\mathrm{terms}(p)
$$
其中 $\mathrm{parts}(x)$ 是 $x$ 经小写归一后按 `[一-鿿]+|[a-z0-9_]+` 切出的连续段；对一段长 $n$ 的 CJK 段，
$$
\mathrm{terms}(p)=\{p_i\}_{i=1}^{n}\cup\{p_i p_{i+1}\}_{i=1}^{n-1},\qquad |\mathrm{terms}(p)|=2n-1
$$
对 ASCII 段 $\mathrm{terms}(p)=\{p\}$。函数经 `Set` 去重后返回。

**命题 009.1（确定性与幂等性）.** $\forall x:\ \mathcal{T}(x)=\mathcal{T}(x)$，且 $\mathcal{T}$ 对同一输入恒定返回同一集合；$\mathcal{T}$ 无 IO、无模块状态、对任意输入（含 `null`/非字符串/纯标点）不抛，返回有限集。
*证明要点*：函数体只做 `String()` 兜底、一次正则 `match`、两重循环与一次 `Set` 构造，无任何外部可变量；空匹配走 `|| []` 兜底。测试以「与原内联实现逐字等价（golden）」钉住行为不变。

**不变量/复杂度（含撤回：原「唯一真源 / 同一分母定义」为假）.** 时间 $O(|x|)$、空间 $O(|\mathcal{T}(x)|)\le O(|x|)$。
$\mathcal{T}$ 的**真实共用面只有三处**：`crossSourceMerge.js :: fingerprint`（:88-89）、`unifiedSearch.js :: buildGrepPattern`（:61）、`searchQualityEnhancer.js` 的查询/摘要词项检查（:341-343）。它**不是**记忆域召回的分词器，也**不是** RAG 的分词器。本域并存**三套互不相同的词项代数**：

| 代数 | CJK 段 | ASCII 段 | $n$ 字 CJK 段基数 | 载体 |
|---|---|---|---|---|
| $\mathcal{T}$ | 单字 + 相邻 bigram | 整词（`[a-z0-9_]+`，含下划线） | $2n-1$ | `searchTokenizer.js:30-47` |
| $\mathcal{T}_{\text{recall}}$ | **单个 CJK 字**；bigram 与别名哨兵由 `enrichTokens` 追加 | Latin 连续串 $\ge2$（`[a-z0-9]+`，**无下划线**） | base $n$；富化后 $n+(n-1)+\lvert\text{sentinels}\rvert$ | `memdir/memdir.js:639-653` + `memoryRecallTokens.js:184-203` |
| $\mathcal{T}_{\text{rag}}$ | 单字 + bigram + **trigram** | 整词 + 长度 $\ge6$ 的前 4 前缀 + `-ing` 去缀 | $3n-2$ | `ragRetrievalService.js:196-219` |

因此「$|\mathcal{T}(x)|$ 是 Jaccard 与关键词重叠二者的**同一分母定义**、本域唯一词项真源」为假，已撤回（撤回登记 R-4）。实际归属：Jaccard 的指纹用 $\mathcal{T}$；记忆域关键词重叠用 $\mathcal{T}_{\text{recall}}$（`scoring.js:219` 取 `memdir._tokenizeForRecall`、`:314` 再经 `recallTokens.enrichTokens`）；RAG 的重叠率用 $\mathcal{T}_{\text{rag}}$（`ragRetrievalService.js:413/475` 的 `_tokenize`）。§4 与 §11 的复杂度上界 $O(|\mathcal{T}|)$ 各自只对**自己那一套**成立；跨域比较「词项重叠强度」的数值**没有共同分母，不可加、不可比**（缺口 B-16）。

**测试锚点.** `tests/services/searchTokenizer.test.js`：`与原内联实现逐字等价（golden）`、`中文按「单字 + 相邻 bigram」切分、去重`、`英文/数字/下划线按整词、大小写归一`、`中英混排各自切分、整体去重`、`空 / 非字符串 / 纯标点 → 空数组，绝不抛`、`叶子模块零依赖（含注释也无 require 调用语法——防架构债扫描器误判幽灵边回退）`、`两侧导出一致：knowledgeTeachingService.tokenizeForSearch === 叶子实现`。

**接入点.** `src/services/searchTokenizer.js :: tokenizeForSearch`；消费者 `crossSourceMerge.js :: fingerprint`、`unifiedSearch.js :: buildGrepPattern`、`searchQualityEnhancer.js`。

---

## 3. 余弦核与「不完整的度量空间」

**定义.** 余弦核是 $\mathbb{R}^{d}\times\mathbb{R}^{d}\to[-1,1]$ 的**部分函数**
$$
\cos(u,v)=\frac{u\cdot v}{\lVert u\rVert\,\lVert v\rVert},\qquad
\text{若 }\dim u\neq\dim v\ \vee\ \dim u=0\ \vee\ \lVert u\rVert\lVert v\rVert=0\ \Rightarrow\ \text{返回哨兵 }0
$$

**命题 009.2（哨兵不是距离）.** 代码里的 $\cos$ 不是度量，也不是全函数。维度不匹配与零向量两种「不可比」情形与「确实正交」返回同一个值 $0$，三者不可从返回值区分。
*证明要点*：`vectorStore/index.js:59` 与 `embeddingClient.js:456` 均以 `a.length !== b.length || a.length === 0` 提前返 0，`:68`/`:469` 又以 `na === 0 || nb === 0` 返 0；返回值域内无第二信道携带「为何是 0」。这正是本域把维度守卫放在**存储层**（§13）而非比较层的原因——不同模型的向量空间不可比，必须在读取时整表作废，不能靠比较函数兜。

**命题 009.3（角距离是度量；$1-\cos$ 只是它的保序变换，不是度量）.** 记 $\hat u=u/\lVert u\rVert$、$\hat v=v/\lVert v\rVert$，$\theta(u,v)=\arccos(\hat u\cdot\hat v)\in[0,\pi]$。
- **(a)** $\theta$ 是 $S^{d-1}$ 上的度量（球面测地/角距离）：同一性、对称性显然；$\theta(u,w)\le\theta(u,v)+\theta(v,w)$ 即球面三角不等式。
- **(b)** $d(u,v)=1-\hat u\cdot\hat v=1-\cos\theta(u,v)$ 满足同一性、对称性、非负性，但**不满足三角不等式**。因为 $d$ 的三角不等式等价于
  $$
  \cos\theta_{uv}+\cos\theta_{vw}\le 1+\cos\theta_{uw},
  $$
  这是与球面三角不等式**不同**的约束，并不被它蕴含。反例：取 $S^{1}\subset\mathbb{R}^{2}$ 上 $u=(1,0)$、$v=(\cos60^{\circ},\sin60^{\circ})$、$w=(\cos120^{\circ},\sin120^{\circ})$，则
  $$
  d(u,v)=1-0.5=0.5,\qquad d(v,w)=1-0.5=0.5,\qquad d(u,w)=1-(-0.5)=1.5>1.0=d(u,v)+d(v,w).
  $$
  （等价地看变换后的不等式：左 $=0.5+0.5=1.0$，右 $=1+(-0.5)=0.5$，$1.0\le0.5$ 不成立。）
- **(c)** $f(\theta)=1-\cos\theta$ 在 $[0,\pi]$ 上**严格单调递增**（$f'=\sin\theta\ge0$），故 $d$ 与 $\theta$ 诱导**同一个序**：$d(u,v)<d(u',v')\iff\theta(u,v)<\theta(u',v')$。本域只使用这个序（排序、top-$k$、地板门限 $F$），从不使用三角不等式，因此该缺陷对运行期行为无影响——但「$d$ 是度量」这一断言为假，本文不再作此断言。
- **(d)** 由于 $\cos$ 还是部分函数（命题 009.2），$d$ 连伪度量都不是：$d(u,v)=0$ 不蕴含 $u=v$（正交、维度不匹配、零向量三种情形都给出 0）。准确叫法是**核诱导的序**。（原「$d$ 是单位球面上的度量」断言见撤回登记 R-1。）

*证明要点*：(b) 的失败不必依赖凹性——$f$ 在 $[0,\pi]$ 上先凸（$[0,\pi/2]$，$f''=\cos\theta>0$）后凹（$[\pi/2,\pi]$，$f''<0$），不是全局凹；给出一个具体三点组即足以否证全称命题。(c) 的严格单调性由 $f'=\sin\theta$ 在 $(0,\pi)$ 上为正得出。(d) 直接由命题 009.2 的哨兵塌缩得出。

**归一化措辞更正.** 原文称「代码**不做归一化**（`na`/`nb` 直接开方后相乘），所以运行期实际是缩放不变的相似度而非度量距离」——两句不能同时为真。`embeddingClient.js:472` 是 `return dot / (Math.sqrt(na) * Math.sqrt(nb));`，**除以范数之积正是归一化**：$\cos(u,v)=\hat u\cdot\hat v$，缩放不变性就是归一化的结果。`services/vectorStore/index.js:59-68`（InMemory）与 `:150-160`（File）同理。准确表述：代码不把向量**预先写回**归一形式（侧车存的是原始浮点，按 $p=6$ 位量化，`vectorStore.js:78-80`），而在**比较时**除范数；二者在排序语义上等价。原措辞已撤回（撤回登记 R-2）。

**不变量/复杂度.** 全表扫描 top-$k$：时间 $O(Nd)$、空间 $O(N)$。记忆域文件头明确记录了为什么不上 ANN：记忆量级 $10^{1}$–$10^{2}$，$200\times768\approx1.5\times10^{5}$ 次乘加在 JS 里是微秒级（`memoryEngine/vectorStore.js:9-11`；原行号 :11-13 偏移 2 行，撤回登记 R-13）。`services/vectorStore` 侧同一复杂度，且 `FileVectorStore.add` 每次 `await _saveToDisk()` 全量重写 `vectors.json` ⇒ 写入 $O(N)$。

**测试锚点.** `tests/services/memoryEngine/vectorStore.test.js`：`整表失效：model 不符 ⇒ 拿到空表（不同模型的向量空间不可比）`、`维度守卫：put 拒收与整表 dim 不一致的向量；get 也拒发`；`tests/services/memoryEngine/vectorRecallQuality.test.js`：`纯语义候选真的是"从词法池外"被捞进来的（并集，而非后置重排）`。

**接入点.** `src/services/embeddingClient.js :: cosine`（记忆域真源，`vectorRecall.js` 唯一出口）、`src/services/vectorStore/index.js :: InMemoryVectorStore._cosineSimilarity` / `FileVectorStore._cosineSimilarity`（第二、第三份逐字重复实现，仅被 `src/tools/VectorStoreTool/index.js:82` 挂成工具，未进主链；缺口 B-11）。

---

## 4. 记忆域混合排序（词法池 $\cup$ 语义池）

本节的标量记作 $\Phi_{\text{mem}}$，以区别于 §8 的 $\Phi_{\text{web}}$ 与已被撤回的「全域 $\Phi$」。

**定义.** 给定查询 $q$ 与全量候选集 $\mathcal{C}$，词法池 $\mathcal{L}=\{x:\mathrm{kw}(q,x)\ge m\}$（$m=$ `minScore`，默认 1），语义池 $\mathcal{S}$ 为按余弦降序的前 $K'=\max(k,\lfloor k\cdot f\rfloor)$ 且 $\cos>F$ 者（$f=$ `VEC_POOL_FACTOR_DEFAULT=4`）。在并集 $\mathcal{P}=\mathcal{L}\cup\mathcal{S}$ 上：
$$
\operatorname{lexNorm}(x)=\frac{\mathrm{kw}(q,x)}{\max_{y\in\mathcal{P}}\mathrm{kw}(q,y)+L},\qquad
\operatorname{semNorm}(x)=\max\!\left(0,\frac{\cos(q,x)-F}{1-F}\right)
$$
$$
\Phi_{\text{mem}}(x;q)=\big(W_{\text{lex}}\operatorname{lexNorm}(x)+W_{\text{sem}}\operatorname{semNorm}(x)\big)\cdot\rho(\mathrm{age}(x),\mathrm{tier}(x))
$$
注意 $\mathrm{kw}$ 用 $\mathcal{T}_{\text{recall}}$ 计算（§2），与 $\mathcal{T}$ 不同源。

**命题 009.4（零分即丢弃）.** 若 $x\notin\mathcal{L}$ 且 $\cos(q,x)\le F$，则 $\Phi_{\text{mem}}(x;q)=0$，因而 $x\notin\mathcal{R}^{*}(q)$。
*证明要点*：$x\notin\mathcal{L}$ 不可能进 $\mathcal{S}$（$\mathcal{S}$ 要求 $\cos>F$，`scoring.js:386`），故 $x\notin\mathcal{P}$；反过来 $x\in\mathcal{P}\setminus\mathcal{L}$ 必有 $\cos>F$，此时 $\operatorname{semNorm}>0$ 且 $\operatorname{lexNorm}\ge0$、$\rho>0$ ⇒ $\Phi_{\text{mem}}>0$。`scoring.js:419` 的 `pool.filter((m) => m.score > 0)` 把这条契约执行成代码。

**命题 009.5（加法平滑只改配比、不改序）.** 固定 $\mathcal{P}$，$\operatorname{lexNorm}$ 对 $\mathrm{kw}$ 严格单调递增 ⇒ 纯词法路径下（$W_{\text{sem}}$ 项恒 0）$\Phi_{\text{mem}}$ 的序与 $L$ 无关。
*证明要点*：$\partial\operatorname{lexNorm}/\partial\mathrm{kw}=1/(\max_{y\in\mathcal{P}}\mathrm{kw}+L)>0$（`scoring.js:145-148`），是 $\mathrm{kw}$ 的公共正仿射变换；排序在正仿射下不变。$L$ 的唯一作用是压缩整个词法池的绝对水位（把「三个高频虚词重叠」从 1.0 压下来），从而把 $\operatorname{semNorm}$ 的话语权还给语义。

**命题 009.6（降级路径逐字节等价）.** 向量不可用（`sims === null`）时
$$
\Phi_{\text{mem}}(x;q)=\mathrm{kw}(q,x)\cdot\rho(\mathrm{age}(x),\mathrm{tier}(x)),\qquad x\in\mathcal{L}
$$
与改造前的原式是同一个表达式，不是归一化近似；绝对分与 `minScore` 边界不变。
*证明要点*：`scoring.js:372-378` 直接写 `m.score = m.keywordScore * m.recency` 后 `return _sortAndCap(lexPool, limit)`，未走 $\mathcal{P}$、未走 `_lexNorm`。F4 契约由此保证「开着向量不倒退、关着向量不变化」。

**不变量/复杂度.** 一次 `rankMemories` 调用：读全量候选各一次（$\mathrm{IO}$ 与改造前相同，非命中条目被留作语义候选而非丢弃），语义侧至多嵌 $b=32$ 条新记忆（`vectorRecall.embedBudget`），覆盖率渐进上升而非首回合卡死。并集发生在截断**之后**——这是改造的全部要点（`vectorRecall.js:8-16`）。

**测试锚点.** `tests/services/memoryEngine/vectorRecallQuality.test.js`：`语义地板：低于 KHY_MEMORY_VECTOR_FLOOR 的候选拿 0 分并被丢弃`、`弱词法池不该把噪声抬到满分：完美语义命中必须压过 kw=3 的虚词重叠`、`加性平滑只动词法/语义的配比，不动纯词法结果的顺序（单调性）`、`原本词法就命中的查询，开着向量也照样命中（单调，不倒退）`、`零重叠且零语义相关的查询仍然返回空（向量层不放宽召回门槛）`；`tests/services/memoryEngine/recallUnified.test.js`：`无查询重叠 → null`。

**接入点.** `src/services/domain/memory/memoryEngine/scoring.js :: rankMemories / _lexNorm / semFloor / semWeight / lexSoft`；壳 `memoryEngine/index.js :: retrieveProactive`（:117-121）。

---

## 5. 分层半衰期衰减

**定义.** 年龄 $a=\max(0,t_{\text{now}}-t_{\text{modified}})$ 以天计，保留层 $\text{tier}\in\{\text{permanent},\text{cross\_session},\text{short\_term}\}$：
$$
\rho(a,\text{tier})=2^{-a/H(\text{tier})},\qquad
H(\text{permanent})=\infty,\quad H(\text{cross\_session})=30,\quad H(\text{short\_term})=1
$$

**命题 009.7（单调不增与 permanent 恒等）.** $\rho$ 对 $a$ 严格单调不增，$\rho(0,\cdot)=1$，$\lim_{a\to\infty}\rho=0$（$H<\infty$）；$H=\infty$ 时 $\rho\equiv1$。
*证明要点*：$2^{-a/H}$ 是 $a$ 的减函数；`scoring.js:200-202` 以 `!Number.isFinite(halfLife)` 提前 `return 1`，把 $\infty$ 的极限落成确定值而非 `NaN`。tier 与半衰期从此一致：`memoryTier.forgetPolicy('permanent')` 声称「永不自动遗忘」，排序便不再按 30 天给它打折。

**命题 009.8（查询无关 priming 的三层连乘）.** $\Phi_{\text{prime}}(x)=\tau(\mathrm{tier})\cdot\rho(a,\mathrm{tier})\cdot b(\mathrm{type})$，其中 $\tau=\{3,2,1\}$（`TIER_RANK`）、$b=\{1.3,1.2,1.1,0.9\}$（`PRIMING_TYPE_BONUS`），完全不依赖 $q$。
*证明要点*：`scoring.js:511` 逐字 `score: tierRank * recency * typeBonus`；它填的是 `rankMemories` 返回 `[]`（空查询）时留下的空位，是查询无关的「耐久记忆上浮」层。

**不变量/复杂度.** $O(1)$ 每候选；注入 `nowMs` 使排序对时钟完全确定（测试可复现）。

**测试锚点.** `tests/services/memoryEngine/vectorRecallQuality.test.js` 的 fixture 自校验（`fixture 自校验：20 条记忆、5 个查询，且干扰项在所有概念轴上命中为零`）依赖注入时钟；`recallUnified.test.js` 与 `vectorRecallQuality.test.js` 均以固定 `nowMs` 断言排序稳定。

**接入点.** `src/services/domain/memory/memoryEngine/scoring.js :: recencyMultiplier / _halfLifeDays / rankForPriming / TIER_RANK / PRIMING_TYPE_BONUS`。

---

## 6. 代价敏感查询路由（$\mathrm{classify}$：7 条正则的 OR）

**定义.** 路由函数是**无偏单层感知机**：特征向量 $q$ 原文字符串，7 个手工正则特征 $R_1,\dots,R_7$，无权重、无偏置、无训练
$$
\mathrm{classify}(q)=\mathbb{1}\!\left[\bigvee_{j=1}^{7}R_j(q)\right]\cdot\texttt{exact}\;+\;\Big(1-\mathbb{1}[\cdots]\Big)\cdot\texttt{semantic}
$$

**命题 009.9（exact 路由嵌入成本为 $0$）.** 若 $\mathrm{classify}(q)=\texttt{exact}$，则第四源 $\rho_{\text{mem}}$ **不被解析**，嵌入调用数为 $0$。
*证明要点*：`unifiedSearch.js:176-179` 在求值 `deps.memorySearch` 之前就与 `classifyQuery(q)==='semantic'` 做与运算，未命中时连 `typeof` 判断都不执行。注释明确这是「zero, not spent then discarded」。这是全仓唯一一处**按查询形态做代价敏感停机**的决策点。

**命题 009.10（不对称代价）.** 误判为 `exact` 的损失是「丢一次可选召回」；误判为 `semantic` 的损失是「违反『精确查询不付嵌入成本』硬规则」。二者不同阶，故阈值取在 OR 上（宁 exact 勿 semantic）。
*证明要点*：`unifiedSearch.js:92-97` 注释即此论证；7 条信号（`EXACT_SIGNALS`，:98-106）含引号、路径分隔符、`filename.ext`、下划线、驼峰、字母数字混排、连字符编号，全部是「字面量意图」的强特征。

**不变量/复杂度.** $O(|q|)$ 时间、$O(1)$ 空间；信号在**原始** $q$ 上匹配（分词会剥掉引号/点/斜杠，信号会消失）。

**测试锚点.** `tests/services/unifiedSearch.test.js`：`classifyQuery routes identifier/path/exact-word queries to exact`、`classifyQuery routes paraphrases / natural language to semantic`、`exact-route query never invokes the semantic source (no embedding cost)`、`short / empty query returns an empty result without calling sources`（$|q|<2$ 直接返空，所有源零调用）、`semantic source absent → three-source result, localMemory stays 0`。

**接入点.** `src/services/domain/query/search/unifiedSearch.js :: classifyQuery / EXACT_SIGNALS`；`src/services/localBrainService.js :: _unifiedWebSearch`（:2359-2407 注入四个真检索器，`deps` 对象在 :2362-2405）。

---

## 7. RRF 融合（唯一有闭式表达式的算子）

**定义.** 设 $E$ 个引擎各产出有序表，第 $e$ 个表的权重 $w_e$、条目 $x$ 在其中的名次 $r_e(x)\in\mathbb{N}$（**从 0 起**）：
$$
\varphi_{\text{fuse}}(x)=\sum_{e:\ x\in\text{list}_e}\frac{w_e}{K+r_e(x)},\qquad K=60
$$

**命题 009.11（有界性与单调性）.** $\varphi_{\text{fuse}}(x)\in\big(0,\ \sum_e w_e/K\big]$；固定其他引擎，$\varphi$ 对 $r_e(x)$ 严格单调递减。
*证明要点*：每项 $w_e/(K+r_e)$ 对 $r_e$ 递减且为正，故和递减；上界取所有 $r_e=0$。默认权重和 $=1.0+0.95+0.9+0.88+0.85+0.8=5.38$ ⇒ 理论上界 $5.38/60\approx0.0897$。代码 `webSearchService.js:1962` 逐字 `rec.score += weight / (K + rank)`，`rank` 由 `forEach((item, rank)` 给出，确从 0 起。

**命题 009.12（$K$ 把判别力从「名次」转移到「共现」）.** 设条目 $x$ 被引擎 1 排在第 0 位、同时被引擎 2 排在第 $r\ge0$ 位；条目 $y$ 只被引擎 1 排在第 0 位。则
$$
\frac{\varphi_{\text{fuse}}(x)}{\varphi_{\text{fuse}}(y)}\;=\;1+\frac{w_2}{w_1}\cdot\frac{K}{K+r}
$$
于是：
- **(i) 严格大于 1**，对一切 $w_1,w_2>0$、$r\ge0$ 成立。即「两引擎共现」**恒**胜过「单引擎第 0 名」，不需要任何「同数量级」判断。
- **(ii) 对 $K$ 严格单调递增**，且极限是**不含 $K$** 的 $1+w_2/w_1$。
- **(iii)** 单引擎内部的名次比 $\frac{w/(K+r)}{w/K}=\frac{K}{K+r}$ 同样对 $K$ 单调递增趋于 1；相邻名次的边际差 $\left|\frac{w}{K+r}-\frac{w}{K+r+1}\right|=\frac{w}{(K+r)(K+r+1)}$ 对 $K$ 与 $r$ 均严格递减；$\partial\varphi/\partial r_e=-w_e/(K+r_e)^2<0$。
- 合起来：**调大 $K$ 会抹平单引擎名次差，而跨引擎共现的相对增益停在 $K$-自由值 $w_2/w_1$**——这正是 `webSearchService.js:685-688` 注释「consensus across engines matters more than being #1 in any single engine」的可证版本（$K=60$ 是 metasearch 经典默认）。

*证明要点*：比值由 $\varphi(x)=w_1/K+w_2/(K+r)$、$\varphi(y)=w_1/K$ 直接相除得到；$\partial/\partial K\big(K/(K+r)\big)=r/(K+r)^2>0$。原命题「后者更大当且仅当 $w_2/(K+10)$ 与 $w_1/K$ 同量级」为假（$w_2/(K+10)>0$ 恒成立故严格大于恒成立），且「同量级」不是可判定谓词，已撤回（撤回登记 R-6）。

**不变量/复杂度.** 时间 $O\!\left(\sum_e |\text{list}_e|\right)$、空间 $O(|\text{去重后条目}|)$；纯函数、无 IO。title/url 取**权重最高**的引擎（保留优先意图作 tie-break），snippet 取**最长**变体（修掉短摘要遮掩长摘要的潜在缺陷）。上游 `_mergeEngineOutcomes` 已按规范化 URL 去重并保留优先级序，`RESULTS_CEILING=30` 是各引擎候选召回上限。

**测试锚点.** `tests/webSearchParsers.test.js`（43 项，经 `webSearchService.js:2531` 的 `__parsersForTests` 测试钩子取到 `_fuseRankedLists`，无网络）：
`a result surfaced by two engines outranks a single-engine #1 hit`（逐字算出 $1/61+1/60=0.0331>1/60=0.0167$，即命题 009.12 (i) 的数值实例）、`annotates each result with the engines that surfaced it`、`keeps the longest snippet across duplicate hits`、`title/url come from the highest-weight engine`、`single-engine results carry engineCount=1 (no false consensus)`。该组测试的存在推翻了原文「无直接单测」的记载（撤回登记 R-15）。
另有 `merges across engines and dedupes by normalized URL, preserving priority order`、`records partial failures (rejected + success:false) without dropping good results`、`each resolved engine carries a callable fn and numeric weight`、`honors a comma list and drops unknown names`、`all-unknown selection falls back to default set`、`count above ceiling clamps to 30`。

**接入点.** `src/services/webSearchService.js :: _fuseRankedLists`（:1932，内部实现 :1962）/ `_rrfK`（:689）/ `ENGINE_REGISTRY`（**:2170 定义，:2171-2176 权重表**；原文给的符号名 `_ENGINES` 在该文件不存在，撤回登记 R-9）/ `_resolveFanout`（:2199）/ `__parsersForTests`（:2531-2549 测试钩子）；`src/services/domain/query/search/mojeekEngine.js :: MOJEEK_WEIGHT`（:26，注释自陈「置于 duckduckgo(0.90)与 sogou(0.85) 之间」）。

---

## 8. 质量感知乘性重排（只在 web 块内部）

**定义.** 单条质量分，四个正分量各归一至 $[0,1]$、三个惩罚项减法后 clamp：
$$
Q(x)=\mathrm{clip}_{[0,1]}\Big(w_a A+w_s S+w_r R+w_c C-c_{\text{cb}}\,\mathrm{cb}-c_{\text{lf}}\,\mathbb{1}[\text{lf}]-c_{\text{th}}\,\mathbb{1}[\text{th}]\Big)
$$
七个符号全部有 env 名与默认值（`searchQualityEnhancer.js:543-557`，均经 `_float` 读、钳 $[0,1]$；原先七个符号既无默认值也无 env 名、$\S1$ 符号总表亦未登记，属装饰性公式，撤回登记 R-11）：

| 符号 | env | 默认 | 符号 | env | 默认 |
|---|---|---|---|---|---|
| $w_a$ | `KHY_QUALITY_W_AUTHORITY` | $0.25$ | $c_{\text{cb}}$ | `KHY_QUALITY_PENALTY_CLICKBAIT` | $0.5$ |
| $w_s$ | `KHY_QUALITY_W_SNIPPET` | $0.30$ | $c_{\text{lf}}$ | `KHY_QUALITY_PENALTY_LINKFARM` | $0.6$ |
| $w_r$ | `KHY_QUALITY_W_RECENCY` | $0.20$ | $c_{\text{th}}$ | `KHY_QUALITY_PENALTY_THIN` | $0.3$ |
| $w_c$ | `KHY_QUALITY_W_CONSENSUS` | $0.25$ | | | |

默认和 $w_a+w_s+w_r+w_c=1.00$（故加权项天然 $\in[0,1]$，惩罚再把它往下压）；**这个「和为 1」不是结构性约束**——四个 env 可独立改，改满 1.0 以上时加权项可越界，仍由 `clip` 收口（`searchQualityEnhancer.js:559`）。$c_{\text{cb}}$ 乘的是连续的 `clickbaitScore`，不是示性函数，故实际惩罚是 $c_{\text{cb}}\cdot\mathrm{cb}\in[0,c_{\text{cb}}]$。

$$
A=\begin{cases}1&t=1\\0.8&t=2\\0.6&t=3\\0.3&t=4\end{cases},\quad
R=\begin{cases}1&a\le1\\0.9&a\le7\\0.75&a\le30\\0.6&a\le90\\0.45&a\le365\\\max(0.05,\,0.45e^{-0.4(a/365-1)})&\text{otherwise}\end{cases},\quad
C=\begin{cases}1&\mathrm{ec}\ge3\\0.7&\mathrm{ec}=2\\0.3&\mathrm{ec}=1\end{cases}
$$

$$
\Phi_{\text{final}}(x)=\varphi_{\text{fuse}}(x)\cdot\Big(1+\big(Q(x)-\tfrac12\big)\beta\Big),\qquad \beta=0.5
$$

**命题 009.13（相对扰动封顶，且仅此而已）.** 记乘性因子 $m(x)=1+(Q(x)-\tfrac12)\beta$。因 $Q\in[0,1]$，
$$
\frac{\Phi_{\text{final}}(x)}{\varphi_{\text{fuse}}(x)}=m(x)\in\big[1-\beta/2,\ 1+\beta/2\big]=[0.75,\,1.25]\quad(\beta=0.5).
$$
$\beta$ 由 `KHY_QUALITY_BOOST_FACTOR` 钳 $[0,2]$（`searchQualityEnhancer.js:597-599`）⇒ 相对扰动封顶 $\pm\beta/2\le\pm1$，即比值 $\in[0,2]$。
**这就是可证的全部内容**：它是「质量分的相对影响有界」的精确陈述，**不是**「质量不能逆转 RRF 序」——后者为假，见命题 009.14。原文「永不能逆转 RRF 主导序（只能微调）」与 §0 表格「$Q$ 永不压倒 $\varphi$」均已撤回（撤回登记 R-5）。

**命题 009.14（乘性重排不保序；保序的充分条件是 RRF 散布超过 $\frac{1+\beta/2}{1-\beta/2}$）.** 设 $\beta\in[0,2)$，结果集上 $\varphi$ 的最大最小比为
$$
\Delta_\varphi=\frac{\max_x\varphi(x)}{\min_x\varphi(x)}.
$$
- **(a) 非保序。** $x\mapsto\Phi_{\text{final}}(x)$ 不是 $\varphi$ 的保序映射。反例（$\beta=0.5$）：
  $$
  \varphi_A=1.0,\ Q_A=0\ \Rightarrow\ \Phi_A=1.0\times0.75=0.75;\qquad
  \varphi_B=0.85,\ Q_B=1\ \Rightarrow\ \Phi_B=0.85\times1.25=1.0625>0.75,
  $$
  即 $B$ 反超 $A$。文档自己写出的区间 $[0.75,1.25]$ 就已包含这种逆转：只要两条的 $\varphi$ 比值落在该带内就会被换序。
- **(b) 保序的充分条件。** 若 $\Delta_\varphi>\dfrac{1+\beta/2}{1-\beta/2}$（$\beta=0.5$ 时为 $5/3\approx1.667$），则对任意 $Q$ 都有 $\Phi_{\text{final}}$ 与 $\varphi$ 同序。因为
  $$
  \varphi_A>\varphi_B\cdot\frac{1+\beta/2}{1-\beta/2}\ \Longrightarrow\ \varphi_A\big(1-\beta/2\big)>\varphi_B\big(1+\beta/2\big)\ \Longrightarrow\ \Phi_A>\Phi_B .
  $$
- **(c) 该条件在 RRF 实际取值域内不自动成立。** $\varphi\in(0,\ 5.38/60]\approx(0,0.0897]$（命题 009.11），$\Delta_\varphi$ 名义上可到 $\infty$，但 RRF 前列的比值通常远小于 $5/3$，故质量层**实际会换序**——这正是它存在的目的，不是缺陷。$\beta=2$ 时 $m$ 可取 $0$，序可被完全逆转，(b) 的阈值发散，此时无任何保序保证。

*证明要点*：`searchQualityEnhancer.js:610-611` 逐字 `qualityBoost = (q.total - 0.5) * boostFactor; finalScore = rrfScore * (1 + qualityBoost)`。(b) 是该文件 `:583` 注释「不改变 RRF 主导排序」的**可证版本**：原注释无条件不成立。

**命题 009.15（时效分段函数在 $a=365$ 处连续）.** $\lim_{a\to365^{-}}R=0.45=0.45e^{0}=\lim_{a\to365^{+}}R$，无跳变。
*证明要点*：阶梯末档 $a\le365$ 取 $0.45$；指数段代入 $a=365$ 得 $0.45\cdot e^{-0.4\cdot0}=0.45$，两侧相等。指数段半衰期 $\ln2/0.4\approx633$ 天，与阶梯段的 $1/7/30/90/365$ 天分档**没有共同尺度**——这是两条不同尺度硬拼成的函数（见缺口 B-4）。

**不变量/复杂度.** 纯函数、$O(1)$ 每条；不丢结果，仅重排与标注。`_rrfScore` 缺失时由 `engineCount*0.1` 估算、再退常量 `0.05`（`searchQualityEnhancer.js:603-608`），保证降级路径仍有可排序标量。重排的比较器先比 `_rrfScore` 再比原序（`:625-626`），即**先按 RRF 分层、层内才允许质量翻盘**——这使 (b) 的充分条件在实际中比名义更易满足，但不改变 (a) 的否证。

**测试锚点.** 无直接单测——`tests/` 下无 `searchQualityEnhancer` 命名文件（glob 实测，见缺口 B-2）。连续性由直接代入验证，非测试断言。

**接入点.** `src/services/domain/query/search/searchQualityEnhancer.js :: qualityScore`（:492）/ `rerankWithQuality`（:592）/ `recencyScore`（:423）/ `isThinContent`（:458）/ `domainTier` / `snippetQuality` / `clickbaitScore` / `isLinkFarm`；由 `src/services/webSearchService.js:69` fail-soft require（缺失则降级为「仅 RRF」）。**注意：符号名是 `recencyScore` 而非 `_recencyScore`**（后者全文件零命中；原名 `_recencyScore` 见撤回登记 R-10）。

---

## 9. 对抗核验：多样性指数、共识与位置衰减

**定义.** 设结果集按域名分布为 $p_i=n_i/N$（$n_i$ 为域名 $i$ 的结果数）
$$
D=1-\sum_i p_i^{2}\quad(\text{Gini-Simpson}),\qquad
C=\frac{|\{x:\mathrm{ec}(x)\ge2\}|}{N},\qquad
\delta_i=\max(0,\,1-0.03\,i)
$$
$$
\mathrm{conf}(x)=\mathrm{clip}_{[0,1]}\big(\mathrm{base}(x)+\mathbb{1}[\mathrm{ec}\ge3]\cdot0.2+\mathbb{1}[\mathrm{ec}=2]\cdot0.1+b(D)-0.4\,\mathrm{promo}-0.5\,\mathrm{spam}\big)
$$
$$
b(D)=\begin{cases}0.05&D\ge0.7\\-0.1&D<0.3\\0&\text{otherwise}\end{cases},\qquad
\mathrm{conf}_{i}^{\text{adj}}=\mathrm{round}_3\big(\mathrm{conf}(x_i)\cdot\delta_i\big)
$$

**命题 009.16（Gini-Simpson 边界）.** 全结果同域名 $\Rightarrow D=0$；每结果各不同域名 $\Rightarrow D=1-\frac1N$（随 $N\to\infty$ 趋于 1）。$N\le1$ 时代码返 $0.5$（单条）或 $0$（空）——这是**人工中性值**，不是指数值。
*证明要点*：$D=1-\sum(n_i/N)^2$；同域名时和为 1 ⇒ $D=0$；全异名时 $N$ 个 $1/N^2$ 相加得 $1/N$ ⇒ $D=1-1/N$。`searchAdversarialVerifier.js:84-86` 的 `total <= 1` 分支是早退，非公式外推。

**命题 009.17（位置衰减在第 34 名后归零；只污染 confidence 标量与页脚三桶计数）.** $\delta_i=0\iff i\ge\lceil1/0.03\rceil=34$，即第 35 名起 $\mathrm{conf}_{i}^{\text{adj}}\equiv0$。算术正确（$1-0.03i\le0\iff i\ge33.33\iff i\ge34$，`idx` 从 0 起）。但下游影响必须精确到字段：
- 位置衰减只在 `searchAdversarialVerifier.js:400-401` 乘进 `adjustedConfidence`，并在 `:407` **覆写** `_confidence.confidence`。`formatVerificationFooter` 的三桶——`:433` `>= 0.7` 计「高置信度」、`:434-436` `[0.4, 0.7)` 计「中等置信度」、`:437` `< 0.4` 计「低置信度(建议核验)」——读的正是这个**已衰减**值，故长尾确实会被推入低置信度桶。
- 逐条三档 `riskLevel` 在 `confidenceScore` 内部 `:362-367` 由**衰减前**的 `confidence` 判定（`confidence < 0.3 || promo >= 0.5 || spam >= 0.5 ⇒ high`；`confidence < 0.5 || promo >= 0.3 || spam >= 0.3 ⇒ medium`），位置衰减在 `:400` 才施加，故 `riskLevel` **完全不受** $\delta_i$ 影响；`flags` / `suggestions` 同理。

因此「结构性自相矛盾」的准确范围是：**位置衰减把长尾的 confidence 标量归零并推高页脚低置信度计数，但不改变 riskLevel，也不产生「三档全判零」的效果**。原表述「下游仍按低/中/高三档展示」对 `riskLevel` 不成立（对页脚三桶成立），此处限定清楚（撤回登记 R-8）。

**命题 009.18（信息茧房判据：$N\ge3$ 上的二维阈值格，$N<3$ 硬返 `low`）.** 在 $N\ge3$ 上
$$
\texttt{high}\iff D<0.3\wedge C<0.3;\qquad \texttt{medium}\iff D<0.5\vee C<0.2;\qquad \texttt{low}\ \text{otherwise}.
$$
两条判据的并集不对称（`high` 是合取、`medium` 是析取），意味着「来源集中但共识强」只判 medium 而非 high。**但该阈值格不是整个函数**：入口 `searchAdversarialVerifier.js:124-126` 是 `if (!Array.isArray(results) || results.length < 3) { return 'low'; }`，故定义域被静默限制为 $N\ge3$（原命题未声明此早退，撤回登记 R-7）。反例：$N=2$、两条同域名（$D=0$）、各只被一个引擎收录（$C=0$）时，按格应判 `high`，代码返 `low`。准确表述：**阈值格是函数在 $\{r:|r|\ge3\}$ 上的截面；$|r|<3$ 时的取值是硬编码的 `low`，不是格的外推。**

*证明要点*：`searchAdversarialVerifier.js:131-137` 逐条翻译；`:124-126` 是上述早退。

**不变量/复杂度.** 全部 $O(N)$；`verifyResults` 纯映射不改长度（`:393-414`）。全局量（$D$、$C$、`filterBubbleRisk`）算一次后贴到每一条上（`:389-391`），不是每条各算。

**测试锚点.** 无直接单测（见缺口 B-2）。

**接入点.** `src/services/domain/query/search/searchAdversarialVerifier.js :: sourceDiversity` / `crossEngineConsensus` / `filterBubbleRisk`（:123）/ `confidenceScore` / `verifyResults`（:385）/ `paidPromotionScore` / `seoSpamScore` / `formatVerificationFooter`（:424）；`src/services/webSearchService.js:106` fail-soft require（缺失则降级为「仅质量重排」）。

---

## 10. 跨源合并：Jaccard 门限 + 源优先全序

**定义.** 两条去重层级。Tier 1 源内精确键
$$
\kappa(x)=\begin{cases}\texttt{web:}\mathrm{urlKey}(x)&s=\texttt{web}\\\texttt{lf:}\tilde p:\ell&s=\texttt{local-file}\\\texttt{lh:}\mathrm{sid}:u&s=\texttt{local-history}\end{cases}
$$
Tier 2 跨源近重复，仅 web 条目可被已保留的**本地**存活者吸收
$$
J(A,B)=\frac{|A\cap B|}{|A\cup B|},\qquad \text{absorb}\iff J(\mathcal{T}(x),\mathcal{T}(y))\ge\theta=0.82
$$
（注意此处指纹用 $\mathcal{T}$，不是 $\mathcal{T}_{\text{recall}}$，见 §2。）
合并前先按源优先全序稳定排序：$\kappa_{\text{src}}:\ \texttt{local-file}(0)\prec\texttt{local-history}(1)\prec\texttt{web}(2)\prec\text{其余}(9)$。

**命题 009.19（本地必胜，与输入顺序无关）.** 对任意输入排列，若本地条目 $y$ 与 web 条目 $x$ 满足 $J\ge\theta$，则输出中 $y$ 存活、$x$ 被丢，且 $y$ 被标注 `alsoFoundIn=['web']` 与 `corroboratingUrls`。
*证明要点*：`crossSourceMerge.js:268` 先按 `SOURCE_PRIORITY` 升序**稳定**排（`'local-file': 0, 'local-history': 1, web: 2`，`:31`），保证所有本地条目先入 `kept`；随后 web 条目只与 `source !== 'web'` 的存活者比对（`:293-296`），本地条目永不参与被吸收。故「谁先到」不影响结论，只影响**哪些**本地条目先占据坑位。注意 $\kappa_{\text{src}}=9$ 的 `local-memory` 不享受此保护（缺口 B-10）。

**命题 009.20（Jaccard 边界）.** 任一侧为空集 ⇒ $J=0$；两集合相同 ⇒ $J=1$。
*证明要点*：`crossSourceMerge.js:95-97` 早退返 0；`:107` 中 $\mathrm{union}=|A|+|B|-|A\cap B|$，相同集合时 $\mathrm{union}=|A|=|A\cap B|$ ⇒ 比值 1。交集遍历小集、并集用容斥计算，故 $O(\min(|A|,|B|))$。

**不变量/复杂度.** 纯叶子、无 IO、无模块状态、绝不抛（输入强转）；`totalCap` 默认 40 到顶即 break（`:320`）。Tier 2 是 $O(|W|\cdot|L|)$ 的朴素两重循环（$W$=web 条目数、$L$=本地存活数），无倒排或 LSH 加速。

**测试锚点.** `tests/services/crossSourceMerge.test.js`：`jaccard is 0 on empty and 1 on identical token sets`、`within-source exact dedup: dup url / dup file:line / dup session:uuid collapse`、`cross-source near dedup: web duplicate of a local hit is dropped, local survives + annotated`、`local always wins the collision regardless of input order (local sorted first)`、`low Jaccard does NOT over-merge: distinct content from different sources both kept`、`local sources rank before web in the merged output`、`respects totalCap`、`handles garbage / empty input without throwing`、`urlKey mirrors _dedupKey: lowercases host, strips www./trailing slash/utm, keeps real query`。

**接入点.** `src/services/domain/query/search/crossSourceMerge.js :: jaccard` / `fingerprint` / `urlKey` / `_exactKey` / `mergeAndDedupe` / `SOURCE_PRIORITY`；由 `src/services/domain/query/search/unifiedSearch.js:204-207` 调用（传入 `[localFiles, localHistory, localMemory, web]` 与 `{jaccard, totalCap}`）。

---

## 11. RAG 双线性打分

**定义.** 两条线性形式，权重各自成组：
$$
\Phi_{\text{know}}(x)=0.55\,O+0.20\,K_{\!w}+\mathbb{1}[\text{title\,hit}]\,0.18+\mathbb{1}[\text{learned}]\,0.04+\mathrm{cov}\cdot0.06
$$
$$
\Phi_{\text{sess}}(x)=0.52\,O+0.30\,\hat b+0.18\,r_{\text{lin}},\qquad
\hat b=\frac{1}{1+|r_{\text{FTS5}}|},\qquad r_{\text{lin}}=\max\!\left(0,\,1-\frac{a}{45}\right)
$$
$$
O=\min\!\left(1,\ \frac{|\mathcal{T}_{\text{rag}}(q)\cap\mathcal{T}_{\text{rag}}(x)|}{|\mathcal{T}_{\text{rag}}(q)|}+0.3\frac{\text{syn}}{|\text{syn}|}+0.15\frac{\text{part}}{|\mathcal{T}_{\text{rag}}(q)|}\right)
$$
（此处词项代数用 $\mathcal{T}_{\text{rag}}$，不是 $\mathcal{T}$，见 §2。）
覆盖率门限：$\mathrm{covCoverage}<0.5\Rightarrow$ 丢弃；$<1\Rightarrow\Phi\mapsto0.6\,\Phi$。

**命题 009.21（会话形式权重和为 1）.** $0.52+0.30+0.18=1$ 且 $O,\hat b,r_{\text{lin}}\in[0,1]$ ⇒ $\Phi_{\text{sess}}\in[0,1]$。
*证明要点*：三项系数和为 1、各分量有界，故线性组合有界于 $[0,1]$（`ragRetrievalService.js:501` 逐字 `overlap * 0.52 + bm25 * 0.3 + recency * 0.18`）。知识形式**不**满足此性质：$0.55+0.20=0.75$，另三个 boost 上界 $0.18/0.04/0.06$ 合计 $0.28$ ⇒ $\Phi_{\text{know}}\in[0,1.03]$（见缺口 B-6）。

**命题 009.22（$\hat b$ 是单调变换而非 BM25）.** $\hat b$ 把 FTS5 的 bm25 rank（越负越相关）单调映射到 $(0,1]$，但丢掉了 idf 与文档长度归一化。
*证明要点*：`ragRetrievalService.js:497` 逐字 `1 / (1 + Math.abs(rank))`；对 rank 严格单调递增，保序；但 BM25 的 $\mathrm{idf}(t)\cdot\frac{f(k_1+1)}{f+K_1(1-b+b|d|/\mathrm{avgdl})}$ 结构完全不在其中。保序 ⇒ 用于排序无损；名不副实 ⇒ 不能当相关性度量用（缺口 B-7）。

**命题 009.23（覆盖率门限的非对称处置）.** $\mathrm{covCoverage}<0.5$（候选漏掉过半查询面向）丢弃；$\mathrm{covCoverage}<1$ 只降权不丢弃。
*证明要点*：`ragRetrievalService.js:315-320`；注释给出理由：单面向命中「可能仍是唯一可用召回」，规则意图是 avoid 而非 forbid。

**不变量/复杂度.** 知识侧 `TOPK` 默认 4、会话侧 3，均 env 可调并钳位（`:744-745`，`KHY_RAG_KNOWLEDGE_TOPK` 钳 $[1,12]$、`KHY_RAG_SESSION_TOPK` 钳 $[1,10]$）；过滤阈值 $0.06$（知识侧，`ragRetrievalService.js:469`）与 $0.07$（会话侧，`:521`）。`fetchLimit = max(8, limit*4)`（`:490`）保证覆盖率统计在充分候选上进行。

**测试锚点.** `tests/ragRetrievalService.test.js`：`partial-coverage candidate is demoted below a full-coverage one`、`candidate below half coverage is dropped (gate off keeps it)`、`single-content-word query is exempt from the rule`、`stopwords are excluded from content words (denominator stays 2)`；`tests/services/ragRetrievalService.test.js`：`builds context from knowledge + session results`、`returns skipped result when RAG is disabled`、`uses in-memory cache for repeated same query`。

**接入点.** `src/services/ragRetrievalService.js :: _knowledgeCandidates`（:412）/ `_sessionCandidates`（:474）/ `_tokenize`（:196）/ `_overlapScore`（:323）/ `_coverageAdjust`（:315）/ `TERM_COVERAGE_DEMOTE`（:37）/ `TERM_COVERAGE_DROP`（:36）；由 `src/cli/aiChatCore.js` require。

---

## 12. token 预算下的贪心装箱（Repo Map）

**定义.** 给定有序块序列 $\langle x_1,x_2,\dots\rangle$（入口文件在前，其余按参考分降序）与预算 $B$，页脚预留 $r=32$：
$$
B_{\text{block}}=\max(0,\,B-r),\qquad
\text{取前 }n^{*}\text{ 块，}\quad n^{*}=\max\{n:\textstyle\sum_{i\le n}\tau(x_i)\le B_{\text{block}}\}
$$

**命题 009.24（预算不超）.** $\mathrm{tokenCount}(\text{output})\le B$。
*证明要点*：`repoMapRenderer.js:206` 逐条试探：`lines.concat(block)` 的估算值一超 `blockBudget` 立即 `break` 并置 `truncated=true`，故入选块（含固定 header）$\le B_{\text{block}}$，再加页脚 $\le r$。页脚行本身计入最终 `tokenCount`，故总和 $\le B$。预算由**调用方**传入，渲染器从不读 env（叶子契约）。

**命题 009.25（参考分是符号计数的代理，非图中心性）.** $\mathrm{refScore}(x)=|\mathrm{symbols}(x)|$，与真实入度无关。
*证明要点*：`repoMapRenderer.js:86-87` 的 TODO 明说需要 raw import edges 才能换成真引用计数，当前上下文只有符号声明（`:91-93` 逐字 `return Array.isArray(sf && sf.symbols) ? sf.symbols.length : 0`）。$|\mathrm{symbols}|$ 是确定性、IO-free 的代理，但与 PageRank / 入度中心性无任何已证关系（缺口 C-3）。

**不变量/复杂度.** 时间 $O(n\cdot\tau)$（每条重算一次拼接串的 token 估计，朴素但确定性）、空间 $O(n)$；绝不抛，异常返 `{text:'',fileCount:0,tokenCount:0,truncated:false}`（`:230`）。估算器三级降级：`contextWasm.estimateTokens` → `simpleTokenEstimate` → `chars/4`。

**测试锚点.** `tests/services/repoMap/repoMapRenderer.test.js`：`tokenCount stays within the supplied budget`、`entry-point files are ordered first`、`non-entry files rank by descending symbol count (documented fallback)`、`over-budget truncation adds a footer and sets truncated:true`、`never throws on malformed input; returns a safe empty-ish result`、`_rankFiles honours inferred entry points when entryPoints is empty`。

**接入点.** `src/services/domain/build/repoMap/repoMapRenderer.js :: renderRepoMap`（:177）/ `_rankFiles` / `_referenceScore`（:91）/ `FOOTER_RESERVE_TOKENS`（:33）；`src/services/domain/build/repoMap/index.js :: buildRepoMap / _readCache / _writeCache`（指纹键缓存 + `tmp-<pid>` 原子 rename）；`src/services/projectAnalysis/projectMapService.js :: MAX_TREE_DEPTH 3 / MAX_TREE_NODES 80 / MAX_FILES_PER_DIR 20 / MAX_MANIFEST_DEPS 30 / MAX_FILE_SIZE_BYTES 50KB`。

---

## 13. 有界性与内容寻址缓存

**定义.** 侧车表以 `(model, dim, version)` 三元组标识，逐条键为内容哈希
$$
h(x)=\mathrm{sha256}(\text{name}\,\|\,\text{description}\,\|\,\text{body}),\qquad \text{向量按 }p=6\text{ 位小数量化}
$$
失效判据：$h$ 变 ⇒ 该条重嵌；`model`/`dim` 不符 ⇒ **整表**作废；$|\text{sidecar}|>M$ ⇒ 拒写。

**命题 009.26（内容寻址 ⇒ mtime 免疫）.** 仅 mtime 变化（如被 touch）不改变 $h$，故不触发重嵌；改标题/摘要/正文三者之一必改 $h$。
*证明要点*：`vectorStore.js:100-108` 的 material 只拼三个参与嵌入的字段，不含 mtime。sha256 抗碰撞 ⇒ 内容变则 $h$ 以概率 1 变。这是「缓存正确性」的全部依据：缓存键覆盖的正好是嵌入输入，不多不少。

**命题 009.27（模型空间不可比 ⇒ 整表作废，不是逐条）.** `model` 或 `dim` 不符时 `get` 返空表，绝不返回半可信数据。
*证明要点*：`tests/services/memoryEngine/vectorStore.test.js:137` 的 `整表失效：model 不符 ⇒ 拿到空表（不同模型的向量空间不可比）` 钉住此行为；不同模型的向量空间之间余弦无定义（命题 009.2 的哨兵会把它伪装成 0），逐条作废会让「查不到的」与「不存在的」不可区分，故必须在表级一次性判定。

**命题 009.28（有界原则）.** 单回合嵌入 $b=32$（钳 $[1,512]$）、侧车 $M=32\,\text{MB}$（钳 $[64\,\text{KB},512\,\text{MB}]$）、精度 $p=6$（钳 $[2,17]$）、嵌入正文截断 $\tau_c=500$ 字符（钳 $[80,8000]$）——任一越界即降级（重嵌 / 拒写 / 走 file），不崩溃。
*证明要点*：四个 `_envInt` 均带 min/max clamp（`vectorRecall.js:74`、`vectorStore.js:84`、`vectorStore.js:79`、`vectorRecall.js:79`）；`save` 超 $M$ 返 `false` 且不落盘，下次读取整表作废重建 ⇒ 「写不进去」与「读出来是空的」自洽。

**不变量/复杂度.** 侧车以 `.` 开头（`.vectors.json`）⇒ 不被 `listMemories` 的 `*.md` 过滤器看见；`prune` 清理已删记忆的残留向量（否则会召回到不存在的记忆）；`hits`/`lastHitAt` 本轮**只写不读**（冷落降权档明确不实施，理由见 `vectorStore.js:26-28`）。

**测试锚点.** `tests/services/memoryEngine/vectorStore.test.js`：`逐条失效：正文改了 ⇒ hash 变 ⇒ get 未命中（不会拿陈旧向量去排序）`、`hash 只覆盖参与嵌入的三个字段：仅 mtime/其他 frontmatter 变化不触发重嵌`、`整表失效：model 不符 ⇒ 拿到空表（不同模型的向量空间不可比）`、`整表失效：侧车损坏 ⇒ 拿到空表而不是抛异常（F4）`、`整表失效：schema 版本不符 ⇒ 拿到空表`、`维度守卫：put 拒收与整表 dim 不一致的向量；get 也拒发`、`有界：超过 KHY_MEMORY_VECTOR_MAX_BYTES ⇒ save 返回 false 且不落盘`、`prune：记忆文件删了，残留向量被清掉（否则会召回到不存在的记忆）`、`KHY_MEMORY_VECTOR_STORE=sqlite 是预留值：仍走 file，不静默失效`、`量化精度可配，且精度降低不改变形状`；`tests/services/memoryEngine/vectorRecallQuality.test.js`：`侧车缓存：第二次查询只嵌入 query 本身，不重嵌任何记忆`、`单回合嵌入预算有界：冷启动不会把全部记忆一次嵌完（防首轮卡顿）`。

**接入点.** `src/services/domain/memory/memoryEngine/vectorStore.js :: contentHash` / `_precision` / `maxBytes` / `backend` / `SCHEMA_VERSION` / `SIDECAR_NAME`；`src/services/domain/memory/memoryEngine/vectorRecall.js :: embedBudget` / `_snippetChars` / `isEnabled` / `recall`。

---

## 14. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 `[DESIGN-ARCH-002]` §1：
$$
g(s,a,s')=\lambda_{\text{time}}\cdot\Delta t+\lambda_{\text{tok}}\cdot\Delta\text{tok}+\lambda_{\$}\cdot\Delta\$+\lambda_{\text{risk}}\cdot\mathrm{Risk}+\lambda_{\text{irrev}}\cdot\mathrm{Irrev}
$$

本域**不引入新的 $J$ 分量，也不重新定义任何 $\lambda$**。它只回答一个问题：$g$ 的各项在「一次检索动作」上各自由什么承载。

| $J$ 分量 | 本域载体 | 角色 |
|---|---|---|
| $\Delta t$ | `localCap=10` / `totalCap=40` / `KHY_UNIFIED_GREP_TERMS=6` / `MAX_TREE_NODES=80` / `fetchLimit=max(8,4·limit)` / `RESULTS_CEILING=30` | **约束**（时间预算的离散化） |
| $\Delta\text{tok}$ | `repoMapRenderer` 的 $B$ 与 `FOOTER_RESERVE_TOKENS=32`；命题 009.24 | **约束**（唯一有闭式不变量的分量） |
| $\Delta\$$ | `vectorRecall.embedBudget()=32`；命题 009.9 的 exact 路由（$\Delta\$=0$） | **分量 + 约束**（嵌入计费，路由决定是否发生） |
| $\mathrm{Risk}$ | `searchAdversarialVerifier :: confidenceScore` / `filterBubbleRisk` / `riskLevel`；`searchQualityEnhancer` 的 clickbait/linkfarm/thin 惩罚 | **分量**（唯一的显式风险标量） |
| $\mathrm{Irrev}$ | 全域只读：`src/services/domain/catalog/capabilityMatrix/descriptors.js:381` `isReversible: true`、`:383` `invoke.export: null`；`crossSourceMerge` 无 IO | **恒为 $0$**（检索不改状态） |
| $\Phi(s_T)$ | **不在本域建模** | 见下 |

**哪些是 $J$ 的分量**：$\Delta\$$（嵌入调用数）与 $\mathrm{Risk}$（对抗核验的置信度/风险级）是真正进入 $g$ 的标量；$\Delta t$ 与 $\Delta\text{tok}$ 在检索域里只以**上限**形式出现，即它们是 $g$ 的分量但由常量封顶，本域不最小化它们。

**哪些是约束**：$\theta=0.82$（Jaccard 门限）、$F=0.35$（语义地板）、$m=1$（`minScore`）、$0.5/1$（覆盖率丢弃/降权双门限）、全部 $\mathrm{MAX\_*}$ 与 `*_CAP`。这些不是「越大约好」的目标，而是可行性边界——与 CB-SSP 的 $A(s)\neq\varnothing$（活性）同类：门限错了不是分数低，是召回为空。

**哪些是终势 $\Phi$**：**没有**。检索的产出是一个列表，不是一个终态；本域没有任何构件计算「离目标还差多少」。最接近的三个量都不是 $\Phi$：`repoMapRenderer` 的 `truncated` 是布尔型的预算耗尽标志（不是势函数）；`confidence` 是逐条的风险标量（已计入 $\mathrm{Risk}$）；$\Phi_{\text{web}}$ 是**排序键**，不是目标值——它随查询而变、不可跨查询相加。把检索结果当作 CB-SSP 的 $\Phi$ 需要先定义「信息充分性」的可加代价，本域未做（缺口 C-6）。

**统一性一句话**：本域把 $\Delta\$$、$\mathrm{Risk}$ 折进 $g$，把 $\Delta t$、$\Delta\text{tok}$、门限全部立成约束，不给 $\Phi$ 添任何东西——它是 CB-SSP 的**代价敏感前置门**，不是目标函数的一部分。**本域也没有跨源统一标量**（§0.4）：跨源唯一比较键是四值整数 $\kappa_{\text{src}}$。

---

## 15. 未建模项与缺口台账

三档严格区分：**A 已实现且有性质证明** / **B 已实现但性质未证明** / **C 仅是提案**。C 档不得当事实引用。

### A. 已实现且有性质证明

| # | 性质 | 证明 | 测试 |
|---|---|---|---|
| A-1 | 词项化确定、幂等、不抛；$n$ 字 CJK 产 $2n-1$ 项 | 009.1 | `searchTokenizer.test.js` golden / 空输入不抛 |
| A-2 | 余弦在维度/零向量处返哨兵 0，非全函数 | 009.2 | `vectorStore.test.js` 维度守卫 / model 作废 |
| A-3 | $1-\cos$ 与角距离同序；$1-\cos$ 非度量（三角不等式反例）；$\arccos$ 是度量 | 009.3 | 无（形式化陈述；反例为解析构造） |
| A-4 | 零分即丢弃（无词法命中且余弦不超地板 ⇒ 不召回） | 009.4 | `vectorRecallQuality.test.js` 语义地板 + 零重叠返空；`recallUnified.test.js` |
| A-5 | 加法平滑不改纯词法序 | 009.5 | `vectorRecallQuality.test.js` 加性平滑单调性 |
| A-6 | 降级路径逐字节等价 | 009.6 | `vectorRecallQuality.test.js` 不倒退 |
| A-7 | 半衰期单调不增；permanent 恒 1 | 009.7 | 同上（注入时钟的稳定排序） |
| A-8 | exact 路由嵌入成本为 0 | 009.9 | `unifiedSearch.test.js` exact 不调语义源 |
| A-9 | RRF 有界、对名次单调降 | 009.11 | `webSearchParsers.test.js` RRF 共识 5 项 |
| A-10 | 两引擎共现恒胜过单引擎第 0 名；共现相对增益 $K$-自由 | 009.12 | `webSearchParsers.test.js` `a result surfaced by two engines outranks a single-engine #1 hit` |
| A-11 | 质量相对扰动封顶 $\pm\beta/2$ | 009.13 | 无（B-2） |
| A-12 | 乘性重排非保序；RRF 散布 $>\frac{1+\beta/2}{1-\beta/2}$ ⇒ 保序 | 009.14 | 无（B-2；反例为解析构造） |
| A-13 | 时效分段函数在 $a=365$ 连续 | 009.15 | 无（直接代入验证；`searchFreshness.test.js` 只覆盖 `applyRecencyRanking`） |
| A-14 | Gini-Simpson 边界 0 / $1-\frac1N$ | 009.16 | 无（B-2） |
| A-15 | 位置衰减 $i\ge34$ 归零；只污染 confidence 与页脚三桶 | 009.17 | 无（B-2） |
| A-16 | 信息茧房阈值格（定义域 $N\ge3$，$N<3$ 硬返 low） | 009.18 | 无（B-2） |
| A-17 | 本地必胜，与输入顺序无关 | 009.19 | `crossSourceMerge.test.js` local always wins / local sources rank before web |
| A-18 | Jaccard 边界 0 / 1 | 009.20 | `crossSourceMerge.test.js` jaccard 边界 |
| A-19 | 会话 RAG 权重和为 1 ⇒ 输出 $\in[0,1]$ | 009.21 | `ragRetrievalService.test.js` |
| A-20 | tokenCount 不超预算 | 009.24 | `repoMapRenderer.test.js` |
| A-21 | 内容寻址 ⇒ mtime 免疫 | 009.26 | `vectorStore.test.js` mtime 不重嵌 |
| A-22 | 模型不符 ⇒ 整表作废 | 009.27 | `vectorStore.test.js` |
| A-23 | 四道 env 钳位上限，越界降级 | 009.28 | `vectorStore.test.js` maxBytes 拒写；`vectorRecallQuality.test.js` 嵌入预算 |

### B. 已实现但性质未证明

| # | 事实 | 缺什么 |
|---|---|---|
| B-1 | RRF 权重 $1.0/0.95/0.9/0.88/0.85/0.8$ 手工排序 | 无 nDCG/离线评测支撑。`mojeekEngine.js:24` 注释自陈「置于 duckduckgo(0.90)与 sogou(0.85) 之间」。$K=60$ 是 metasearch 经典默认，无本仓敏感性分析。（融合**逻辑**已有测试，见 A-9/A-10；缺的是权重的校准） |
| B-2 | 五个核验叶子 + `scopeRanker` + `projectMapService` 均无对应测试文件（glob 实测） | `searchQualityEnhancer` / `searchAdversarialVerifier` / `searchClaimVerifier` / `searchContradictionDetector` / `searchSourceChainResolver` / `scopeRanker` / `projectMapService` 全部「已实现、无测试锚点」 |
| B-3 | $L=6$ 的加法平滑 | 既非 Laplace 的 1 也非 Jeffreys 的 0.5；注释只给动机案例（`keywordScore=3` 的虚词重叠曾与完美语义命中同分） |
| B-4 | 时效函数两段尺度不一致 | 阶梯分档 $1/7/30/90/365$ 天与指数段半衰期 $\ln2/0.4\approx633$ 天无共同尺度；`searchQualityEnhancer.js:446` 注释称「10 年 $\to0.05$」算错：$0.45e^{-0.4\cdot9}=0.0123$，实际是 $0.05$ 地板在约 $6.5$ 年处接管 |
| B-5 | 位置衰减 $1-0.03i$ 在 $i\ge34$ 归零 | 第 35 名起 confidence 恒 0 并推高页脚低置信度计数；但 `riskLevel` 用衰减前值，不受影响（命题 009.17 已把范围限定准确） |
| B-6 | 知识 RAG 形式上界 $1.03>1$ | $0.55+0.20+0.18+0.04+0.06=1.03$；权重「和为 1」的表述只对会话形式成立 |
| B-7 | $\hat b=1/(1+\|r_{\text{FTS5}}\|)$ 名不副实 | 保序但丢 idf 与文档长度归一化，不是 BM25 |
| B-8 | $\theta=0.82$、$F=0.35$ 无校准 | 无推导、无敏感性测试；`SEM_FLOOR` 注释自陈「任意两段短文本的余弦很少接近 0」，但无校准曲线 |
| B-9 | 余弦实现三份 | `vectorStore/index.js` 的 InMemory 与 File 两份逐字重复 + `embeddingClient.js` 一份；未收敛单一真源 |
| B-10 | `local-memory` 不在 `SOURCE_PRIORITY` 表中 | `SOURCE_PRIORITY[a.source] ?? 9` 把记忆条目排到 web **之后**，与「本地优先」的立法意图相反（web=2 < 9）。这是 §0.4「跨源非保序」的实证 |
| B-11 | `services/vectorStore` 是死重 | `_env()`（:12-14）定义后全文件零调用；`FileVectorStore.add` 每次全量重写 `vectors.json`（$O(N)$ 写入）；仅被 `tools/VectorStoreTool/index.js:82` 挂成工具，未进检索主链 |
| B-12 | `repoMapRenderer._referenceScore` 退回符号计数 | 与真实入度/图中心性无已证关系；TODO 明说需 raw import edges |
| B-13 | `capabilityMatrix/descriptors.js:383` 的 unifiedSearch `invoke.export: null` | 「未接线」信号；`wired:false`。**真实路径是 `src/services/domain/catalog/capabilityMatrix/descriptors.js`**（不是 `src/capabilityMatrix/…`，漏了 `domain/catalog` 两层；撤回登记 R-14） |
| B-14 | `repoMap/index.js:112` CONTEXT.yaml 快速通道 | TODO，未实现 |
| B-15 | `scopeRanker` 整数权重表 $10/9/7/6/5/3/3/2/2/2$ | 纯人工设定、无学习、无校准；与 `[DESIGN-ARCH-052]` :36 的权重表逐项对应，但两边均无离线验证 |
| B-16 | **三套词项代数并存，无共同分母** | $\mathcal{T}$（$2n-1$，ASCII 整词含下划线）/ $\mathcal{T}_{\text{recall}}$（$n$ + 富化，ASCII $\ge2$ 不含下划线）/ $\mathcal{T}_{\text{rag}}$（$3n-2$，ASCII 含前缀与去缀）。跨域「词项重叠强度」不可加、不可比；§4 与 §11 的 $O(|\mathcal{T}|)$ 各只对一套成立。原「唯一真源 / 同一分母定义」已撤回（R-4） |
| B-17 | 质量重排的「不改变 RRF 主导排序」注释无条件不成立 | `searchQualityEnhancer.js:583` 的注释缺充分条件；可证版本是命题 009.14 (b)：$\Delta_\varphi>\frac{1+\beta/2}{1-\beta/2}$ |
| B-18 | $\mathrm{conf}$ 的 $b(D)$ 与 $\mathrm{promo}/\mathrm{spam}$ 惩罚系数 $0.4/0.5$、共识加分 $0.2/0.1$ | 无 env 名、无常量名，直接写字面量；与 §8 七权重「逐项给 env 名」的标准不一致（本文据实记录，不代为补 env） |

### C. 仅是提案（不得当事实引用）

| # | 提案 | 现状 |
|---|---|---|
| C-1 | ANN / HNSW 索引、层间跳跃期望复杂度、recall@k 与 ef 的 trade-off | 代码里**没有任何 ANN 索引结构**。`vectorStore/index.js` 与 `memoryEngine` 都是 $O(N)$ 全表扫描余弦 |
| C-2 | LSH / 局部敏感哈希 | 唯一哈希是 `vectorStore.js:100` 的 `contentHash = sha256(name\ndescription\nbody)`，是**内容寻址缓存键**，碰撞概率与文本相似度无关 |
| C-3 | PageRank / 随机游走 / 图中心性排序 | `repoMapRenderer.js:86-87` TODO 明说需真实 import 边；当前退回符号计数 |
| C-4 | 真引用计数（import 边驱动） | 同上 TODO；排序调用点已隔离，可切换 |
| C-5 | precision / recall / F1 运行期指标 | 全域无一处计算。唯一接近的是 `tests/services/memoryEngine/vectorRecallQuality.test.js` 的 Top-3 命中率（$\ge4/5$），是**测试内自造指标**，非运行时代码 |
| C-6 | 检索结果的「信息充分性」终势 $\Phi$ | 未定义、未实现 |
| C-7 | SQLite 向量后端 | `KHY_MEMORY_VECTOR_STORE=sqlite` 是**预留值**，命中时仍走 file（`vectorStore.js:67-72`；测试 `KHY_MEMORY_VECTOR_STORE=sqlite 是预留值：仍走 file，不静默失效` 钉住） |
| C-8 | 冷落降权（cold-memory decay tier） | `hits`/`lastHitAt` **只写不读**；`vectorStore.js:26-28` 明确「没有真实命中数据前任何冷落降权都会压低用得少但关键的记忆」，第 3 档不实施 |

### 撤回与更正登记（本轮对抗复核）

每条登记四栏：原措辞、为何假/为何无载体、改成什么、落在哪。**目的是让更正可追溯，不是把假命题留在正文里。**

| # | 原措辞（已从正文移除） | 错在哪 | 改成什么 | 位置 |
|---|---|---|---|---|
| R-1 | 「$d(u,v)=1-\cos(u,v)$ 是单位球面上的度量（角距离），满足同一性与三角不等式」；证明要点「单位球面上 $1-\cos$ 即两点间球面角，是标准度量」 | 球面角距离是 $\arccos(u\cdot v)$，不是 $1-u\cdot v$。$S^1$ 上 $u=(1,0),v=(60^\circ),w=(120^\circ)$：$d(u,v)=d(v,w)=0.5$，$d(u,w)=1.5>1.0$，三角不等式失败。证明要点用错的定义去证想要的结论 | 命题 009.3：(a) $\arccos$ 是度量；(b) $1-\cos$ 非度量（附反例与变换后的不等式）；(c) 二者严格同序，本域只用序；(d) 哨兵塌缩使它连伪度量都不是 | §3 |
| R-2 | 「代码**不做归一化**（`na`/`nb` 直接开方后相乘），所以运行期实际是『缩放不变的相似度』而非度量距离」 | 自相矛盾：`embeddingClient.js:472` 除以范数之积**正是**归一化，缩放不变就是归一化的结果 | 「代码不把向量预先写回归一形式，而在比较时除范数；二者排序语义等价」 | §3「归一化措辞更正」 |
| R-3 | 「十二条链上的所有权重……折成一个可全序比较的标量 $\Phi$」「整条级联在数学上是一个保序复合：每一层都是单调的」 | 该 $\Phi$ 无代码载体：$\varphi_{\text{fuse}}$ 与 $Q$ 只在 web 链内算（`webSearchService.js:2296/2327/2329`），`unifiedSearch.js:204-207` 拿到四链后只 `mergeAndDedupe` 即 return，无跨源重打分；`crossSourceMerge.js:268` 的排序键是纯源优先级整数，从不比分数。且算子顺序也反了：代码是「先 cap（`:200-202`、`:2416`）→ 并集 → 去重 → totalCap」 | §0.1 主公式改写为「各路 cap → 并集 → 按 $\kappa_{\text{src}}$ 稳定排序 → Tier 1 精确去重 → Tier 2 Jaccard 吸收 → Top$_{40}$」的**字典序**；$\Phi_{\text{web}}$ 明确限定为 web 块内部标量；§0.4 说明跨源唯一键是 $\kappa_{\text{src}}\in\{0,1,2,9\}$，级联非保序 | §0.1 / §0.2 / §0.4 |
| R-4 | 「$\|\mathcal{T}(x)\|$ 是 Jaccard 与关键词重叠二者的**同一分母定义**——本域唯一被三处共用的词项真源」 | 记忆域关键词重叠不用 $\mathcal{T}$：`scoring.js:219` 取 `memdir._tokenizeForRecall`、`:314` 再经 `recallTokens.enrichTokens`；`memoryRecallTokens.js:8` 明说 base 只产「Latin 连续串(≥2) 与单个 CJK 字」，无 bigram。RAG 侧 `ragRetrievalService.js:196` 又用自己的 `_tokenize`（含 trigram） | §2 列三套代数对照表（基数 $2n-1$ / $n$+富化 / $3n-2$，ASCII 规则亦不同），把「同一分母」降为「$\mathcal{T}$ 只被三处消费」；复杂度上界注明各只对一套成立；登记缺口 B-16 | §2 |
| R-5 | 「$\Phi_{\text{final}}/\varphi\in[0.75,1.25]$，即质量分的相对影响被 $\beta$ 封顶，**永不能逆转** RRF 主导序」；§0 表格「$Q$ 永不压倒 $\varphi$」 | 乘性因子可逆转：$\varphi_A=1.0,Q_A=0\Rightarrow0.75$；$\varphi_B=0.85,Q_B=1\Rightarrow1.0625>0.75$。文档自写的区间 $[0.75,1.25]$ 就承认了这种可能 | 拆成两条：009.13 只证「相对扰动 $\le\beta/2$」；009.14 证「非保序（附反例）」+「保序充分条件 $\Delta_\varphi>\frac{1+\beta/2}{1-\beta/2}$（$\beta=0.5$ 时 $5/3$）」；$\beta=2$ 时无保序保证 | §8 |
| R-6 | 「两引擎条目更大**当且仅当** $w_2/(K+10)$ 与 $w_1/K$ 同量级」 | 双条件不成立也无定义：$w_2/(K+10)>0$ 恒成立故严格大于恒成立；「同量级」不是可判定谓词 | 009.12 改为可证的三条：(i) 比值 $=1+\frac{w_2}{w_1}\frac{K}{K+r}>1$ 恒成立；(ii) 对 $K$ 严格递增且极限 $K$-自由 $1+w_2/w_1$；(iii) 单引擎名次比 $\frac{K}{K+r}\nearrow1$。并挂上真实测试锚点 `webSearchParsers.test.js` | §7 |
| R-7 | 「`filterBubbleRisk` 阈值格」未声明 $N<3$ 早退 | `searchAdversarialVerifier.js:124-126` 对 `results.length < 3` 直接返 `low`；$N=2,D=0,C=0$ 时代码返 low 而格应判 high | 009.18 明写定义域为 $N\ge3$，$N<3$ 的取值是硬编码 `low` 而非格的外推，并给反例 | §9 |
| R-8 | 「第 35 名起调整后置信度恒为 0，而下游仍按低/中/高三档展示」 | 两处不准：(1) 页脚 `:433/434-436/437` 确有高三桶且读的是**已衰减**值；(2) 真正的三档 `riskLevel` 在 `confidenceScore` 内部 `:362-367` 由**衰减前** confidence 判定，位置衰减 `:400` 才施加，故 riskLevel 完全不受 $\delta_i$ 影响 | 009.17 把范围限定为：衰减只污染 `adjustedConfidence`（覆写 `_confidence.confidence`，`:407`）与页脚三桶计数；`riskLevel`/`flags`/`suggestions` 不受影响 | §9 |
| R-9 | §1 符号表「$w_e$ … `webSearchService.js :: _ENGINES`（:2171-2176）」；§7 接入点同 | 全文 Grep `_ENGINES`：只命中注释/env 字符串 `KHY_SEARCH_ENGINES`（:2194/2200/2212/2222），无 `_ENGINES` 定义或引用。行号 2171-2176 的权重表真实存在，但符号实名是 `ENGINE_REGISTRY`（定义在 :2170） | 全部改为 `ENGINE_REGISTRY`（:2170 定义 / :2171-2176 权重表） | §1 / §7 |
| R-10 | §8 接入点「`searchQualityEnhancer.js :: qualityScore / rerankWithQuality / **_recencyScore** / isThinContent`」 | 定义是 `function recencyScore(ts, now)`（:423），调用点 :512，导出 :685；全文无 `_recencyScore`（零命中） | 改为 `recencyScore`，并补 `domainTier` / `snippetQuality` / `clickbaitScore` / `isLinkFarm` 与各行号 | §8 |
| R-11 | §8 定义「$Q=\mathrm{clip}(w_aA+w_sS+w_rR+w_cC-c_{\text{cb}}\mathrm{cb}-c_{\text{lf}}\mathbb{1}[\mathrm{lf}]-c_{\text{th}}\mathbb{1}[\mathrm{th}])$，各分量归一至 $[0,1]$」但七个符号无默认值无 env 名 | 装饰性公式：读者算不出任何一个具体 $Q$。真实载体是 `searchQualityEnhancer.js:543-557` | §8 补七符号的 env 名 / 默认值 / 钳位表，并注明 $c_{\text{cb}}$ 乘的是连续 clickbait 分而非示性函数、「和为 1」非结构约束 | §8 |
| R-12 | §0 主公式「$x\in\operatorname{Dedup}_{\theta}\!\left(\bigcup_{s\in S(q)}\rho_s(q,\cdot)\right)$」 | 类型不良构：$\rho_s(q,\cdot)$ 是排序函数（映射），对函数取 $\bigcup$ 未定义；且 $S(q)$ 高估扇出（`unifiedSearch.js:181,186` grepPattern 为空则 grep 源不跑，`:171-173` 缺函数同理） | 改用 §1 已定义的候选集 $\mathcal{D}_s$ 取并集；$S(q)$ 改写为四个带条件的成员谓词 | §0.1 |
| R-13 | §3 不变量「`memoryEngine/vectorStore.js:11-13`」 | 该论证在文件头第 9-11 行（:9 量级 $10^1$–$10^2$、:10 无 ANN 故全表扫描、:11 $200\times768\approx15$ 万次乘加微秒级）；:12-13 已进入第 2 条理由（pip / better-sqlite3），与 ANN 论证无关 | 行号改为 `:9-11` | §3 |
| R-14 | §15 B-14「`capabilityMatrix/descriptors.js:383`」 | 按文档自定缩写规则应解析为 `src/capabilityMatrix/descriptors.js`，Test-Path 为 False；真实位置是 `src/services/domain/catalog/capabilityMatrix/descriptors.js`（内容对得上：:381 `isReversible: true`、:383 `invoke.export: null`） | 路径补全为 `src/services/domain/catalog/capabilityMatrix/descriptors.js`；§14 表格同步 | §14 / §15 B-13 |
| R-15 | §7 测试锚点「无直接单测（缺口 B-1：`tests/` 下无以 `fuseRankedLists` 命名的文件）」 | 复核时逐文件排查发现 `tests/webSearchParsers.test.js` 经 `webSearchService.js:2531` 的 `__parsersForTests` 钩子取到 `_fuseRankedLists`，其中有 5 项 RRF 专测（含共识胜过单引擎第 0 名的数值断言） | §7 补测试锚点；B-1 收窄为「权重无校准」，融合逻辑不再记为无测 | §7 / §15 B-1 |

---

## 16. 零硬编码原则

本域每一个数值都以 `env 覆盖 + 命名常量默认值` 双轨落地，且**默认值与旧行为逐点等价**：

- **读法统一**：`scoring.js :: _envNum(name, def, min, max)`、`crossSourceMerge.js :: _int/_float`（:33/:41）、`webSearchService.js :: _rrfK`（:689）、`ragRetrievalService.js :: _envInt`、`searchQualityEnhancer.js :: _float`——非有限值退默认、越界 clamp，绝不放任 `NaN` 进入公式。
- **开关三态可逆**：`KHY_MEMORY_VECTOR_RECALL` / `KHY_MEMORY_TIER_HALFLIFE` / `KHY_SEARCH_MOJEEK` 均以 `OFF=/^(0|false|no|off)$/i` 判定，未设 = 默认开；关时行为逐字节回退改造前（如 `tierHalfLifeEnabled` 关闭 ⇒ 单一全局半衰期，与改造前一致）。
- **叶子不读 env**：`repoMapRenderer.js` 明确「预算由调用方传入，渲染器从不读 env」；`crossSourceMerge.js` 无 IO、无模块状态。策略归调用方，渲染归叶子。
- **fail-soft require**：`webSearchService.js:60-260` 对五个核验叶子逐一 try/require（`:69` 质量、`:106` 对抗、`:143` 声明、`:180` 溯源、`:217` 矛盾），缺失则降级为上一级行为（无声明核验 ⇒ 仅对抗核验 ⇒ 仅质量重排 ⇒ 仅 RRF），而非整条链崩。
- **有界优先于完备**：`localCap`/`totalCap`/`maxTerms`/`embedBudget`/`maxBytes`/`snippetChars`/`MAX_TREE_*` 全部可调并钳位；越界即降级（重嵌、拒写、走 file、截断加页脚），不崩溃、不静默丢数据。
- **测试钩子是唯一的后门**：`webSearchService.js:2530-2549` 的 `__parsersForTests` 把 19 个内部函数（含 `_fuseRankedLists`/`_resolveFanout`/`_dedupKey`）暴露给单测，使「无网络也能测融合」成为可能——本域 43 项 RRF/解析测试全部走这条钩子。

---

*锚点核对说明：本文所有路径/符号/测试名/行号均来自本轮对 `core/runtime/node/backend/` 的逐文件 Read 与 Grep（未运行任何测试）；「测试断言了什么」全部读自测试源码，非执行结果。测试条数为本轮 `^\s*test\(` 行匹配实测值。§15「撤回与更正登记」记录本轮对抗复核抓出的每一条缺陷及其修复位置，未删除任何一条。*
