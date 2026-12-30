<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-003 | 阶段: 设计 -->
# 额度与成本治理 —— 数学建模与实现映射（落地规格）

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明了哪条性质、性质对应哪段代码」。不讲动机、不复述背景。
> 上位文档为 `[DESIGN-ARCH-190]`（额度/成本域的缺陷台账）；本文只陈述**已在代码中成立**的结构。
> 代码锚点根目录为 `core/runtime/node/backend/src/services/`（下称 `services/`）；
> 另一条数据平面的锚点根目录为 `core/runtime/node/ai-backend/src/services/`（下称 `ai-backend/`）；
> 配置锚点根目录为 `core/runtime/node/backend/config/`（下称 `backend-config/`）。
> 命题编号统一为 `003.x`。
>
> **本轮修订纪律**：凡证明不成立、锚点不存在、或公式在代码中无载体的，一律「改对」或
> 「显式移入 §13 未建模项与缺口台账并说明为什么证不了」，不允许静默删除。修订痕迹以
> 「（修正）」标注，被推翻的原命题在 §13 第三档留名。

---

## 0. 一页纸总览

「额度与成本治理」不是一个计费模块，而是**四个各自独立成立的数学结构**叠在同一条请求路径上。
它们**不共享**状态空间、策略空间、目标函数或求解器；gateway 只有逐次阈值判决、排序与有界 CAS。
把四层写进同一个带约束优化问题在本域无任何载体（无策略空间、无转移模型、无求解器），
该盒式问题已作为装饰性公式移入 §13 第三档。

四层各自的数学对象（这是本域真实的「数学灵魂」）：

| 层 | 数学对象 | 成立范围 |
|---|---|---|
| ① 计价 | $\mathbb{R}^2\to\mathbb{R}\cup\{\mathrm{NaN}\}$ 上的线性泛函 $c(i,o)$，偏函数提升 $\hat c:\Sigma\to\mathbb{R}_{\ge0}\cup\{\bot\}$ | 全域成立，无 clamp 无分段 |
| ② 记账 | 一维部分和 $S_n$ + 月段独立 + **分格量化**判决 $\mathrm{round}(100\,\cdot)$ | 全域成立；$\tau_B$ 的分布未建模 |
| ③ 判决 | 逐请求布尔谓词 $\mathrm{block}(u)$（三档阈值合取 + 两个 fail 模式） | 全域成立，$O(1)$ |
| ④ 排序/学习/互斥 | 加权和标量化（$\lambda$ 可整体退出）、UCB1 选择律、有界 CAS 互斥、指数退避混合分布、滑窗计数 | 各自成立，彼此不耦合 |

与 CB-SSP 统一目标 $J$ 的关系是**单向可核实**的，不是「同一个优化问题的四个约束」：

- $J$ 的 $\lambda_{\$}\Delta_{\$}$ 分量，其**记账值**来自 $c(i,o)\in$ CNY（`recordUsage` → `bucket.costCny`，
  `customerQuotaEnforcer.js:337`）；其**排序代理** $\hat c_a$ 是 USD/1M-token 单价之和
  （`autoModelRouting.js:389`），与 $c$ **不同量纲**（见 §12，修正）。
- $J$ 的 $\lambda_\text{tok}\Delta\text{tok}$ 记账值是 $\Delta\text{tok}=i+o$（`:336`）。
- $J$ 的 $\lambda_\text{time}\Delta t$ 的物理来源是退避 `delayMs` 与限流 `retryAfter`。
- $J$ 的 $\lambda_\text{risk}\mathrm{Risk}$ 在本域只以**硬拒绝**实现（双租约/凭据越界/存储不可读），
  没有被度量成数值——本域不产生 $\mathrm{Risk}$ 的观测值。
- 月预算 $B$、账号池容量 $K_\text{acc}$、凭据连接数 $C_\text{conn}$ **不是 $J$ 的可行性约束面**，
  而是三个**拒绝判据**：违反时把请求转成 429 / 503 / 拒连，不进入任何加权和。
- $R(T)=O(\ln T)$ 是学习规则的渐近性质，**不是策略的可行性约束**（见 §5，修正）。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 计价泛函 | 线性泛函 $c(i,o)$ | 线性/可加；未知价不伪造 | `tokenPricing.js` / `modelPricing.js` | `tests/services/tokenPricing.test.js`（32 条） |
| 月账本 | 一维部分和 + 首中时 $\tau_B$ | 分格量化比较；月桶归零 | `gateway/customerQuotaEnforcer.js` | `tests/gateway/customerQuotaEnforcer.test.js`（15 条） |
| 准入门 | 三档阈值判决 + fail-closed 谓词 | 0=无限制；不可读≠豁免 | `gateway/customerQuotaEnforcer.js` | 同上（15 条） |
| 排序标量化 | 带 $\bot$ 的目标集 + 加权和 | 全可计价才启用；$\lambda$ 可退出 | `gateway/autoModelSelect.js` / `gateway/routingMode.js` | `src/services/gateway/autoModelSelect.test.js` |
| 在线学习 | UCB1 多臂老虎机 | 无成本臂；未拉臂 $+\infty$ | `gateway/ucbRouter.js` | `tests/services/ucbRouter.test.js`（11 条） |
| 退避 | 指数退避 + 全抖动 + 双端裁剪 | 双封顶；**期望有偏**（修正） | `retryWithBackoff.js` | `tests/services/retryWithBackoff.test.js` |
| 缓存经济 | 命中率观测器（不改被观测量）| 软降权，不进金额 | `gateway/cacheEconomyStore.js` | `tests/cacheEconomyStore.test.js`（8 条） |
| 账号池 | 容量 $K_\text{acc}$ 的有限容量损失系统 + 有界 CAS | 绝不双租约；P2C 选择律 | `accountPool.js` / `accountSelector.js` | `tests/services/accountPool.cas.test.js`（3 条） |
| 凭据租约 | 单飞 + 单调 generation | fail closed；**无租约簿**（修正） | `credentialLease/leaseBroker.js` | `tests/services/credentialLease.test.js`（16 条） |
| 限流 | Lua 原子滑窗 | $\mathrm{retryAfter}=\mathrm{oldest}+w-\mathrm{now}$ | `gateway/redisRateLimiter.js` | 无（见 §13 台账） |

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $i,o$ | 单次请求 input / output token 数 | `recordUsage` 内经 `extractTokenCounts(result?.tokenUsage)` 解出（`customerQuotaEnforcer.js:631`，取值函数 `:619-624`，载体字段是 `result.tokenUsage` **不是** `result.usage`）（修正） |
| $p_{in},p_{out}$ | 每百万 token 单价，**USD/1M** | `tokenPricing.js:40` 的 `TOKEN_PRICING`（文件头 `:39` 注明 "USD per 1M tokens"）；模型级覆盖为 `modelPricing.resolvePrice().price.input/.output`（`modelPricing.js:66-67`，`backend-config/models/pricing.json:31` 的 `"unit": "USD per 1,000,000 tokens"`） |
| $\tilde p_{in},\tilde p_{out}$ | 模型级覆盖价，**CNY/1M**（与 $p$ 同名不同单位，故改符号）（修正） | `ai-backend/pricingService.js:138` 的 `_state.modelPricing[modelKey]`；`:143` 注释 "modelPricing is CNY per 1M tokens"；来源文件 `PRICING_FILE`（`:23-24`，env `AI_GATEWAY_PRICING_FILE`，默认 `<appHome>/ai_gateway_pricing.json`） |
| $\rho$ | 汇率（唯一不经 env 的纯常数） | `tokenPricing.js:37` 的 `USD_TO_CNY = 7.25` |
| $g$ | 分组倍率（与 $\rho$ 拆成两个符号）（修正） | `ai-backend/pricingService.js:136` 的 `getGroupRatio(groupId)`，默认 `1`（`:39`） |
| $c_k$ | 第 $k$ 次请求成本（CNY） | `tokenPricing.calculateCost().costCNY`（`:84-95`）；`pricingService.computeCost().billedCny`（`:152-155`） |
| $S_n$ | 月累计花费的**部分和**（单桶逐次累加） | `addUsage` 的 `b.costCny +=` / `b.billedCny +=`（`:337-338`） |
| $\hat S_n$ | 闸门实际判定的花费（跨平面逐点最大） | `Math.max(usage.costCny \|\| 0, usage.billedCny \|\| 0)`（`:465`）。$\hat S_n=\max(C_n,\tilde C_n)$，它与逐次累加的部分和 $\sum_k c_k$ **不是同一个量**（修正） |
| $B_{\$}$ | 月预算**余额**（可为负） | `customer.quota.monthlyBudgetCny`；负值不 clamp（`:361-364` 注释） |
| $\tau_B$ | 预算首中时（定义在 $\hat S_n$ 上，修正） | `checkQuota` 的 `budget` / `arrears` 分支（`:470-489`） |
| $\mathrm{fen}(\cdot)$ | 人民币元 → 整数分，$\mathrm{fen}(x)=\operatorname{round}(100x)$ | `customerQuotaEnforcer.js:428-430` 的 `toFen` |
| $m$ | 月桶键 | `customerQuotaEnforcer.js:244` 的 `monthKey`（`YYYY-MM`） |
| $\Sigma,\Sigma_+$ | 价格五态 / 可用子集 | `modelPricing.js:32` 的 `_USABLE_STATES = {'priced','free'}`；五态语义见 `backend-config/models/pricing.json:20-25` |
| $c(i,o)$ | 单次请求成本（CNY，命题 003.1） | `calculateCost().costCNY` / `computeCost().billedCny` |
| $\hat c_a$ | 候选 $a$ 的**排序用成本代理**：USD/1M-token 的单价之和（修正，见 §12） | `autoModelRouting.js:385-390` 的 `priceOf`，返回 `p.price.input + p.price.output`；`:388` 注释「无法预知 token 时按 1:1 折中」 |
| $\hat f_a$ | 候选 $a$ 的质量分 | `autoModelSelect.js:222` 的 `_fitScore`，值域 $[0,1]$（`:225`） |
| $\lambda$ | 成本权重 $\in[0,1]\cup\{\text{null}\}$ | `opts.lambda`；由 `routingMode.js:232` 的 `lambdaFor` 定夺 |
| $r$ | 预算剩余比 | `ctx.budgetRatio`（`autoModelRouting.js:382` 传入） |
| $\hat\mu_a,n_a,N$ | UCB 臂均值 / 臂计数 / 总计数 | `ucbRouter.js` 的 arm 状态，`ucbValue`（`:188-198`）读取；$N$ 只对传进 `rank` 的键求和（`:218`） |
| $\mathrm{damp}_a$ | 剩余冷却对探索项的**乘性**折减 $\in[0,1]$（修正） | `ucbRouter.js:175-182` 的 `cooldownDamp`，在 `:197` 以 `explore*(1-damp)` 折入 |
| $R(T)$ | 累计 regret | **外部定理引用**，非本实现已证性质（修正，见 §5） |
| $K_\text{acc}$ | 账号池可用账号数（容量） | `accountPool.js:1035-1042` 的候选查询；上限由数据决定 |
| $C_\text{conn}$ | 凭据 broker 连接数硬闸 | `leaseBroker.js:33` 的 `DEFAULTS.maxConnections = 32`；判定在 `:119` |
| $w$ | 限流窗口长 | `redisRateLimiter.js:57-60` 的 `windowMs`（默认 60000） |
| $h$ | 缓存命中率 | `cacheEconomyStore.js:178-180` 的 `_hitRate` |
| $\theta$ | 命中率地板 | `GATEWAY_CACHE_ECONOMY_HITRATE_FLOOR`（默认 `0.05`，`:55-57`） |
| $N_{\min}$ | 判定前最少观测请求 | `GATEWAY_CACHE_ECONOMY_MIN_REQUESTS`（默认 `8`，`:49-51`） |
| $\eta$ | 压缩率（%），**无 clamp，可为负**（修正） | `domain/account/tokenless/responseCompressor.js:75-76` 的 `stats.savedPercent` |
| $b_n$ | 第 $n$ 次重试的未抖动基础延迟 | `retryWithBackoff.js:107` 的 `minDelayMs * Math.pow(2, attempt-1)` |
| $D_n$ | 第 $n$ 次重试的实际延迟（双端裁剪后） | `retryWithBackoff.js:117` 的 `delayMs` |
| $\Delta_{\min},\Delta_{\max},j$ | 退避下界 / 上界 / 抖动幅度 | `retryWithBackoff.js:26-28`（300 / 30000 / 1.0） |

