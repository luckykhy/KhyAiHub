<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-001 | 阶段: 设计 -->
# AI 网关与多渠道故障转移：数学建模与实现映射（gateway-failover）

> 本文档是**落地后的形式化规格**："系统现在是什么数学对象、每个构件满足什么性质、哪条测试
> 证明了哪条性质、性质对应哪段代码"。不讲动机，不复述背景。
>
> 代码锚点以 `core/runtime/node/backend/` 为根（源码 `src/`，测试 `tests/`；少量 node:test 套件与源码
> 共置在 `src/` 下，本文按真实路径书写）。
> 统一目标 $J$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1 的定义。
>
> **阅读前的四条边界（先声明，避免误读）**：
> 1. 本域的**学习型选路器（UCB1 bandit）默认关闭**（`KHY_UCB_ROUTING` 默认 `'false'`，
>    `aiGatewayRoutingMethods.js:707` 裸读 `process.env`，未登记 flagRegistry）。默认路径是
>    **罚分路由**，bandit 只是覆在其上的可选重排层。凡涉 bandit 的性质，均以「门开时」为前提。
> 2. 本域有**两套熔断语义并存且未打通**：`services/circuitBreaker.js` 的 `CircuitBreaker` 类
>    （完整三态 FSM）只服务 `fetchTimeout.js` 与 `largeTaskOrchestrator.js`；网关 failover 路径
>    自己另有一套开闸/半开逻辑（`aiGatewayCooldownMethods.js` + `redisHealthStore.js`），
>    两者**只共享 `computeBackoffMs` 一个纯函数**。本文分别建模，不假装它们是同一个状态机。
> 3. 排队论（M/M/c）、泊松/更新过程、MTBF/MTTR 可用度在本域**代码零命中**，只能进 §6.3 提案档，
>    不得读成现状。
> 4. **本稿经一轮对抗式复核后修订（2026-11-30）**。被复核推翻的论断没有静默删除，而是就地
>    改写为真命题、或显式降档并移入 §6 台账。凡正文出现「**更正**」块，即为原稿不成立之处；
>    每条更正的实测依据（文件 + 行号）都写在块内，可逐条复核。

---

## 0. 一页纸总览

### 0.1 目标问题

这个域在数学上是**带预算约束的「首次成功即停」序贯决策问题**，外加一层对每个通道的
**可修复两态可靠性过程的观测-控制**：

$$
\boxed{\;
\pi^\*=\arg\min_{\pi\in\Pi_{\mathcal B}}\ \mathbb{E}_\pi[\tau],
\qquad
\tau=\min\{t\ge 0:\ \mathrm{outcome}_t=\texttt{success}\},
\qquad
\mathbb{E}[\tau]=\sum_{t\ge 0}\Pr(\tau>t)
\;}
$$

$$
\text{s.t.}\quad
\begin{aligned}
&\text{(C1) 可选集冻结：}& A(s_t)&=\{a:\ \neg\mathrm{blocked}(a)\}\ \text{由可行性谓词决定；学习器只重排 }A(s_t)\text{，不改 }A(s_t)\\
&\text{(C2) 总尝试预算：}& |\mathcal T|&\le B_\text{boost}(B_\text{base})\ \text{且}\le B_\text{agg}\quad(\texttt{GATEWAY\_MAX\_TOTAL\_ATTEMPTS})\\
&\text{(C3) 单通道轮次预算：}& \forall a\in\mathcal T:\ \mathrm{rounds}(a)&\in[1,10]\quad(\texttt{clampRetryRounds})\\
&\text{(C4) 时限：}& \mathrm{TFT}(a)&\le D_\text{fb}(a),\qquad \mathrm{T}\le D_\text{hard}
\end{aligned}
$$

单步代价在 bandit 侧被**投影到 $[0,1]$ 的有界臂回报**（§2.2）：

$$
r(a)=\texttt{success}\ ?\ \mathrm{speedReward}(\Delta t)\ :\ 0,\qquad
\mathrm{speedReward}(\Delta t)=\frac{\ell_\text{ref}}{\max(\Delta t,\ell_\text{ref})}\in(0,1]
$$

于是经验均值收敛到一个**乘积**：

$$
\hat\mu_a\xrightarrow{a.s.}\mathbb{P}(\text{success})\cdot\mathbb{E}[\text{speed}\mid\text{success}]\in[0,1]
$$

> **更正（原 §0.1 的 $\Longleftrightarrow$ 式与「字典序」论断，三重反证后删除）**
> 原稿写 $g(s_t,a_t,s_{t+1})\leadsto r(a)=\cdots\Longleftrightarrow\lambda_\text{time}=\tfrac1{\ell_\text{ref}},\ \lambda_\text{fail}=\infty$，
> 并称「失败在代价尺度上取 $\infty$，延迟只取一个有界扰动，这正是可用性字典序优先于快慢的数学根源」。
> 三条反证，逐条成立：
> 1. **$\Longleftrightarrow$ 不成立**：即使只看时间项，$\ell_\text{ref}/\max(\Delta t,\ell_\text{ref})$ 是**有界双曲线**，
>    $\lambda_\text{time}\Delta t$ 是**线性无界**量。$\Delta t=2\ell_\text{ref}$ 时前者 $=1/2$、后者 $=2$，两者不等价
>    （双曲线只在 $\Delta t=\ell_\text{ref}$ 处与斜率 $1/\ell_\text{ref}$ 的直线**相切**，是切线近似而非等价）。
> 2. **$\lambda_\text{fail}=\infty$ 与「失败取 reward 0」不等价**：0 是有限值。若真取 $\infty$，则任何含失败的
>    $g$ 都是 $\infty$，与 $\hat\mu_a$ 的**有界**收敛（值域 $[0,1]$）直接冲突。
> 3. **字典序不成立**：$\hat\mu=p\cdot s$ 是乘积。取 $\ell_\text{ref}=8000$（默认），通道甲 100% 成功但
>    30000ms ⇒ $\hat\mu\approx8/30\approx0.267$；通道乙 50% 成功但 8000ms ⇒ $\hat\mu\approx0.5$。
>    **乙排在甲前**——「可用性优先」被自己的公式推翻。实现见 `ucbRouter.js:96-101`（`outcomeReward`）
>    与 `:190`（`mean = arm.rewardSum / pulls`）。
>
> 本域真正的「可用性字典序优先于快慢」只存在于**罚分路由层**，且其形式不是加权和，而是
> **可行域裁剪 + 有界软扰动**（§0.3 命题 001.10）。bandit 层的乘积聚合是一个**已知建模缺口**，
> 登记于 §6.2 第一行与 §6.3 末行。

### 0.2 构件总表

| 构件 | 数学对象 | 核心性质 | 模块（`src/` 相对路径） | 测试（`tests/` 相对路径） |
|---|---|---|---|---|
| 用户钉住优先链 | 全序置换 $\sigma$ 作 bandit 的乐观先验 | 零证据时排名 $=\sigma$；有证据不被覆写 | `services/gateway/failoverOrderStore.js` | `gateway/failoverOrderStore.test.js` |
| 适配器选路 UCB1 | 有限臂随机 bandit（UCB1 + 伪计数先验 + 冷却折入探索项） | **仅在「固定候选集 + 无冷却 + 无先验」特殊配置下**有 $O(\ln T)$ regret；通用配置未证（§2.2/§6.2） | `services/gateway/ucbRouter.js` | `services/ucbRouter.test.js` |
| 默认罚分路由 + 延迟软罚分 | 可行性谓词定 $A(s_t)$ + **有界**软扰动 | 罚分永不写 `blocked`；延迟单项罚分 $\le\lfloor\mathrm{ceiling}\rfloor-1$ | `services/gateway/routeLatencyPenalty.js` / `routeLatencyStore.js` | `services/gateway/routeLatencyPenalty.test.js` |
| 通道级熔断 | 两态半马尔可夫过程的离散观测器 + 确定性截断指数冷却 | 双开闸判据的析取；恢复需连续成功 $\ge2$ | `services/gateway/aiGatewayCooldownMethods.js` / `redisHealthStore.js` | `gateway/circuitBreaker.management.test.js` |
| 统一指数退避 | 确定性截断指数函数（唯一真源） | 单调非降 + cap/步数双饱和 + 全输入域逐点等价 | `services/circuitBreaker.js` | `services/circuitBreakerBackoff.test.js` |
| 模型级健康账本 | $(\text{adapter},\text{model})$ 格上的三级状态机 + 滑动窗口计数 | 一次 transient 绝不拉黑；broken 到期只转 probe-due | `services/gateway/modelHealthLedger.js` | `services/gateway/modelHealthLedger.test.js` |
| 账号池均衡 | Power-of-two-choices + LRU 全序 | **LRU 精确轮转 $\max-\min\le1$（可证）**；P2C 的 $\Theta(\ln\ln N)$ 最大负载界**不适用**（§2.4.1/§6.2） | `services/accountSelector.js` | `services/accountSelector.test.js` |
| key 选取 | 线性打分效用 + 三段式双桶滑动窗口计数器 | 记录/查询 $O(1)$、零数组分配 | `services/gateway/keySelector.js` | `keySelector.test.js` / `gateway/keySelector.exports.test.js` |
| 重试与时限 | 指数退避 + 均匀抖动 + 首包/硬死线双时限 | 轮次封顶 $[1,10]$；首包超时不被活动重置 | `gateway/adapters/_retryWithBackoff.js` / `constants/retryBudget.js` / `gateway/_gatewayFirstByteTimeout.js` / `gateway/_gatewayHardDeadline.js` | `constants/retryBudget.test.js` / `src/services/gateway/_gatewayFirstByteTimeout.test.js`（共置 node:test） |
| 兜底（甩出）资格 | 失败归属的四格划分 + 加权证据阈值 + 证伪闸门 | 纯叶子；权重和 $\ge3$ 或环境特征码非空即成立 | `services/gateway/fallbackEligibilityPolicy.js` | `gateway/fallbackEligibilityPolicy.test.js` |
| 分布式限流 | Redis ZSET + Lua 原子滑动窗口 | 拒绝时给出可执行 $\mathrm{retryAfter}=t_\text{oldest}+W-\text{now}$ | `services/gateway/redisRateLimiter.js` | （本轮未定位到该叶子的直接单测） |
| 流陈旧检测 | 分段阈值看门狗 + 分位数统计 | 预警线 $=\lfloor0.8\cdot\theta_\text{active}\rfloor$；首 token 前用宽限阈值 | `gateway/adapters/_streamStaleDetector.js` | `streamStaleThresholdHoist.test.js`（109 行，node:test；在 `tests/` 根，不在 `tests/gateway/`） |

### 0.3 统一性论断

四层选路（钉住链 → 罚分 → bandit → key/account）与两本账（通道级、模型级）并不是四套算法，
而是**同一个 $\mathbb{E}[\tau]$ 目标在四种信息粒度上的分解**：

- 钉住链提供**零样本先验**（把用户意图折成伪计数）；
- 罚分提供**无学习的确定性序**（可解释、零回归、默认路径）；
- bandit 提供**有样本的经验序**（把「成功率 × 速度」折成一个标量 $\hat\mu$）；
- 两本账提供**可行域收缩**（$A(s_t)$ 的裁剪），而非排序。

**本域唯一被代码保证的形式化不动点，是「可选集与罚分函数分离」**：

$$
A(s_t)=\{a:\ \mathrm{enabled}(a)\wedge\mathrm{available}(a)\wedge\neg(\mathrm{manualFallbackOnly}(a)\wedge\neg\mathrm{includeManualFallback})\}
$$

该集合完全由 `aiGatewayRoutingMethods.js:489-544` 的三条早退（`blocked:true`）与 `:647` 的
`blocked:false` 决定；`totalPenalty` 不参与该判定（命题 001.10）。

