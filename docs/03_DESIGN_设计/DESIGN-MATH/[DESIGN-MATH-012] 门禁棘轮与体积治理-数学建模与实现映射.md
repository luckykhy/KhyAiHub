<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-012 | 阶段: 设计 -->
# 门禁棘轮与体积治理 —— 数学建模与实现映射

> 本文讲「系统现在是什么数学对象、每个构件满足什么性质、哪条测试证明哪条性质、性质对应
> 哪段代码」，不讲动机、不复述背景。
>
> **锚点根**（下文所有相对路径以此为根）：
> 运行期 `core/runtime/node/backend/src/services/`；CI 扫描器 `core/scripts/ci/` 与
> `core/scripts/`；遍历预算 `core/runtime/node/backend/src/tools/`；
> 测试 `core/runtime/node/backend/tests/`、`core/scripts/tests/`，以及与源码同目录的 `*.test.js`。
>
> **本文经过一轮对抗式复核并逐条修正。** 所有被驳回的叙述不再出现在正文，集中登记在
> §10 第四档「不许再写」；所有修正处均以「*旧版抄错处* / *原命题被驳回* / *本条同时撤回*」
> 标出，便于追溯。

---

## 0. 一页纸总览

本域在数学上是**同一个控制范式的四次实例化**。但它作用在**两种不同类型的载体**上，
必须先分开，否则同一个符号会被同时要求是向量又是集合：

| 载体 | 类型 | 代码里的真实形状 |
|---|---|---|
| **载体 A（数值向量）** | $x\in\mathbb N^{\mathcal M}$，$\mathcal M=\{$`lines`,`maxFuncLines`,`maxNesting`,`consoleCount`,`debuggerCount`,`todoCount`,`dupBlock`$\}$ | `check-file-ratchet.js::computeMetrics`（`:258-269`，返回 7 个数值指标的对象）、`check-repo-size.js` 的 `measured` 对象（`:580-598`）、`archDebtScan.js::scanGodGrowth` 逐条比较的 `loc`（`:314-334`） |
| **载体 B（条目集合）** | $X\subseteq\mathcal I$，元素是**条目**（可被指纹 $\varphi$ 作用的对象） | `archDebtScan.js::scanAll()` 的 `result.godFiles / cycles / layering` 等条目数组；`diffNew(kind, current, baseline)`（`:854-857`）只作用于这类数组 |

算子与载体**不可混搭**：$\partial^{+}$ 与 $\mathcal B$ 定义在载体 A 上，$\mathcal N$ 定义在
载体 B 上。旧版把三者塞进同一个 $x^{\*}$ 是范畴错误（见 §10 第四档 #2），本节起全部拆开。

核心离散对象：**单侧差分** $\partial^{+}$（载体 A）、**盒约束** $\mathcal B$（载体 A 的
字节/个数分量）、**承认集差** $\mathcal N$（载体 B）。

$$
\boxed{\;
\begin{aligned}
&\text{(A1) 单侧差分：} && \forall m\in\mathcal M:\ \partial^{+}_m(x)=x_m-x_{B,m}\le 0
 &&\text{（载体 A；M/R 文件）}\\[2pt]
&\text{(A2) 绝对封顶：} && \forall m\in\mathcal M:\ x_m\le c_m
 &&\text{（载体 A；A 文件 / base 里不存在的路径）}\\[2pt]
&\text{(A3) 盒约束：} && x\in\mathcal B=\prod_{p\in\mathcal P}\big[0,\;b_{p}\,(1+\tau_{p})\big]
 &&\text{（载体 A；体积七条线 + 产物路径逐条线）}\\[2pt]
&\text{(B1) 承认完备：} && \mathcal N(X,B)=\{c\in X:\varphi(c)\notin\varphi(B)\}=\varnothing
 &&\text{（载体 B；archDebtScan 四类条目）}
\end{aligned}\;}
$$

其中 $x_{B,m}$ 是**同一载体**上的基线分量（`budgets.*` / `arch-debt-baseline.json` /
`git show <base>:<path>` 的改前内容），$c_m$ 是 `DEFAULT_CONFIG.caps`，$\tau_p$ 是
`tolerancePct` 或逐路径 `productPathModes` 的 `tolerance`。

**关于「不动点」的更正（对抗复核驳回，见 §10 第四档 #1）.** 不存在被两条单调性夹住的
不动点。$B$ 的改变只发生在人显式 `--update`（`check-repo-size.js:822-824`），而闸门本身
**不对 $x$ 做任何收缩映射**：`check-file-ratchet.js:298` 只做一次比较，
`archDebtScan.js:322` 只做一次比较。一条是人工扩张参数、一条是人工禁止增长，二者之间
没有序映射可套不动点定理。更糟的是按字面求 $\partial^{+}=0\wedge\mathcal N=\varnothing$，
其解是「$x$ 的各分量全部 $\le$ 基线、条目全部已承认」——即债务全部被收编的
**解除武装态**，与「防劣化」方向相反。故本域的防劣化内容必须这样陈述：

> 闸门是判定谓词 $\mathcal G(x,B)$，$\neg\mathcal G$ 即阻断；$B$ 的扩张速度由**治理约束**
> 限制（只能人显式触发、对棘轮线只降不升），而**不**由任何数学不动点保证。
> 本域没有「收敛」，只有「每次被检查时不被判违规」。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 逐文件改前→改后棘轮 | $\mathbb N^{k}$ 上的单侧差分算子 $\partial^{+}$ | HARD 指标任何增长即 error；新增文件改比绝对 cap | `core/scripts/ci/check-file-ratchet.js` | **无测试**（见 §10） |
| 存量巨石增长棘轮 | 离散导数 $\Delta=\mathrm{loc}-\mathrm{loc}_{B}$ | $\Delta>0$ 即违规（**严格**），按 $\Delta$ 降序 | `backend/core/scripts/archDebtScan.js` | `tests/core/scripts/archDebtScan.test.js` (R2b describe) |
| 新增项判定 | 指纹集差 $\mathcal N=\{c:\varphi(c)\notin\varphi(B)\}$ | $\mathcal N$ 对 $B$ 反变；降债不被惩罚 | `backend/core/scripts/archDebtScan.js` | `tests/core/scripts/archDebtScan.test.js` + `cycleDrift.test.js` |
| 体积预算七条线 | $\mathbb R^{n}$ 里的盒 $\mathcal B$ + 三态锥 | 分量逐条判；hard 零容差 / tolerance 相对 / report 不拦 | `core/scripts/ci/check-repo-size.js` | `core/scripts/tests/check-repo-size.test.js` (7) |
| 依赖体积 | 确定性度量 vs 随机度量的双轨 | 包数硬预算、字节容差 5% | `core/scripts/ci/check-dependency-size.js` | `core/scripts/tests/`（未确认直盖 tolerance 语义，见 §10） |
| 产物路径逐条棘轮 | 父子重叠的深度降序扣减 | 每个字节只归属一条路径（可加守恒） | `core/scripts/ci/check-repo-size.js` | `core/scripts/tests/check-repo-size.test.js` |
| 写入期红线预检 | 阈值函数 + 三个判定谓词 | 严格大于；过阈信号取最强；惰性读取 | `domain/project/projectHygiene/` | `thresholds.test.js` / `godFile.test.js` |
| 有界清理 | 三元素可行性格 + fail-closed 偏序 | 红线不可松弛；删除默认拒删；执行前复检 | `domain/backup/diskCleanup/` | `planner.test.js`（其余无测试） |
| 遍历预算 | 三重上限 + 墙钟截止 | 截断必诚实上报，绝不静默 | `domain/backup/diskAnalyze/` + `src/tools/_walkBudget.js` | `walker.test.js` / `index.test.js` / `tests/tools/_walkBudget.test.js` |
| 权限裁决收紧 | 全序上的 join（交换、幂等） | 只能更严，不能放松 | `domain/extensions/hooks/hookContribSeams.js` | `hookContribSeams.test.js` |
| 约束格 $\Pi_{\mathcal C}$ | 三元素格 $\bot\sqsubset\mathrm{SOFT}\sqsubset\top$ | 红线是松弛的不动点；$A(s)\neq\varnothing$ | `constraintLattice.js` | `tests/services/constraintLattice.test.js` |

**统一性论断**：四类机制共享同一个形状——**「当前位置 vs 已承认基线」的单侧比较**。
god-file 天花板、R2b 的 $\Delta$、file-ratchet 的 `after>before`、产物路径逐条棘轮，
全是同一个 $\partial^{+}$ 在 $\mathbb N^{k}$ 的不同坐标上作用。差别只在**基线怎么来**：

- **用户裁决的绝对数**（是盒）：`projectCeilingBytes`=1 GiB、`bundleCeilingBytes`=125829120、
  `residueCount`=0、`bundleCopiesBudget`=0（`repo-size-baseline.json:9-13`）；
- **上次实测钉住的棘轮起点**（不是天花板）：`productPathSizes` 的 17 个 $b_p$
  （`repo-size-baseline.json:21-39`），`--update` 对它只降不升（`check-repo-size.js:799-808`）；
- **曾经是棘轮、现已收口成绝对禁止**：`residueCountIsland`——现值 **0** + `hard` 模式
  （`repo-size-baseline.json:11`、`:52`），2026-11-25 钉的 124 个 npm 岛残留已由人手工
  `--update` 降到 0，该数字今天只存在于同文件第 2 行 `$comment` 的历史叙述里。
  详见 §4 的口径分裂段与 §10 第二档 #5。

两类 provenance 在代码里由 `lineModes` 的 `hard` 与注释分开，混用会让棘轮当场失效。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 载体 | 落地载体（代码里的真实名字） |
|---|---|---|---|
| $x$ | 待治理的度量向量（LOC、字节、个数、脏度计数） | A | `archDebtScan.js::scanAll()` 的 `result`（取 `loc` 标量时）；`check-repo-size.js` 的 `measured` |
| $X$ | 待判定的条目集合 | B | `archDebtScan.js::scanAll()` 的 `result.godFiles/cycles/layering` |
| $B$ | 已承认基线 | A∪B | `repo-size-baseline.json` / `dependency-size-baseline.json` / `arch-debt-baseline.json`（`loadBaseline()`） |
| $\partial^{+}_p$ | 分量 $p$ 的单侧差分 $\partial^{+}_p(x)=x_p-x_{B,p}$ | A | `scanGodGrowth` 的 `delta`；`evaluateFile` 的 `after[m] > before[m]` |
| $\varphi$ | 稳定指纹 $\varphi:\text{item}\mapsto\text{string}$ | B | `archDebtScan.js::fingerprint(kind, item)` |
| $\mathcal N$ | 新增集（对基线的集差） | B | `archDebtScan.js::diffNew(kind, current, baseline)` |
| $\mathcal B,\,b_p,\,\tau_p$ | 盒、分量顶、分量容差 | A | `budgets.*`、`tolerancePct`、`productPathModes` |
| $\Pi_{\mathcal C}$ | 约束投影：$A_\text{full}\to A(s)$ | — | `constraintLattice.js::position / relax / ensureLiveness` |
| $\bot,\mathrm{SOFT},\top$ | 三元素可行性格 | — | `constraintLattice.js::BOTTOM / SOFT / TOP` |
| $\lambda_\text{human}$ | 人审代价（把 SOFT 抬到 $\top$ 的代价） | — | `constraintLattice.js::relax`（注释明写 folded into $g$） |
| $u_p(\cdot)$ | 产物路径去重叠后的独占字节 | A | `check-repo-size.js::productFootprint` 的 `it.unique` |
| $w(\cdot)$ | 重复文件组的可回收冗余 | A | `diskAnalyze/index.js` 的 `wastedBytes` |
| $T_\text{walk}$ | 遍历墙钟预算 | A | `src/tools/_walkBudget.js::resolveWalkBudgetMs` |
| $N_\text{max}$ | 遍历条目上限 | A | `diskAnalyze/walker.js::_resolveMaxEntries` |

