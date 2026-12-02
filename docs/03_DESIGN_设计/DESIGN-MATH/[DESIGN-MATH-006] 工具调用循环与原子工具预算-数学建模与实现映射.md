<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-006 | 阶段: 设计 -->
# 工具调用循环与原子工具预算 —— 数学建模与实现映射

> 本文档是**落地后的形式化规格**：讲「系统现在是什么数学对象、每个构件满足什么性质、哪条测试
> 证明哪条性质、性质对应哪段代码」，不讲动机、不复述背景。
>
> **代码锚点根为 `runtime/node/backend/src/`**。为少写前缀，本文采用以下缩写约定，凡与此
> 约定不符的路径一律写全：
>
> | 文中写法 | 实际路径 |
> |---|---|
> | `tool/…` / `tokenBudget.js` / `constraintLattice.js` / `intentGate.js` | `src/services/tool/…` / `src/services/tokenBudget.js` / `src/services/constraintLattice.js` / `src/services/intentGate.js` |
> | `constants/…` | `src/constants/…`（**不在** `services/` 下） |
> | `tools/…` / `utils/…` | `src/tools/…` / `src/utils/…`（**不在** `services/` 下） |
> | `domain/…` / `gateway/…` / `cli/…` | `src/services/domain/…` / `src/services/gateway/…` / `src/services/cli/…` |
>
> 测试锚点根为 `runtime/node/backend/tests/`。
> 目标函数 $J$ 与约束格 $\Pi_{\mathcal C}$ 沿用 [`[DESIGN-ARCH-002]` Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。
> **本篇只形式化约束侧**：本域（tool-loop）目前没有任何一处把工具循环的决策折进 $J$，
> 该接线状态如实登记在 §15 与 §16，不写成事实。
>
> **本文的自反纪律**：凡公式与实现不一致处，一律以「改正公式 + 登记缺口」双写收口，
> 不静默删除；凡引用不存在的路径，一律换成本轮实测路径。本轮复核抓出并已修正的缺陷
> 清单见 §16 的 T4 段。

---

## 0. 一页纸总览

本域在数学上是**两层嵌套的资源约束序贯决策过程**。外层是一个有界 horizon 的循环，状态
$s_t=(h_t,b_t,r_t,c_t)$；内层是每一轮开赛前的一次**工具面上线决策** $S_t\subseteq\mathcal U$。
它不是已解的优化问题，而是**一组可行性保持算子的复合**——每个算子都是一个纯函数或单调自动机，
合起来保证「不越界、不空集、不静默、可终止」：

$$
\boxed{
\begin{aligned}
&\pi^{*}=\arg\min_{\pi}\;\mathbb E\!\Big[\sum_{t} g(s_t,a_t,s_{t+1})+\Phi(s_T)\Big] \\
\text{s.t.}\quad
& \mathrm{cost}(S_t)\le B(w_t) &&\text{（工具表 token 预算）}\\
& S_t\supseteq \mathrm{TierA} &&\text{（常驻集硬约束，优先级 0）}\\
& a_t\in\Pi_{\mathcal C}(A_\text{full})(s_t),\qquad \Pi_{\mathcal C}(A_\text{full})(s_t)\neq\varnothing &&\text{（授权投影 + 活性）}\\
& \mathrm{used}_n\le N_\text{eff}+[\mathrm{graceUsed}=0] &&\text{（迭代上限 + grace 至多一次）}\\
& \mathrm{spend}_\text{tok}<C_\text{tok}\ \wedge\ \mathrm{spend}_\text{cny}<C_\text{cny} &&\text{（否则进 stop 终态；关态恒 ok）}\\
& \bigwedge_{d\in\mathcal D}\mathrm{sev}_d<\texttt{circuit\_breaker} &&\text{（否则 bail 收尾）}
\end{aligned}}
$$

第五行是全称量词而非存在量词：断路器约束要求**每一个**检测器都未顶到 `circuit_breaker`，
等价于 $\max_{d\in\mathcal D}\mathrm{rk}(\mathrm{sev}_d)<3$（实现正是取 max，见 §9）。
写成存在量词 $\bigvee$ 会让「绝大多数检测器报 ok」恒满足约束，使「否则 bail 收尾」这支永不触发。

目标函数 $J=\sum_t g+\Phi$ 在 CB-SSP 侧已定义且已测试；**在本域它只以「约束」形态出现，
不以「目标」形态出现**（缺口台账 T2-1）。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 工具表 token 预算 | 分段线性钳制函数 $B(w)$ | 单调有界、**阶跃**（非 Lipschitz）、纯函数 | `tool/toolTableBudget.js` | `toolTableBudget.test.js`（16 条） |
| 预算裁剪 | 优先级格 $\{0,1,2\}$ 上的体积贪婪 | 优先级 0 免裁、守恒、稳定序 | `tool/toolTableBudget.js` + `tool/effectiveToolSurface.js` | `toolTableBudget.test.js` |
| 迭代下界 | 线性标度 + 双向钳制 $\mathrm{minSafe}(cw)$ | 单调、有界、**阶跃**（非 Lipschitz） | `tool/loop/iterations.js` | `services/toolUseLoopBudgets.test.js`（7 条） |
| 迭代上限 | $\max/\min$ 组合式 + 一次性 grace | grace 恰一次；$\mathrm{used}\le\max+1$ | `domain/catalog/toolUseLoop/budgets.js`（86 行）+ `tool/loop/loopPrimitives.js` | `services/toolUseLoopBudgets.test.js` |
| 停止阶梯 | 三态单调自动机 | stop 吸收态；关态恒 ok | `tokenBudget.js` | `services/tokenBudget.test.js`（33 条） |
| 提示词内预算指令 | 三识别器正则语言 + SI 乘子 | 全函数、识别序固定 | `tokenBudget.js` | `services/tokenBudget.test.js` |
| 退避与重试预算 | 指数 + 均匀抖动；门控默认 + 分段钳制 | a.s. 有界 $M$；重试次数有界 | `tool/loop/recovery.js` | `services/toolUseLoopTransientBudget.test.js`（5 条） |
| 循环检测器 | 严重度格 $\Sigma$ 上的 join（最坏聚合） | **level** 与遍历顺序无关；并列时报告名依赖固定数组序 | `tool/toolLoopDetector.js` | `services/toolLoopDetector.test.js`（28 条） |
| 重复抑制 | streak 计数器 + 集合多样性比 | 豁免单调；仅 fs/shell/search | `tool/loop/repeatStreak.js` + `tool/toolLoopDetector.js` | `services/toolLoopDetector.test.js` |
| 工具台账 | 五次 filter 的四桶划分 | 四桶守恒 | `tool/loop/toolCallTally.js` | `toolCallTally.test.js`（5 条） |
| 常驻集 | $\mathrm{TierA}\cup H$ 受治理派生 | 确定性；$H=\mathrm{atomic}\setminus\mathrm{TierA}$ | `tool/coreDerivation.js` | `services/tool/coreDerivation.test.js`（10 条） |
| 工具面 | 漏斗 + 延迟揭示算子 | 揭示通道不可裁 | `tool/effectiveToolSurface.js` | `effectiveToolSurface.test.js`（13 条） |
| 授权投影 | 约束格 $\Pi_{\mathcal C}$ | 活性 $A(s)\neq\varnothing$；红线不动点 | `constraintLattice.js` | `services/constraintLattice.test.js`（25 条） |

**统一性论断**：本域全部算子共享同一个形状——**把一个连续或离散的局部度量，经一个有界单调的
钳制/投影函数，映射到一个有限状态标签上，再用这个标签做开或关的二元决策**。$B(w)$ 把窗口映射到
预算标量，$\mathrm{minSafe}(cw)$ 把窗口映射到迭代下界，$\mathrm{ratio}=\mathrm{spent}/C$ 把累计
开销映射到三态阶梯，$\mathrm{distinct}/\mathrm{tailLen}$ 把参数集合映射到豁免判定，
$\Pi_{\mathcal C}$ 把动作集映射到可行动作集。五者是同一族算子在五个不同定义域上的实例；
差别只在定义域（标量 / 标量 / 标量 / 集合 / 动作集）与值域（$\mathbb R_{\ge0}$ / $\mathbb N$ /
$\{\texttt{ok},\texttt{warn},\texttt{stop}\}$ / $\{\text{豁免},\text{不豁免}\}$ / $\mathcal P(\mathcal U)$）。

**统一性论断的边界（诚实收口）**：这一族算子里**没有任何一个是 Lipschitz 的**。$B(w)$ 与
$\mathrm{minSafe}(cw)$ 都含 $\lfloor\cdot\rfloor$，是**阶跃函数**；$\mathrm{ratio}$ 映射同样在
$\theta C$ 与 $C$ 两点跳变。把它们说成「连续有界投影」是范畴错误——它们是**有界单调的阶梯投影**。
本文凡涉及斜率的表述，一律只针对取整之前的仿射部分（见 §2 注 2、§4 命题 006.6）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $s_t=(h_t,b_t,r_t,c_t)$ | 状态 =（历史, 信念, 资源向量, 约束） | `toolUseLoopCore.js` 的循环体 + `conversationMessages` |
| $\mathcal U$ | 工具注册表全集 | `tools/index.js` 的 `registry.getAll()`（Map） |
| $\mathrm{atomic}$ | 常驻 profile 的声明名序列 | `tools/toolProfile.js::getProfileTools('atomic')`（:379） |
| $w_t$ | 本轮模型上下文窗口（token） | `chatOpts.contextWindowTokens` / `aiGateway.getModelContextWindow` |
| $B(w)$ | 工具表 token 预算 | `tool/toolTableBudget.js::resolveBudget` |
| $F_\text{bud}$ | 工具表预算**标量**下限 = 14000 | `tool/toolTableBudget.js::FLOOR` |
| $\mathrm{cost}(d)$ | 单个工具定义的 token 体积 | `constants/promptAnchors::estimateTokens`（:98） |
| $\rho_p(d)$ | 裁剪保留优先级 $\in\{0,1,2\}$ | `tool/toolTableBudget.js::priorityOf` |
| $S_t$ | 本轮上线集 | `tool/effectiveToolSurface.js::computeToolSurface` 的 `kept` |
| $W_t^{\text{(recall)}}$ | 召回段广告的未上线集 | `tool/effectiveToolSurface.js::getWithheldToolSurface` |
| $W_t^{\text{(stub)}}$ | 官方端点存根补的未上线集 | `tool/effectiveToolSurface.js::_funnelDroppedDefs`（进 `dropped`） |
| $\mathrm{Reveal}$ | 延迟揭示算子（三条既有通道） | 本地 `toolSearch`、`toolClusterActivation`、官方端点 `defer_loading` 存根 |
| $N_\text{eff}$ | 有效迭代上限 | `domain/catalog/toolUseLoop/budgets.js::resolveLoopBudgets` → `effectiveMaxIterations` |
| $T_\max$ | 墙钟预算（ms） | `tool/loop/iterations.js::_resolveMaxElapsedMs` |
| $r=(n,\tau,\mathrm{tok},\mathrm{cny})$ | 四条独立资源台账 | `tool/loop/loopPrimitives.js` / `tool/loop/usage.js` / `tokenBudget.js` |
| $C_\text{tok},C_\text{cny}$ | token / 金额两条 ceiling | `tokenBudget.js::resolveBudget`（env `KHY_TOKEN_BUDGET` / `KHY_TOKEN_BUDGET_COST_CNY`） |
| $\theta$ | warn 占用比 | `tokenBudget.js::DEFAULT_WARN_RATIO` = 0.8 |
| $\mathcal D$ | 循环检测器集合（`check()` 数组 $|\mathcal D|=11$） | `tool/toolLoopDetector.js::DEFAULT_CONFIG` |
| $\Sigma$ | 严重度全序格 | `tool/toolLoopDetector.js::check` 内的 `SEVERITY` 字面量（:846） |
| $\Pi_{\mathcal C}$ | 授权投影算子 | `constraintLattice.js::feasibleUnderPolicy`（:320），消费点 `tool/toolCalling.js:161-167` |
| $F_\text{esc}$ | **动作名集合**逃逸地板 | `constraintLattice.js::DEFAULT_LIVENESS_FLOOR`（:275） |
| $J,\,g,\,\Phi$ | 统一目标、单步代价、终端势 | [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1（本域未接线） |

**符号消歧（本轮修正）**：同一字母 $F$ 曾同时表示标量下限（14000）与动作名集合
（`{ask_user, askuserquestion, abort}`），一文档内两种类型。现统一为
$F_\text{bud}\in\mathbb R_{\ge0}$ 与 $F_\text{esc}\in\mathcal P(\text{动作名})$，后文不再复用裸 $F$。

**检测器计数口径（诚实登记）**：`check()`（toolLoopDetector.js:830-843）的 `results` 数组确有
11 项，与 `|\mathcal D|=11` 一致；但该函数正上方的源码注释仍写「Check all 8 detectors」——
注释过期，数字以数组为准。

零硬编码原则见文末；此处先记一句：上表每个符号都对应一个 env 旋钮或命名常量，无一处裸字面量阈值。

---

## 2. 工具表 token 预算 $B(w)$ —— 分段线性钳制

**定义.** 给定上下文窗口 $w\ge0$、环境 $\epsilon$，记**本门的**关词集合
$\mathrm{OFF}_\text{table}=\{\texttt{0},\texttt{false},\texttt{off},\texttt{no}\}$
（**不含** `''`，见下注 1），未知窗口回退 $w_0=128000$
（`constants/contextWindowDefaults.js::UNKNOWN_MODEL_CONTEXT_WINDOW`，:22），
常数 $\rho=0.12$、$F_\text{bud}=14000$、$C=32000$（`toolTableBudget.js` 的 `RATIO` / `FLOOR` / `CEIL`）：

$$
B(w;\epsilon)=
\begin{cases}
\infty & \epsilon.\texttt{KHY\_TOOL\_TABLE\_BUDGET}\in\mathrm{OFF}_\text{table}\\[2pt]
\lfloor \epsilon.\texttt{KHY\_TOOL\_TABLE\_BUDGET}\rfloor & \text{该 env 为正整数（运营 dial）}\\[2pt]
\min\big(C,\ \max(F_\text{bud},\ \lfloor \rho\cdot (w>0?w:w_0)\rfloor)\big) & \text{否则}
\end{cases}
$$

**注 1（本轮修正：关词集不含 `''`）.** `toolTableBudget.js:42-44` 的
`_off(v) = ['0','false','off','no'].includes(String(v == null ? '' : v).trim().toLowerCase())`
列表里**没有** `''`；且 `_posInt('')` 得 0（不大于 0），故
`KHY_TOOL_TABLE_BUDGET` 为**空串或未设**时走的是**默认 clamp 分支**，不返回 $\infty$。
文档早期把 `tokenBudget.js:32` 的 `OFF_VALUES = ['0','false','off','no','']`（那是
`KHY_TOKEN_BUDGET` 的关词集，那里 `''` 确实表示关）错安到了本门上。运维后果：
把本 env 置空期望「不裁剪」，实际得到的是默认 clamp 预算。两套语义的分叉在 §7 另有一次
（`promptTokenBudgetEnabled`），三处互不相同，不可混用。

**命题 006.1（单调有界）.** 在默认分支上，$B$ 对 $w$ 单调非减；且
$F_\text{bud}\le B(w)\le C$ 对所有 $w>0$ 成立；触底拐点 $w^{*}=\lceil F_\text{bud}/\rho\rceil=116667$，
封顶点 $w^{**}=\lceil C/\rho\rceil=266667$。精确地：

$$
w\ge w^{**}\Rightarrow B=C,\qquad w<w^{*}\Rightarrow B=F_\text{bud},\qquad
w^{*}\le w<w^{**}\Rightarrow F_\text{bud}<B<C
$$

*证明要点*：$\lfloor\rho w\rfloor$ 单调非减（$\rho>0$），$\max(\cdot,F_\text{bud})$ 与
$\min(C,\cdot)$ 均为单调算子，复合保单调。$w\ge w^{**}=266667\Rightarrow\rho w\ge32000.04
\Rightarrow\lfloor\rho w\rfloor\ge32000=C\Rightarrow B=C$。
$w<w^{*}=116667\Rightarrow w\le116666\Rightarrow\rho w\le13999.92<F_\text{bud}
\Rightarrow B=F_\text{bud}$。
（早期版本把第二支写成 $B\le F_\text{bud}$，是错的：取 $w=200000<w^{**}$，
$\lfloor0.12\cdot200000\rfloor=24000$，$B=\min(32000,\max(14000,24000))=24000>F_\text{bud}$——
这个反例就写在本文 §2 自己引的测试断言 `resolveBudget(200000) === 24000` 里。）

**注 2（$B$ 是阶跃函数，不是 Lipschitz 的）.** $\lfloor\rho w\rfloor$ 在每个
$w=k/\rho$（$k\in\mathbb Z$）处跳 $+1$，因此 $B$ 作为 $\mathbb R_{>0}\to\mathbb R$ 的映射
**没有任何有限 Lipschitz 常数**。斜率 $\rho=0.12$ 只属于取整之前的仿射部分
$w\mapsto\rho w$；把「仿射部分的斜率」说成「$B$ 的 Lipschitz 常数」是范畴错误。
$B$ 的正确刻画是：**单调、有界、piecewise-constant、单位跳阶**。

**命题 006.2（纯函数性）.** $B$ 零 IO、零 `Date`/`Math.random`、无模块级可变状态；
同一 $(w,\epsilon)$ 两次求值逐位相同。
*证明要点*：函数体只做 `Number`/`Math` 运算与一次 env 读；`toolTableBudget.js` 头部自述
「纯叶子：零 require 循环、零 IO」。

**不变量/复杂度.** $O(1)$ 时间；值域 $\{ \infty \}\cup\mathbb Z_{>0}$，$\infty$ 是「不裁剪」的顶元
（见命题 006.3 的免裁条款与之相容）。

**测试锚点.** `tests/toolTableBudget.test.js`（16 条，本轮逐条读了断言名）：
`budget is clamp(window × RATIO, FLOOR, CEIL)` 逐点断言四个实测窗口
（$64000\to14000$ 触底、$128000\to15360$、$200000\to24000$、$1048576\to$`CEIL` 封顶），
并断言 `resolveBudget(0)` 与 `resolveBudget(-5)` 均等于 `resolveBudget(128000)`（未知窗口回退）；
`an explicit positive KHY_TOOL_TABLE_BUDGET is used verbatim (operator dial)` 断言 $64000\to9000$；
`the trim is monotone in the window size` 断言 kept 规模随窗口单调不降。
注：`KHY_TOOL_TABLE_BUDGET=0 disables trimming entirely (byte-identical to today)` 这条锁死的是
**显式 `'0'`** 这一支，**不**覆盖空串/未设（见注 1）——空串分支没有任何测试背书。
`tests/effectiveToolSurface.test.js` 的 `no window supplied → the repo's documented fallback (128K) drives the budget`
锁死 $w_0$。

**接入点.** `tool/toolTableBudget.js::resolveBudget` / `RATIO,FLOOR,CEIL` / `_off` / `_posInt`；
上游调用点 `tool/effectiveToolSurface.js::computeToolSurface`（`opts._contextWindow`）。

---

## 3. 优先级格上的体积贪婪裁剪

**定义.** 保留优先级映射 $\rho_p:\mathcal U\to\Pi=\{0,1,2\}$（$0$ 为最高保留级）：

$$
\rho_p(d)=
\begin{cases}
0 & \texttt{isCore}(d)\ \lor\ d\in\{\texttt{toolSearch},\texttt{toolRecommend}\}\\
1 & \texttt{isMetaTool}(d)\\
2 & \text{否则}
\end{cases}
$$

$\Pi$ 配通常序构成三级全序格（$\sqcap=\min$、$\sqcup=\max$）。给定 $B=B(w)$，裁剪为：

$$
\mathrm{kept}=\{d:\rho_p(d)=0\}\ \cup\ \mathrm{GreedyPrefix}_{\rho_p}\big(\{d:\rho_p(d)>0\},\ B-\mathrm{cost}_0\big),
\qquad \mathrm{dropped}=\mathcal U\setminus\mathrm{kept}
$$

其中 $\mathrm{GreedyPrefix}$ 按 $\rho_p$ 升序、同级按注册表原序稳定扫描，装入条件为
$\mathrm{acc}+\mathrm{cost}(d)\le B$；$\mathrm{cost}_0=\sum_{\rho_p=0}\mathrm{cost}(d)$（优先级 0 可把预算顶爆）。
V8 的 `Array.prototype.sort` 对 $>10$ 元素不稳定，故实现显式带索引做 tie-break，末尾再按原相对序重排。

**命题 006.3（逃逸通道不可裁）.** $\forall w:\ \mathrm{kept}\supseteq\{d:\rho_p(d)=0\}$。
*证明要点*：装入条件写成 `mustKeep || tokens + cost <= budget`，`mustKeep` 短路掉体积判据。
*意义*：若连 `toolSearch` 一并裁掉，`# Additional Tools` 段承诺的「可按需取回」即成谎言，
裁剪从「可恢复的省 token」退化为「永久阉割能力面」。

**命题 006.4（守恒）.** $\mathrm{kept}\uplus\mathrm{dropped}=\mathcal U$，即
$|\mathrm{kept}|+|\mathrm{dropped}|=|\mathcal U|$。
*证明要点*：单遍扫描中每个 def 恰好进入 `kept` 或 `dropped` 之一，无第三条分支。

**命题 006.5（确定性与稳定序）.** 输入同序 $\Rightarrow$ 输出同序；且 `kept` 的相对序等于
其在 $\mathcal U$ 中的原相对序（prompt 缓存友好）。
*证明要点*：索引 tie-break 消除 sort 不稳定性；收尾用 `order` Map 重排。

**不变量/复杂度.** 时间 $O(n\log n)$（sort 主导），空间 $O(n)$；`tokensAfter ≤ max(B, cost_0)`。
裁剪后体积相对全量的实测压缩：191 defs / 59,235 token → 64K 窗口约 14,010 token（>3×）。

**测试锚点.** `tests/toolTableBudget.test.js`：
`the core on-demand set always survives, even over budget`（$w\in\{32000,64000,128000\}$ 三档逐一断言命题 006.3）；
`no silent truncation: dropped names are reported` 断言 `kept.length + dropped.length === FULL.length` 且 `dropped.length > 0`（命题 006.4 + 不静默截断）；
`trimming preserves the original relative order (stable prefix / prompt cache)` 断言索引严格递增（命题 006.5）；
`meta tools (tier 1) outrank everything else when the budget bites` 断言元工具在预算咬合时优于领域工具；
`a 64K window drops the table from ~59k to ~14k tokens (4x)` 断言体积压缩比。

**接入点.** `tool/toolTableBudget.js::priorityOf` / `trimToBudget` / `RATIO,FLOOR,CEIL`；
`isCore` 由 `tool/effectiveToolSurface.js::isAlwaysOnCore`（漏斗开）或 `isWeakCoreTool`（漏斗关）注入。

---

## 4. 上下文窗口 → 最小安全迭代数 $\mathrm{minSafe}(cw)$

**定义.** 记无效窗口判据 $\mathrm{inv}(cw)\iff \neg(cw\in\mathbb R\wedge cw>0)$：

$$
\mathrm{minSafe}(cw)=
\begin{cases}
8 & \mathrm{inv}(cw)\\[2pt]
\max\big(5,\ \min(15,\ \lfloor cw/20000\rfloor)\big) & \text{否则}
\end{cases}
$$

常数落地：`tool/loop/iterations.js::MIN_SAFE_ITERATIONS_FALLBACK` $=8$（:35），除数 $20000$ 为字面常量（:44）。
源码注释给出口径：每轮工具结果约占上下文 5%，最多 60% 给工具轮次，留 40% 给系统提示 + 模型输出。

**命题 006.6（单调 + 有界 + 阶跃；非 Lipschitz）.** 在有效分支上
$\mathrm{minSafe}$ 单调非减；值域 $\subseteq\{5,6,\dots,15\}$；无效输入恒为 $8$。
$\mathrm{minSafe}$ 是 **piecewise-constant 的阶跃函数**：在每个
$cw=20000k$（$k=6,7,\dots,15$）处跳 $+1$，其余处恒定。因此它作为
$\mathbb R_{>0}\to\mathbb R$ 的映射**不是 Lipschitz 的**（Lipschitz 常数无界）。
*证明要点*：$\lfloor\cdot/20000\rfloor$、$\min(15,\cdot)$、$\max(5,\cdot)$ 三者都是单调算子，
复合保单调；$\lfloor cw/20000\rfloor\in\mathbb Z_{\ge0}$，经双向钳制后落在 $[5,15]$。
反例（否定 Lipschitz）：$\mathrm{minSafe}(119999)=\mathrm{minSafe}(120000-1)=5$，
$\mathrm{minSafe}(120000)=6$，即 $|\Delta f|=1$ 而 $|\Delta cw|=1$，远大于任何形如
$1/20000$ 的界。
*斜率归属（诚实收口）*：$1/20000$ 是取整**之前**的仿射映射 $cw\mapsto cw/20000$ 的斜率，
不是 $\mathrm{minSafe}$ 的 Lipschitz 常数。本文 §0 总览表与 §4 早期版本把前者写成后者，
属范畴错误，已改。

**不变量/复杂度.** $O(1)$；$\mathrm{minSafe}$ 是 $N_\text{eff}$ 的**下界**（命题 006.7 用到），
因此窗口越小迭代越少——但注意时间预算 $T_\max$ 与它无联动（缺口台账 T2-8）。

**测试锚点.** `tests/services/toolUseLoopBudgets.test.js`（7 条，本轮逐条读了断言名）：
`dynamicMinSafe floor wins over a small boost-sum` 断言 boost-sum 小于 $\mathrm{minSafe}$ 时
$\mathrm{effectiveMaxIterations}$ 取 $\mathrm{minSafe}$（下界生效）；
`context window present in chatOpts → gateway NOT required` 与
`context window absent + preferredModel → gateway queried; throwing loader is fail-soft`
共同锁死 $cw$ 的取数路径与 fail-soft（保证 $\mathrm{minSafe}$ 的输入可复现）。
诚实登记：$\mathrm{minSafe}$ 的**跳阶边界**（$cw=120000$ 得 6、$119999$ 得 5）与
**无效输入得 8** 这两条边界在磁盘上未见专门断言，只被上述「下界生效」一条间接覆盖。

**接入点.** `tool/loop/iterations.js::_resolveMinSafeIterations`（:37）/ `MIN_SAFE_ITERATIONS_FALLBACK`；
经 `domain/catalog/toolUseLoop/budgets.js::resolveLoopBudgets` 的 `resolveMinSafeIterations` 注入
（该叶子 86 行、零静态 require，四个 core-local resolver 由调用方注入）。

---

## 5. 迭代上限的组合公式与一次性 grace 延展

**定义.** 记显式请求谓词 $E\iff (\texttt{requestedMaxIterations}\neq\texttt{undefined}\wedge\neq\texttt{null})$，
模式加成 $\beta_\text{mode}\in\{24,18,12,6,0\}$（`intentGate.js::getLoopLimitBoost` 的 `outerBoost`，:886-903，
按 `goal` / `coding` / `ultrawork` / `analyze` 命中，否则 0），瞬时恢复预算 $R_\text{transient}$，
harness 加成 $\beta_\text{harness}=\texttt{harnessProfile.maxIterationsBoost}\ ||\ 0$：

$$
N_\text{eff}=\max\Big(\mathrm{minSafe}(cw),\ \ E\ ?\ N_\text{res}\ :\ \min\big(200,\ N_\text{res}+\beta_\text{mode}+R_\text{transient}+\beta_\text{harness}\big)\Big)
$$

其中 $N_\text{res}$ 本身由 `tool/loop/iterations.js::_resolveMaxIterations`（:59-79）给出。记
$\mathrm{raw}=E\ ?\ \texttt{requestedMaxIterations}\ :\ \epsilon.\texttt{KHY\_TOOL\_LOOP\_MAX\_ITERATIONS}$，
且 $\mathrm{raw}=\bot$ 表示「两者都缺位」：

$$
N_\text{res}=\mathrm{scaleIterations}\Big(\mathrm{raw}=\bot\ ?\ 100\ :\ \mathrm{clamp}_{[\mathrm{minSafe},\,100]}(\mathrm{raw})\Big),
\qquad
\mathrm{scaleIterations}(x)=
\begin{cases}
x & \text{20x 门关}\\
\min\big(100,\max(x,t_{20})\big) & \text{20x 门开}
\end{cases}
$$

（$t_{20}$ 为 20x 模式的目标迭代数，见 `twentyXMode.js:90-97`；两支都以 `Math.min(100, …)` 收口，
故 $N_\text{res}\le100$ 无条件成立。）

**命题 006.7（两条分支的差别只在 boost-sum 与 200 封顶，不在 100 封顶）.** $E$ 为真时
$N_\text{eff}$ 不被 boost、不被 200 封顶，但仍被 $\mathrm{minSafe}$ 兜底；$E$ 为假时
boost-sum 先封 200 再被 $\mathrm{minSafe}$ 兜底。**并且两支都经过
$\mathrm{clamp}_{[\mathrm{minSafe},\,100]}$**：`iterations.js:71`
`const base = raw === null ? MAX_ITERATIONS : _clampInt(raw, MAX_ITERATIONS, minSafe, 100)`
对显式支同样生效，`scaleIterations`（`twentyXMode.js:90-97`）又套一层 `Math.min(100, …)`。
故生产环境里调用方传 `requestedMaxIterations=500` 得到的是 **100**，不是 500。
*证明要点*：公式的两个分支分别省略/包含 boost-sum 与 $\min(200,\cdot)$，而外层的
$\max(\mathrm{minSafe},\cdot)$ 与内层的 $\mathrm{clamp}_{[\mathrm{minSafe},100]}$ 对两支共同生效。
*测试锚点的诚实边界*：`explicit requestedMaxIterations → resolved value, no boost, no 200-cap`
之所以能过，是因为它把 `resolveMaxIterations` 桩成 `() => 500`（`budgets.js` 是零 require 叶子，
resolver 由调用方注入）——该测试证明的是 **`budgets.js` 组合层不设 200 帽**，
**不**证明 `_resolveMaxIterations` 不设 100 帽。两层语义不可混引（缺口台账 T2-13）。

**命题 006.8（grace 恰一次）.** 设 $\mathrm{used}$ 为已耗迭代数、$\mathrm{graceUsed}\in\{0,1\}$：

$$
\mathrm{graceAvailable}(s)\iff \big(\mathrm{used}\ge\max\ \wedge\ \mathrm{graceUsed}=0\big),
\qquad \mathrm{used}_\text{next}=\mathrm{used}+1,\quad \mathrm{graceUsed}_\text{next}=1
$$

故整个运行满足 $\mathrm{used}\le\max+1$，且 $\mathrm{useGrace}()$ 是幂等置位。
*证明要点*：`useGrace` 只写 `_graceUsed=true`，无递减路径；`graceAvailable` 同时要求 `depleted && !graceUsed`。

**命题 006.9（$T_\max$ 的值域）.**
$$
T_\max=\mathrm{applyMultiplier}\big(\psi_{\text{posInt}}(\epsilon.\texttt{KHY\_TOOL\_LOOP\_MAX\_MS},\,600000,\,5000,\,1800000)\big),
\qquad \psi_{\text{posInt}}(v,fb,lo,hi)=
\begin{cases}fb & \text{解析失败或 }n<lo\\ \min(hi,n)&\text{否则}\end{cases}
$$
$\mathrm{applyMultiplier}(x)=\mathrm{round}(x\cdot m)$，$m=\mathrm{clamp}(\epsilon.\texttt{KHY\_TIMEOUT\_MULTIPLIER},0.1,10.0)$，
未设/无效时 $m=1.0$。于是 $T_\max\in[500,\ 18\,000\,000]$ ms，默认值 $600000$ ms。
**低侧不是 clamp 而是回退**：`KHY_TOOL_LOOP_MAX_MS=1000`（$<5000$）得到的是
$600000$，**不是** $5000$（`iterations.js:24-30` 的 `_parsePositiveInt` 在 `n < min` 时返回 fallback）。
早期版本把值域写成 $[5000,1800000]$，漏掉了乘数这一层，实际界宽 10 倍（缺口台账 T2-14）。

**不变量/复杂度.** $O(1)$；$N_\text{res}\le100$ **对两支都成立**（见命题 006.7），
所以默认分支的 boost-sum $\le 100+24+R_\text{transient}+\beta_\text{harness}$，
$N_\text{eff}\in[\mathrm{minSafe},\,200]\subseteq[5,200]$。

**测试锚点.** `tests/services/toolUseLoopBudgets.test.js`：
`explicit requestedMaxIterations → resolved value, no boost, no 200-cap`（命题 006.7 第一支，注意其桩口径）；
`no explicit → boost-sum (resolved+outerBoost+transient+harness) applied`（第二支的 boost 侧）；
`no explicit and sum > 200 → capped at 200`（封顶）；
`dynamicMinSafe floor wins over a small boost-sum`（兜底）；
`transientRecoveryMax + maxElapsedMs are pure pass-through`（三元组的另两维是注入 resolver 的纯透传）。
诚实登记：$T_\max$ 的乘数层与「低侧回退」两条语义在 `toolUseLoopBudgets.test.js` 里**没有**
对应断言（该测试只验证 pass-through）。
grace 的一次性由 `tool/loop/loopPrimitives.js::IterationBudget` 的三个 getter 表达，
其行为锚在 `toolUseLoopCore.js` 的 grace arm 接线点（缺口台账 T2-10：该 god file 未整读，
grace arm 只按锚点确认）。

**接入点.** `domain/catalog/toolUseLoop/budgets.js::resolveLoopBudgets`（86 行零静态 require 叶子）；
`tool/loop/loopPrimitives.js::IterationBudget`（`remaining` / `depleted` / `graceAvailable` 三 getter）；
`tool/loop/iterations.js::_resolveMaxIterations` / `_resolveMaxElapsedMs` / `_parsePositiveInt` /
`_clampInt` / `MAX_ITERATIONS` / `MAX_ELAPSED_MS_DEFAULT`；`adaptiveOutput.js::applyMultiplier`（:49）
与 `getTimeoutMultiplier`（:32）；`twentyXMode.js::scaleIterations`（:90）；
`intentGate.js::getLoopLimitBoost`（:886）。

---

## 6. 四条台账上的停止阶梯（三态单调自动机）

**定义.** 对标量维 $i\in\{\texttt{tok},\texttt{cny}\}$，记累计 $\mathrm{spend}_i$、ceiling $C_i>0$、
warn 比 $\theta$（默认 0.8，钳 $[0,1]$）：

$$
\mathrm{ratio}_i=\frac{\mathrm{spend}_i}{C_i},\qquad
\mathrm{state}_i=
\begin{cases}
\texttt{stop} & \mathrm{spend}_i\ge C_i\\
\texttt{warn} & \mathrm{spend}_i\ge \theta C_i\\
\texttt{ok} & \text{否则}
\end{cases}
\qquad
\mathrm{halt}\iff \exists i:\ C_i>0\ \wedge\ \mathrm{state}_i=\texttt{stop}
$$

ceiling 语义即开关：$C_i\le0$（未设 / 关词 / 非有限 / 负）$\Rightarrow\mathrm{state}_i\equiv\texttt{ok}$。
两条维共用同一私有阶梯 `_assessScalar`（`tokenBudget.js:166-192`，防止两个公开评估器漂移成不同自动机）。
另有第三条提示词内 ceiling：$\epsilon.\texttt{KHY\_PROMPT\_TOKEN\_BUDGET}$ 默认开，
经 `parseTokenBudget` 从用户原文解析出**本轮** ceiling，层叠在 env 默认值之上。

**命题 006.10（总函数性 / fail-soft）.** $\mathrm{state}_i$ 对任意输入（含非对象、负数、
NaN、字符串）均有定义且落在三态内，不抛。
*证明要点*：入口 `_nonNeg` 把一切非有限/负值归零；函数体无 throw 路径。

**命题 006.11（关态逐字节回退）.** $C_i\le0\Rightarrow\mathrm{state}_i\equiv\texttt{ok}$，
即预算门关闭时循环永不因该维停止——与加门之前逐字节等价。
*证明要点*：`if (ceiling <= 0) return {state:'ok', …}` 前置返回（:169-171）。
*默认配置推论（本轮补）.* `KHY_TOKEN_BUDGET` 未设 $\Rightarrow C_\text{tok}=0$
（`tokenBudget.js:89`：unset 归入 `OFF_VALUES`）；`KHY_TOKEN_BUDGET_COST_CNY` 未设
$\Rightarrow C_\text{cny}=\texttt{TOKEN\_BUDGET\_DEFAULT\_COST\_CEILING\_CNY}=0$
（`constants/serviceDefaults.js:896-899`，头注释明写「**默认 0 = 关**」）。
**即默认配置下两条预算门都是关的**，$\mathrm{halt}$ 恒假。

**命题 006.12（stop 是吸收态 ⇒ 条件终止性）.** 固定 $(C_i,\theta)$，$\mathrm{spend}_i$ 跨轮单调非减，
故 $\mathrm{state}_i$ 单调不减；一旦 `stop` 则永 `stop`。
*证明要点*：$\mathrm{spend}_{i,t+1}\ge\mathrm{spend}_{i,t}$ 是累加器的定义性质。

**命题 006.13（无条件全局上界）.** 不论预算门开否，循环调用数 $\le$ `CIRCUIT_BREAKER_THRESHOLD`
（默认 50，env `KHY_TOOL_CIRCUIT_BREAKER_THRESHOLD` 可调，`toolLoopDetector.js:38-43`）；
迭代数 $\le N_\text{eff}\le200$（命题 006.7）；墙钟 $\le T_\max$（命题 006.9）。
三者都是**与 env 预算门无关**的界，构成终止性的真实证明路线。
*证明要点*：断路器在 `record` 里对 `totalCalls` 计数（:762），`_checkCircuitBreaker`（:880-890）在 `totalCalls >= circuitBreakerThreshold` 时顶到
$\Sigma$ 的顶元 $\texttt{circuit\_breaker}$，走 bail 收尾。
*与早期版本的分歧*：早期命题 006.11 写「四条台账各自有界，故循环必在有限轮内停机」，
其前提在默认配置下**为假**——$C_\text{tok}=C_\text{cny}=0$ 时两条维恒 `ok`（命题 006.11 自己承认），
与「各自有界」自相矛盾。现拆成两条：006.12 证明吸收态性质（条件成立），
006.13 给出无条件的界（真正让停机成立的那条）。

**不变量/复杂度.** 每轮 $O(1)$；`remaining_i = max(0, C_i − spend_i)`。
诚实收口：`buildBudgetStopNotice` 规定**每一维只在自己的累计真正达到自己的 ceiling 时才发言**
——金额侧停止而 token 侧未超时，不得宣称 token 用尽（反之亦然）；计价不可达时明说降级而非伪造。

**测试锚点.** `tests/services/tokenBudget.test.js`（**33 条**，本轮逐条读了断言名）：
`assessBudget: ok below warn band` / `warn at/above warnRatio, below ceiling` / `stop at/above ceiling`
（命题 006.12 的三态边界；早期版本把这三条错引到 §4 的命题 006.6，已改）；
`assessBudget: ceiling <= 0 → always ok (byte-fallback / disabled)`（命题 006.11）；
`resolveBudget: warnRatio default + clamp to 0..1`（$\theta$ 的钳制）；
`assessBudget: negative/garbage spent coerced to 0 → ok`、`assessBudget: no args → ok (disabled)`（命题 006.10）；
`buildBudgetStopNotice: contains spend/ceiling under active ceiling` /
`buildBudgetStopNotice: empty string when gate disabled` /
`buildBudgetStopNotice: no args → empty string (fail-soft)`；
`resolveBudget: unset env → disabled (ceiling 0)` / `explicit off tokens → disabled` /
`negative / non-numeric → disabled (ceiling 0)` / `float ceiling floored to int`。
提示词指令侧见 §7。

**接入点.** `tokenBudget.js::resolveBudget`（:82）/ `assessBudget` / `assessCostBudget` /
`_assessScalar` / `buildBudgetStopNotice` / `_resolveCostCeilingCNY`；
`constants/serviceDefaults.js::TOKEN_BUDGET_DEFAULT_COST_CEILING_CNY`（:896）；
`tool/loop/usage.js::_accumUsage` / `_cumulativeUsage`（六字段累计：
prompt/completion/total/cacheRead/cacheWrite/rounds）。

---

## 7. 提示词内预算指令：三识别器正则语言

**定义.** 在用户原文 $x\in\Sigma^{*}$ 上定义三个识别器与一个乘子表
$\mu=\{\texttt{k}:10^3,\texttt{m}:10^6,\texttt{b}:10^9\}$（`tokenBudget.js::_BUDGET_MULTIPLIERS`，:243）：

$$
\mathcal L_\text{start}=\{x:\ \mathrm{Start}(x)\},\qquad
\mathcal L_\text{end}=\{x:\ \mathrm{End}(x)\},\qquad
\mathcal L_\text{verbose}=\{x:\ \mathrm{Verbose}(x)\}
$$

$$
\mathrm{parse}(x)=\nu(x)\cdot\mu(\mathrm{sfx}(x))
$$

其中 $\nu(x)$ 为首个命中的数值、$\mathrm{sfx}(x)$ 为其后缀；识别序固定为
$\mathcal L_\text{start}\to\mathcal L_\text{end}\to\mathcal L_\text{verbose}$，均不命中则返回 $\mathrm{null}$。

三个谓词的**正则原文**（`tokenBudget.js:240-242`，逐字节转抄；**刻意置于数模式之外**）：

```
_SHORTHAND_START_RE = /^\s*\+(\d+(?:\.\d+)?)\s*(k|m|b)\b/i
_SHORTHAND_END_RE   = /\s\+(\d+(?:\.\d+)?)\s*(k|m|b)\s*[.!?]?\s*$/i
_VERBOSE_RE         = /\b(?:use|spend)\s+(\d+(?:\.\d+)?)\s*(k|m|b)\s*tokens?\b/i
```

> **为什么正则不进数学模式（本轮修正）**：`\s`、`\d`、`\b` 在 LaTeX / KaTeX / MathJax 的
> 数模式里是控制序列而非字面量（`\s`、`\d` 未定义会直接报错，`\b` 是下加杠 accent），
> 本仓文档渲染链走 KaTeX（`delivery/channel/web/ai-frontend/public/vendor/khyos-muya.js` 内含 katex），
> 把正则原文塞进 `$…$` 会让整段渲染失败。故这里只把**语言**（正则描述的集合）写成数学，
> 正则字面量留在代码块里。同理，金额维度一律写 `\mathrm{cny}` 而不写 `$`（见 §15）。

**命题 006.14（全函数性 + 锚定性）.** $\mathrm{parse}:\Sigma^{*}\to\mathbb R_{\ge0}\cup\{\mathrm{null}\}$
是全函数、确定性，且 `''`、非字符串、`+500`（无后缀）、`500k rows`（无 `+` 锚）均归 $\mathrm{null}$。
*证明要点*：简写形式要求字面 `+` 分别锚定行首/行尾，verbose 要求尾随 `token(s)` 词；
三条正则的数值组都是**非捕获组** `(?:\d+(?:\.\d+)?)`，捕获组序号只有两个（数值、后缀），
无捕获组副作用；`_parseBudgetMatch` 对非有限值返回 `null`（:245-252）。
*意义*：把「用户随口说的数字」与「用户显式下达的预算」在语言层面分开，无需语义模型。

**不变量/复杂度.** 三次 `String.match`，$O(|x|)$；**$\mathrm{parse}$ 的像不是整数集**——
`_parseBudgetMatch` 返回 `n * mult`（:251），**不取整**，取整发生在
`resolvePromptBudget` 的 `Math.floor(n)`（:310）。故
$\mathrm{parse}(\texttt{'+1.0005k'})=1000.5$ 而非 $1000$，$\mathrm{parse}$ 的像是
$\{\nu\cdot\mu(\mathrm{sfx})\}$ 这个可稠密于 $\mathbb R_{\ge0}$ 的集合（$\nu$ 可取小数）。
早期版本写「像是 $\mu$ 的整数倍经 $\lfloor\cdot\rfloor$ 后的集合」，与同节自己引的
`resolvePromptBudget: floors fractional directive` 测试互相矛盾，已改。
门控 `promptTokenBudgetEnabled`（:286-292）的 off 集是 `['0','false','off','no']`，**不含** `''`
（与 `KHY_TOKEN_BUDGET` 的语义刻意不同：那里 `''` 表示关，见 §2 注 1）。

**测试锚点.** `tests/services/tokenBudget.test.js`：
`parseTokenBudget: start shorthand +500k / +2.5M / +1b`、`start shorthand tolerates leading whitespace`、
`end shorthand, trailing period / whitespace`、`verbose use/spend N tokens (anywhere, singular ok)`、
`case-insensitive suffix`（乘子表）、`null for non-directives`、`fail-soft on non-string`（命题 006.14）；
`promptTokenBudgetEnabled: default on (unset / empty)` / `0/false/off/no → off (case/space-insensitive)`（门控语义分叉）；
`resolvePromptBudget: gate on + directive → floored ceiling` / `gate off → null (byte-fallback to env ceiling)` /
`no directive → null` / `floors fractional directive`（层叠语义 + 取整归属）。

**接入点.** `tokenBudget.js::parseTokenBudget`（:260）/ `_BUDGET_MULTIPLIERS` /
`promptTokenBudgetEnabled` / `resolvePromptBudget`（:302）/ `_parseBudgetMatch`；
三个正则字面量 `_SHORTHAND_START_RE` / `_SHORTHAND_END_RE` / `_VERBOSE_RE`（:240-242）。

---

## 8. 退避与重试预算：指数 + 抖动，门控默认 + 分段钳制

**定义.** 记尝试序号 $a\in\mathbb Z$、base $B_0=\max(300,\ \epsilon.\texttt{KHY\_TOOL\_LOOP\_RECOVERY\_DELAY\_MS}\ ||\ 1200)$：

$$
\mathrm{delay}(a)=\big\lfloor B_0\cdot 1.65^{\,\mathrm{clamp}(a,0,4)}+U[0,300)\big\rceil,
\qquad U[0,300)\sim\mathrm{Uniform}(0,300)
$$

重试预算按任务规模分段钳制（$\mathrm{scale}\in\{\texttt{small},\texttt{normal},\texttt{large}\}$）：

$$
R_\text{transient}(\mathrm{scale})=
\mathrm{clamp}\big(\epsilon_R(\mathrm{scale}),\ 0,\ U_\mathrm{scale}\big),
\qquad U_\mathrm{scale}=(3,4,6)
$$

$$
R_\text{empty}=\mathrm{clamp}(\epsilon_E,\ 0,\ 3),\qquad
\epsilon_E=\epsilon.\texttt{KHY\_TOOL\_LOOP\_EMPTY\_RECOVERIES}\ ||\ 2
$$

其中 $\epsilon_R(\mathrm{scale})$ 未显式设置时的**默认值由无感续写门决定**（`recovery.js:144-158`）：
$$
\epsilon_R^{\text{dflt}}(\mathrm{scale})=
\begin{cases}
\texttt{ON\_DEFAULTS}=(1,2,3) & \text{KHY\_SEAMLESS\_RESUME 门开（默认）}\\
\texttt{LEGACY\_DEFAULTS}=(0,1,3) & \text{门关}
\end{cases}
$$
（真源 `domain/query/query/seamlessResume.js:20-22` 的 `ON_DEFAULTS` / `LEGACY_DEFAULTS`，
经 `defaultTransientBudget(scale, env)` 消费；`_seamlessResume` 由
`setRecoveryDeps({ seamlessResume })` 注入，未注入时退化为 legacy 0/1/3。）
**默认值不是「对 undefined 做 clamp」**——早期版本漏掉这一支，读起来像
$R_\text{transient}$ 只由 env 与上界决定。

显式 `options.maxTransientRecoveries` / `options.maxEmptyRecoveries` 优先级最高，
分别被钳到 $[0,6]$ / $[0,3]$（`recovery.js:137-139`、:168-170）。

stall 静默延迟 $\mathrm{stallDelay}=\mathrm{clamp}(\epsilon.\texttt{KHY\_TOOL\_LOOP\_STALL\_SILENT\_DELAY\_MS},0,300)$，缺省 120。

**命题 006.15（a.s. 有界）.** 令 $M=B_0\cdot1.65^{4}+300$，则 $\forall a:\ \mathrm{delay}(a)\le M$ a.s.；
且 $\mathbb E[\mathrm{delay}(a)]=B_0\cdot1.65^{\mathrm{clamp}(a,0,4)}+150$。
*证明要点*：指数被 $\mathrm{clamp}(\cdot,0,4)$ 截顶，故 $1.65^{\mathrm{clamp}}\le1.65^4$；抖动密度有界于 $[0,300)$。
代入默认 $B_0=1200$：$1.65^4=7.41200625$，$M\approx9194$ ms。

**命题 006.16（重试次数有界 ⇒ 恢复阶段终止）.** 恢复阶段的总轮数 $\le R_\text{transient}+R_\text{empty}$，
二者均为有限值（默认门开时 $2+3=5$、门关时 $1+3=4$），故该阶段必终止。
*证明要点*：两条预算各自是独立计数器上界；无递减路径。

**不变量/复杂度.** 每轮 $O(1)$；$\mathrm{delay}$ 对 $a$ 严格递增（$a\in[0,4]$ 内步长比 1.65），
$a>4$ 后进入平台（重试不再变更慢，避免把故障放大成永久挂起）。

**测试锚点.** `tests/services/toolUseLoopTransientBudget.test.js`（5 条，本轮逐条读了断言名）：
`gate ON (default): small/normal get a non-zero seamless floor`（断言 `small()===1 / normal()===2 / large()===3`）、
`gate OFF: byte-revert to historical 0/1/3`（分段默认值的门控两侧）、
`explicit env override wins over the gate floor (can force small back to 0)`、
`options.maxTransientRecoveries is highest priority and clamped to [0,6]`、
`env clamps preserved: small ≤3, normal ≤4, large ≤6`（命题 006.16 的钳制上界）。
退避函数 `_recoveryDelayMs` 自身依赖 `Math.random`，故**无**逐值断言测试（诚实登记：见缺口台账 T3-4）。

**接入点.** `tool/loop/recovery.js::_recoveryDelayMs`（:176）/ `_resolveTransientRecoveryMax`（:136）/
`_resolveEmptyRecoveryMax`（:167）/ `_stallNudgeSilentDelayMs`（:189）/ `_resolveTaskScale` /
`setRecoveryDeps`；base 与抖动上界的 env 常量 `KHY_TOOL_LOOP_RECOVERY_DELAY_MS`；
默认值真源 `domain/query/query/seamlessResume.js::defaultTransientBudget` / `ON_DEFAULTS` /
`LEGACY_DEFAULTS` / `isEnabled`。

---

## 9. 循环检测器：严重度格 $\Sigma$ 上的最坏聚合

**定义.** 严重度全序格 $\Sigma=\{\texttt{ok}\prec\texttt{warning}\prec\texttt{critical}\prec\texttt{circuit\_breaker}\}$，
rank 映射 $\mathrm{rk}:\Sigma\to\{0,1,2,3\}$（`toolLoopDetector.js::check` 内的 `SEVERITY` 字面量，:846）。
检测器集合 $\mathcal D=\{$\`genericRepeat\`, \`unknownTool\`, \`noProgress\`, \`pingPong\`,
\`contentChant\`, \`readFileLoop\`, \`actionStagnation\`, \`shellIntent\`, \`pathIntent\`, \`webFail\`,
\`circuitBreaker\`$\}$（$|\mathcal D|=11$，即 `check()` 的 `results` 数组，:831-843），
各检测器输出 $\mathrm{sev}_d\in\Sigma$。聚合为 join：

$$
\mathrm{Sev}(h)=\bigsqcup_{d\in\mathcal D}\mathrm{sev}_d(h),\qquad
\mathrm{rk}\big(\mathrm{Sev}(h)\big)=\max_{d\in\mathcal D}\mathrm{rk}(\mathrm{sev}_d(h))
$$

状态空间由 `historySize=30` 的环形历史界定；所有阈值集中在 `DEFAULT_CONFIG`
（:73-102：`historySize 30` / `warning 3` / `critical 8` / `circuitBreaker 50` / `unknownTool 3` /
`noProgress 3,5` / `pingPong 4` / `contentChant 8` / `readFile 15,8` / `stagnation 5,8` /
`shellIntent 2,3` / `pathIntent 2,3` / `webFail 3,4`）。

**命题 006.17（join 的代数性质 ⇒ level 与遍历顺序无关）.** $\sqcup$ 交换、结合、幂等，
是 $\Sigma$ 上的 lub；故 $\mathrm{Sev}(h)$ 的 **level** 只依赖于 $\{\mathrm{sev}_d\}_{d\in\mathcal D}$
这个多重集，不依赖于检测器的调用次序。
*证明要点*：`rk` 是 $\Sigma\to\mathbb N$ 的同构，`max` 在 $\mathbb N$ 上交换结合幂等。
*诚实的边界*：实现写的是 `if (SEVERITY[r.level] > SEVERITY[worst.level])`（**严格大于**，:850），
故**并列同 level 时保留数组中靠前的那一个**。也就是说 `level` 与顺序无关，
但回报的 `detector` 名字在并列时依赖 `check()` 里那个**固定**的数组序。
「新增或重排检测器不会静默改变既有裁决的 severity」这条只对 severity 成立，
对「哪个探测器被点名」不成立。
*意义*：这是「11 个探测器可独立演进」的形式化根据——但只到 level 这一层。

**命题 006.18（断路器是 $\Sigma$ 的顶元）.** $\mathrm{sev}_\text{circuitBreaker}=\texttt{circuit\_breaker}$
时 $\mathrm{Sev}(h)=\texttt{circuit\_breaker}$，且触发后进入 bail 路径：
首次触发 arm 一条 tools-free 收尾口令，二次触发以 salvage 收尾（净文本 $\ge40$ 字符当结论，
否则固定致歉）。
*证明要点*：顶元被 join 吸收；`circuitBreaker.js` 的两个构造函数分别实现 arm 与 bail。

**不变量/复杂度.** 每次 `check(toolName, params)` 为 $O(|\mathcal D|\cdot|h|)$，$|h|\le30$ 故实际 $O(1)$；
`CIRCUIT_BREAKER_THRESHOLD=50`（:42-43）给出全局调用硬上限（env 可调，源码注释记「12 太低，
正常代码扫描轻易 20–40 次 distinct 调用」）。这个 50 是命题 006.13 那条无条件终止界的来源。

**测试锚点（本轮修正路径）.** 三个检测器测试文件的真实位置是：
`tests/services/toolLoopDetector.test.js`（28 条 `test(`，文件头「Tests for toolLoopDetector.js」）、
`tests/services/toolLoopDetector.toolCallSignature.test.js`（4 条）、
`tests/toolLoopDetector.searchIntent.test.js`（17 条）。
**三者分居 `tests/` 与 `tests/services/` 两个目录，不存在「同目录」这回事**；早期版本写的
`tests/toolLoopDetector.test.js`（仓根）与「同目录」两处均为假，已按磁盘实测改正。
本轮只确认这三个文件存在于磁盘与主题，未逐条读断言——如实登记为 T1-5。
`tests/toolUseLoop.circuitBreakerNoTools.test.js`（2 条，本轮已读断言名）：
`breaker trip → next turn is tools-free and the model produces a real answer` 与
`breaker trips, model STILL emits tool calls even tools-free → bails with salvage, no infinite 绕圈子`
（命题 006.18 的 arm / bail 两分支）。

**接入点.** `tool/toolLoopDetector.js::DEFAULT_CONFIG`（:73）/ `CIRCUIT_BREAKER_THRESHOLD`（:42）/
`STAGNATION_THRESHOLD`（:50）/ `STAGNATION_CRITICAL_THRESHOLD`（:56）/ `STAGNATION_DISTINCT_RATIO`（:66）/
`check`（:830）；`tool/loop/circuitBreaker.js::_buildCircuitBreakerArmText` /
`_buildCircuitBreakerBailResult`。

---

## 10. 重复抑制：streak 计数与集合多样性比

**定义.（streak）** 一轮的「真实调用」为 `toolResults` 中 `tool` 非空且不以 `_` 开头的条目。
键 $k=\mathrm{JSON.stringify}(\{t:\mathrm{tool},\ p:\mathrm{params}\})$（序列化失败退化为工具名）。
记 $R_t=\texttt{toolResults}_t$，streak 递推（**含前置守卫**）：

$$
\mathrm{count}_{t+1}=
\begin{cases}
\mathrm{count}_t & R_t=\varnothing\ \vee\ R_t\ \text{非数组}\ \vee\ \mathrm{state}=\bot\ \text{（守卫：原样保留，不重置）}\\[2pt]
0 & |\mathrm{real}_t|\neq1\\[2pt]
\mathrm{count}_t+1 & |\mathrm{real}_t|=1\ \wedge\ k_t=k_{t-1}\\[2pt]
1 & |\mathrm{real}_t|=1\ \wedge\ k_t\neq k_{t-1}
\end{cases}
$$

*守卫的落地根据*：`repeatStreak.js:22-24`
`if (!state || !Array.isArray(toolResults) || toolResults.length === 0) return null;`
在重置之前就返回了，所以「一轮零工具结果」时 `state.key` / `state.count` **原样保留**。
早期版本把递推写成「$|\mathrm{real}_t|\neq1\Rightarrow\mathrm{count}=0$」一刀切，
漏了守卫那一行——$|\mathrm{real}_t|=0$ 那一支实际不置零。

提醒阈值 $\tau_\text{rep}=3$（`repeatStreak.js::REPEATED_CALL_REMINDER_THRESHOLD`，:19）。

**定义.（多样性抑制）** 对同名 streak，取历史尾部窗口 $\mathrm{tailLen}=\min(\mathrm{streak},|h|)$，
$\mathrm{distinct}=|\{\mathrm{callHash}_i:i\in\mathrm{tail}\}|$（`callHash` 为参数指纹）。
有意图级兜底谓词
$\mathrm{Backstop}=\mathrm{isFs}\vee\mathrm{isShell}\vee\mathrm{isSearch}$（`toolLoopDetector.js` 的
`_isFsTool` / `_isShellTool` / `_isSearchTool`），抑制判据：

$$
\mathrm{Suppress}\iff \mathrm{Backstop}\ \wedge\ \mathrm{tailLen}>0\ \wedge\ \frac{\mathrm{distinct}}{\mathrm{tailLen}}\ge \rho_\mathrm{div}
$$

$\rho_\mathrm{div}=0.75$（`STAGNATION_DISTINCT_RATIO`，env 可调，env 无效或越界时回退 0.75，:66-71）。

**命题 006.19（streak 的严格性）.** $|\mathrm{real}_t|\neq1\Rightarrow\mathrm{count}=0$，
故该谓词永不在「一轮多发」时满足。
*证明要点*：实现先判 `real.length !== 1` 即置零返回（:28-32）。
*边界（本轮修正）*：**「一轮零发」不在这个结论里**——$|\mathrm{real}_t|=0$ 时若
`toolResults` 为空数组或 state 缺失，函数在守卫处返回，streak **保留上一轮的值**。
命题 006.19 的正确表述只覆盖「一轮多发」，不覆盖「一轮零发」。

**命题 006.20（多样性豁免的单调性与有界性）.** $\mathrm{distinct}/\mathrm{tailLen}$ 对 $\mathrm{distinct}$
单调不减；且豁免**仅**在 $\mathrm{Backstop}$ 为真时开放——通用工具无豁免，
否则模型可给同一调用塞一个 nonce 字段同时绕过 `genericRepeat` / `noProgress` / `actionStagnation` 三个检测器。
*证明要点*：抑制分支被 `hasIntentBackstop &&` 前置门守卫；`_checkShellIntentRepeat` /
`_checkPathIntentRepeat` / search-intent 去重对 shell/fs/web 三类提供噪声参数攻不破的指纹兜底。

**不变量/复杂度.** streak $O(1)$；多样性比 $O(\mathrm{tailLen})\le O(30)$。
诚实登记：$\rho_\mathrm{div}=0.75$ 的**边界值**（恰好 0.75 抑制、0.74 不抑制）与
「豁免只对三类开放」这条重要边界，磁盘上未见专门断言（缺口台账 T2-3）；
「零工具结果轮保留 streak」这条守卫语义亦无专门断言。

**测试锚点.** `tests/services/toolLoopDetector.test.js`（存在性与主题已确认，断言明细未读）；
`tests/toolLoopDetector.searchIntent.test.js`（17 条，在 `tests/` 根）、
`tests/services/toolLoopDetector.toolCallSignature.test.js`（4 条，在 `tests/services/`）——
分别对应 search-intent 兜底指纹与 `callHash` 签名。三文件不同目录，引用时须写全路径。

**接入点.** `tool/loop/repeatStreak.js::_trackRepeatedCallStreak`（:21）/
`REPEATED_CALL_REMINDER_THRESHOLD`；`tool/toolLoopDetector.js::_checkActionStagnation` /
`STAGNATION_DISTINCT_RATIO` / `STAGNATION_THRESHOLD` / `STAGNATION_CRITICAL_THRESHOLD`。

---

## 11. 工具台账：四桶划分与守恒律

**定义.** 给定工具日志 $L=(\ell_1,\dots,\ell_m)$，四个互斥谓词：

$$
\mathrm{Denied}(\ell)\iff \ell.\texttt{denied}=\texttt{true};\qquad
\mathrm{Skipped}(\ell)\iff \ell.\mathrm{result}.\texttt{\_deduped}\vee\ell.\mathrm{result}.\texttt{\_loopDetected}
$$

$$
\mathrm{Failed}(\ell)\iff \neg\mathrm{Skipped}(\ell)\ \wedge\ \big(\ell.\texttt{success}=\texttt{false}\ \vee\ \ell.\mathrm{result}.\texttt{success}=\texttt{false}\big)
$$

$$
\mathrm{Succeeded}(\ell)\iff \neg\mathrm{Denied}(\ell)\wedge\neg\mathrm{Skipped}(\ell)\wedge\neg\mathrm{Failed}(\ell)
$$

（缺省视为成功——`tallyToolCallLog` 的口径，与 `codeChangeStats._isSuccessfulReal` 同源。）

**命题 006.21（四桶守恒）.** $\forall L:\ \mathrm{Succeeded}\uplus\mathrm{Failed}\uplus\mathrm{Skipped}\uplus\mathrm{Denied}=L$，
特别地 $|\mathrm{S}|+|\mathrm{F}|+|\mathrm{K}|+|\mathrm{D}|=|L|$。
*证明要点*：先按 `denied` 把 $L$ 切成 $D$ 与 $L\setminus D$；在余集上 `_isSkipped` 与 `_isFailed`
互斥（前者只看 `_deduped`/`_loopDetected`，后者显式要求 $\neg$`_isSkipped` 且只看 `success` 字段）；
余下归 `succeeded`。三个 filter 覆盖余集且两两不交。

**不变量/复杂度.** **五次**线性扫描（`toolCallTally.js:35-39` 是
`denied` / `rest` / `failed` / `skipped` / `succeeded` 五个 `.filter`），$O(m)$；
非数组/空输入退化为全零，不抛。
（早期版本写「四次线性扫描」：渐近界 $O(m)$ 不受影响，但计数不实，已改。）
*背景*：该口径修掉的是真实计数失真——2026-09-26 两次独立会话出现「已执行 4 次工具调用
（0 成功, 0 失败）」，根因是 18 个 `toolCallLog.push` 落点里 16 个只写 `result.success`、
不写 entry 级 `success`，而旧小结只认 `entry.success`。

**测试锚点.** `tests/toolCallTally.test.js`（5 条，本轮已读断言名）：
`entries with only result.success are counted (the real-session distortion)`（口径本身）、
`either level saying failure counts as failure (conservative both ways)`、
`deduped / loop-blocked calls are their own bucket, never success`、
`denied calls are excluded from success/failure; buckets always sum to total`（命题 006.21 的守恒）、
`non-array / empty input degrades to zeros, never throws`（总函数性）。

**接入点.** `tool/loop/toolCallTally.js::tallyToolCallLog`（:33）/ `_isFailed` / `_isSkipped`。

---

## 12. 常驻集的受治理派生：$\mathrm{TierA}\cup H$

**定义.** 记注册表 Map $M=\texttt{registry.getAll()}$，规范化键
$\mathrm{nk}(\cdot)=$ 小写去下划线（`utils/trimLowerStripUnderscores`）。
$\mathrm{nk}$ 的每个原像组内取字典序最小的原始名为规范名（保证「哪个代表上线」不依赖 `readdirSync` 序）。

$$
\mathrm{TierA}=\mathrm{canon}\Big(\{\texttt{toolSearch}\}\cup\{t\in M:\ t.\texttt{alwaysLoad}\}\cup\texttt{META\_TOOLS}\cup\texttt{GUARD\_COUPLED\_NAMES}\Big)
$$

$$
H=\mathrm{dedup}_{\mathrm{nk}}\Big(\mathrm{atomic}\setminus\mathrm{TierA}\Big)\ \text{（保持 profile 声明序）},\qquad
\mathrm{core}=\mathrm{TierA}\cup H
$$

`META_TOOLS` 是 14 个冻结的元工具名单（`tool/toolTierCatalog.js:69-84`：Read/Write/Edit/Glob/Grep/WebFetch/
shellCommand/bash/powershell/cmd/executeCode/Agent/Workflow/createTool）；
`GUARD_COUPLED_NAMES` 来自 `tool/guardCoupledTools.js`。
Tier A 判定一律用**冻结 env** `FROZEN_ENV=Object.freeze({})`（防止无关门 `KHY_TOOL_TIER_CATALOG`
静默少掉前缀成员）。memo 键为 $M$ 的 Map 身份（`WeakMap`）——注册表一变（`_toolsVersion` bump →
新 Map）自动重算，无需手工失效。

**命题 006.22（两段式不交）.** $\mathrm{TierA}\cap H=\varnothing$，且 $|\mathrm{core}|=|\mathrm{TierA}|+|H|$。
*证明要点*：$H$ 的筛选同时排除「原名在 TierA」与「规范化后与某 TierA 成员同组」两种情形。

**命题 006.23（确定性）.** 同一 Map 重复 20 次 + 反向插入序，输出逐字节相同。
*证明要点*：`tierA`/`names` 出口前 `.sort()`；规范名取组内字典序最小；$H$ 遍历的是 profile
声明序列（与注册表插入序无关）。

**命题 006.24（矛盾不静默裁决）.** TierA 中同时声明 `shouldDefer` 且非 `alwaysLoad` 的成员，
必须进 `contradictions`（`kind:'tierA-but-shouldDefer'`），不许默认吞掉。
*证明要点*：STEP 6 的显式扫描；保留（`alwaysLoad`/META 是显式的「永不 withhold」声明）但打印出来交人裁决。

**不变量/复杂度.** 单遍 $O(|M|\log|M|)$（规范化分组 + 排序）；memo 后同一 Map 上
`isAlwaysOnCore` 被 `trimToBudget` 每工具调一次也是 $O(1)$ 查表。
**覆盖率的诚实边界**：$\mathrm{core}$ 中 Tier A 是机械前缀（可计算），$H$ 是**人工尾部**——
`coreDerivation.js` 头部注释逐条记录了三个选集算法（价值密度 knapsack / 风险分层 / 熵最小化）
被驳倒，共同死因是「仓内不存在可计算的必要性信号」。故
「$\mathrm{core}$ 覆盖了多少实际调用」**不是本系统算出来的量**，不得写进任何公式（缺口台账 T1-1）。

**测试锚点.** `tests/services/tool/coreDerivation.test.js`（**10 条**，本轮逐条读了断言名）：
`派生可用，且 names = Tier A ∪ H`、`Tier A 只由仓库已声明的语义构成`、
`toolSearch 与全部 alwaysLoad 工具必在 Tier A`（定义）、
`规范化孪生组在派生集里不超过一个成员（否则 wire 名取决于 readdirSync 序）`（命题 006.22）、
`确定性：同 Map 20 次 + 反向插入序，逐字节相同`（命题 006.23）、
`memo 以 Map 身份为键：注册表一变（新 Map）自动重算`、
`矛盾报告：Tier A 里同时声明 shouldDefer 的必须被列出，不许静默保留`（命题 006.24）、
`人工尾部 = atomic \ Tier A，且保持 profile 声明序`、`坏输入 → EMPTY，绝不抛`、
`派生集是注册表名的子集（不改名、不造合成名）`。
（早期版本写「共 11 条」并把第一条改写成 `names = Tier A ∪ H`，实际是 10 条、
第一条真名是 `派生可用，且 names = Tier A ∪ H`，已逐字改正。）

**接入点.** `tool/coreDerivation.js::deriveAlwaysOnCore` / `tierASet` / `FROZEN_ENV` / `EMPTY`；
`tool/toolTierCatalog.js::TIERS` / `META_TOOLS` / `classifyTier` / `buildSurfaceTierDirective`；
`tool/guardCoupledTools.js::GUARD_COUPLED_NAMES`；门控 `KHY_CORE_DERIVE`
（`tool/effectiveToolSurface.js:158,247` 的 `fr.isFlagEnabled`）。

---

## 13. 工具面漏斗与延迟揭示算子

**定义.** 本轮治理后的候选全集 $\mathcal U_t$（经问候轮清零 / 原子漏斗 / agent profile / deny /
弱模型 curated 之后的 defs），上线集与两个**不同的** withhold 集：

$$
S_t=\mathrm{trimToBudget}(\mathcal U_t,\ w_t,\ \texttt{isCore}).\mathrm{kept}
$$

$$
W_t^{\text{(stub)}}=\{\,u\in\mathcal U_t\setminus S_t:\ u\notin\mathrm{deny}\,\}
\qquad\text{（载体：`_funnelDroppedDefs`，进 `dropped` → 官方端点 `defer_loading` 存根）}
$$

$$
W_t^{\text{(recall)}}=\{\,u\in\mathcal U:\ u\notin S_t\ \wedge\ u\notin\mathrm{revealed}\ \wedge\ \neg\mathrm{AliasHit}(u)\,\}
\qquad\text{（载体：`getWithheldToolSurface` → `# Additional Tools` 召回段）}
$$

其中 $\mathrm{deny}=\{$agent profile 排除项 $\}\cup\texttt{disallowedTools}$；
$\mathrm{AliasHit}(u)$ 是别名双向核对（`readFile` 这类已被 `collapseRedundant` 折进 `Read` 的名字
不算 withhold——它仍在，只是不单列）。

> **本轮修正：两个 withhold 集的差集是实的。** 早期版本把两者合成一个 $W_t$ 并写上
> 「$\wedge\ u\notin\mathrm{deny}$」，同时把符号表里的 $W_t$ 指认为
> `getWithheldToolSurface`。但 `effectiveToolSurface.js:581-649` 的
> `getWithheldToolSurface` **全文没有任何 deny / disallowedTools 过滤**——它只跳过
> `kept.has(name)`、`revealed.has(name)` 与两个别名判据（:634-641）。
> deny 过滤只存在于另一条通道 `_funnelDroppedDefs`（同文件 :413-418 构造 deny、
> :441 `if (deny.has(name)) continue;`）。也就是说
> **$W_t^{\text{(recall)}}$ 公式里的「$\wedge\ u\notin\mathrm{deny}$」这个合取项在被指认为
> 其载体的函数里没有实现**。现已拆成两个符号，各自对准各自的实现。

揭示算子 $\mathrm{Reveal}(W_t,k)$ 由三条既有通道实现：本地 `toolSearch`（主通道，任何端点可用）、
`toolClusterActivation`、官方 Anthropic 端点的 `defer_loading` name-only 存根（`KHY_DEFER_TOOLS` 门控）。

**命题 006.25（揭示通道不可裁）.** $\mathrm{toolSearch},\mathrm{toolRecommend}\in S_t\ \forall w_t$。
*证明要点*：即命题 006.3（$\rho_p=0$ 免裁）。
*意义*：$W_t$ 的工具是**延迟揭示的潜在动作**，不是永久丢失——这是本域与普通 knapsack 的分界。

**命题 006.26（漏斗性 withhold ≠ 授权拒绝；只对 stub 通道成立）.** 在
$W_t^{\text{(stub)}}$ 上，$\mathrm{deny}$ 成员被排除，因而不被 `defer_loading` 存根重新广告回 wire。
*证明要点*：`_funnelDroppedDefs` 显式 `if (deny.has(name)) continue;`（:441）；其 docstring
（:397-401）写「agent profile 的排除、`disallowedTools` 的拒绝都**不**算——那些是授权判定，
不该被存根重新广告回 wire 上」。授权归 $\Pi_{\mathcal C}$（§14），体积归 $B(w)$（§2），
两个维度不互相越界。
*这条命题不对 $W_t^{\text{(recall)}}$ 成立*：召回段不过滤 deny（缺口台账 T2-12）。

**命题 006.27（wire 与提示词同源）.** wire 侧与系统提示词侧读同一函数输出：
$\mathrm{names}_\text{wire}=S_t=\mathrm{names}_\text{prompt}$，两侧输入同一份 `opts` ⇒ 结构上不可能漂移。
*证明要点*：`computeToolSurface` 是单一真源，提示词侧取 `effectiveToolNames(toolDefs)`（:551-559）；
`buildSurfaceTierDirective` 亦改为从 atomic profile 同源派生（治「提示词与 wire 两份真源」复发）。

**命题 006.28（deny 在两个 withhold 通道上的不对称性）.** 记
$\Delta_\text{deny}=W_t^{\text{(recall)}}\cap\mathrm{deny}$。则
$\Delta_\text{deny}$ 可非空：被 `disallowedTools` 拒绝的工具**仍会被召回段广告成「可用但未加载」**，
而它在 stub 通道被正确排除。形式上：
$$
W_t^{\text{(stub)}}\cap\mathrm{deny}=\varnothing\ \ \text{（已实现）},\qquad
W_t^{\text{(recall)}}\cap\mathrm{deny}\stackrel{?}{=}\varnothing\ \ \text{（未实现，见 T2-12）}
$$
*证明要点（反例构造）*：`_computeGovernedDefs`（:460-542）在 :494-497 已把 `disallowedTools`
从 `toolDefs` 里滤掉，故被拒工具不在 `kept` 中；`getWithheldToolSurface` 遍历的是
`registry.getAll()` 全集且不看 deny，于是该工具名落入 `names`。
*后果*：召回段承诺的是一个授权维度已判否的能力面，与 §14 的 $\Pi_{\mathcal C}$ 越界。
这不是建模错误而是**实现缺口**，故按修复纪律登记为缺口台账 T2-12，不在本文宣称其成立。

**不变量/复杂度.** $\mathrm{trimToBudget}$ 为 $O(n\log n)$；$\mathrm{nk}$ 补集计算 $O(|\mathcal U|)$。
问候轮特例：`isGreetingNoTools` 返回 `undefined`（一个工具都不注入）而非 `[]`——
两者在 wire 上语义不同，测试锁死这一点。

**测试锚点.** `tests/effectiveToolSurface.test.js`（**13 条**，本轮逐条读了断言名）：
`effectiveToolNames is the prompt-side view of the very same surface`（命题 006.27）；
`atomic core is default-on: a normal turn is trimmed to the semantic core, not the registry`
（`KHY_ATOMIC_CORE` 默认开）；
`first-turn pure greeting → undefined (explicitly "no tools"), not []`（问候轮特例）；
`no window supplied → the repo's documented fallback (128K) drives the budget`（$w_0$ 咬得动预算）；
`weak model (flash/lite) → curated core set, NOT the full list` 与
`weak-model curation is not silently disabled by a broken require path`（后者正是为 require 路径写错
被 fail-soft 吞掉的 bug 立的回归）；
`a model that is NOT weak is NOT curated down to the weak core`、`agent profile filter (explore) → read-only surface`、
`disallowedTools denylist is applied after the profile filter`、
`lightweight turn → tiny non-mutating surface; follow-up turns are NOT trimmed`、
`gate off (KHY_WEAK_TOOL_CURATION=0) → byte-fallback to full injection`、
`gate off (KHY_TOOL_TABLE_BUDGET=0) → the FULL governed list, byte-identical to before`。
命题 006.25 的测试见 §3 的 `the core on-demand set always survives, even over budget`。
诚实登记：命题 006.26 的 stub 通道（deny 被排除）与命题 006.28 的不对称性
**均无专门测试**（T2-12）。

**接入点.** `tool/effectiveToolSurface.js::computeToolSurface` / `resolveAtomicCore` /
`isAlwaysOnCore` / `getWithheldToolSurface`（:581）/ `_funnelDroppedDefs`（:408）/ `_computeGovernedDefs`（:460）/
`effectiveToolNames` / `isGreetingNoTools`；`tool/toolTierCatalog.js::buildSurfaceTierDirective`。

---

## 14. 授权投影 $\Pi_{\mathcal C}$ 与活性

**定义.** 约束格 $\langle\{\bot,\text{SOFT},\top\},\sqsubseteq\rangle$（rank $0<1<2$，
join/meet = rank 的 $\max/\min$），投影算子与逃逸地板
$F_\text{esc}=\{\texttt{ask\_user},\texttt{askuserquestion},\texttt{abort}\}$
（`constraintLattice.js::DEFAULT_LIVENESS_FLOOR`，:275）：

$$
\Pi_{\mathcal C}(A_\text{full})(s)=\big(A_\text{full}\cap\mathrm{Feasible}(s)\big)\ \cup\ \big[\text{裁空则 }F_\text{esc}\big]\ \neq\varnothing
$$

（$F_\text{esc}$ 是**动作名集合**，与 §2 的标量下限 $F_\text{bud}=14000$ 不是同一个符号，见 §1 消歧。）

**命题 006.29（活性）.** $\forall A_\text{full},s:\ \Pi_{\mathcal C}(A_\text{full})(s)\neq\varnothing$。
*证明要点*：`ensureLiveness`（:303）在裁空时注入 $F_\text{esc}$；$F_\text{esc}$ 非空且成员不可被
allowlist/blocklist/skill 名单剪掉（:283 起把 `DEFAULT_LIVENESS_FLOOR` 与 extra 一并并入）。
*意义*：模型永远至少有一条「问用户」或「中止」的路——「无路可走于是胡编」被结构性地排除。

**命题 006.30（红线不可约束）.** $\mathrm{relax}(\bot,\cdot)=\bot$ 是不动点；红线来源
（`isRedLineSource`，:159）在入口直接拒，不弹窗、不放宽。
*证明要点*：格的最底元被 relax 保持；`guardApproval.js:52` 消费 `isRedLineSource`。

**不变量/复杂度.** $O(|A_\text{full}|)$；$\Pi_{\mathcal C}$ 是**授权维度**的投影，
与 $B(w)$ 的**体积维度**投影正交——同一工具可能同时被 $B(w)$ withhold（可召回）
与被 $\Pi_{\mathcal C}$ 拒绝（不可绕过）。两个集合的交集语义由命题 006.26 保证不越界
（且只到 stub 通道为止，见命题 006.28）。

**测试锚点.** `tests/services/constraintLattice.test.js`（**25 条**，本轮逐行点数；
断言自反/反对称/传递、链、join/meet = lub/glb、`relax(⊥,·)=⊥`、单调、幂等、`ensureLiveness` 永非空）。
配套 `tests/services/constraintLatticeStrategyDuality.test.js`。
（早期版本写「DESIGN-ARCH-002 §5 记载 30 条」——上游 `[DESIGN-ARCH-002]` 表 D 行确实写
`constraintLattice.test.js (30)`，这个错误数字被本文原样继承，两侧都错。本文以磁盘实测 25 条为准。）
本域的真实消费点断言落在 `tool/toolCalling.js:161-167::_latticeLiveness`
（best-effort：lattice 模块不可用时保留原 block）。

**接入点.** `constraintLattice.js::ensureLiveness`（:303）/ `feasibleUnderPolicy`（:320）/
`isRedLineSource`（:159）/ `DEFAULT_LIVENESS_FLOOR`（:275）；
`tool/toolCalling.js::_latticeLiveness`（:161）/ `_checkToolPolicy`（:170 的 `KHY_TOOL_POLICY` 闸）；
`guardApproval.js:52`（红线入口）。
同族另一侧（授权维度而非 token 维度）：`domain/state/orchestrator/roleToolScope.js::_READ_ONLY_ROLES`
（`{explore,verify,plan,research,audit,review}`）/ `_READ_ONLY_DENY`（`{Edit,Write,NotebookEdit}`）/
`_SHELL_GRANTED_ROLES`（`{verify}`）/ `mergeRoleScopeInto`。

---

## 15. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\mathrm{tok}+\lambda_{\mathrm{cny}}\Delta\mathrm{cny}+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev},
\qquad J=\sum_t g(s_t,a_t,s_{t+1})+\Phi(s_T)
$$

> **本轮修正**：金额维度原写作 `\lambda_\$\Delta\$`。`\$` 是文本模式的美元符号命令，
> 在数学模式下不合法（LaTeX 报 `Missing $ inserted` / 未定义），`\lambda_\$` 与 `\Delta\$`
> 两处都会打断整条行间公式的渲染。金额维度一律写
> `\lambda_{\mathrm{cny}}\Delta\mathrm{cny}`；§0 方框与 §6 的金额符号同此办理
> （`C_\text{cny}` / `\mathrm{spend}_\text{cny}`），全文不再出现数学模式内的裸货币符号。

### 15.1 本域的哪些局部度量是 $J$ 的分量

| 本域局部度量 | 代码载体 | 在 $J$ 中的角色 |
|---|---|---|
| 累计 token（六字段） | `tool/loop/usage.js::_accumUsage` | $g$ 的 $\lambda_\text{tok}\Delta\mathrm{tok}$ 项的被积量 |
| 累计金额（CNY） | `tokenBudget.js::assessCostBudget` | $g$ 的 $\lambda_{\mathrm{cny}}\Delta\mathrm{cny}$ 项的被积量 |
| 墙钟 / 迭代数 | `tool/loop/iterations.js` / `loopPrimitives.js` | $g$ 的 $\lambda_\text{time}\Delta t$ 项的被积量 |
| 风险（动作是否 commit 级） | `domain/state/orchestrator/roleToolScope.js` | $g$ 的 $\lambda_\text{risk}\mathrm{Risk}$ 项的被积量 |

### 15.2 哪些是**约束**而非 $J$ 的分量

$B(w)$、$\rho_p$ 优先级格、$\mathrm{minSafe}(cw)$、$N_\text{eff}$、grace 一次性、
$\theta$ warn 比、退避上界 $M$、$|\mathcal D|$ 个检测器阈值、$\Sigma$ 的顶元
——这些是**可行性判据**（§0 方框里的 `s.t.`），不进 $J$ 的加性项。它们的数学角色是
把可行域切成「可继续 / 须停止」两半，而不是给动作定价。

### 15.3 哪些是终势 $\Phi$

| 量 | 代码载体 | 与 $\Phi$ 的关系 |
|---|---|---|
| $\mathrm{Sev}(h)=\texttt{circuit\_breaker}$ | `tool/loop/circuitBreaker.js::_buildCircuitBreakerBailResult` | bail 收尾：净文本 $\ge40$ 字符当结论，否则固定致歉——即 $\Phi$ 在「未取得进展」处的取值形态 |
| token / 金额 ladder 到 `stop` | `tokenBudget.js::buildBudgetStopNotice` | 由已有工作合成最终回复，**不额外烧一轮模型**——$\Phi$ 的另一种收口 |
| 未满足验收项数 × 大常数 | `buildAcceptancePack`（CB-SSP §1） | $\Phi$ 的规范形态（本域未直接接线） |

### 15.4 诚实的接线状态

- **已接线**：$g$ 的四个被积量在本域全部有真实台账（§15.1 表），$\Phi$ 的两种收口形态已实现。
- **未接线（逐个点名，本轮修正）**：
  - `heuristic.js::computeHeuristic`（$h(s)=\kappa\cdot u_\text{req}$）确实只挂在
    `agenticHarnessService.js:2210-2211`；
  - `lrtaBackfill.js::backfill`（$H_k=\min(H_{k-1},g_k+h_k)$）确实只挂在
    `agenticHarnessService.js:2254` 与 `:2275`；
  - **但 `gateway/ucbRouter.js::rank`（UCB1）不是。** 对 `agenticHarnessService.js`
    全文大小写不敏感 grep `ucb` **零命中**；`ucbRouter` 的真实调用方是
    `enhancedModelSelector.js:30,155`、`gateway/aiGatewayRoutingMethods.js:715,753`
    （`recordOutcome` / `rank`）、`cli/handlers/advisor.js:54`、
    `domain/agents/advisor/advisorPlan.js`。早期版本写「三者只挂在 agenticHarnessService」，
    对 `ucbRouter` 这一项为假，已按实测改正。
  - `toolUseLoopCore.js` 自身没有任何 $h(s)$ 下估、没有任何一处把工具循环的候选折成 $J$ 再取
    $\arg\min$。设计文档承诺的「三子系统对同一个 $J$ 优化」在工具循环里**没有落地锚点**
    （缺口台账 T2-1）。
- **不可外推**：`ucbRouter` 的臂是 **adapter** 不是 tool（`enhancedModelSelector.js:18`
  的注释明写「同一 adapter 下的所有模型共享一个臂」），且默认关
  （灰度门 `KHY_UCB_ROUTING` 的真源在 `gateway/aiGatewayRoutingMethods.js:707`
  的 `_ucbRoutingEnabled()`，**不在** `ucbRouter.js` 内——后者只持有
  `KHY_UCB_REF_LATENCY_MS`，:62，默认 8000）。
  「工具选择学 regret 界」目前零代码支撑，只能作为提案（缺口台账 T3-1）。

---

## 16. 未建模项与缺口台账

### T1 —— 已实现且有性质证明

| # | 项 | 证据 |
|---|---|---|
| T1-1 | 工具表 token 预算 $B(w)$ 的单调性、有界性、纯函数性 | `toolTableBudget.test.js`（16 条）四个窗口点 + 单调性 + 未知窗口回退 |
| T1-2 | 优先级 0 免裁、kept/dropped 守恒、稳定序 | 同上三条测试 |
| T1-3 | $\mathrm{minSafe}(cw)$ 下界生效与 boost-sum 封顶/兜底 | `toolUseLoopBudgets.test.js` 七条 |
| T1-4 | 三态停止阶梯的边界、关态回退、fail-soft | `services/tokenBudget.test.js` 33 条 |
| T1-5 | 提示词内预算指令的三个识别器与门控语义分叉 | 同上 |
| T1-6 | 重试预算的分段钳制与优先级 | `toolUseLoopTransientBudget.test.js` 五条 |
| T1-7 | 四桶守恒 | `toolCallTally.test.js` 五条 |
| T1-8 | $\mathrm{core}=\mathrm{TierA}\cup H$ 的确定性、不交性、矛盾不静默 | `services/tool/coreDerivation.test.js` 10 条 |
| T1-9 | wire / 提示词同源、问候轮 `undefined`、弱模型 curated | `effectiveToolSurface.test.js` 13 条 |
| T1-10 | 断路器 arm / bail 两分支 | `toolUseLoop.circuitBreakerNoTools.test.js` 两条 |
| T1-11 | 约束格代数与活性 | `services/constraintLattice.test.js` 25 条 |

### T2 —— 已实现但性质未证明（或本轮无法证明）

| # | 缺口 | 具体状态 |
|---|---|---|
| T2-1 | **$J$ 未接入 tool-loop** | `heuristic.js` / `lrtaBackfill.js` 只作 `agenticHarnessService` 附加遥测；`ucbRouter` 的真实调用方在模型选择侧而非工具循环（见 §15.4）。`toolUseLoopCore.js` 无 $h(s)$、无 $\arg\min J$。§0 方框的目标行在本域无求解器 |
| T2-2 | **覆盖率无计算、无度量** | atomic 常驻集是人工表（`coreDerivation.js` 头部自述「没有可计算的必要性信号」，三个算法设计全被驳倒）。没有任何测试用真实使用遥测量这个集合覆盖了多少实际调用——「覆盖」目前是人审结论，不是可证命题 |
| T2-3 | $\rho_\mathrm{div}=0.75$ 是裸魔法数 | env 可调、有注释解释动机，但磁盘上未见断言边界（恰好 0.75 抑制、0.74 不抑制）的测试；「豁免只对 fs/shell/search 开放」这条重要边界亦无专门断言 |
| T2-4 | 退避函数无逐值测试 | `_recoveryDelayMs` 依赖 `Math.random`，无法确定性断言；只有重试**次数**的钳制有测试。命题 006.15 的 $M\approx9194$ 是解析推导，不是跑出来的 |
| T2-5 | 检测器阈值断言明细未读 | `tests/services/toolLoopDetector.test.js`（28 条）、`tests/services/toolLoopDetector.toolCallSignature.test.js`（4 条）、`tests/toolLoopDetector.searchIntent.test.js`（17 条）、`tests/toolLoopUsage.test.js`、`tests/services/tokenBudgetNudge.test.js` 本轮只确认存在与主题；严重度格的 join 性质（命题 006.17）无直接测试，是从 `SEVERITY` 字面量结构推出的 |
| T2-6 | 裁剪是贪婪首 fit，不是最优解 | `trimToBudget` 按优先级 + 体积贪心，没有近似比证明、没有与最优 knapsack / 最大覆盖的对拍测试。源码注释只实测了「预算裁剪留着 2081 token 的 Agent 却丢掉 74 token 的 gitStatus」这个反例，然后用 $\rho_p=0$ 硬修，没修算法本身 |
| T2-7 | token 记账口径混用 SI 与二进制 | `tokenBudget.js` 的提示词指令乘子是 k/m/b $=10^3/10^6/10^9$，而 `toolTableBudget` / `contextWindowDefaults` 的「64K/128K/200K」是模型窗口口径；两套 K 在同一进程里并行，没有一处说明换算关系 |
| T2-8 | 四条台账是标量独立阶梯，没有联合效用 | token 与金额各自 stop，iteration 与 elapsed 各自钳制，但没有任何地方把它们折成同一个 $J$ 或给出帕累托前沿；`_resolveMaxElapsedMs` 与 `_resolveMaxIterations` 之间无联动（窗口小 → 迭代少，但时间预算不变） |
| T2-9 | grace 轮的预算不计价 | `useGrace()` 放行的收尾轮照样烧 token 与时间，budget governor 只看累计 spent，没有「grace 轮的边际预算」概念 |
| T2-10 | `toolUseLoopCore.js` 未整读 | **10,802 行**（对原始文本计 CRLF 得 10,802、0 个 LF-only / CR-only；`ReadAllLines` 同为 10,802），按仓规 B4 未整读。循环 while 条件、grace arm 的三处接线只按锚点确认，文件整体还有多少未形式化阈值本轮没有穷尽。（早期版本写 10,435 行，是 `Get-Content \| Measure-Object -Line` 的欠计数产物——同一方法也把 86 行的 `budgets.js` 数成 79。） |
| T2-11 | `toolResultCompressor.js` 自我申报 DORMANT | 无 live caller（2026-11-06 全仓检索），真正截断在 `deliveryFormatter.js` 与 `contextRouter.js`；该文件的阈值（8000/10000/3000/1500）**不应**被当作运行时行为引用，故本文未将其纳入任何公式 |
| T2-12 | **deny 在召回段未被过滤（命题 006.28 的不对称性）** | `getWithheldToolSurface`（`effectiveToolSurface.js:581-649`）只跳过 `kept` / `revealed` / 两个别名判据，**没有任何 deny / `disallowedTools` 过滤**；deny 过滤只在 `_funnelDroppedDefs`（:413-418、:441）这一条 stub 通道里。后果：被 `disallowedTools` 拒绝的工具仍会进 `# Additional Tools` 召回段被广告成「可用但未加载」，与 §14 的授权投影 $\Pi_{\mathcal C}$ 越界。**为什么本文不修这个公式而是登记为缺口**：修它需要改 `effectiveToolSurface.js`（不在本文授权范围），而把它写进公式会让一条未实现的性质看起来已成立。现以两个符号 $W_t^{\text{(stub)}}$ / $W_t^{\text{(recall)}}$ 分别对准两条实现，并把不对称性作为命题 006.28 显式列出。两条通道均无专门测试 |
| T2-13 | **迭代上限的 100 帽与 200 帽是两层，被一条桩测试混为一谈** | `budgets.js` 组合层只设 200 帽；`_resolveMaxIterations`（`iterations.js:71`）设 $[\mathrm{minSafe},100]$ 帽，`scaleIterations` 再套 `Math.min(100,·)`。`explicit requestedMaxIterations → resolved value, no boost, no 200-cap` 把 `resolveMaxIterations` 桩成 `() => 500`（零 require 叶子，resolver 由调用方注入），因此它证明的只是组合层无 200 帽；生产环境传 500 得 100。两层语义无一条测试同时覆盖 |
| T2-14 | **$T_\max$ 的值域比文档原声明宽 10 倍** | `_resolveMaxElapsedMs`（`iterations.js:81-95`）返回 `applyMultiplier(base)`，乘数由 `KHY_TIMEOUT_MULTIPLIER` 钳 $[0.1,10.0]$（`adaptiveOutput.js:32-42`），故实际值域 $[500,18\,000\,000]$ ms 而非 $[5000,1\,800\,000]$；且低侧是**回退**（`<5000` → 600000）而非 clamp。两层语义均无测试断言（`toolUseLoopBudgets.test.js` 只验 pass-through） |
| T2-15 | **`KHY_TOOL_TABLE_BUDGET` 空串分支无测试背书** | `_off` 的关词集不含 `''`（`toolTableBudget.js:42-44`），空串/未设走默认 clamp。`KHY_TOOL_TABLE_BUDGET=0 disables trimming entirely` 这条测试只覆盖显式 `'0'`。运维若按「置空=不裁剪」操作，得到的是默认 clamp 预算 |

### T3 —— 仅是提案（禁止当事实引用）

| # | 提案 | 状态 |
|---|---|---|
| T3-1 | 工具选择学 regret 界（UCB1 over tools） | `gateway/ucbRouter.js` 的臂是 adapter 不是 tool，且默认关（灰度门 `KHY_UCB_ROUTING` 的真源在 `gateway/aiGatewayRoutingMethods.js:707`）。零代码支撑 |
| T3-2 | 用可计算信号替代人工尾部 $H$ | 三个算法（knapsack / 风险分层 / 熵最小化）已被实现并驳倒，共同死因是仓内无可计算的必要性信号。任何「我们能量化覆盖」的宣称在找到该信号前都是提案 |
| T3-3 | 预算受限最大覆盖的近似比保证 | 无对拍测试、无比值证明；`trimToBudget` 是工程启发式 |
| T3-4 | grace 轮边际预算、四台账联合效用 / 帕累托前沿 | 无设计落地，无代码 |
| T3-5 | LRTA\* / $h(s)$ 在工具循环内的回填 | 只在 `agenticHarnessService` 作附加遥测；tool-loop 侧无锚点 |

### T4 —— 本轮（对抗复核）抓出并已修正的缺陷

> 每条缺陷的处置只有两种：**改正**或**移入 T2/T3 并说明为什么证不了**。下表逐条登记，
> 不许静默消失。

| # | 缺陷 | 处置 |
|---|---|---|
| T4-1 | 命题 006.6（旧）称 $\mathrm{minSafe}$ 是 $1/20000$-Lipschitz 的 | **改正**：§4 重写为「单调 + 有界 + 阶跃；非 Lipschitz」，并给出反例 $\mathrm{minSafe}(119999)=5\to\mathrm{minSafe}(120000)=6$；§0 总览表同改。斜率归属写明只属取整前的仿射部分 |
| T4-2 | 命题 006.1 证明要点写 $w<w^{**}\Rightarrow B\le F_\text{bud}$ | **改正**：改为 $w<w^{*}\Rightarrow B=F_\text{bud}$，并补出 $w=200000$ 的反例（该反例本就写在本文引的测试断言里） |
| T4-3 | $\mathrm{OFF}$ 集合把 `''` 错安到 `KHY_TOOL_TABLE_BUDGET` 上 | **改正**：§2 拆出 $\mathrm{OFF}_\text{table}$（不含 `''`）+ 注 1 说明三处 off 集互不相同；空串分支无测试背书登记为 T2-15 |
| T4-4 | §0 方框写 $\bigvee_{d\in\mathcal D}\mathrm{sev}_d<\texttt{circuit\_breaker}$ | **改正**：改为 $\bigwedge$ 并写明等价于 $\max_d\mathrm{rk}<3$；说明存在量词读法下约束恒真、「否则 bail 收尾」永不触发 |
| T4-5 | $T_\max$ 值域写成 $[5000,1800000]$ | **改正**：§5 新增命题 006.9 给出 $[500,18\,000\,000]$ 与「低侧回退」语义；乘数层与回退层无测试登记为 T2-14 |
| T4-6 | 命题 006.7（旧）暗示显式支不被 100 封顶 | **改正**：命题 006.7 改为「两支都过 $[\mathrm{minSafe},100]$ 钳制」；桩测试口径的局限登记为 T2-13 |
| T4-7 | 命题 006.11（旧）以「四条台账各自有界」证终止，默认配置下前提为假 | **改正**：拆成 006.12（吸收态，条件成立）+ 006.13（无条件界：断路器 50 / $N_\text{eff}\le200$ / $T_\max$）；默认配置两条预算门均关写进命题 006.11 的推论 |
| T4-8 | $W_t$ 公式含 `∧ u∉deny`，但载体 `getWithheldToolSurface` 无此过滤 | **改正 + 登记**：§13 拆成 $W_t^{\text{(stub)}}$ / $W_t^{\text{(recall)}}$ 两个符号，命题 006.26 限定只对 stub 成立，新增命题 006.28 显式列出不对称性；修它需要改 `effectiveToolSurface.js`（超出本文授权），故登记为 T2-12 而不假称已成立 |
| T4-9 | §9 测试锚点写的两个路径不存在、「同目录」为假 | **改正**：改为 `tests/services/toolLoopDetector.test.js`（28）、`tests/services/toolLoopDetector.toolCallSignature.test.js`（4）、`tests/toolLoopDetector.searchIntent.test.js`（17），并注明分居两个目录；§0 概览表 / §10 / T2-5 同改 |
| T4-10 | 零硬编码表把重试预算的 clamp 上界（3/4/6/3）当默认值写 | **改正**：改为「门控决定默认值：门开 1/2/3、门关 0/1/3、empty 2；上界 small≤3 / normal≤4 / large≤6 / empty≤3」，并给出真源 `seamlessResume.js:20-22` |
| T4-11 | §7 三个正则原文直接置于数学模式内 | **改正**：正则移入代码块，数学模式只写语言 $\mathcal L_\text{start/end/verbose}$；说明 `\s`/`\d`/`\b` 在 KaTeX 数模式下的行为 |
| T4-12 | §15 `\lambda_\$\Delta\$` 在数学模式下不合法 | **改正**：全文金额维度改 `\lambda_{\mathrm{cny}}\Delta\mathrm{cny}` / `C_\text{cny}` / `\mathrm{spend}_\text{cny}` |
| T4-13 | $\mathrm{parse}$ 的像描述为「$\mu$ 的整数倍经取整」 | **改正**：`_parseBudgetMatch` 不取整（:251），取整在 `resolvePromptBudget`（:310）；给出 $\mathrm{parse}(\texttt{'+1.0005k'})=1000.5$ |
| T4-14 | 正则转写为捕获组 `(\d+(\.\d+)?)` | **改正**：逐字节转抄为非捕获组 `(?:\d+(?:\.\d+)?)`；命题 006.14 的「无捕获组副作用」在这份转写下才成立 |
| T4-15 | §10 streak 递推「$|\mathrm{real}_t|\neq1\Rightarrow\mathrm{count}=0$」漏了守卫 | **改正**：递推式加第一支「$R_t$ 空/非数组/state 缺 ⇒ 原样保留」，并引 `repeatStreak.js:22-24`；命题 006.19 限定为只覆盖「一轮多发」 |
| T4-16 | §6 三态边界测试错引到 §4 的命题 006.6 | **改正**：改引 §6 自身的命题 006.12 |
| T4-17 | 三处测试条数（27 / 11 / 14）均不符 | **改正**：`services/tokenBudget.test.js` 33、`services/tool/coreDerivation.test.js` 10、`effectiveToolSurface.test.js` 13；`services/constraintLattice.test.js` 25（上游 ARCH-002 写的 30 亦错，已在 §14 注明两侧都错）；T1-4/T1-8/T1-9/T1-11 同改 |
| T4-18 | 裸符号 $F$ 同时表示标量与动作名集合 | **改正**：§1 增设消歧段，统一为 $F_\text{bud}$ / $F_\text{esc}$，全文不再复用裸 $F$ |
| T4-19 | $R_\text{transient}$ 公式漏掉「门控决定默认值」一支 | **改正**：§8 补 $\epsilon_R^{\text{dflt}}$ 分段定义与真源 `seamlessResume.js:20-22`、注入方式 `setRecoveryDeps` |
| T4-20 | §11 「四次线性扫描」 | **改正**：改为五次（`toolCallTally.js:35-39` 五个 `.filter`） |
| T4-21 | 锚点根声明为 `src/services/`，但 `constants/…`、`tools/…`、`utils/…` 均不在其下 | **改正**：文首改为「根 = `src/`」+ 缩写约定表，反证即 `toolTableBudget.js:29,33` 的 `require('../../constants/…')` 与 `coreDerivation.js:48` 的 `require('../../utils/…')` |
| T4-22 | `budgets.js` 记 79 行 | **改正**：86 行（`ReadAllLines` 与 CRLF 双认） |
| T4-23 | `toolUseLoopCore.js` 记 10,435 行 | **改正**：10,802 行（原始文本 10,802 个 CRLF、0 个 LF-only / CR-only）；说明 10,435 是 `Measure-Object -Line` 的欠计数产物 |
| T4-24 | 「三者只挂在 `agenticHarnessService`」对 `ucbRouter` 为假 | **改正**：§15.4 逐个点名，`ucbRouter` 改列真实调用方 `enhancedModelSelector.js:30,155` / `aiGatewayRoutingMethods.js:715,753` / `cli/handlers/advisor.js:54` / `advisorPlan.js`；T2-1 同改 |
| T4-25 | `KHY_UCB_ROUTING` 被归给 `ucbRouter.js` | **改正**：该 env 的真源是 `gateway/aiGatewayRoutingMethods.js:707` 的 `_ucbRoutingEnabled()`；`ucbRouter.js:62` 只持有 `KHY_UCB_REF_LATENCY_MS`（默认 8000）。§15.4 与零硬编码表同改 |
| T4-26 | `coreDerivation.test.js` 第一条断言名被改写 | **改正**：逐字改回 `派生可用，且 names = Tier A ∪ H`；条数 11 → 10 |

---

## 零硬编码原则

本篇出现的每一个阈值、权重、比例、时间片，都经 **env 旋钮 + 命名常量默认值** 两层落地，
且默认值与加该旋钮之前的行为**逐点等价**（每个等价性都有一条关态回归测试背书）：

| 常量（默认值） | env 旋钮 | 关态 / 越界行为 | 回归测试 |
|---|---|---|---|
| `toolTableBudget.js::RATIO/FLOOR/CEIL`（0.12 / 14000 / 32000） | `KHY_TOOL_TABLE_BUDGET` | 关词 $\to\infty$ 不裁剪；正整数 $\to$ 直接当预算；**空串/未设 $\to$ 默认 clamp**（非关，见 §2 注 1 / T2-15） | `toolTableBudget.test.js` 的 gate-off 与 operator-dial 两条 |
| `effectiveToolSurface.js` 漏斗门（默认开） | `KHY_ATOMIC_CORE` | 关 $\to$ 回到加漏斗之前的全量过同一道预算裁剪 | 同上 `KHY_ATOMIC_CORE=0 restores the pre-funnel surface byte-for-byte` |
| 常驻集来源（默认手工 atomic） | `KHY_CORE_DERIVE` | 关 $\to$ 手工 atomic 表 | `services/tool/coreDerivation.test.js` |
| `tokenBudget.js::DEFAULT_WARN_RATIO`（0.8） | `KHY_TOKEN_BUDGET_WARN_RATIO` | 钳 $[0,1]$；非有限 $\to$ 0.8 | `tokenBudget.test.js` warnRatio 三条 |
| token ceiling（0 = 关） | `KHY_TOKEN_BUDGET` | 0 / 关词 / 负 / 非有限 / **未设** $\to$ 永不停止（byte-fallback） | 同上 |
| 金额 ceiling（0 = 关） | `KHY_TOKEN_BUDGET_COST_CNY` | 同上；默认值来自 `constants/serviceDefaults.js:896` 且为 0；计价不可达时明说降级 | 同上 + `buildBudgetStopNotice` 三条 |
| 提示词预算解析门（默认开） | `KHY_PROMPT_TOKEN_BUDGET` | 关 $\to$ 只认 env ceiling；off 集**不含** `''` | 同上 |
| `iterations.js::MAX_ITERATIONS`（100）/ `MAX_ELAPSED_MS_DEFAULT`（600000） | `KHY_TOOL_LOOP_MAX_ITERATIONS` / `KHY_TOOL_LOOP_MAX_MS` | 迭代：钳 $[\mathrm{minSafe},100]$（显式支与 env 支**都**钳，再经 `scaleIterations` 套 $\min(100,\cdot)$）；时间：$<5000$ 回退 600000、$>1\,800\,000$ 钳到 1.8e6，再乘 `KHY_TIMEOUT_MULTIPLIER`（钳 $[0.1,10.0]$）$\Rightarrow$ 实际值域 $[500,18\,000\,000]$ | `toolUseLoopBudgets.test.js`（乘数层与低侧回退无断言，T2-14） |
| `MIN_SAFE_ITERATIONS_FALLBACK`（8）与除数 20000 | 无（标度常数） | 无效窗口 $\to$ 8；阶跃跳点 $20000k$（T2 系列无边界断言） | 同上 |
| `toolLoopDetector.js::DEFAULT_CONFIG` 全部阈值（11 组） | `KHY_TOOL_CIRCUIT_BREAKER_THRESHOLD` / `KHY_TOOL_STAGNATION_DISTINCT_RATIO` / `KHY_TOOL_STAGNATION_THRESHOLD` / `KHY_TOOL_STAGNATION_CRITICAL_THRESHOLD` 等 | env 覆盖；缺省即 `DEFAULT_CONFIG` | `services/toolLoopDetector.test.js`（存在性与主题已确认，断言明细未读，T2-5） |
| `recovery.js` base（1200）/ 指数底 1.65 / 抖动上界 300 | `KHY_TOOL_LOOP_RECOVERY_DELAY_MS` | base 下限 300；指数钳 $[0,4]$ | 无逐值测试（T2-4） |
| 重试预算**默认值**（由无感续写门决定） | `KHY_TOOL_LOOP_TRANSIENT_RECOVERIES{,_SMALL,_LARGE}` / `KHY_TOOL_LOOP_EMPTY_RECOVERIES` | 门开（默认）$\to$ small 1 / normal 2 / large 3；门关 $\to$ 0/1/3；`empty` 默认 2；上界 small $\le3$ / normal $\le4$ / large $\le6$ / empty $\le3$；显式 `options.*` 最高优先 | `toolUseLoopTransientBudget.test.js` 五条 |
| stall 静默延迟（120） | `KHY_TOOL_LOOP_STALL_SILENT_DELAY_MS` | 钳 $[0,300]$，防止「无感顺滑」被改成可见长暂停 | 无专门测试（T2-4 同族） |
| 无感续写默认预算表 | `KHY_SEAMLESS_RESUME` | 关 $\to$ 逐字节回退 `LEGACY_DEFAULTS`（0/1/3） | `toolUseLoopTransientBudget.test.js` 的 gate OFF 一条 |
| `heuristic.js` κ（1）/ $w_\text{opt}$（0.25）/ ε（1e-9） | `KHY_HEURISTIC_COST_PER_CRITERION` / `_OPTIONAL_WEIGHT` / `_PROGRESS_EPSILON` | 分别钳 $[0,1]$ / $[0,1]$ / $\ge0$ | `services/heuristic.test.js`（ARCH-002 §2 记载） |
| `ucbRouter.js` 探索常数 / 参考延迟（8000） | `KHY_UCB_REF_LATENCY_MS`（`ucbRouter.js:62`）；灰度门 `KHY_UCB_ROUTING`（`gateway/aiGatewayRoutingMethods.js:707` `_ucbRoutingEnabled`） | 默认关 | `services/ucbRouter.test.js`（ARCH-002 §4.1 记载） |
| 工具策略门 | `KHY_TOOL_POLICY` | `false` $\to$ 不加载策略 | `toolCalling.js:170` |

三条贯穿性原则：(1) **fail-soft 一律倒向「今日行为」而非「假阳性停止」——
`tokenBudget.js` 头部注释明写「最坏退化为 disabled（ceiling 0 → 永不停止），
绝不是虚假停止」；本域所有闸门的关闭态都是「回到加闸之前」，不是「随机变严」。
(2) **不静默截断**：`trimToBudget` 必须交出 dropped 名字，`KHY_DEBUG_TOOLS=1` 下打印——
无声截断读起来像「全都覆盖到了」。(3) **矛盾不静默裁决**：`coreDerivation` 的
`contradictions` 与 `constraintLattice` 的 `isRedLineSource` 都选择「打印 / 直接拒」而非「默认吞掉」。

第四条（本轮补）：**不对称性不静默抹平**。当一个性质只对两条相似通道中的一条成立时
（命题 006.26 / 006.28 的 deny 过滤），本文的做法是把两条通道拆成两个符号、各自对准各自的实现，
并把不成立的那一半写进缺口台账，而不是选一条能证的去代表整体。