> **更正（原 §0.3 的「两个有界设计 ⇒ 任何局部度量都不能单独把一条健康通道踢出健康集」）**
> 该论断在两个方向上都不成立：
> - **度量侧**：$\mathrm{healthyDefault}$ 的判据是 `totalPenalty < tuning.healthyPenaltyCeiling`
>   （`aiGatewayRoutingMethods.js:653`），默认 $\mathrm{ceiling}=40$（`aiGateway.js:1403-1407`）。
>   而单个非延迟罚分就已越线：`recentFailurePenalty` 默认 70（`aiGateway.js:1366-1369`）、
>   `stallPenalty` 默认 120（`:1371`）、`transportPenalty` 70（`:1372`）、`codexCliPenalty` 45（`:1365`）、
>   `cacheGougingPenalty` 30（`:1381-1387`）、`protocolRiskPenalty` 15（`:1374-1378`）、
>   `recoveryPenalty` 20（`:1373`）。**一条 `recent_stall` alone 就把 totalPenalty 推到 $120>40$。**
>   真正有界的只有延迟罚分这一项（命题 001.10）。
> - **语义侧**：`healthyDefault` 根本不是集合隶属判据。它的全部消费点只是放行「学习习惯优先」
>   （`aiGatewayModelMethods.js:649`、`aiGatewayGenerateMethod.js:3367`），并被搬进诊断快照
>   （`aiGatewayRoutingMethods.js:999`）。`blocked` 只由 disabled / unavailable / manual_fallback_only
>   置位（`:496` / `:515` / `:534`），**罚分永远不写 `blocked`**。
>   原稿把「健康线」与 §0.1 (C1) 的 $A(s_t)=\{a:\neg\mathrm{blocked}(a)\}$ 混为一谈，已拆分：
>   可行性（$A(s_t)$）与罚分序是两套函数，慢是 SOFT、不可用才是 $\bot$。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体（代码里的真实名字） |
|---|---|---|
| $s_t$ | 第 $t$ 次尝试前的网关状态（各通道冷却剩余、健康集、用户钉住序） | `aiGatewayRoutingMethods._rankAdaptersForDefaultRoute` 的 `assessments` / `eligible` |
| $A(s_t)$ | 可选通道集（未被 blocked 的 adapter） | `assessments.filter(item => !item.blocked)`（`aiGatewayRoutingMethods.js:668`） |
| $a$ | 一条通道（= 一个臂） | adapter key，经 `utils/trimLowerCase` 归一 |
| $n_a,\ \hat\mu_a,\ N$ | 臂 $a$ 的拉动数、经验均值、**本次候选子集**拉动数 | `ucbRouter._arms` Map 的 `pulls` / `rewardSum` / `rank()` 内 `totalPulls`（:218，只对传入 keys 求和） |
| $c$ | 探索常数 | `KHY_UCB_EXPLORATION`（默认 1，`ucbRouter.explorationConstant`） |
| $\ell_\text{ref}$ | 速度回报参考延迟 | `KHY_UCB_REF_LATENCY_MS`（默认 8000，`ucbRouter.refLatencyMs`） |
| $\mathrm{damp}_a$ | 冷却折入探索项的折扣率 | `ucbRouter.cooldownDamp`，喂自 `_getRecentFastFail(item.adapter)` 的 `remainingMs/maxMs`（`aiGatewayRoutingMethods.js:719-725`） |
| $\sigma$ | 用户钉住的通道全序 | `failoverOrderStore.getFailoverOrder()` 的 `order`（env `GATEWAY_FAILOVER_ORDER` > `<data-home>/gateway_failover.json`） |
| $w$ | 先验伪计数权重 | `KHY_UCB_PRIOR_WEIGHT`（默认 1，`ucbRouter.priorWeight`） |
| $L_a$ | 通道 $a$ 的近期延迟 EWMA | `routeLatencyStore.getStats('adapter:'+key).ewmaMs` |
| $\alpha$ | EWMA 平滑系数 | `KHY_ROUTE_LATENCY_EWMA_ALPHA`（默认 0.3，`routeLatencyStore._alpha`，**模块内函数未导出**） |
| $P(a)$ | 罚分路由器对 $a$ 的累加整数罚分 | `_assessDefaultRouteCandidate` 的 `totalPenalty`（`aiGatewayRoutingMethods.js:639`） |
| $\mathrm{ceiling}$ | 罚分健康线（**软标志**，不决定 `blocked`） | `tuning.healthyPenaltyCeiling`（默认 40，`aiGateway.js:1403-1407`），透传给 `routeLatencyPenalty.buildLatencyReason`（`aiGatewayRoutingMethods.js:627-630`） |
| $k_a$ | 通道 $a$ 的连续失败计数 | `aiGatewayCooldownMethods._adapterFailures[adapterKey]` / `_healthStore.getFailureCount` |
| $W$ | 错误率滚动窗口长度 | `redisHealthStore` 模块级 const `WINDOW_TTL_MS`（默认 120000，env `GATEWAY_CIRCUIT_WINDOW_MS`，下限 10000；**未导出**，:21-24） |
| $\mathrm{rate}_a$ | 窗口错误率 | `redisHealthStore.getWindowStats(key).rate` |
| $B_\text{base}$ | 跨 failover 的基础总尝试预算 | `GATEWAY_MAX_TOTAL_ATTEMPTS`（`aiGatewayGenerateMethod.js:2453`，默认 large 12 / normal 6 / small 3，clamp $[1,64]$；装配在 :2451-2458） |
| $B_\text{boost}$ | 网络抖动自动扩容后的总尝试预算 | `retryBudgetAutoBoostEnabled`（:2469-2478，交互运行时默认 `'true'`）+ `:2603-2617` 的 `max(prev, min(20, prev+extra))`，extra 默认 large 4 / normal 3 / small 2（:2479-2487） |
| $B_\text{agg}$ | 跨所有重试维度的聚合尝试上限 | `_gatewayHardDeadline.resolveMaxTotalAttempts`（默认 48，clamp $[4,500]$，显式 off ⇒ $\infty$），消费点 `aiGatewayGenerateMethod.js:4660-4661` |
| $\mathrm{rounds}(a)$ | 同一通道内的重试轮次 | `constants/retryBudget.clampRetryRounds` → $[1,10]$ |
| $D_\text{fb}(a)$ | 首包超时 | `_gatewayFirstByteTimeout.resolveFirstByteTimeoutMs`（large 600000 / normal 300000 / small 120000，clamp $[5000,1800000]$） |
| $D_\text{hard}$ | 网关硬死线（一次性捕获 `startedAt`，不被活动重置） | `_gatewayHardDeadline.createGatewayDeadline().deadlineMs`（large 600000 / normal 300000 / small 180000，clamp $[5000,1800000]$；装配在 `aiGatewayGenerateMethod.js:1134-1135`） |
| $\mathrm{TFT}(a)$ | attempt $a$ 的首包墙钟（起手 → 首个流式 chunk） | `createFirstByteTimeout` 的 `firstByteAt()` / `sawOutput()`；无 `touch()` API，结构上不可能被活动重置 |
| $\mathrm{T}$ | attempt $a$ 的总墙钟（起手 → 终止） | 同一条 attempt 计时；硬死线用 `exceeded()` 判定（`_gatewayHardDeadline.js:144-150`） |
| $\theta$ | 流陈旧稳态阈值 | `_streamStaleDetector.PROVIDER_STALE_MS`（claude 90000 / anthropic 90000 / gpt 45000→90000 / openai 45000→90000 / deepseek 90000 / ollama 120000 / gemini 60000 / default 90000；门开时 gpt/openai 抬齐 90000） |
| $\Theta_\text{grace}$ | 首 token 宽限阈值 | `KHY_STREAM_FIRST_TOKEN_GRACE_MS`（默认 120000；显式 0 ⇒ 回落到 $\theta$） |
| $\mathcal L$ | 模型级健康账本 | `modelHealthLedger` 的 `{ entries: { [key]: … } }`，key $=$ `adapter|model` |

---

## 2. 选路层：从粗到细四层递进

### 2.1 第一层 —— 用户钉住优先链（全序置换作乐观先验）

**定义.** 规范化算子把任意输入折成去重、去空白、小写的键序列：

$$
\mathrm{norm}(x)=\mathrm{dedup}\big(\mathrm{lower}(\mathrm{trim}(x))\big),\qquad
\sigma=\mathrm{norm}(\texttt{GATEWAY\_FAILOVER\_ORDER})\ \text{或}\ \mathrm{norm}(\texttt{gateway\_failover.json.order})
$$

优先级为 **env > 文件 > 默认（未启用）**；任一步失败静默回退，未配置时 `{enabled:false, order:[]}`。

**命题 001.1（规范化是幂等且保序的）.** $\mathrm{norm}(\mathrm{norm}(x))=\mathrm{norm}(x)$，且
$\mathrm{norm}$ 对保序映射是单调的（相对次序不变，只丢重复与空白）。
*证明要点*：trim/lower 是逐字符幂等；去重用首次出现位置 ⇒ 保序；两个步骤可交换。
**测试**：`tests/gateway/failoverOrderStore.test.js`（110 行，jest）——
`:105-109` 断言 `_normalizeList([' A ','b','A','',null,'B'])==['a','b']` 且 `_normalizeList('notarray')==[]`
（幂等 + 保序 + 非数组恒 `[]`）；`:43-50` 断言 env 覆盖并规范化（`' Relay, KIRO ,relay,, '` → `['relay','kiro']`）；
`:65-73` 断言 env 压过文件；`:85-94` 断言坏 JSON 静默回退默认。

**不变量.** $\mathrm{norm}$ 对非数组输入恒返回 `[]`（`failoverOrderStore._normalizeList`，:30-47），
因此坏配置不可能产生半序状态；`order` 为空数组时即使文件写 `enabled:true` 也回落 disabled
（`:96-103`）。

**接入点.** `services/gateway/failoverOrderStore.js :: getFailoverOrder / setFailoverOrder /
clearFailoverOrder / _parseEnvOrder / _normalizeList`（`:63/:92/:107/:50/:30`）；
消费方 `aiGatewayRoutingMethods._getFailoverOrderMap`（:761，带短 TTL 缓存避免每次路由读磁盘）
与 `ucbRouter._loadFailoverOrder`（:256）。

---

### 2.2 第二层 —— 适配器选路 UCB1（默认关的可学重排层）

**定义.** 每个通道是一个臂。拉动 $a$ 得到回报

$$
r(a)=\texttt{success}\ ?\ \mathrm{speedReward}(\Delta t)\ :\ 0,\qquad
\mathrm{speedReward}(\Delta t)=\frac{\ell_\text{ref}}{\max(\Delta t,\ell_\text{ref})}\in(0,1]
$$

缺失/非法延迟取中性值 $\nu=\texttt{KHY\_UCB\_NEUTRAL\_SPEED}$（默认 0.5），故「成功但没测到时间」
永不被惩罚。于是 $\hat\mu_a\xrightarrow{a.s.}\mathbb{P}(\text{success})\cdot\mathbb{E}[\text{speed}\mid\text{success}]$
——**乘积聚合，不是字典序**（§0.1 更正 3）。

**定义（UCB1 分值 + 冷却折入 + 候选子集计数）.**

$$
\mathrm{ucb}(a)=\hat\mu_a+c\sqrt{\frac{2\ln N}{n_a}}\cdot\big(1-\mathrm{damp}_a\big),
\qquad
\mathrm{damp}_a=\min\!\left(1,\frac{\max(0,r_a)}{\max(1,m_a)}\right),
\qquad
N=\sum_{k\in A(s_t)} n_k
$$

其中 $r_a$ 为剩余冷却、$m_a$ 为冷却窗口上限；$N$ **只对本次传入的候选子集求和**
（`ucbRouter.js:218`），不是全臂总拉动数。$\mathrm{damp}$ 折进**探索项而非 exploitation 项**，
所以休息中的臂不会因欠采样而被探索。

**命题 001.2（未拉臂的首试性 / 不确定性下的乐观）.** 若 $n_a=0$ 则 $\mathrm{ucb}(a)=+\infty$，
故 $a$ 必在所有已拉臂之前被首次尝试。
*成立前提*：`priorOrder` 为空或 `null`，或 `KHY_UCB_PRIOR_WEIGHT=0`。
> **更正（原稿漏掉先验这一支）**：有钉住序时 `rank()` 先调 `seedPrior`（`ucbRouter.js:213-216`），
> 而 `seedPrior` 对 `pulls < w` 的臂写 `arm.pulls = w`（默认 `KHY_UCB_PRIOR_WEIGHT=1`，:159-164）
> ⇒ 钉住序里的臂 $n_a=1\ne0$，**拿不到 $+\infty$**，改按 $\hat\mu$ 排序（头 $=1$）。测试文件自己承认了
> 这一点：`ucbRouter.test.js:136-138` 注释「unpulled arms all share +Inf, but the prior gives them
> real pulls so the pinned head ('z') ranks first by mean」。命题 001.2 与 001.7 并置时前者失效。
*证明要点*：`ucbValue` 在 `pulls <= 0` 时直接 `return Number.POSITIVE_INFINITY`（:191-193）。
**测试**：`tests/services/ucbRouter.test.js:99-104`「an unpulled arm outranks any pulled arm」断言
`ranked[0].value === Number.POSITIVE_INFINITY`——注意它传 `{priorOrder: null}`，测的是无先验路径。

**命题 001.3（回报形状与单调性）.** $\mathrm{speedReward}$ 在 $\Delta t\le\ell_\text{ref}$ 处取 1，
在其后严格单调下降趋向 0；失败恒 0。
*证明要点*：$\ell_\text{ref}/\max(\Delta t,\ell_\text{ref})$ 对 $\Delta t>\ell_\text{ref}$ 是严格递减双曲线。
**测试**：`ucbRouter.test.js:47-55` 逐值断言 `speedReward(500)=1`、`speedReward(1000)=1`、
`speedReward(2000)≈0.5`、`speedReward(4000)≈0.25`，且 `2000 > 4000`；`:41-45` 断言
`outcomeReward({success:false})=0`；`:57-60` 断言无延迟取中性 0.5。

**命题 001.4（公式逐值正确）.** $\mathrm{damp}=0$ 时 $\mathrm{ucb}(a)=\hat\mu_a+c\sqrt{2\ln N/n_a}$
对已拉臂逐值成立；等均值时欠采样臂的分值更大。
**测试**：`ucbRouter.test.js:64-82` 对 3 拉/1 拉两臂按手算期望 `1 + sqrt(2 ln 4 / n)` 断言到 $10^{-10}$；
`:84-95` 断言 `KHY_UCB_EXPLORATION='0'` 时退化为贪心（两臂分值相等）、`'2'` 时欠采样臂胜出。

**命题 001.5（次线性 regret——仅对特殊配置成立）.** 当 (i) 候选集固定、(ii) `cooldownByKey` 全空
（$\mathrm{damp}\equiv0$）、(iii) 无先验（`priorOrder: null`）三者同时满足时，索引退化为标准 UCB1
$\hat\mu_a+c\sqrt{2\ln N/n_a}$，对固定臂均值有累计 regret $R(T)=O(\ln T)$
（Auer/Cesa-Bianchi/Fischer 2002）⇒ $R(T)/T\to0$。
*证明要点*：置信半径 $\sqrt{2\ln T/n_a}$ 使次优臂被拉次数 $O(\ln T)$；此配置下 $N$ 即总拉动数。
**测试**：`ucbRouter.test.js:154-197`「sublinear regret」用确定性 LCG 跑 3 臂 Bernoulli
（均值 0.9/0.5/0.2），$T\in\{300,6000\}$：断言 $R(6000)/6000<R(300)/300$、最优臂占比 $>0.7$、
$R(6000)<0.1\times0.7\times6000$。

> **为什么该定理不能迁移到出货路径（三条实现差异，逐条实测）**：
> (a) `ucbRouter.js:196-197` `explore * (1 - damp)`：冷却折扣把探索项乘上 $[0,1]$ 因子，
>     $\mathrm{damp}=1$ 时 `ucb = mean`——索引不再是均值的上置信界，UCB1 的 $O(\ln T)$ 证明所依赖的
>     **optimism** 性质被破坏，最坏情况可退化到线性 regret。
> (b) `ucbRouter.js:218` `const totalPulls = keys.reduce((sum,k)=>sum+(_arms.get(k)?.pulls||0),0)`：
>     $N$ 只对**本次传入的候选子集**求和；$A(s_t)$ 随时间变化时 $N$ 不是定理要求的全局计数。
> (c) `ucbRouter.test.js:169` `ucb.select(['a','b','c'], { priorOrder: null })` 且不传 `cooldownByKey`
>     ——regret 用例把先验与折扣两项都关掉，测的是 (a)(b) 都不存在的特殊配置。
> ⇒ 「UCB1 次线性 regret」从 §6.1 第一档**降档**：已实现、性质只在特殊配置下被证明。
> 通用配置（冷却 + 变动候选集）的 regret 界**未知**，登记于 §6.2。

**命题 001.6（冷却折扣的边界）.** $\mathrm{damp}(0,\cdot)=0$，$\mathrm{damp}(r,m)=r/m$，
$\mathrm{damp}(r\ge m,m)=1$；$\mathrm{damp}=1$ 时探索项被完全削去，臂分值塌回 $\hat\mu_a$。
**测试**：`ucbRouter.test.js:126-130` 断言 `cooldownDamp(0,1000)=0`、`(500,1000)≈0.5`、`(2000,1000)=1`；
`:108-124` 断言两个同历史臂中冷却臂的分值严格小于非冷却臂，且满折扣时 `cool.value ≈ cool.mean`。