---

## 2. 单侧差分算子 $\partial^{+}$（本域的第一数学对象）

**定义.** 设脏度指标集 $\mathcal M=\mathcal M_\text{HARD}\cup\mathcal M_\text{SOFT}$，其中
$\mathcal M_\text{HARD}=\{$`maxFuncLines`, `maxNesting`, `consoleCount`, `debuggerCount`, `todoCount`$\}$，
$\mathcal M_\text{SOFT}=$ `cfg.softMetrics`（默认 $\{$`lines`, `dupBlock`$\}$）。
对改动文件（M/R）取改前内容 $x^{-}$ 与改后内容 $x^{+}$，对新增文件（A）只有 $x^{+}$：

$$
\partial^{+}_m(x^{-},x^{+}) = x^{+}_m - x^{-}_m,\qquad
\mathrm{regression}_m \iff \partial^{+}_m > 0
$$

新增文件没有 $x^{-}$，判据换成**绝对封顶**：

$$
\mathrm{overCap}_m \iff x^{+}_m > c_m,\qquad
c = (\text{300, 6, 5, 0, 40, 2000, 40})
$$

（`DEFAULT_CONFIG.caps` 的七个键；`window: 6` 是 `computeDup` 的滑动窗口参数，
与 `caps` 同级而非其成员。）

**命题 012.1（单侧差分与绝对值解耦）.** 对 M/R 文件，$\mathrm{regression}_m$ 只依赖
$\partial^{+}_m$ 的符号，与 $|x^{+}_m|$ 无关。于是「比基线小但绝对值很大」必然通过。
*证明要点*：`evaluateFile:298` 的唯一比较是 `after[m] > before[m]`，没有任何一支把
`after[m]` 与 `caps[m]` 作比较（`caps` 仅在 `isAdded` 分支被读，`:294` 与 `:304`）。$\blacksquare$
*意义*：存量债被**冻结**而非**清除**——拆分工作可以增量推进，不必先全仓归零。

**命题 012.2（HARD/SOFT 分流保持单调）.** $\mathrm{sev}(\mathcal M_\text{HARD})=\text{error}$，
$\mathrm{sev}(\mathcal M_\text{SOFT})=\text{warning}$，且 error 集与 warning 集不相交。
*证明要点*：`evaluateFile` 的两个循环分别遍历互斥的 `HARD`/`SOFT` 常量数组，
`severity` 由所属集合唯一决定。$\blacksquare$

**命题 012.3（新增文件的双轨判据等价于 $\bot$ 封顶）.** 对 A 文件，判据是
$\bigvee_{m\in\mathcal M}(x^{+}_m>c_m)$，即把该文件投影到盒 $\prod_m[0,c_m]$ 外。
*证明要点*：`evaluateFile:293-297` 与 `:303-307` 对 `isAdded` 只做 `> cap` 比较；
而 `main:361` 传的 `isAdded: before === null`，所以「base 里不存在的路径」也被并入这条轨。$\blacksquare$

**不变量 / 复杂度.** 每文件 $O(n)$ 于字符数（`analyzeStructure` 单遍括号深度扫描；
`computeDup` 是 $O(n\cdot w)$ 的滑动窗口哈希，$w=$ `cfg.window`）。改动集由
`listChangedFiles(baseRef)`（`:145-158`，**内部函数、未导出**）用
`git diff --name-status --diff-filter=ACMR` 取得，**不含 D**（已删文件没有「改后」内容）。

**测试锚点.** ⚠ **本模块全仓无测试文件**——`core/scripts/tests/` 下 110 个 `*.test.js` 中
没有 `check-file-ratchet.test.js`（本轮 Glob 全量确认）。本域数学含量最高的单侧差分算子
目前零测试兜底，`evaluateFile` / `computeMetrics` 虽已导出备测，无人调用。
详见 §10 台账第 1 条。

**接入点.** `core/scripts/ci/check-file-ratchet.js` 的导出面（`:422-434`）：
`computeMetrics` / `evaluateFile` / `analyzeStructure` / `countConsole` / `countDebugger` /
`countTodo` / `computeDup` / `parseNameStatus` / `resolveBaseRef` / `isExcepted` /
`DEFAULT_CONFIG`。`listChangedFiles`（`:145`）是模块内部函数、**不在导出面里**，
外部与测试只能经 CLI 或 `resolveBaseRef` 间接触及——旧版把它列成接入点会让人以为可直接
调用（见 §10 第四档 #11）。

同一算子的第二个实例在 `core/scripts/archDebtScan.js::scanGodGrowth:314`：

$$
\Delta = \mathrm{loc} - \mathrm{loc}_{B},\qquad \text{违规}\iff \Delta>0
$$

基线条目缺 `loc`（旧格式）时**跳过该文件**——「无法比对就诚实不报，绝不猜」。

**测试锚点（R2b）.** `core/runtime/node/backend/tests/scripts/archDebtScan.test.js:244-301`：
「基线巨石变长 → 违规并给出 delta」断言 `delta===79` / `baselineLoc===13421` /
`rule==='R2b-god-growth'`；「缩短或持平 → 不违规」；「按超出量降序」断言
`v[0].delta >= v[1].delta`；「真实代码库」断言每项 `delta>0` 且字段完整。

**命题 012.4（R2b 判据的严格性、可判定性与优先级）.** 三条真实内容：
① 判据是**严格**大于，故可行域是**闭**锥 $\{x:\mathrm{loc}\le\mathrm{loc}_{B}\}$，
持平（$\Delta=0$）被 admit——「只许减不许增」是弱单调而非严格单调；
② 基线条目缺整数 `loc` 时该文件**根本不进比较表**，故判据在全量上完全可判定、
不存在「猜一个基线」的分支；③ 输出按 $\Delta$ 降序，即违规列表由一个线性泛函定序。
*证明要点*：① `:322` 是 `g.loc > base`（`>` 而非 `>=`）；② `:317` 的
`Number.isInteger(g.loc)` 过滤；③ `:332` 的 `(a, b) => b.delta - a.delta`。$\blacksquare$
*原命题被驳回（§10 第四档 #3）*：旧版写「$\forall p:\partial^{+}_p\le0$ 是存量债务单调不增
的逐点充要条件」，而按 §1 的定义 $\partial^{+}_p\le0$ 与「$x_p$ 不比基线大」是同一句话，
其「证明要点」只是把结论换了一种说法——循环论证、零信息量，属装饰性公式。
本条把信息量移到三处可检验内容上：严格性（决定持平是否放行）、可判定性（缺 `loc` 的
诚实跳过）、优先级（降序输出的线性泛函）。

---

## 3. 承认集差 $\mathcal N$ 与 Galois 式的反变性

**定义.** 指纹 $\varphi$ 按 kind 取稳定的标识（`godFiles` 用 `item.file`；
`layering` 用 `` `${item.file}|${item.target}` ``，刻意不计行号；`cycles` 用
`item.members.join('+')`；其余 `JSON.stringify(item)`）。新增集（载体 B）：

$$
\mathcal N(B) = \{\,c\in X : \varphi(c)\notin \varphi(B)\,\},\qquad
\varphi(B)=\{\varphi(b):b\in B\}
$$

**命题 012.5（$\mathcal N$ 对基线反变）.** $B\subseteq B' \Rightarrow \mathcal N(B')\subseteq\mathcal N(B)$。
*证明要点*：$\varphi(B)\subseteq\varphi(B')$，故补条件 $\varphi(c)\notin\varphi(B')$ 强于
$\varphi(c)\notin\varphi(B)$，滤出的集合只可能更小。$\blacksquare$
*意义*：这是一条 Galois 连接式的方向性——**把当前态收进基线，只会让违规集变小，绝不会变大**。
所以 `--update-baseline` 是安全的单调操作；反过来「往基线里塞假条目」会静默解除武装，
故 `--update` 只刷已登记项（见 §4 的 `bundleLocations` 约束）。

**命题 012.6（降债不被惩罚——但只对「单一最优匹配」成立）.** `diffNewCycles` 放行某
drift 环的条件是 $\mathrm{added}=\varnothing$，其中 $\mathrm{added}$ 是相对**与当前环
重叠最大的那一个**基线环算的，**不是**「成员全部 $\in$ 任一基线环」。
*证明要点*：`diffNewCycles:879-888` 对 `diffNew('cycles')` 的每个候选取同序的
`analyzeCycleDrift` 分类；`d.kind==='new'` 或 `d.added.length>0` 才保留；
分类缺失时 `return true` 保守判回归。`analyzeCycleDrift:920-928` 用单循环取
`bestOverlap` 最大的**一个**基线环，`:942-943` 只对 `best.members` 求差。$\blacksquare$
*意义*：没有这一条，一次**成功的**拆环会因指纹变化被报成「N 个全新环」而拦死 CI，
闸门恰好惩罚正确行为。
*这条命题与「数学上想表达的判据」不是同一个*：若判据是
$\mathrm{added}=c.\mathrm{members}\setminus\bigcup_{b\in B_\text{cycles}}b.\mathrm{members}$，
则两个不同基线环的成员合并成的新环会被放行；实现按 `best` 单匹配求差，同样的环
`added>0` 被拦下。**反例**：基线环 $A=\{a_1,\dots,a_5\}$、$B=\{b_1,\dots,b_5\}$，
当前环 $\{a_1,a_2,b_1,b_2\}$：`best` 取到重叠 2 的那一个，
$\mathrm{containment}=2/4=0.5\ge0.5$ 判 drift，$\mathrm{added}=\{b_1,b_2\}$（或 $\{a_1,a_2\}$）
$\ne\varnothing$ ⇒ **拦截**，尽管其成员全部来自已承认债务。差异登记见 §10 第二档 #3。

**测试锚点.** `tests/core/scripts/archDebtScan.test.js` 的 `diffNew` / `computeNew` /
R1 / R2 / R3 / R4 describe；`tests/services/archDebtScan.cycleDrift.test.js`（环漂移分类）；
`tests/core/scripts/archDebtScan.baselineStale.test.js`（基线过期）；`tests/core/scripts/archDebtScan.godReport.test.js`。

**接入点.** `core/scripts/archDebtScan.js`（`fingerprint` / `diffNew` /
`computeNew` / `diffNewCycles` / `analyzeCycleDrift` / `scanGodGrowth` /
`classifyChangedLoc` / `scanGodFiles` / `scanGodReport`）。

**改动文件体积分级**（`classifyChangedLoc:345`）是 $\partial^{+}$ 的**绝对**变体，双阈值 +
基线豁免：

$$
\mathrm{classify}(\ell) = \begin{cases}
\text{exempt} & \ell\in B_\text{godFiles}\\
\text{error} & \ell > 800\\
\text{warning} & \ell > 500\\
\text{ok} & \text{否则}
\end{cases}
\qquad
(\texttt{KHY\_ARCH\_CHANGED\_FILE\_LOC}=800,\ \texttt{\_WARN}=500)
$$

（`archDebtScan.js:79-80` 的两个 env 常量；两个阈值都是**严格**大于。）

**测试锚点.** 同文件 `classifyChangedLoc` describe 钉死 $801\to$`error`、$800\to$`warning`、
$501\to$`warning`、$500\to$`ok`、$10\to$`ok`；`exempt` 时 13421 行仍返回 `'exempt'`；
env 覆写档 $101\to$`error`、$100\to$`ok`、$800\to$`warning`。
*设计要点*：豁免与 R2b 是**互斥分工**——已在巨石基线里的文件由 R2b 管增长，此分级不重复拦，
否则任何对它的改动都会被 800 行红线挡死，拆分工作无法进行。

---

## 4. 盒约束 $\mathcal B$ 与三态锥（体积治理）

**定义.** 七条预算线，每条是一个分量 $p$、一个顶 $b_p$、一个模式
$\mu_p\in\{\text{hard},\text{tolerance},\text{report}\}$。判据统一为
`check(id, label, actual, budgetKey, mode, unit)`：