**零硬编码原则**：本域所有阈值、权重、时间常数一律经 **env + 命名常量默认值**两条路取得，
默认值与旧行为逐点等价。已核实的实例：`STORE_TTL_MS = Math.max(1000, AI_GATEWAY_QUOTA_STORE_TTL_MS || 10000)`
（`customerQuotaEnforcer.js:64-67`）、`_minRequests()/_hitRateFloor()` 经 `_envInt/_envFloat` 回落 8/0.05
（`cacheEconomyStore.js:49-57`）、`maxConnections = DEFAULTS.maxConnections` 可被实参覆盖
（`leaseBroker.js:53`）、`MAX_RETRY_ROUNDS = 10` 由 `constants/retryBudget` 单点封顶
（`retryBudget.js:32`，`retryWithBackoff.js:23`）、限流参数回落 `GATEWAY_RATELIMIT_MAX_REQUESTS || 10` 与
`GATEWAY_RATELIMIT_WINDOW_MS || 60000`（`redisRateLimiter.js:53-60`）、
账号池 cooldown 回落 `POOL_COOLDOWN_MS || DEFAULT_COOLDOWN_MS`（`accountPool.js:1010`）、
UCB 探索常数回落 `KHY_UCB_EXPLORATION || 1`（`ucbRouter.js:54-56`）。
唯一不经 env 的纯常数是 `USD_TO_CNY = 7.25`（汇率是外部事实而非策略旋钮）。

---

## 2. 代价泛函 $c(i,o)$ —— 最底层

**定义.** 单次请求成本是 token 向量上的**线性泛函**（两支数据平面各实现一遍）：

$$
c_\text{gw}(i,o)=\frac{i\,p_{in}+o\,p_{out}}{10^{6}}\cdot\rho
$$

（`tokenPricing.calculateCost`，`:84-95`；$p$ 为 USD/1M，$\rho=7.25$。）

$$
c_\text{be}(i,o)=
\begin{cases}
\dfrac{i\,\tilde p_{in}+o\,\tilde p_{out}}{10^{6}}\cdot g, & \text{模型级覆盖命中}\\[2pt]
\dfrac{i\,p_{in}+o\,p_{out}}{10^{6}}\cdot\rho\cdot g, & \text{回落 provider 粗价}
\end{cases}
$$

（覆盖分支 `ai-backend/pricingService.js:142-145`，$\tilde p$ 为 **CNY/1M**，**不乘 $\rho$**；
回落分支 `:147-149` 委托 `tokenUsage().calculateCost`。）

**两支路不同族**（修正）：覆盖分支的价格表单位是 CNY/1M（`:143` 注释明写），回落分支的价格表单位是
USD/1M 且乘 $\rho$。二者相差的是**单位换算因子** $\rho\cdot(p/\tilde p)$，不是同一族的不同参数。
原文「$c_\text{be}$ 是 $c_\text{gw}$ 与一个正仿射因子的复合，故两者同族不同参」对覆盖分支为假，已推翻。
另需注意：`modelPricing.js` 的 `price.input/.output` 是 USD/1M
（`backend-config/models/pricing.json:31`），与 `ai-backend/pricingService` 的 `_state.modelPricing`
（CNY/1M）**同名不同单位**，不可互相代入。

**命题 003.1（线性性与可加性；陪域修正）.** 对 $\alpha,\beta\in\mathbb{R}$ 与任意 token 向量
$(i_1,o_1),(i_2,o_2)$ 有
$c(\alpha i_1+\beta i_2,\ \alpha o_1+\beta o_2)=\alpha c(i_1,o_1)+\beta c(i_2,o_2)$。
*证明要点*：$c$ 是 $(i,o)\mapsto i p_{in}+o p_{out}$ 这个 $\mathbb{R}^2\to\mathbb{R}$ 的线性映射与正标量的复合；
代码中无 clamp、无分段、无最低收费（`tokenPricing.js:84-95` 逐字是
`(inputTokens*pricing.input + outputTokens*pricing.output)/1000000` 再乘 `usdToCny`）。
**陪域声明修正**：$c$ 的陪域是 $\mathbb{R}\cup\{\mathrm{NaN}\}$，**不是** $\mathbb{R}_{\ge0}$——
映入 $\mathbb{R}_{\ge0}$ 的非零线性映射不存在。负 token 得负成本、非数值 token 得 NaN，
正是 `tokenPricing.test.js` 的「negative tokens propagate as negative cost (no clamping, pre-extraction semantics)」
（`:85`）与「non-numeric tokens propagate NaN (pre-extraction semantics)」（`:90`）两条回归栅栏锁死的
**不许插入非线性**契约。$c\ge0$ 只在物理域 $(i,o)\in\mathbb{N}^2,\ p\ge0$ 上成立。

**命题 003.2（月花费是部分和；配额门是首中时；判定量修正）.** 令
$S_n=\sum_{k=1}^{n}c_k$（单桶逐次累加，`:337-338`），而闸门判定的量是跨平面逐点最大

$$
\hat S_n=\max\big(C_n,\ \tilde C_n\big)\qquad(\text{:465})
$$

则月度预算门判定为

$$
\tau_B=\inf\{n\ge 1:\ \hat S_n\ge B_{\$}\}\quad(\text{:481，经 }\mathrm{fen}\text{ 量化，见命题 003.4})
$$

*证明要点*：`checkQuota` 每次请求比较的就是当前部分和与阈值（`:481`
`toFen(spentCny) >= toFen(monthlyBudgetCny)`）；`monthKey`（`:244`）把序列切成互相独立的月段，
故每月是一次全新的随机游走。
**符号修正**：$S_n$（逐次累加）与 $\hat S_n$（逐点最大）是两个不同的量；原文用同一个符号族指代两者，
且 $\hat S_n=\max(S_n^\text{gw},S_n^\text{be})$ 是真实花费的**下界**而非等值，这一点原文 §13 第二档
本就自认，此处把它提进定义。
**注意**：$\tau_B$ 的分布在代码中**未被估计也未使用**——闸门只做逐次检验，不预测、不预留
（已登记于 §13 第二档）。

**不变量 / 复杂度.** 计量是 $O(1)$ 每次请求（内存桶自增 + 写穿落盘）；`getMonthUsage` 的跨平面 merge
是 $O(1)$（单客户单桶相加，`:301-312`）。存储读有 `STORE_TTL_MS` + mtime 双条件缓存
（`cachedReadJson` `:187-219`，双条件判定在 `:212-215`），故热路径不做两次同步 `readFileSync+parse`。

**测试锚点.** `tests/services/tokenPricing.test.js`（32 条）：
「calculates cost for known provider」（`:61`）断 $c$ 的数值；「zero tokens yield zero cost」（`:68`）断 $c(0,0)=0$；
「free/local providers cost zero」（`:79`）断 $\rho$ 侧特例；「accepts injected pricing table and exchange rate」（`:96`）
断 $\rho$ 可注入（即可测性）；「DEFECT MUST NOT RECUR: unknown model returns 0, not the fabricated default」（`:124`）
与「DEFECT MUST NOT RECUR: a model name containing a provider keyword gets no provider price」（`:116`）
断**不得为未知输入编造单价**；`:85`/`:90` 两条断**不许插入非线性**（陪域证据）。

**接入点.** `services/tokenPricing.js :: calculateCost / TOKEN_PRICING / USD_TO_CNY`；
`services/tokenUsageService.js :: calculateCost`（薄委托壳）；
`ai-backend/pricingService.js :: computeCost`（`:134-158`）；
`services/gateway/customerQuotaEnforcer.js:637-643`（`recordUsage` 内取 `result.provider || adapterKey` 调 `calculateCost`）。

---

## 3. 月账本与准入门

**定义.** 客户 $u$ 在月 $m$ 的账本是一个四元组
$b_m=(n_\text{req}, n_\text{tok}, C, \tilde C)$，闸门是三档合取：

$$
\mathrm{block}(u)\iff
\big(n_\text{req}\ge B_\text{req}\wedge B_\text{req}>0\big)\ \vee\
\big(n_\text{tok}\ge B_\text{tok}\wedge B_\text{tok}>0\big)\ \vee\
\big(B_{\$}<0\big)\ \vee\
\big(\mathrm{fen}(\hat S)\ge\mathrm{fen}(B_{\$})\wedge B_{\$}>0\big)
$$

其中 $\hat S=\max(C,\tilde C)$（`:465`），$\mathrm{fen}(x)=\operatorname{round}(100x)$（`:428`）。
**分支次序修正**：`checkQuota` 的代码次序是 requests（`:447`）→ tokens（`:456`）→ **arrears（`:470`）**
→ budget（`:481`），即欠债门先于花费门；上式按此排序。

**命题 003.3（0 是无限制的哨兵，不是零阈值）.** 三档任一为 0 时该档不设限。
*证明要点*：三个 `> 0` 前置条件（`:447`、`:456`、`:481`）把 0 从比较中短路；
`normalizeQuota`（`:343-381`）把 requests/tokens 的负值/非有限值强制为 0 并 `console.warn`，
使「误配置」与「不设限」在语义上合并、在日志上可辨。
**测试**：`customerQuotaEnforcer.test.js:80` 的
`customer without quota (all zeros) is unlimited`（修正：原文写作自造简写
「all-zeros=unlimited」，全文 grep 无此测试名）与 `:232` 的
`negative quota values warn and are treated as unlimited`。

**命题 003.4（分格量化比较；误差免疫是条件性的）（修正）.** $\mathrm{fen}$ 是
$\mathbb{R}\to\mathbb{Z}$ 的**量化映射，不是单射**（区间 $[0.285,0.295)$ 整体映到格点 29），
故「若 $\mathrm{fen}$ 单射则误差免疫」这一原前提为假。正确陈述有三条：

1. **判定等价于一个被降低的阈值。** 记 $q=\mathrm{fen}(B_{\$})\in\mathbb{Z}_{>0}$、$B^{*}=q/100$（$B_{\$}$ 四舍五入到分）。
   则 $\mathrm{fen}(\hat S)\ge q\iff \operatorname{round}(100\hat S)\ge q\iff 100\hat S\ge q-\tfrac12\iff \hat S\ge B^{*}-0.005$。
   即离散化本身给阈值引入**至多半分（0.005 元）的系统性下移**。