**命题 001.7（先验只种子化、不覆写）.** $\mathrm{priorMean}_i=1-i/n$（头 $=1$，尾 $\to1/n$），
以 $w$ 为伪计数装入 $\{n_a=w,\ \mathrm{rewardSum}=\mathrm{priorMean}_i\cdot w\}$；仅当
$n_a<w$（无真实证据）时才写。
*证明要点*：`seedPrior` 的早退守卫 `if (arm.pulls >= w) return`（`ucbRouter.js:159-161`）；
`n===1` 时头恒为 1（:162）。
**测试**：`ucbRouter.test.js:134-140` 断言零证据时 `rank(['x','y','z'], {priorOrder:['z','y','x']})` 的排名
逐字等于 `['z','y','x']`；`:142-151` 断言已拉 5 次的臂 `seedPrior` 后 `pulls`/`rewardSum` 逐字不变。

**命题 001.8（只重排、不改可选集）.** 门开时 eligible 集**逐字节不变**，bandit 只产出新次序。
*证明要点*：`_applyUcbRouting` 复制数组后按 UCB 名次重排（`aiGatewayRoutingMethods.js:731-739`），
不触碰 `blocked`/`available` 过滤；未知臂保持原罚分序在已排名臂之后。
**测试**：`tests/gateway/routeBanditDisclosure.test.js` B2-07（:109-150）断言
`JSON.stringify(eligible)` 在调用前后逐字相同（「不得写回共享 assessment」）；
B2-08（:152-163）断言门关时 `_applyUcbRouting(eligible) === eligible`（同一引用）。

**命题 001.9（读数旁路不可枚举）.** bandit 读数经**不可枚举属性**挂在 ranking 数组上
（键名 `UCB_PICK_KEY = '__khyUcbPick'`，`aiGatewayRoutingMethods.js:259`），
不进 `Object.keys` / `JSON.stringify` / 共享 assessment。
**测试**：`routeBanditDisclosure.test.js` B2-07 断言
`Object.getOwnPropertyDescriptor(ranked, UCB_PICK_KEY).enumerable === false`、
`Object.keys(ranked)` 恰为 `['0','1']`、`JSON.stringify(ranked)` 不含该键；
B2-09（:165-181）断言读数随排序结果继续传递到 `_orderAdaptersByDefaultRoutePreference` 的输出。

> **不变量与复杂度（更正：`rank` 不是纯读，`_arms` 无淘汰）**
> 臂统计存在进程内 `Map`（`ucbRouter._arms`，:106），无持久化、无 schema；但
> **`rank()` 对每个候选 key 调 `_getArm(key)`（:221-222），而 `_getArm` 在键缺失时执行
> `_arms.set(key, {pulls:0, rewardSum:0, lastOutcomeAt:0})`（:111-118）** ⇒ 每次 `rank()`/`select()`
> 都会为**每一个候选 key** 写入一条零计数记录；`seedPrior` 另写伪计数（:163-164）。
> 该 Map 只被 `_reset()` 清空（:275-277），**无淘汰、无上限**，随见过的 adapter key 单调增长
> （实践上受适配器注册表约束，但模块本身不设界；这是 §6.3「非平稳 bandit」提案的直接载体）。
> 单次排名 $O(k\log k)$，$k=|A(s_t)|$。`recordOutcome` 对坏 key 静默忽略而非抛（:126-129）。

**接入点.** `services/gateway/ucbRouter.js :: ucbValue / rank / select / recordOutcome /
seedPrior / cooldownDamp / speedReward / outcomeReward / explorationConstant / refLatencyMs /
priorWeight / _getArmStats / _reset`（导出面 :279-293，13 个符号全部实测存在）；
门控与接入 `services/gateway/aiGatewayRoutingMethods.js :: _ucbRoutingEnabled(:707) /
_applyUcbRouting(:710) / _recordAdapterOutcome(:748)`；
诊断输出 `services/gateway/routeFact.js :: buildRouteFact / formatBanditNotice / _assertCoherent`
（`:153/:533/:216`，均在导出面 :628-642 内）。

> **门控事实（不可写成现状）**：`_ucbRoutingEnabled()` 是
> `String(process.env.KHY_UCB_ROUTING || 'false').toLowerCase() === 'true'`，
> 默认 false，且**未登记进 `flagRegistry`**。`routeBanditDisclosure.test.js` B2-01/B2-08
> 把「默认关 ⇒ 零回归」本身当作被测性质：无 bandit 时 `routeFact` 不出现 `bandit` 字段、
> `formatBanditNotice` 返回 `''`、级联 notice 逐字等于旧文案。

---

### 2.3 第三层 —— 默认罚分路由与有界延迟软罚分（可行性谓词 + 有界扰动）

**定义（罚分效用）.** 对候选通道 $a$ 累加整数罚分，

$$
P(a)=\sum_{j} p_j,\qquad \mathrm{score}(a)=10\cdot\mathrm{basePriority}(a)+P(a),
\qquad \mathrm{healthyFlag}(a)\iff P(a)<\mathrm{ceiling}
$$

排序按 $\mathrm{score}$ 升序（$\mathrm{basePriority}$、adapter 名作确定性 tie-break）。
$\mathrm{healthyFlag}$ 即代码里的 `healthyDefault`——**一个软标志，不决定 `blocked`**（§0.3 更正）。

**命题 001.10（可行性红线：慢 $\ne$ 不可用）.**
$$
\mathrm{blocked}(a)\iff \neg\mathrm{enabled}(a)\ \vee\ \neg\mathrm{available}(a)\ \vee\ \big(\mathrm{manualFallbackOnly}(a)\wedge\neg\mathrm{includeManualFallback}\big)
$$
即 $A(s_t)$ 由**与罚分不相交**的三个谓词完全决定；且延迟单项罚分硬顶：

$$
P_\text{latency}(a)=\min\!\big(p_\text{tier},\ \max(0,\lfloor\mathrm{ceiling}\rfloor-1)\big)
\ \Rightarrow\
P_\text{latency}(a)\le\mathrm{ceiling}-1<\mathrm{ceiling}
$$

*证明要点*：`_assessDefaultRouteCandidate` 的三条早退（`aiGatewayRoutingMethods.js:489-506`
`disabled`、`:508-525` `unavailable`、`:527-544` `manual_fallback_only`）都发生在任何罚分累加
**之前**并直接 `return`；唯一走到末尾的返回恒为 `blocked:false`（:647）。
延迟罚分经 `Math.min(penalty, Math.max(0, Math.floor(ceiling)-1))` 硬截断
（`routeLatencyPenalty.js:188-189`）；`ceiling` 非有限正数时不施加额外顶（只用档位罚分）。
*意义*：把多目标路由做成**可行性裁剪 + 字典序 + 有界扰动**而非加权和——加权和的权重一旦漂移
就会误杀慢通道。**注意有界性只对延迟这一项成立**（其余罚分默认值已越默认 $\mathrm{ceiling}=40$，
见 §0.3 更正）。
**测试**：`tests/services/gateway/routeLatencyPenalty.test.js:85-92` 断言 `very_slow`（22）在
`ceiling=10` 时被夹到 9；`ceiling=40` 时罚分 22 $<40$；`:71-74` 断言 `latencyPenalty` 对 fast/typical/
insufficient 恒 0。

**定义（延迟分档）.** 由 EWMA $L_a$、样本数 $n_a$、样本年龄 $t_a$ 归档：

$$
\mathrm{classify}(L_a,n_a,t_a)=
\begin{cases}
\texttt{insufficient\_data} & n_a<n_\min\ \vee\ L_a\le0\ \vee\ t_a>\tau_\text{stale}\\
\texttt{fast} & L_a<\theta_\text{fast}\\
\texttt{typical} & L_a<\theta_\text{slow}\\
\texttt{slow} & L_a<\theta_\text{very\_slow}\\
\texttt{very\_slow} & \text{否则}
\end{cases}
$$

默认 $n_\min=3$、$\theta_\text{fast}=1500$、$\theta_\text{slow}=4000$、$\theta_\text{very\_slow}=9000$（ms）、
$\tau_\text{stale}=1800000$（30min）；档位罚分 $p_\text{tier}\in\{0,0,12,22\}$。

**命题 001.11（冷启动与陈旧不误伤）.** $n_a<n_\min$ 或 $t_a>\tau_\text{stale}$ ⇒ 罚分恒 0。
**测试**：`routeLatencyPenalty.test.js:53-61` 断言 `samples=2` 与 `samples=0` 在 `ewmaMs=9000` 下仍为
`insufficient_data`；`ageMs=1800001` → `insufficient_data` 而 `ageMs=1800000` → `very_slow`
（边界含在窗口内）；`:64-67` 断言 `ewmaMs ∈ {0, -5, NaN}` 均为 `insufficient_data`。

**命题 001.12（阈值单调性 / 坏 env 自愈）.** 即使 env 给出乱序阈值，分类仍是良构的五档划分。
*证明要点*：`classifyLatency` 内 `slow = Math.max(t.slowMs, fastMs)`、
`verySlow = Math.max(t.verySlowMs, slow)`（`routeLatencyPenalty.js:144-145`）
⇒ $\theta_\text{fast}\le\theta_\text{slow}\le\theta_\text{very\_slow}$，五个分支构成全划分且互斥。
**测试**：`routeLatencyPenalty.test.js:33-50` 五档边界逐值断言（800/1499→fast；1500/3999→typical；
4000/8999→slow；9000/30000→very_slow）。

**命题 001.13（门关逐字节回退）.** `KHY_ROUTE_LATENCY_AWARE` 取 CANON off-words
（`0/false/off/no`）⇒ 罚分恒 0、理由恒 `null`，`totalPenalty` 逐字节回退。
**测试**：`routeLatencyPenalty.test.js:21-29` 断言四个 off-word 全关、默认空 env 为开；
`:95-96` 门关时 `latencyPenalty({ewmaMs:12000,samples:10})===0`；`:118-126` 门关时
`buildLatencyReason(...)===null`、异常输入不抛。

**定义（EWMA 状态层）.** $L_a\leftarrow \alpha x+(1-\alpha)L_a$，$\alpha=0.3$；首样本直接置值；
非有限或 $\le0$ 的样本被丢弃。

**命题 001.14（坏样本不污染）.** $\neg\mathrm{finite}(x)\vee x\le0$ ⇒ 不改写 $L_a$、不增样本数。
*证明要点*：`routeLatencyStore.record` 入口早退（:105-108）。
**测试**：`tests/services/gateway/routeLatencyStore.test.js`（97 行，jest）——
`:32-38` 首样本直接置值、`samples=1`；`:40-52` EWMA 递推 $0.3\cdot5000+0.7\cdot1000=2200$；
`:54-63` 非法 latency（0/负/NaN/字符串）被忽略且 `samples` 不增；`:65-69` key 大小写归一；
`:71-76` 未知 adapter 返 `{ewmaMs:null, samples:0, ageMs:Infinity}`；`:92-96` 异常输入不抛。

**不变量与复杂度.** `routeLatencyPenalty` 是**纯叶子**：零 IO、不读时钟、绝不抛
（每条路径 `try/catch` 回退 `0`/`null`/`insufficient_data`）；`routeLatencyStore` 做 fs IO
（`route_latency.json`，落 `getDataDir('gateway')`），**不是**纯叶子，但同样 best-effort。
`getStats` 对从未见过的通道返回 `{ewmaMs:null, samples:0, ageMs:Infinity}` ⇒ 必然落入
`insufficient_data`。

**接入点.** `services/gateway/routeLatencyPenalty.js :: classifyLatency / latencyPenalty /
buildLatencyReason / isRouteLatencyAwareEnabled / _tuning`（导出面 :241-247，5 个全部实测存在）；
`services/gateway/routeLatencyStore.js :: record / getStats / getReport / _reset`
（导出面 :176-181；**`_alpha`（:27-30）是模块内函数，未导出**）；
注入点 `services/gateway/aiGatewayRoutingMethods.js:623-637`（`buildLatencyReason` 经
`try/catch` 包裹，缺失/异常即不加罚分）。

> **覆盖缺口（事实）**：`tests/services/gateway/routeLatencyAware.e2e.test.js` 只有 12 行，
> 文件头自述「QUARANTINE: the original tests in this file were lost to encoding corruption」，
> 仅保留 `expect(true).toBe(true)` 占位。**延迟感知的端到端覆盖实际为 0**，欠账记
> `tests/DEBT.md`（该文件本轮未核实存在）。

---

### 2.4 第四层 —— key / account 两级负载选取

#### 2.4.1 账号池（Power-of-two-choices）

**定义.** 负载键 $\mathrm{loadKey}(a)=$ 使用近度（`last_used_at`，从未使用 $\mapsto0$，
缺失时回退 `created_at`）；$\mathrm{P2C}$ 均匀随机抽两个**互异**候选取较闲者。

**命题 001.15（LRU 精确轮转）.** 在「选中即把 `last_used_at` 戳为当前时钟」的闭环下，
反复 LRU 选择是精确轮转：每账号被选次数满足 $\max-\min\le1$。
*证明要点*：`selectLru` 取 $\mathrm{loadKey}$ 最小者（`accountSelector.js:72-78`），等值时按 id 破平
（:59-66）；把选中者戳成最大值后，它必然排到队尾 ⇒ 形成一个确定性循环。
**测试**：`tests/services/accountSelector.test.js:68-82`（4 账号 × $4N$ 轮）断言
$\max-\min\le1$ 且每个账号都被用到。

**命题 001.16（只有 'Balance' 均衡）.** $\mathrm{policyForMode}(m)=\texttt{mru}$
对一切 $m\ne\texttt{balance}$；`mru` 取**最**近使用者（旧粘性行为）。
*证明要点*：`policyForMode` 的三元判定（:109-112）⇒ 非 Balance 模式逐字节保留旧行为。
**测试**：`accountSelector.test.js:131-147` 断言 `policyForMode` 仅 `'Balance'` 走均衡（默认 `p2c`），
其余保持 MRU；默认策略经 `KHY_ACCOUNT_BALANCE_POLICY` 可调（`'lru'` 生效、`'garbage'` 回落 `p2c`）。

> **更正（原命题 001.15 的 $\Theta(\ln\ln N)$ 最大负载界，已从第一档删除）**
> 原稿称「P2C 把最大负载从均匀随机的 $\Theta(\ln N/\ln\ln N)$ 降到 $\Theta(\ln\ln N)$
> （Azar/Broder/Karlin/Upfal）」并把它列为核心性质。该定理**不适用于本实现**：
> - Azar 等的结果是「$N$ 个球投 $N$ 个桶、每次二选一取**占用球数**较少者」的最大占用。
> - 本实现的「负载」不是计数：`loadKey`（`accountSelector.js:42-51`）返回 `last_used_at` 的
>   **时间近度**（从未使用 → 0，缺失回退 `created_at`），`_lessLoaded`（:59-66）按时间戳比较。
>   计数与时间近度不是同一个负载度量——**从未使用过的账号 loadKey 恒为 0，被系统性地视为最闲**。
> - 测试侧也无法承担该断言：`accountSelector.test.js:103-117` 只断言 `p2cSpread < uniformSpread`
>   与 `p2c.max < 1.25*(T/N)`，且仅 $N=8$、$T=4000$、单一 seed——既非渐近，也未测最大负载的 $\Theta$ 阶。
> ⇒ 保留的只有**经验性**陈述：P2C 的极差显著小于均匀随机（登记于 §6.2，属「已实现但性质未证明」）。
> $\Theta(\ln\ln N)$ 界登记于 §6.2，需要先把负载度量换成真计数才能谈。

