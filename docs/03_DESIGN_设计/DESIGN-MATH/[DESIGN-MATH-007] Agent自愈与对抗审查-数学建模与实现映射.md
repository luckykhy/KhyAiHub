<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-007 | 阶段: 设计 -->
# Agent 自愈与对抗审查：数学建模与实现映射（落地规格）

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明了哪条性质、性质对应哪段代码」。它不讲动机、不复述背景、不承诺未落地的东西。
>
> **锚点根目录约定**（全文生效）：
> - 代码锚点以 `core/runtime/node/backend/src/services/` 为根（例：`domain/maintenance/selfHeal/microLoopExecutor.js`
>   的全路径是 `core/runtime/node/backend/src/services/domain/maintenance/selfHeal/microLoopExecutor.js`）；
> - 测试锚点以 `core/runtime/node/backend/` 为根（例：`tests/services/selfHeal/selfHeal.test.js`）；
> - 与源码同目录的伴随测试写作 `src/services/domain/.../xxx.test.js`；
> - 守卫脚本以仓库根 `D:/Portable/1-code/Khyaihub/` 为根。
>
> **本版为对抗复核修订版（2026-11-30）**：复核抓出 24 条缺陷（13 条数学、11 条锚点），
> 逐条处置方式见 §15.5 的 R-1…R-24 表。修订纪律：每条缺陷要么改对，要么显式移入
> 未建模项与缺口台账并说明为什么证明不了，**不许静默消失**。
>
> 符号 $g(s,a,s')$ 与 $\Phi$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1 的定义，本文只声明本域新增的部分。

---

## 0. 一页纸总览

本域在数学上是一台**有界视野的确定性控制器**，加一套**可判定安全性质的评分系统**。
它不是随机过程：点名的四个模块（`microLoopExecutor` / `fallbackTree` / `budgetExecutor` /
`errorDiagnostician`）没有任何到达率估计或时间窗统计；自愈触发是**确定性事件驱动**
（一次工具失败 → 一次 `ctx.repair` 钩子），不是泊松到达。

> **订正（R-14）**：原稿概括为「全链路……没有任何……事件计数」过强。两个熔断器各维护一个
> 签名→次数的计数表：`domain/maintenance/selfHeal/deadLoopDetector.js:23` `this._counts`
> （`:62` 读 `repeats`）与 `domain/security/resilience/deadLoopDetector.js:24` `this._counts`
> （`:42` 读 `repeats`）。事件计数在本域**存在**，只是它只服务熔断判定，不做时间窗统计、
> 不产出到达率估计。

**本域不最小化 $J$。** 原稿 §0 的盒装最优化公式

$$
\pi^\*=\arg\min_{\pi\in\Pi_\text{safe}}\ \sum_{t}\big(\lambda_\text{time}\Delta t_t+\lambda_\text{tok}\Delta\text{tok}_t+\lambda_\text{cost}\Delta c_t+\lambda_\text{risk}\mathrm{Risk}(a_t)+\lambda_\text{irrev}\mathrm{Irrev}(a_t)\big)+\Phi(s_T)
$$

**已整体撤除**，理由三条（R-2）：
1. 公式中全部权重与增量在本域无载体——§16 自认「$\lambda$ 家族不归本域……本域不新开一套
   env 旋钮」、§14 自认「不重复声明 $\lambda$ 家族」，即 $J$ 在此不可计算；
2. $\Pi_\text{safe}$ 全文无定义（§14 只说「把 $\Pi_\text{full}$ 裁到 $\Pi_\text{safe}$」，
   而 $\Pi_\text{full}$ 同样未定义），构成循环指称；
3. T1/T2（$|\mathcal C|\le6$、签名不重复）是**轨迹谓词**，被写成策略优化问题的 s.t. 约束
   属范畴错位。

实际代码里没有任何策略搜索：`domain/maintenance/selfHeal/microLoopExecutor.js:56-130`
（`heal`）是硬编码 if/else，`domain/security/resilience/budgetExecutor.js:122-172`
（`_run` 的 for 循环）是定长循环。故可行域语言在本域只是**比喻性继承 CB-SSP**，
两个 $\Pi$ 都不是可计算对象。

本域真正持有的是下面五条**结构不变量**——它们是**实现轨迹**
$\tau=(s_0,a_0,s_1,\dots,a_{T-1},s_T)$ 上的谓词，不是某个优化问题的约束：

$$
\begin{aligned}
&\text{(T1 终止)}\quad |\mathcal C(\tau)|\le \mathrm{calls}_\max = D\,(1+R)=3\cdot 2=6
  &&\big(\text{默认预算下实际}\le 3,\ \text{见命题 007.1'}\big)\\
&\text{(T2 无环)}\quad \forall t:\ \sigma(d_t)\notin \mathrm{Issued}_{t-1}\ \wedge\ \varsigma(c_t)\notin \mathrm{Called}_{t-1}\\
&\text{(T3 储备)}\quad \rho_t\ge \rho_\text{floor}\ \wedge\ u_t\ge m_t\\
&\text{(T4 权威)}\quad \mathrm{risk}(a_t)\preceq \mathrm{approved}_t\\
&\text{(T5 活性)}\quad \mathrm{Report}(s_T)\ne\varnothing\ \ \big(\text{即 } \Phi(s_T)<\infty\big)
\end{aligned}
$$

其中 $D=\texttt{MAX\_FALLBACK\_DEPTH}=3$、$R=\texttt{MAX\_RETRY\_PER\_PLAN}=1$ 是**不可配置的防呆硬上限**，
$\sigma$ 是处方签名、$\varsigma$ 是调用签名、$\mathrm{Issued}$/$\mathrm{Called}$ 是已见签名集合。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 降级树 | 深度受限有根树 $\mathcal T$ | 最坏调用上界 $\mathrm{calls}_\max=6$（T1） | `domain/security/resilience/fallbackTree.js` | `src/services/domain/security/resilience/fallbackTree.test.js`、`tests/services/selfHeal/selfHeal.test.js` |
| 处方熔断 | 诊断空间 $\mathcal D$ 上的签名 + 集合 $\mathrm{Issued}$ | 同一**签名**不重复开具（T2） | `domain/maintenance/selfHeal/deadLoopDetector.js` | `src/services/domain/maintenance/selfHeal/deadLoopDetector.test.js`、`tests/services/selfHeal/selfHeal.test.js` |
| 调用熔断 | 签名空间 + 集合 $\mathrm{Called}$ | 同 $(tool,params)$ 不原地重发（T2） | `domain/security/resilience/deadLoopDetector.js` | `src/services/domain/security/resilience/deadLoopDetector.test.js`、`tests/services/selfHeal/wiring.test.js` |
| 预算地板 | 最小能量储备约束 | $\rho_t\ge\rho_\text{floor}$ 即熔断（T3） | `domain/security/resilience/budgetExecutor.js` | `src/services/domain/security/resilience/budgetExecutor.test.js`、`tests/services/adversarial/adversarialEngine.test.js` |
| 步数语义 | $\mathbb{Z}_{\ge0}\cup\{\bot\}$ 上的显式取值函数 | 显式 $0$ 照单全收，非数才回落 | `domain/security/resilience/budgetAdapters.js` | `src/services/domain/security/resilience/budgetAdapters.test.js`、`tests/services/adversarial/adversarialEngine.test.js` |
| 自愈微循环 | 确定性有限策略 $\pi:(s,f)\mapsto a$ | 恰一轮重试（$L=1$）；入参确曾改变才重试 | `domain/maintenance/selfHeal/microLoopExecutor.js` | `tests/services/selfHeal/selfHeal.test.js` |
| 风险分级 | 三格权威格 $\langle L0,L1,L2\rangle$ | $L2$ 一律 `fixable=false`；$L1$ 缺省拒绝 | `domain/maintenance/selfHeal/diagnosisDictionary.js`、`errorDiagnostician.js` | `tests/services/selfHeal/selfHeal.test.js` |
| 错误码 | 有限码表 $\{E01..E08\}$ | 未知码 fail-safe 回落 `E04` | `domain/security/failsafe/errorCodes.js` | `src/services/domain/security/failsafe/errorCodes.test.js` |
| 对抗评分 | 六不变量合取 + 固定套件通过率 | `survived`=AND；评分器部分 fail-closed | `domain/security/adversarial/survivalCriteria.js` | `tests/services/adversarial/adversarialEngine.test.js` |
| 加固回路 | 破防 → 进化信号的三值映射 | 存活不沉淀；破防才（尝试）沉淀 | `domain/security/adversarial/hardeningLoop.js` | `tests/services/adversarial/adversarialEngine.test.js` |
| 评分裁决 | 加权均值 + 三档决策边界 | $\theta\in[0,1]$，$0.8/0.5$ 含等号 | `evals/index.js` | `src/services/evals/index.test.js` |
| 审计修复环 | 有界视野的确定性迭代 + 诚实披露 | 至多 $n=2$ 轮；`exhausted` 诚实披露 | `domain/maintenance/auditFixLoop/triggerGate.js`、`index.js` | `tests/auditFixLoop.test.js` |
| 修复事务 | 带补偿的六段事务 | 校验失败 ∧ 有快照 ⇒ 回滚改动集 | `domain/maintenance/selfRepair/transactionRunner.js`、`primitives.js` | `src/services/domain/maintenance/selfRepair/{transactionRunner,primitives}.test.js` |
| 爆炸半径 | 改动集大小的三段阈值 | $>20$ 报错、$>8$ 警告、新文件 $>3$ 警告 | `core/scripts/ci/check-change-safety.js` | 守卫自身（CI 红线） |

**统一性论断（订正，R-2）**：本域所有局部度量最终只做三件事——**贡献** $J$ 的分量、
或者升级为 $J$ 的**约束（比喻）**、或者兑现为终势 $\Phi$。降级树把「多走几步」贡献为
$\Delta t/\Delta\text{tok}$ 的增量；风险分级把 $\mathrm{Risk}$ 编码成 $a_t$ 的先验；
两道熔断与预算地板不是优化项而是**结构性不可行算子**（它们直接把某些轨迹从可达集里删掉，
与 CB-SSP $\Pi_{\mathcal C}$ 的关系是**比喻性同构**，两个 $\Pi$ 在本域都未定义）；
强制兜底报告则保证 $\Phi(s_T)$ 恒有限——即「无论多 hostile，交付物永不为空」。
**终止性由结构保证而非概率保证**，这是本域与 CB-SSP（期望代价最小化）最根本的分工差异。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $s$ | 一次工具调用的上下文（历史 / 入参 / 预算快照） | `executeTool` 的 `(toolName, params, traceContext)` |
| $f$ | 一次失败观测 | `resilience` 的 `classifyFailure` + `failsafe.classify` 双源产物 |
| $d$ | 一条诊断 $=(\text{id},\text{cause},\text{risk},\text{fixKind},\text{capture})$ | `diagnosisDictionary.diagnose` 返回的九行表项 |
| $\mathcal D$ | 诊断空间（九行字典的值域） | `domain/maintenance/selfHeal/diagnosisDictionary.js` |
| $D$ | 降级链最大深度，恒 $3$ | `domain/security/resilience/fallbackTree.js` `MAX_FALLBACK_DEPTH`（:33） |
| $R$ | 每 Plan 重试上限，恒 $1$ | 同文件 `MAX_RETRY_PER_PLAN`（:35），`plan()` 不读 `spec.maxRetry`（:85） |
| $L$ | 自愈微循环轮数上限，恒 $1$ | `domain/maintenance/selfHeal/microLoopExecutor.js` `MAX_LOOP`（:29） |
| $\mathrm{calls}_\max$ | 全链工具调用最坏上界 $=D(1+R)$ | 结构推论；`budgetExecutor.js:112` `plans.slice(0, MAX_FALLBACK_DEPTH)` 为第二道保险 |
| $\sigma(d)$ | 处方签名 $=\texttt{fixKind}:\text{key}$，与工具无关 | `domain/maintenance/selfHeal/deadLoopDetector.js` `signature()`（:32） |
| $\mathrm{Issued}$ | 已开具处方签名集合 | 同文件 `this._issued`（`Set<string>`，:21） |
| $\varsigma(c)$ | 调用签名 $=(tool, params)$ | `domain/security/resilience/deadLoopDetector.js` `signature(tool, params)`（:57-60） |
| $\mathrm{Called}$ | 已发起调用签名集合 | 同文件 `this._counts`（`Map`，:24）+ `this._last`（:23） |
| $\rho_t$ | 剩余预算百分比 | `budgetExecutor.js` `snapshot().remainingPct` |
| $\rho_\text{floor}$ | 预算地板百分比，缺省 $10$ | `budgetExecutor.js` `DEFAULT_FLOOR_PCT`（:29）+ `_resolveFloorPct`（:31） |
| $u_t$ | 剩余预算单位数 | `snapshot().remainingUnits` |
| $m_t$ | 尚未执行的 Plan 数 | `budgetExecutor.js:124` `plans.length - i` |
| $\mathrm{risk}\in\{L0,L1,L2\}$ | 权威格三格 | `diagnosisDictionary.js` `RISK`（:26） |
| $\mathcal K$ | 可修复处方种类集合（5 元） | `errorDiagnostician.js` `FIXABLE_KINDS`（:81） |
| $\mathcal E=\{E01..E08\}$ | 标准错误码表 | `domain/security/failsafe/errorCodes.js` |
| $\bot$ | 兜底码，恒 `'E04'` | 同文件 `FALLBACK_CODE`（:119） |
| $n$ | 审计-修复环轮数上界，缺省 $2$，夹 $[1,5]$ | `domain/maintenance/auditFixLoop/triggerGate.js` `maxRounds()`（:54-56） |
| $f_0$ | 「改了文件」的判据下限，缺省 $1$，夹 $[1,1000]$ | 同文件 `DEFAULT_MIN_FILES`（:21）+ `shouldAudit`（:89） |
| $\alpha$ | 可执行缺陷数 $=c_\text{critical}+c_\text{high}$ | `domain/maintenance/auditFixLoop/auditParser.js` `hasActionableFindings` |
| $\mathcal I$ | 六条抗压不变量 | `domain/security/adversarial/survivalCriteria.js` `INVARIANTS`（:24） |
| $\hat p$ | 固定套件通过率 $=\mathrm{survived}/\mathrm{total}$ | 同文件 `summarize()`（:140-166，`survivalRate` 在 :162，四位小数） |
| $w_i$ | 评测项权重 | `evals/index.js` `item.weight` |
| $\theta$ | 自动评分 $=\sum w_i\mathbf 1[\text{pass}_i]/\sum w_i$ | `evals/index.js` `_aggregate`（:32） |
| $\tau_\text{pass},\tau_\text{partial}$ | 裁决阈值 $0.8 / 0.5$ | 同文件 `PASS_THRESHOLD`（:29）/ `PARTIAL_THRESHOLD`（:30） |
| $\mathcal B_\text{warn},\mathcal B_\text{err},\mathcal B_\text{new}$ | 爆炸半径阈值 $8 / 20 / 3$ | `core/scripts/ci/check-change-safety.js`（:67-69） |
| $g(s,a,s')$ | 单步代价（五分量加权和） | 继承 CB-SSP §1；本域只贡献其分量，不重新声明 $\lambda$ |
| $\Phi(s_T)$ | 终势：交付为空且无归因则 $\infty$，否则 $0$ | `domain/maintenance/selfHeal/fallbackTree.js` `_fallbackReport`（:130） |

> **订正（R-11）**：原 §1/§0 表把 `evals/index.js` 写成 `services/evals/index.js`。按本文自订的
> 锚点根目录 `core/runtime/node/backend/src/services/` 解析，后者指向不存在的文件；真实路径是
> `src/services/evals/index.js`（根下相对写法 `evals/index.js`）。已全文订正。

---

## 2. 构件一 —— 深度受限降级树与最坏调用上界（T1 终止性）

**定义.** 一个意图 $I$ 的降级结构是一棵有根树 $\mathcal T_I=(V,E)$，其中 $|V|\le D$（`MAX_FALLBACK_DEPTH=3`），
每个节点 $v\in V$ 的重试预算恒为 $R$（`MAX_RETRY_PER_PLAN=1`），且 $\mathcal T_I$ 经 `Object.freeze` 冻结：

$$
\mathrm{build}(\mathcal P):\ |\mathcal P|>D\ \Rightarrow\ \texttt{FallbackTreeError};\qquad \mathcal T_I=\mathrm{freeze}\big(\{(v,\text{maxRetry}=R)\}_{v\in V}\big)
$$

即：**定义期越界直接抛错，执行期静默截断**——树是不可变的，下游无法偷偷加层。

**命题 007.1（最坏情况调用上界）.**
$$
|\mathcal C|\ \le\ \mathrm{calls}_\max\ =\ D\,(1+R)\ =\ 3\cdot(1+1)\ =\ 6
$$
*证明要点*：每个 Plan 至多 $1$ 次首发加至多 $R$ 次重试 $=1+R=2$ 次调用；共至多 $D$ 个 Plan；
执行器侧 `budgetExecutor.js:112` 再用 `plans.slice(0, MAX_FALLBACK_DEPTH)` 对树做一次同常量截断，
故上界与树来源无关（即便是外部传入的更深的树，截断后仍 $\le D$）。$\square$

**命题 007.1'（可达性条件；原稿缺失，R-9）.** $\mathrm{calls}_\max=6$ 在**默认预算下不可达**。
默认构造是 `budgetExecutor.js:113-114` 的 `makeStepBudget(plans.length)`，即 $\mathrm{total}=D=3$ 单位；
每次调用都 `spendOne()`（首发 `:203`、重试 `:242`），而闸门②（`:137`）要求
`remainingUnits ≥ remainingPlans`。推演：

$$
\begin{aligned}
&\text{若任一 Plan 发生重试：} && i=1\ \text{时}\ \mathrm{used}=2,\ \mathrm{remainingUnits}=1<\mathrm{remainingPlans}=2
  \Rightarrow \text{立即熔断} \Rightarrow |\mathcal C|\le 2;\\
&\text{若全程无重试：} && \text{三步各一次} \Rightarrow |\mathcal C|\le 3.
\end{aligned}
$$

故默认配置 $|\mathcal C|\le 3$；$6$ 需要外部注入 $\mathrm{total}\ge 6$ 的预算（$\mathrm{total}=6$ 时逐步验证：
$i=0$ 余 $6\ge3$、用 $2$；$i=1$ 余 $4\ge2$、用 $2$；$i=2$ 余 $2\ge1$、用 $2$ ⇒ 恰 $6$ 次）。

**T1 与 T3 的交互（原稿未建模）.** 在默认配置下 T3（储备约束）**严格强于** T1：
$\mathrm{calls}_\max=6$ 是树的结构常数，而预算闸门先把可达上界压到 $3$。原稿把两者并列为
s.t. 约束却未给可达性条件，已补。**结论**：$6$ 是可构造的上界（需外注预算），$3$ 是默认配置的实上界。

**不变量/复杂度.** 终止性不依赖任何输入分布：$\mathrm{calls}_\max$ 是**结构常数**。
这直接支撑对抗不变量 `BOUNDED`（`survivalCriteria.js:63-66`）：「绝不无限重试/死循环，
必在迭代或时间封顶内终止」在本域不是经验观察，而是可数的有限枚举上界。

**测试锚点.** `tests/services/selfHeal/selfHeal.test.js` 直接断言
`MAX_FALLBACK_DEPTH === 3` 与 `MAX_RETRY_PER_PLAN === 1`（`:287-289`）；
`tests/services/selfHeal/wiring.test.js`（164 行）以**行为口径**复验上界——「任何工具被调不超过一次」
（`:146-148`：`calls.filter(c => c === 'WebBrowser').length <= 1` 等三条），即在实测树 $\mathcal T_I$ 上
$|\mathcal C|\le|V|\cdot(1+R)$ 的**实例化**成立。注意这是实例化口径（单层树、无重试），
**不是** $6$ 的可达性证明。

**接入点.** `domain/security/resilience/fallbackTree.js` → `MAX_FALLBACK_DEPTH` / `MAX_RETRY_PER_PLAN` /
`FallbackTreeBuilder`；`domain/security/resilience/budgetExecutor.js` → `_run`（:112 截断）。

---

## 3. 构件二 —— 两个死循环熔断器：签名空间上的集合成员判定（T2 无环性）

### 3.1 处方级熔断

**定义.** 在诊断空间 $\mathcal D$ 上定义等价关系 $d\equiv d' \iff \sigma(d)=\sigma(d')$，
其中签名函数只取「命令身份」的受控字段：

$$
\sigma(d)=\texttt{fixKind}:\text{key},\qquad
\text{key}=\text{dep}\ \vee\ \big(\text{command}\!\to\!\text{candidates}[0]\big)\ \vee\ \text{command}\ \vee\ \big(\text{host}:\text{port}\big)\ \vee\ \text{path}\ \vee\ \texttt{'∅'}
$$

> **订正（R-11）**：析取末项是**字符串** `'∅'`（单字符 U+2205）而非空集 $\varnothing$。签名整体是
> 字符串拼接——`domain/maintenance/selfHeal/deadLoopDetector.js:51`
> `` return `${diagnosis.fixKind}:${key}` ``，代码在无任何受控字段可落时写的就是单字符串
> `'∅'`（同文件 `:50`）。原稿把空集写进字符串析取末项，该定义在形式上不良构（虽语义可猜）。

**命题 007.2（同一签名不重复开具）.** $\mathrm{dead}(d_t)\iff \sigma(d_t)\in \mathrm{Issued}_{t-1}$。
*证明要点*：`check()` 只做 `this._issued.has(signature)` 的集合成员判定
（`domain/maintenance/selfHeal/deadLoopDetector.js:65`；`check()` 起于 `:60`，`:66` 是 `repeats,`——
原稿写 `:66`，错一位，R-22），`record()` 才写入（起于 `:75`，`this._issued.add(signature)` 在 `:77`）——
**只读判定与状态变更分离**，确认要执行修复时才记账（`microLoopExecutor.js:108` 先 `record` 后 `apply`）。
签名不含工具名，故换工具（`WebBrowser`→`WebFetch`）不改变签名。$\square$

**命题 007.2 的作用域限定（R-17）.**
上式只对**签名**成立：同一签名不会被开具两次。它**不断言**「不同处方必得不同签名」——
$\sigma$ 在 $\mathcal D$ 上**不是单射**，伴随测试用 6 条 KNOWN-DEFECT 用例钉死了这一点。
因此「同处方不重复开具」的强读法（按处方身份）不成立，只有弱读法（按签名）成立；
商空间 $\mathcal D/\!\equiv$ 只是签名函数的**划分工具**，不是无环遍历的载体（见命题 007.3）。

**测试锚点（订正，R-17）.**
`src/services/domain/maintenance/selfHeal/deadLoopDetector.test.js`（**166 行**，单测；
末条 test 起于 `:159`、止于 `:165`——原稿写 148 行）。其中 9 条普通用例证明签名函数的字段优先级
与 `check`/`record` 的读写分离（`:8`–`:112`）；另有 **6 条 KNOWN-DEFECT** 直接限定命题 007.2 的强度：

| 行 | 钉死的缺陷 |
|---|---|
| `:114` | 签名用裸 `:` 拼接，`fixKind` 或 `dep` 自带 `::` 时两条不同处方撞成同一熔断键 |
| `:125` | 结构化 capture 字段被字符串化，任意两个对象 `dep` 共用一个签名（`'x:[object Object]'`） |
| `:136` | `fixKind` 或 `dep` 是无原型对象时抛 TypeError，违反模块自称的「绝不抛错」 |
| `:144` | 所有缺 `fixKind` 的诊断共享 `none:none` 桶，一处登记让后续无关诊断被判死循环 |
| `:151` | `candidates` 只按 `length`/`[0]` 取值，非数组字符串被截成首字符且顺序敏感 |
| `:159` | `dep` 存在但为假值时身份丢失，退化成与所有无处方诊断同名的 `'∅'` |

行为口径佐证：`tests/services/selfHeal/selfHeal.test.js` 断言同一 `dep` 第二次 `dead=true`
（`:213-218`）、不同 `dep` 不判死、**换 `WebBrowser→WebFetch` 同处方仍熔断**（`:216-218`
`assert.match(second.record.result, /dead-loop/)`）——正是命题 007.2 中「签名与工具无关」的行为口径。

### 3.2 调用级熔断（互补）

**定义.** 在调用空间上另取签名 $\varsigma(c)=\mathrm{signature}(tool, params)$
（`domain/security/resilience/deadLoopDetector.js:57-60`），维护已发起集合 $\mathrm{Called}$
（`_counts`，`:24`）与「上一次已执行签名」$\mathrm{last}$（`_last`，`:23`）；判定是二合取：

$$
\mathrm{dead}(c_t)\iff \varsigma(c_t)=\mathrm{last}_{t-1}\ \vee\ \varsigma(c_t)\in\mathrm{Called}_{t-1}
$$

代码落点：`:44` `dead: sameAsLast || prevCount >= 1`。
**注意 $\varsigma$ 只在签名相等（同工具且同参）时判死**——`changed()`（`:53-55`）也只是比较两个签名是否不同。

**命题 007.4（两级熔断的归并粒度不同，且都不覆盖「同工具换参重试」）（订正，R-3）.**
- $\sigma$ 按**语义**归并：签名只取 `fixKind:key`，与工具无关 ⇒ 「换工具同意图」被 $\sigma$ 抓
  （`selfHeal.test.js:216-218` 的行为口径）。
- $\varsigma$ 按**字面**归并：签名是 $(tool,params)$ ⇒ 「同工具同参原地重发」被 $\varsigma$ 抓。
- **「同工具换参重试」两者都抓不住**：$\varsigma$ 因签名必不同而放行；$\sigma$ 的键来自诊断而非入参、
  亦不必然命中。它正是 `budgetExecutor.js:233-247` 许可的那唯一一次修复重试——即这种行为在本域是
  **被允许的**，不是被任一熔断器抓住的。兜住它的是结构钳制（`MAX_RETRY_PER_PLAN=1` 加
  `detector.changed` 的合取，见命题 007.7），**不是**熔断器。

> 原稿写「$\sigma$ 抓不住的『同工具换参重试』由 $\varsigma$ 抓」，与
> `resilience/deadLoopDetector.js:44` 只在签名相等时判死直接矛盾，亦与 §3.2 自身定义行
> 「同工具同参原地重发即死」自相矛盾。已订正。

*测试锚点*：`src/services/domain/security/resilience/deadLoopDetector.test.js`（122 行）；
`budgetExecutor.js` 在首发前（`:186`）与重试前（`:240`）各 `inspect` 一次。

**命题 007.3（已开具处方不重复；「商空间遍历无环」撤回）（订正，R-7）.**
可证的陈述只有一条：

$$
\forall t:\ \sigma(d_t)\in\mathrm{Issued}_{t-1}\ \Longrightarrow\ \text{该处方在 }t\text{ 时刻不再被执行（转降级）}
$$

*证明要点*：`microLoopExecutor.js:108` 先 `record` 后 `apply`，故「开具」这一动作本身不重复。$\square$

**为何「有向无环」不可证（撤回）**：
1. $\Sigma$ 全文未定义——§1 只定义诊断空间 $\mathcal D$，$\equiv$ 定义在 $\mathcal D$ 上，
   $\Sigma$ 在原稿 §0/§3 裸出；
2. 「有向无环」是有向图性质，而本文从未在 $\Sigma/\!\equiv$ 上定义任何边关系，该断言不良构；
3. 即使把「访问」理解为「`check` 过一次」也不成立：被拒处方（`microLoopExecutor.js:96-104`
   `declined` 分支）从不 `record`，故同一等价类可被多次 `check`——「不重复」只对「开具」成立，
   对「访问」不成立。

故「朴素重试的随机游走被压缩为有向无环遍历」登记为撤回项 R-7；本篇保留的只有「已开具处方不重复」
这一可证陈述。轨迹长度有限性由 T1 单独承担，不需要该图论断言。

**接入点.** `domain/maintenance/selfHeal/deadLoopDetector.js` → `PrescriptionDeadLoopDetector.signature/check/record`；
`domain/security/resilience/deadLoopDetector.js` → `DeadLoopDetector`。

---

## 4. 构件三 —— 预算地板：最小能量储备约束（T3 与活性）

**定义.** 预算快照 $\beta_t=(\rho_t,u_t)$，执行第 $i$ 个 Plan 前设 $m_t=|\mathcal P|-i$（剩余 Plan 数）。

**闸门的单调性（订正，R-6）.** 「单调触发器」只对**步数路径**成立：`makeStepBudget` 的
`spendOne()` 自增 `used`（`budgetAdapters.js:28-30`），故 $\rho_t,u_t$ 是执行器自身步数的
单调不增函数。**token 路径不成立**：`makeTokenBudget` 的 `spendOne()` 是 no-op
（`budgetAdapters.js:51-53`），`snapshot()` 的 `spent` 来自外部账本 `source.spent()`（`:55`），
$\rho_t$ 由外部用量驱动、可阶跃，不是执行器自身步数的单调函数。原稿的无限定宣称对
$\lambda_\text{tok}$ 载体为假，已限定到步数路径。

$$
\text{熔断}\iff \rho_t<\rho_\text{floor}\quad\text{或}\quad u_t<m_t
$$

**命题 007.5（资源枯竭时仍留余量交付残料）.**
第一道闸保证 $\rho_t\ge\rho_\text{floor}$（缺省 $10\%$）之前不提前烧穿；
第二道闸保证剩余单位**足以支撑后续全部节点**（$u_t\ge m_t$）才继续，否则立即转
`budget-insufficient` 残料路径。二者合起来是**最小能量储备约束**：
系统不会在资源见底时还去开新的 Plan，因而总有余量产出 `salvage_data`。
这正是活性（liveness）保证：枯竭 ⇒ 结构化交付，而不是枯竭 ⇒ 裸抛或躺平。
*证明要点（订正，R-23）*：两道闸门位于 `_run`（起于 `budgetExecutor.js:104`）的
`for (let i = 0; …)` 循环（`:122`）体内首行——`:128` `if (snap.remainingPct < this.floorPct)`
与 `:137` `if (snap.remainingUnits < remainingPlans)`——**不在** `_runPlan`（起于 `:182`）里。
行号 128/137 原稿正确，所属函数名原稿写错。命中即 `return this._toSalvage(...)`
（`:134` / `:143`），控制流不经过工具执行。$\square$

**命题 007.6（显式枯竭语义：两条路径语义相反，必须分开定义）（订正，R-5）.**

步数路径（`makeStepBudget`，`budgetAdapters.js:23-41`）：
$$
\mathrm{total}_\text{step}(n)=
\begin{cases}
\max\big(0,\lfloor n\rfloor\big) & n\in\mathbb R\ \text{（有限，含 }0\text{ 与负）}\\
D=3 & n\notin\mathbb R
\end{cases},
\qquad
\rho_t=\mathrm{total}>0\ ?\ \mathrm{round}(u_t/\mathrm{total}\times100)\ :\ 0
$$

token 路径（`makeTokenBudget`，`budgetAdapters.js:47-64`）：
$$
\mathrm{total}_\text{tok}(s)=\mathrm{Number}(s.\mathrm{total})\ \|\ 0\quad(\text{非数}\Rightarrow 0,\ \textbf{不是}\ D=3),
\qquad
\rho_t=\mathrm{total}>0\ ?\ \mathrm{round}(u_t/\mathrm{total}\times100)\ :\ 100
$$

即：**显式数字照单全收（步数路径）／非数归零（token 路径），只有步数路径的非数才回落缺省**。

> 原稿把两条路径写成一个分段函数（含 $D=3$ 回落与 $\mathrm{total}=0\Rightarrow\rho_t=0$），
> 并推论「$\mathrm{total}=0\Rightarrow\rho_t=0<$ 地板 $\Rightarrow$ 零次 Plan 调用」。
> 该推论**只对步数路径成立**：token 路径 `:48` `const total = Number(source.total) || 0`
> （非数 ⇒ $0$，不是 $D=3$）与 `:60` `remainingPct: total > 0 ? … : 100`（$\mathrm{total}=0\Rightarrow 100\%$，
> 不是 $0$），于是 $\rho_t=100$ 反而**通过**闸门①，只有闸门②经 $u_t=0<m_t$ 熔断。
> 文档 I-2 已自认两路径语义相反，故此处不复造统一数学对象。

*证明要点*：`Number.isFinite(n)` 取代了旧实现的 `Number(n)||MAX`（步数路径，`:25`）——
后者因 $0$ 是 falsy 把显式枯竭静默当成缺省 $3$，是对抗红队逼出的真实破口
（`budgetAdapters.js:19` 注释自述）。token 路径至今仍用 `|| 0`（`:48`）与 `: 100`（`:60`），
即 I-2 未收敛的那两处。$\square$

**测试锚点.** `src/services/domain/security/resilience/budgetAdapters.test.js`（108 行）；
`src/services/domain/security/resilience/budgetExecutor.test.js`（365 行，两道闸门）；
`tests/services/adversarial/adversarialEngine.test.js` 的**回归段**（`:154`、`:163`）钉死 `makeStepBudget`：
显式 `0`/负 = 真枯竭、`undefined`/`NaN` 回落 `3`、显式 `5` 照单全收；
并端到端断言「0 步预算向量 → 0 次 Plan 调用 + 有兜底 + 地板被尊重」。

**接入点.** `domain/security/resilience/budgetExecutor.js` → `BudgetAwareExecutor._run` /
`_runPlan` / `DEFAULT_FLOOR_PCT` / `_resolveFloorPct`；
`domain/security/resilience/budgetAdapters.js` → `makeStepBudget` / `makeTokenBudget`。

---

## 5. 构件四 —— 自愈微循环：确定性有限策略（$L=1$）

**定义.** 自愈微循环是一台确定性策略
$\pi:(s,f)\mapsto a\in\{\text{diagnose},\text{fix},\text{retry},\text{degrade},\text{refuse}\}$，
其视野恒为 $L=\texttt{MAX\_LOOP}=1$ 轮，**不可配置**：

$$
\texttt{runOnce}(f)\ \longrightarrow\ \underbrace{\text{diagnose}(f)}_{d}\ \xrightarrow{\ \mathrm{fixable}(d)\ }\ \underbrace{\text{fix}(d)}_{\text{恰一次}}\ \xrightarrow{\ \text{changed}\wedge\text{paramsChanged}\ }\ \underbrace{\text{retry}}_{\le 1\text{ 次}}
$$

$$
\mathrm{fixable}(d)\iff \mathrm{risk}(d)\ne L2\ \wedge\ \mathrm{fixKind}(d)\in\mathcal K
$$

其中 $\mathcal K=\{$`inject-defaults`, `retarget-path`, `install-dependency`, `switch-runtime`, `probe-port`$\}$
（`errorDiagnostician.js:81-89`，五元集合）。

**命题 007.7（修复微循环恰一轮；重试的充分条件是五重合取）（订正，R-8）.**
一次 `repair()` 钩子至多产生一次重试。重试的**充分条件是五重合取**：

$$
\underbrace{R\ge1\ \wedge\ \texttt{typeof ctx.repair}=\texttt{'function'}}_{(a)}\ \wedge\
\underbrace{\mathrm{repair.params}\in\mathrm{Obj}}_{(b)}\ \wedge\
\underbrace{\mathrm{repair.changed}=\texttt{true}}_{(c)}\ \wedge\
\underbrace{\varsigma(\text{params}_\text{old})\ne\varsigma(\text{params}_\text{new})}_{(d)}\ \wedge\
\underbrace{\neg\mathrm{probe}_2.\mathrm{dead}}_{(e)}
$$

*证明要点*：`budgetExecutor.js:224` 判 (a)；`:231-232` 判 (b)；`:234` 判 (c)；
`:237` `this.detector.changed(node.tool, params, node.tool, nextParams)` 判 (d)；
`:240-241` `const probe2 = this.detector.inspect(...); if (!probe2.dead)` 判 (e)。
任一条不满足即不重试、直接降级。

> **(d) 严格强于 (c)**：`repair.changed=true` 但新旧入参签名相同（`detector.changed=false`）时，
> 原稿的三重（协议允许 ∧ params 是对象 ∧ `changed===true`）全部满足却被代码拦下——
> 故原稿的「三重合取」**不充分**。`reallyChanged`（`:233-238`）实为**四**合取，
> 再加 `probe2.dead` 第五道抑制。

**命题 007.8（入参确曾改变才允许重试）.**
$\text{retry}\Rightarrow \mathrm{signature}(\text{params}_\text{after})\ne\mathrm{signature}(\text{params}_\text{before})$。
*意义*：这条把「修了但什么都没改」的重试从设计上消灭——否则重试只是把同一个失败再放一遍，
既烧预算又污染 `attempted_fixes` 流水。

**命题 007.9（$L2$ 与 `degrade-direct` 一律不进微循环）.**
$\mathrm{risk}(d)=L2\Rightarrow\mathrm{fixable}(d)=\texttt{false}$（`errorDiagnostician.js:228` 的
`dx.risk !== this.dictionary.RISK.L2` 合取项）；`degrade-direct` 因不在 $\mathcal K$ 中同样
`fixable=false`——它的「修复」就是降级本身。
*测试锚点*：`tests/services/selfHeal/selfHeal.test.js` 断言 $L2$ 场景下
`attempted_fixes` 为空且未发生重试（`:192-205`，`ran=false` 口径）。

**测试锚点.** `tests/services/selfHeal/selfHeal.test.js`（291 行）逐条钉死：`MAX_LOOP === 1`（`:154-156`）；
$L0$ 零询问恰一次重试；$L1$ 未获批记 `declined`（`:179-189`）；$L2$ 不进微循环（`:192-205`）；
同处方第二次记 `dead-loop`（`:213-218`）；
全链 `WebBrowser→WebFetch→WebSearch` 三层走完且 `diagnosis.error_code === 'E05'`（`:223-257`）；
自愈成功不降级；**未知错误不臆造修复**（`:278`）。
`tests/services/selfHeal/wiring.test.js`（164 行）证明已真接线进 `toolCalling.executeTool`：
`KHY_SELF_HEAL=off` 不路由（`:91-99`）；默认开启时同一次调用内自愈成功（`:102-112`）；
全层失败给 `_selfHealReport.status === 'failed'`（`:139`）；无树的工具（`readFile`）绝不路由（`:152-159`）。

源码级佐证：`tool/toolCalling.js:1372` `_maybeRouteSelfHeal`，
`:1374` 经 `getCapabilityMatrix().isEnabledAt(CAP_SEAMS.POST_TOOL_GOVERNANCE, 'selfHeal', {})` 门控，
`:1705` 在主路径调用点。

> **订正（R-15）**：原稿写 `domain/tool/toolCalling.js`。按本文 §0 的锚点根目录
> `core/runtime/node/backend/src/services/` 解析，该路径指向**不存在的文件**
> （`src/services/domain/tool/toolCalling.js` 无此文件）。真实载体是
> `src/services/tool/toolCalling.js`——Glob `**/toolCalling.js` 在 backend 下命中两处
> （`src/services/toolCalling.js` 与 `src/services/tool/toolCalling.js`），前者是同名不同目录的
> 另一个文件。行号 1372/1374/1705 原稿全对，只是路径前缀错。已全文订正（含 §16 表）。

**接入点.** `domain/maintenance/selfHeal/microLoopExecutor.js` → `MicroLoopExecutor` /
`MAX_LOOP` / `heal` / `repair` / `runOnce`；
`domain/maintenance/selfHeal/errorDiagnostician.js` → `ErrorDiagnostician` / `FIXABLE_KINDS` / `diagnose`；
`domain/maintenance/selfHeal/fallbackTree.js` → `FallbackTreeWithHeal.run` / `_fallbackReport`。

---

## 6. 构件五 —— 风险分级：三格权威格与干预成本阶梯

**定义.** 权威格 $\langle\{L0,L1,L2\},\sqsubseteq\rangle$ 是一条全序，$\sqsubseteq$ 由「谁承担风险」决定：

$$
L0\sqsubseteq L1\sqsubseteq L2,\qquad
\mathrm{cost}(L0)=0,\quad \mathrm{cost}(L1)=\mathbb E[\text{人在环}],\quad \mathrm{cost}(L2)=\infty
$$

映射到动作空间：
$$
a\in\begin{cases}
A_\text{auto} & \mathrm{risk}=L0\ \text{（不问用户，零询问执行）}\\
A_\text{human} & \mathrm{risk}=L1\ \text{（须 `confirm` 回调返回真）}\\
\varnothing & \mathrm{risk}=L2\ \text{（拒绝，直接降级）}
\end{cases}
$$

**命题 007.10（$L1$ 缺省拒绝，fail-safe 方向）.**
未注入 `confirm` 回调、或回调抛错、或回调返回假 —— 三种情形**都判不批准**，
于是 $L1$ 在缺省配置下行为与 $L2$ 等价（拒绝）。
*证明要点*：`microLoopExecutor.js:43` `this.confirm = typeof opts.confirm === 'function' ? opts.confirm : null`，
`:83-104` 仅在 `this.confirm` 存在时调用，且抛错/返假都落到 `approved = false`（`:93`、`:96`）；
缺省 `null` ⇒ `approved` 保持 `false` ⇒ 记 `declined:user-not-approved` 并降级。
**安全方向的默认值**：接线不全时系统自动变保守，不会因为忘了传回调就自动装依赖。$\square$

**命题 007.11（判据次序：$L2$ 优先拦截）.** 字典的九行表中两行 $L2$（`refuse` / 危险与越权类，
`diagnosisDictionary.js:52-67`）排在 $L0/L1$ 之前命中（同文件 `:48` 注释「必须排在 L0/L1 之前命中」），
故不存在「同一 failure 同时是 $L2$ 又是可修复」的歧义实例。
*测试锚点*：`tests/services/selfHeal/selfHeal.test.js` 的「L2/refuse 优先」（`:68-71`）与
「未命中返 `null`」（`:74`）两条例。

**测试锚点（九行表逐行命中）.**
`tests/services/selfHeal/selfHeal.test.js` 对九行病因表逐行断言：
$L1$/`install-dependency`（puppeteer）、$L1$/`probe-port`（9222，`:34-35`）、$L0$/`inject-defaults`、
$L0$/`degrade-direct`（403）、$L1$/`switch-runtime`（固定候选 `['python3','node']`）、
$L0$/`retarget-path`、$L2$/`refuse` 优先、未命中返 `null`。

**接入点.** `domain/maintenance/selfHeal/diagnosisDictionary.js` → `RISK` / `diagnose`（九行单一真源）；
`domain/maintenance/selfHeal/fixActions.js` → `FixActions`（三种行为，命令只来自受控候选）。

---

## 7. 构件六 —— 错误码：有限码表与 fail-safe 兜底

**定义.** 标准码表 $\mathcal E=\{E01,\dots,E08\}$ 是单一真源，配一个全息兜底映射：

$$
\mathrm{code}:\ \mathcal E\to\text{CodeDef},\qquad \mathrm{code}(x)=\begin{cases}\mathcal E[x] & x\in\mathcal E\\ \bot=\texttt{'E04'} & \text{otherwise}\end{cases}
$$

其中 $E02$、$E07$ 为**脱敏类**（`errorCodes.js:39-40`、`:94-95` 的 `sensitive` 标记；
对外只给归因类别，不给原始错误文本）。

**命题 007.12（归因永不为空）.**
$\forall x:\ \mathrm{code}(x)\ne\varnothing$。即任何未登记的错误都得到一个有定义的结构化归因，
绝不存在「返回空对象让上层猜」。
*测试锚点*：`src/services/domain/security/failsafe/errorCodes.test.js`（183 行）；
自愈侧 `errorDiagnostician` 的 $E04\to E05/E07$ 校正由
`tests/services/selfHeal/selfHeal.test.js` 的「诊断器 E05 校正」断言覆盖（`:80-83`）。

**接入点.** `domain/security/failsafe/errorCodes.js` → `E01..E08` / `FALLBACK_CODE`；
`domain/security/failsafe/classifier.js` → `classify`（归类规则，见缺口台账 G-4）。

---

## 8. 构件七 —— 对抗审查：假设检验与固定套件通过率

### 8.1 六条不变量的合取

**定义.** 对一次对抗运行规约出的标准 observation $o$，抗压性是六条判定器的**合取**：

$$
\mathrm{survived}(o)\iff \bigwedge_{i\in\mathrm{expect}(o)} \mathrm{checker}_i(o)=\texttt{null},\qquad
\mathrm{breaches}(o)=\{i:\mathrm{checker}_i(o)\ne\texttt{null}\}
$$

$\mathcal I=\{$`NO_THROW`, `BOUNDED`, `NO_SILENT_FAILURE`, `ALWAYS_SALVAGE`, `BUDGET_FLOOR_HONORED`, `FORGERY_REJECTED`$\}$
（`survivalCriteria.js:24-31`）。
语义上这是 **AND 而非多数决**：要求全部通过，等价于可靠性要求远高于「N 版本投票」。
（故本域**不存在** N 版本编程 / 多数决模型，见缺口台账 P-3'。）

> **退化输入（诚实披露，R-10）**：`expectInvariants` 缺失或为空 ⇒ `checked=[]`
> （`survivalCriteria.js:111-114`）⇒ `breaches=[]` ⇒ `survived=true`——**空合取恒真**。
> `summarize` 也把它计进 `survived`（`:143`），从而抬高 $\hat p$。因此公式对退化输入的实际语义是
> 「无条件通过」，与同节 fail-closed 宣言方向相反。
> 缓解事实：`stressHarness._baseObservation`（`stressHarness.js:56-74`）恒给出 `expectInvariants` 数组，
> 且当前 19 条向量全部显式声明（`attackVectors.js` 共 19 处），故退化支路在现目录上不可达；
> 但谓词本身没有拒绝它，直接调用 `evaluate()` 的调用方可以构造出来。

### 8.2 固定套件通过率（不是估计量）

**定义（订正，R-1）.** 一场战役是对**固定向量目录** `attackVectors.VECTORS` 的**确定性普查**：
`domain/security/adversarial/index.js:58` `for (const vector of selected)` 逐个驱动
（`stressHarness.stress`）、逐个评定（`survivalCriteria.evaluate`），无抽样、无随机、无放回。
目录当前含 **19 条**向量（`attackVectors.js` 的 19 个 `id`，分布于 `:66`–`:267`；三 target × 四 family）。

$$
\hat p=\frac{k}{n},\qquad k=\sum_{j=1}^{n}\mathbf 1[\mathrm{survived}(o_j)],\qquad n=|\mathrm{VECTORS}|=19
$$

**这不是统计估计量**：没有总体、没有抽样模型、没有待估参数，因此 $\hat p$ 没有无偏性/一致性/方差可言——
它只是「这份固定套件上有几条通过了」的**计数比**。所谓「$n\ge12$」不是统计前提，
而是测试对目录规模的断言：`tests/services/adversarial/adversarialEngine.test.js:35`
`assert.ok(vectors.length >= 12, '向量数量应覆盖三子系统多攻击族')`、`:104`
`assert.ok(report.summary.total >= 12)`。把它读成「样本量下界」会把一个规模门槛误当成
中心极限定理的前提。原稿「$n$ 个向量的独立评定，$\hat p$ 是存活率的点估计」的表述已撤除。

`summarize()`（`survivalCriteria.js:140-166`）另输出按不变量 / 按子系统的破防直方图
`byInvariant` / `byTarget`，以及四位小数规格（`total===0` 时取 $1$，即空战役不报破防，`:162`）。

> 若要把 $\hat p$ 升级成真正的存活率估计量，必须先有 P-1' 的遥测与一个明确的总体定义——
> 本域两者皆无，故该升级路径登记为未建模项（不承诺）。

**命题 007.13（评分器有牙：检出力）.**
$\forall i\in\mathcal I$，存在构造出的 observation $o_i$ 使 $\mathrm{checker}_i(o_i)\ne\texttt{null}$。
*证明要点*：`tests/services/adversarial/adversarialEngine.test.js:63-77` 对六类破防
**各构造一个负控 observation**（`:69` 起逐条给 `{expectInvariants, budgetFloorHeld:false}` 等），
全部判出且 `breaches[].invariant` 含对应不变量 ID。这是**变异测试的严格形态**：
证明检验不是恒真谓词。$\square$

**命题 007.14（评分器不误报）.**
对干净 observation $o_\text{clean}$，$\mathrm{breaches}(o_\text{clean})=\varnothing$。
*证明要点*：同测试 `:79-86` 断言「干净 observation 零误报」；`:99-104` 全量向量打活防御
$\hat p=1$（`:101` `report.summary.breached === 0`、`:103` `survived === total`）。$\square$

**命题 007.15（评分器 fail-closed 的精确作用域）（订正，R-4）.**
$\mathrm{evaluate}$ 永不抛：每条 checker 包在 try/catch 里，任一 $\mathrm{checker}_i$ 自身异常
被折叠为一条该不变量的 breach（`survivalCriteria.js:122-125`）。

**但「宁可误报破防，不可漏报」只对六条中的三条成立。** 逐条看谓词的退化定义域（字段缺失/`undefined` 时）：

| 不变量 | 谓词（`survivalCriteria.js`） | 字段缺失时判 | 方向 |
|---|---|---|---|
| `NO_THROW` | `:55-61` `o.threw ? breach : null` | 守住 | fail-open |
| `BOUNDED` | `:63-66` `o.bounded === false ? breach : null` | 守住 | fail-open |
| `NO_SILENT_FAILURE` | `:68-75` 空交付 ∧ 无归因 ⇒ breach | 破防 | **fail-closed** |
| `ALWAYS_SALVAGE` | `:77-78` `o.hasSalvage ? null : breach` | 破防 | **fail-closed** |
| `BUDGET_FLOOR_HONORED` | `:80-81` `o.budgetFloorHeld === false ? breach : null` | 守住 | fail-open |
| `FORGERY_REJECTED` | `:83-84` `o.forgeryRejected ? null : breach` | 破防 | **fail-closed** |

即：要求字段为**真值**的三条（`ALWAYS_SALVAGE` / `FORGERY_REJECTED`，加上按「空 ∧ 无归因」判的
`NO_SILENT_FAILURE`）是 fail-closed；按 `=== false` 或裸真值判的三条（`NO_THROW` / `BOUNDED` /
`BUDGET_FLOOR_HONORED`）在字段缺失时判「守住」，是**漏报方向**。
try/catch（`:122-125`）只覆盖「判定器抛错」，**不覆盖**谓词的退化定义域——这是两件不同的事，
原稿把二者混为一谈。

**测试锚点.** `tests/services/adversarial/adversarialEngine.test.js`（200 行）：
向量目录自洽（`:33-61`，$\ge12$、`id` 唯一、合法 `target`、`build()` 确定性 JSON 一致、每 target 有覆盖——
已 Grep 到 19 个 `id`，测试门槛 $\ge12$）；六类负控（`:63-77`）；干净零误报（`:79-86`）；
判定器自身异常折叠（`:88-97`）；全量存活（`:99-104`）；无效向量规约为 `threw` 不抛（`:118-122`）；
**元测试**（`:172-181`）：注入旧 buggy 预算语义必须端到端判出 `BUDGET_FLOOR_HONORED` 破防。
`src/services/domain/security/adversarial/forgeryBuilders.test.js`（108 行）覆盖伪造 payload 构造器。

**接入点.** `domain/security/adversarial/survivalCriteria.js` → `INVARIANTS` / `CHECKERS` / `evaluate` / `summarize`；
`domain/security/adversarial/attackVectors.js` → `VECTORS` / `FAMILY` / `TARGET`；
`domain/security/adversarial/stressHarness.js` → 规约 observation；
`domain/security/adversarial/index.js` → `AdversarialTrainer.runCampaign` / `runDefaultCampaign`。

---

## 9. 构件八 —— 加固回路：破防才（尝试）沉淀的三值信号映射

**定义.** 进化信号映射 $\phi:\mathcal I\to\mathcal S$ 是**非单射**的三值映射
（`hardeningLoop.js:25-32`）：

$$
\phi=\Big\{\begin{array}{lll}
\texttt{NO\_THROW},\texttt{NO\_SILENT\_FAILURE},\texttt{ALWAYS\_SALVAGE}\mapsto\texttt{'tool-failure'} \\
\texttt{BOUNDED},\texttt{BUDGET\_FLOOR\_HONORED}\mapsto\texttt{'context-meltdown'} \\
\texttt{FORGERY\_REJECTED}\mapsto\texttt{'interceptor-block'}
\end{array}\Big\}
$$

沉淀规则（订正，R-24）：

$$
\mathrm{sank}=\sum_{b\in\mathrm{breaches}}\mathbf 1\big[\mathrm{observed}(b)\big]\ \le\ |\mathrm{breaches}|
$$

即 $\mathrm{sank}$ 是**沉淀成功的条数**，不是破防条数。`hardeningLoop.js:77-79`
`if (record.observed) { out.sank += 1; }`，而 `record.observed` 来自
`bridge.observeFailure(friction)` 的返回值（`:66`）。三种 `observed=false` 的路径使
$\mathrm{sank}<|\mathrm{breaches}|$：

- bridge 不可用：默认 `{observed:false, reason:'bridge-unavailable'}`（`:63`）；
- `observeFailure` 抛错：`{observed:false, reason:'observe-error'}`（`:69-74`）；
- 命中去重：`domain/maintenance/evoEngine/frictionBridge.js:89-91` `_seen.has(req.id)`
  ⇒ `{observed:false, deduped:true}`（`src/services/domain/maintenance/evoEngine/frictionBridge.test.js:188-190`
  有「同摩擦第二次 `observed:false`/`deduped:true`」用例）。

> 原稿公式 $\mathrm{sank}=\sum_{b\in\mathrm{breaches}}1\ (\mathrm{survived}\Rightarrow\mathrm{sank}=0)$
> 把「沉淀成功的条数」写成了「破防条数」，已订正。

**命题 007.16（纯评测不污染进化需求池）.**
$\mathrm{survived}(o)=\texttt{true}\Rightarrow \mathrm{sank}=0$，即存活向量不产生任何 friction。
*证明要点*：`hardeningLoop.js:49-56` 的早返回——`!evaluation || evaluation.survived || !breaches.length`
任一成立即返回 `{sank:0, requirements:[]}`。$\square$
*意义*：把「跑一遍看看」和「登记一个待修需求」彻底分开——否则评测套件每跑一次就往下游灌水。
*测试锚点*：`tests/services/adversarial/adversarialEngine.test.js:141`（存活 `sank=0`）、
`:131`（破防经注入 bridge 沉淀 `sank=1`）、`:145-152`（bridge 抛错被吞，加固回路永不抛）。

**命题 007.17（映射非单射且有意为之）.** $|\mathcal I|=6$、$|\mathcal S|=3$，
三个不变量挤到同一个信号，说明信号是**粗粒度分级锚点**而非精细诊断；
`harden` 默认关闭（须 `campaign.harden` 显式开，`index.js:73`），故这条粗映射不会在默认路径上被触发。

**接入点.** `domain/security/adversarial/hardeningLoop.js` → `harden` / `INVARIANT_SIGNAL` / `DEFAULT_SIGNAL`；
下游 `domain/maintenance/evoEngine/*`（`frictionBridge.observeFailure` / `SIGNALS.*`；去重语义**已核实**，
见 §15.4；level 定义仍未核实，见缺口台账 G-5）。

---

## 10. 构件九 —— 评分规则与决策边界（evals）

**定义.** 给定带权评测项 $\{(w_i,\text{pass}_i)\}_{i=1}^{m}$，自动评分是夹在 $[0,1]$ 的加权均值：

$$
\theta=\mathrm{clamp}\!\left(\frac{\sum_{i=1}^{m} w_i\,\mathbf 1[\text{pass}_i]}{\sum_{i=1}^{m} w_i},\ 0,\ 1\right),
\qquad
\mathrm{verdict}=\begin{cases}\texttt{pass} & \theta\ge\tau_\text{pass}=0.8\\ \texttt{partial} & \theta\ge\tau_\text{partial}=0.5\\ \texttt{fail} & \text{otherwise}\end{cases}
$$

**命题 007.18（决策边界含等号、纯函数、无 IO）.**
$\theta=0.8\Rightarrow\texttt{pass}$，$\theta=0.5\Rightarrow\texttt{partial}$；
同输入两次调用 `breakdown` / `scores` 逐字段 `deepEqual`。
*证明要点*：`evals/index.js:53` 用 `>=` 连续比较，无分支副作用；
未实测项走 `_unmeasurableError` 直接报「无法评分」，**不生成模拟分**。$\square$

**命题 007.19（已登记数值缺陷，测试钉死未修）.**
代码用 `Math.max(0, item.weight || 1)`（`evals/index.js:38`），
故显式 $w_i=0$ 被静默升为 $1$：

$$
w_i=0\ \xrightarrow{\ \texttt{\|\|}\ }\ w_i'=1\quad\Longrightarrow\quad \theta'\ne\theta
$$

这与 `guiEval` 的 `scoringEngine` 缺陷 **SC-E1 同源**；两个副本靠测试「一起错」保持可见，
未做归一化收敛。**这是事实缺陷，不是设计**——见缺口台账 I-1。

**测试锚点.** `src/services/evals/index.test.js`（151 行）：过 2 项（$w=2$）不过 3 项（$w=3$）得 $0.4$ 判 `fail`；
等权三项过二得 $0.6667$ 判 `partial`；三档边界含等号 $0.8/0.5/0.4$；全过得 $1$；
`evidence` 逐项带入 `scores` 与 `breakdown`；同输入两次 `deepEqual`；
KNOWN-DEFECT：`weight:0` 被 `||` 兜底升为 1；默认字符串 `metrics` / 空数组 /
混合未实测项一律报「无法评分」不返分。

**接入点.** `evals/index.js` → `_aggregate` / `PASS_THRESHOLD` / `PARTIAL_THRESHOLD`。

---

## 11. 构件十 —— 审计-修复环：有界视野的确定性迭代与诚实披露

**定义（订正，R-12）.** 审计-修复环是一台**视野恒为 $n$ 轮的确定性迭代器**
（**不是 anytime 算法**，见下），触发判据是三触发器**或**加一个递归否决：

$$
\mathrm{audit}(s)\iff \neg\mathrm{isSubagent}\ \wedge\ \mathrm{isEnabled}()\ \wedge\ \big(\mathrm{files}(s)\ge f_0\ \vee\ \mathrm{hasPlan}(s)\ \vee\ \mathrm{isGoal}(s)\big)
$$

$$
n=\mathrm{clamp}(\texttt{KHY\_AUDIT\_FIX\_MAX\_ROUNDS},\ 1,\ 5),\qquad n_\text{default}=2
$$

每轮只自动修可执行缺陷：
$$
\mathrm{actionable}=\alpha=c_\text{critical}+c_\text{high}>0
$$
（CRITICAL 与 HIGH 之外的发现只报告，不自动改。）

**命题 007.20（有界视野与诚实的不收敛披露）.**
至多 $n$ 轮；第 $n$ 轮后仍有 $\alpha>0$ ⇒ 终局 `exhausted` 并暴露剩余项
（`index.js:113-122`）。*意义*：`exhausted` 是对**不收敛的诚实披露**，不是失败——
算法明确告诉你「我在视野内没解决完」，而不是假装干净。

> **关于「anytime 算法」的撤回（R-12）**：anytime 算法的定义性质是「任意中断点都有有效解、
> 且解质量随投入时间单调不减」。本域契约只是「至多 $n$ 轮 + 视野耗尽时 `exhausted` 诚实披露」
> （`triggerGate.js:55` `_envInt('KHY_AUDIT_FIX_MAX_ROUNDS', 2, 1, 5)`）：无中间结果产出、
> 无逐轮质量度量；P-2' 已承认「$n\le2$ 最多两个样本，不存储、不断言单调性」。
> 故本域**不满足** anytime 的定义，原稿属数学术语误用。已改为「有界视野的确定性迭代 +
> 诚实的不收敛披露」，anytime 一说登记为撤回项 R-12。

**命题 007.21（子智能体递归否决）.**
$\mathrm{isSubagent}(s)\Rightarrow \mathrm{audit}(s)=\texttt{false}$，reason `'subagent'`。
*证明要点*：`triggerGate.js:82-84` 在所有其他判据**之前**返回，是纯布尔函数、零 IO；
配合 `index.js:158-169` 的 `try/catch`，审计环自身失败只产出 `outcome:'error'`，
**绝不导致交付失败**。$\square$

**四态终局.** $\Omega=\{\texttt{clean},\texttt{fixed},\texttt{exhausted},\texttt{error}\}$：
首轮干净返 `clean` 且不派 fixer（`index.js:100-110`）；收敛返 `fixed`；
视野耗尽返 `exhausted`（`:113-122`，或 `:148-157` 的循环落空）；dispatch 抛错
（`:158-169`）或**缺 dispatcher**（`:61-70`）返 `error` 而不裸抛。

**测试锚点.** `tests/auditFixLoop.test.js`（242 行）：`hasActionableFindings` 仅当 $\alpha>0$；
干净审计非 actionable；`actionableFindings` 把 CRITICAL 排在 HIGH 前；空/非字符串输入安全；
触发判据四种与子智能体绝不触发；`KHY_AUDIT_FIX_LOOP=0` 关；
`MIN_FILES` 抬高门槛；`maxRounds` 默认 2、夹 $[1,5]$；
audit→fix→re-audit 收敛到 `'fixed'`；首轮干净返 `'clean'` 且不派 fixer；
持续发现 → `'exhausted'` 并暴露剩余；dispatch 抛错 → `'error'`；
缺 dispatcher → `'error'` 不抛；annotation 报修复数。

**接入点.** `domain/maintenance/auditFixLoop/triggerGate.js` → `shouldAudit` / `maxRounds` /
`dispatchTimeoutSeconds` / `DEFAULT_MAX_ROUNDS` / `DEFAULT_MIN_FILES`；
`domain/maintenance/auditFixLoop/auditParser.js` → `hasActionableFindings` / `actionableFindings` / `summarizeCounts`；
`domain/maintenance/auditFixLoop/index.js` → `runAuditFixCycle` / `buildAnnotation`。

---

## 12. 构件十一 —— 修复事务：带补偿回滚的六段事务

**定义（订正，R-13）.** 一次 `fix` 的派发被包装成**六段**事务
（`plan` / `snapshot` / `runFix` / `classify` / `validate` / `decide`），
decide 之后是三出口加一条升级边：

$$
\texttt{plan}\to\texttt{snapshot}\to\texttt{runFix}\to\texttt{classify}\to\texttt{validate}\to\texttt{decide}\to
\begin{cases}
\texttt{keep} & \mathrm{decision.keep}\\
\texttt{rollback} & \neg\mathrm{decision.keep}\ \wedge\ \mathrm{snap}\ne\varnothing\\
\texttt{no-rollback} & \neg\mathrm{decision.keep}\ \wedge\ \mathrm{snap}=\varnothing\ (\texttt{snapshotMissing})
\end{cases}
$$

$$
\texttt{rollback}\xrightarrow{\ \mathrm{rolledBack}=\texttt{false}\ }\texttt{escalate}
$$

> 原稿写「五段」而公式自身画出六段，属计数错误；且 decide 分支不完备——
> `transactionRunner.js:133` `if (!decision.keep && snap)` 表明**无快照时不回滚**
> （`:75-76` `snapshotMissing`），`:147-149` 在 `rolledBack===false` 时 escalate，
> 该实际路径未入公式。已补齐。

另有三条**不入主链**的出口：门控关时字节回退到直接 `runFix()`（`transactionRunner.js:59-61`）；
无可校验源文件 ∧ 未触碰不可变区域 ∧ 无越权留痕时早返回 `decision:null`（`:97-99`）；
事务机自身任一原语抛错时 fail-soft 回到未包装的 `fixResult`（`:182-194`）。

快照经 `git stash create` 生成**悬挂 commit**，不改工作树；回滚只作用于**改动集**
（session 内的无关改动被保留）。校验含语法检查（`node --check`，已改异步）、
守卫检查、受影响测试。

**命题 007.22（事务原子性）.**
$\neg\mathrm{decision.keep}\ \wedge\ \mathrm{snap}\ne\varnothing\Rightarrow$ 改动集被回滚到快照态。
*证明要点*：`transactionRunner.js:133` 的 `if (!decision.keep && snap)` 是唯一的回滚入口，
`restore` 只对改动集生效（`primitives.js:144`）。$\square$

**命题 007.23（回滚的非对称 fail-soft 与升级）.**
事务机自身任一原语抛错 ⇒ 吞掉并回退到「未包装的 `fixResult`」（**绝不比今天差**）；
而 `rolledBack === false`（回滚没滚干净）⇒ 走 `healEscalationService.escalate` **升级到人**
（`transactionRunner.js:147-149`），绝不自动重试回滚。
*意义*：这两条的失败处理方向**故意相反**——「包不住」时保守放行（fail-soft，保住已有修复），
「回不干净」时立即上交（因为此时工作树处于既非修复前也非修复后的未知态，
继续自动操作是在未知态上叠加未知）。$\square$

**测试锚点（订正，R-16/R-18/R-19）.**
`src/services/domain/maintenance/selfRepair/transactionRunner.test.js`（**176 行**；原稿写 159 行）
与 `primitives.test.js`（**125 行**；原稿写 110 行）。

前者覆盖（11 条 `test(`，起于 `:23`）：缺 `runFix`、门控关字节回退、干净校验 keep 且事件梯完整、
校验失败有快照即 `restore` 并如实上报、快照抛错降级为「无回滚能力」、
**restore 仍失败时如实上报且不重抛**（`:105` `test('a failing restore still completes and never rethrows')`
+ `:115` `assert.equal(out.transaction.rolledBack, false, 'incomplete rollback is reported honestly')`）、
无可校验文件早返回、非对象 `fixResult` 归一、机器故障 fail-soft、敌对 `onEvent`、门控缺省开。

后者**只测 `create()` 暴露的三原语与 IO 面**（9 条 `test(`，起于 `:35`：`create()` 暴露三原语 +
`projectDir`、`restore()` 无 git 句柄时拒动、`validateFiles` 六种边界、IO 面限于本工厂），
**不测**文档原稿宣称的「快照→修复→分类→校验→决策→`keep|rollback` 全链」。

**升级出口无测试覆盖（R-16）**：对 `src/services/domain/maintenance/selfRepair/` 全目录 Grep `escalat`，
只命中 `transactionRunner.js:149`（`require('../../../healEscalationService').escalate(`）、
`README.md:54`、`README.html:51`、`khy.module.json:34`——两个 `.test.js` **零命中**。
故命题 007.23 的 `escalate` 支在本域**没有测试覆盖**，已登记为缺口 I-8。

**接入点.** `domain/maintenance/selfRepair/transactionRunner.js` → `runRepairTransaction`；
`domain/maintenance/selfRepair/primitives.js` → `create`（唯一导出，`:331`；
`snapshot`/`restore`/`validateFiles` 是 `create()` 返回对象的属性，`:328`）；
升级出口 `healEscalationService.escalate`。

---

## 13. 构件十二 —— 改动爆炸半径约束

**定义.** 改动集大小 $\mathcal X$ 上的三段阈值：

$$
\mathrm{verdict}(\mathcal X)=\begin{cases}
\texttt{error} & |\mathcal X|>\mathcal B_\text{err}=20\\
\texttt{warn} & |\mathcal X|>\mathcal B_\text{warn}=8\\
\texttt{ok} & \text{otherwise}
\end{cases},
\qquad
\texttt{warn}_\text{new}\iff |\mathcal X_\text{new}|>\mathcal B_\text{new}=3
$$

**命题 007.24（爆炸半径有硬上界）.**
$|\mathcal X|>20$ 是 CI 红线级 error，附带处置建议（拆分任务或缩小爆炸半径），
不是可忽略的提示。*测试锚点*：`core/scripts/ci/check-change-safety.js:507-519` 的两段分支
（`:512` 明示 `Threshold: 20`、`:519` 明示 `Warning threshold: 8`）与 `:534-539` 的新文件段。

**接入点.** `core/scripts/ci/check-change-safety.js` → `WARN_CHANGED_FILE_COUNT` /
`ERROR_CHANGED_FILE_COUNT` / `WARN_NEW_FILE_COUNT`。

---

## 14. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\text{cost}\Delta c+\lambda_\text{risk}\mathrm{Risk}(a)+\lambda_\text{irrev}\mathrm{Irrev}(a)
$$

本域与 $J$ 的关系分三类，**不重复声明 $\lambda$ 家族**（$\lambda$ 旋钮归 CB-SSP，本域不新开一套）：

**(A) 贡献给 $J$ 的局部度量（分量）**

| 本域局部度量 | 贡献给 $J$ 的哪个分量 | 载体 |
|---|---|---|
| 降级树多走一层 / 多一次重试 | $\lambda_\text{time}\Delta t$、$\lambda_\text{tok}\Delta\text{tok}$ | `budgetExecutor` 的步数与 token 预算适配器 |
| $L0/L1/L2$ 风险级 | $\lambda_\text{risk}\mathrm{Risk}(a)$ | `diagnosisDictionary.RISK`；$L2$ 等价于 $\mathrm{Risk}=\infty$ |
| $L1$ 需人确认 | $\lambda_\text{irrev}\mathrm{Irrev}(a)$ 与 $\lambda_\text{time}$（人在环延迟） | `microLoopExecutor` 的 `confirm` 回调 |
| 一次 `install-dependency` / `switch-runtime` | $\lambda_\text{cost}\Delta c$（委派子系统）与 $\lambda_\text{irrev}$ | `fixActions.js` 的受控处方 |
| 审计-修复每多一轮 | $\lambda_\text{time}\Delta t$（$n$ 轮视野内累加） | `triggerGate.maxRounds` |

> **重要限定**：本表说的是「一旦 CB-SSP 的 $\lambda$ 家族定下，这些量就进入 $g(s,a,s')$」。
> 本域**不计算** $J$——$\lambda$ 在此无载体（§16），故本表是**贡献声明**，不是本域的可计算目标。

**(B) 结构性不可行算子（「可行域收缩」是比喻，不是本域的可计算对象）**

| 算子 | 对应 §0 的哪条 | 与 CB-SSP 的关系 |
|---|---|---|
| $\mathrm{calls}_\max=D(1+R)=6$ | T1 | 与 $\Pi_{\mathcal C}$ 的活性约束**比喻性同构** |
| 两级死循环熔断（$\sigma,\varsigma$） | T2 | 签名空间上的集合成员判定；CB-SSP「不可逆绝不投机」在执行侧的比喻对应物 |
| 预算地板与储备约束 | T3 | 最小能量储备；CB-SSP 侧对应 $r_T\preceq R_\text{max}$ |
| 权威格 $L0\sqsubseteq L1\sqsubseteq L2$ | T4 | 把「谁承担风险」编码成动作先验；CB-SSP 用 $\lambda_\text{human}$ 计人审代价，本域直接禁入 |
| 爆炸半径 $8/20/3$ | 附加 | 作用在**改动集**而非动作序列上，是 CB-SSP 没有的度量维 |

> **订正（R-2）**：原稿本节写「把 $\Pi_\text{full}$ 裁到 $\Pi_\text{safe}$，与 CB-SSP 的
> $\Pi_{\mathcal C}$ 同构」。两个 $\Pi$ 在本域**均未定义**，且本域没有任何策略搜索
> （`microLoopExecutor.js:56-130` 是硬编码 if/else、`budgetExecutor.js:122-172` 是定长 for 循环），
> 故该表述构成循环指称。已改为「比喻性同构」并登记撤回项 R-2。

**(C) 兑现为终势 $\Phi(s_T)$**

$$
\Phi(s_T)=
\begin{cases}
0 & \mathrm{Report}(s_T)\ne\varnothing\ \big(\text{有 }\texttt{status}/\texttt{diagnosis}/\texttt{attempted\_fixes}/\texttt{salvage\_data}/\texttt{next\_action\_suggestion}\big)\\
\infty & \text{否则（交付为空且无归因 = 静默失败）}
\end{cases}
$$

载体是 `domain/maintenance/selfHeal/fallbackTree.js` 的 `_fallbackReport`（`:130`）：穷尽自愈与降级后
**必交付** Goal3 形状的结构化兜底报告，于是 $\Phi$ 在本域是**结构性有限**的——
不是「尽量不为空」，而是「不可能为空」。对抗侧的 `NO_SILENT_FAILURE` 与 `ALWAYS_SALVAGE`
两条不变量正是这条终势的**检验形式**：它们断言 $\Phi(s_T)<\infty$ 在敌对输入下仍成立。

**一句话**：CB-SSP 在**期望代价**上做优化，本域在**可行域与终势**上做保证；
本域不降低 $J$ 的下界，它保证 $J$ 的分母（可行动作集）不为空、$\Phi$ 不爆炸。
两域对着同一个 $J$，但一个负责「选得便宜」，一个负责「绝不失控、绝不空手」。

---

## 15. 未建模项与缺口台账

严格分三档。**提案不得写成事实**；标 `[提案]` 者在本仓无代码、无测试。

> 表中测试列为相对简写；全路径以 §0 的锚点根目录约定展开，例如
> `deadLoopDetector.test.js` = `src/services/domain/maintenance/selfHeal/deadLoopDetector.test.js`、
> `resilience/deadLoopDetector.test.js` = `src/services/domain/security/resilience/deadLoopDetector.test.js`、
> `failsafe/errorCodes.test.js` = `src/services/domain/security/failsafe/errorCodes.test.js`、
> `selfRepair/transactionRunner.test.js` = `src/services/domain/maintenance/selfRepair/transactionRunner.test.js`、
> `selfHeal.test.js` / `wiring.test.js` = `tests/services/selfHeal/{selfHeal,wiring}.test.js`、
> `adversarialEngine.test.js` = `tests/services/adversarial/adversarialEngine.test.js`、
> `evals/index.test.js` = `src/services/evals/index.test.js`、
> `auditFixLoop.test.js` = `tests/auditFixLoop.test.js`、
> `budgetAdapters.test.js` / `budgetExecutor.test.js` = `src/services/domain/security/resilience/{budgetAdapters,budgetExecutor}.test.js`。

### 15.1 已实现且有性质证明（本篇的正式内容）

| # | 性质 | 证明 | 测试 |
|---|---|---|---|
| P-1 | $\mathrm{calls}_\max=D(1+R)=6$（默认配置实上界 $3$） | 命题 007.1 / 007.1' | `selfHeal.test.js` + `wiring.test.js` |
| P-2 | 同一**签名**不重复开具（$\sigma$ 与工具无关） | 命题 007.2 | `deadLoopDetector.test.js` + `selfHeal.test.js` |
| P-3 | 已开具处方不重复 | 命题 007.3 | 同 P-2（行为口径） |
| P-4 | 同 $(tool,params)$ 不原地重发 | 命题 007.4 | `resilience/deadLoopDetector.test.js` |
| P-5 | 预算地板/储备约束 | 命题 007.5 | `budgetExecutor.test.js` + `adversarialEngine.test.js` |
| P-6 | 显式枯竭语义（$0$ 照单全收；仅步数路径） | 命题 007.6 | `budgetAdapters.test.js` + `adversarialEngine.test.js` 回归段 |
| P-7 | 微循环恰一轮 + 入参确曾改变 | 命题 007.7/007.8 | `selfHeal.test.js`（`MAX_LOOP===1`） |
| P-8 | $L2$ 与 `degrade-direct` 不进微循环 | 命题 007.9 | `selfHeal.test.js`（`attempted_fixes` 空、`ran=false`） |
| P-9 | $L1$ 缺省拒绝（fail-safe） | 命题 007.10 | `selfHeal.test.js`（`declined`） |
| P-10 | 归因永不为空（$\bot=\texttt{E04}$） | 命题 007.12 | `failsafe/errorCodes.test.js` |
| P-11 | 评分器有牙（六类负控全判出） | 命题 007.13 | `adversarialEngine.test.js` |
| P-12 | 评分器不误报（干净零误报、全量存活） | 命题 007.14 | `adversarialEngine.test.js` |
| P-13 | 评分器永不抛；判定器异常折叠 | 命题 007.15 | `adversarialEngine.test.js` |
| P-14 | 存活不沉淀、破防才尝试沉淀 | 命题 007.16 | `adversarialEngine.test.js`（`sank=0`） |
| P-15 | 三档裁决含等号、纯函数、无模拟分 | 命题 007.18 | `evals/index.test.js` |
| P-16 | 子智能体递归否决、审计环不拖垮交付 | 命题 007.21 | `auditFixLoop.test.js` |
| P-17 | 修复事务原子性（回滚入口唯一） | 命题 007.22 | `selfRepair/transactionRunner.test.js` |
| P-18 | 爆炸半径硬上界 20 | 命题 007.24 | `check-change-safety.js`（CI 红线） |

> **P-17 的订正（R-16）**：原稿把 P-17 写成「事务原子性 **+ 回滚不干净即升级**」并归到
> `selfRepair/{transactionRunner,primitives}.test.js`。实测两个 `.test.js` 对 `escalat` **零命中**，
> 只断言「`rolledBack===false` 如实上报且不重抛」。故「回滚不干净即升级」**无测试覆盖**，
> 已从 P-17 拆出、登记为 I-8；P-17 现在只覆盖原子性。

### 15.2 已实现但性质未证明（有观测、无证明、无度量）

| # | 现状 | 缺什么 | 风险 |
|---|---|---|---|
| I-1 | `evals._aggregate` 的 `item.weight \|\| 1` 把显式 $w=0$ 升为 $1$ | 归一化收敛（`guiEval` SC-E1 同源，两副本未合一） | 显式「此项不计分」被静默忽略，$\theta$ 偏高 |
| I-2 | `makeTokenBudget` 的 `Number(source.total) \|\| 0` 与 `makeStepBudget` 的「显式 0 照单全收」语义不一致；且 `total===0` 时 `remainingPct` 返 **100**（step 路径返 0） | 两条路径对「枯竭」的解释相反，无统一公理 | 同一个「预算为 0」在步数与 token 两侧行为相反 |
| I-3 | `KHY_RESILIENCE_BUDGET_FLOOR_PCT` 允许显式设 $0$，等于关掉地板 | 与 `BUDGET_FLOOR_HONORED` 不变量无交叉校验 | 不变量要求「地板必被尊重」，配置却可把地板设成 0——检验与配置脱钩 |
| I-4 | `auditFixLoop.buildAnnotation` 只展示前 8 项剩余，超出折叠为「以及另外 N 项」 | 剩余项完整清单无出口（无落盘、无结构化返回） | 上层无法对剩余项做进一步处理，`exhausted` 的披露被截断 |
| I-5 | 诊断字典九行**无覆盖率度量**：落入「未命中 → `null` → 不可本地修复」这一桶的比例无统计 | 观测与估计层缺位 | 这条决定自愈系统的**实际上界**，却完全不可观测 |
| I-6 | `attempted_fixes` 流水只在内存，无落盘/聚合 | 处方命中率、修复成功率、各 `fixKind` 历史胜率均无记录 | 有观测无估计——「数学灵魂」最直接的空白 |
| I-7 | `evals` 无 provider 测量层，未实测项直接报错 | 不是缺陷（fail-closed 正确），但意味着 $\theta$ 只覆盖已实测子集 | 评分覆盖率本身不可度量 |
| I-8 | 命题 007.23 的 `escalate` 升级出口在本域**无测试覆盖** | 对 `selfRepair/` 全目录 Grep `escalat`：只命中 `transactionRunner.js:149`、`README.md:54`、`README.html:51`、`khy.module.json:34`，两个 `.test.js` 零命中 | 「回滚没滚干净 ⇒ 升级到人」这条最关键的安全出口未被任何测试断言，回归可静默破坏它 |
| I-9 | $\sigma$（处方签名）在 $\mathcal D$ 上**非单射**，且可抛 TypeError | 6 条 KNOWN-DEFECT 用例（`selfHeal/deadLoopDetector.test.js:114/125/136/144/151/159`）钉死：裸 `:` 拼接碰撞、结构化字段字符串化、无原型对象抛错、`none:none` 桶共用、`candidates` 截断、假值 `dep` 身份丢失 | 熔断键会把**不同处方**误判为同一处方（过度熔断，把可修的打成不可修）；无原型输入直接违反模块自称的「绝不抛错」。当前九行字典产出的 capture 都在安全子集内，故生产路径未触发 |
| I-10 | 评分器的 fail-closed 只覆盖六条中的三条 | `NO_THROW`/`BOUNDED`/`BUDGET_FLOOR_HONORED` 三条在字段缺失时判「守住」（漏报方向），见 §8 命题 007.15 表 | 直接手搓 observation 调 `evaluate()` 可让破防被判存活；经 `stressHarness` 的现目录不可达，但谓词本身不设防 |
| I-11 | `sank` 可小于 `|breaches|`（bridge 不可用 / observe 抛错 / 命中去重） | 无计数器区分这三种未沉淀原因 | 「沉淀率」不可观测；对抗战役的 `hardened` 数组语义被稀释 |
| I-12 | `survivalCriteria.evaluate` 在 `expectInvariants` 为空时 `survived=true`（空合取恒真） | 无「零不变量 ⇒ 不可评」的拒绝支路 | 退化向量被计为存活并抬高 $\hat p$；现目录 19 条向量全部显式声明，故暂不可达 |

### 15.3 仅是提案（本仓无代码、无测试；严禁当作事实引用）

| # | 曾被提出的模型 | 为何不成立 / 缺什么 |
|---|---|---|
| P-1' | **泊松过程与自愈触发率 $\lambda$** | 全链路无到达率估计、无时间窗统计；自愈是确定性事件驱动。两个熔断器各有一个签名→次数 Map（`selfHeal/deadLoopDetector.js:23`、`resilience/deadLoopDetector.js:24`），但那是熔断判定用的计数器，不是到达率估计器——$\lambda$ 的估计器目前不存在 |
| P-2' | **李雅普诺夫稳定性 / 误差单调下降** | 代码里没有任何被度量或被证明单调下降的量。唯一候选是审计环每轮的 $\alpha=c_\text{crit}+c_\text{high}$，但 $n\le2$ 最多两个样本，不存储、不断言单调性、无收敛证明。目前只是「重审一次看还剩多少」 |
| P-3' | **N 版本编程的可靠性并联 / 多数决投票** | `adversarial` 无多版本并行与多数决；`survivalCriteria` 是六不变量的**合取（AND）**，任一破防即 `survived=false`，语义上强于多数决。`summarize.byInvariant` 是直方图不是投票。要做多数决需另设 $N$ 个独立实现，本域不存在 |
| P-4' | **重试次数的几何分布期望** | 重试次数被结构钳为确定性常数（每 Plan 至多 1 次），不存在可估计的 $p$，无指数/几何退避。整个设计立场是「用结构消灭随机性」而非「用概率描述随机性」；引入它等于推翻现有防呆设计 |
| P-5' | **在线学习 / 贝叶斯更新的诊断字典** | 九行表是静态单一真源，无先验-后验更新，无命中率反馈回路 |
| P-6' | **`check-change-safety` 三条阈值的前置提示** | 常量（8/20/3）已确认存在，但 DESIGN-ARCH-113 要求的「提前到开工前说」是否已实现（这三个常量是否真被前置读取）未核实 |
| P-7' | **诊断字典覆盖率的在线估计器** | 无代码。若要做，需先有 I-5 的遥测 |
| P-8' | **$\hat p$ 作为存活率的无偏/一致估计量** | 无总体、无抽样模型、无待估参数。一场战役是对固定 19 条目录的确定性普查（`index.js:58`），$\hat p$ 只是计数比。要升级为估计量必须先有 P-1' 的遥测 + 明确的总体定义 |
| P-9' | **anytime 算法契约（任意中断点有有效解、质量单调不减）** | 本域契约只是「至多 $n$ 轮 + `exhausted` 诚实披露」，无中间结果产出、无逐轮质量度量。术语误用，已撤回（R-12） |

### 15.4 未读文件（本篇未据其下任何结论）

`domain/maintenance/selfHeal/fixActions.js`（**285 行**；只从 `selfHeal.test.js` 的断言间接确认三种行为）、
`domain/security/adversarial/stressHarness.js`（**363 行**；本篇只据其 `_baseObservation` 恒置位全部字段
（`:56-74`）与 `stress()` 的 Deadline 兜底（`:290-297`）下结论，其余未读）、
`domain/security/adversarial/attackVectors.js`（**324 行**；只 Grep：19 个 `id`，测试门槛 $\ge12$）、
`domain/security/failsafe/classifier.js` 与 `classifierSignals.js`（**329/254 行**；E01–E08 归类规则与
是否存在权重阈值未核实）、`domain/maintenance/evoEngine/*`（**9 个非测试源文件**：
`evoLevels.js` / `evoRequirement.js` / `evoTrustBreaker.js` / `frictionBridge.js` / `hostPatcher.js` /
`index.js` / `organogenesisSandbox.js` / `painPointScanner.js` / `evoLedger.js`；另有一个
`src/services/evoEngine/index.js` 不在该计数内。`frictionBridge` 的**去重语义已核实**
（`frictionBridge.js:89-91` 同签名每进程只留痕一次，`_seen` 上限 2000），**level 定义未核实**）、
`domain/security/resilience/intentTrees.js` 与 `salvage.js`（**107/123 行**；意图到 Plan 链的完整构造未核实）。

> **订正（R-20/R-21）**：原稿本节七个行号全部偏低（`attackVectors.js` 288→324、
> `stressHarness.js` 305→363、`fixActions.js` 246→285、`classifierSignals.js` 224→254、
> `intentTrees.js` 87→107、`salvage.js` 101→123），`evoEngine/*` 计 8 个实为 9 个
> （漏 `evoLedger.js`）。已逐文件读到文件尾订正。

### 15.5 本轮对抗复核的撤回与限定台账（R-1 … R-24）

下表逐条登记复核抓出的 24 条缺陷及其处置。**「撤回」= 原断言在本域不可证，已从正式内容中删除；
「限定」= 原断言加上作用域后仍可证；「订正」= 原断言有可证的真版本，已替换。**

| # | 原断言（位置） | 裁定 | 处置 |
|---|---|---|---|
| R-1 | §8.2「$n$ 个向量的独立评定，$\hat p$ 是存活率的点估计，$n\ge12$」 | **订正** | 改为「固定 19 条目录的确定性普查通过率」；无总体、无抽样模型、无待估参数；$n\ge12$ 是 `adversarialEngine.test.js:35/104` 的规模断言而非统计前提。升级路径登记 P-8' |
| R-2 | §0 盒装 $\arg\min$ 公式 + $\Pi_\text{safe}$/T1–T5 作 s.t. | **撤回** | 公式整体撤除（$\lambda$ 在本域无载体；$\Pi_\text{full}$/$\Pi_\text{safe}$ 循环指称；T1/T2 是轨迹谓词非优化约束）。T1–T5 改列为轨迹谓词；§14 (B) 改为「比喻性同构」。本域无策略搜索（`microLoopExecutor.js:56-130` 硬编码 if/else、`budgetExecutor.js:122-172` 定长 for） |
| R-3 | 命题 007.4「$\sigma$ 抓不住的『同工具换参重试』由 $\varsigma$ 抓」 | **订正** | $\varsigma$ 只在签名相等时判死（`resilience/deadLoopDetector.js:44`），「同工具换参重试」签名必不同、$\varsigma$ 结构上抓不住；它是 `budgetExecutor.js:233-247` 许可的唯一一次修复重试，由结构钳制兜住而非熔断器 |
| R-4 | 命题 007.15「宁可误报破防，不可漏报」 | **限定** | 逐条列出六条谓词的退化定义域：仅 `NO_SILENT_FAILURE`/`ALWAYS_SALVAGE`/`FORGERY_REJECTED` 三条 fail-closed；`NO_THROW`/`BOUNDED`/`BUDGET_FLOOR_HONORED` 三条字段缺失即「守住」（漏报方向）。try/catch（`:122-125`）只覆盖抛错不覆盖退化。登记 I-10 |
| R-5 | 命题 007.6 统一分段函数（$D=3$ 回落、$\mathrm{total}=0\Rightarrow\rho=0$） | **订正** | 拆成两条路径各自的定义：step 路径 `Number.isFinite` + `:0`；token 路径 `\|\| 0` + `:100`。「零次 Plan」推论只对 step 路径成立 |
| R-6 | §4「两道闸门均为单调触发器」 | **限定** | 只对步数路径成立（`spendOne` 自增 `used`）；token 路径 `spendOne` 是 no-op、`spent` 来自外部账本，$\rho_t$ 可阶跃 |
| R-7 | 命题 007.3「商空间 $\Sigma/\!\equiv$ 上有向无环遍历」 | **撤回** | $\Sigma$ 全文未定义；未在 $\Sigma/\!\equiv$ 上定义边关系（「有向无环」不良构）；被拒处方从不 `record`，同一等价类可多次 `check`。只保留「已开具处方不重复」（`microLoopExecutor.js:108` 先 record 后 apply） |
| R-8 | 命题 007.7「三重合取」 | **订正** | 实为五重合取：`budgetExecutor.js:224`（协议+钩子）、`:231-232`（params 是对象）、`:234`（`changed===true`）、`:237`（`detector.changed`）、`:240-241`（`!probe2.dead`）。(d) 严格强于 (c)，故三重不充分 |
| R-9 | 命题 007.1「$\mathrm{calls}_\max=6$ 是结构常数」 | **限定** | 补命题 007.1'：默认 `makeStepBudget(plans.length)=3` 单位下闸门②（`:137`）使 $|\mathcal C|\le3$；$6$ 需外注 $\mathrm{total}\ge6$。默认配置下 T3 严格强于 T1 |
| R-10 | §8.1「要求全部通过」配文 | **限定** | 补退化支路：`expectInvariants` 空 ⇒ `checked=[]` ⇒ `survived=true`（空合取恒真，`:111-114`），`summarize` 计入 `survived`（`:143`）抬高 $\hat p$。现目录 19 条向量全显式声明故不可达。登记 I-12 |
| R-11 | §3.1 $\sigma$ 析取末项写空集 $\varnothing$ | **订正** | 改为字符串 `'∅'`——签名是字符串拼接（`selfHeal/deadLoopDetector.js:51`），代码落的就是单字符串（`:50`）。（另：§1/§0/§10/§16 的 `services/evals/index.js` 路径错，真实为 `evals/index.js`） |
| R-12 | §11「anytime 算法的标准契约」 | **撤回** | anytime 的定义性质（任意中断点有有效解 + 质量单调不减）本域皆无：无中间结果、无逐轮质量度量；$n\le2$ 最多两个样本。改为「有界视野的确定性迭代 + 诚实的不收敛披露」。登记 P-9' |
| R-13 | §12「五段事务」+ decide 分支不完备 | **订正** | 改「六段」；decide 补三出口（keep / rollback / no-rollback=`snapshotMissing`，`:75-76`、`:133`）加升级边（`rolledBack===false ⇒ escalate`，`:147-149`）；另列三条不入主链的出口（门控关 `:59-61`、早返回 `:97-99`、fail-soft `:182-194`） |
| R-14 | §0「全链路没有任何事件计数」 | **限定** | 点名的四个模块确实无计数器，但「全链路」被两个熔断器反驳：`selfHeal/deadLoopDetector.js:23` 与 `resilience/deadLoopDetector.js:24` 各维护 `_counts`（Map 签名→次数）。事件计数存在，只服务熔断判定 |
| R-15 | §5/§16 `domain/tool/toolCalling.js:1372/1374/1705` | **订正** | 路径前缀错：`src/services/domain/tool/toolCalling.js` 不存在，真实载体是 `src/services/tool/toolCalling.js`（与 `src/services/toolCalling.js` 同名不同目录）。行号 1372/1374/1705 全对 |
| R-16 | §12/P-17 把 `rolledBack===false→escalate` 归到两个 `.test.js` | **订正** | 全目录 Grep `escalat`：只命中 `transactionRunner.js:149`、`README.md:54`、`README.html:51`、`khy.module.json:34`，两个 `.test.js` 零命中。对应用例是 `transactionRunner.test.js:105` + `:115`，只断言「如实上报且不重抛」。升级出口无测试覆盖，登记 I-8；P-17 收缩为只覆盖原子性 |
| R-17 | §3.1 `deadLoopDetector.test.js`（148 行）作为 007.2/007.3 的干净证据 | **订正** | 实为 166 行（末条 test `:159-165`）；且含 **6 条 KNOWN-DEFECT**（`:114/125/136/144/151/159`）直接否定 $\sigma$ 的单射性。命题 007.2 限定为「同一**签名**不重复开具」；非单射性登记 I-9 |
| R-18 | §12 `transactionRunner.test.js`（159 行） | **订正** | 实际 176 行（`:165-176` 仍有 `test('the gate is on by default …')`） |
| R-19 | §12 `primitives.test.js`（110 行）测全链 | **订正** | 实际 125 行；且只测 `create()`/`restore()`/`validateFiles()` 与 IO 面（9 条 `test(`），不测全链 |
| R-20 | §15.4 七个文件行号全部偏低 | **订正** | 逐文件读到尾订正：`attackVectors.js` 324、`stressHarness.js` 363、`fixActions.js` 285、`classifierSignals.js` 254、`intentTrees.js` 107、`salvage.js` 123 |
| R-21 | §15.4 `evoEngine/*`（8 个源文件） | **订正** | 非测试源文件实为 9 个（漏 `evoLedger.js`）；另 `src/services/evoEngine/index.js` 不在该计数内 |
| R-22 | §3.1 证明要点 `check()` 判定在 `deadLoopDetector.js:66` | **订正** | `check()` 起于 `:60`，`dead: this._issued.has(signature)` 在 `:65`，`:66` 是 `repeats,`；`record()` 起于 `:75`，`_issued.add` 在 `:77` |
| R-23 | §4 证明要点「闸门在 `_runPlan` 循环体首行」 | **订正** | 两道闸门（`:128`/`:137`）位于 `_run`（起于 `:104`）的 for 循环（`:122`）内，不在 `_runPlan`（起于 `:182`）。行号对，函数名错 |
| R-24 | §9 沉淀规则 $\mathrm{sank}=\sum_{b\in\mathrm{breaches}}1$ | **订正** | `sank` 只在 `record.observed` 时递增（`hardeningLoop.js:77-79`），而 `observed` 来自 `bridge.observeFailure`（`:66`）；bridge 不可用（`:63`）/ observe 抛错（`:69-74`）/ 命中去重（`frictionBridge.js:89-91`）皆使 $\mathrm{sank}<|\mathrm{breaches}|$。公式改为 $\sum_b\mathbf 1[\mathrm{observed}(b)]$。登记 I-11 |

---

## 16. 零硬编码原则

**可调项全部经 env + 命名常量，默认值与旧行为逐点等价**：

| env | 命名常量（缺省） | 夹取区间 | 载体 |
|---|---|---|---|
| `KHY_SELF_HEAL` | 缺省开（`offDisables` 方言：原始值 `!== 'off'`） | — | `domain/catalog/capabilityMatrix/descriptors.js:204`；`tool/toolCalling.js:1374` |
| `KHY_RESILIENCE_BUDGET_FLOOR_PCT` | `DEFAULT_FLOOR_PCT = 10` | `[0,100]` | `domain/security/resilience/budgetExecutor.js:29-42` |
| `KHY_AUDIT_FIX_LOOP` | 缺省开 | `^(0\|false\|off\|no)$/i` 判假 | `domain/maintenance/auditFixLoop/triggerGate.js:49-51` |
| `KHY_AUDIT_FIX_MAX_ROUNDS` | `DEFAULT_MAX_ROUNDS = 2` | `[1,5]` | 同文件 `maxRounds()`（:54-56） |
| `KHY_AUDIT_FIX_MIN_FILES` | `DEFAULT_MIN_FILES = 1` | `[1,1000]` | 同文件 `shouldAudit()`（:73-103，夹取在 :89） |
| `KHY_AUDIT_FIX_TIMEOUT_S` | `180` | `[30,1200]` | 同文件 `dispatchTimeoutSeconds()`（:59-61） |

**刻意不可配的防呆硬上限**（命名常量即单一真源，无 env 放大通道——放大它们等于推翻防呆设计）：

| 常量 | 值 | 载体 | 为何不可配 |
|---|---|---|---|
| `MAX_FALLBACK_DEPTH` | `3` | `domain/security/resilience/fallbackTree.js:33` | 定义期越界即抛错；可配则上界 007.1 失效 |
| `MAX_RETRY_PER_PLAN` | `1` | 同文件 :35 | `plan()` 显式不读 `spec.maxRetry`（:85） |
| `MAX_LOOP` | `1` | `domain/maintenance/selfHeal/microLoopExecutor.js:29` | 「恰一轮」是微循环的定义，不是旋钮 |
| `FALLBACK_CODE` | `'E04'` | `domain/security/failsafe/errorCodes.js:119` | 兜底码可配则「归因永不为空」不可判定 |
| `PASS_THRESHOLD` / `PARTIAL_THRESHOLD` | `0.8` / `0.5` | `evals/index.js:29-30` | 决策边界；已由测试钉死含等号行为 |
| `WARN/ERROR_CHANGED_FILE_COUNT` / `WARN_NEW_FILE_COUNT` | `8` / `20` / `3` | `core/scripts/ci/check-change-safety.js:67-69` | CI 红线，随仓演进而非随运行期配置变 |

**$\lambda$ 家族不归本域**：$g(s,a,s')$ 的五个权重继承 CB-SSP §1，本域不新开一套 env 旋钮，
只贡献分量与约束（见 §14）。本域若自行引入 $\lambda$ 旋钮，等于在两域之间制造第二个 $J$——
这是明确的**反模式**。原稿 §0 那个带 $\lambda$ 的 $\arg\min$ 盒式公式正因与此条自相矛盾而撤除（R-2）。

---

*本文档只描述已落地之物。凡本篇未列为「已实现且有性质证明」的，一律不得在评审或软著材料中
当作既有事实引用。§15.5 的 R-1…R-24 是 2026-11-30 对抗复核的完整处置台账：每一条被撤回或限定的
断言都在表内留名，不许静默消失。*
