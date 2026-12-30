<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-002 | 阶段: 设计 -->
# 模型路由与能力矩阵 —— 数学建模与实现映射（落地规格）

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明哪条性质、性质对应哪段代码」。不讲动机，不复述背景。
> 统一目标 $J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/%5BDESIGN-ARCH-002%5D%20Khyos-CB-SSP-数学建模与实现映射.md) §1。
> 代码锚点以 `core/runtime/node/backend/src/` 为根，简写为 `services/...`。
> 测试锚点以 `core/runtime/node/backend/tests/` 或同目录 `*.test.js` 为根，按实际所在写全路径。
>
> **口径纪律**：本文档每条命题只声称代码里**能逐行对上**的性质。凡是经典文献的界
> （UCB1 的 $O(\log T)$、Azar–Broder–Karlin–Upfal 的 $\Theta(\ln\ln N)$）在本实现里
> **不成立前提**的，一律不写进正文，改记入 §9 台账。修订账见 §11。

---

## 0. 一页纸总览

本域在数学上是**一个带约束的序贯决策问题的策略层**：底层是一张能力格，格上由任务需求张成一个
可行滤子，可行滤子与一个由 TTL/滑窗有限状态机维护的健康集相交得到可行动作集；在可行动作集内部，
选择由三件东西合成 —— 修正版 UCB1 序贯探索、把请求压成 $0..1$ 标量再量化成档位格的
demand 量化器、以及把若干不可比目标线性标量化成一个全序的泛函。

$$
\boxed{\;
\pi^\*=\arg\min_{\pi}\ \mathbb{E}\!\left[\sum_{t=0}^{T} g(r_t,a_t,r_{t+1})\right]
\quad\text{s.t.}\quad
a_t\in\mathcal{F}(r_t)=\mathrm{Feas}_{\mathcal L}(q_t)\cap\mathrm{Healthy}(t),\ \ 
\tau_t\in[\tau_{\mathrm{floor}}(m_t),\tau_{\mathrm{ceiling}}(m_t)],\ \ 
\hat\mu_a\in[0,1]
\;}
$$

其中 $\mathrm{Feas}_{\mathcal L}(q)=\{x\in\mathcal L:\bigwedge_{d\in\mathrm{dom}(q)} x^{+}_d\ge q_d\}$ 是需求向量 $q$ 在能力格
$\mathcal L=\prod_{d=1}^{13}\mathbb Z_6$ 上张成的向上滤子（upset），$x^{+}_d$ 是**稀疏读法**（缺维读 0，见 §2）。
第三项约束 $\tau_t\in[\tau_{\mathrm{floor}},\tau_{\mathrm{ceiling}}]$ 是**单轮内**的 band 夹逼；
本域**不存在**跨 $t$ 的档位棘轮（`routeDemand.js:22` 文件头纪律明确「历史位只放外部可验证事实，
绝不引用『上一轮路由器自己判的档』」；`:348-352` 另有一段自查说明 demand 事实上接近 query-only）。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 能力目录 | 稀疏格 $\mathcal L=\mathbb Z_6^{13}$ + 向上滤子 | 可行集 $=$ 坐标式合取（缺维读 0）；软权重有界 $\le 3.5$ | `gateway/capabilityRegistry.js` | `tests/services/capabilityRegistry.weighting.test.js` |
| 能力组合 | 格上向量 $+$ 背包裁剪 $+$ 全局序 | 永不丢 `isReversible:false`；all-max 向量 $+$ 无预算 ⇒ 恒等 | `domain/catalog/capabilityMatrix/composer.js` | `domain/catalog/capabilityMatrix/composer.test.js` |
| 默认罚分基线 | EWMA + 分档阈值带 + 有界罚分 | 罚分 $<$ `healthyPenaltyCeiling`；冷启动/陈旧恒 $0$ | `gateway/routeLatencyPenalty.js` / `routeLatencyStore.js` | `tests/services/gateway/routeLatencyPenalty.test.js` |
| UCB1 探索 | 老虎机指数 $\hat\mu+c\sqrt{2\ln N/n}\cdot(1-d)$ | $n_a=0\Rightarrow+\infty$；先验不覆盖证据；$r\in[0,1]$；**regret 界不声称** | `gateway/ucbRouter.js` | `tests/services/ucbRouter.test.js` |
| 健康账本 | TTL/滑窗有限状态机 | 一次 transient 不拉黑；到期只转 probe-due；一次成功清账 | `gateway/modelHealthLedger.js` | `tests/services/gateway/modelHealthLedger.test.js` |
| demand 量化 | 饱和线性读出 $+$ 档位带 $+$ 单轮只上 join | 已激活特征的坏权重退中性 $0.5$；tier 单轮内只上抬且被 band 收束 | `gateway/routeDemand.js` / `autoTierRouter.js` | `gateway/routeDemand.test.js` / `gateway/autoTierRouter.test.js` |
| 账号均衡 | Power-of-two-choices | 两候选**恒互异**（兜底 $(i+1)\bmod n$）；$\Theta(\ln\ln N)$ **不适用** | `accountSelector.js` | `tests/services/accountSelector.test.js` |
| 线性标量化 | 线性泛函 $0.3/0.7/0.6/0.4$ + min-max 归一化 | 归一化保序；$+\infty\to 1$、span $\le 0\to 0.5$ | `enhancedModelSelector.js` | `tests/enhancedModelSelector.test.js` |

**统一性论断**：本域没有任何一个新算法。它的数学灵魂是**三件已有结构的合成** ——
①能力格上的可行滤子（定"谁能做"）；②带 regret 保证的序贯探索（定"在能做的人里试谁"）；
③单轮内只上的风险提升（定"这一轮里什么时候不许用弱的"）。三者分别回答可行性、探索性、安全性，
在本域里被串成一条流水线；但流水线每一级各自优化自己的标量，**从未对同一个 $J$ 求值**（见 §8）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $\mathcal L=\prod_{d=1}^{13}\mathbb Z_6$ | 能力格，每维 $0..5$，13 维 | `gateway/capabilityRegistry.js:22` `CAPABILITIES`（13 维冻结表）；`composer.js:24` `MAX_DIM=5` |
| $\mathcal L_{\text{style}}=\prod_{d=1}^{11}\mathbb Z_6$ | **另一张** 11 维格，属模型风格画像，与 $\mathcal L$ 互不覆盖 | `utils/styleMatchers.js:16` `CAPABILITY_DIMS` + `normalizeCapabilityMatrix`(:125，施于 :471 的 `capability_matrix`) |
| $x\in\mathcal L$ | 适配器能力画像，**稀疏部分映射**，缺维读 $0$ | `DEFAULT_ADAPTER_CAPABILITIES`(:39) + `{...caps}` 克隆(:151) + env/文件 `Object.assign`(:418/:446)；读侧 `(caps[cap]\|\|0)`(:177/:228) |
| $q\in\mathcal L$ | 任务对能力的需求，$\mathrm{dom}(q)\subseteq D$ | `capabilityRegistry.meetsRequirements(adapterKey, requirements)`(:171) |
| $\mathrm{Feas}_{\mathcal L}(q)={\uparrow}q$ | 可行滤子（upset） | `meetsRequirements` 的逐维合取(:176-181)；`composer.defaultRequirementsMatcher`(:159) |
| $\mathrm{Healthy}(t)$ | 时刻 $t$ 的健康集，由 FSM 维护 | `gateway/modelHealthLedger.js` `statusOf`(:213) / `brokenRounds`(:270) |
| $a$ | 臂 $=$ adapter 键（小写归一） | `ucbRouter.js` `_armKey`(:109，委托 `utils/trimLowerCase`) |
| $n_a,\ \hat\mu_a$ | 臂 $a$ 的拉动次数与经验均值 | `ucbRouter.js` `_arms`(:106) Map 的 `pulls` / `rewardSum` |
| $N=\sum_{a\in K}n_a$ | 总拉动数，$K$ 为本次 `rank` 传入的键子集 | `ucbValue(arm, totalPulls, …)`(:188) 的 `totalPulls`；`rank` 在 :218 累加 |
| $c$ | 探索常数 | `ucbRouter.js:54` `explorationConstant()`（env `KHY_UCB_EXPLORATION`，默认 1） |
| $r(a)\in[0,1]$ | 单次回报 $=$ 成功率 $\times$ 速度（缺延迟取中性 $\nu$） | `ucbRouter.js` `outcomeReward`(:96) / `speedReward`(:82) |
| $d_a\in[0,1]$ | 冷却折入系数 | `ucbRouter.js` `cooldownDamp`(:175) |
| $x^{\mathrm{ewma}}_a,\ \alpha$ | 每 adapter 的 EWMA 延迟与平滑因子 | `routeLatencyStore.js` `_alpha`(:27，env `KHY_ROUTE_LATENCY_EWMA_ALPHA`，默认 0.3) |
| $p_a$ | 延迟罚分（整数） | `routeLatencyPenalty.js` `classifyLatency`(:125) / `latencyPenalty`(:168) |
| $\Pi$ | 罚分硬顶 $=$ `healthyPenaltyCeiling` | `latencyPenalty` 的 `Math.max(0, Math.floor(ceiling)-1)`(:188)；`healthyPenaltyCeiling` 定义于 `aiGateway.js:1403`（默认 40） |
| $d(r)\in[0,1]$ | demand 标量 | `routeDemand.js` `scoreDemand`(:253) |
| $\tau\in\{T_0,T_1,T_2,T_3\}$ | 档位（索引越小越强） | `routeDemand.js` `_TIER_IDX`(:31) / `tierFromDemand`(:284)；`autoTierRouter.js:28` `_TIER_TO_MODE` 档名映射 |
| $\mathrm{cost},\ \mathrm{budget}$ | 组合步成本与预算 | `composer.js` `composeRoute`(:38)（cut 1 默认 `budget=Infinity`） |
| $\mathrm{rank}$ | 全局序 $=$ 接缝序 $+$ 相位 | `composer.js` `_rank`(:202)（`SEAM_ORDER[seam] + phase`，:203） |