**接入点.** `services/accountSelector.js :: loadKey / selectLru / selectPowerOfTwo /
pickBalanced / policyForMode / defaultPolicy`（导出面 :145-152，6 个全部实测存在）；
账号封禁后的重选 `services/accountPool.js :: cooldownAccount(:1381) / setSchedulingConfig`。

#### 2.4.2 key 选取（线性打分 + 三段式双桶滑动窗口）

**定义（hybrid 线性效用）.** 在最高优先级组内按

$$
\mathrm{score}(k)=100\cdot\frac{f_k}{n_k}+8\cdot b_k+0.05\cdot q_k
$$

升序取最小，$f_k/n_k$ 为失败率（分母至少 1）、$b_k$ 为 backoff 档、$q_k$ 为累计请求数；
差 $<10^{-9}$ 视为相等并按 `keyId` 字典序破平。

**命题 001.17（浮点容差下的确定性）.** 对任意候选集，$\mathrm{score}$ 差落在
$(-10^{-9},10^{-9})$ 内即触发确定性 tie-break ⇒ 选择是输入的纯函数（无随机源）。
*证明要点*：`selectHybrid` 的 `if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;` 之后必落到
`sortByKeyId`（`keySelector.js:150-153`）。
**测试**：`tests/keySelector.test.js`（56 行，jest）断言策略别名归一（:16-21）、per-provider 策略覆盖
（:23-30）、`least_fail` 确定性选取（:32-42）、round-robin 不越出最高优先级组（:44-55）；
`tests/gateway/keySelector.exports.test.js`（105 行，jest）锁定导出面（STRATEGIES 冻结 +
5 个导出符号为函数）。

**定义（双桶滑动窗口计数，三段封闭式）.** 窗口 $W=60\,000$ms，每 key 存 `{cur, prev, windowStart}`
三个数。设 $t_0=\texttt{windowStart}$、$\Delta=t-t_0$：

$$
\widehat{q}(t)=
\begin{cases}
\mathrm{prev}\cdot\max\!\left(0,\ 1-\dfrac{\Delta}{W}\right)+\mathrm{cur} & \Delta<W\\[6pt]
\mathrm{cur} & W\le\Delta<2W\\[4pt]
0 & \Delta\ge2W
\end{cases}
$$

> **更正（原稿只给了第一段，导致命题 001.19 推不出来）**
> 原稿把 $\widehat{q}(t)=\mathrm{prev}\cdot\max(0,1-\frac{t-t_0}{W})+\mathrm{cur}$ 当作该计数器的
> **唯一**封闭式定义。该式在 $\Delta\ge2W$ 区间与代码不符，且与文档自己的命题 001.19 矛盾：
> `keySelector.js:170-178` `_weightedCount` 写的是
> `if (elapsed >= COOLING_WINDOW_MS) { return elapsed >= COOLING_WINDOW_MS * 2 ? 0 : counter.cur; }`。
> 当 $\Delta\ge2W$ 时代码返 0，而按原稿公式 $\max(0,1-\Delta/W)=0$ ⇒ $\widehat q=\mathrm{cur}\ne0$
> （此时 cur 是上一个窗口的计数，未滚动则 $>0$）。原定义漏了第三段分段，故推不出它自己断言的命题。
> 上面给出的三段式才是与代码逐点一致的封闭式定义。

**命题 001.18（$O(1)$ 记录与查询、零数组分配）.** `recordKeyUsage` 与 `isKeyCooling` 均为常数时间、
不分配数组。
*证明要点*：三条赋值 + 一次 Map 查（`keySelector.js:183-197` / `:202-208`）；对比时间戳数组方案的
$O(n)$ filter，避免高频短生命期数组的 GC 压力。
**测试**：本轮未定位到对 `_weightedCount` 的直接单测；`keySelector.test.js` 只覆盖策略选取面。
`_cleanupStaleState`（:286-303）按同一 $\Delta\ge2W$ 条件删除条目，且由 5 分钟一次的
`setInterval`（:305-309，已 `unref`）驱动，故 `_recentRequestCounters` 有界。

**命题 001.19（越窗归零）.** $\Delta=t-t_0\ge2W$ ⇒ $\widehat{q}=0$ ⇒ 该 key 必然不处于冷却。
*证明要点*：直接由上面的第三段给出；`_cleanupStaleState` 按同一条件删除条目 ⇒ 存储有界。
**连续性附注（真性质）**：$\widehat q$ 在 $\Delta=W$ 处连续（两侧都趋于 $\mathrm{cur}$），
在 $\Delta=2W$ 处有大小为 $\mathrm{cur}$ 的**跳变不连续**——这正是 §6.2「错误率窗口 tumbling」
那一类「边界跳变」在 key 层的同型体现，只是这里跳向 0（安全侧）。

**接入点.** `services/gateway/keySelector.js :: resolveStrategy / selectCandidate /
recordKeyUsage / isKeyCooling`（导出面 :311-320，另含 `STRATEGIES / normalizeStrategy /
parseStrategyMap` 三个 re-export）；**模块内符号（未导出，不可作外部接入点）**：
`selectRoundRobin / selectLeastFail / selectLeastUsed / selectHybrid / selectFillFirst /
selectRandom / filterTopPriority / sortByKeyId / _weightedCount / _cleanupStaleState`。

> **诚实记录**：这三个系数（100 / 8 / 0.05）**没有任何推导、没有 env 覆盖**，是纯手调魔法数。
> `ucbRouter` 正是为取代这类手调分数而生，但它只取代了 **adapter 层**，没取代 key 层。见 §6.2。

---

### 2.5 第五层 —— 兜底（甩出）资格：归属四格划分 + 加权证据阈值

> 本节把 `fallbackEligibilityPolicy.js`（524 行，纯叶子：零 IO、确定性、绝不抛、不读 env）
> 形式化。原稿只在本节位置留了一条 §6.2 缺口行且行数写错（432），现补上数学对象；
> **接线面（调用点如何接入选路）仍未逐行确认，保留在 §6.2**。
>
> **编号说明**：本篇命题 001.20a / 001.20b 与 §3.1 的 001.20 同属「判据的小样本语义」一支。
> 001.20 是原稿既有编号（错误率窗口的小样本退化），保留不动；本节两条是本次补写，故加后缀。

**定义（失败归属的四格划分）.** 单条失败归入四格，是失败空间的一个划分：

$$
\mathrm{own}(x)\in\{\texttt{channel},\texttt{environment},\texttt{request},\texttt{unknown}\}
$$

判定顺序为**首个命中即停的字典序**：HTTP 码 $\{401,403,429,400,404\}\Rightarrow\texttt{request}$；
类型名在 request 侧集合 $\Rightarrow\texttt{request}$；$5xx\Rightarrow\texttt{channel}$；
消息命中 `ENV_SIGNATURE_RE`（`EAI_AGAIN|getaddrinfo|ENOTFOUND|proxy tunnel|tunneling socket`）
$\Rightarrow\texttt{environment}$；类型在 channel 侧集合或瞬态传输消息 $\Rightarrow\texttt{channel}$；
否则 $\texttt{unknown}$（`fallbackEligibilityPolicy.js:166-194`）。
**刻意不含 `ECONNREFUSED`**：它更像目标端点死，不构成环境证据。

**定义（D2 加权证据聚合 + 证伪闸门）.** 记远端适配器 $k$ 的最高证据权重

$$
w_k=\max_{x\in\mathcal A_k}\{\,2\cdot\mathbb 1[\mathrm{type}(x)=\texttt{network}],\ \mathbb 1[\mathrm{type}(x)=\texttt{timeout}]\,\},
\qquad \Omega=\sum_k w_k
$$

则环境级不通当且仅当

$$
\mathrm{environmental}\iff \neg\mathrm{remoteSuccess}\ \wedge\ \Big(\Omega\ge3\ \vee\ |\Sigma|>0\Big)
$$

其中 $\Sigma$ 为命中的环境特征码集合；$\mathrm{remoteSuccess}$ 为「全轮出现任一**远端**成功」
（本地通道成功**不**证伪：local 通恰是环境级的典型表现）；聚合前剔除三类：
`virtualSkip`、本地适配器、以及携带**非瞬态上游真因**（额度用尽/缺 Key/免费层指纹/模型不支持）
的 attempt（`:215-268`）。

**命题 001.20a（证据权重的小样本语义）.** $\Omega\ge3$ 的可达构型恰为
$\{2\times\texttt{network}\}$、$\{1\times\texttt{network}+1\times\texttt{timeout}\}$、
$\{3\times\texttt{timeout}\}$（按不同远端适配器去重后）——即**至少两条不同远端通道**才可能成立，
单条失败永远构不成环境级。
*证明要点*：$w_k\le2$ 且去重按适配器取 max ⇒ $\Omega\le2\cdot|\{k\}|$；$\Omega\ge3\Rightarrow|\{k\}|\ge2$。
**测试**：`tests/gateway/fallbackEligibilityPolicy.test.js`（654 行，node:test）——
`:159-176` B-01/B-02 断言「两个不同远端 network」与「network+timeout」恰达阈值 3；
`:178-188` B-03 三个不同远端 timeout 达 3；**`:189` B-04 断言「同一远端多次 network 去重后 $2<3$
⇒ 非环境级」——正是命题 001.20a 的「至少两条不同远端」那条小样本语义**；
A-08（:121）断言特征码先于 channel 类型名；A-09（:133）断言坏输入不抛。

**命题 001.20b（三态决策是全函数）.** $\mathrm{decide}$ 把（钉选类型, 归属, 环境级）映到
$\{F\ \text{甩},\ E\ \text{环境级不甩},\ B\ \text{停下报错}\}$，顺序为首个命中即停：
用户钉选 $\Rightarrow B$；`request` 归属 $\Rightarrow B$；环境级 $\Rightarrow E$；单条环境特征码 $\Rightarrow E$；
`channel` 归属 $\Rightarrow F$；其余（`unknown`）$\Rightarrow B$（**保守停下**）；异常 $\Rightarrow B$。
*证明要点*：`decideFallback` 的六个顺序分支 + catch 兜底（`fallbackEligibilityPolicy.js:286-310`），
无落空路径。
**测试**：`tests/gateway/fallbackEligibilityPolicy.test.js`（654 行，node:test）——
`:395-401` C-01 三态基本映射；`:403-408` C-02 E 的第二入口（单条特征码不依赖聚合标志）；
`:409-425` C-03/C-04 用户钉选恒 B 而 env 钉选受归属约束；`:426-438` C-05 优先级
（request 硬信号 > 环境级 > channel）；`:439-446` C-06 坏输入 → B 不抛。
**接入点.** `services/gateway/fallbackEligibilityPolicy.js :: classifyFailureOwnership /
probeEnvironmentOutage / decideFallback / classifyDestination / strictRelaxQualifies /
planEnvOutageSkipStep / isEnvOutageActive / resetEnvOutagePass / ENV_OUTAGE_REPORT_NOTE`
（导出面 :510-524，9 个全部实测存在）。

---

## 3. 失败记账层：两本账 + 一个 FSM

### 3.1 通道级账 —— 熔断开闸 / 半开 / 恢复

**定义（双开闸判据的析取）.** 记 $k_a$ 为连续失败数、$\mathrm{rate}_a$ 为窗口错误率、
$\mathrm{total}_a$ 为窗口样本数：

$$
\mathrm{open}(a)=\mathrm{eligible}(a)\ \wedge\ \Big[\underbrace{k_a\ge K}_{\text{连续失败}}\ \vee\ \underbrace{(\mathrm{rate}_a\ge\rho\ \wedge\ \mathrm{total}_a\ge m)}_{\text{错误率}}\Big]
$$

默认 $K=3$（clamp $[2,20]$）、$\rho=0.6$、$m=10$（clamp $[1,1000]$）。
$\mathrm{eligible}(a)$ 排除 payload 作用域失败与
`{network, timeout, rate_limit, overloaded, cancelled, empty, no_provider}` 七类
（`aiGatewayCooldownMethods.js:347-351`）——这些是
**环境抖动/上游配额/模型行为**，不是通道健康信号。另有一类**零信号失败**
（`_ZERO_SIGNAL_FAILURE_TYPES`，:238-245）在函数最顶部早退，完全不落痕迹（不写 lastError、
不 incrFailure、不进错误率窗口、不进 bandit），只广播一次事件。

**命题 001.20（小样本退化为连续失败判据）.** 若 $\mathrm{total}_a<m$ 则错误率支恒假，
$\mathrm{open}(a)\equiv(k_a\ge K)$ ⇒ 小样本下行为与旧版逐字节一致。
*证明要点*：`rateOpen` 的 `windowStats.total >= ERR_RATE_MIN_REQUESTS` 合取项（:381）。
**测试**：`tests/gateway/circuitBreaker.management.test.js`（208 行，jest）直接在
`MemoryHealthStore` 上断言 `recordWindowOutcome`/`getWindowStats` 的 `total/failed/rate` 记账
（3 次中 2 次失败 ⇒ `total=3, failed=2, rate≈2/3`，:36-46）、空窗口 `rate=0`（:48-52）、
`clearFailure` 重置窗口（:54-60）。**注意该套件的 gateway 级用例带 `if (!gateway) return` 守卫**
（:85、:108、:138、:154、:164）——单例重依赖在 CI 可能加载失败，该条覆盖可能静默跳过。

**定义（指数冷却升级）.** $\mathrm{over}=\max(0,k_a-K)$，

$$
\mathrm{cooldown}(a)=\min\!\Big(C_\max,\ \max(c_a,C_0)\cdot 2^{\min(\mathrm{over},\,S_\max)}\Big)
$$

默认 $C_0=30\,000$、$C_\max=300\,000$、$S_\max=4$（clamp $[1,16]$）；$c_a$ 为按 errorType 解析出的
基础冷却。开闸时才升级，未开闸时 $\mathrm{cooldown}(a)=c_a$（:402-409）。