2. **翻转门槛不是「半分格宽」。** $\operatorname{round}(100\hat S)$ 只在 $100\hat S$ 跨过半整数点
   $k+\tfrac12$ 时跳变，故扰动 $\delta$ 能翻转判定当且仅当
   $|100\delta|>\operatorname{dist}\!\big(100\hat S,\ \mathbb{Z}+\tfrac12\big)$，而这个距离**可以任意小**。
   反例（推翻原文「$|\varepsilon|<1/200$ 元不可能翻转」）：取 $B_{\$}=0.30$、真实 $\hat S=0.2949$
   ⇒ $\mathrm{fen}=29<30$ 放行；加 $\varepsilon=+0.0002$ 元后 $\hat S'=0.2951$ ⇒
   $\operatorname{round}(29.51)=30\ge30$ 拦截，判定被 $2\times10^{-4}$ 元的误差翻转。
   更直接地，$\hat S=0.295<B_{\$}=0.30$ 而 $\operatorname{round}(29.5)=30$ 已判拦截——
   纯离散化就翻转了判定。
3. **真正成立的是稳定性条件，且是条件句。** 若 $100\hat S$ 与所有半整数格点的距离
   $>100|\delta|$，则判定对扰动 $\delta$ 不变。浮点表示误差（相对 $\sim10^{-16}$，百元量级绝对 $<10^{-13}$ 元）
   在任何正常量级下都满足该条件，所以**数值实现是稳的**；但这不是一个与 $1/200$ 元绑定的无条件界。
   与 raw float compare 的实质差别出现在「精确十进制值在 $B_{\$}$ 一侧而浮点累加把它推到另一侧」时，
   例如 $0.7+0.1=0.7999999999999999<0.8$（raw 放行）而
   $\operatorname{round}(79.99999999999999)=80\ge\operatorname{round}(80.00000000000001)=80$（fen 拦截）。
   该构造是算术事实，代码中没有对应用例。
*测试*：`customerQuotaEnforcer.test.js:218` 的
`budget compare is float-safe (integer fen), not raw float >=` 用 `0.1+0.2` 对 `0.3`
（`:221-225`）。该输入下 raw compare 同样为真（`0.30000000000000004 >= 0.3`），
所以这条测试锁的是「走 fen 路径时在分边界翻盘」的**形状**，并未构造出 raw 与 fen 判定相异的
判别性用例（已登记于 §13 第二档）。

**命题 003.5（余额可为负、上限不可）.** $B_{\$}$ 是**余额**（balance）而非上限（ceiling）：
$B_{\$}<0$ 表示退款超额，属欠债，在任何花费之前即拦截（`scope:'arrears'`，`:470-478`）；
另两档是 usage ceiling，负值无意义故 clamp $\ge0$（`:359`）。
*证明要点*：两类量的偏序方向相反——上限沿 $\mathbb{R}_{\ge0}$ 增长收紧，余额沿 $\mathbb{R}$ 增长放松，
故不能用同一个 clamp；`:361-364` 的注释逐字陈述了这个区分。
**测试锚点修正：无。** `customerQuotaEnforcer.test.js` 全部 15 条中，
唯一涉及负配额的是 `:232` 的 `negative quota values warn and are treated as unlimited`，
而它只设 `monthlyRequests:-5, monthlyTokens:-1`（`:236`），**从未把 `monthlyBudgetCny` 设为负**；
`arrears` 分支（`:470-478`）与其 `buildRejection` 的 `ARREARS` 出口（`:495-507`）**零测试覆盖**。
本命题对代码为真（可读代码验证），但不在「已证明」档，已移入 §13 第二档。

**命题 003.6（不可读 $\ne$ 无客户）.** 存储不可读时必须拒绝，不得退化为「该 token 不属于任何客户」
（后者是豁免通道，等于对全部受管客户 fail-open）。
*证明要点*：`isStoreUnreadable`（`:136-153`）对「文件存在但 parse 失败」返 true，
`enforce`（`:565-571`）先于 `resolveCustomerByToken` 检查它并返 503；
无客户解析（`:572-575`）是另一条独立放行路径，二者语义被 `:563-564` 注释明确切开。
**测试**：`:269` 的 `unreadable (corrupt) store is refused, not treated as an exempt channel`。

**命题 003.7（fail closed 是默认，fail open 是显式旋钮）.** 内部异常默认拒绝（503），
仅 `KHY_QUOTA_FAIL_OPEN=true` 放行；且配额判决本身在两种模式下都严格。
*证明要点*：`enforce` 的 `catch`（`:590-604`）先问 `isFailOpenAllowed()`（`:155`）再决定返回值。
**测试**：`:291` 的 `internal error fails CLOSED by default (KHY_QUOTA_FAIL_OPEN unset)` 与
`:313` 的 `KHY_QUOTA_FAIL_OPEN=true restores the availability-first behaviour`。

**命题 003.8（单写者 + merge-on-read）.** 任一账本文件至多一个进程做 read-modify-write。
*证明要点*：gateway 只写 `ai_gateway_customer_usage.gateway.json`（`:56-58`），ai-backend 的
`ai_gateway_customer_usage.json` 在此进程为**只读 peer**（文件头 `:29-43`），
`getMonthUsage`（`:301-312`）把两份相加后判定 ⇒ 同一月度配额跨双平面生效且无丢失更新。
**测试**：`:200` 的 `usage merges across planes: peer (ai-backend) + own gateway metering`。

**测试锚点.** `core/runtime/node/backend/tests/gateway/customerQuotaEnforcer.test.js`（15 条，命题分散在各条内）：
`:80` 守 003.3；`:105`/`:122`/`:138` 三条 `monthly … exceeded → 429` 各守一档阈值；
`:153` 的 `month rollover: …` 守 003.2 的月段独立；`:167` 守部分和累加；`:200` 守 003.8；
`:218` 守 003.4 的形状；`:232` 守 003.3 的负值路径；`:93` 守启用位这一独立门；
`:248` 与 `:269` **成对**守 003.6 的两条语义之分；`:291` 与 `:313` 成对守 003.7。
另有 HTTP 层 `tests/gateway/customerQuotaEnforcer.http.test.js`（已确认存在于磁盘，未逐条读）。

**不变量 / 复杂度.** 三档比较 $O(1)$；`cachedReadJson` 使存储读摊还 $O(1)$（TTL + mtime 失效）。
**接入点.** `services/gateway/customerQuotaEnforcer.js :: enforce / checkQuota / recordUsage / normalizeQuota /
toFen / monthKey / isStoreUnreadable`；唯一调用点 `services/gateway/proxyServer.js:2933`（`enforce(presented)`）
与 `:1074`（`recordUsage(quotaCustomer.id, {…})`）。

---

## 4. 价格五态与 $\lambda$ 标量化

**定义.** 价格状态集 $\Sigma$ 有五态：`priced` / `free` / `assumed` / `flat` / `unknown`
（五态语义见 `backend-config/models/pricing.json:20-25`）；可用子集 $\Sigma_+$ 只含
`priced` 与 `free` 两态（`modelPricing.js:32` 的 `_USABLE_STATES = new Set(['priced','free'])`）。
代价映射提升为偏函数：

$$
\hat c:\ \Sigma \to \mathbb{R}_{\ge0}\cup\{\bot\},\qquad
\hat c(\sigma)=\bot\ \ (\sigma\notin\Sigma_+)
$$

排序目标从单值变为二元组 $(\hat f_a,\hat c_a)$，其标量化：

$$
\mathrm{score}(a)=
\begin{cases}
\hat f_a, & \hat c_a=\bot\ \text{或}\ \lambda\notin[0,1]\ \text{或}\ \mathrm{span}\le 0\\[2pt]
(1-\lambda)\hat f_a+\lambda\left(1-\dfrac{\hat c_a-c_{\min}}{c_{\max}-c_{\min}}\right), & \text{否则}
\end{cases}
$$

（`autoModelSelect.js:328-345`；$c_{\min},c_{\max}$ 只对**本批有价候选**取极值（`:333-336`），
min-max 归一化后取「越便宜越高分」。注意 $\hat c_a$ 是 USD/1M-token 单价之和而非 CNY 成本，
见 §12；归一化只用批内次序，故单位差不改变 $\arg\max$。）

**命题 003.9（未知价不是 0，也不是便宜；两个作用域分开）（修正）.** $\hat c_a=\bot$ 时**该一个候选**
只用 $\hat f_a$ 打分；而「对**全体候选**关闭成本项」发生在另一处，两个作用域不可混引：

- **单候选作用域**：`autoModelSelect.js:340-344` 的 `raw === null || span <= 0 ? fit : …`
  只对当前这一个候选关闭成本项，同批其余候选仍走带 $\lambda$ 的连续打分（`:344`）。
- **整池作用域**：`autoModelRouting.js:378` 的 `if (priceStates.allUsable)` 前置 +
  `routingMode.js:234-235` 的 `ctx.coverage.allUsable !== true → return null`。
*证明要点修正*：原文以 `autoModelSelect.js:340-344` 作为「$\lambda$ 整项退出」的证据点，
所引代码恰好证明相反的作用域；整项退出的正确锚点是上列第二行。
把 $\bot$ 记作 0 会让「不知道多少钱」的候选恒居成本榜首，被系统性饿死——这正是退出条件存在的理由。
**测试**：`autoModelSelect.test.js:109` 的
`λ 非有限（未标定）时成本项整项退出：无 score、位次同默认`（`:110` 用 `lambda: null, priceOf: () => 1`）；
`:276` 的 `真实价格表接入后：池内含 unknown 候选时 λ 整项退出，位次退回默认`
（`:282` 断 `lambdaFor(...) === null`，`:293` 断返回条目无 `score` 字段）；
`:296` 的 `全池有价时 λ 才真的参与（证明上一条不是恒绿的空测）`（`:302` 断 `allUsable === true`）。

**命题 003.10（加权和：可测性是良构性前提，凸性不是）（修正）.** 原文把两件事合成一件，须拆开：

- **加权和需要两个坐标在候选集上都可测**，否则表达式无法求值——这是**良构性（可计算性）前提**。
- **经典结论是凸性 ⇒ 完全性**：可行目标集为凸时，每个 Pareto 最优点都是某个非负权加权和的最优解。
  凸性是「完全性」的条件，与「坐标是否可测」无关。对**有限候选集**，正确形式是：
  加权和的最大值点必为可达点集 $\{(\hat f_a,-\hat c_a)\}$ 凸包的顶点，且凸包的每个顶点都是某个
  $\lambda\in[0,1]$ 的加权和最大点。**本仓不计算凸包、不验证该对应**，故该结论在本域无载体。
- **代码规则不是上述任何一条。** `priceCoverage` 的 `allUsable = (list.length > 0 && usable === list.length)`
  （`modelPricing.js:184-202`）配 `autoModelRouting.js:378` 构成的是 **fail-safe**：
  池内有一个价格不可知就把成本项整体拿掉，以免不可知候选被系统性饿死。它既非凸性条件，
  也非 weighted-sum 的可行性前提；它是一种**比必要更强的**良构性策略
  （代码同时还实现了更弱的单候选退出，即命题 003.9 第一行）。

**命题 003.11（$\lambda$ 的自适应与质量下界）.** auto 档下

$$
\lambda_\text{auto}=\mathrm{clip}\!\left(\lambda_\text{base}\,(1.5-r),\ 0,\ 0.95\right),\qquad r=\text{budgetRatio}
$$

*证明要点*：`routingMode.js:236-242` 逐字实现（`:241`
`Math.max(0, Math.min(0.95, base * (1.5 - r)))`）；$r\to0$（预算将尽）时 $\lambda\to1.5\lambda_\text{base}$
但被 0.95 封顶，$r\to1$（预算充裕）时 $\lambda\to0.5\lambda_\text{base}$ ⇒ 预算越紧越看成本，
且**永不**让成本权重吞掉全部质量权重（顶 0.95 留出 $\ge 5\%$ 质量项）。