零硬编码原则：上表每个阈值/权重都经 **env 覆盖 + 命名常量默认值**，默认值与旧行为逐点等价（§10）。

---

## 2. 能力格 $\mathcal L$ 与可行滤子（能力目录）

**定义.** 能力维表冻结于 `capabilityRegistry.js:22` `CAPABILITIES`，共 **13** 维：
`text, code, tool_use, vision, image_gen, video_gen, reasoning, long_context, streaming, embedding, audio, multilingual, synthetic_tool`。
故 $\mathcal L=\{0,1,2,3,4,5\}^{13}$（逐坐标乘积序）。

**落地载体不是一张全格点，而是稀疏部分映射。** 构造时 `{ ...caps }`（`:151`）只复制默认表里
声明过的键；env `GATEWAY_CAPABILITIES_<adapter>`（`:406-423`）与配置文件（`:437-450`）只做
`Object.assign` 增量覆盖，两者都**不补全** 13 维。读取侧统一把缺维当 $0$：
`meetsRequirements` 的 `(caps[cap] || 0) < minScore`（`:177`）、`bestAdaptersFor` 的 `caps[cap] || 0`（`:228`）、
`composer.defaultRequirementsMatcher` 的 `(vector[dim] || 0) < min`（`:161`）。

于是对需求 $q$（$\mathrm{dom}(q)=\mathrm{keys}(q)$ 上的部分映射）定义稀疏提升

$$
x^{+}_d=\begin{cases}x_d & d\in\mathrm{dom}(x)\\ 0 & d\notin\mathrm{dom}(x)\end{cases},
\qquad
\mathrm{Feas}_{\mathcal L}(q)=\{x\in\mathcal L:\textstyle\bigwedge_{d\in\mathrm{dom}(q)} x^{+}_d\ge q_d\},
\qquad
\mathrm{score}(x;q)=\sum_{d\in\mathrm{dom}(q)} x^{+}_d
$$

其中 $\mathrm{dom}(q)$ 是需求**声明**的键集（`Object.entries(requirements)` 的键，`:176`／`:227`）。

**命题 002.1（稀疏读法即可行集）.** `meetsRequirements(x,q)` 为真 $\iff \forall d\in\mathrm{dom}(q):\ x^{+}_d\ge q_d$。
*证明要点*：`:176-181` 对 `Object.entries(requirements)` 逐键执行 `(caps[cap] || 0) < minScore` 的合取，
缺键走 `|| 0` 分支，无额外分支 —— 这正是稀疏提升下的 upset 定义。
*不能说的*：它**不是**"归一化格点上的 upset"。反例：`meetsRequirements('cli', { reasoning: 1 })` 返回
**false** —— `cli` 画像（`:122`）根本没有 `reasoning` 键，`0 < 1`；而若先经 `normalizeCapabilityMatrix`
补全，`reasoning` 会落 $3\ge 1$ 从而通过。⇒ 可行性语义取决于"补全到 3"还是"缺读到 0"，本模块选后者（§9.2）。

**命题 002.2（打分是 $\mathrm{dom}(q)$ 上的线性泛函）.** $\mathrm{score}(x;q)=\langle \mathbf 1_{\mathrm{dom}(q)},x^{+}\rangle$，
故 $\mathrm{dom}(q)$ 之外的维对排序零影响。
*证明要点*：`bestAdaptersFor`（`:227-234`）只对 `Object.entries(requirements)` 的键累加
`totalScore += actual`（`:233`），不做全 13 维求和 ⇒ 非需求维不可能造成偏序翻转。
*与 $\mathrm{supp}(q)$ 的差*：若某需求维 `minScore = 0`，它仍在 $\mathrm{dom}(q)$ 内、仍被累加，却不在
$\mathrm{supp}(q)=\{d:q_d>0\}$ 内 ⇒ 此时 $\mathrm{score}\ne\sum_{d\in\mathrm{supp}(q)}x^{+}_d$。本仓两个内建
生产方都满足 $\min\ge 2$（`TASK_REQUIREMENTS` :130-140、`inferRequirements` :338-386），故实践中
$\mathrm{dom}(q)=\mathrm{supp}(q)$；该分歧只能由调用方手写 `{dim: 0}` 触发。

**命题 002.3（软权重有界）.** `_selectionWeight`（`:263`）返回值 $w\in[0,\,3.5]$；无 `weighting` 时恒 $0$（`:264-266`）。
*证明要点*：三项分别是 `Math.min(1.5, matched * 0.5)` $\le 1.5$（`:281`）、
`1.0 * (1 - reworkRate)` $\in[0,1]$（reworkRate 被钳到 $[0,1]$，`:287-289`；项在 `:292`）、
`1.0 / (1 + activeCount)` $\in(0,1]$（activeCount 非有限或 $\le 0$ 时归 $0$，`:290-291`；项在 `:293`）
⇒ $1.5+1.0+1.0=3.5$。
*不能说的（"软权重不翻转硬序"不是定理）*：capability 总分不是 $[10,30]$，而是
$\sum_{d\in\mathrm{dom}(q)}x^{+}_d$，量级由 $|\mathrm{dom}(q)|$ 决定 —— `conversation: { text: 2 }`（`:139`）
这类 1 维需求的总分就是单个坐标 $\in[2,5]$。取 $q=\{\text{text}:2\}$：`claude` 的 text $=5$ ⇒ 总分 $5$；
`relay` 的 text $=3$（`:125`）⇒ 总分 $3$。给 `relay` 满配软权重（reworkRate $=0$、activeCount $=0$、
skill-tag 命中 3 个）⇒ $3+1.0+1.0+1.5=6.5>5$ ⇒ **硬序被翻转**。`$3.5 \ll 10$` 的比较基准来自
代码注释 `:198`（"capability totals that run 10-30"），是启发式，不是可证前提（§9.2）。
生产实际上界更小：唯一传 `weighting` 的调用点 `tools/AgentTool/index.js:699` 只填 `stats`（`:692`），
skill-tag 项在生产中恒 $0$ ⇒ 实际上界 $2.0$。

**命题 002.4（两套维表互不覆盖）.** `capabilityRegistry.CAPABILITIES`（13 维）与
`styleMatchers.CAPABILITY_DIMS`（11 维）**无子集关系**，且前者从不经后者归一化。
*证明要点*：`capabilityRegistry.js:18-19` 只 `require('fs')` / `require('path')`，全文不 import
`styleMatchers`；`normalizeCapabilityMatrix` 的全仓消费者只有 `styleMatchers.js:471`（模型画像的
`capability_matrix` 字段）与其测试。11 维表独有 `instruction_following / structured_output / speed /
cost_efficiency`，13 维表独有 `image_gen / video_gen / streaming / embedding / audio / synthetic_tool`。
*后果*：需求用到 `image_gen / video_gen / embedding / audio`（`:135-138`）、画像用到
`streaming / synthetic_tool`（`:119-121`）时，这些键在 11 维表里**不存在** ⇒ 若按
$\mathcal L_{\text{style}}$ 建模，这些 $q\notin\mathcal L_{\text{style}}$，$\mathrm{Feas}$ 无定义。
本文档因此以 13 维 `CAPABILITIES` 为格，11 维表降级为另一构件的备注。

**不变量/复杂度.** 硬过滤 $O(|A|\cdot|\mathrm{dom}(q)|)$，软权重 $O(|A|)$（仅在 `weighting` 非空时逐项求值）；
`composeRoute`（`:38`）的稳定排序在 `:106-109`（$O(k\log k)$），背包裁剪在 `:117-129`
（reversible 按 cost 降序 $O(k\log k)$ + $O(k)$ 丢弃）。cut 1 中 vector 默认全满
（`:154-157` `_allMaxVector` 用 `Proxy` 让所有维返回 `MAX_DIM=5`）、budget 默认 `Infinity`，
故筛选与背包两步是**恒等变换**。