**命题 001.21（退避唯一真源 + 全输入域等价）.** 上式即
`circuitBreaker.computeBackoffMs({baseMs: max(c_a,C0), attempt: over, maxSteps: S_max, maxMs: C_max})`，
与被它取代的三条旧内联公式在全输入域逐点相等。
**测试**：`tests/services/circuitBreakerBackoff.test.js`（104 行，jest）对三条旧公式
（cooldown escalation 3×9 组、rate-limit pre-retry 2×2×9 组、breaker half-open re-open 6 组，
共 69 组参数）逐一 `expect(unified).toBe(legacy)`（:58-104）。

**命题 001.22（退避单调非降 + 双饱和）.** $\mathrm{backoff}$ 对 attempt 单调非降，
且在 $C_\max$（值饱和）与 $S_\max$（步数饱和）两处饱和。
*证明要点*：$2^{\min(\mathrm{over},S_\max)}$ 对 attempt 非降；外层 `Math.min` 截顶。
**测试**：`circuitBreakerBackoff.test.js:27-34` 遍历 `attempt ∈ [0,12]` 断言非降；
`:36-37` `attempt=100, maxMs=5000` ⇒ 5000；`:40-42` `attempt=10, maxSteps=4` ⇒ $1000\cdot2^4=16000$；
`:45-48` `baseMs=1e9, attempt=1` ⇒ `DEFAULTS.maxResetTimeoutMs`(300000)。

**命题 001.23（坏输入不抛）.** 负 base / NaN multiplier / 无参 ⇒ 回退安全值而非抛。
**测试**：`circuitBreakerBackoff.test.js:51-55` 断言 `computeBackoffMs({baseMs:-5,attempt:2})===0`、
`multiplier:NaN` 时仍按 `DEFAULTS.backoffMultiplier=2` 走、`computeBackoffMs()===0`。

**定义（半开恢复门）.** 恢复侧要求**连续成功**计数 $\ge S=2$（`GATEWAY_CIRCUIT_SUCCESS_THRESHOLD`，
clamp $[1,10]$）才完全清账；未达标期间保持 `halfOpen` 并把 streak 持久化进
`hostate:` 键（TTL $=\mathrm{cooldown}+60\,000$ms）供重启续命（:545-603）。

**命题 001.24（半开期一次 circuit-eligible 新失败即快速重开）.**
**成立前提：探针失败必须是 `circuitEligible` 类型。** 此时 `_adapterFailures` 仍保持高位，
且 `_recordAdapterFailure` 的 `resetHalfOpen()`（:438）会清掉 streak ⇒ 探针失败无需等满冷却即可重开。
> **更正（原稿漏掉 `circuitEligible` 前提）**：`circuitEligible` 把
> `network/timeout/rate_limit/overloaded/cancelled/empty/no_provider` 七类排除（:347-351）；
> `rateOpen`（:379-382）与 `consecutiveOpen`（:389）都以它为前提，`circuitOpen = consecutiveOpen || rateOpen`
> （:390）。**若半开探针以 `timeout` 失败——死通道最常见的失败形态——则 `circuitOpen=false`，
> 既不 `setCooldown` 也不升级退避，只按 errorType 的基础冷却 $c_a$ 走，「快速重开」不发生。**
*证明要点*：半开分支只放宽**本地镜像**（`at:0`，:572-579），不动 store 的连续失败计数。
**测试锚点**：`circuitBreaker.management.test.js:126-161` 覆盖 success_threshold 恢复门
（`halfOpen` 镜像、threshold=1 回落 legacy、closed 快路径不变）。

**命题 001.25（同步镜像先热 ⇒ 同 tick 内读己写）.**
失败/成功都先把本地 `_adapterLastError` 写热，再 await 异步 IO，避免并发请求在 await 窗口
读到陈旧状态。
*证明要点*：`_recordAdapterFailure` 在 `getFailureCount()` 之前就写 `_adapterLastError`
（:307-315，await 在 :322）；`_clearAdapterFailure` 在 `recordWindowOutcome()` 之前按 `inRecovery`
早退清理（:529-535，await 在 :540）。
> **更正（原稿称之为「线性一致性」并引用了不存在的符号）**
> 1. 代码顺序只能保证「写先于 await」，即单线程事件循环里的一条 **happens-before** 边，
>    **给不出线性一致性**。两次并发失败可交错为：A、B 都读到同一个 `consecutiveFailures`（:322），
>    都写同一个 `failureCountAfterRecord`（:452），最终本地计数低于 store 的 INCR 值——
>    **镜像与权威状态发散**。单线程 JS + await 点不构成线性一致化。
> 2. `_recordAdapterSuccess` **这个符号不存在**（对 `core/runtime/node` 全树 Grep `_recordAdapterSuccess`
>    → 0 命中）。文档描述的 `:529-535` 早退块和 `:540 await recordWindowOutcome()` 实际都在
>    `_clearAdapterFailure`（:481-621）函数体内。原稿把一个真实函数误名成一个不存在的函数。

> **命题 001.26（记账绝不抛）—— 原稿为假，已整体移入 §6.2**
> 原稿称「所有 `_healthStore` 调用包在 try/catch ⇒ 记账失败不可能把一次已经失败的请求变成另一个
> 异常」，证明要点点了六个区间。逐行实测：**被点名的 6 个方法中有 4 个并未逐一 try/catch**。
> - **裸 await（无 try）**：`getFailureCount`（:322）、`incrFailure`（:434）、`recordLastError`（:435）、
>   `setCooldown`（:437）、`resetHalfOpen`（:438）——四条连续裸 await；`_clearAdapterFailure` 内
>   `clearFailure`（:610）也是裸 await。
> - **确有 try 的**：`recordWindowOutcome`+`getWindowStats`（:373-378）、`setHalfOpenState`（:443-447）、
>   `recordWindowOutcome`（:539-543）、`recordSuccess`（:553-557）、`setHalfOpenState`（:561-565）、
>   `resetHalfOpen`（:591-595）、`clearHalfOpenState`（:598-602）。
> - `_recordAdapterFailure` 函数体（:225-479）**没有外层 try/catch**（:300-320、:345-382 均不在 try 内）。
> ⇒ 任一 store 抛错会直接穿出失败记账路径。该安全性结论在所引行号上不成立，作为缺口登记于 §6.2。

**不变量.** 窗口是 **tumbling 不是 sliding**：`redisHealthStore.js:216-224`（MemoryHealthStore）与
`:644-660`（Redis 路径，两个 INCR 共享一个 TTL）到期即整窗重置
（`now > w.expiresAt` ⇒ `{total:0, failed:0, expiresAt: now + WINDOW_TTL_MS}`），
且 :639-643 明说一旦过期两个键一起消失 ⇒ **窗口边界处错误率会跳变**
（刚跨窗时 `total` 归零、小样本退化）。这与 `circuitBreaker.js` 里真正的滑动窗口
（`_failures` 时间戳数组 + `_pruneFailures`，:202-204）**语义不一致**，见 §6.2。

**接入点.** `services/gateway/aiGatewayCooldownMethods.js :: _recordAdapterFailure(:225-479) /
_clearAdapterFailure(:481-621) / resetAdapterFailures(:640) / _resolveFastFailCooldownMs /
_scheduleCooldownSelfHealMidpointTimer / _clearCooldownSelfHealMidpointTimer`
（**不存在 `_recordAdapterSuccess`**；mixin 面共 18 个方法，见
`tests/gateway/aiGatewayCooldownMethodsLeaf.test.js:18-25`）；
`services/gateway/redisHealthStore.js :: recordWindowOutcome / getWindowStats / getFailureCount /
incrFailure / recordSuccess / recordLastError / setCooldown / resetHalfOpen / setHalfOpenState /
clearHalfOpenState / clearFailure / getAllAdapterStates / cleanup`
（`MemoryHealthStore` 与 `RedisHealthStore` 两套同类方法；导出面仅 `{RedisHealthStore, MemoryHealthStore}`，
`:757`；**`WINDOW_TTL_MS` 是模块级 const，未导出**）；
`services/circuitBreaker.js :: computeBackoffMs / CircuitBreaker / getBreaker / getAllStatus /
resetAll / STATE / DEFAULTS`（导出面 :298-306）。

---

### 3.2 模型级账 —— $(\text{adapter},\text{model})$ 粒度健康账本

**定义（三分类）.** $\mathrm{classify}(\epsilon)\in\{\texttt{permanent},\texttt{transient},\texttt{ignore}\}$：

$$
\texttt{permanent}\iff \mathrm{isModelNotFound}(\epsilon)\ (\text{含消息文本回退})
$$

$$
\texttt{transient}\iff \mathrm{errorType}\in\{\texttt{rate\_limit},\texttt{timeout},\texttt{network},\texttt{server\_error},\texttt{unavailable},\texttt{overloaded}\}
$$

其余（auth/bad_request/cancelled/unknown…）一律 `ignore`——**保守不记**。

**定义（账本状态机）.** key $=\texttt{adapter|model}$（小写 trim，缺段返 `''`）。
`success` ⇒ 清账；`permanent` ⇒ `kind='broken'`，`until = at + T_broken`，`rounds` 进位；
`transient` ⇒ 滑动窗口 $W_t$ 内计 strikes，第 $N_t$ 次才 `kind='tripped'`（短冷却 $T_\text{trip}$）。
默认 $T_\text{broken}=30\,\text{min}$、$W_t=60\,\text{s}$、$N_t=3$、$T_\text{trip}=60\,\text{s}$、
$\text{rounds}_\text{cap}=3$（`modelHealthLedger.DEFAULT_CFG`，:46-52）。

**定义（状态查询）.**

$$
\mathrm{status}(\ell,a,m,t)=
\begin{cases}
\texttt{broken} & \texttt{kind}=\texttt{broken}\ \wedge\ t<\texttt{until}\\
\texttt{probe-due} & \texttt{kind}=\texttt{broken}\ \wedge\ t\ge\texttt{until}\\
\texttt{tripped} & \texttt{kind}=\texttt{tripped}\ \wedge\ t<\texttt{until}\\
\texttt{ok} & \text{否则}
\end{cases}
$$

**命题 001.27（一次 transient 绝不拉黑）.** 窗口内第 $1,2$ 次 transient 不改 `kind`（只留 `hits`），
第 $N_t=3$ 次才 trip ⇒ 单次 429 绝不影响可选集。
*证明要点*：`tripped = hits.length >= c.transientStrikes`（:190），未达时
`kind: String((prev && prev.kind) || 'ok')`（:192）。
**测试**：`tests/services/gateway/modelHealthLedger.test.js`（148 行，node:test）:64-79 逐条断言
一次 429 → `ok`、两次 → `ok`、窗口滑出后仍 `ok`、第三次 → `tripped`、到期回 `ok`。

**命题 001.28（broken 不自动解禁）.** TTL 到期只降级为 `probe-due`，必须探活成功才清账。
*证明要点*：`statusOf` 的 broken 支 `now < Number(e.until || 0) ? 'broken' : 'probe-due'`（:227-229；
tripped 支同型在 :230-232）；`recordProbeResult` 成功才 `delete entries[key]`，失败则续一个 $T_\text{broken}$
且 `rounds+1`（:243-268）。
**测试**：`modelHealthLedger.test.js:49-62` 与 `:92-108` 在时钟注入下断言
`broken → probe-due → re-break` 流转、`recordProbeResult` 轮次累计（`brokenRounds` 1→2→0）。

**命题 001.29（success 立刻恢复信任）.** 一次 success 即删账（含 broken）⇒ 上游突然又通时
不需要等 TTL。
*证明要点*：`recordOutcome` 的 success 支 `if (prev) { delete entries[key]; }`（:153-157）。
**测试**：`modelHealthLedger.test.js:60-61`（broken 后一次 success → `ok`）、`:105-107`
（probe 成功清账且 rounds 归零）。

**命题 001.30（保守不记与容错键）.** `classifyFailure(undefined, undefined)='ignore'`；
`keyOf` 对缺段返 `''`（调用方据此跳过，不会造出半键条目）；`ignore` 类**原样返回同一个账本对象**。
**测试**：`modelHealthLedger.test.js:34-41` 断言 `classifyFailure('model_not_found','')='permanent'`、
`classifyFailure('', 'The model gpt-9 does not exist')='permanent'`（消息文本回退）、
`classifyFailure('auth_error','401')='ignore'`、`classifyFailure(undefined,undefined)='ignore'`；
`:43-47` 断言 `keyOf(' API ',' GLM-4V ')='api|glm-4v'`、`keyOf('api','')===''`、`keyOf(null,'x')===''`；
`:81-90` 断言 ignore 类返回同一对象引用（`s1 === s0`）。

**命题 001.31（纯叶子契约）.** 零 IO、确定性（时钟经 `at` 注入）、返回**新**账本不改入参、
绝不抛（任何异常返回原账本）；门关时每个 mutator 都是恒等函数。
*证明要点*：`entries = { ...ledger.entries }` 浅拷贝后写（:151 与 :252）；每个 export 外层 `try/catch`；
门关早退 `if (!isEnabled(env)) return ledger;`（:245-247、:310-312）。
**测试**：`modelHealthLedger.test.js:121-128` 的「绝不抛」断言（含 `recordOutcome(null,null,null,null)`）；
`:26-32` 断言 `isEnabled` 默认 ON、四个 off-word 关、**非 CANON 值（如 `'disabled'`）仍 ON**；
`:110-119` 门关时 mutator 返回同一对象；`:130-148` 同事件序列 → 结构相同的账本。

**不变量.** 连续 $N\ge3$ 轮探活失败 ⇒ `brokenRounds ≥ 3` ⇒ **IO 壳**据此降权整渠道
（叶子只如实记分，不做降权决策）。这是「模型级账本反向影响通道级决策」的唯一通路
（`autoModelRouting.observeFailure`，:822）。

**接入点.** `services/gateway/modelHealthLedger.js :: DEFAULT_CFG / isEnabled / classifyFailure /
keyOf / newLedger / recordOutcome / statusOf / recordProbeResult / brokenRounds /
describeModelHealthLedger`（导出面 :294-304）；
IO 壳 `services/gateway/autoModelRouting.js :: isEnabled / recordOutcome / observeFailure`
（:141/:308/:822，导出面 :884-892）。

---

## 4. 预算与时限层：把 $\mathbb{E}[\tau]$ 的尾部钉住

**定义（同适配器退避 + 抖动）.** 第 $k$ 次重试（$k\ge1$，即第 $k$ 个 attempt 失败后、
第 $k+1$ 个 attempt 之前）的等待

$$
d_k=\min\!\big(D_\text{cap},\ \mathrm{round}(b\cdot f^{k-1}+U(0,\,0.3\,b))\big),
\qquad b=350,\ f=1.8,\ D_\text{cap}=1800
$$

轮次经 `clampRetryRounds(requested, 3)` 收敛到 $[1,10]$，且 **fn 收到的 `maxAttempts` 也是收敛后的真值**
（adapter 侧「第 N/M 次」文案不会承诺做不到的轮数）。