$$
\mathrm{over}_p \iff
\begin{cases}
x_p > b_p & \mu_p=\text{hard}\\[4pt]
\dfrac{x_p-b_p}{b_p}\cdot 100 > \tau,\ \ b_p>0 & \mu_p=\text{tolerance}\\[6pt]
x_p > b_p,\ \ b_p=0 & \mu_p=\text{tolerance}\\[4pt]
\text{false} & \mu_p=\text{report}
\end{cases}
$$

（`check:609-635`：`:614-616` 先判「未登记 ⇒ 无量、不误报」，`:617-618` 的三元表达式逐支对应上表；
`base===null` 的线 `over` 恒 `false`。）

**命题 012.7（三态即三个盒，report 是退化盒）.** hard 的可行域是 $[0,b_p]$，
tolerance 的是 $[0,b_p(1+\tau/100)]$，report 的是 $\mathbb R_{\ge 0}$（无约束）。
三者都是 $\mathbb R$ 上的盒；差别只在右端点，而右端点的 **provenance 不同**。
*证明要点*：`check:618` 的三元表达式逐支对应；`size-workdir` 取 `report` 故
`over` 恒 `false`，永不进 `findings`。$\blacksquare$

**必须写清的口径分裂（2026-11-28 基线现状）.**

- **用户裁决的绝对数**（是盒）：`projectCeilingBytes`=1073741824（`repo-size-baseline.json:9`）、
  `bundleCeilingBytes`=125829120（`:12`）、`residueCount`=0（`:10`）、
  `bundleCopiesBudget`=0（`:13`）。这类 $b_p$ 的 provenance 是人的裁决，`--update` 不碰。
- **上次实测钉住的棘轮起点**（不是天花板）：`productPathSizes` 的 17 个 $b_p$（`:21-39`），
  `--update` 只降不升（命题 012.10②）。
- **曾经是棘轮、现已收口成绝对禁止**：`residueCountIsland`。`:11` 现值 **0**，
  `lineModes`（`:52`）为 `hard`——2026-11-25 钉的 124 个 npm 岛残留已由人手工 `--update`
  降到 0，**124 这个数字今天只存在于同文件第 2 行 `$comment` 的历史叙述里**，代码与
  基线数据中没有 124 这个载体。
  ⚠ 而代码注释（`check-repo-size.js:645-647`）明确警告「不能用 hard + 预算 0 ——
  那会立刻永久红灯，正是 `bundleBytes:0` 踩过的坑」。`residueCountIsland` 今天**正是这个
  形态**；它成立的前提是实测确已归零，一旦再出现残留就是即时红灯、且没有自动下调通道。
  这不是缺陷而是明确的取舍（自动下调 = 自动解除武装），但读者必须知道牙齿装在哪一侧。

**把这三类 $b_p$ 混为一谈，是本域最容易犯的建模错误。**

**命题 012.8（项目体积是四个互不相交子树的线性泛函）.**

$$
x_\text{project} = \mathrm{realSize}(\text{ROOT}) - \Sigma_{T\in\mathcal T}\mathrm{realSize}(T),
\qquad \mathcal T=\{\text{全部 node\_modules 除 works/data 内的},\ \texttt{works/data},\ \texttt{.git}\}
$$

且 $\mathcal T$ 中三棵子树两两不交。
*证明要点*：`findNodeModulesDirs` 显式 `continue` 掉 `.git`（**:351**，
`if (!e.isDirectory() || e.name === '.git') continue;`——`:348` 是 readdirSync 失败分支的
`return out;`，与 `.git` 无关，旧版行号引用错误），故 `.git` 内不计 node_modules；
`dependencyBytes` 跳过 `works/data` 及其下的树（`:333-334`）；
`works/data` 与 `.git` 无包含关系。故三个被减数在根遍历中不重叠，减法不重不漏。$\blacksquare$
*配套口径*：`realSize` 按 **reparse point 逐项排除**——`lstatSync` 判 symbolic link /
`attributes & 0x400`，链接本身计 0 字节、子树整个跳过（`entrySize:131-154`）。
不这样做的实测后果是沿 junction 走进 `.pnpm` 把同一份数据数多次，虚高 12 倍。

**命题 012.9（未登记副本恒为 0 ⟹ 全副本求和完备）.** 设扫到的全集 $F$、登记表键集 $L$，
则 `total` $=\sum_{r\in F\cap L}\mathrm{bytes}(r)$，而 `unregistered` $=|F\setminus L|$。
当且仅当 `size-bundle-copies` 门通过（即 $F\setminus L=\varnothing$）时，
`total` $=\sum_{r\in F}\mathrm{bytes}(r)$。
*证明要点*：`classifyBundles:496-514` 先按 `rel` 去重取最大字节，再按 `registered.has(f.rel)`
二分；`total` 只累 `items`。$\blacksquare$
*修正的少算*：旧口径只读 canonical 一份（18.72 MB），实测磁盘上 4 份合计 75.08 MB，
**少算 4.01 倍**。故「发行包悄悄变大 4 倍而门全绿」被这条门的组合判据堵住。

**命题 012.10（`--update` 的保守性只覆盖三条线；残留个数两条线根本没有棘轮）.**
`writeBaseline()`（`check-repo-size.js:794-820`）的实际行为：
① 天花板类（`projectCeilingBytes`、`bundleCeilingBytes`、`bundleCopiesBudget`）与
`lineModes`、`tolerancePct` **不被触碰**；
② `productPathBytes` / `productPathSizes` **只许降不许升**
（`:799-808` 的 `!Number.isFinite(prev) || it.unique < prev` 才写）；
③ `bundleLocations` 只刷新**已登记**副本的字节（`:811-813` 从 `bundleLocations()` 读键后
只改值），新扫到的副本**绝不顺手登记**；
④ **`residueCount` 与 `residueCountIsland` 是无条件覆写**（`:809-810`），
没有任何「只降不升」保护——一次例行 `--update` 可把一条 hard 模式、预算 0 的线
抬到任意实测值。`check-repo-size.test.js:215` 自己断言 `--update` 后
`budgets.residueCountIsland` 变成 2。
*证明要点*：逐条对应 `writeBaseline:794-820` 的分支；③的不变式由 `bundleLocations()`
从现有 `budgets.bundleLocations` 读键后只改值保证。$\blacksquare$
*意义（更正）*：原文「若 `--update` 顺手收编未登记副本，棘轮就被一次例行刷新解除武装」
对 ①②③ 成立；但 ④ 说明**残留个数线本来就没有棘轮可缴**——它的安全性不来自不变式，
而来自 `lineModes: hard` + 人审 `--update` 的 stdout。差异登记见 §10 第二档 #4。

**测试锚点.** `core/scripts/tests/check-repo-size.test.js`（7 条，逐条读过的断言）：
① 「总量按已登记副本求和：4 份都算，不只 canonical 一份」断言 `bundleBytes===40*MB` 尺度、
`bundleCopies===4`、`unregistered===0`；② 「未登记副本：记一笔且 `--strict` 阻断」
退码 1 并点名 `size-bundle-copies` 与 `stray-copy/bundle.mjs`；③ 「bundle 走硬天花板：
超了即红，不吃容差」输出 `13.0 MB > 12.0 MB`；④ 「`--update` 刷新已登记字节，
但绝不收编未登记副本」明示「人工编辑」；⑤ 「npm 岛暂存残留：只降不升棘轮」
（基线=现值绿、涨一个即红、`--update` 后恢复绿，并断言基线被写成 2）；
⑥ 「基线带 BOM 不得静默解除武装」——**契约分两半，旧版说反了**：
带 BOM 的基线被 `loadBaseline:535` 的 `.replace(/^﻿/, '')` 剥掉后
**正常解析、正常继续**（`:233-235` 断言 `status===0`，注释「剥 BOM 后应正常工作」）；
只有把内容写成 `'{ this is not json'` 之后才断言 `status===2` 且输出含
「基线文件不可用」「拒绝以空基线继续」（`:240-244`）。该测试名是 BOM 修复前的遗留标题，
**exit 2 属于「内容损坏」用例，不属于 BOM 用例**；⑦ 「report 档只打表不进 findings；
旧基线缺键不误报」。

**接入点.** `core/scripts/ci/check-repo-size.js`（`check` / `productPathRatchet` /
`productPathMode` / `productFootprint` / `classifyBundles` / `realSize` / `entrySize` /
`scanResidue` / `isPackageDir` / `npmResidue` / `npmIslandResidue` / `dependencyBytes` /
`dataHomeBytes` / `gitBytes` / `loadBaseline` / `writeBaseline`）；
基线 `core/scripts/ci/repo-size-baseline.json`；
依赖侧 `core/scripts/ci/check-dependency-size.js`（`line` / `diffDirectDeps` /
`measureTree` / `detectLayout`）+ `core/scripts/ci/dependency-size-baseline.json`。

**依赖侧的双轨（确定性 vs 随机度量）.** 包数是**确定性**度量（同一份锁文件在任何机器上
算出同一个数），走硬预算：`devPackages=2227`、`prodPackages=794`、`directTotal=140`。
字节是**随机**度量（随平台 optional 依赖、换行、文件系统而变），走容差报告：
`devBytes=1553189279`、`bundleBytes=196893231`，`tolerancePct=5`。
`line(label, cur, base, unit, hard)` 的判据是 `over = hard ? cur > base : p > tolerance`。
⚠ 这条「确定性 vs 随机」的区分**只存在于基线注释里，代码中没有显式声明**，
读者容易误以为字节侧也有一致性保证——见 §10。

---

## 5. 无重复计数：父子重叠扣减与产物路径棘轮

**定义.** 已登记产物路径集 $\mathcal P_\text{art}$（真源
`docs/10_规范/registry/BUILD-OUTPUTS.json` 的 `path` 与 `legacyPath` 并集）。
按 depth 降序逐层计算独占字节：

$$
u(r) = \max\Big(0,\ \mathrm{bytes}(r) - \sum_{\substack{s\in\mathcal P_\text{art}\\ s\succ r}} u(s)\Big),
\qquad s\succ r \iff s.\mathrm{rel}.\mathrm{startsWith}(r.\mathrm{rel}+\texttt{'/'})
$$

**命题 012.11（扣减可加守恒：每个字节只归属一条路径）.** 设 $\preceq$ 为 $\mathcal P_\text{art}$
上的路径前缀序（$s\preceq r\iff s=r\vee s\succ r$）。假设 $\mathrm{bytes}$ 对前缀单调
（$s\preceq r\Rightarrow\mathrm{bytes}(s)\le\mathrm{bytes}(r)$，由 `realSize` 的递归求和 +
reparse point 逐项排除保证，见命题 012.8 配套口径），则对任意以 $r$ 为根的子树：

$$
\sum_{s\preceq r} u(s)\;=\;\mathrm{bytes}(r)
$$

且 `productFootprint` 返回的
`total` $=\sum_{s\in\mathcal P_\text{art}}u(s)=\sum_{\rho\in\mathrm{Roots}(\mathcal P_\text{art})}\mathrm{bytes}(\rho)$，
其中 $\mathrm{Roots}$ 是不被任何其他登记路径严格包含的极大元。
*证明要点*：`productFootprint:470-476` 按 depth 降序遍历，故算 $r$ 时其全部真后代的 $u$
已定；`covered` 正是这些 $u$ 之和（`:473` 的 `sub.unique ?? sub.bytes`；同深度两项互不为
前缀，故不会重复计数）。于是
$\sum_{s\preceq r}u(s)=\mathrm{covered}+u(r)=\mathrm{bytes}(r)$，只要
$\mathrm{covered}\le\mathrm{bytes}(r)$——后者由「最深一层各后代互不为前缀 ⇒ 子树互不相交
⇒ 原始字节之和 $\le\mathrm{bytes}(r)$」加上链上的单调性归纳得到；`max(0,·)` 的钳位在该
假设下不触发。$\blacksquare$
*旧版抄错处（§10 第四档 #4）*：原文右边写 $\mathrm{bytes}(r_\text{leaf})$（子树下最深的
登记路径），而证明自己算出的和是 $a$（子树**根**的字节）——等式如字面不成立。
反例：$a=100,b=40,c=10$ 时和为 100 而 $\mathrm{bytes}(c)=10$。守恒量是**根**路径的字节。