**测试锚点.**
- `core/runtime/node/backend/tests/services/capabilityRegistry.weighting.test.js`：**只覆盖命题 002.3 的软权重部分**
  （4 个 test，:8 无权重时 `weight===0` 且 `effective===score`；:21 rework+load 可重排**近等**适配器；
  :37 skill-tag boost $+1.0$；:51 skill-tag boost 封顶 $+1.5$）。**不覆盖 002.1 / 002.2 / 002.4**（§9.2）。
- `core/runtime/node/backend/src/services/domain/catalog/capabilityMatrix/composer.test.js`：budget knapsack
  丢最高成本 reversible 且**永不丢 irreversible**（:155）；cut-1 恒等（:61 all-max 向量 inert）；
  capability gap 排除并报首个缺口（:86）；`SEAM_ORDER` 跨接缝单调（:50）；preset 只做同带内 tiebreak（:69）。
- `core/runtime/node/backend/src/services/domain/catalog/capabilityMatrix/descriptors.test.js`：`requires`
  引用的维度必须存在于 `capabilityRegistry.CAPABILITIES`（:108-120
  `test('requires dimensions exist in the gateway capability registry')`，
  断言 `assert.ok(Object.keys(CAPABILITIES).includes(dim))`）⇒ 格维表单一真源，即命题 002.4 的**单向**保障。

**接入点.** `services/gateway/capabilityRegistry.js`：`CAPABILITIES`(:22) /
`DEFAULT_ADAPTER_CAPABILITIES`(:39) / `TASK_REQUIREMENTS`(:130) / `meetsRequirements`(:171) /
`bestAdaptersFor`(:204) / `_selectionWeight`(:263) / `inferRequirements`(:338) /
`_loadCustomCapabilities`(:404)；`services/domain/catalog/capabilityMatrix/composer.js`：
`composeRoute`(:38) / `_allMaxVector`(:154) / `defaultRequirementsMatcher`(:159) / `_rank`(:202)；
`services/utils/styleMatchers.js`：`CAPABILITY_DIMS`(:16) / `clampInt`(:78) /
`normalizeCapabilityMatrix`(:125)。

---

## 3. 默认罚分基线 —— EWMA、阈值带与有界罚分

**定义.** 每 adapter 维护延迟 EWMA 与分档罚分：

$$
x^{\mathrm{ewma}}_a \leftarrow \alpha\, x + (1-\alpha)\, x^{\mathrm{ewma}}_a,\qquad
p_a=\min\!\big(\mathrm{band}(x^{\mathrm{ewma}}_a),\ \max(0,\lfloor \Pi\rfloor-1)\big)
$$

**分档带与罚分的定义处是 `routeLatencyPenalty.js:102-117` 的 `_tuning()`**，不是 store：
`minSamples:3`、`fastMs:1500`、`slowMs:4000`、`verySlowMs:9000`、`staleMs:1800000`、
`slowPenalty:12`、`verySlowPenalty:22`。
`routeLatencyStore.js` **不定义任何阈值**，它只经 `getStats`(:135) 产出
$\{\mathrm{ewmaMs},\ \mathrm{samples},\ \mathrm{ageMs}\}$（未知 adapter 为
`{ewmaMs:null, samples:0, ageMs:Infinity}`，见其测试 :71）。
分档带：$\text{fast}<1500\le\text{typical}<4000\le\text{slow}<9000\le\text{very\_slow}$，各档罚分 $12/22$（整数）。

**命题 002.5（延迟罚分有界，单笔永不踢出健康集）.** $p_a \le \lfloor\Pi\rfloor-1 < \Pi$
⇒ 单凭延迟一笔不足以把健康通道的累计分推过 `healthyPenaltyCeiling`。
*证明要点*：`routeLatencyPenalty.js:186-190` 的硬顶 `Math.max(0, Math.floor(ceiling)-1)` 在返回前施加，
且 ceiling 非有限正数时不施加额外顶（仅用各档罚分）。`healthyPenaltyCeiling` 定义于
`aiGateway.js:1403`（env `GATEWAY_DEFAULT_ROUTE_HEALTHY_PENALTY_CEILING`，默认 40）；
`score = basePriority * 10 + totalPenalty`（`aiGatewayRoutingMethods.js:640`）、
`healthyDefault = totalPenalty < ceiling`（`:653`）。

**命题 002.6（冷启动与陈旧不误伤）.** $\mathrm{samples}<3$ 或 $\mathrm{ageMs}>1\,800\,000$（30 min）
⇒ $p_a=0$。
*证明要点*：`classifyLatency` 在分档前对样本数、EWMA 有效性、新鲜度做前置门（`:133-141`），
缺一样直接归 `insufficient_data` ⇒ 罚分 0。

**命题 002.7（阈值单调性由构造保证）.** 即使 env 给出乱序阈值，分档序仍满足
$\text{fast}\le\text{typical}\le\text{slow}$。
*证明要点*：`:143-145` 用 `Math.max` 链逐级钳制（`slow = Math.max(t.slowMs, fast)`、
`verySlow = Math.max(t.verySlowMs, slow)`），后一档的下界不可能低于前一档。