**命题 003.12（归一化退化保护）.** $c_{\max}=c_{\min}$（span $\le0$）时不得做除法，
打分退化为 $\hat f_a$。*证明要点*：`autoModelSelect.js:342` 的 `span <= 0 ? fit : …` 三分量短路。

**不变量 / 复杂度.** `rankAutoModels` 对候选集是 $O(n\log n)$（`:346` 与 `:358` 两处 `sort`）；
`priceCoverage` 是 $O(n)$ 次 `resolvePrice`（`modelPricing.js:188-192`）。
**「首个命中即停」**：`families[]` 按声明顺序首个正则命中即停，故特例必须排在泛化条之前；
该不变量由 `backend-config/models/pricing.json:119` 的 `_ordering_note` 声明、并由
`src/services/modelPricing.test.js` 专守。

**测试锚点.** `src/services/gateway/autoModelSelect.test.js`：
`:23` 的 `REGRESSION: 不传 band/lambda 时位次与字段集与改动前一致` 断默认关闭时零回归；
`:109` 的 `λ 非有限（未标定）时成本项整项退出：无 score、位次同默认`（`:110` 用 `lambda: null, priceOf: () => 1`）
断成本项整项退出；`:276` 的 `真实价格表接入后：池内含 unknown 候选时 λ 整项退出，位次退回默认`
（`:282` 断 `lambdaFor(...) === null`，`:293` 断返回条目无 `score` 字段）；
`:296` 的 `全池有价时 λ 才真的参与（证明上一条不是恒绿的空测）`
（`:302` 断 `allUsable === true`，`:306` 的 `assert.ok(Number.isFinite(lambda), '全池有价时 λ 应当参与')`
断可行性前提成立时标量化确实启用）。
`tests/services/tokenPricing.test.js:139` 的
`provider-level coarse price is assumed and exits the cost term` 断 provider 粗价记 `assumed` 并退出成本项。

**接入点.** `services/modelPricing.js :: resolvePrice / isCostUsable / priceCoverage`；
`services/gateway/autoModelSelect.js :: rankAutoModels / _fitScore`；
`services/gateway/routingMode.js :: lambdaFor`；
`services/gateway/autoModelRouting.js:366-406`（装配 `band/lambda/priceOf` 的唯一现场）；
`backend-config/models/routing-modes.json`（四档 `lambda` 值）。

---

## 5. UCB1 在线学习

**定义.** 臂集 $\mathcal A$ 为可用 adapter；第 $a$ 臂的折中回报

$$
r_a=\mathbb{1}[\text{success}]\cdot\frac{\mathrm{ref}}{\max(\ell_a,\mathrm{ref})}\in[0,1],
\qquad \hat\mu_a=\frac{1}{n_a}\sum_{k\le n_a} r_a^{(k)}
$$

（`ucbRouter.js:82-101`；$\mathrm{ref}$ = `KHY_UCB_REF_LATENCY_MS` 默认 8000ms，`:61-63`；
无延迟样本时取中性分 `KHY_UCB_NEUTRAL_SPEED` 默认 0.5，`:66-68`。）
$\hat\mu_a\to\mathbb{P}(\text{success})\cdot\mathbb{E}[\text{speed}\mid\text{success}]$（`:93-94` 自述）。

选择律（`ucbRouter.js:195-197`，**乘性折入冷却**）（修正）：

$$
a^{*}=\arg\max_a\Big[\hat\mu_a+c\sqrt{\tfrac{2\ln N}{n_a}}\cdot\big(1-\mathrm{damp}_a\big)\Big],
\qquad \mathrm{damp}_a=\min\!\left(1,\frac{\mathrm{rem}_a}{\max(1,\mathrm{cap}_a)}\right)\in[0,1]
$$

*修正说明*：原文写作 $-\,\mathrm{cooldownDamp}_a$（可加惩罚），与所引 `:195-197` 的
`explore * (1 - damp)` 不同构。$\mathrm{damp}$ 是无量纲分数，与 reward 量纲的 $\hat\mu$ 相减在量纲上不连贯；
乘在探索项上则是把「休息中的臂」的置信半径按比例压缩。文件头 `:18` 与 `:24-25` 明写
「cooldown折入探索项 … folded INTO the exploration term rather than bolted on as a separate penalty」——
注意文件头 `:16` 那行伪公式仍然写着 $-\,\mathrm{cooldownDamp}_a$，它是**图例**不是代码，
以 `:197` 为准。`seedPrior` 给先验伪计数（`priorMean = 1 − index/n`，`ucbRouter.js:162-164`）。

**命题 003.13（次线性 regret：外部定理，且只在一个受限 regime 内被统计验证）（修正）.**
Auer–Cesa-Bianchi–Fischer (2002) 的标准界 $R(T)=O(\ln T)$ 要求每臂 iid 有界回报、且 $N$ 为
**全部臂**的总拉取数。本实现三处偏离使其不可直接移植：

1. $N=\sum_{a\in\mathrm{keys}}n_a$ 只对传进 `rank` 的键求和（`:218`），而调用点
   `aiGatewayRoutingMethods.js:716/:727` 传的是 eligibility 过滤后的**子集**。
2. 探索项被乘 $(1-\mathrm{damp})$（`:197`），冷却臂的置信半径被压到 UCB1 标准形之下，
   标准证明的「乐观项从不低估最优臂」这一步失效。
3. `seedPrior` 写入伪计数与伪均值（`:162-164`）使经验均值有偏、$n_a$ 非整数。

*证明要点*：本模块把上述三项全部关掉后，为该界提供了**统计证据**而非证明：
`ucbRouter.test.js:154-196` 的 `runBandit` 用 3 个 Bernoulli 臂（均值 0.9/0.5/0.2）、
`KHY_UCB_REF_LATENCY_MS='1'`（速度信用恒 1 ⇒ reward = success）、`priorOrder: null`（不播种）、
无 `cooldownByKey`、候选集恰为全部三臂——这正是标准 UCB1 的设定。断言
`perRoundLong < perRoundShort`（$T=300\to6000$）、最优臂占长期拉取 $>0.7$、
总 regret $<$ 线性界的 10%（`:187`/`:191`/`:195`）。
**结论**：§1 符号表不再把 $R(T)=O(\ln T)$ 列为本域已成立性质；它是外部定理在一个
**与本实现默认路径不同**的 regime 内的统计证据。偏离的三项在默认路径上同时生效时，该界未被证明
（已登记于 §13 第二档）。

**命题 003.14（只重排不改集合 ⇒ 零回归）.** 开启 UCB 只重排 eligible 集合内位次，
不增减可选集。*证明要点*：`rank` 在既有候选上排序（`:207-245`）；默认关（`KHY_UCB_ROUTING`，
`aiGatewayRoutingMethods.js:711` 的 `_ucbRoutingEnabled()` 门），故默认路径位次逐字节不变；
`:702-703` 注释明写 blocked/unavailable 过滤不由 UCB 触碰。

**不变量 / 复杂度（修正）.**
- **未拉过的臂探索项是 $+\infty$，不是有限值**：`ucbValue` 的 `if (pulls <= 0) return Number.POSITIVE_INFINITY`
  （`:191-193`），文件头 `:21-22` 自述「An arm never pulled (n_a = 0) has an infinite exploration term
  → it is tried first (optimism under uncertainty)」。原文「先验伪计数保证 $n_a=0$ 时探索项有限」与代码相反。
  伪计数（`seedPrior`，`:143-166`）只作用于 `priorOrder` 里的臂且只在其 `pulls < w` 时写入；
  不在先验序里的臂仍是 $n_a=0\Rightarrow+\infty$。测试锚点：`ucbRouter.test.js:99` 的
  `an unpulled arm outranks any pulled arm`。
- **每次选择是 $O(n\log n)$，不是 $O(n)$**（修正）：`rank` 末尾 `scored.sort(...)`（`:238-243`）
  是 $O(n\log n)$；另有 `seedPrior` 的 $O(|\mathrm{priorOrder}|)$（`:153-165`）与
  `totalPulls` 归约的 $O(n)$（`:218`）。主项由排序决定。
- 附带一处同文件矛盾（不在本命题范围但影响引文）：`rank` 的 JSDoc 自称「does not mutate」（`:204`），
  而 `:222` 的 `_getArm(key)` 会为未见键写入空臂、`:215` 的 `seedPrior` 会写伪计数。
- **缺口：没有成本臂。** $r_a$ 只折成功率与速度（`:96-101`），臂回报里没有成本项。
  原文引「`ucbRouter.js` 文件头自述『只用于 adapter 默认序，不含成本项』」是**伪造引文**：
  对该文件 grep `成本|cost` **0 命中**，文件头 `:1-40` 只有 reward 形式化、UCB1 选择律、
  $O(\ln T)$ regret、failoverOrder 先验、进程内 arm 统计、「Zero hardcoding」六段，
  没有任何关于「只用于默认序」的句子。「无成本臂」这个事实为真，但须由 `:96-101` 作证。
  加一项 $-\gamma\hat c_a$ 即得 cost-aware bandit，已登记于 §13 第三档。

**测试锚点.** `tests/services/ucbRouter.test.js`（11 条）：`:64` 的
`value = mean + c·sqrt(2 ln N / n) for a pulled arm` 断选择律数值；`:99` 断未拉臂 $+\infty$；
`:107-108` 的 `cooldown folded into the exploration term` / `a cooling arm is damped below an identical
non-cooling arm` 断**乘性**折入（这是对 §5 选择律修正的直接测试证据）；
`:154-196` 断 regret 的统计形态。

**接入点.** `services/gateway/ucbRouter.js :: ucbValue / outcomeReward / seedPrior / cooldownDamp / rank`；
调用点 `services/gateway/aiGatewayRoutingMethods.js :: _applyUcbRouting`（`:710-742`）。

---

## 6. 指数退避与全抖动

**定义（修正）. 代码的执行次序是「先指数、后抖动、最后才双端裁剪」**，不是「先封顶再抖动」：

$$
b_n=\Delta_{\min}\cdot 2^{\,n-1},\qquad
X_n=b_n+U(-j,j)\cdot b_n\sim U(0,\,2b_n),\qquad
D_n=\mathrm{clip}\big(\mathrm{round}(X_n),\ \Delta_{\min},\ \Delta_{\max}\big)
$$

其中 $b_n$ 一项**无 $\Delta_{\max}$ 封顶**（`:107`），$D_n$ 的裁剪在 `:117`。

即 $D_n=\min\!\big(\Delta_{\max},\ \max(\Delta_{\min},\ \mathrm{round}(b_n+U_n))\big)$，
$U_n\sim\mathrm{Unif}(-b_n,b_n)$。默认 $\Delta_{\min}=300$ms、$\Delta_{\max}=30000$ms、$j=1.0$（`:26-28`）。
`parseRetryAfter` 命中服务端 `Retry-After` 时以 `Math.max(serverDelay, minDelayMs)` 取代基础项（`:104`）。
注意 `persistentRetry` 是**另一条不含抖动**的路径：
`delayMs = min(PERSISTENT_MIN_DELAY_MS·2^{attempt-1}, PERSISTENT_MAX_BACKOFF_MS)`（`:352-355`，
20000ms 起步、5min 单次封顶、`:35/:43`），下述混合律只适用于 `retryWithBackoff`。

**命题 003.15（全抖动经双端裁剪后是混合分布，期望有偏、方差不是 $b^2/3$）（修正）.**
原命题「$j=1$ 时 $D_n\sim U(0,2b_n)$，$\mathbb{E}[D_n]=b_n$、$\mathrm{Var}=b_n^2/3$ 为同支撑下最大方差」
**两处都不成立**：