**命题 001.32（轮次预算有界且与 failover 预算不相交）.** 同一操作的总轮次 $\in[1,10]$；
换一条通道再试是**故障转移**，不计入该预算，由 `maxTotalAttempts` 单独封顶。
*证明要点*：`constants/retryBudget.js:19-21` 的注释即此语义；`_retryWithBackoff.js:121` 调用
`clampRetryRounds(_maxAttemptsRequested, 3)`。
**测试**：`tests/constants/retryBudget.test.js`（59 行，jest）断言 `MAX_RETRY_ROUNDS===10`、
`clampRetryRounds(0)=-1→1`、`clampRetryRounds(11)=10`、`clampRetryRounds(100)=10`、
`clampRetryRounds(NaN/undefined/null/'abc')` 走 fallback、`clampRetryRounds(NaN,5)=5`。

**命题 001.33（AbortError 不被重试 + 抖动区间的精确形状）.** `error.name==='AbortError'` 直接抛出；
抖动加在 clamp **之前**，且取整用 `Math.round` 不是 `floor`：

$$
d_k\in
\begin{cases}
[\,b\cdot f^{k-1},\ b\cdot f^{k-1}+0.3b\,] & k\le3\ \ (b f^{k-1}\in\{350,630,1134\},\ b f^{k-1}+0.3b\le1239<D_\text{cap})\\
\{D_\text{cap}\} & k\ge4\ \ (b f^{k-1}\ge2041.2>D_\text{cap}\Rightarrow d_k\equiv1800)
\end{cases}
$$

> **更正（两处不符）**：(1) 取整函数：`_retryWithBackoff.js:154` 用的是
> `Math.min(maxDelayMs, Math.round(rawDelay + jitter))`，原稿写 $\lfloor\cdot\rfloor$（floor）。
> (2) 原稿的区间 $d_k\in[b f^{k-1},\,b f^{k-1}+0.3b]$ **在 clamp 生效后不成立**：
> $b=350,f=1.8$ 时 $k=4$ 的 $b f^{k-1}=2041.2>D_\text{cap}=1800$，故 $k\ge4$ 时 $d_k\equiv1800$，
> 区间退化为单点。原表述只对 $k\le3$ 成立却未加限定；现已显式分段。
> 另注意 $k\le3$ 时 $b f^{k-1}$ 恰为整数，故 $\mathrm{round}(bf^{k-1}+U)\ge bf^{k-1}$（round 单调），下界不被抖动破坏。
*证明要点*：`if (error.name === 'AbortError') throw error;`（:137-139）先于
`Math.min(maxDelayMs, Math.round(rawDelay + jitter))`（:154）。
**测试锚点**：`tests/services/retryWithBackoff.test.js`（187 行，jest）测的是
`src/services/retryWithBackoff.js`（**另一个模块**，导出 `retryWithBackoff/parseRetryAfter/
isRetryableError/DEFAULT_ATTEMPTS/DEFAULT_MIN_DELAY`），**不是**适配器侧
`gateway/adapters/_retryWithBackoff.js`。适配器侧退避与本命题**本轮未定位到直接单测**，
登记于 §6.2。

**命题 001.38（总尝试预算是三段放大，不是常数）.**
$$
|\mathcal T|\ \le\ B_\text{agg},\qquad
B_\text{boost}=\max\!\big(B_\text{base},\ \min(20,\ B_\text{base}+\varepsilon)\big),\qquad
\varepsilon=4\ (\text{large})\ /\ 3\ (\text{normal})\ /\ 2\ (\text{small})
$$
*证明要点*：基础预算 $B_\text{base}=12/6/3$（clamp $[1,64]$，`aiGatewayGenerateMethod.js:2451-2458`）；
`retryBudgetAutoBoostEnabled` 在交互运行时默认 `'true'`（:2469-2478，回退值 `isKhyInteractiveRuntime`）；
扩容只发生一次（`retryBudgetBoostApplied` 闩，:2613），且只在 `_isNetworkJitterLikeFailure` 为真时
（:2600-2602），并把 `strictPreferredOnly && adapterKey===preferredAdapter` 的情形排除（:2597-2599）。
默认 large 交互任务的**实际上界是 16 而非 12**。
另有两道与 $B_\text{base}$ 正交的闸：级联从头重启次数
$\mathrm{restartCap}=\max(1,\min(4,\lfloor B_\text{agg}/12\rfloor))$（:4623-4627），
以及聚合尝试数 `shouldStopForAttemptCap(_totalAdapterAttempts)`（:4660-4661），
$B_\text{agg}=\texttt{resolveMaxTotalAttempts}$ 默认 48（clamp $[4,500]$，显式 off ⇒ $\infty$）。
> **更正（原 (C2) 把 $B_\text{total}$ 当恒成立式）**：预算在请求过程中会被抬高，故
> $|\mathcal T|\le B_\text{total}$ 作为恒成立式不成立。§7 的 env 清单里列了
> `GATEWAY_RETRY_BUDGET_JITTER_AUTO_BOOST`，但原稿全文没有任何一处把这个扩张建模进 (C2)，现已补上。

**定义（双时限）.** 首包超时 $D_\text{fb}$ 是从 attempt 起手计时的墙钟，**不被任何活动重置**，
只在 `markFirstByte()` 之后永久解除：

$$
D_\text{fb}=\mathrm{clamp}_{[5000,\,1800000]}\big(\text{optionsTimeoutMs}\ \text{或 env}\ \text{或}\ \{\text{large:}600000,\ \text{normal:}300000,\ \text{small:}120000\}\big)
$$

网关硬死线 $D_\text{hard}$ 是另一条独立墙钟（基于一次性捕获的 `startedAt`，免疫「状态输出重置计时」）：

$$
D_\text{hard}=\mathrm{clamp}_{[5000,\,1800000]}\big(\text{optionsTimeoutMs}\ \text{或 env}\ \text{或}\ \{\text{large:}600000,\ \text{normal:}300000,\ \text{small:}180000\}\big)
$$

**命题 001.34（时限优先级的确定性）.** 两条时限都满足：显式 optionsTimeoutMs > env > 任务规模默认；
三者皆缺失时取 `normal`；任何来源都落在 $[5000,1800000]$。
*证明要点*：`resolveFirstByteTimeoutMs` 的三段早退（`_gatewayFirstByteTimeout.js:85-107`）
与 `resolveGatewayHardTimeoutMs` 的同型三段（`_gatewayHardDeadline.js:85-114`）+ 各自 `_clamp`。
**测试**：`src/services/gateway/_gatewayFirstByteTimeout.test.js`（共置 node:test，225 行）——
`:70-86` 逐值断言默认 300s、三档、clamp 两端、env 覆盖、非法调用方值回落不抛；
`:38-46` 门关返 `null`；**:60-68 断言「没有 `touch()` API」——这条看门狗结构上不可能被活动重置**
（与 `createAdapterIdleTimeout` 的分界）；`:96-117` 到点 reject 且 Error 带
`errorType='first_byte_timeout'`；`:119-130` `markFirstByte()` 后跨过整个超时窗口也不 reject。

**命题 001.35（已输出不重试，默认关）.** `KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT` 默认 off；
门开且 `sawVisibleOutput=true` 时 `skipRetry=true` ⇒ 直接走向下一个适配器而非重试本适配器。
*意义*：重试一个已吐出半截答案的 attempt 会让用户看到两份互相矛盾的开头。
**测试**：同文件 `_gatewayFirstByteTimeout.test.js:178-224`——默认 off（四个 off-word）、
四个 on-word 全开；门关时 `shouldFailWithoutRetry({sawVisibleOutput:true})` 恒 `skipRetry:false`
且 `reason:null`；门开 + 已吐内容 → `skipRetry:true` 且 reason 含「已向用户输出可见内容」、
env 名与 errorType；门开 + 未吐内容 → 仍可重试；坏入参不抛。

**命题 001.36（流陈旧的分段阈值）.** 首 chunk 到达前用宽限阈值 $\Theta_\text{grace}$（默认 120000），
首 chunk 一到即回落稳态阈值 $\theta$；预警线随**当前生效阈值**联动：

$$
\theta_\text{active}(t)=
\begin{cases}
\Theta_\text{grace} & t_\text{first}=\varnothing\\
\theta & \text{否则}
\end{cases}
\qquad
\theta_\text{warn}=\big\lfloor0.8\cdot\theta_\text{active}\big\rfloor
$$

*证明要点*：`_streamStaleDetector.js:252-253` 的 `activeThreshold`/`activeWarn` 二支
（首 chunk 前 `activeWarn = Math.floor(this._graceMs * 0.8)`，否则 `this._warnMs`）；
`:103` 的 `this._warnMs = Math.floor(this._thresholdMs * 0.8)`。
门关（`KHY_STREAM_STALE_TUNING` 取 off-word）⇒ `graceMs=0` ⇒ `_graceMs === _thresholdMs`
（:102 的 `Math.max`）⇒ $\Theta_\text{grace}=\theta$ ⇒ 与旧逻辑逐字节等价。

**命题 001.37（限流拒绝给出可执行等待）.**

$$
\mathrm{retryAfter}=\max\big(0,\ t_\text{oldest}+W-\text{now}\big)
$$

而非固定值。
*证明要点*：`redisRateLimiter.SLIDING_WINDOW_LUA` 的 `ZRANGE key 0 0 WITHSCORES` 取最旧成员
时间戳，`retryAfter = tonumber(oldest[2]) + windowMs - now` 并 `if retryAfter < 0 then retryAfter = 0 end`
（`redisRateLimiter.js:29-34`）；`ZREMRANGEBYSCORE` 清窗 + `ZCARD` 计数 + `ZADD` 在同一 Lua
脚本内原子完成（:21-26），故「计数」与「最旧成员」读到的是同一个快照。
**测试锚点**：本轮未定位到 `redisRateLimiter` 的直接单测（对 `tests/` 全树 Grep
`redisRateLimiter|SLIDING_WINDOW_LUA|createRedisRateLimiter` → 0 命中）。

**接入点.** `services/gateway/adapters/_retryWithBackoff.js :: retryWithBackoff / sleepAbortable /
isTransientError`（导出面 :171-176，另含 re-export 的 `TRANSIENT_STATUS_CODES`；
**`TRANSIENT_ERROR_PATTERNS`（:23-35）未导出**）；
`constants/retryBudget.js :: MAX_RETRY_ROUNDS / clampRetryRounds`（真实路径
`src/constants/retryBudget.js`，由 `_retryWithBackoff.js:18` 的 `require('../../../constants/retryBudget')`
与 `tests/constants/retryBudget.test.js:6` 双向确认；导出面 :52-55）；
`services/gateway/_gatewayFirstByteTimeout.js :: resolveFirstByteTimeoutMs / createFirstByteTimeout /
isFirstByteTimeoutEnabled / isNoRetryAfterOutputEnabled / shouldFailWithoutRetry /
FIRST_BYTE_TIMEOUT_DEFAULTS / FIRST_BYTE_TIMEOUT_MIN / FIRST_BYTE_TIMEOUT_MAX`（导出面 :259-268）；
`services/gateway/_gatewayHardDeadline.js :: createGatewayDeadline / resolveGatewayHardTimeoutMs /
resolveMaxTotalAttempts / shouldStopForAttemptCap / isGatewayHardTimeoutEnabled /
HARD_TIMEOUT_DEFAULTS / HARD_TIMEOUT_MIN / HARD_TIMEOUT_MAX`（导出面 :216-225）；
`services/gateway/adapters/_streamStaleDetector.js :: StreamStaleDetector / attachStaleDetector /
PROVIDER_STALE_MS`（导出面 :314-318；**类内符号 `getLatencyStats`（:212）、模块内 `_resolveStaleTuning`
（:68）均未导出**，原稿写的 `getStats` 不存在）；
`services/gateway/redisRateLimiter.js :: createRedisRateLimiter`（导出面 :148；
**`SLIDING_WINDOW_LUA`（:14）是模块内 const，未导出**）；
预算装配 `services/gateway/aiGatewayGenerateMethod.js:2451-2495`（`GATEWAY_MAX_TOTAL_ATTEMPTS`
默认 large 12 / normal 6 / small 3，clamp $[1,64]$；`GATEWAY_MAX_RETRY_DELAY_BUDGET_MS`
默认 large 45000 / normal 15000 / small 5000；auto-boost 四参数 :2469-2495）与扩容点
`:2594-2617`。

---

## 5. 与 CB-SSP 统一目标 $J$ 的关系

[DESIGN-ARCH-002] §1 定义单步代价

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\$\Delta\$+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}
$$

本域是这条 $J$ 在「选哪条通道、允许多少次失败」这一层的**实例化**。

### 5.1 是 $J$ 的分量（已接线）

| 本域局部度量 | 对应的 $J$ 分量 | 载体 |
|---|---|---|
| 每 attempt 的墙钟 $\Delta t$（成功侧） | $\lambda_\text{time}\Delta t$ 的**有界双曲线代理** $\ell_\text{ref}/\max(\Delta t,\ell_\text{ref})$（**不是** $\lambda_\text{time}\Delta t$ 本身，见 §0.1 更正 1） | `ucbRouter.speedReward` / `KHY_UCB_REF_LATENCY_MS` |
| 一次失败的 attempt（重试 + 用户等待） | $\lambda_\text{fail}\cdot\mathbb 1[\text{failure}]$，在归一化回报中取**有限值 0**（reward 下界），**不是 $\infty$**（见 §0.1 更正 2） | `ucbRouter.outcomeReward` 的 `success !== true` 支（:96-101） |
| 总尝试数（墙钟 + token 双重放大） | 总墙钟的**上界**：$\sum_t\Delta t_t\le|\mathcal T|\cdot\max_a\Delta t$；若取下界则 $\sum_t\Delta t_t\ge|\mathcal T|\cdot\min_a\Delta t$ | `GATEWAY_MAX_TOTAL_ATTEMPTS` + auto-boost（:2451-2458、:2603-2617） |
| 退避等待（纯增 $\Delta t$ 不增产出） | $\lambda_\text{time}\cdot d_k$ | `_retryWithBackoff` 的 `delayMs`（:154）/ `computeBackoffMs` |
| 通道延迟（软罚分） | $\lambda_\text{time}\Delta t$ 的**离散有界近似** | `routeLatencyPenalty.latencyPenalty` |

> **更正（§5.1 表格末行的方向错误）**：原稿写「$|\mathcal T|$ 本身就是 $J$ 的积分**下界**：
> $\sum_t\Delta t_t\le|\mathcal T|\cdot\max_a\Delta t$」。该不等式是总墙钟的**上界**
> （每一项都不超过最大值，和不超过项数乘最大值）。把它称作「下界」方向相反；
> 若要下界应写 $\sum_t\Delta t_t\ge|\mathcal T|\cdot\min_a\Delta t$。表述与不等式矛盾，已改。