**不变量/复杂度.** 每 adapter $O(1)$ 更新、$O(1)$ 查询；EWMA 存储 $O(1)$ 空间（无需保留窗口）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/gateway/routeLatencyPenalty.test.js`：延迟分档
  （`fast:低于 1500ms` :33 / `typical:1500~3999ms` :38 / `slow:4000~8999ms` :43 / `very_slow:≥9000ms` :48）、
  罚分 12/22（`slow → 默认 12` :77 / `very_slow → 默认 22` :81）、
  `ceiling-1` 硬顶（`very_slow(22) 在 ceiling=10 时夹到 9` :85）、健康 ceiling=40 时 22<40 不越线（:89）、
  门关逐字节回退（`门关 → 罚分恒 0` :95）、`buildLatencyReason` 形状（:106）与 fast→null（:114）。
- `core/runtime/node/backend/tests/services/gateway/routeLatencyStore.test.js`：EWMA 递推关系
  （`α=0.3 默认下第二样本 = 0.3*x + 0.7*ewma`，:40）、非法 latency 不污染 EWMA 不涨 samples（:54）、
  `{ewmaMs, samples, ageMs}` 读数形状（`未知 adapter → { ewmaMs:null, samples:0, ageMs:Infinity }`，:71）、
  `_reset`（:85）、绝不抛（:92）。
- `core/runtime/node/backend/tests/services/gateway/routeLatencyAware.e2e.test.js`：**隔离空壳，零覆盖**。
  全文 13 行；第 2-6 行注释声明「原测试因 UTF-8 CJK 乱码损坏、文件停止解析，无本地恢复源，
  故保留为可解析空壳」；`describe` 名为 `tests/services/gateway/routeLatencyAware.e2e - quarantined, no tests`；
  唯一的 `it` 是 `expect(true).toBe(true)`。注释声称记录债务的 `tests/DEBT.md` **实测不存在**
  （`Test-Path` 为 False）。⇒ 端到端延迟感知路由在全仓没有任何真实测试（§9.2）。

**接入点.** `services/gateway/routeLatencyStore.js` `_alpha`(:27) / `getStats`(:135)；
`services/gateway/routeLatencyPenalty.js` `_tuning`(:102) / `classifyLatency`(:125) /
`latencyPenalty`(:168) / `buildLatencyReason`(:217)；
`services/gateway/aiGatewayRoutingMethods.js` `_assessDefaultRouteCandidate`(:438，**定义**；
eligibility 由它决定) / 排序汇总点 `_rankAdaptersForDefaultRoute`(:660，映射行 :666、
filter+sort :668-678) / `_applyUcbRouting` **调用点**(:681)；
`services/gateway/aiGateway.js` `healthyPenaltyCeiling`(:1403)。

---

## 4. UCB1 序贯探索（灰度层）

**定义.** 对每个臂 $a$，

$$
\mathrm{UCB}(a)=\hat\mu_a + c\sqrt{\frac{2\ln N}{n_a}}\cdot\big(1-d_a\big),\qquad
\hat\mu_a=\frac{1}{n_a}\sum_{i=1}^{n_a} r_i
$$

$$
r_i=\begin{cases}\dfrac{r_{\mathrm{ref}}}{\max(\ell_i,\,r_{\mathrm{ref}})} & \text{success 且 }\ell_i\text{ 有限正}\\[2mm] \nu & \text{success 且 }\ell_i\text{ 缺失/非正}\\[2mm] 0 & \text{otherwise}\end{cases}
$$

其中 $\ell_i$ 为第 $i$ 次延迟，$r_{\mathrm{ref}}$ 默认 $8000\,\mathrm{ms}$（`:61-63`），
$\nu=\texttt{neutralSpeed()}$ 默认 $0.5$、env `KHY_UCB_NEUTRAL_SPEED` 有界 $[0,1]$（`:66-68`）
—— 设成 $0$ 时"成功"的回报可以是 $0$，故 success 支实际是**三支**而非两支。
另：`outcomeReward` 用 `outcome.success !== true` 恒等比较（`:97`）⇒ truthy 而非 `true` 的成功
（如 `{success: 1}`）记为失败。

**命题 002.8（无证据必被尝试一次）.** $n_a=0\Rightarrow \mathrm{UCB}(a)=+\infty$，故任何臂在被证据裁决前
至少被拉动一次。*证明要点*：`ucbRouter.js:191-193` 在 `pulls<=0` 时提前返回
`Number.POSITIVE_INFINITY`，不进入均值计算。*边界*：只对进入 `rank` 键集（`:208`）的臂成立；
无 adapter 的候选按中性 $0.5$ 而非 $+\infty$ 处理（§9.2）。

**命题 002.9（经验均值是乘积形式的样本比）.** $r_i\in[0,1]$ 且
$\hat\mu_a=\widehat{P(\text{success})}\cdot\widehat{\mathbb E[\text{speed}\mid\text{success}]}$。
*证明要点*：`recordOutcome`（`:125-134`）只做 `pulls += 1; rewardSum += outcomeReward(...)`，故
$\hat\mu=\frac1n\sum_i r_i$；把求和拆到成功子集即
$\frac{n_{\text{succ}}}{n}\cdot\frac{\sum_{i\in\text{succ}}r_i}{n_{\text{succ}}}$，正是"成功率 × 条件速度期望"的样本比。
`speedReward` 两支都落在 $[0,1]$（`:82-89`；`:66-68` 把 $\nu$ 钳在 $[0,1]$）。
*不能说的*："一致估计"还需 i.i.d./平稳前提，本系统不提供 —— 一臂聚合同 adapter 下多个模型（§9.2），
且 `seedPrior` 的伪计数使早期 $\hat\mu$ 有偏（命题 002.10）。

**命题 002.10（先验永不覆盖证据）.** 若 $n_a\ge w$（先验权重，默认 1），`seedPrior` 直接 return；
否则写入 $n_a=w,\ \sum r=\big(1-\tfrac{\mathrm{index}}{n}\big)w$（$n=1$ 时先验均值 $=1$，尾臂降至 $1/n$）。
*证明要点*：`ucbRouter.js:159-161` 的 `if (arm.pulls >= w) return;` 是唯一守卫 ⇒ 伪计数只填空白臂。
*注意*：尾臂先验均值低至 $1/n$ 是**悲观**伪计数，与 UCB1 证明依赖的"乐观面对不确定性"相反（见下方 regret 段）。

**命题 002.11（冷却折进探索项而非另立罚分）.** $d_a=\min\!\big(1,\tfrac{\mathrm{rem}}{\max}\big)$，
只乘在探索项上 ⇒ 冷却臂的利用项 $\hat\mu_a$ 不变，冷却结束后立刻回到原序。
*证明要点*：`ucbRouter.js:195-197` 的 `mean + explore*(1-damp)`，damp 不进 mean。

**命题 002.12（min-max 归一化保序）.** `normalizeUcb` 给 $u=\frac{v-\min}{\max-\min}$；
$+\infty\to 1$，$\max-\min\le 0\to 0.5$ ⇒ 归一化是保序变换，不改变臂间相对次序。
*证明要点*：`enhancedModelSelector.js:62`；跨度退化时取中值是唯一不引入虚假极值的选择。

**不变量/复杂度.** `rank` 对传入键集排序 $O(|A|\log|A|)$（`:207-219`）；臂状态是纯进程内存
`_arms` Map（`:106`），无持久化。

> **regret 界不声称（纠正记录）。** 本文档早期版本写"regret 期望 $O(\ln T)$ 次线性（UCB1 经典结论）"。
> Auer–Cesa-Bianchi–Fischer 的 $O(\log T)$ 只对**标准 UCB1 指数 + 平稳有界回报**成立；本实现有三处
> 偏离，无一被论证：① 指数是 `mean + explore*(1-damp)`（`:195-197`），探索项被一个**时变**的
> 冷却系数乘缩，不在标准分析内；② `seedPrior`（`:143-166`）写入伪计数
> $n_a=w,\ \sum r=\mathrm{priorMean}\cdot w$，尾臂先验均值低至 $1/n$ ⇒ **悲观**面对不确定性；
> ③ $N$ 只累计本次 `rank` 传入的键子集（`:218`），不是全局轮数。
> ⇒ 本域**不声称任何 regret 界**。§9.2 的"regret 断言是一次快照"随之升级为
> "界本身不适用于本实现"。

**测试锚点.** `core/runtime/node/backend/tests/services/ucbRouter.test.js`：
- reward 形状：失败恒 $0$（:41 `failure earns zero reward regardless of latency`）、
  速度项 $r_{\mathrm{ref}}/\max(\ell,r_{\mathrm{ref}})$ 且对延迟单调不增（:47）、
  成功但缺延迟取中性 $0.5$（:57 `earns the neutral mid credit`）；
- UCB1 公式逐项相等（:64 `value = mean + c·sqrt(2 ln N / n) for a pulled arm`）；
  探索常数 env 可调（:84）；
- 未拉动臂压过任何已拉动臂（:99 `an unpulled arm outranks any pulled arm`，命题 002.8）；
- regret-per-round 随 $T$ 下降且最优臂主导 pull 分布（:179-196）；该测试用确定性 LCG
  （乘子 1664525、增量 1013904223，定义在 :24-30，`runBandit` 在 :159）替代 `Math.random`
  —— 这是**单种子经验观测**，不是分布意义的收敛证明；
- cooldown 只折入探索项（:108 `a cooling arm is damped below an identical non-cooling arm`
  与 :126 `cooldownDamp is 0 when idle`，命题 002.11）；
- 零证据时跟随钉选顺序（:134）；先验不覆盖已采样臂（:142 `prior never overwrites a well-sampled arm`，命题 002.10）；
- $c$ / `refLatency` / `priorWeight` / `neutralSpeed` 全 env 可调。
`core/runtime/node/backend/tests/enhancedModelSelector.test.js`：$0.6/0.4$ overallScore（:161
`overallScore = specialty×0.6 + cost×0.4`）、$0.3/0.7$ 混合（:185
`blended = ucbNormalized×0.3 + overallScore×0.7`）、$+\infty\to 1.0$ 保留强制首试（:272）、
全等 $\to 0.5$（:284）、无 adapter 候选中性 $0.5$ 不按 $+\infty$（:299）。

**接入点.** `services/gateway/ucbRouter.js`：`explorationConstant`(:54) / `speedReward`(:82) /
`outcomeReward`(:96) / `_arms`(:106) / `_armKey`(:109) / `recordOutcome`(:125) /
`seedPrior`(:143) / `cooldownDamp`(:175) / `ucbValue`(:188) / `rank`(:207)；
`services/gateway/aiGatewayRoutingMethods.js`：`_ucbRoutingEnabled`(:706，env `KHY_UCB_ROUTING` 默认 `'false'`) /
`_applyUcbRouting`(:710，**定义**，只重排 eligible，eligibility 仍由罚分器定) /
`_recordAdapterOutcome`(:748，门关时整体 no-op)；
`services/enhancedModelSelector.js`：`normalizeUcb`(:62) / `W_SPECIALTY=0.6`(:35) / `W_COST=0.4`(:36) /
`W_UCB=0.3`(:37) / `W_OVERALL=0.7`(:38)，混合式
$\mathrm{blended}=0.3\,u+0.7\,(0.6\,\mathrm{specialty}+0.4\,\mathrm{costEff})$（:175 与 :200）。

---

## 5. 健康账本 —— TTL / 滑窗有限状态机

**定义.** 账本以 `(adapter, model)` 为键，状态机
$\{\text{ok},\text{tripped},\text{broken},\text{probe-due}\}$，配置冻结于
`modelHealthLedger.js:46` `DEFAULT_CFG`（字段名以代码为准）：
`brokenTtlMs` $=30\,\mathrm{min}$、`transientWindowMs` $=60\,\mathrm{s}$、`transientStrikes` $=3$、
`transientCooldownMs` $=60\,\mathrm{s}$、`channelExhaustedRounds` $=3$。
壳侧覆盖经 `_cfg`（`:115-117`）合并，非有限或负值回落默认值。transient 事件按窗口计数，
permanent 事件写 $\mathrm{until}=\mathrm{at}+\mathrm{brokenTtlMs}$。

**命题 002.13（单次 transient 不拉黑）.** 滑窗 $\mathrm{transientWindowMs}$ 内 hits $<3$ ⇒ 状态不进入 `tripped`。
*证明要点*：`recordOutcome`(:133) 用窗口内 hits 计数后与 `transientStrikes` 比较，未达阈值不置位。

**命题 002.14（到期不自动解禁）.** `broken` 到期后转 `probe-due` 而非 `ok` ⇒ 复活必须由探活证据驱动。
*证明要点*：`statusOf`(:213) 的 `:228` 分支 `now < Number(e.until || 0) ? 'broken' : 'probe-due'`
只降级到探活态，不回到可选态。

**命题 002.15（一次成功即清账）.** success 事件直接 `delete entries[key]` ⇒ 上游恢复可即时重建信任。
*证明要点*：`recordOutcome` 对 success 不做衰减累加而是整键删除（`:153-157`）⇒ 信任函数是阶跃复位
而非指数爬升。

**不变量/复杂度.** 账本读写均摊 $O(1)$；`brokenRounds`(:270) 供壳做整渠道降权的连续轮次计数；
模块**绝不抛**（坏输入静默忽略）—— 这是它作为可观测部件的安全边界。

**测试锚点.** `core/runtime/node/backend/tests/services/gateway/modelHealthLedger.test.js`：
`(adapter,model)` 粒度（:43 `keyOf: lowercases and trims`）、permanent TTL 到期转 probe-due
且 success 清账（:49）、单次 429 绝不拉黑而窗口内第 3 击 trip（:64
`ONE 429 never blacklists; 3rd strike within window trips`）、ignore 类不改账本（:81）、
探活失败延长 broken 并累计轮次（:92）、门关全 no-op（:110）、绝不抛（:121）、确定性（:130）。
`core/runtime/node/backend/src/services/gateway/autoModelRouting.test.js`（及 `.capability` / `.rotation` 变体）：
S1 观察者契约。

**接入点.** `services/gateway/modelHealthLedger.js`：`DEFAULT_CFG`(:46) / `_cfg`(:115) /
`recordOutcome`(:133) / `statusOf`(:213) / `brokenRounds`(:270)；
`services/gateway/autoModelRouting.js` 文件头契约注释（S1 观察者：候选池 TTL `600000` ms
由 `_poolTtlMs` :44 给出、单 adapter 枚举上限 `5000` ms 由 `_listTimeoutMs` :47 给出；
rank 只把分歧样本落 `.khy/ruleguard/auto-route.jsonl`，**不写 `options.model`**）；
`services/gateway/aiGatewayRoutingMethods.js` 的 cooldown 读数 `_getRecentFastFail`。

---

## 6. demand 标量化与档位格

**定义.** 把请求压成一个标量再量化成档位：

$$
d=\mathrm{clamp}_{[0,1]}\Big(\sum_i w_i f_i\Big),\qquad
\tau=\mathrm{tierFromDemand}(d),\qquad
\tau \leftarrow \mathrm{band}\big([\tau_{\mathrm{floor}},\tau_{\mathrm{ceiling}}]\big)
$$

档位索引 `_TIER_IDX = {T0:0, T1:1, T2:2, T3:3}`（`:31`），索引更小 $=$ 档更强。
档带出自 `config/models/routing-modes.json` `demand_tier_bands`：
$T_3[0,0.20]\ /\ T_2[0.20,0.45]\ /\ T_1[0.45,0.72]\ /\ T_0[0.72,1.0]$。
风险项是**单轮内**只上抬的 join：

$$
\mathrm{raise}(\tau,t)=\underset{\text{索引更小}}{\arg\min}\ \{\tau,t\}
$$

**命题 002.16（demand 是饱和线性读出，不是天然有界）.** `scoreDemand`（`:253-281`）的八类项
性质不同，**不存在配置无关的上界**：
- 被 `Math.min` 截断的：`fileRefs` $\le 0.2$（`:271`）、`turnDepth` $\le 0.1$（`:272`）、
  `toolFails` $\le 0.3$（`:273`）—— 上界与权重无关；
- 未截断、直接加权的：`codeBlock`（`:268`，默认 0.22）、`logBlock`（`:269`，0.14）、
  `longContext`（`:270`，0.20）、`irreversible`（`:274`，0.25）—— 权重配多大就加多大；
- flag 项 `for (const f of features.flags || []) s += num(fw[f], 0)`（`:275`）——
  **权重与命中数双双无上界**。

按出厂权重（`demand_weights`：`codeBlock .22 / logBlock .14 / longContext .20 / fileRefs .10 /
turnDepth .05 / irreversible .25 / toolFails .12 / hasImage 0`，flags `high_risk .30 / debug .22 /
implement .18 / repo_arch .20 / strict_format .06`）：数值七项全中 ⇒
$0.22+0.14+0.20+0.20+0.10+0.30+0.25=1.41>1$；再叠加五个 flag ⇒ $+0.96$，合计 $\approx 2.37$。
⇒ **"和天然有界"为假**；$d\in[0,1]$ 只来自 `:277` 的 `_clamp01`，是**事后饱和**。
正确的数学形态是**带饱和的线性读出**（saturating linear readout）：没有构造性上界，
只有"clamp 会把 $\ge 1$ 的部分压平"这一饱和点。

**命题 002.17（已激活特征的坏权重 ⇒ 整份 demand 退中性 0.5）.** 若某个**已激活**特征的权重非有限，
则整份 demand 返回 $0.5$。
*证明要点*：`num()`（`:258-266`）在权重非有限时置 `broken = true` 并返 0，`:276` 的
`if (broken) return 0.5` 在打分结束后统一回落 ⇒ fail-closed 到中档，不猜高不猜低。

**命题 002.18（坏权重退化是惰性的，不存在预扫描）.** 未激活特征上的坏权重**从不被读取**，
`broken` 保持 false，$d\ne 0.5$。
*证明要点*：`num()` 只在对应特征激活时才被求值：`codeBlockChars > 0`（`:268`）、
`logBlockChars > 0`（`:269`）、`chars >= 6000`（`:270`）、`fileRefs > 0`（`:271`）、
`turnIndex > 0`（`:272`）、`toolFails > 0`（`:273`）、`irreversible`（`:274`）、
以及只对已命中 flag 的循环（`:275`）。反例：`demand_weights.toolFails='x'` 且首轮 `toolFails=0`
⇒ 不退化。代码里没有任何"先校验权重有限性"的预扫描；另一条 fail-closed 通路是 `:278-280` 的
try/catch（抛异常才落 0.5）。

**命题 002.19（tier 单轮内只上抬，且抬升被 band 收束）.** $\mathrm{raise}$ 永不降档；且
$\tau$ 的任何抬升都被收束回 $[\tau_{\mathrm{floor}},\tau_{\mathrm{ceiling}}]$。
*证明要点*：`_raise`(:298) 取 `_TIER_IDX` 更小者；`decide`(:313) 的 `:345-346`
`<_TIER_IDX[tier] < mode.ceilingIdx> → ceiling`、`> mode.floorIdx → floor` 是两道夹逼。
*边界*：`_raise` 是**单次决策内的 join**，不是轨迹级单调约束；band 收束本身会把档位往下拉
（需求判 $T_0$ 而模式 ceiling $=T_1$ ⇒ 落到 $T_1$），且 `:22` 的文件头纪律明确
「历史位只放外部可验证事实，绝不引用『上一轮路由器自己判的档』」（opensquilla 的 sticky_tier
正是因此被关掉）⇒ 每轮决策互相独立，不存在跨 $t$ 的只上棘轮。

**不变量/复杂度.** `scoreDemand` / `tierFromDemand` / `_raise` 均 $O(1)$（flag 循环 $O(|\text{flags}|)$）；
四道 pass 的执行序是固定的 admission（硬约束）$\to$ demand 打分 $\to$ risk 只上抬 $\to$ band 收束
⇒ 后三道不可能推翻第一道。

**测试锚点.**
- `core/runtime/node/backend/src/services/gateway/routeDemand.test.js`：四道 pass；
  band 收束在两端都生效（:46 `经济档永远到不了 T0，无论输入多吓人`、:58 `极致档恒 T0：band 收束在两端都生效`）；
  多模态是硬约束不是权重（:63 `多模态是硬约束，不是权重`）；
  trivial 短路要求「无任何 flag 命中」而非「很短」（:70）；
  坏权重/异常退 $0.5$ 且不落 0（:88 `打分内部异常落中间值 0.5，不落 0`、:100 `打分器抛异常落中间值 0.5，不落 0(catch 路径)`）；
  确定性（:117）与绝不抛（:127）；:170/:209/:239 三条自述 demand 事实上接近 query-only
  —— 覆盖命题 002.16（饱和与有界性仅经 `_clamp01` 间接体现）/ 002.17 / 002.18 / 002.19。
- `core/runtime/node/backend/src/services/gateway/autoTierRouter.test.js`：档位映射
  `T3/T2→经济、T1→性能、T0→极致`（:30 `映射矩阵：T3/T2→经济、T1→性能、T0→极致，基线理由标注 demand→tier→档名`）；
  刻意不二次打分（避免两套判断）；前置校验 demand/tier 非法 → null（:55）；
  **`T0` 只来自 $d\ge 0.72$ 或 hard 短路 `admitTier=ceiling`**（其文件头 :12-17 自述
  "decide 的 minHits 抬档止于 T1/T2，从不产生 T0；T0 只来自 demand ≥ 0.72 或 hard 短路"）。

**接入点.** `services/gateway/routeDemand.js`：`_TIER_IDX`(:31) / `scoreDemand`(:253) /
`tierFromDemand`(:284) / `_raise`(:298) / `decide`(:313)；
`services/gateway/autoTierRouter.js`：`_TIER_TO_MODE`(:28) / demand.tier $\to$ 档名映射；
`core/runtime/node/backend/config/models/routing-modes.json`：`demand_weights` / `demand_tier_bands`。

---

## 7. 账号均衡、失败排序与规则字典序

**定义.**
（a）Power-of-two-choices：从账号池取两个样本，第二样本撞车时以 $(i+1)\bmod n$ 兜底 ⇒ 两候选
**恒互异**，取 `_lessLoaded` 者；
（b）失败排序：对失败尝试按 `isCachedSkip(a)` 做**稳定二分**，缓存跳过者归后组；
（c）路由规则：字典序优先，精确匹配先于前缀匹配、同长度按模式串长度降序。

**命题 002.20（P2C 的两候选恒互异 —— 仅此一条）.** 第二样本索引以 $(i+1)\bmod n$ 兜底 ⇒ $i\ne j$ 恒成立。
*证明要点*：`accountSelector.js:91-95`：`i` 与 `j` 各自独立抽；`j === i` 时兜底
`j = (i + 1) % list.length`，对 $n\ge2$ 必有 $j\ne i$。
*不能说的*：Azar–Broder–Karlin–Upfal 的 $\Theta(\ln\ln N)$ 最大负载结论需要**两个独立均匀样本**
加"取轻者"，互异只是必要条件。兜底分支使 $j$ 对 $i$ **确定依赖**（撞车时 $j$ 不再随机），
且负载键 `loadKey`（`:42-51`）是 `last_used_at`／`created_at` **时间戳代理**而非在飞请求数
⇒ 该界不适用于本实现（§9.2）。

**命题 002.21（稳定二分的缓存跳过）.** `isCachedSkip` 为真 ⇒ 该尝试归后组，且稳定排序保持组内相对序。
*证明要点*：`failureReasonRanking.js:91-113` `rankFailedAttempts` 的二分判据在 `:102` 调
`isCachedSkip`（`:64`）；`:99-109` 把 attempts 分进 `live` / `cached` 两个数组（各自保插入序）后
`live.concat(cached)`，只分组不改写元素 ⇒ 相对次序守恒。
*判据细节*：`isCachedSkip` 优先看显式 `virtualSkip === true`（`:69`），兜底是
`statusCode` 缺省（0/空）**且**文本命中 `recent … failure cached` 特征（`:72-78`）；
有真实 HTTP 码即使文本含 cached 字样仍判 live（`:74-76`）。

**命题 002.22（路由规则字典序）.** 非前缀规则先于前缀规则；同长度按匹配串长度降序 ⇒ 解析结果唯一。
*证明要点*：`modelRouter.js` `normalizeRouteRules`(:170) / `findRouteRule`(:216) 在查表前完成排序，
`resolveModelRoute`(:272) 的三层解析（显式钉选 $\to$ route map $\to$ 内置族）在同一序上取首个命中。

**不变量/复杂度.** P2C 取 $O(1)$ 次抽样；规则查找 $O(\log m)$（$m$ 为规则数）或线性扫，二者都远小于
请求路径其余开销。账号池负载是 `last_used_at` 的**时间代理**，不是在飞请求数（§9.2）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/accountSelector.test.js`：`last_used_at` 负载语义
  （:33 never-used 最轻、:37 越近越重、:43 回落 `created_at`）、LRU 选最旧（:50）、
  同负载按 id 确定 tie-break（:59）、重复 LRU 是 round-robin 完美均衡（:68）、
  **P2C 离散度小于纯随机**（:103 `P2C spread is smaller than uniform-random spread`）、
  `selectPowerOfTwo` 两候选恒互异含退化尺寸（:119）、策略 env 可调（:142）、空池 → null（:162）。