*被堵住的双算*：registry 里 `dist/android` 与 `dist` 互为父子，两条都量会把同一批字节
数两遍。逐路径判据也解决「总量看得见涨、说不清是谁」——2026-11-25 实测
`android/app/.cxx` 单点 995 MB，报错文本里直接写路径名。

**命题 012.12（逐路径模式覆盖保持三态语义）.**

$$
\mu(r) = \begin{cases}
\texttt{productPathModes}[r] & \text{该键存在}\\
\texttt{lineModes}[\texttt{'size-product-path'}] & \text{否则（默认 hard）}
\end{cases}
$$

且 `tolerance` 支在 $b_r=0$ 时退化为 $u(r)>b_r$。
*证明要点*：`productPathMode:449-453` 与 `productPathRatchet:437-444` 的三元表达式逐支对应。$\blacksquare$
*为什么需要逐路径*：产物分两类——①内容稳定的（签名件、`mermaid.min.js`、vendor 镜像）
字节级比较成立；②内容随源码变的（bundle、桌面端 `out/`、web `dist/`）源码一改重建就多几 KB，
字节级比较**必然误红**。实测一次会话里三条②类路径全部翻红（+1.8 KB / +38.9 KB / +0.1 MB）
而零增长才是真事故。给②类走 10% 容差、①类保持零容差，真事故仍由 `size-project`
（1 GiB）与 `size-bundle`（120 MiB）两条硬顶兜住。

**测试锚点.** `core/scripts/tests/check-repo-size.test.js` 第 ①⑦ 条覆盖本节的集合运算与
BOM/坏 JSON 契约（BOM → 正常工作，坏内容 → exit 2）；
`core/scripts/tests/storageBaseline.test.js`、`core/scripts/tests/runtimeFootprint.test.js`
在磁盘上（本轮未逐条读断言）。

**接入点.** `core/scripts/ci/check-repo-size.js::productFootprint / productPathRatchet /
productPathMode`；`registryArtifactPaths()` 读 `docs/10_规范/registry/BUILD-OUTPUTS.json`
并 `.replace(/^﻿/, '')` 剥 BOM（`:402`）。

---

## 6. 写入期红线：阈值函数与三个判定谓词

本段是**纯函数预检**（`domain/project/projectHygiene/`）：给定「写完后会是什么」，
决定这次写入是否越线。guard 层只把命中转成**可被用户批准的 block**，不硬拦——
假阳性成本是一次按键，假阴性放重复制。

**定义（阈值格）.** 每个阈值是一个 env 可覆写的函数，惰性读取：

$$
\mathrm{godFileLoc}() = \texttt{KHY\_PROJECT\_GOD\_FILE\_LOC}\ \mathbb{??}\ \texttt{KHY\_ARCH\_GOD\_FILE\_LOC}\ \mathbb{??}\ 2500
$$

（`??` 此处表示「取第一个合法正值，否则下一级」，实现是 `intEnv` 嵌套而非空值合并。）
同类：`dupSymbolOverlap()=0.6`、`dupContentJaccard()=0.82`、`dupMinSymbols()=3`、
`dupMaxScanFiles()=400`、`dupMaxFileBytes()=512*1024`、`enabled()`（总闸，
`KHY_PROJECT_HYGIENE=off` 大小写/空格不敏感命中）。

**定义（god-file 谓词）.**

$$
\mathrm{assessable}(p) \iff \mathrm{ext}(p)\in\texttt{ASSESSABLE\_EXTS}\ \wedge\ \neg\texttt{EXEMPT\_RE}(p)
$$

$$
\mathrm{violation} \iff \mathrm{assessable}(p)\ \wedge\ \mathrm{countLines}(c) > \mathrm{godFileLoc}(),
\qquad \mathrm{countLines}(c)=|c.\mathrm{split}(\texttt{'\textbackslash n'})|
$$

**命题 012.13（严格大于的边界行为）.** $\mathrm{loc}=\mathrm{ceiling}$ 时
$\mathrm{violation}=\text{false}$；且不可评估的路径仍**如实报告** `loc`，只是
`violation` 恒 `false`。
*证明要点*：`godFile.js:76` 是 `loc > ceiling`；`:73` 的早退分支仍调 `countLines(content)`。$\blacksquare$

**定义（重复判定三信号）.** 对候选 sibling $s$：

$$
\sigma_1 = \mathbb{1}[\mathrm{nameStem}(p)=\mathrm{nameStem}(s)\ \wedge\ \mathrm{ext}(p)=\mathrm{ext}(s)\ \wedge\ \mathrm{basename}(p)\neq\mathrm{basename}(s)]
$$

$$
\sigma_2 = \frac{|S_p\cap S_s|}{|S_p|}\quad (S=\texttt{extractSymbols}), \qquad
\sigma_3 = \frac{|T_p\cap T_s|}{|T_p|+|T_s|-|T_p\cap T_s|}\quad (T=\texttt{tokenize})
$$

**命题 012.14（`best` 是「过阈信号」的上确界，不是三信号的全序上确界）.** 设 $\mathrm{best}$
为 `duplicateModule.js` 的返回值，则：

- $\sigma_1$ 命中即 `similarity=1` 并**立即返回**（`:124`），从不与 $\sigma_2,\sigma_3$ 比较；
  其自身前置门是 `newStem.length>=3 ∧ 同名干 ∧ 同扩展名 ∧ 不同 basename`（`:115-116`）；
- $\sigma_2$ 进入 $\mathrm{best}$ 的门是 $|S_p|\ge\texttt{dupMinSymbols}()=3$（`:129`）
  $\wedge\ |S_s|>0$（`:131`）$\wedge\ \sigma_2\ge0.6$（`:133`）；
- $\sigma_3$ 进入 $\mathrm{best}$ 的门是 $|T_p|\ge8$（`:145`）$\wedge\ \sigma_3\ge0.82$（`:147`）。

故 $\mathrm{best}=\sup\{\text{过阈信号的 similarity}\}$，**不是**三信号的全序上确界。
*反例*：某 sibling $\sigma_2=0.3,\sigma_3=0.5$ 时 `best` 保持 `null`、不报重复，
而三信号上确界应为 $0.5$。$\blacksquare$
*旧版抄错处（§10 第四档 #5）*：原文称「`:133` 与 `:147` 都要求 `> best.similarity` 才替换，
故 `best` 是三信号的全序上确界」——两处都有**阈值门**，低于 0.6 / 0.82 的信号根本不进
`best`；且 $\sigma_1$ 在 `:124` 直接 `return`，从不参与 best 比较。
另有一条原文档未建模的门：$\sigma_3$ 的 `newTokens.size >= 8`（`:145`）。

**命题 012.15（符号信号的最小声明数门限）.** $|S_p|<\texttt{dupMinSymbols}()=3$ 时
$\sigma_2$ 根本不被计算。*证明要点*：`:129` 的 `if (newSyms.size >= minSyms)`。$\blacksquare$
*意义*：一个 1-export shim 的 overlap 是噪声，不是证据。

**命题 012.16（重复扫描的工作量有界）.** 单次写入最多读 `dupMaxScanFiles()=400` 个 sibling、
每个最多 `dupMaxFileBytes()=512 KiB`；超限时调用方被告知扫描被截断（**不静默截断**）。
*证明要点*：`thresholds.js:67-74` 的两个上限 + 注释「the caller is told the scan was capped」。$\blacksquare$

**复杂度.** $\sigma_1$ 是 $O(1)$ 字符串归一；$\sigma_2,\sigma_3$ 各 $O(|T|)$；
总体 $O(n_\text{sib}\cdot\max|T|)$，被命题 012.16 的两个常数封顶。

**测试锚点.**
- `domain/project/projectHygiene/thresholds.test.js`：钉死无 env 时的默认阈值逐字节值；
  `intEnv` 只接受正整数；`ratioEnv` 只接受 $(0,1]$ 且 1 合法；`godFileLoc` 三级优先级
  （项目级 > arch 级 > 2500）；各 dup 阈值惰性读取；`enabled` 总闸 off 大小写/空格命中；
  导出面恰 9 个函数。**登记两条 KNOWN-DEFECT**（`parseInt` 静默截断：3.7→3、"12abc"→12）。
- `domain/project/projectHygiene/godFile.test.js`：`countLines` 按 `split('\n')` 计数且含
  末尾空行、CRLF 不拆；`assessGodFile` 严格大于（等于阈值不违规）；非源码扩展名不评估但仍
  如实数 loc；锁文件/min/bundle/generated/lock 豁免；扩展名大小写不敏感；
  `path` 为 `null`/`123` 不抛。**登记两条 KNOWN-DEFECT**（数字 0 被当空内容返回 0、
  `threshold=0` 与非整数 threshold 静默回落到默认 2500）。
- ⚠ `duplicateModule.js` 与 `symbols.js` **均无测试**（Glob 确认该目录只有上两个 `*.test.js`）。
  Jaccard 与符号重叠率的实现处、0.6/0.82 两个阈值，零测试钉住其判定行为。

**接入点.** `domain/project/projectHygiene/thresholds.js`、`godFile.js`、
`duplicateModule.js`、`symbols.js`。`symbols.js` 刻意 regex 而非 AST
（多语言 + 流式部分内容下 AST 会崩，regex 优雅降级——漏一个符号只削弱启发式，不崩写路径）；
`CODE_EXTS` 只含 JS/TS 家族 8 种，其他语言回落空集，重复判定于是倚重 name/content 两路。

---

## 7. 可行性格、fail-closed 与有界清理

### 7.1 三元素可行性格 $\Pi_{\mathcal C}$

**定义.** $\mathcal L=\{\bot,\mathrm{SOFT},\top\}$，$\mathrm{RANK}(\bot)=0<\mathrm{RANK}(\mathrm{SOFT})=1<\mathrm{RANK}(\top)=2$，
序即秩的 $\le$。$\bot$ = 红线（不可行，且是松弛的不动点）；$\mathrm{SOFT}$ = 需人授权；
$\top$ = 可行。

$$
\mathrm{join}(a,b)=\arg\max_{\mathrm{RANK}},\qquad
\mathrm{meet}(a,b)=\arg\min_{\mathrm{RANK}},\qquad
\mathrm{leq}(a,b)=\mathrm{RANK}(a)\le\mathrm{RANK}(b)
$$

$$
\mathrm{relax}(\bot,\cdot)=\bot;\quad
\mathrm{relax}(\mathrm{SOFT},\text{approved})=\begin{cases}\top&\text{approved}\\\mathrm{SOFT}&\text{否则}\end{cases};\quad
\mathrm{relax}(\top,\cdot)=\top
$$

**命题 012.17（$\mathcal L$ 是三元素格）.** 反身、反对称、传递均成立；$\bot\sqsubset\mathrm{SOFT}\sqsubset\top$；
`join`/`meet` 满足交换、结合、幂等、吸收。
*证明要点*：全链上的序由整数秩承载，四条格律在 3 元素链上可穷举；`join`/`meet` 各是一行
三元表达式。$\blacksquare$

**命题 012.18（红线不可松弛 + 红线源只增）.** ① $\mathrm{relax}(\bot,\cdot)=\bot$ 对任何
approval 成立（不动点）；② `KHY_LATTICE_REDLINE_SOURCES` **只能 ADD** red lines，
不能把已声明的红线降级为 SOFT；③ 声明的红线源即使 result 误设 `approvable:true` 仍分类为 $\bot$。
*证明要点*：① `relax:206-214` 只对 `SOFT && approved` 动身，其余原样返回；
② `positionOfSource:150-152` 先查 env 集合并强制返回 `BOTTOM`，再查 `DECLARED_POSITIONS`，
env 无法产生「降级」路径；③ `position:180-182` 在 `approvable` 判定**之前**查红线源。$\blacksquare$
*数学定性*：②是可行性的**严格单调收紧**，恒安全——它收的是 feasibility 的方向，
与 §7.2 的 `tighten` 收 permission 的方向正好互为对偶。