1. **$D_n$ 不是均匀分布，是带两端点质量的混合分布。** 因为 `:117` 的裁剪在抖动**之后**：
   - 下端：$\mathbb{P}(D_n=\Delta_{\min})=\mathbb{P}(X_n\le\Delta_{\min})=\dfrac{\Delta_{\min}}{2b_n}$
     （$\Delta_{\min}>0$ 时这永不为 0，故期望必然被抬高）。
   - 上端：$\mathbb{P}(D_n=\Delta_{\max})=\mathbb{P}(X_n\ge\Delta_{\max})=\max\!\left(0,\ 1-\dfrac{\Delta_{\max}}{2b_n}\right)$。
   - 其余质量在 $(\Delta_{\min},\ \min(\Delta_{\max},2b_n))$ 上按密度 $1/(2b_n)$ 连续分布。
   数值上（默认参数，$b_n=300\cdot2^{n-1}$）：$n=1$ 时下端质量 $0.5$，$\mathbb{E}[D_1]=375$ms $\ne b_1=300$ms；
   $n\le6$ 时上端质量为 0（$2b_6=19200\le30000$）；$n=7$ 时上端质量 $1-30000/38400=0.21875$；
   $n\ge8$ 时 $b_n\ge38400>\Delta_{\max}$，样本以概率 $\ge0.61$ 被裁到 30000。而
   `maxAttempts` 的延迟只在 $n=1..9$ 产生（`:79-117`：`attempt >= maxAttempts` 时先抛错不排延迟），
   $n=7,8,9$ 正在射程内。
   **因此「期望无偏」在本实现的默认参数下不成立**；无偏需要两端都不截断，即
   $\Delta_{\min}\le0$（不可能）且 $2b_n\le\Delta_{\max}$。
2. **同支撑下的最大方差不由均匀分布取得。** 在支撑 $[0,2b]$ 上均值为 $b$ 的最大方差由
   $\{0,2b\}$ 上的两点分布（各 $1/2$）取得，方差 $b^2>b^2/3$；这是 Popoviciu/Bhatia–Davis 界
   $\mathrm{Var}\le(M-\mu)(\mu-m)$（此处 $=(2b-b)(b-0)=b^2$）的取等情形。均匀分布与「最大方差」
   唯一的关联是它是同支撑下的**最大熵**分布（无附加约束时），方向相反；原命题把方向说反了。
*保留的有效内核*：$j=1$ 时抖动把延迟在 $[0,2b_n]$ 上最大程度铺开（在被裁剪之前），
多个客户同时撞上同一上游故障时同步重试被打散，避免 thundering herd 把已劣化的上游再放大一倍。
**测试锚点：无。** `retryWithBackoff.test.js` 全部用例都以 `jitter: 0` 配
`minDelayMs:1 / maxDelayMs:5`（`:33`/`:43`/`:70`）测重试逻辑，无任何关于抖动分布或双端裁剪的断言
（已登记于 §13 第二档）。

**不变量 / 复杂度.** 双封顶：轮次封顶 `MAX_RETRY_ROUNDS = 10`（`constants/retryBudget.js:32`，
`retryWithBackoff.js:23/:77`），墙钟封顶 6h（`PERSISTENT_ABSOLUTE_CAP_MS`，`:36`，仅 `persistentRetry`）。
**总等待修正**：`retryWithBackoff` 至多产生 $\mathrm{maxAttempts}-1\le 9$ 次 sleep，每次 $\le\Delta_{\max}$
⇒ 总等待 $\le 9\,\Delta_{\max}=270$s（默认），与故障时长解耦。
`persistentRetry` 是**双约束谁先到算谁**（轮次 `:332`、墙钟 `:340`），单次 sleep $\le5$min（`:350/:355`）。

**测试锚点.** `tests/services/retryWithBackoff.test.js`（23 条）：覆盖重试判定、`parseRetryAfter`、
`isRetryableError`、`DEFAULT_ATTEMPTS/MIN_DELAY` 常量（`:178-183`）；
**不覆盖**抖动分布与裁剪（见上）。

**接入点.** `services/retryWithBackoff.js :: retryWithBackoff / persistentRetry / parseRetryAfter /
MAX_RETRY_ROUNDS`；`services/constants/retryBudget.js :: clampRetryRounds`。

---

## 7. 缓存经济探针

**定义.** 按 adapter 累计三元组 $(\text{in},\text{cr},\text{cw})$（input / cacheRead / cacheWrite token），
命中率与**五档判决谓词（按代码逐字重写）**：

$$
h=\frac{\text{cr}}{\text{in}}
$$

（分母 $\text{in}=0$ 时取 $h=0$，见 `:170-171`/`:178-179` 的三元保护。）

$$
\mathrm{verdict}=
\begin{cases}
\texttt{not\_cacheable}, & \neg\texttt{cacheCapableFamily}\\[2pt]
\texttt{opaque\_suspected\_gouging}, & \texttt{exposesFields}=\text{false}\ \wedge\ n\ge N_{\min}\\[2pt]
\texttt{insufficient\_data}, & \texttt{exposesFields}=\text{false}\ \wedge\ n<N_{\min}\\[2pt]
\texttt{transparent\_caching}, & \texttt{exposesFields}=\text{true}\ \wedge\ h\ge\theta\\[2pt]
\texttt{no\_cache\_benefit}, & \texttt{exposesFields}=\text{true}\ \wedge\ h<\theta
\end{cases}
$$

（`cacheEconomyStore.js:159-176` 逐字；$\theta=0.05$、$N_{\min}=8$，均为 env 可调，`:49-57`；
`NON_CACHEABLE_FAMILIES` 含 ollama/local/lmstudio/llamacpp/llama.cpp/vllm-local（`:29-36`）。）

**判决谓词修正**：原文把 `insufficient_data` 写成覆盖全部 $n<N_{\min}$ 的独立一路，并让第三、四路
隐含 $n\ge N_{\min}$ 前提。代码不是这样：`exposesCacheFields` 为真时**根本没有 $n\ge N_{\min}$ 这道门**
（`:170-175` 直接算 `hitRate` 后二选一），$n=1$ 也会判成 `transparent_caching` / `no_cache_benefit`。
$n\ge N_{\min}$ 只在 `!exposesCacheFields` 分支出现（`:165`）。
另注意 `not_cacheable` 优先于 `insufficient_data`：本地家族即使 $n=0$ 也判 `not_cacheable`（`:160-162`）。

**命题 003.16（观测者不改被观测量）.** `record` 只做累加与落盘 `cache_economy.json`，
不改动任何线上请求/响应字节；verdict 只作软降权，从不参与金额计算。
*证明要点*：模块无任何对上游响应体的写路径；`_state` 内存权威 + 懒加载磁盘种子（`:104-106`）；
文件头 `:17-19` 自述「changes no wire bytes … never a hard block」。
*意义*：这使探针的失效模式是「少一次降权」而非「多收一次钱」——把观测回路与计费回路**结构上解耦**。

**不变量 / 复杂度（修正）.** 每请求 $O(1)$ 累加。
**分母保护修正**：$h$ 的分母为 0 时避免 NaN 靠的是三元保护
`entry.totalInputTokens > 0 ? … : 0`（`:170-171` 与 `:178-179` 两处），
**不是** `_num`。`_num`（`:75`，`require('../../utils/finiteNumber').toPositiveOr0`）只在
`record`/`_loadState` 里清洗磁盘与入参数字（`:120-128`），与分母无关。

**测试锚点.** `tests/cacheEconomyStore.test.js`（8 条）：`:16` 的
`cache-capable adapter that never discloses fields → opaque_suspected_gouging after K`、
`:26` 的 `discloses fields with healthy hit rate → transparent_caching`、
`:37` 的 `discloses fields but hit rate below floor → no_cache_benefit`、
`:47` 的 `local family is never judged as gouging → not_cacheable` 四条各守一档；
`:79` 的 `thresholds are env-tunable` 守 env 可调。
**缺口**：`insufficient_data`（$n<N_{\min}$ 路径）**无测试锚点**（已登记于 §13 第二档）。

**接入点.** `services/gateway/cacheEconomyStore.js :: record / _hitRate / _deriveVerdict / getVerdict`。

---

## 8. 账号池 —— 容量 $K_\text{acc}$ 的有限容量损失系统

**标题修正**：原题「容量 $K$ 的闭排队」名不副实。`accountPool.js` 中**没有任何排队结构**：
候选为空即抛错（`:1043-1045` `No available accounts in ${poolType} pool`），
8 次 CAS 全输即抛错（`:1074-1076` `lost every lease race`）。
到达发现 $K_\text{acc}$ 个账号全被租时是**立即拒绝（阻塞）**，这在排队论里是
**有限容量损失系统**（Erlang B / M/M/K/K：到达被丢失不等待），且 $K_\text{acc}$ 是**服务器数**
而非闭排队网络中的固定 job 总体。本节以下按损失系统陈述。

**定义.** 账号集 $\mathcal A$，$|\mathcal A|=K_\text{acc}$；租约是 $\mathcal A$ 上的互斥占位，
任一时刻每账号至多一条 active lease。负载键与两种选择律：

$$
\mathrm{loadKey}(a)=\mathrm{COALESCE}(\text{last\_used\_at},\ \text{created\_at}),\qquad
a_\text{lru}=\arg\min_a \mathrm{loadKey}(a)
$$

$$
a_\text{p2c}=\underset{a\in\{X_1,X_2\}}{\arg\min}\ \mathrm{loadKey}(a)
$$

（`accountSelector.js:42-51` 的 `loadKey`，从未使用者取 0 以便先被选中（`:40` 注释）；
`selectLru` `:72-78`；`selectPowerOfTwo` `:86-97`。
`policyForMode` 仅 `'balance'` 模式做负载均衡，其余回落 legacy `'mru'`（`mru` = **最**近期使用，粘性），
`:109-112`；默认策略由 `KHY_ACCOUNT_BALANCE_POLICY` 定，回落 `'p2c'`，`:99-102`。）

**命题 003.17（绝不双租约）.** 有界 CAS 保证任一时刻每账号至多一条 active lease。
*证明要点*：`accountPool.js:1054-1060` 的 `UPDATE … WHERE id = :id AND status = 'available' AND enabled = 1`
后**回读确认**（`:1062-1066`），输者更换候选重试，重试次数封顶 `MAX_CAS_ATTEMPTS = 8`（`:1029`）；
因先决条件写在 UPDATE 的 WHERE 里，SQLite 把每条 UPDATE 串行化 ⇒ 两个并发事务至多一个能改行
（`:1022-1026` 注释逐字陈述该设计），互斥由存储引擎保证，不由应用层锁保证。
**测试**：`tests/services/accountPool.cas.test.js:79` 的
`池内仅 1 个可用账号时，10 个并发 acquire 只产生 1 条租约`、`:105` 的
`两个可用账号、8 个并发 acquire：每个账号至多 1 条租约`、`:119` 的
`释放后账号回到 available，可被下一个请求租走`。

**命题 003.18（P2C 选择律；Azar–Broder–Karlin–Upfal 界不可移植）（修正）.** 原定义断言
$X_1,X_2\overset{\text{i.i.d.}}{\sim}\mathrm{Unif}(\mathcal A)$ 且 $X_1\ne X_2$，这与代码不符：

- 代码是**重抽样 + 碰撞改写**（`accountSelector.js:91-95`）：
  $i=\lfloor r\cdot n\rfloor$（被 `Math.min(n-1, …)` 钳住，`:91`）；
  $j=\lfloor r'\cdot n\rfloor$（独立抽取，`:92`）；若 $j=i$ 则 $j=(i+1)\operatorname{mod}n$（`:93-95`）。