- `core/runtime/node/backend/tests/services/gateway/failureReasonRanking.test.js`：`isCachedSkip` 全部分支
  （:26 virtualSkip 显式标记、:30 真实 429 → false、:44 statusCode 0 且文本命中 cached → true(兜底)、
  :58 有真实 HTTP 码即使文本含 cached 仍 live 优先、:65 绝不抛）；
  `rankFailedAttempts` 陈旧缓存 404 让位本轮 live 429（:74）、稳定分区组内保序（:82）、
  不 mutate 入参（:91）、单元素/空数组原样浅拷贝（:100）、门关逐字节回退插入序（:118）。
- `core/runtime/node/backend/tests/modelRouter.test.js`：显式 `adapter/model` 与别名（:18/:28）、
  exact route-map 覆盖（:35）、前缀覆盖（:51）、默认偏好 adapter（:65）、codex 族不进通用
  OpenAI 回退（:79）、env 文本解析（:91）。

**接入点.** `services/accountSelector.js`：`loadKey`(:42) / `_lessLoaded`(:59) / `selectLru`(:72) /
`selectPowerOfTwo`(:86) / `defaultPolicy`(:99)（`KHY_ACCOUNT_BALANCE_POLICY`，默认 `'p2c'`）；
`services/gateway/failureReasonRanking.js`：`isCachedSkip`(:64) / `rankFailedAttempts`(:91)；
`services/gateway/modelRouter.js`：`normalizeRouteRules`(:170) / `findRouteRule`(:216) /
`resolveModelRoute`(:272)。