**命题 012.19（活性 $A(s)\neq\varnothing$）.** `ensureLiveness(∅)` 返回非空的逃生地板
$\{$`ask_user`, `askuserquestion`, `abort`$\}$（env `KHY_LIVENESS_FALLBACK` 可扩）；
非空输入原样返回（零行为变化）。
*证明要点*：`ensureLiveness:303-309`；`feasibleUnderPolicy:320-325` 对地板动作压制
一切 block reason。$\blacksquare$

**测试锚点.** `core/runtime/node/backend/tests/services/constraintLattice.test.js`（**已核实存在**，
`describe('partial order ⊥ ⊏ SOFT ⊏ ⊤')` 下逐条断言反身/反对称/传递/链形/join-meet；
`red-line irreducibility` 下断言 `relax(⊥,true)=⊥`、`canRelax` 仅 SOFT 为真、
误设 approvable 仍分类 $\bot$；`soft relaxation` 下断言 `relax(SOFT,true)=⊤`、
单调、幂等、`relax(⊤)=⊤`、未知元素 fail-closed 到 $\bot$；`liveness` 下 6 条）。
另有 `tests/services/constraintLatticeStrategyDuality.test.js` 机械断言与
`metaplan/constraintStrategy.js` 的**序对偶**（feasibility 是 lock-magnitude 的逆），
`toStrategy/fromStrategy` 是双射，STRATEGIES 序 `Prompt_Soft ⊏ Code_Hard ⊏ System_Block`。

### 7.2 权限裁决的 join

**定义.** `STRATEGIES` 全序 $\texttt{auto}<\texttt{confirm}<\texttt{deny}$：

$$
\mathrm{tighten}(b,p) = \begin{cases}
b & p\notin\text{STRATEGIES}\ (\text{不表态})\\
\arg\max_{\text{序}}(b,p) & \text{否则}
\end{cases}
$$

**命题 012.20（`tighten` 是全序上的 join）.** 交换、幂等，且对基线与提议都单调
（任一侧变严，结果不变严）。*证明要点*：`hookContribSeams.js:60-70` 取 `indexOf` 更大者；
两侧相等或提议不在序内时返回基线。$\blacksquare$
*KNOWN-DEFECT（测试自登记）*：**基线**裁决不被格认识时 `tighten` 反向放松——
`tighten('Deny','auto')==='auto'`（大写 D 被降到 auto）。测试
`hookContribSeams.test.js:127-136` 逐条钉住这个现状。它直接削弱本条不变式的判据正确性，
见 §10。

**测试锚点.** `domain/extensions/hooks/hookContribSeams.test.js:102-111` 逐条断言
`tighten('auto','confirm')='confirm'`、`('confirm','auto')='confirm'`、`('auto','deny')='deny'`、
`('deny','auto')='deny'`、`('confirm','deny')='deny'`、`('deny','confirm')='deny'`，
并在三个策略上断言幂等 `tighten(s,s)===s`、`tighten(s,undefined)===s`；
`:115-124` 断言未知提议（null/空串/数字/对象/原型键/大小写）全部回落基线。

### 7.3 有界清理：合法域、fail-closed 与 TOCTOU

**定义（候选合法域，六个合取支）.** 由 `scanner.js:139-214` 的早退链逐一读出：

$$
\mathrm{eligible}(c)\iff \exists(c)\ \wedge\ \neg\mathrm{protected}(c)\ \wedge\ \neg\mathrm{userData}(c)\ \wedge\ \neg\mathrm{live}(c)\ \wedge\ \mathrm{fileCount}(c)>0\ \wedge\ \neg\mathrm{tooNew}(c)
$$

其中
$\mathrm{live}\iff \mathrm{newestMtime}>0\ \wedge\ \mathrm{now}-\mathrm{newestMtime}<\texttt{keepRecentHours}\cdot3600\,\text{ms}$
（`:197`，默认 2h）；
$\mathrm{tooNew}\iff \mathrm{newestMtime}>0\ \wedge\ \mathrm{now}-\mathrm{newestMtime}<\mathrm{ageMs}\ \wedge\ \mathrm{category}=\texttt{SYSTEM\_TEMP}$
（`:203-207`，`ageHours` 默认 24h、逐条目可覆写）。
*锚点*：$\exists$ 在 `:167-171`、protected 在 `:174-181`、userData 在 `:184-190`、
live 在 `:197-200`、fileCount 在 `:201-202`、tooNew 在 `:203-209`、`eligible=true` 在 `:211`。
*旧版抄错处（§10 第四档 #12）*：原文标题写「四条件合取」而公式列了 5 个合取支，且用
`$\exists$` 这个无变量无体的量词符号充当谓词。代码链实为 **6 支**（多出 `fileCount>0`
与 SYSTEM_TEMP 的 `ageHours` 门）；`scanner.js:14` 的文件头注释只列四项，也漏了这两条——
以代码链为准，不以注释为准。

**定义（盘根/过浅判据）.**