### 5.2 是 $J$ 的约束（不是分量）

| 本域机制 | 约束角色 |
|---|---|
| $A(s_t)$ 冻结（可行性谓词定、bandit 只重排） | 对应 CB-SSP 的 $a_t\in A(s_t)$；谓词与罚分函数分离（命题 001.10） |
| $B_\text{base}$ / $B_\text{boost}$ / $B_\text{agg}$ 与 $\mathrm{rounds}\in[1,10]$ 三张**不相交**的支票 | 对应 CB-SSP 的 $r_T\preceq R_\text{max}$；本域把它拆成广度预算（可被一次性扩容）、聚合上限、深度预算三层 |
| $D_\text{fb}$ / $D_\text{hard}$ 双时限 | 对应 CB-SSP 的预算硬顶；本域额外区分「首包」与「总墙钟」两条正交尺，且都不被活动重置 |
| 罚分硬顶 $\mathrm{ceiling}-1$（仅延迟项） | 对应约束格的红线：慢是 SOFT，不可用才是 $\bot$ |
| `circuitEligible` 七类排除集 | 把「环境抖动」从健康信号中剔除，等价于对 $\mathrm{Risk}$ 分量的**信源过滤** |
| D2 加权证据 + 证伪闸门（§2.5） | 把「环境级不通」从单通道失败中分离，等价于对 $\mathrm{Risk}$ 分量的**共因剔除**（防把配额墙报成网络断） |

### 5.3 是终势 $\Phi(s_T)$（部分接线）

CB-SSP 的 $\Phi(s_T)=$「已验证则 0，否则未满足验收项数 × 大常数」。本域的对应物是
**「首次成功即停」**：$\tau=\min\{t:\mathrm{outcome}_t=\texttt{success}\}$，
成功即终止求和 ⇒ 成功的 $\Phi\equiv0$；全部预算耗尽仍失败 ⇒ 请求失败并 surfaced 给用户。

**诚实标注**：本域**没有**把 $\Phi$ 做成一个可枚举的「未满足项数 × 大常数」结构——
`_gatewayHardDeadline` 与预算耗尽走的是抛错/`finishResult` 路径，不是一个打分终端。$\Phi$ 的形式化在本域
**尚未落地**，登记于 §6.3。

### 5.4 一句话

本域把 $J$ 的**时间分量与失败分量**做成了可学习的标量（$\hat\mu_a$，乘积式）、可解释的整数（$P(a)$）
和两道硬预算（$B_\text{base}$、$\mathrm{rounds}$）；**token 分量、货币分量、不可逆分量在本域
不参与通道选择**（它们属于会话级/工具级决策），这正是本域能用一个纯标量 $\hat\mu_a$ 收官的原因。
但「可用性优先于快慢」这条字典序在本域**只由罚分层的可行域裁剪保证**，bandit 层的乘积 $\hat\mu=p\cdot s$
会把「快而不稳」排到「慢而稳」之前（§0.1 更正 3）。

---

## 6. 未建模项与缺口台账

> 三档严格分开。**禁止把第三档读成现状。**

### 6.1 第一档：已实现且有性质证明

| 性质 | 载体 | 测试 |
|---|---|---|
| **（特殊配置下）** UCB1 次线性 regret $R(T)=O(\ln T)$ | `ucbRouter.js` | `tests/services/ucbRouter.test.js:154-197`（LCG 确定性，$R/T\downarrow$、最优臂 $>70\%$） |
| 无先验时未拉臂必被首试（optimism in uncertainty） | `ucbRouter.ucbValue` | 同上（:99-104，`value === +Infinity`，传 `priorOrder:null`） |
| 速度回报在 ref 处取 1 且严格单调 | `ucbRouter.speedReward` | 同上（:47-55 逐值 $10^{-10}$） |
| 先验只种子化不覆写 | `ucbRouter.seedPrior` | 同上（:134-151 排名 $=\sigma$、已学臂逐字不变） |
| 冷却折入探索项（含「满折扣塌回均值」） | `ucbRouter.cooldownDamp` | 同上（:108-130，$0/0.5/1$ 三边界） |
| bandit 只重排不改可选集、读数不可枚举 | `aiGatewayRoutingMethods._applyUcbRouting` | `tests/gateway/routeBanditDisclosure.test.js` B2-07/08/09 |
| **可行性红线：`blocked` 与罚分函数分离** | `aiGatewayRoutingMethods._assessDefaultRouteCandidate` | 三条早退（:489-544）+ 末尾 `blocked:false`（:647）；`routeLatencyPenalty.test.js:85-92` 钉延迟硬顶 |
| 延迟罚分硬顶 $\lfloor\mathrm{ceiling}\rfloor-1$ ⇒ 延迟单项永不越健康线 | `routeLatencyPenalty.latencyPenalty` | `tests/services/gateway/routeLatencyPenalty.test.js` |
| 冷启动/陈旧不误伤、阈值单调自愈 | `routeLatencyPenalty.classifyLatency` | 同上（五档边界逐值） |
| 门关逐字节回退 | `routeLatencyPenalty` 门控 | 同上（四 off-word、罚分恒 0、理由恒 null） |
| 坏样本不污染 EWMA | `routeLatencyStore.record` | `tests/services/gateway/routeLatencyStore.test.js`（97 行） |
| 规范化幂等保序、坏配置回落 | `failoverOrderStore._normalizeList` | `tests/gateway/failoverOrderStore.test.js`（110 行） |
| LRU 精确轮转 $\max-\min\le1$ | `accountSelector.selectLru` | `tests/services/accountSelector.test.js:68-82` |
| 只有 Balance 均衡、其余 MRU | `accountSelector.policyForMode` | 同上（:131-147） |
| key 选择确定性（浮点容差 + tie-break） | `keySelector.selectHybrid` | `tests/keySelector.test.js`（56 行） |
| 三段式双桶窗口：越 $2W$ 归零、$W$ 处连续、$2W$ 处跳变 | `keySelector._weightedCount` | （实现即证明；无直接单测） |
| 双开闸判据的析取 + 小样本退化 | `aiGatewayCooldownMethods._recordAdapterFailure` | `tests/gateway/circuitBreaker.management.test.js`（MemoryHealthStore 部分） |
| 退避唯一真源 + 全输入域等价 + 单调双饱和 | `circuitBreaker.computeBackoffMs` | `tests/services/circuitBreakerBackoff.test.js`（69 组对拍） |
| 半开恢复门 $S=2$、threshold=1 回落 legacy | `aiGatewayCooldownMethods._clearAdapterFailure` | `circuitBreaker.management.test.js:126-161` |
| 一次 transient 绝不拉黑 | `modelHealthLedger.recordOutcome` | `tests/services/gateway/modelHealthLedger.test.js:64-79` |
| broken 不自动解禁、到期只转 probe-due | `modelHealthLedger.statusOf` | 同上（时钟注入下的流转） |
| success 清账、ignore 不改账、门关恒等 | `modelHealthLedger` | 同上（:60-61、:81-90、:110-119） |
| 纯叶子契约（零 IO / 确定性 / 不抛） | `modelHealthLedger` / `routeLatencyPenalty` | 同上（:121-148）；`routeLatencyPenalty.test.js:99-126` |
| 轮次预算 $[1,10]$ 且 fail-soft | `constants/retryBudget.js` | `tests/constants/retryBudget.test.js` |
| 首包超时优先级 + **无 touch() 结构上不被活动重置** | `_gatewayFirstByteTimeout` | `src/services/gateway/_gatewayFirstByteTimeout.test.js`（225 行，共置） |
| 已输出不重试默认关、门开只跳过已可见输出的 attempt | `_gatewayFirstByteTimeout.shouldFailWithoutRetry` | 同上（:178-224） |
| 流陈旧分段阈值 + 预警线 $\lfloor0.8\theta_\text{active}\rfloor$ + 门关字节等价 | `_streamStaleDetector` | `tests/streamStaleThresholdHoist.test.js`（109 行，node:test） |
| 失败归属四格划分 + D2 权重小样本语义 + 三态决策全函数 | `fallbackEligibilityPolicy` | `tests/gateway/fallbackEligibilityPolicy.test.js`（654 行：A 组归属九例、B-01~B-04 权重与去重、C-01~C-06 三态与优先级、D 组 `strictRelaxQualifies` 全格对拍） |

### 6.2 第二档：已实现但性质未证明 / 覆盖为 0

| 缺口 | 现状 | 欠的证明 |
|---|---|---|
| **bandit 的 $O(\ln T)$ 不迁移到出货路径** | 索引是 $\hat\mu+c\sqrt{2\ln N/n}\cdot(1-\mathrm{damp})$，其中 $N$ 只对**本次候选子集**求和（`ucbRouter.js:218`），探索项被 $\mathrm{damp}$ 乘 $[0,1]$ 折扣（:196-197，满折扣时索引退化为均值、optimism 失效）；regret 用例把先验与折扣双双关掉（`ucbRouter.test.js:169`） | 冷却折扣 + 变动候选集下的 regret 界；最坏情况可退化到线性 regret。要么给出新证明，要么把「次线性 regret」从对外表述中删除 |
| **bandit 的 $\hat\mu=p\cdot s$ 不是字典序** | 默认 $\ell_\text{ref}=8000$ 下，100% 成功但 30000ms（$\hat\mu\approx0.267$）排在 50% 成功但 8000ms（$\hat\mu\approx0.5$）之后 | 「可用性字典序优先于快慢」在 bandit 层的真正实现（约束型/两层 bandit、或把失败折成 $\hat\mu$ 的乘性零元） |
| **`_arms` 只增不减、`rank` 非纯读** | `rank()` 对每个候选 key 调 `_getArm`（`ucbRouter.js:221-222`），键缺失即写入零计数（:111-118）；只被 `_reset()` 清空（:275-277） | 淘汰策略 / 容量上界 / 与「非平稳环境需衰减」的关系 |
| **记账 try/catch 覆盖不全（原命题 001.26 为假）** | 6 处裸 await：`getFailureCount`(:322)、`incrFailure`(:434)、`recordLastError`(:435)、`setCooldown`(:437)、`resetHalfOpen`(:438)、`clearFailure`(:610)；`_recordAdapterFailure` 无外层 try | 「记账失败绝不把已失败的请求变成另一个异常」这一安全性结论；修法=补齐 try 或显式声明 store 契约 |
| **P2C 的 $\Theta(\ln\ln N)$ 最大负载界不适用** | Azar 等的模型是「球计数」负载；本实现负载是 `last_used_at` 时间近度（`accountSelector.js:42-51`、:59-66），从未使用者恒为 0 被系统性视为最闲；测试只断言极差 < 均匀随机与 `max < 1.25·(T/N)`（$N=8,T=4000$，单 seed，:103-117） | 先把负载度量换成真计数，或给出时间近度度量下的对应界；渐近实验（多 $N$、多 seed） |
| **延迟感知端到端覆盖为 0** | `tests/services/gateway/routeLatencyAware.e2e.test.js` 仅 12 行，是自述被编码损坏后丢弃的**隔离空壳**（只剩 `expect(true).toBe(true)`） | 「EWMA → 罚分 → 排名变化 → 请求真的落到更快通道」的端到端性质；欠账记 `tests/DEBT.md`（本轮未核实该文件存在） |
| **适配器侧退避无直接单测** | `tests/services/retryWithBackoff.test.js` 测的是 `src/services/retryWithBackoff.js`（另一个模块），不覆盖 `gateway/adapters/_retryWithBackoff.js` 的 $d_k$ 形状（命题 001.33） | 适配器侧退避+抖动+clamp 的单测 |
| **`_weightedCount` 无直接单测** | `keySelector.test.js` 只覆盖策略选取面 | 三段式窗口（含 $2W$ 跳变）的逐值断言 |
| **`redisRateLimiter` 无直接单测** | 对 `tests/` 全树 Grep 0 命中 | Lua 原子性、`retryAfter` 公式、内存回退等价性 |
| **错误率窗口是 tumbling 不是 sliding** | `redisHealthStore.js:216-224`（Memory）与 `:644-660`（Redis，两个 INCR 共享 TTL）到期整窗重置；:639-643 自承两键一起消失 ⇒ 窗口边界处 rate 跳变、跨窗即小样本退化 | 边界处的连续性/单调性性质；与 `circuitBreaker.js` 的真滑动窗口语义对齐 |
| **两套熔断器并存且未打通** | `circuitBreaker.js` 的 `CircuitBreaker` 类只服务 `fetchTimeout.js` / `largeTaskOrchestrator.js`；网关 failover 自己一套（`aiGatewayCooldownMethods` + `redisHealthStore`），只共享 `computeBackoffMs` | 两者行为逐点等价性。**已核实的参数差异只有两处**：`failureThreshold` 5（`circuitBreaker.js:31`）vs 3（`GATEWAY_CIRCUIT_BREAKER_THRESHOLD` 默认 3，`aiGatewayCooldownMethods.js:327-332`）；窗口语义 120000 **滑动**（时间戳数组 + `_pruneFailures`，:202-204）vs 120000 **tumbling**。`successThreshold` 两侧**都是 2**（`circuitBreaker.js:37` vs `GATEWAY_CIRCUIT_SUCCESS_THRESHOLD` 默认 2，:546-551），**不构成参数差异**——原稿「三项参数不同」中这一项是错的 |
| **failover 主循环控制流未逐行确认** | `aiGatewayGenerateMethod.js`（7596 行）/ `aiGatewayRoutingMethods.js`（2305 行）/ `aiGatewayCooldownMethods.js`（1097 行）/ `aiGateway.js`（2723 行）/ `fallbackEligibilityPolicy.js`（524 行）只做了 Grep 与局部 Read | attempt 栈如何跨 adapter/model/retry 三维展开；§2.5 的 D1/D2 判定在哪些调用点被消费（源码注释自述六处甩出决策点：`aiGatewayGenerateMethod.js:2497-2549`、`aiGatewayRoutingMethods.js:512-549/854-990/:2585-2631/:2214-2228`，其中二期已收拢 S2/S3 到 `strictRelaxQualifies`，S3 前置块/S4/S5 未收拢） |
| **预算扩容未进任何不变量** | `retryBudgetAutoBoostEnabled` 交互运行时默认 `'true'`（`aiGatewayGenerateMethod.js:2469-2478`），一次性扩容到 `min(20, prev+extra)`（:2603-2617）；原稿全文未建模 | 扩容的触发条件（`_isNetworkJitterLikeFailure`）与 $|\mathcal T|$ 的关系；现已补三段式（命题 001.38），但「扩容后仍满足 $\mathbb{E}[\tau]$ 有界」未被证明 |
| **同步镜像非线性一致** | 两次并发失败可交错读到同一 `consecutiveFailures`（:322）并写同一 `failureCountAfterRecord`（:452），本地计数可低于 store 的 INCR 值 | 镜像与权威状态的收敛条件；或改成从 store 读真值 |
| **半开快速重开依赖 errorType** | `timeout`（死通道最常见形态）被 `circuitEligible` 排除（:347-351）⇒ `circuitOpen=false` ⇒ 不 `setCooldown`、不升级退避 | 「探针失败即重开」在七类排除错误下的替代机制 |
| **冷却中点自愈是一组未建模启发式** | `_cooldownSelfHealMeta` / `_scheduleCooldownSelfHealMidpointTimer`，$\text{midpointAt}=t_\text{fail}+\max(1000,\lfloor\text{cooldown}/2\rfloor)$（:456） | 与 MTTR 估计或探测成功率挂钩；目前全是经验值 |
| **per-adapter 硬编码冷却** | `aiGatewayCooldownMethods.js:703` `const cooldownMs = adapterKey === 'kiro' ? 60000 : 120000;`——位于 `_handleAccountPoolAuthError`（账号池路径），不是 fast-fail 基础冷却 | 「零硬编码」纪律内的一个按名魔法数 |
| **env 解析口径不统一** | `_parseMs` / `_parsePositiveInt` / `_parseFloat01`（cooldown）、`_envIntBounded` / `_envFloatBounded`（latencyPenalty）、`_envNum`（ucbRouter）三套，越界行为各不同（clamp / 回落 / 忽略） | 一个共享的「env 数值契约」叶子 |
| **key 层手调权重** | $\mathrm{score}=100\cdot\mathrm{failRate}+8\cdot\mathrm{backoff}+0.05\cdot\mathrm{requests}$，三系数无推导、无 env 覆盖 | 与 adapter 层同款的 bandit 化，或至少系数可调 |
| **两个死注册表** | `services/passthrough/index.js`（`req.setTimeout(60000)`）与 `services/endpoints/index.js`（`retryCount` 默认 3、`timeout` 默认 30000）各自一个 Map，不接熔断、不接退避、不接 failover | 域内两条完全不同的「可靠性语义」需要统一或被明确划出域外 |