---

## 8. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/%5BDESIGN-ARCH-002%5D%20Khyos-CB-SSP-数学建模与实现映射.md) §1 的单步代价

$$
g(s,a,s')=\lambda_{\text{time}}\Delta t+\lambda_{\text{tok}}\Delta\text{tok}+\lambda_{\text{cost}}\Delta\text{cost}
+\lambda_{\text{risk}}\mathrm{Risk}+\lambda_{\text{irrev}}\mathrm{Irrev}
$$

本域的构件与 $J$ 的对应关系分三类：

**（一）是 $J$ 的分量（可直接折进标量）.**
- $\lambda_{\text{time}}\Delta t$：`routeLatencyStore` 的 EWMA 与 `routeLatencyPenalty` 的分档罚分是
  $\Delta t$ 的可测代理；`ucbRouter.speedReward` 的 $r_{\mathrm{ref}}/\max(\ell,r_{\mathrm{ref}})$
  是同一个 $\Delta t$ 的归一化形态。两者一个走罚分、一个走回报，**尚未对齐到同一把尺**。
- $\lambda_{\text{cost}}\Delta\text{cost}$：`enhancedModelSelector` 的 `costEfficiency` 与 `composer` 的 `cost` 是成本分量。
- $\lambda_{\text{tok}}\Delta\text{tok}$：本域**没有**任何载体（token 增量不在路由决策的读数里）—— 属缺口。

**（二）是约束（不是 $J$ 的项，而是可行域/夹逼）.**
- 能力滤子 $\mathrm{Feas}_{\mathcal L}(q)$ 与健康集 $\mathrm{Healthy}(t)$：这是
  `[DESIGN-ARCH-002]` 中 $\Pi_{\mathcal C}$ 在本域的对应物 —— 把 $A_{\text{full}}$ 裁到 $A(s)$。
- demand 的 band $[\tau_{\mathrm{floor}},\tau_{\mathrm{ceiling}}]$ 与 admission 硬约束：档位的可行区间夹逼。
- tier 只上抬（`_raise`）：这是 $\lambda_{\text{risk}}\mathrm{Risk}$ 的**保守下界执行**，
  但只在**单轮内**生效（命题 002.19 的边界）—— 风险只允许把本轮动作往强档推，不允许往弱档拉，
  也不构成跨轮的棘轮。
- `composer` 的 `isReversible:false` 永不丢：$\lambda_{\text{irrev}}\mathrm{Irrev}$ 的硬形式。

**（三）是终势 $\Phi$ 的近亲.**
- `autoTierRouter` 的 hard 短路 `admitTier=ceiling`（$T_0$）与 $d\ge 0.72$：相当于在路径中途
  提前做一次终势判定，把"这题必须上最强"前移。
- `modelHealthLedger` 的 `probe-due` 不自动解禁：复活需要额外证据，对应 $\Phi$ 中不可逆分量的
  "未验证不计通过"。

**未统一之处（诚实记账）.** 本域**没有任何一处代码显式计算 $J$**：$\lambda$ 五个权重在本域没有对应 env，
各构件各自优化自己的标量（罚分序、UCB 指数、demand 标量、blended 分数），彼此不可比、也未做加权合成。
本域与 CB-SSP 目前是"同一套术语、各自为政"，$J$ 的统一在本域只有语义映射，没有实现映射。

---

## 9. 未建模项与缺口台账

### 9.1 已实现且有性质证明

| 项 | 性质 | 证明载体 |
|---|---|---|
| UCB1 指数三项式（形式相等、无证据必试、先验不覆盖、冷却只折探索项） | 002.8 / 002.10 / 002.11 | `tests/services/ucbRouter.test.js` |
| 回报乘积形式与 $[0,1]$ 有界性 | 002.9 | `tests/services/ucbRouter.test.js` |
| 延迟罚分有界性与冷启动/陈旧保护 | 002.5 / 002.6 / 002.7 | `tests/services/gateway/routeLatencyPenalty.test.js` |
| EWMA 递推与读数形状 | §3 定义 | `tests/services/gateway/routeLatencyStore.test.js` |
| 罚分基数形状与硬顶读数（**本轮已亲验**） | §3 命题 002.5 | `aiGatewayRoutingMethods.js:640` `score = basePriority*10 + totalPenalty`；`aiGateway.js:1403` `healthyPenaltyCeiling`（默认 40）；`:653` `healthyDefault` |
| 健康账本 TTL/滑窗 FSM | 002.13 / 002.14 / 002.15 | `tests/services/gateway/modelHealthLedger.test.js` |
| demand 坏权重安全退化与只上抬/band 收束 | 002.17 / 002.18 / 002.19 | `src/services/gateway/routeDemand.test.js` |
| 档位映射与 T0 来源 | §6 | `src/services/gateway/autoTierRouter.test.js` |
| 软权重有界性（单 tag $\le 1.5$、合计 $\le 3.5$） | 002.3 | `tests/services/capabilityRegistry.weighting.test.js` |
| 背包裁剪不可逆保护与 cut-1 恒等性 | 第 2 节不变量 | `src/services/domain/catalog/capabilityMatrix/composer.test.js` |
| 能力维表单一真源（单向） | 002.4 | `src/services/domain/catalog/capabilityMatrix/descriptors.test.js` |
| P2C 两候选恒互异 | 002.20 | `tests/services/accountSelector.test.js` |
| 缓存跳过稳定分组 | 002.21 | `tests/services/gateway/failureReasonRanking.test.js` |
| 规则解析序 | 002.22 | `tests/modelRouter.test.js` |
| 线性标量化保序 | 002.12 | `tests/enhancedModelSelector.test.js` |

### 9.2 已实现但性质未证明（或只被部分证明）

| 缺口 | 现状 |
|---|---|
| **UCB1 regret 界不适用** | 指数含时变冷却乘缩（`ucbRouter.js:195-197`）、`seedPrior` 是悲观伪计数（`:143-166`，尾臂先验均值低至 $1/n$）、$N$ 只累计传入键子集（`:218`）⇒ Auer–Cesa-Bianchi–Fischer 的 $O(\log T)$ 三处前提全部落空，本域不声称任何 regret 界；`ucbRouter.test.js:179-196` 只是单 LCG 种子的经验观测 |
| **UCB1 默认不生效** | `KHY_UCB_ROUTING` 默认 `'false'` ⇒ regret 保证只活在测试与灰度里，「数学灵魂」与「默认行为」脱钩 |
| **P2C 的 $\Theta(\ln\ln N)$ 不适用** | 兜底使第二样本对第一样本确定依赖（`accountSelector.js:93-95`），且负载是 `last_used_at`/`created_at` 时间戳代理（`:42-51`）而非在飞请求数 ⇒ ABKU 界不成立；`accountSelector.test.js:103` 只断言"P2C 离散度小于纯随机"，不断言最大负载量级 |
| **臂粒度是 adapter 不是 model** | 同一 adapter 下所有模型共享 `pulls`/`rewardSum`；`enhancedModelSelector.test.js:299`（`没有 adapter 的候选拿中性 0.5(不按 +Infinity 屠榜)`）自认无 adapter 候选中性 $0.5$ 而非 $+\infty$（破坏命题 002.8 的一般形式） |
| **bandit 状态无持久化** | `_arms` 是纯进程内存 Map，无 schema，重启即重新学；多进程/多实例下状态不共享 |
| **常数全部手设** | $c=1$、$r_{\mathrm{ref}}=8000$ ms、$w=1$、$\nu=0.5$、$\alpha=0.3$、罚分 $12/22$、阈值 $1500/4000/9000$、权重 $0.6/0.4/0.3/0.7$、demand 权重与档带无拟合、无敏感性分析（`demand_weights._why` 自标 `calibration: hand-set`） |
| **健康账本是 S1 观察者** | `modelHealthLedger` 双写真实生效，但 `rank[0]` 不写进 `options.model`，只落 `.khy/ruleguard/auto-route.jsonl` 分歧样本 ⇒ 健康数学尚未真正改道 |
| **demand 特征大面积无生产方** | `ctxRatio` / `estCtxTokens` / `toolFails` / `turnIndex` 零生产赋值点（`routeDemand.js:348-352` 自查注释自认）⇒ demand 事实接近 query-only，pass C 的执行状态抬档空转 |
| **demand 特征和的有界性为假** | 命题 002.16：`codeBlock/logBlock/longContext/irreversible` 未截断，flag 项权重与命中数双双无上界；$d\in[0,1]$ 仅由 `_clamp01`（`:277`）事后施加，不是构造性有界 |
| **坏权重退化完全静默且是惰性的** | 坏需求权重 → $d=0.5$ 无任何日志/计数，配置坏了看不出来；且未激活特征的坏权重根本不触发（命题 002.18） |
| **能力格是稀疏 0 默认，不是归一化 3 默认** | `capabilityRegistry.js:18-19` 只 require `fs`/`path`，从不 import `styleMatchers`、从不调 `normalizeCapabilityMatrix`；缺维读作 0（`:177`/`:228`）⇒ 命题 002.1 是稀疏读法下的可行集，不是归一化格点上的 upset |
| **11 维冻结表与 13 维注册表互不覆盖** | `styleMatchers.CAPABILITY_DIMS`（11 维）只服务模型画像 `capability_matrix`（`styleMatchers.js:471`）；`capabilityRegistry.CAPABILITIES`（13 维）才是本模块键空间；二者无子集关系，跨表建模即出现 $q\notin\mathcal L$ |
| **命题 002.1 全仓零测试** | `meetsRequirements` 在 `core/runtime/node/backend` 下只命中定义处（`capabilityRegistry.js:171`）与 `autoModelRouting.js:512` 的**注释**，`tests/` 下零命中 |
| **命题 002.2 无专属测试** | `capabilityRegistry.weighting.test.js` 4 个 test 全部关于软权重；没有任何关于"打分是 $\mathrm{dom}(q)$ 上线性泛函"的断言，`minScore=0` 维被累加这一分歧无测试覆盖 |
| **软权重可翻转硬序** | 命题 002.3 的反例：$q=\{\text{text}:2\}$ 时 `relay` $3+3.5=6.5$ > `claude` $5$；`[10,30]` 是代码注释（`capabilityRegistry.js:198`）的启发式，不是可证前提；生产调用点只填 `stats`（`tools/AgentTool/index.js:692`）故实际上界 2.0 |
| **端到端延迟感知路由零覆盖** | `tests/services/gateway/routeLatencyAware.e2e.test.js` 是隔离空壳（13 行、唯一 `it` 是 `expect(true).toBe(true)`），其注释声称记录债务的 `tests/DEBT.md` 实测不存在 |
| **capabilityMatrix 的 requires 全 inert** | cut 1 中 vector 默认 all-max、budget 默认 `Infinity` ⇒ 筛选与背包恒等；`composer.test.js:61` 只断言其 inert，「弱模型 shed 能力」的 cut 2 路径无生产接线 |

### 9.3 仅是提案（**不得当作事实引用**）

| 提案 | 状态 |
|---|---|
| 代价-延迟帕累托前沿 | 代码中 cost 与 latency 被加权求和成一个标量再排序，前沿从未被显式计算，Pareto 支配关系不存在 |
| Thompson sampling / Beta-Bernoulli 后验 | 先验是确定性 pseudo-count（`pulls=w, rewardSum=priorMean·w`），不是概率后验，给不出"第 $p$ 分位最优臂" |
| UCB1 的 $O(\log T)$ regret 界 | 见 9.2 第一行：三处实现偏离使经典界的前提全部落空；本域只声称指数形式相等与无证据必试 |
| P2C 的 $\Theta(\ln\ln N)$ 最大负载界 | 见 9.2：样本非独立 + 负载是时间戳代理；只声称两候选恒互异 |
| 能力格的度量/距离 | 13 维只有逐维 clamp 与风格距离（`styleDistance`），没有 capability 向量的范数或核 ⇒ "模型间有多接近"不可量化 |
| 跨轮 tier 只上棘轮 | `routeDemand.js:22` 明确「历史位只放外部可验证事实，绝不引用『上一轮路由器自己判的档』」；band 收束（`:345-346`）还会把档位往下拉 ⇒ 该约束在代码里没有载体 |
| `[DESIGN-ARCH-003]` §4.C-4 统一断路器三态机 | 本轮未确认是否落地；若未落地则本域的 FSM 只有 `modelHealthLedger` 一处，无统一断路器 |
| `[DESIGN-ARCH-003]` §4.D 约束格 $\langle\{\bot,\mathrm{SOFT},\top\},\sqsubseteq\rangle$ | 未发现任何代码实现；本域的"约束"是能力滤子与 band 夹逼，不是该三值格 |
| $\lambda$ 五权重 env 化（$J$ 的统一实现） | 本域无对应 env，无实现映射（见 §8） |

---

## 10. 零硬编码原则

本域所有阈值、权重、时间片、格位取值一律经 **env 覆盖 + 命名常量默认值**两层，
默认值与旧行为**逐点等价**：`KHY_UCB_ROUTING`（默认 `'false'`）、`KHY_UCB_NEUTRAL_SPEED`（0.5，有界 $[0,1]$）、
`KHY_UCB_PRIOR_WEIGHT`（1）、`KHY_UCB_EXPLORATION`（1）、`KHY_UCB_REF_LATENCY_MS`（8000）、
`KHY_ROUTE_LATENCY_EWMA_ALPHA`（0.3，非有限或越界回落 0.3）、
`KHY_ROUTE_LATENCY_AWARE`（默认开）、`KHY_ROUTE_LATENCY_MIN_SAMPLES`（3）、
`KHY_ROUTE_LATENCY_FAST_MS`（1500）、`KHY_ROUTE_LATENCY_SLOW_MS`（4000）、
`KHY_ROUTE_LATENCY_VERY_SLOW_MS`（9000）、`KHY_ROUTE_LATENCY_STALE_MS`（1800000）、
`KHY_ROUTE_LATENCY_SLOW_PENALTY`（12）、`KHY_ROUTE_LATENCY_VERY_SLOW_PENALTY`（22）、
`GATEWAY_DEFAULT_ROUTE_HEALTHY_PENALTY_CEILING`（40）、
`GATEWAY_CAPABILITIES_<adapter>`（JSON 增量覆盖，不补全 13 维）、
`KHY_AUTO_MODEL_HEALTH_AWARE`（默认开，S1 观察者形态）、`KHY_AUTO_MODEL_POOL_TTL_MS`（600000）、
`KHY_AUTO_MODEL_LIST_TIMEOUT_MS`（5000）、`KHY_ACCOUNT_BALANCE_POLICY`（默认 `'p2c'`）、
`KHY_ENHANCED_MODEL_SELECT`（默认关）。非有限 env 一律回落到命名常量默认值，
绝不把 `NaN`/越界值泄进公式（`routeLatencyStore._alpha`、`routeLatencyPenalty._tuning`、
`routeDemand.scoreDemand`、`modelHealthLedger._cfg`、`enhancedModelSelector` 的权重表都是这一模式）。
灰度构件的门关闭时必须是**逐字节回退**到罚分序
（`_ucbRoutingEnabled` 为假时 `_applyUcbRouting` 原样返回、`_recordAdapterOutcome` 整体 no-op；
`KHY_ROUTE_LATENCY_AWARE` 为假时罚分恒 0、理由恒 null），
这是"新增数学构件不改变默认行为"的可验证判据。

---

## 11. 修订账（对抗复核 17 项逐条处置）

| # | 复核指出的问题 | 处置 |
|---|---|---|
| 1 | 002.3 证明要点"三项和 $\le 3.0$"与自列上界矛盾 | **改对**：真上界 $1.5+1.0+1.0=3.5$，正文与证明要点均已改正（§2 命题 002.3） |
| 2 | "capability 总分落在 $[10,30]$ ⇒ 软权重不翻转硬序" | **改对 + 入台账**：总分实为 $\sum_{d\in\mathrm{dom}(q)}x^{+}_d$，1 维需求时是单坐标 $\in[2,5]$；给出可复现反例（`relay` $3+3.5=6.5$ > `claude` $5$），结论降级为"软权重有界 $\le 3.5$"，"不翻转硬序"移入 §9.2 |
| 3 | $\mathcal L=\mathbb Z_6^{11}$ + `normalizeCapabilityMatrix` 回落 3，与 `(caps[cap]\|\|0)` 矛盾；需求含 11 维表外键 | **改对 + 入台账**：格重定义为 13 维 `CAPABILITIES`；新增命题 002.4 证明两表互不覆盖且 `capabilityRegistry` 从不 import `styleMatchers`；"缺省填 3"明确划归 `styleMatchers` 的行为；002.1 改写为稀疏读法版并附 `cli`/`reasoning` 反例 |
| 4 | §6 "特征上界 ⇒ 和天然有界"漏了 codeBlock/logBlock/longContext/irreversible 与无上限 flag 和 | **改对**：升级为命题 002.16「饱和线性读出」，列出八类项的不同性质、出厂权重下的 $1.41+0.96\approx2.37$，并指出 $d\in[0,1]$ 只来自 `_clamp01` |
| 5 | 002.15"先校验权重有限性，一处坏即整体回落" | **改对**：拆为 002.17（已激活特征坏权重 → 0.5）与 002.18（退化是惰性的、无预扫描、未激活坏权重不触发），附 `toolFails='x'` 首轮反例 |
| 6 | "regret 期望 $O(\ln T)$"未论证三处偏离 | **改对 + 入台账**：正文改为显式的"regret 界不声称"块，逐条列出指数时变乘缩、悲观伪计数、$N$ 只累计键子集；§9.2/§9.3 同步登记 |
| 7 | §0 箱式公式 `tier(a_t) 单调只上` 无载体且被 band 反例 | **改对**：约束替换为 $\tau_t\in[\tau_{\mathrm{floor}}(m_t),\tau_{\mathrm{ceiling}}(m_t)]$（单轮 band 夹逼），并在 §0/§6/§8/§9.3 四处说明不存在跨轮棘轮 |
| 8 | §0 构件表"两候选恒互异 ⇒ $\Theta(\ln\ln N)$" | **改对 + 入台账**：表格改为"恒互异；$\Theta(\ln\ln N)$ 不适用"；命题 002.20 只证明互异，ABKU 的两个独立均匀样本前提与时间戳代理负载写入 §9.2 |
| 9 | 002.2 `supp(q)` 与实现对 `minScore=0` 维也累加矛盾 | **改对**：改用 $\mathrm{dom}(q)$，并显式写出与 $\mathrm{supp}(q)$ 的分歧条件及"内建生产方 $\min\ge2$ 故实践中相等"的边界 |
| 10 | $r_i$ 两支定义漏了中性速度支；`success!==true`；"一致估计"需 i.i.d. | **改对**：$r_i$ 改为三支 cases；标注 $\nu$ 可 env 设 0；标注 `!== true` 恒等比较；002.9 只保留乘积形式，"一致估计"的前提缺口写进证明要点 |
| 11 | `_applyUcbRouting` 被给 :681 与 :710 两个行号 | **改对**：§3 标注"调用点(:681)"，§4 标注"定义(:710)"；`:666` 正名为"映射行"，排序汇总改指 `_rankAdaptersForDefaultRoute`(:660) 的 filter+sort(:668-678) |
| 12 | `transientWindow=$ $60\,\mathrm{s}$` LaTeX 断裂；字段名不准 | **改对**：改为 `transientWindowMs` $=60\,\mathrm{s}$，并补 `transientStrikes` $=3$、`transientCooldownMs` $=60\,\mathrm{s}$ 的准确字段名 |
| 13 | `routeLatencyAware.e2e.test.js` 是隔离空壳却被当作测试锚点 | **改对 + 入台账**：测试锚点改写为"隔离空壳、零覆盖"并引原文注释与 `tests/DEBT.md` 不存在的事实；§9.2 登记"端到端延迟感知路由零覆盖" |
| 14 | §9.1 把 002.1/002.2 的证明载体错挂到 weighting 测试 | **改对**：该行收缩为"软权重有界性 → 002.3"；新增独立行覆盖 002.8/002.9/002.17/002.18/002.19/002.20/002.21/002.22/002.4；§9.2 明写 002.1 全仓零测试、002.2 无专属测试 |
| 15 | 分档带来源挂到 `routeLatencyStore.js` | **改对**：改指 `routeLatencyPenalty.js:102-117` `_tuning()`，并说明 store 只经 `getStats`(:135) 产出 `{ewmaMs,samples,ageMs}` |
| 16 | §7(b) 给失败排序安了"新鲜度"这个不存在的判据 | **改对**：定义句改回 `isCachedSkip(a)`，并补 `:102` 调用点与 `:99-109` 稳定分组细节 |
| 17 | §3 `:666` 标为"排序汇总点"实为 `.map` 行 | **改对**：与 #11 合并处置，`:666` 正名为映射行，排序汇总指 `:668-678` |

**附带亲验（本轮新补的真实锚点）**：`aiGatewayRoutingMethods.js:640` 的
`score = basePriority * 10 + totalPenalty` 与 `aiGateway.js:1403` 的 `healthyPenaltyCeiling`（默认 40）
—— 原文 §9.2"罚分基数的精确形状未亲验"一行据此删除，升格为 §9.1 已证项。