$$
\mathrm{isDriveOrRoot}(n)\iff
\underbrace{\pi(n).\mathrm{root}=n}_{\text{:56 第一支}}\ \vee\
\underbrace{\big(\pi(n).\mathrm{dir}=\pi(n).\mathrm{root}\ \wedge\ \pi(n).\mathrm{base}=\texttt{""}\big)}_{\text{:56 第二支}}\ \vee\
\underbrace{n=\texttt{"/"}}_{\text{:59}}\ \vee\
\underbrace{\#\mathrm{segs}(n)<\texttt{minPathSegments}=2}_{\text{:65-67}}
$$

其中 $\pi=\texttt{path.parse}$、$n=\texttt{path.resolve}(p)$（`_norm`，`:23-30`）、
$\mathrm{segs}(n)=n.\mathrm{slice}(\pi(n).\mathrm{root.length}).\mathrm{split}(/[\\/]+/).\mathrm{filter}(\mathrm{truthy})$（`:63-64`）。
*旧版抄错处（§10 第四档 #13）*：原文把第二支的主语抄成 `n`，而 `protectedGuard.js:56`
写的是 `parsed.dir`。按 `n` 抄会让该支被第一支完全吸收
（$\mathrm{dir}=\mathrm{root}\wedge\mathrm{base}=\texttt{""}\Rightarrow n=\mathrm{root}$），
公式退化为两支。`:59` 的 `n === '/'` 在 POSIX 上被第一支覆盖，但代码里是独立分支。
另：`_isDriveOrRoot(p, deps)` 收 `deps` 却全程未用（死参数）。

**命题 012.21（删除方向 fail-closed）.** `inspect` 的任何异常路径（含空路径、非法类型、
`..` 回溯、盘根/过浅、落在受保护根内、恰等于受保护根本身）一律返回 `protected:true`；
与普通校验的 fail-open 相反。
*证明要点*：`protectedGuard.js:114-148` 的每个否决分支都 `return { protected: true, ... }`，
外层 `catch` 亦同；三类否决是「精确等于受保护根」「落在包含式受保护根内」「回溯/过浅」。$\blacksquare$
*理由*：删错的代价不可逆——这是把 $\lambda_\text{irrev}\cdot\mathrm{Irrev}$ 直接编码成默认值。

**命题 012.22（执行前 TOCTOU 复检）.** `assertSafeToDelete` 在删除最后一刻重跑
`inspect` 与 `userDataSignals`；任一次否决即抛错终止。
*证明要点*：`protectedGuard.js:196-199` 起，`verdict.protected` 立即 `throw`。$\blacksquare$
*意义*：扫描与执行之间有窗口，窗口内的状态变化只能靠执行前复检兜住。

**命题 012.23（`includeIds` 是 `includeReview` 的替代通道，不是其子集）.** 设候选 $c$
已过 `categories` 过滤且 $\mathrm{eligible}(c)$，$I=\texttt{includeIds}$。则

$$
\mathrm{selected}\ni c \iff \neg\mathrm{REVIEW}(c)\ \vee\ \mathrm{includeReview}\ \vee\ c.\mathrm{id}\in I,
\qquad
\mathrm{review}\ni c \iff \mathrm{REVIEW}(c)\wedge\neg\big(\mathrm{includeReview}\vee c.\mathrm{id}\in I\big)
$$

即 review 类候选有**两条互相独立的放行通道**：`includeReview`（全部一起放行，
含回收站这类不可逆项）与 `includeIds`（只点名，回收站仍留 review 列）。
*证明要点*：`planner.js:53` 的单一表达式
`if (c.safety === catalog.REVIEW && !includeReview && !(idFilter && idFilter.has(c.id)))`
把候选分去 `review`，否则 `:56 selected.push(c)`；`:30-33` 的注释明写两者是
「全部放行」与「只点名」的分工。$\blacksquare$
*原命题被驳回（§10 第四档 #6）*：原文写「`includeIds ⊆ includeReview 的结果`」，被
`:53` 直接反驳——`includeReview===false` 时 `idFilter.has(c.id)` 为真同样落到 `selected`。
*测试锚点*：`planner.test.js:67-71`（`includeIds:['a']` ⇒ selected=`['a','b','e']`、
review=`['f']`，**此时 `includeReview` 为 false**——这正是 includeIds 独立通道的直接证据）；
`:73-77`（白名单外的 id 不改变分档）。「外部 id 无效」的正确读法是：点名一个不在候选集里的
id 不产生任何候选；它对**本已 selected 的 safe 候选**无效，对 review 候选才生效。

**命题 012.24（恰好一次重试）.** 对每个 $(\mathrm{sessionId},\mathrm{depId})$ 至多一次
安装尝试；`retry` 只在安装后校验通过时调用一次。
*证明要点*：`healingLoop.js` 的 `createSession()` 返回 `{ attempted: Set, alwaysAllow: Set }`；
`:168` 命中即返回 `alreadyAttempted`；`:214` 才 `attempted.add`。`discuss` 分支
**刻意不标 attempted**——用户只是把决策权交回对话，不在讨论中擅自安装。$\blacksquare$

**命题 012.25（重复文件组的可回收冗余是边际坍缩收益）.**

$$
\mathrm{wastedBytes}(g) = \mathrm{sizeBytes}(g)\cdot\max(0,\ |g.\mathrm{files}|-1)
$$

*证明要点*：`diskAnalyze/index.js:162`；分组键是复合键
$\texttt{sizeBytes}:\texttt{sha1}$（`walker.js::hashDuplicates`，`:207`），成组条件 $|files|\ge 2$（`:217`）。$\blacksquare$
*读法*：这是「把 $n$ 份相同内容坍缩到 1 份」的边际收益，不是可释放的磁盘总量
（硬链/写时复制下两者不同）。

**测试锚点.** `domain/backup/diskCleanup/planner.test.js`：默认三档分区
（selected/review/skipped 的 id 序列逐条断言）；`totals` 汇总数字与人类可读串逐字节一致；
`byCategory`/`byDrive` 按 selected 聚合且 `sizeBytes` 缺失记 0；`includeReview` 全放行；
`includeIds` 白名单点名（外 id 无效）；`categories` 过滤在分档之前执行。
`domain/backup/diskAnalyze/walker.test.js` 与 `index.test.js` 在磁盘上（本轮未逐条读断言）。
`domain/network/dependency/healingLoop.test.js` 在磁盘上（本轮未逐条读断言）。
⚠ **`scanner.js`、`protectedGuard.js`、`executor.js` 全无测试**，
`junkCatalog.js` 亦无测试（该目录只有 `planner.test.js`）——fail-closed 这条最危险的
不变量（命题 012.21）零测试兜底。

**接入点.** `domain/backup/diskCleanup/planner.js`（`buildPlan`）、`scanner.js`
（`scan` / `scanEntry` / `measure` / `driveOf` / `resolveEntryPaths`；
`measure` 用 `lstat` 不跟随符号链接）、`protectedGuard.js`（`inspect` /
`assertSafeToDelete` / `userDataSignals` / `_isWithin` / `_isDriveOrRoot`）、
`junkCatalog.js`（`thresholds` / `CATEGORY` / `ENTRIES` /
`PROTECTED_CONTAINMENT_RESOLVERS` / `USER_DATA_SIGNALS`）、
`domain/backup/diskAnalyze/walker.js`、`domain/backup/diskAnalyze/index.js`（`analyze` /
`DEFAULT_TOP=20`）、`byteFormat.js::humanBytes`。

**命题 012.26（Top-N 截断的有界选择）.** $\mathrm{top}=\min(1000,\lfloor \mathrm{opts.top}\rfloor)$，
默认 20。*证明要点*：`diskAnalyze/index.js:97-98` 的三元表达式。$\blacksquare$

**命题 012.27（人类可读量化器的进位判据用取整值）.** `humanBytes` 的循环条件是
$\mathrm{round}(v)\ge 1024\ \wedge\ i<4$；$v\ge 100\ \vee\ i=0$ 时取整，否则保 1 位小数。
*证明要点*：`byteFormat.js::humanBytes`（44 行，`:37-42` 的进位与精度分支）。$\blacksquare$
*建模价值*：它让「进位判据」与「显示精度」解耦——否则 1023.6 会显示成 1024 B 却不进位。

---

## 8. 诚实截断：三重上限与墙钟预算

**定义.** 遍历器带三个独立上限，任一触发即置 `truncated: true` 并写 `reason`
（`walker.js:84` 初始化为 `{ truncated: false, reason: '' }`）：

- **条目上限** $N_\text{max}$：`walker.js:46-62`。**两级收敛，clamp 只覆盖其中一级**：
  flagRegistry 分支（`:50-53`）对任意有限正值**原样返回、不夹紧**；
  只有 env 直读的兜底分支（`:57-61`）才做
  $\mathrm{clamp}(\cdot,1000,5\,000{,}000)$；都不可用则默认 $200\,000$。
- **墙钟预算** $T_\text{walk}$：`_walkBudget.js:56-72`，同构——flagRegistry 分支（`:60-63`）
  原样返回，兜底分支（`:67-71`）$\mathrm{clamp}(\cdot,250,600\,000)$，默认 $8000\,\text{ms}$。
- **外加**：显式栈（防爆栈，`walker.js:100-105`）与 `SKIP_DIRS`（**15 项**，`walker.js:24-40`：
  `$recycle.bin` / `system volume information` / `windows` / `winsxs` / `.git` / `.svn` /
  `.hg` / `node_modules` / `.cache` / `__pycache__` / `proc` / `sys` / `dev` / `.trash` /
  `.trash-1000`）。

⚠ 「clamp」**不是**这两个旋钮的全程不变式，只是 env 兜底路径的性质：经 flagRegistry 拿到的
值不被夹紧（§10 第四档 #14、第二档 #16）。

**命题 012.28（截断必诚实）.** 只要任一路上限触发，返回值必含 `truncated:true` 与非空
`reason`；不存在「静默返回部分结果」的路径。
*证明要点*：`walker.js:108-114` 与 `:127-128` 在每一处提前 `return` 前都先置标志；
`walk` 的返回结构在 `:84` 初始化。$\blacksquare$
*这是本域唯一一条「关于报告本身」的性质*：预检可以假阴性（漏报重复），但**不许假装看全了**。

**命题 012.29（门控关时返回 null 哨兵，调用方逐字节回退）.**
`createWalkDeadline` 在 `KHY_FS_WALK_BUDGET` 关时返回 `null`，调用方据此走无预算的
今日路径；预算构造本身失败也返 `null`（fail-soft，绝不拖垮 walk）。
*证明要点*：`src/tools/_walkBudget.js:84-86` 与 `:102-104`。$\blacksquare$
*意义*：这是一条**可撤销的改进**——关掉门控，行为逐字节回退，不留下半套预算逻辑。

**命题 012.30（墙钟预算约束的是迭代次数，不是返回时刻）.** `exceeded()` 是
`clock() >= startedAt + budgetMs` 的纯比较（`_walkBudget.js:94-99`），只在**两次系统调用
之间**被检查（`walker.js:113-117` 的循环顶部与 `:127-131` 的条目循环顶部）。故：

- 若每次 `readdirSync`/`lstatSync` 的耗时都有上界 $\sigma$，则 walk 的返回时刻
  $\le T_\text{walk}+\sigma$；
- $\sigma$ 是 **I/O 属性**，不是树属性。同步 `readdirSync` 在单个调用上阻塞时
  （Windows OneDrive 占位文件 / reparse point / 网络盘）会冻结整个 Node 事件循环，
  `exceeded()` 无从触发——`_walkBudget.js:39-44` 的模块头自述了这一点，本文接入点段落亦复述。

故「只要时钟推进，walk 必在 $T_\text{walk}$ 内返回」「与 I-O 速度解耦」为**假**，已驳回。
*证明要点为什么推不出那个结论*：`exceeded()` 不读任何树属性，只证明「不会因树大而无限
迭代」；单次 syscall 的时长不进判据，故推不出返回时间的上界——证明与结论之间是偷换。
真正把 I/O 与事件循环解耦的是异步门控 `KHY_FS_WALK_ASYNC`（`:51-53`，默认 on）：
改用 `fs.promises.readdir/stat` 走 libuv 线程池后，`exceeded()` 之外的全部既有
超时/中断机制恢复生效。见 §10 第四档 #7 与第二档 #15。

*为什么不用链接判定*：POSIX symlink 经 `Dirent.isDirectory()` 已判非目录、原 walk 本就不下钻；
Windows junction 被当普通目录（`isSymbolicLink` 为假），靠 Dirent 无法可靠识别。
与其加一层既冗余（POSIX）又无效（Windows junction）的判定，不如用墙钟统一兜住
「因树大/环深而无限迭代」这一条路径——注意这只是三条失效路径中的一条。

**测试锚点.** `core/runtime/node/backend/tests/tools/_walkBudget.test.js`（在磁盘上，
本轮未逐条读断言）；`domain/backup/diskAnalyze/walker.test.js`、`index.test.js`（同上）。

**接入点.** `core/runtime/node/backend/src/tools/_walkBudget.js`（`createWalkDeadline` /
`resolveWalkBudgetMs` / `isWalkBudgetEnabled` / `isWalkAsyncEnabled`）；
`domain/backup/diskAnalyze/walker.js`（`walk` / `hashDuplicates` / `_resolveMaxEntries`）。

---

## 9. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\cdot\Delta t+\lambda_\text{tok}\cdot\Delta\mathrm{tok}
+\lambda_{\$}\cdot\Delta\$+\lambda_\text{risk}\cdot\mathrm{Risk}
+\lambda_\text{irrev}\cdot\mathrm{Irrev},\qquad \Phi(s_T)=\text{终端势}
$$

### 9.1 本域的哪些局部度量是 $J$ 的分量

| $J$ 分量 | 本域载体 | 说明 |
|---|---|---|
| $\Delta t$ | `_walkBudget.js::resolveWalkBudgetMs`（默认 8000 ms）、`diskAnalyze` 墙钟上限 | 本域几乎全部的「时间」就是一个**上界**：它不最小化 $\Delta t$，它保证 $\Delta t$ 在「迭代次数」意义上有界，从而让「因树大而假死」不可能。注意它**不**覆盖单次 I/O 慢（命题 012.30） |
| $\Delta \$ | `check-repo-size.js` 的 `projectBytes` / `bundleBytes` / `devBytes` / `dependencyBytes` / `dataHomeBytes`；`diskAnalyze` 的 `wastedBytes` | 磁盘代价是本域最直接的 $J$ 分量。注意它有两种口径：**可复现的确定性字节**（bundle 登记副本、依赖包数）与**平台相关的随机字节**（node_modules 总字节） |
| $\mathrm{Irrev}$ | `protectedGuard.js::inspect` / `assertSafeToDelete` | 删除不可逆 ⇒ 默认值取「拒删」。这是 $\lambda_\text{irrev}\cdot\mathrm{Irrev}$ 在本域最纯粹的落地：**把不可逆性编码成偏序的默认方向**，而不是编码成一个代价数字 |
| $\mathrm{Risk}$ | `hookContribSeams.js::tighten`、`constraintLattice.js::relax` / `position` | 红线是风险的饱和点（再涨也不改变判决），故用格而非标量 |
| $\lambda_\text{human}$ | `constraintLattice.js::relax(SOFT, approved)` | 注释明写「guardApproval is the relaxation operator λ that lifts SOFT → ⊤ at cost $\lambda_\text{human}$ folded into $g$」。本域的人审成本 = 棘轮 `exceptions`（带 `by` 日期）+ 可批准 block 的一次按键 |

### 9.2 哪些是约束（进 $A(s)$，不进 $g$）

盒 $\mathcal B$ 的全部成员都是**可行性约束**，不是代价：

- `projectCeilingBytes`（1 GiB）、`bundleCeilingBytes`（120 MiB）——对应 CB-SSP 的 $r_T\preceq R_\text{max}$，是资源向量的终态上界；
- `residueCount = 0`、`bundleCopiesBudget = 0`——绝对禁止集；
- `check-file-ratchet.js` 的 `caps` 与 `godFileLoc()`——**只对「新增」这一类动作**的前置条件：`caps` 仅在 `isAdded` 分支被读（`check-file-ratchet.js:294` 与 `:304`），而 `isAdded` 实为 `before === null`（`main:361`），即 base 里不存在的路径；M/R 文件走纯差分（`:298`、`:308`），`caps` 对已存在文件的写入**零约束**。故 caps 不是对所有写入手递的前置条件，而是「投影到盒 $\prod_m[0,c_m]$ 外即拒」的**准入判据**（旧版把它普遍化了，§10 第四档 #10）；
- `KHY_LATTICE_REDLINE_SOURCES`——**只能收紧** $A(s)$，与 $\Pi_{\mathcal C}$ 同向。

**为什么这些不该折进 $J$**：折进去就变成「贵但可做」，而它们的语义是「不可做」。
把它们留在约束侧，$A(s)$ 才能保持「非空且不含自毁动作」——即命题 012.19 的活性。

### 9.3 哪些是终势 $\Phi$

$\Phi$ 在本域的载体是**基线 $B$ 与三道判据的合成**：

$$
\Phi(s_T)\;=\;\underbrace{\big|\mathcal N(s_T,B)\big|}_{\text{承认完备 (B1)}}
\;+\;\underbrace{\sum_{m\in\mathcal M}\big[\partial^{+}_m(s_T)>0\big]\cdot M}_{\text{单侧差分 (A1)}}
\;+\;\underbrace{\sum_{p\in\mathcal P}\big[\mathrm{over}_p(s_T)\big]\cdot M}_{\text{盒约束 (A3)}}
$$

其中 $\mathrm{over}_p$ 就是 §4 的三态判据，$M$ 是大于任何可能违规条数的大常数
（即按字典序：先看有没有盒外/超限，再看有没有差分增长）。

**补上第三项是必须的（旧版缺盒约束，§10 第四档 #8）.** 只含前两项的旧 $\Phi$ 与 §0 的
可行性条件**不等价**。反例：`repo-size-baseline.json:9` 的 `projectCeilingBytes=1073741824`，
若实测 `projectBytes`=2 GiB 而新增债务为 0、无增长，则旧 $\Phi=0$ 却违反 §0 (A3)
（`check-repo-size.js:643` 的 hard 判据 `actual > base`）。`residueCount=0`、
`bundleCopiesBudget=0`、`bundleCeilingBytes=125829120`、`productPathSizes` 的 17 条逐路径线
全部在旧 $\Phi$ 之外，「恰好等价」不成立。补项后：

$$
\Phi(s_T)=0 \iff
\begin{array}{l}
\texttt{check-repo-size.js}\ \text{无 findings}\ \wedge\\
\texttt{check-file-ratchet.js}\ \text{无 error}\ \wedge\\
\texttt{archDebtScan.js}\ \text{无新增 / 无增长}
\end{array}
\iff \texttt{Verify}(s_T)=\text{PASS}
$$

即 $\Phi$ 就是本域的验收包：$\Phi=0$ 是全部判据的合取，不是其中一部分。

**「梯度方向」一说的撤回.** $\Phi$ 是定义在**离散条目集上的整数计数泛函**，
没有微分结构，「梯度」无可定义对象。`archDebtScan.js::scanGodReport`（`:363-411`）提供的是
$\Phi$ 第三项的**下降方向提示**：按 `overBy` 降序（`:410`）给出一张离散优先级待办表
（`overBy` / `suggestedFiles` / `topLevelFns` / `classes` / `exports` / `sectionBanners`，
纯读取、零副作用）。这是**排序**，不是梯度。

**一句话收束**：本域不优化 $J$，它**守卫** $J$——用单侧差分保证 $\partial^{+}J\le 0$，
用盒约束保证 $J$ 不出 $R_\text{max}$，用 fail-closed 保证 $\lambda_\text{irrev}\cdot\mathrm{Irrev}$
这一项永远不会因为一次误判而变成无穷大。

---

## 10. 未建模项与缺口台账

### 第一档：已实现且有性质证明

| # | 性质 | 证明 | 测试 |
|---|---|---|---|
| 1 | $\Delta>0$ 即违规、按 $\Delta$ 降序；持平放行；缺 `loc` 诚实跳过 | §2 命题 012.4 | `tests/core/scripts/archDebtScan.test.js:244-301` |
| 2 | 逐文件 HARD 指标单侧差分 | §2 命题 012.1–012.3 | **无测试**（见第二档 #1） |
| 3 | $\mathcal N$ 对 $B$ 反变；降债不被惩罚（对单一最优匹配） | §3 命题 012.5–012.6 | `archDebtScan.test.js` + `cycleDrift.test.js` |
| 4 | 三态盒与 report 退化 | §4 命题 012.7 | `check-repo-size.test.js` #⑦ |
| 5 | 项目体积四子树不相交 | §4 命题 012.8 | 无直接测试（结构性质） |
| 6 | 未登记副本 $=0$ ⟹ 全副本完备 | §4 命题 012.9 | `check-repo-size.test.js` #①② |
| 7 | `--update` 保守（不碰天花板、只降不升、不收编新副本）——**仅覆盖 ①②③，残留两条线除外** | §4 命题 012.10 | `check-repo-size.test.js` #④⑤ |
| 8 | 父子扣减可加守恒（守恒量是子树根的字节） | §5 命题 012.11 | 无直接测试 |
| 9 | 三元素格四律 + 红线不动点 + 红线源只增 + 活性 | §7.1 命题 012.17–012.19 | `tests/services/constraintLattice.test.js`（**已核实存在**） |
| 10 | `tighten` 是 join | §7.2 命题 012.20 | `hookContribSeams.test.js:102-111` |
| 11 | god-file 严格大于 + 三信号强度序（过阈信号的上确界） | §6 命题 012.13–012.15 | `godFile.test.js`（阈值部分）、`thresholds.test.js` |
| 12 | 墙钟预算约束迭代次数；门控关返 null 哨兵 | §8 命题 012.29–012.30 | `tests/tools/_walkBudget.test.js` |
| 13 | 恰好一次安装尝试 | §7.3 命题 012.24 | `healingLoop.test.js` |
| 14 | 逐路径三态覆盖 + 父子扣减守恒 | §5 命题 012.11–012.12 | 无直接测试 |

### 第二档：已实现但性质未证明（或判据有缺陷）

1. **`core/scripts/ci/check-file-ratchet.js` 全仓无测试文件。** 全量 Glob `core/scripts/tests/`（110 个
   `*.test.js`）无 `check-file-ratchet.test.js`。本域数学含量最高的单侧差分算子零兜底，
   `evaluateFile` / `computeMetrics` / `analyzeStructure` / `computeDup` / `isExcepted`
   虽已导出备测，无人调用。
2. **`stripLineComment` 对 CRLF 失效，直接打击命题 012.1 的判据正确性。**
   `check-file-ratchet.js:161-163` 用 `line.replace(/\/\/.*$/, '')`：JS 的 `.` 不匹配 `\r`，
   无 `m` 标志时 `$` 只在输入末尾匹配，而 `countConsole` 按 `split('\n')` 切行使每行带尾
   `\r` ⇒ CRLF 行的 `//` 注释**剥不掉**，注释里写 `console.` 会真被计入 `consoleCount`。
   本仓工作树是 CRLF+BOM，故单侧差分棘轮在真实工作树上会产生假回归。
   *状态*：基于 JS 正则语义与代码文本的推断，本轮未跑 fixture 实证（只读禁令）。
3. **环维度的 `added` 按「单一最优匹配」算，与数学判据有可构造的背离（命题 012.6）。**
   `analyzeCycleDrift:920-928` 只保留重叠最大的**一个**基线环，`:942-943` 只对它的
   `members` 求差。两个不同基线环的成员合并成的新环会被判 `added>0` 而拦下，
   尽管其成员全部来自已承认债务（反例见 §3 命题 012.6）。数学上正确的判据是
   $\mathrm{added}=c.\mathrm{members}\setminus\bigcup_b b.\mathrm{members}$；
   **本轮不改代码，只登记差异**。
4. **残留个数两条线没有棘轮不变式（命题 012.10④）。** `check-repo-size.js:809-810`
   对 `residueCount` / `residueCountIsland` 无条件覆写，且两条都是 `hard` 模式
   （`repo-size-baseline.json:51-52`），其中 `residueCount` 预算值为 0（`:10`）。
   一次例行 `--update` 可把一条预算 0 的硬门抬到任意实测值；`check-repo-size.test.js:215`
   自己断言基线被写成 2。*提案*：给这两条加「只降不升」的写入门（与 `productPathSizes`
   同构），否则 `--update` 的「保守扩张」叙事对它们不成立。
5. **`size-residue-island` 已从棘轮变成绝对禁止（2026-11-28 基线）。**
   `repo-size-baseline.json:11` 现值 0 + `lineModes` hard ⇒ 实测非 0 即红，
   没有自动下调机制（明确的设计取舍：自动下调等于自动解除武装）。
   **本条同时撤回旧版的一处失真**：旧版写「基线现值 124 时恒绿……没有自动下调机制」，
   而 124 只是 `$comment` 的历史记录，基线现值已是 0——手工下调已经发生。
   当前形态恰是代码注释警告的「hard + 预算 0」（`check-repo-size.js:645-647`），
   它成立的前提是实测确已归零。
6. **`domain/project/projectHygiene/duplicateModule.js` 与 `symbols.js` 均无测试。**
   0.6 / 0.82 两个阈值、Jaccard 与符号重叠率的实现处，零测试钉住判定行为。
7. **`domain/backup/diskCleanup/` 下只有 `planner.test.js`。** `scanner.js`、
   `protectedGuard.js`、`executor.js`、`junkCatalog.js` 全无测试——
   **fail-closed（命题 012.21）这条最危险的不变量没有测试**。
8. **KNOWN-DEFECT（测试自登记）**：`thresholds.js` 的 `intEnv` 用 `parseInt` 静默截断——
   浮点 3.7 变 3、尾随垃圾 `"12abc"` 变 12。`thresholds.test.js:54` 自己命名为
   KNOWN-DEFECT 并断言现状。后果：**阈值可以被 `"3.9"` 这类 env 值悄悄改写**。
9. **KNOWN-DEFECT（测试自登记）**：`godFile.js::countLines` 的 falsy 早退把合法的数字 `0`
   当空内容返回 0（`godFile.test.js:48-51`）；`threshold=0` 与非整数 threshold 被静默
   回落到默认 2500（`:164-167`）——「阈值不可设为 0」没有报错，是静默的。
10. **KNOWN-DEFECT（测试自登记）**：`hookContribSeams.js:67-69` —— **基线**裁决不被格
    认识时 `tighten` 反向放松（`tighten('Deny','auto')==='auto'`）。命题 012.20 的
    「只能更严」在基线侧不成立。`hookContribSeams.test.js:127-136` 钉住现状。
11. **`size-workdir` 走 `lineModes='report'`，永不进 findings。** 3.5 GB 的工作目录总量
    没有任何一道门在拦。注释自述「先观察、暂不拦」。
12. **口径分裂未显式声明**：依赖体积把包数与字节裂成两种判据（`dependency-size-baseline.json`
    注释：「包数 = 硬预算，字节 = 报告」），理由是锁文件可复现而 node_modules 字节随平台变。
    数学上这是「确定性度量 vs 随机度量」，**代码里没有显式声明**，读者容易误以为字节侧
    也有一致性保证。
13. **集合差随 base 漂移**：`listChangedFiles` 用 `base...HEAD` 三点差分，失败退 `--cached`、
    再退 `HEAD`（`check-file-ratchet.js:145-158`）。`LOCAL_BASE_CANDIDATES` 三条候选 +
    `@{upstream}` 动态探测 ⇒ **同一份代码在不同 clone 上会被不同的文件集检**。
14. **`countLines` 与 `archDebtScan` 的 LOC 口径一致地不识别 CRLF**：两处都用
    `split('\n').length`，`'x\r\ny'` 记为 2 行。注释声称「matches archDebtScan's
    `split('\n').length`」——一致，但一致地错：本仓工作树是 CRLF+BOM，LOC 口径与 git
    看到的行数不是一回事。
15. **墙钟预算不覆盖单次 I/O（命题 012.30）。** `exceeded()` 只在系统调用之间检查，
    同步 `readdirSync` 单次阻塞可任意长（`_walkBudget.js:39-44` 自述冻结事件循环）。
    缓解是 `KHY_FS_WALK_ASYNC`（默认 on，改用 `fs.promises` 走 libuv 线程池），
    但「缓解」不等于「有上界」——本轮未测单次 syscall 的实际时长分布，
    故不给这条写命题。
16. **两个遍历旋钮的 clamp 只覆盖兜底分支。** flagRegistry 分支（`walker.js:50-53`、
    `_walkBudget.js:60-63`）对任意有限正值原样返回，故 env/flag 可以把 $N_\text{max}$
    或 $T_\text{walk}$ 设成 $10^{12}$ 而不被夹紧。「clamp 是不变式」的旧叙述已撤回。

### 第三档：仅是提案（**禁止当成事实**）

1. **`docsFreshness` 没有任何数值衰变。** `docsFreshnessRunner.js:14-16` 注释明写
   「**warn-only** —— 默认只报不写、不阻断」；实现是 warn-only 的集合匹配
   （变更源码 → `buildDocPathIndex` 派生映射 → `matchStaleSuspects`），
   **没有天数阈值、没有衰变曲线、没有打分**，`MAX_DOC_BYTES=512*1024` 只是读取上限。
   ⚠ **任务假设里的「增长率的微分方程模型」在本域不存在**，不得写成本文的模型。
   五个测试文件（`docsFreshnessRunner` / `docMarkerSync` / `docPathIndex` /
   `docProductPlan` / `docSuggestDraft`）在磁盘上，但它们证明的是 warn-only 的集合匹配，
   不是衰变动力学。
2. **`[DESIGN-LAY-005]` 的「`check-repo-layout.js --promote / --update-baseline` 的八条
   warning 规则超基线自动升 error」** 本轮未在代码里亲自确认（未读
   `core/scripts/ci/check-repo-layout.js`），故不进入本文任何命题。
3. **`executor.js` 拿 `selected` 执行且执行前每项再过一次否决** 这条只从 `planner.js` /
   `scanner.js` 的注释与 `assertSafeToDelete` 的签名**推断**，未确认 `executor` 真的
   每次都调 `assertSafeToDelete`（该文件 **192 行**本轮未读）。命题 012.22 因此只覆盖
   `assertSafeToDelete` 自身，不覆盖调用频度。
4. **`junkCatalog.js` 的 `ENTRIES` 表逐条 `ageHours` 覆盖值、
   `PROTECTED_CONTAINMENT_RESOLVERS` / `PROTECTED_EXACT_RESOLVERS` / `USER_DATA_SIGNALS`
   的具体成员**未逐个读，本文只用其 `thresholds` 段（已核实）。
   实测数字：`junkCatalog.js` 共 **455 行**，`const ENTRIES = [` 起于 `:106`，
   条目对象起始行为 108/124/142/158/168/179/189/203/216/234/246/263/281/296/309/319/331/341，
   共 **18 条**（旧版写「434 行、~30 条目」，两个数字都错；`USER_DATA_SIGNALS` 之后
   还有导出段，文件到 `:455` 才结束）。
5. **`textAddress.js`（275 行）本轮未读**，只从清单与 `fileFormatDetector` 的 re-export
   确认其存在。`fileFormatDetector.js` 的 `confidence` 是**三值枚举**
   `'magic'|'extension'|'unknown'`，**不是数值分**——不要把它建模成 $[0,1]$ 上的置信度。
6. **`check-frontend-size.js` 的判定主体未读**，前端体积的容差语义（「只对
   `appAssetsBytes` 施加容差」）来自注释而非代码确认，不进命题。
7. **本轮未运行任何脚本、未跑测试**（只读禁令）。所有测试条目均为「文件在磁盘上 + 我读到
   的断言文本」，**不等于「测试此刻通过」**。

### 第四档：本轮被驳回的叙述（**不许再写**）

| # | 被驳回的叙述 | 驳回理由（可复现的锚点） |
|---|---|---|
| 1 | 「更新律是双单调的……两条单调性夹住一个不动点——这就是防劣化」 | 不存在收缩映射：$B$ 只在人显式 `--update` 时变（`check-repo-size.js:822-824`），闸门不对 $x$ 做任何收缩（`check-file-ratchet.js:298`、`archDebtScan.js:322` 各只做一次比较）。按字面求 $\partial^{+}=0\wedge\mathcal N=\varnothing$ 的解是「债务全部被承认」的**解除武装态**，与防劣化方向相反 |
| 2 | §0 框式让同一个 $x^{\*}$ 既是 $\mathbb N^k$ 向量（做 $x^*-x^*_B$）又是 item 集合（$\{c\in x^*\}$） | 两类载体不同构：`computeMetrics`（`:258-269`）返回 7 个数值指标；`diffNew`（`archDebtScan.js:854-857`）作用于 `godFiles/cycles/layering` 条目数组。且 $x^*_B$ 在旧版 §0 未定义 |
| 3 | 命题 012.4 旧版：「$\forall p:\partial^{+}_p\le0$ 是存量债务单调不增的逐点充要条件」 | 按 §1 定义，$\partial^{+}_p\le0$ 与「$x_p$ 不比基线大」是同一句话；证明要点只是换述结论，循环论证、零信息量（判据本体见 `archDebtScan.js:322`，与左边逐字同义） |
| 4 | 命题 012.11 旧版右边：$\sum_{s\preceq r}u(s)=\mathrm{bytes}(r_\text{leaf})$ | 守恒量是子树**根**的字节。反例 $a=100,b=40,c=10$：和为 100 而 $\mathrm{bytes}(c)=10$（实现见 `check-repo-size.js:469-477`，`total` 对全部 items 求和） |
| 5 | 命题 012.14 旧版：「`best` 是三信号的全序上确界」 | `:133`/`:147` 都有阈值门（0.6/0.82），低于门的信号不进 `best`；$\sigma_1$ 在 `:124` 直接 `return` 从不参与 best 比较；`best` 实为「过阈信号的上确界」。另有 `:145` 的 `newTokens.size>=8` 门未建模 |
| 6 | 命题 012.23 旧版：「`includeIds ⊆ includeReview 的结果`」 | `planner.js:53`：`!includeReview && !(idFilter && idFilter.has(c.id))` 才进 review ⇒ includeIds 是 includeReview 的**替代通道**，`includeReview===false` 时同样放行（`planner.test.js:67-71` 直接钉住） |
| 7 | 命题 012.30 旧版：「只要时钟推进，walk 必在 $T_\text{walk}$ 内返回」「与 I-O 速度解耦」 | `exceeded()` 只在系统调用**之间**检查，单次 `readdirSync` 阻塞可任意长（`_walkBudget.js:39-44` 自述冻结事件循环）。证明只说明判据不读树属性，推不出返回时间上界 |
| 8 | §9.3 旧版 $\Phi=|\mathcal N|+\sum[\partial^+>0]\cdot M$「恰好等价于 §0 可行性条件」；`scanGodReport` 是 $\Phi$ 的「梯度方向」 | 旧 $\Phi$ 完全不含盒约束 $\mathcal B$：`projectBytes`=2 GiB 而零新债时旧 $\Phi=0$ 却违反 `check-repo-size.js:643` 的 hard 判据；`residueCount=0`/`bundleCopiesBudget=0`/`bundleCeilingBytes`/`productPathSizes` 全在旧 $\Phi$ 之外。另：$\Phi$ 是离散集上的整数计数泛函，无微分结构，「梯度」无可定义对象 |
| 9 | 「`residueCountIsland`（124）……是上次实测钉住的棘轮起点」「基线现值 124 时恒绿」 | `repo-size-baseline.json:11` 实测为 `"residueCountIsland": 0`；124 只在该文件第 2 行 `$comment` 的历史叙述里。手工下调已发生，该线现在是 hard+0 的绝对禁止 |
| 10 | §9.2 旧版：「`caps` 与 `godFileLoc()` 是动作**前置**条件：写完不许超顶」 | `caps` 只在 `isAdded` 分支被读（`check-file-ratchet.js:294`/`:304`），`isAdded` 实为 `before===null`（`:361`）；M/R 走纯差分（`:298`/`:308`），`caps` 对已存在文件零约束 |
| 11 | §2 接入点列 `listChangedFiles` | `:422-434` 的 `module.exports` 无此项；`:145` 是内部函数 |
| 12 | §7.3 旧版「候选合法域，四条件合取」$\exists\wedge\neg\mathrm{protected}\wedge\neg\mathrm{userData}\wedge\neg\mathrm{live}\wedge\mathrm{fileCount}>0$ | 标题写「四条件」而公式列 5 支；`$\exists$` 是无变量无体的量词符号，不是谓词；代码链实为 **6 支**（另加 SYSTEM_TEMP 的 `ageHours` 门，`scanner.js:203-207`）。`scanner.js:14` 的注释也只列四项 |
| 13 | §7.3 旧版 `isDriveOrRoot` 第二支主语写成 `n` | `protectedGuard.js:56` 写的是 `parsed.dir`；按 `n` 抄会被第一支完全吸收，公式退化为两支。另漏了 `:59` 的 `n === '/'` 支 |
| 14 | 「clamp $[1000,5000000]$」「clamp $[250,600000]$」作为两个旋钮的全程不变式 | clamp 只存在于 env 直读的兜底分支（`walker.js:57-61`、`_walkBudget.js:67-71`）；flagRegistry 分支（`walker.js:50-53`、`_walkBudget.js:60-63`）是 `if (Number.isFinite(v) && v > 0) return v;`，**原样返回、不夹紧** |
| 15 | 数字类：`SKIP_DIRS`（16 项）、`junkCatalog.js`（434 行、~30 条目）、`executor.js`（174 行）、`textAddress.js`（261 行）、`.git` 跳过在 `:348` | 实测：`SKIP_DIRS` **15 项**（`walker.js:24-40`）；`junkCatalog.js` **455 行 / 18 条**；`executor.js` **192 行**；`textAddress.js` **275 行**；`.git` 的跳过在 `check-repo-size.js:351`，**:348 是 `return out;`**（readdirSync 失败分支） |
| 16 | 「基线带 BOM 必须 exit 2」「`loadBaseline` 遇 BOM 显式 `exit 2`」 | `check-repo-size.js:535` 先 `.replace(/^﻿/, '')` 剥 BOM 再 `JSON.parse`，带 BOM 正常继续；`exit 2` 只在 `:546` 的 catch（真坏 JSON）触发。`check-repo-size.test.js:233-235` 断言 BOM 时 `status===0`，`:242` 才对坏内容断言 `status===2` |

---

## 11. 零硬编码原则

所有阈值/权重/上限/容差经 **env + 命名常量默认值**，默认值与旧行为逐点等价：

| 旋钮 | 默认 | 收敛方式 |
|---|---|---|
| `KHY_PROJECT_GOD_FILE_LOC` / `KHY_ARCH_GOD_FILE_LOC` | 2500 | `thresholds.js::godFileLoc()` 三级回退；`archDebtScan.js:78` 的 `GOD_FILE_LOC` 读同一个 arch 键，**写入期守卫与 CI 扫描共用一个数** |
| `KHY_PROJECT_DUP_SYMBOL_OVERLAP` | 0.6 | `ratioEnv`，只接受 $(0,1]$ |
| `KHY_PROJECT_DUP_CONTENT_JACCARD` | 0.82 | `ratioEnv` |
| `KHY_PROJECT_DUP_MIN_SYMBOLS` | 3 | `intEnv`，只接受正整数 |
| `KHY_PROJECT_DUP_MAX_SCAN_FILES` / `_MAX_FILE_BYTES` | 400 / 512 KiB | `intEnv` |
| `KHY_PROJECT_HYGIENE` | on | `enabled()`，`off` 大小写/空格不敏感 |
| `KHY_ARCH_CHANGED_FILE_LOC` / `_WARN` | 800 / 500 | `archDebtScan.js:79-80` |
| `KHY_FS_WALK_BUDGET_MS` | 8000 ms | `resolveWalkBudgetMs`：**两级**——flagRegistry 原值 / env 兜底 clamp $[250, 600000]$ |
| `KHY_DISKANALYZE_MAX_ENTRIES` | 200000 | `walker.js::_resolveMaxEntries`：**两级**——flagRegistry 原值 / env 兜底 clamp $[1000, 5000000]$ |
| `KHY_CLEAN_KEEP_RECENT_HOURS` / `_DEFAULT_AGE_HOURS` / `_MAX_SCAN_DEPTH` / `_MIN_PATH_SEGMENTS` | 2 / 24 / 6 / 2 | `junkCatalog.js::thresholds` |
| `KHY_LATTICE_REDLINE_SOURCES` | 空 | 只能 ADD，不能降级（命题 012.18） |
| `KHY_LIVENESS_FALLBACK` | 空 | 只扩地板，不缩 |
| `tolerancePct` | 10（repo-size）/ 5（dependency-size） | 基线文件，`--update` 重写 |

**惰性读取**是本档的关键实现细节：`thresholds.js` 的每个函数都在**每次调用时**重读
`process.env`，故测试可以不重新 `require` 就翻档（`thresholds.test.js` 逐条断言这一点）。
**闸门关时返回哨兵而非半套逻辑**是第二条：`createWalkDeadline` 门控关返 `null`，
调用方逐字节回退到今日无预算行为。
**基线不可用时显式炸而不是静默回落**是第三条，但其契约要分两半说对：
`loadBaseline`（`check-repo-size.js:528-548`）先用 `:535` 的 `.replace(/^﻿/, '')`
剥掉 BOM——**带 BOM 的基线正常解析、正常继续**（`check-repo-size.test.js:233-235`
断言 `status===0`）；只有**内容真正损坏**（如 `'{ this is not json'`）才在 `:546`
`process.exit(2)` 并打印「基线文件不可用」「拒绝以空基线继续」（`:240-244` 断言
`status===2`）。旧版把 exit 2 归给 BOM 用例，说反了——那会让读者以为 BOM 是失败路径，
从而在真实遇到 BOM 时误判守卫坏了。