- 给定 $X_1=i$，联合分布为
  $\mathbb{P}(X_2=(i+1)\operatorname{mod}n)=\dfrac{2}{n}$，而对其余 $j\notin\{i,(i+1)\operatorname{mod}n\}$ 有
  $\mathbb{P}(X_2=j)=\dfrac{1}{n}$；$\mathbb{P}(X_2=i)=0$。
  边缘上 $X_2$ 仍均匀（$\mathbb{P}(X_2=j)=(n-2)/n^2+2/n^2=1/n$），
  但 $(X_1,X_2)$ **不是乘积测度**，故「i.i.d.」为假。
- ABKU (1999) 的 $\Theta(\ln\ln n)$ 最大负载界恰恰要求**两个独立均匀样本**；本实现的联合律不满足该前提，
  该界**不能**按原文的形式化套到本实现上。代码侧可验的性质只有选择律本身
  （两个**互异**样本 + 取较闲者，且 `_lessLoaded` 以最低 id 破平，`:59-66`）。
  最大负载界未被任何测试或测量触及（已登记于 §13 第二档）。

**不变量 / 复杂度.** 一次 acquire 最坏 $8$ 轮 × (1 SELECT + 1 UPDATE + 1 SELECT) + 1 INSERT
（`:1034-1079`）；候选由 SQL 一次取出，应用层每轮 $O(K_\text{acc})$（`lru` 的 reduce，`accountSelector.js:77`）
或 $O(1)$（`p2c`，`:86-97`）⇒ 应用层最坏 $O(8\,K_\text{acc})$。
时间常数：`LEASE_DURATION_MS = 2h`、`HEARTBEAT_TIMEOUT_MS = 10min`、`GC_INTERVAL_MS = 5min`、
`DEFAULT_COOLDOWN_MS = 60min`（`accountPool.js:61-64`）；GC 由
`domain/account/accountPool/poolScheduler.js :: runGC / startGC`（`:26/:36`）驱动租约过期回收与 cooldown 自愈。

**测试锚点.** `tests/services/accountPool.cas.test.js`（上述三条）；
`src/services/domain/account/accountPool/poolScheduler.test.js`（已确认存在于磁盘，本轮未逐条读）。

**接入点.** `services/accountPool.js :: acquire / acquireSkipCooldown / release`；
`services/accountSelector.js :: selectPowerOfTwo / selectLru / loadKey / policyForMode`；
`services/domain/account/accountPool/poolScheduler.js :: runGC / startGC`。

---

## 9. 凭据租约 —— 单飞、单调世代与「没有租约簿」

**定义.** 租约 broker 持有一个长期凭据，对外只发放有界过期的 access material。
进程内可变状态只有五件：`generation = 1`、`activeConnections = 0`、
`cached = {token, expiresAt}`（**单份**）、`inflight`（单飞 promise）、`closed`
（`leaseBroker.js:70-74`）。撤销算子 $\mathrm{revoke}$ 使 $G\mapsto G+1$ 并清空 `cached`
（`:171-175`）。

**命题 003.19（世代单调 ⇒ 下一次强制重新取凭；「撤销完全性」被推翻）（修正）.**
原命题「设第 $g$ 世代签发的租约集合为 $\mathcal L_g$，则 revoke 后 $\bigcup_{g'\le g}\mathcal L_{g'}$
全部作废，这是一条命令撤销一切的充要结构」**不成立**：

- **集合量 $\mathcal L_g$ 在代码中无载体。** broker 不保存任何租约簿；模块级可变状态见上（`:70-74`）。
  `_handle` 的 `lease` 分支（`:105-114`）只返回当前 `cached` 的同一个 `cred.token`，
  **服务端从不校验世代**，也没有作废清单。故 $\mathcal L_g$ 不可伪证，原命题是装饰性公式。
- **revoke 的真实语义是「下一次 `_acquire()` 重新问 provider 取」**（`:171-175` 清 `cached`
  ⇒ `:79-95` 的缓存失效路径重新发起 provider 调用），不是「作废已发出的 token」。
- **撤销完全性纯粹依赖客户端自愿丢弃旧世代 token**（文件头 `:11-16` 的 Invariants 列表自述
  「clients discard cached tokens from an older generation」），故既不充分（客户端不配合即无效）
  也非必要（轮换 capability 亦可达到同类效果），「充要」为假。
- 另：`generation` 是进程内变量（`:70`），**重启即回到 1**；文件头 `:11-16` 自己标注这些 Invariants 是
  「borrowed conclusions, proposal 2026-09-18-tier1-minimax-code」，即提案结论而非已验证不变量。

*证明要点（保留下来的真部分）*：`revoke()` 执行 `generation += 1` 并清 `cached`（`:171-175`）；
世代号随每次 `lease`/`status`/`unknown-op` 响应回带（`:103/:111/:113/:115`），客户端可据此识别自己持有的是哪一代。
**测试**：`credentialLease.test.js:150` 的
`revoke bumps generation and forces a fresh provider fetch`——它断的正是「世代号 +1 且强制重新取凭」，
**不断**「已发租约作废」。

**命题 003.20（fail closed + 不过边界）.** capability 校验失败直接断连；
连接数达 `maxConnections`（32）即拒；帧超过 `MAX_FRAME_BYTES = 64 KiB` 即拒。
*证明要点*：`leaseBroker.js:119` 的 `activeConnections >= maxConnections || closed → socket.destroy()`；
`leaseProtocol.js:17` 的 `MAX_FRAME_BYTES = 64 * 1024`，双路上限都查
（声明值 `:52`、缓冲值 `:72`），编码侧 `:22` 也拒；
`verifyCapability` 用 `crypto.timingSafeEqual`（`:88`）防时序侧信道；
文件头 `:7-9` 记「The refresh token / master key never crosses the process boundary; only the access
material the provider returns does」——**行号修正**：该句在 `:7-9`，原文写的 `:11-16` 是 Invariants 列表。
**测试**：`credentialLease.test.js:126` 的 `wrong capability is refused (fail-closed)`、
`:132` 的 `concurrent leases collapse into one provider call (single-flight)`、
`:54` 的 `oversized frames are rejected before buffering`、`:112` 的
`capability file is owner-only (0600) where POSIX permits it`。

**不变量 / 复杂度.** `_acquire` 为**单飞**（同 key 并发只发一次真实获取，`:80-94`）；
`refreshLeadMs = 5min` 保证过期前续租（`:32/:79`）；`minValidityMs` 拒绝过短的租约窗口（`:106-111`）。
$C_\text{conn}=32$ 是**硬计数闸**，不是令牌桶：无速率、无优先级、无公平性度量（已登记于 §13 第三档）。

**测试锚点.** `tests/services/credentialLease.test.js`（16 条）：codec 3 条（`:33/:45/:54`）、
capability 2 条（`:66/:73`）、broker 端到端 8 条（`:103/:112/:119/:126/:132/:150/:158/:169`）、
静态 key provider 2 条（`:178/:187`）、crypto 1 条（`:195`）。

**接入点.** `services/credentialLease/leaseBroker.js :: createLeaseBroker / _acquire / revoke / DEFAULTS`；
`services/credentialLease/leaseProtocol.js :: encodeFrame / createFrameDecoder / verifyCapability`。

---

## 10. 滑窗限流

**定义.** 键 $k$ 的时间戳 ZSET，窗口长 $w$，上限 $M$；Lua 原子执行
「清过期 → 判 `ZCARD < M` → 记 `now` → 否则算 `retryAfter`」（`redisRateLimiter.js:14-37`）：

$$
\mathrm{retryAfter}(k)=\min_{t\in Z(k)} t + w - \mathrm{now}\ \ (\ge 0)
$$

**降级算法定性修正**：原文称「Redis 缺席时降级为内存定窗（`:74-84`）」，代码不是定窗。
`memoryConsume`（`:66-85`）是**逐条时间戳的滑窗日志（sliding-window log）**：
`while (timestamps[0] <= now - windowMs) timestamps.shift()`（`:74-76`）逐条弹出过期记录，
判定用窗口内真实条数 `timestamps.length < maxRequests`（`:78`），
`retryAfter` 取最早一条的滑出时刻 `timestamps[0] + windowMs - now`（`:83`）。
这与 Lua 主路径同构（`ZREMRANGEBYSCORE` + `ZCARD` + `ZRANGE 0 0`，`:21/:22/:29`）。
误判的来源是模块文件头 `:5` 自己写的 "Falls back to in-memory **fixed-window** limiter"——
**文件头注释与代码不一致**，以代码为准（已登记于 §13 第二档）。

**命题 003.21（窗口计数单调性与 retryAfter 非负）（措辞修正）.** 在**同一个观测时刻**的窗口
$(now-w,\,now]$ 内，计数只增不减：ZSET 成员只被 `ZADD`（`:25`），删除只针对
$\le now-w$ 的过期成员（`:21`），即离开窗口者。$\mathrm{retryAfter}\ge0$ 且恰等于
「最早那条记录滑出窗口」的剩余时间。
*证明要点*：Lua 路径 `retryAfter = oldest[2] + windowMs - now` 后接
`if retryAfter < 0 then retryAfter = 0 end`（`:32-33`）；内存路径 `Math.max(0, retryAfterMs)`（`:84`）。
非负的结构理由是：最早成员必在 $[now-w,\,now]$ 内（更早的已被 `:21` 删除），故差值 $\ge0$，
`<0` 分支只是时钟回拨的兜底。
*意义*：客户端拿到的不是拍脑袋的秒数，而是**窗口几何**决定的确定量。

**不变量 / 复杂度.** Lua 单脚本原子 ⇒ 无 check-then-act 竞态；Redis 路径每请求 $O(\log n)$（ZSET 操作）。
内存路径 `shift()` 是 $O(n)$ 每次弹出、单次 consume 最坏 $O(M)$。

**测试锚点. 无。** 本轮 Glob `core/runtime/node/backend/**/redisRateLimiter.test.js` 零命中，
故命题 003.21 的原子性、降级同构性与 `retryAfter` 非负性**均无测试锚点**（已登记于 §13 第二档）。

**接入点.** `services/gateway/redisRateLimiter.js :: createRedisRateLimiter / SLIDING_WINDOW_LUA /
memoryConsume`。

---

## 11. 其他线性度量：token 估算与压缩率

**定义.** CJK 感知估算与压缩率：

$$
\hat t(\text{text})=\left\lceil\frac{n_\text{cjk}}{1.5}+\frac{n_\text{nonCjk}}{4}\right\rceil,
\qquad
\eta = \operatorname{round}\!\left(\left(1-\frac{L_\text{comp}}{L_\text{orig}}\right)\cdot100\right)
$$

（`tokenPricing.js:163-175`；`domain/account/tokenless/responseCompressor.js:35-79`。
`compressToolOutput` 的截断是头 `0.7×maxChars` + 尾 `0.2×maxChars`，`:93-99`。）

**命题 003.22（估算量纲一致性）.** $\hat t$ 对纯英文收敛到约 4 字符/token、对纯 CJK 收敛到约 1.5 字符/token，
且**单次取整**（不在两项分别取整后再加），故 $\hat t(\mathbf{1}_\text{en})=\lceil L/4\rceil$ 无累积偏差。
*证明要点*：`Math.ceil(cjkCount/1.5 + nonCjkLen/4)`（`:174`）的括号位置即单次取整；
`:167-170` 的 NOTE 明写「ceil of a sum is not the sum of ceils」。
`tokenPricing.test.js` 的「estimates English text at ~4 chars per token」（`:212`）
「estimates CJK text at ~1.5 chars per token」（`:217`）
「handles mixed CJK and ASCII with ceiling」（`:221`）三条分别守两个除数与取整次数。
（附注：`tokenPricing.js:159` 的 JSDoc 写「~2 chars per token for Chinese」与代码的 1.5 不一致，
是过期注释，以 `:174` 与测试为准。）