### 6.3 第三档：仅是提案（代码零命中，不得读成现状）

| 提案 | 为什么现在做不了 |
|---|---|
| **MTBF / MTTR / 稳态可用度 $A=\mathrm{MTBF}/(\mathrm{MTBF}+\mathrm{MTTR})$** | 全仓 grep `MTBF` / `MTTR` / `availability` / `utilization` 在 `services/gateway/` 下只命中中文「可用」字样，**没有任何计算**。`redisHealthStore` 已采集了算它所需的全部原始事件（失败时刻、冷却起止、恢复时刻），但一次都没聚合过。**这是本域「数学灵魂」最大的空仓，也是唯一一条「数据已在、公式未写」的提案。** |
| **泊松故障过程 / 更新过程** | 故障到达被当成独立阈值判断（连续计数、窗口错误率），没有对故障过程本身建模（rate 参数估计、burstiness、间隔分布）。现在的「错误率」只是窗口内频率，不是强度估计。 |
| **排队论 M/M/c 等待时间** | `M/M/c` 在 gateway 零命中。adapter 是明显的多服务台系统（多账号、多 key、多通道），却只有一个 `maxTotalAttempts` 预算，没有把「等待时间」当一等公民建模。 |
| **非平稳 bandit（discounted-UCB / 滑动窗口 UCB）** | `ucbRouter._arms` 是进程内 Map，无限记忆、无持久化（注释明说「a fresh process simply re-learns」）、无淘汰（`_reset()` 之外零清理）。后果：(a) 每次重启冷启动，先验把排名拉回用户钉的顺序；(b) 非平稳环境下老观测永不衰减，一次长时间配额墙会长期毒化 $\hat\mu$。**修法是现成的，但一行未写。** |
| **$\Phi(s_T)$ 的终端势结构** | 见 §5.3：本域没有可枚举的终端势，预算耗尽走抛错/`finishResult` 路径。 |
| **把 bandit 回报改成真字典序** | 见 §6.2 第二行：$\hat\mu=p\cdot s$ 会把「快而不稳」排到「慢而稳」之前。候选修法：两层 bandit（先用 $p$ 做可行性层、再用 $s$ 做速度层）、或把失败折成 $\hat\mu$ 的乘性零元并重证 regret。**未写一行。** |

---

## 7. 零硬编码原则

本域所有阈值/权重/时间片一律经 **env + 命名常量默认值**，且**默认值与旧行为逐点等价**：
延迟罚分门 `KHY_ROUTE_LATENCY_AWARE`（default-on，flagRegistry 优先、本地 CANON 回退）、
EWMA $\alpha$ / 五档阈值 / 两档罚分 / 陈旧线（`KHY_ROUTE_LATENCY_*`）、
UCB 四常数（`KHY_UCB_EXPLORATION` / `KHY_UCB_REF_LATENCY_MS` / `KHY_UCB_NEUTRAL_SPEED` /
`KHY_UCB_PRIOR_WEIGHT`）、熔断七参数（`GATEWAY_CIRCUIT_BREAKER_THRESHOLD` /
`GATEWAY_CIRCUIT_BREAKER_COOLDOWN_MS` / `GATEWAY_CIRCUIT_ERROR_RATE_THRESHOLD` /
`GATEWAY_CIRCUIT_MIN_REQUESTS` / `GATEWAY_CIRCUIT_BREAKER_MAX_COOLDOWN_MS` /
`GATEWAY_CIRCUIT_BREAKER_MAX_BACKOFF_STEPS` / `GATEWAY_CIRCUIT_SUCCESS_THRESHOLD`）、
窗口长度 `GATEWAY_CIRCUIT_WINDOW_MS`（`WINDOW_TTL_MS`）、模型账五参数、账号策略 `KHY_ACCOUNT_BALANCE_POLICY`、
key 策略 `GATEWAY_KEY_SELECTION_STRATEGY` / `_MAP`、退避三参数、轮次上界 `MAX_RETRY_ROUNDS=10`
（**刻意不做 env 门**：可被 env 抬高的上界等于没有上界）、
首包/时限 `KHY_GATEWAY_FIRST_BYTE_TIMEOUT{,_MS}` / `KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT` /
`KHY_GATEWAY_HARD_TIMEOUT{,_MS}`、流陈旧 `KHY_STREAM_STALE_TUNING` /
`KHY_STREAM_FIRST_TOKEN_GRACE_MS` / `KHY_STREAM_STALE_MS`、限流
`GATEWAY_RATELIMIT_MAX_REQUESTS` / `GATEWAY_RATELIMIT_WINDOW_MS`、
总预算 `GATEWAY_MAX_TOTAL_ATTEMPTS` / `GATEWAY_MAX_RETRY_DELAY_BUDGET_MS` /
`GATEWAY_RETRY_BUDGET_JITTER_AUTO_BOOST` / `GATEWAY_RETRY_BUDGET_JITTER_EXTRA_ATTEMPTS` /
`GATEWAY_RETRY_BUDGET_JITTER_EXTRA_DELAY_MS`、聚合上限 `KHY_GATEWAY_MAX_TOTAL_ATTEMPTS`
（**注意与 `GATEWAY_MAX_TOTAL_ATTEMPTS` 是两个不同的 env、两个不同的默认值**：前者默认 48/clamp[4,500]，
后者默认 12/6/3/clamp[1,64]）、级联重启轮次 `GATEWAY_CASCADE_JITTER_RETRY_ROUNDS`、
优先链 `GATEWAY_FAILOVER_ORDER`。
**唯一的门控例外是 `KHY_UCB_ROUTING`**：它裸读 `process.env`、默认 `'false'`、未登记 flagRegistry
（§2.2 门控事实）。每条 env 都经有界解析（clamp / 回落 / 忽略三选一，见 §6.2「env 解析口径不统一」一行），
坏 env 绝不抛、绝不让诊断字段变成故障源。

---

## 附：测试即证明索引

| 命题 | 测试文件（`core/runtime/node/backend/` 相对） | 关键断言 |
|---|---|---|
| 001.1 规范化幂等保序 | `tests/gateway/failoverOrderStore.test.js` | `_normalizeList([' A ','b','A','',null,'B'])==['a','b']`、非数组 `[]`、坏 JSON 回落 |
| 001.2 未拉臂首试（无先验） | `tests/services/ucbRouter.test.js` | `ranked[0].value === +Infinity`（传 `priorOrder:null`） |
| 001.3 回报形状 | `tests/services/ucbRouter.test.js` | `speedReward(2000)≈0.5`、失败恒 0、无延迟取 0.5 |
| 001.4 公式逐值 | `tests/services/ucbRouter.test.js` | $1+\sqrt{2\ln4/n}$ 对到 $10^{-10}$、$c=0$ 退化贪心 |
| 001.5 次线性 regret（特殊配置） | `tests/services/ucbRouter.test.js` | $R(6000)/6000<R(300)/300$、最优臂 $>0.7$、$R<0.07\cdot6000$ |
| 001.6 冷却折扣 | `tests/services/ucbRouter.test.js` | `damp ∈ {0,0.5,1}`、满折扣分值塌回均值 |
| 001.7 先验不覆写 | `tests/services/ucbRouter.test.js` | 零证据排名 $=\sigma$、已学臂 `pulls` 不变 |
| 001.8/001.9 只重排 + 旁路读数 | `tests/gateway/routeBanditDisclosure.test.js` | `JSON.stringify(eligible)` 不变、`enumerable===false`、`Object.keys==['0','1']` |
| 001.10 可行性红线 | `tests/services/gateway/routeLatencyPenalty.test.js` | `ceiling=10` 时 22→9；`ceiling=40` 时 22$<$40 |
| 001.11 冷启动/陈旧 | `tests/services/gateway/routeLatencyPenalty.test.js` | `samples=2` / `ageMs=1800001` → `insufficient_data` |
| 001.12 阈值单调 | `tests/services/gateway/routeLatencyPenalty.test.js` | 五档边界 800/1499/1500/3999/4000/8999/9000/30000 |
| 001.13 门关回退 | `tests/services/gateway/routeLatencyPenalty.test.js` | 四 off-word 全关、罚分恒 0、理由恒 null |
| 001.14 坏样本不污染 | `tests/services/gateway/routeLatencyStore.test.js` | EWMA 递推 2200、非法样本不增 `samples`、未知 adapter `ageMs=Infinity` |
| 001.15 LRU 轮转 | `tests/services/accountSelector.test.js` | $\max-\min\le1$、每账号都被用到 |
| 001.16 只有 Balance 均衡 | `tests/services/accountSelector.test.js` | `policyForMode` 仅 `'balance'` 均衡 |
| 001.17 key 确定性 | `tests/keySelector.test.js` | 别名归一、per-provider 覆盖、least_fail 确定性 |
| 001.18/001.19 双桶窗口 | （实现即证明；无直接单测） | — |
| 001.20 小样本退化 | `tests/gateway/circuitBreaker.management.test.js` | `total=3, failed=2, rate≈2/3`；空窗 `rate=0` |
| 001.20a/001.20b 兜底资格 | `tests/gateway/fallbackEligibilityPolicy.test.js` | B-04 同一远端去重 $2<3$、C-01 三态映射、C-05 request > 环境级 > channel |
| 001.21/001.22/001.23 退避 | `tests/services/circuitBreakerBackoff.test.js` | 三旧公式 69 组逐点等价、`attempt∈[0,12]` 非降、`attempt=100→5000`、坏输入不抛 |
| 001.24 半开恢复门 | `tests/gateway/circuitBreaker.management.test.js` | `halfOpen` 镜像、`threshold=1` 回落 legacy、closed 快路径不变 |
| 001.27/001.28/001.29 模型账 | `tests/services/gateway/modelHealthLedger.test.js` | 一次 transient 不拉黑、`broken→probe-due→re-break`、success 清账 |
| 001.30/001.31 容错键 + 纯叶子 | `tests/services/gateway/modelHealthLedger.test.js` | `keyOf('api','')===''`、`classifyFailure(undefined)='ignore'`、非 CANON 仍 ON、ignore 返回同一对象 |
| 001.32 轮次预算 | `tests/constants/retryBudget.test.js` | `MAX_RETRY_ROUNDS===10`、clamp 上下界与 fallback |
| 001.34 首包时限 | `src/services/gateway/_gatewayFirstByteTimeout.test.js`（共置） | 三档/clamp/env/优先级、**无 `touch()`**、`markFirstByte` 后不 reject |
| 001.35 已输出不重试 | `src/services/gateway/_gatewayFirstByteTimeout.test.js`（共置） | 默认 off、门开只跳过 `sawVisibleOutput`、坏入参不抛 |
| 001.36 流陈旧分段阈值 | `tests/streamStaleThresholdHoist.test.js` | 逐 provider 阈值（claude 90000 / gpt 门开 90000 / ollama 120000 / gemini 60000 / default 90000）、`_warnMs=⌊0.8θ⌋`、`_graceMs=120000` + `touch` 记首 chunk、门关 `grace===threshold`、`PROVIDER_STALE_MS` 已冻结 |
| 001.37 限流 retryAfter | （本轮未定位到直接单测） | — |
| 001.38 预算三段放大 | （未定位到直接单测） | — |

**未读但磁盘已核实的测试文件**（存在性已确认，内容未读，故本文不对其断言任何具体性质）：
`tests/security/cooldownSanity.test.js`（133 行）、
`tests/services/gateway/modelNotFoundCooldownScope.test.js`（101 行）。

**本轮被替换掉的错误测试锚点（记录在案，防止回退）**：
- `tests/gateway/transportResilience.test.js`（92 行）**不覆盖首包超时**——它测的是瞬态分类、
  codex/cli 工具 idle 下限、「瞬态网络失败不开熔断」。首包/时限的真锚点是共置的
  `src/services/gateway/_gatewayFirstByteTimeout.test.js`。
- `tests/gateway/aiGatewayCooldownMethodsLeaf.test.js`（67 行）**不覆盖「已输出不重试」**——它只钉
  mixin 导出面、host 原型完备性、DI setter 幂等。「已输出不重试」的真锚点同在
  `_gatewayFirstByteTimeout.test.js:178-224`。
- `tests/services/retryWithBackoff.test.js`（187 行）测的是 `src/services/retryWithBackoff.js`，
  **不是**适配器侧 `gateway/adapters/_retryWithBackoff.js`；后者无直接单测。
- 行数更正：`failoverOrderStore.test.js` 110（原写 95）、`routeLatencyStore.test.js` 97（原写 81）、
  `transportResilience.test.js` 92（原写 81）、`aiGatewayCooldownMethodsLeaf.test.js` 67（原写 62）、
  `routeLatencyAware.e2e.test.js` 12（原写 11）。