**不变量 / 复杂度（修正）.** $\hat t$ 是 $O(L)$ 单遍。
**$\eta$ 无 clamp，可为负**：`savedPercent` 是
`originalLength > 0 ? Math.round((1 - compressedLength/originalLength) * 100) : 0`（`:75-76`），
没有任何 $\mathrm{clip}$。上界 $\eta\le100$ 恒成立（$L_\text{comp}\ge0$）。下界由截断的**反向追加**决定：
截断是 `result.slice(0, maxLength) + '\n... [truncated]'`（`:65`），那串字面量长 16 个字符，故

$$
L_\text{comp}=\mathrm{maxLength}+16
\quad\Longrightarrow\quad
\eta<0\iff \mathrm{maxLength}\in(L_\text{orig}-16,\ L_\text{orig})
$$

即 $\mathrm{maxLength}$ 落在「差不到 16 个字符就要截断」的那 15 个整数值上；最坏取
$\mathrm{maxLength}=L_\text{orig}-1$ 得下界 $\eta\ge\operatorname{round}\!\big(-1500/L_\text{orig}\big)$，
故 $L_\text{orig}\ge3000$ 时 $\eta\ge0$，而 $L_\text{orig}=2999$、$\mathrm{maxLength}=2998$ 时 $\eta=-1$。
原文「$\eta\in[0,100]$ 但已经 round 过」的区间声明无代码支撑，且与 §13 已登记缺陷 4 的
「一个 0–100 的百分比」自相矛盾，已推翻。
**测试锚点（证明可为负）**：`responseCompressor.test.js:89` 的
`KNOWN-DEFECT: maxLength 接近阈值时截断反而撑长文本，savedPercent 变负`
（original 12 / maxLength 10 ⇒ compressed 26 ⇒ `savedPercent < 0`，`:93-97`）。
另有两条同族 KNOWN-DEFECT：`:80` 的 `stats.compressed 计的是未 trim 的结果` 与
`:70` 的 `对真值非字符串把入参原样塞回 text`。

**测试锚点.** `src/services/domain/account/tokenless/responseCompressor.test.js`（15 条，含 5 条 KNOWN-DEFECT）。

**接入点.** `services/tokenPricing.js :: estimateTokens`；
`services/domain/account/tokenless/responseCompressor.js :: compressResponse / compressToolOutput`；
`services/domain/account/tokenless/index.js :: tokenlessPlugin / getStats`（网关插件，`priority: 900`，`:25`）。

---

## 12. 与 CB-SSP 统一目标 $J$ 的关系（修正）

$J$ 沿用 `[DESIGN-ARCH-002]` §1 的定义
$g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_{\$}\Delta_{\$}+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}$。
本域在该标量上的角色分工如下（每一行都标注了量纲与载体，凡量纲不衔接的已显式改名或改写）：

| 本域局部度量 | 在 $J$ 中的角色 | 载体 |
|---|---|---|
| $\Delta_{\$}=c_k\in$ CNY | **$J$ 的分量**（$\lambda_{\$}\Delta_{\$}$）的**记账值** | `calculateCost().costCNY`（`tokenPricing.js:93`）/ `computeCost().billedCny`（`pricingService.js:154`）；入账点 `customerQuotaEnforcer.js:337` |
| $\Delta\text{tok}=i+o$ | **$J$ 的分量**（$\lambda_\text{tok}\Delta\text{tok}$） | `recordUsage` 的 token 计数（`:336`） |
| $\Delta t$（退避/等待/限流 `retryAfter`）| **$J$ 的分量**（$\lambda_\text{time}\Delta t$）的物理来源 | `retryWithBackoff.delayMs`（`:117`）、`SLIDING_WINDOW_LUA` 的 retryAfter（`:32`） |
| $\mathrm{Risk}$（互斥违约、双租约、凭据越界）| **$J$ 的分量**（$\lambda_\text{risk}$）——但本域**不产出该分量的观测值**，只把它实现成硬拒绝 | `accountPool` CAS（`:1054-1066`）、`leaseBroker` fail closed（`:119`） |
| $\hat c_a=p^\text{in}_a+p^\text{out}_a$，USD/1M-token 单价之和 | **排序代理，不是 $\lambda_{\$}\Delta_{\$}$ 分量的取值来源**（修正） | `autoModelRouting.js:385-390` 的 `priceOf` |
| $\hat c_a=\bot$（价格不可判定）| **排序层面的退出条件**（使成本项不参与该次排序），不是 $J$ 分量的取值约束 | `priceCoverage.allUsable`（`modelPricing.js:202`）/ `routingMode.lambdaFor`（`:234-235`） |
| 月预算余额 $B_{\$}$ | **拒绝判据**（违反即 429 `budget`/`arrears`），不是可行性域 | `checkQuota` 的 `budget`/`arrears` 分支（`:470-489`） |
| 账号池容量 $K_\text{acc}$ | **拒绝判据**（全租即抛错/阻塞丢失），不是可行性域 | `accountPool.js:1043-1045`/`:1074-1076` |
| 凭据连接数 $C_\text{conn}=32$ | **硬计数闸**（独立于 $K_\text{acc}$ 的另一个容量） | `leaseBroker.js:33`/`:119` |
| 月预算耗尽后的拒止 | **终势 $\Phi$ 的雏形**：不可达/不可继续状态的势 | `buildRejection` 的 429/503 判决（`:493`） |

**$\hat c_a$ 与 $c(i,o)$ 的量纲关系（新增，修正原文的统一性论断）.**
`priceOf` 返回 `p.price.input + p.price.output`（`autoModelRouting.js:389`），即
**USD/1M-token 的单价之和**：没有乘 $\rho=7.25$、没有除 $10^6$、没有乘本次的 $i,o$。
代码注释（`:388`）说明这是「无法预知 token 时按 1:1 折中」。把它写成数学模型即

$$
\hat c_a \;=\; p^\text{in}_a+p^\text{out}_a
\;=\; c_a(1,1)\cdot\frac{10^{6}}{\rho}
\qquad\big(c_a(1,1)=\tfrac{p^\text{in}_a+p^\text{out}_a}{10^{6}}\rho\ \text{元}\big)
$$

所以 $\hat c_a$ 是 $c_a(1,1)$ 经正仿射映射的像，**但它不是一次真实请求的成本**，
量纲也不是 CNY，因此**不可能是 $\lambda_{\$}\Delta_{\$}$ 分量的取值来源**（原文 §0/§12 的统一性论断在量纲上为假）。
它仍然可用，理由是打分只使用批内 min-max 归一化值
$\big(1-(\hat c_a-c_{\min})/(c_{\max}-c_{\min})\big)$（`autoModelSelect.js:344`），
这是批内的**次序统计量**，对 $\hat c_a$ 的正仿射变换不变 ⇒ USD/1M 与 CNY 的单位差不改变 $\arg\max$。
代价是：该代理假设了固定的 $1:1$ input:output token 配比，这个假设在原文的数学模型里完全没出现，此处补上。

三点必须说清，否则容易把本域误读成「另一套指标体系」：

1. **本域不产生新的目标维度。** 四个分层没有一个在优化 $J$ 之外的量：第①层是 $\lambda_{\$}$、
   $\lambda_\text{tok}$ 分量的记账，第②层决定成本项能否参与**排序**（不决定它能否参与 $J$），
   第③层是 $J$ 的在线累计（regret 是累计量不是单步量，且只在一个受限 regime 内被统计验证），
   第④层是 $\lambda_\text{time}$ 与 $\lambda_\text{risk}$ 的物理来源（其中 $\lambda_\text{risk}$ 只有拒绝没有观测）。
2. **判据与分量是两类东西。** $B_{\$}$、$K_\text{acc}$、$C_\text{conn}$ 是硬闸（违反即 429/503/拒连/抛错），
   不进 $g$ 的加权和；把预算写成「$\lambda_{\$}$ 很大」会混淆「贵」与「不许」。
   原文把它们称作「$J$ 的约束面」言过其实：本域没有规划器，也就没有可行性域。
3. **$\Phi$ 在此域只是雏形。** CB-SSP 的 $\Phi(s_T)$ 是终态的验收势；
   本域只有「月预算耗尽 → 拒止」这一条**瞬时**判决，没有跨月的终态势函数
   （月度归零使每个月都是新的一段，见命题 003.2 与 §13 台账）。

---

## 13. 未建模项与缺口台账

### 第一档：已实现且有性质证明（本文命题覆盖，测试锚点逐一核实）

| 性质 | 命题 | 测试锚点 |
|---|---|---|
| 0=无限制 / 负值 warn 后无限制 | 003.3 | `customerQuotaEnforcer.test.js:80`「customer without quota (all zeros) is unlimited」、`:232`「negative quota values warn…」 |
| 分格量化比较（条件性误差稳定） | 003.4 | `customerQuotaEnforcer.test.js:218`「budget compare is float-safe (integer fen), not raw float >=」 |
| 不可读 $\ne$ 豁免 | 003.6 | `:269`「unreadable (corrupt) store is refused…」 |
| fail closed 默认 / fail open 显式 | 003.7 | `:291`「internal error fails CLOSED…」、`:313`「KHY_QUOTA_FAIL_OPEN=true…」 |
| 单写者 + 双平面 merge | 003.8 | `:200`「usage merges across planes…」 |
| 月归零 | 003.2 | `:153`「month rollover: last month exhausted, new month starts from zero」 |
| 线性泛函无 clamp / 无编造单价 | 003.1 | `tokenPricing.test.js:85`「negative tokens propagate…」、`:90`「non-numeric tokens propagate NaN」、`:116`/`:124` 两条 DEFECT MUST NOT RECUR |
| CJK/英文除数与单次取整 | 003.22 | `tokenPricing.test.js:212`/`:217`/`:221` |
| 成本项可整体退出（条件性） | 003.9 | `autoModelSelect.test.js:109`（λ=null）、`:276`（池内含 unknown）、`:296`（全池有价） |
| 绝不双租约 | 003.17 | `accountPool.cas.test.js:79/:105/:119` ×3 |
| fail closed + 帧/连接上界 + 单飞 | 003.20 | `credentialLease.test.js:126`/`:132`/`:54`/`:112` |
| revoke 强制重新取凭 | 003.19（真部分） | `credentialLease.test.js:150`「revoke bumps generation and forces a fresh provider fetch」 |
| 未拉臂 $+\infty$ / 冷却乘性折入 | §5 不变量 | `ucbRouter.test.js:99`「an unpulled arm outranks any pulled arm」、`:108`「a cooling arm is damped below an identical non-cooling arm」 |
| regret 在标准 regime 内次线性（统计） | 003.13（受限） | `ucbRouter.test.js:179`「regret-per-round shrinks as T grows and the best arm dominates」 |

### 第二档：已实现但性质未证明（代码在，数学缺一环）

| 缺口 | 现状 | 缺什么 |
|---|---|---|
| 带约束盒式优化问题 | 无载体 | **无策略空间、无状态转移模型、无求解器**；gateway 只有逐次阈值判决 + 排序 + 有界 CAS。$\pi^{*},s_t,a_t,T,\Phi$ 在 `services/` 与 `ai-backend/` 下零载体。$R(T)=O(\ln T)$ 是学习算法的渐近性质不是可行性约束；$\tau_B$ 是随机变量不是约束；$\Phi$ 被 §12 第 3 点自认只是雏形。原文 §0 盒式问题已整体撤下 |
| $\tau_B$ 的分布 | `checkQuota` 逐次检验（`:470-489`） | 无预测、无预留、无对 $\tau_B$ 的估计；闸门是纯反应式 |
| 世代租约集合 $\mathcal L_g$ 与「撤销完全性」 | broker 无租约簿（`leaseBroker.js:70-74`），服务端不校验世代（`:105-114`） | 集合量无载体 ⇒ 命题不可伪证；撤销完全性依赖客户端自愿丢弃旧世代 token，既不充分也非必要，「充要」为假；且 `generation` 重启归 1（`:70`） |
| UCB1 的 $O(\ln T)$ 在本实现上 | 选择律已实装，测试在标准 regime 内统计成立 | 三处偏离（$N$ 是 eligibility 子集 `:218` + `aiGatewayRoutingMethods.js:716/:727`；探索项乘 $(1-\mathrm{damp})$ `:197`；`seedPrior` 伪计数 `:162-164`）使外部界不可移植；本仓未做默认路径上的 regret 测量 |
| P2C 的 $\Theta(\ln\ln n)$ | `accountSelector.selectPowerOfTwo` 实现选择律 | (a) 重抽样联合律非乘积（`accountSelector.js:91-95`），ABKU 前提不满足；(b) 最大负载界未被任何测试或测量触及 |
| 退避的分布律 | `retryWithBackoff.js:107-117` | 无任何关于抖动分布/双端裁剪的测试（`retryWithBackoff.test.js` 全部用例 `jitter:0` + `minDelayMs:1/maxDelayMs:5`）；混合律、两端点质量、$\mathbb{E}[D_n]\ne b_n$ 均无测试锚点 |
| 负余额（arrears）路径 | `customerQuotaEnforcer.js:470-478` + `:495-507` | **零测试覆盖**：15 条测试中唯一负配额用例（`:232`）只设 `monthlyRequests/monthlyTokens`，从未设 `monthlyBudgetCny` 为负 |
| 归一化退化保护（span $\le0$） | `autoModelSelect.js:342` 的 `span <= 0 ? fit : …` | 代码分支在，但 `autoModelSelect.test.js` 全文 grep `span` **0 命中**；`:276` 的用例虽让 `priceOf` 恒返 1（span 将为 0），但该条 `lambda` 为 null、`useCost` 为假，走不到 `:342`。无测试锚点 |
| fen 判定的判别性用例 | `customerQuotaEnforcer.test.js:218` | 该用例（`0.1+0.2` vs `0.3`）在 raw float compare 下同样翻盘，未构造出 raw 与 fen 判定相异的输入；翻转门槛 $\operatorname{dist}(100\hat S,\mathbb{Z}+\tfrac12)$ 可任意小这件事无用例 |
| `insufficient_data` 判决 | `cacheEconomyStore.js:168` | `cacheEconomyStore.test.js` 8 条无一覆盖 $n<N_{\min}$ 路径 |
| 滑窗限流原子性与降级同构性 | `SLIDING_WINDOW_LUA` + `memoryConsume` | Glob `**/redisRateLimiter.test.js` 零命中；且文件头 `:5` 自称降级为 "fixed-window" 与代码（滑窗日志，`:74-84`）不符，属注释漂移 |
| 缓存经济的期望节省 | `_hitRate` 已算出（`:178-180`） | 无「期望节省 $=h\times(\text{全价}-\text{cache读价})\times\text{前缀token}$」闭环；verdict 从不参与金额 |
| $\lambda$ 的标定 | `routingMode.lambdaFor` 的公式已实装 | **标定程序未接线**：`backend-config/models/routing-modes.json:20-22` 明写「lambda 一律 null 直到完成标定。价格表当前覆盖率实测 5/15…成本项依 §5.4 恒退出」；`:42`(auto)/`:70`(perf)/`:83`(economy) 三档 `lambda: null`，`:56`(extreme) 为 `0`。**「恒退出」需加前提**：`extreme` 档 `lambda:0` 是有限数且 $\in[0,1]$，`routingMode.js:234/:243` 返回 `0`（不是 null），`autoModelSelect.js:317` 的 `useCost` 为真 ⇒ 走连续打分路径、每条结果附 `score` 字段（`:352`）并激活 margin（`autoModelRouting.js:410-413`）。$\lambda=0$ 在数值上等于 fit，但走的不是「退出」分支。「恒退出」只在 `allUsable=false` 时成立 |
| 模型级价格覆盖 | `backend-config/models/pricing.json:33` 的 `"models": {}` 为**空**（本轮已核实行号） | 无任何精确模型条目，全部走 `families` 正则或 provider 粗价 ⇒ 命题 003.2 的 $\tilde p$ 当前**无任何条目可达**；且 `pricing.json` 的 `unit` 是 USD/1M（`:31`）而 `ai-backend` 的覆盖表是 CNY/1M（`pricingService.js:143`），同名不同单位 |
| `spent = max(costCny, billedCny)` | `customerQuotaEnforcer.js:465` | 双平面花费取**逐点最大**而非求和：$\hat S_n=\max(S_n^\text{gw},S_n^\text{be}_n)$ 是真值的下界；该合并语义无任何测试或文档显式论证过其正确性 |

### 第三档：仅是提案（不得当作事实）

| 提案 | 出处 | 现状 |
|---|---|---|
| 带预算约束的在线资源分配优化问题（$\pi^{*}=\arg\min_\pi\mathbb{E}[\sum g+\Phi]$ s.t. 四条约束） | 本文 §0 原文 | **无载体**：无策略空间/转移模型/求解器；四条「约束」中 $R(T)=O(\ln T)$ 是渐近性质、$\tau_B$ 是随机变量、$\Phi$ 是雏形、$B$/$K$/$C$ 是逐请求拒绝判词。已作为装饰性公式撤下并留名于此 |
| cost-aware bandit（臂回报加 $-\gamma\hat c_a$）| `ucbRouter.js` 的 reward 形式化（`:9-11`/`:96-101`） | **未实现**；`outcomeReward` 只含成功率与速度。注意：该文件头**没有**「只用于 adapter 默认序，不含成本项」这句话（grep `成本\|cost` 0 命中），原文该引文系伪造，事实本身为真但锚点不存在 |
| P2C 最大负载界的证明/测量 | Azar–Broder–Karlin–Upfal (1999) | **外部引理，且前提不满足**（重抽样非 i.i.d.）；本实现只保证选择律本身 |
| $\lambda$ 反解标定程序（先定 `strongShare` 目标占比，扫 $\lambda\in\{0,0.05,\dots,1.0\}$）| `[DESIGN-ARCH-190]`/185 §5.6 | **提案**；`routing-modes.json:25-28` 明写 `strongShare` 「仍然**不分流**：λ 反解没接线」 |
| `billing` 服务目录 | 任务单列出的服务目录 | **不存在**：`services/` 与 `domain/` 下实测 0 个匹配。计费被拆成 `customerQuotaEnforcer`（准入+计量）+ `tokenUsageService`（壳）+ `ai-backend/pricingService`（另一平面 `groupRatio` 计价）+ `paymentGatewayService`（只有 `mock` 的收款骨架，`SUPPORTED_PROVIDERS = new Set(['mock'])` 在 `gateway/paymentGatewayService.js:18`，已核实） |
| 缓存命中率 $(1-p)$ 几何分布与期望节省 | 任务单假设 | `services/caching/index.js` **零支撑**：无命中率统计（`stats()` 只数键个数，`:157-158`）、无淘汰策略（`_memoryCache` 是无界 `Map`，磁盘侧只能整目录 `clear`，`:151-154`）、TTL 是魔法数（内存 `300000` `:48`/`:133`、磁盘 `ttlMs*2` `:136`）、不接任何计费路径 |
| 凭据租约的节流数学 | — | $C_\text{conn}=32$ 是**硬计数闸**，不是令牌桶；无速率、无优先级、无公平性度量 |
| 「换模型是否等价于换 cache 命名空间」（`switchPenalty`）| `[DESIGN-ARCH-190]` §5.4 / §14-D5 | 明确记为**未实测**，本轮亦未实测 |

### 已修复（原被登记为缺陷，实测已修，勿再误登记）

1. **`adjustCustomerQuota` 的并发丢更新**：`gateway/customerRegistry.js:520` 整体包在
   `withStoreLock(() => { for (attempt = 1..QUOTA_CAS_MAX_ATTEMPTS) { loadStore() → 改 quota →
   saveStore(store, store.version) } })` 里（`:520-569`），`:553` 的 `saveStore(store, store.version)`
   走 compare-and-swap，失败即重读重试；`:511-518` 的自述注释明写该竞争**已被修掉**
   （「used to race: both read the same balance, both wrote, and the second silently erased the first
   one's credit」）。全仓 grep `function adjustCustomerQuota` 只有这一处定义，
   原文描述的「无条件覆盖路径 + `compare` 省略即走该路径」在该函数中不存在。
   原文 §13「已登记缺陷」#2 据此撤销。

### 已登记缺陷（属 ARCH-190 台账，非本文建模范围，列出以防误读为已修）

1. **同一调用在两条数据平面上算出不同的钱**：`customerQuotaEnforcer.js:642` 取的是
   `result.provider || adapterKey`（**provider 名**）交给 `calculateCost`，
   而 `pricingService` 支持 model 级覆盖与 `groupRatio` ⇒ 本次调用在 gateway 平面落进 provider 粗价表。
   这是命题 003.1 中 $p$ 与 $\tilde p$ 在两个平面上取值不同的直接代码位置。
2. **限流按 token 维度、配额按 customer 维度**：客户多签 managed token 可把 RPM/TPM 额度乘以 $N$。
3. **per-user relay 旁路永不计费**：`ai-backend/src/services/gateway/dataPlaneEnforcer.js:146` 一旦
   `relay.baseUrl` 成立即 return，不走限流不走配额；而 `settleOutbound` 的计费分支写死
   `ctx.source === 'customer'`（`:413`）。
4. **tokenless 统计量纲错误（措辞修正）**：`domain/account/tokenless/index.js:38/:65` 把
   `stats.savedPercent`（一个**百分比**）累加进 `schemaTokensSaved` / `responseTokensSaved`，
   跨请求求和百分比在量纲上无意义。三点须说全：`savedPercent` 已被 `Math.round` 过（`responseCompressor.js:76`）、
   **无 clamp 可为负**（`responseCompressor.test.js:89` 的 KNOWN-DEFECT 断言 `savedPercent < 0`）、
   且 `stats.compressed` 计的是 trim 前的长度（同测试 `:80`）——原文「一个 0–100 的百分比」的区间表述不成立。
5. **收款层是骨架**：`SUPPORTED_PROVIDERS` 只有 `'mock'`（`gateway/paymentGatewayService.js:18`）；
   非 production 环境 webhook 零校验可被任意刷额度。
6. **文档编号引文漂移**：`cacheEconomyStore.js` 文件头标注 `(DESIGN-ARCH-047)`（`:4`），
   但 ARCH-047 实为「轨迹溯源标准」，全文 grep 缓存/计费 0 命中；真正的上位文档是 ARCH-190。
7. **`leaseBroker` 文件头把提案结论当不变量**：`:11-16` 的「Invariants」列表自述
   `generation` 单调即「revoke() invalidates every lease the host has issued」，
   而同文件 `:70-74`/`:105-114`/`:171-175` 显示 broker 无租约簿、服务端不校验世代；
   该列表前缀明写「borrowed conclusions, proposal 2026-09-18-tier1-minimax-code」。
   读代码者会把提案当既有行为（与 `routing-modes.json:25-29` 对 `strongShare` 的告诫同型）。
