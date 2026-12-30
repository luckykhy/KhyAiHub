<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-014 | 阶段: 设计 -->

# 自维持基础设施与守护进程 — 数学建模与实现映射（落地规格）

> 本文讲「系统现在是什么数学对象、每个构件满足什么性质、哪条测试证明哪条性质、性质对应哪段代码」，
> 不讲动机、不复述背景。统一目标 $J$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。
>
> **路径约定**：代码锚点以 `core/runtime/node/backend/src/` 为根（下文书名省略此前缀）；
> 测试锚点以 `core/runtime/node/backend/` 或 `core/scripts/` 为根，逐条写明。
> **实测声明**：本文所有测试条数均为本回合逐文件 `Select-String "^\s*(test|it)\("` 计数得出，
> 未运行任何测试（runner 是 node:test 还是 jest 未逐条确认），未确认当前全绿。
> 凡代码里不存在的量，一律不进公式，进 §14 缺口台账。
>
> **本回合（对抗复核后）修订**：命题 014.2（方差断言拆分）、014.11(a)（单事件减量上界）、
> 014.12 与 G-10（截断哈希 48-bit 而非 96-bit）、014.14（序理想 + 参照物是冻结 `DEFAULTS`
> 而非上一版计划，跨迭代单调性移 §14 P-13）、014.17（第四段 if 行号 216→217）、
> 014.19（`stallCount` 在 `advanced` 复位，终止界改正）、014.33（`goalEndurance` 行号订正）、
> 014.34（复杂度记号良构化）、§13.3（删 $\kappa_1/\kappa_2$ 与探针同势，移 §14 P-12）、
> §0 LaTeX 多余花括号、§14 G-6 五条测试路径、§2 `baseSelfCheckService` 锚点。
> 每条被复核抓出的缺陷都在正文显式标注「旧文档写 X，已改为 Y」，不静默消失。

---

## 0. 一页纸总览

本域在数学上是**一台机器的可靠性过程**（三值探测 → 指数退避修复 → 吸收态放弃）
**加上在其上跑的一个有界自驱搜索**（$[0,1]$ 上的动量游走 + 全预序停止规则），
外加一族把两者同时箍住的**有界性约束**（轮次、墙钟、条目、深度、缓冲、冷却）。

$$
\boxed{\;
\pi^\*=\arg\max_{\pi\in\Pi}\;A(\pi)=\frac{\mathbb{E}[\mathrm{MTBF}]}{\mathbb{E}[\mathrm{MTBF}]+\mathbb{E}[\mathrm{MTTR}(\pi)]},
\qquad
\mathrm{MTTR}(\pi)=T_{\text{detect}}(\pi)+T_{\text{repair}}(\pi)
\;}
$$
$$
\text{s.t.}\quad
\sum_{k}\mathbf{1}[\text{attempt}_k]\le R_{\max},\quad
|\text{removed}|\le N_{\text{cap}},\quad
|\text{Impact}(x)|\ \text{已评估},\quad
\mathrm{Lv}(\pi)\le L_1,\quad
\tau_{\text{stop}}<\infty
$$

> **诚实声明**：$A(\pi)$、$\mathrm{MTBF}$、$\mathrm{MTTR}$ 在本域代码里**一处都不存在**——
> 没有任何模块把事件流聚合成 `uptime`/`MTBF`/`MTTR`/`A`。上式是**建模提案**（§14 P-1），
> 不是现存实现；现存实现只提供它的两个可测分量 $T_{\text{detect}}$ 与 $T_{\text{repair}}$（§2）。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试（本回合实测条数） |
|---|---|---|---|---|
| 看门狗 | 三值观测的可靠性过程 + 退避吸收态机 | 检测延迟 $\le nT+\tau_p$；修复延迟**退避梯分量**确定性；放弃后永不重启 | `services/watchdogService.js` | `tests/services/watchdogService.test.js` (6) |
| 重试退避 | 全抖动指数退避 + 轮次投影 | 抖动无偏；MTTR 确定性封顶；轮次不可 env 抬高 | `services/retryWithBackoff.js` / `constants/retryBudget.js` | `tests/services/retryWithBackoff.test.js` (23) + `tests/constants/retryBudget.test.js` (9) + `tests/services/retryRoundCap.test.js` (18) |
| 惯性动量 | $[0,1]$ 上带吸收下界的受控随机游走 | 4 位小数量化消浮点漂移；首达时；状态空间有限 | `services/inertia/momentum.js` | `tests/inertia/momentum.test.js` (18) |
| 停机规则 | 七类停机的全预序（链式早退） | 单值性：治理类先于资源类，越权不被「预算还够」掩盖 | `services/inertia/momentum.js` | 同上 (18) |
| 惯性单校验 | 对冻结 `DEFAULTS` 的固定序理想（下闭集） | 预算只许收紧；decay 只许「更容易停」；**参照物不是上一版计划** | `services/inertia/planSchema.js` | `tests/inertia/planSchema.test.js` (15) |
| 惯性运行器 | 单实例租约 + 不可变指纹 | 租约互斥；`planHash` 绑定落盘正文；探针 120s | `services/inertia/inertialRunService.js` | `tests/inertia/inertialRunService.test.js` (14) |
| 还原收敛 | 有限未决集上的 Lyapunov 函数 | 倒退最优先；**连续**零导数达 `STALL_LIMIT` 步即升级（推进即复位计数，见 014.19） | `services/domain/backup/restore/restoreConvergenceVerifier.js` | `core/scripts/tests/restoreConvergenceVerifier.test.js` (20) |
| 依赖影响 | 反向图传递闭包（BFS + depth） | $|\mathrm{Impact}|\le|V|$；`hasDownstream` ⟺ 闭包非空 | `services/domain/maintenance/selfSustainingInfra/dependencyImpactScanner.js` | `tests/services/selfSustainingInfra/selfSustainingInfra.test.js` (20) |
| 演进级 | $L_0\sqsubset L_1\sqsubset L_2$ 的格 | `escalate` = join；L2 强制降级为 L0（幂等收缩） | `services/domain/maintenance/evoEngine/evoLevels.js` | `src/services/domain/maintenance/evoEngine/evoLevels.test.js` (24) |
| 进化账本 | 防篡改哈希链 | $h_i=\mathrm{sha256}(\text{seq}\|\text{kind}\|\text{prevHash}\|\text{payload}\|\text{at})$；断链可检测 | `services/domain/maintenance/evoEngine/evoLedger.js` | `src/services/domain/maintenance/evoEngine/evoLedger.test.js` (26) |
| 备份分层 | 二级格 + 冷导出时间窗补集 | `full` 吸收一切；不可判定时间戳一律收录 | `services/domain/backup/backup/backupAssetPlan.js` | `tests/backupAssetPlan.test.js` (22) |
| SQLite 出境 | 单读事务一致性 | 唯一原语 `VACUUM INTO`；撕裂副本结构上不可能 | `services/domain/backup/backup/sqliteHotCopy.js` | `tests/sqliteHotCopy.test.js` (22) + `tests/backupNoRawDbCopy.test.js` (11) |
| 唤醒节流 | 速率上限（最小间隔 + 洪水窗） | 稳态唤醒 $\le n_f/W$；缓冲容量 $=n_f+1$ | `services/heartbeatCooldown.js` | `tests/services/heartbeatCooldown.test.js` (17) |
| 主动监听 | 环形缓冲 + 滑窗计数 | 内存上界 200；同 code $\ge5$ 才预警（零误报） | `services/bugSentinel.js` | `tests/services/bugSentinel.test.js` (15) |
| 自愈升级 | 三级梯 + 按组件冷却 | 每组件 $\le1$ 次/24h；fail-soft 不抛回调用方 | `services/healEscalationService.js` | `tests/services/healEscalationService.test.js` (19) |
| 孤儿清扫 | 有界 DFS + 安全谓词 | 只删 `~` 前缀目录；上限 50000；三不 | `services/domain/maintenance/orphanSweep/orphanSweep.js` | `tests/services/orphanSweep.test.js` (11) + colocated `src/services/domain/maintenance/orphanSweep/orphanSweep.test.js` (11) |
| 部署台账 | 三值进程对账 | ESRCH=死 / EPERM=活；幂等；损坏不致归零 | `services/domain/deploy/deploy/deployLedger.js` | `tests/deploy.ledger.test.js` (7) |
| 级联预算 | 分支过程总规模截断 | 总尝试 $\le48$ clamp $[4,500]$；显式 off → $\infty$ | `services/gateway/_gatewayHardDeadline.js` | `tests/services/gatewayHardDeadline.test.js` (13) |

**统一性论断**：本域**没有**一个统一标量目标函数——这是它与 CB-SSP 的本质差别。
它有的是一族共享的**有界性约束**（轮次、墙钟、条目、深度、缓冲、冷却）加**两个吸收边界**
（看门狗 `_abandonedAt`、动量 `stopBelow`）。这些约束不是 $J$ 的加项，而是 $J$ 的可行集投影
$\Pi_{\mathcal C}$（旧文档此处写成 `$\Pi_{\mathcal C}}$`，多一个右花括号，KaTeX/MathJax 会以
extra close brace 报错、整式不渲染；本回合已删）；
本域真正折进 $J$ 的只有时间、金钱、风险、不可逆四类局部度量，而它的终势 $\Phi$ **只在还原侧**
有代码载体（`_isFullyRestored`，§13.3）——惯性侧的终态判据是 completion 探针退出码，
与 $\Phi$ **不同构**（§14 P-12）。详见 §13。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体（代码里的真实名字） |
|---|---|---|
| $X_t\in\{0,1,\bot\}$ | 被观测对象状态位：活 / 死 / 未绑定 | `watchdogService.js` `_checkHealth` 返回 `true`/`false`/`null` |
| $T$ | 探测周期 | `DEFAULT_INTERVAL_MS=10000`，经 `_normalizeInterval` clamp `[MIN_INTERVAL_MS=5000, MAX_INTERVAL_MS=300000]` |
| $n$ | 连续失败阈值 | `HEARTBEAT_FAILURE_THRESHOLD=3` |
| $b_k$ | 第 $k$ 次重启退避 | `_currentBackoffMs`，$b_0=$`INITIAL_BACKOFF_MS=5000`，$b_{k+1}=\min(b_k\cdot$`BACKOFF_MULTIPLIER=2`, `MAX_BACKOFF_MS=60000`)` |
| $K$ | 重启尝试上限 | `MAX_RESTART_ATTEMPTS=5`，达限写 `_abandonedAt` |
| $R$ | 重试轮次 | `constants/retryBudget.js` `clampRetryRounds`，$\le$`MAX_RETRY_ROUNDS=10` |
| $\Delta_\min,\Delta_\max,j$ | 退避下界/上界/抖动率 | `DEFAULT_MIN_DELAY=300`、`DEFAULT_MAX_DELAY=30000`、`DEFAULT_JITTER=1.0` |
| $m_t$ | 动量 | `services/inertia/momentum.js` `nextMomentum`，起点 `MOMENTUM_START=1.0` |
| $\delta_e$ | 事件 $e$ 的动量增量 | `DEFAULTS.decay`：`noProgressPenalty=0.15`/`repeatPenalty=0.25`/`denyPenalty=0.3`/`errorPenalty=0.4`/`progressRestore=0.2` |
| $m^\*$ | 动量下停边界 | `DEFAULTS.decay.stopBelow=0.2` |
| $B$ | 资源预算五元组 | `DEFAULTS.budget`：`maxTurns=40`/`maxCostCny=5`/`maxWallMs=600000`/`maxIdleMs=90000`/`maxDenies=3` |
| $\ell$ | 租约时长 | `DEFAULTS.leaseMs=900000`，`inertialRunService.js:271` 落 `lease.json` |
| $U_t$ | 还原未决键集合 | `restoreConvergenceVerifier.js` `_unresolvedKeys(snapshot)`，键形 `restore:<id>`/`integrity:<id>`/`hydration:<id>` |
| $q$ | 停滞上限 | `STALL_LIMIT=2` |
| $G=(V,E)$ | 项目内依赖图 | `dependencyImpactScanner.js` `buildGraph`；`REQUIRE_RE`/`IMPORT_RE` 只解析相对引用 |
| $\rho$ | 演进严格度秩 | `evoLevels.js` `RANK={L0:0,L1:1,L2:2}` |
| $S,W,n_f$ | 唤醒最小间隔 / 洪水窗 / 洪水阈值 | `heartbeatCooldown.js` `DEFAULT_MIN_WAKE_SPACING_MS=30000`/`DEFAULT_FLOOD_WINDOW_MS=60000`/`DEFAULT_FLOOD_THRESHOLD=5` |
| $W_b,\theta_b$ | 主动监听滑窗 / 阈值 | `bugSentinel.js` `DEFAULT_WINDOW_MS=60000`/`DEFAULT_THRESHOLD=5` |
| $N_\text{cap}$ | 孤儿清扫删除上限 | `orphanSweep.js` `DEFAULT_MAX_SWEEP=50000` |
| $C_\text{cap}$ | 级联总尝试上限 | `_gatewayHardDeadline.js` `resolveMaxTotalAttempts`，默认 48 |
| $\Delta t_\text{cool}$ | 自愈升级冷却 | `healEscalationService.js` `_cooldownMs`，默认 `DEFAULT_COOLDOWN_HOURS=24` |
| $\Phi$ | 终端势（**仅还原侧**） | $\Phi(s)=\vert U(s)\vert+\mathbf{1}[\neg(\texttt{ready}\wedge\texttt{intact}\wedge\texttt{healthy})]$，代码载体 `restoreConvergenceVerifier.js` `_isFullyRestored`；惯性侧终态判据是 `inertialRunService.js` `_defaultProbe` 退出码，**与 $\Phi$ 不同构**（§13.3 / §14 P-12） |

---

## 2. 可靠性过程：看门狗三时钟与可用性分解

**定义（可靠性过程）.** 看门狗是一个三值观测的离散时间链，状态 $\sigma_t=(f_t,r_t,a_t)$：
$f$ = 连续失败计数，$r$ = 退避档位，$a\in\{0,1\}$ = 放弃标志。探测时钟周期 $T$，
连续失败阈值 $n$。检测延迟与修复延迟分解为

$$
T_{\text{detect}}\le nT+\tau_p,\qquad
T_{\text{repair}}=\underbrace{\sum_{j=1}^{K-1}\min\!\big(B_0\,2^{\,j-1},\,B_{\max}\big)}_{\text{退避梯：确定性}}
+\underbrace{\sum_{j=1}^{K}\tau_j}_{\text{重启耗时：未建模}}
$$

其中 $\tau_p,\tau_j$ 为单次探测/重启耗时（代码未设常量，故只以上界形式出现）。

**命题 014.1（检测延迟上界）.** $T_{\text{detect}}\le nT+\tau_p$。
*证明要点*：失败计数只在探测返回 `false` 的 tick 上自增，tick 间距 $\ge T$；第 $n$ 次连续失败
必在前 $n$ 个 tick 内出现，此时 `_consecutiveFailures >= HEARTBEAT_FAILURE_THRESHOLD` 即触发
`_attemptRestart`（`watchdogService.js:304-309`）。默认档 $=3\times10\,\text{s}+\tau_p=30\,\text{s}+\tau_p$。
**测试锚点**：`tests/services/watchdogService.test.js` `'should normalize interval within bounds'`
断言 `_normalizeInterval` 的 clamp $[5000,300000]$；`'should export constants'` 锁定常量面。

**命题 014.2（修复延迟：确定性分量与随机分量必须分开断言）.**

(a) **退避梯分量是常数序列之和**：
$$\mathrm{Var}\!\left(\sum_{j=1}^{K-1}\min(B_0\,2^{j-1},B_{\max})\right)=0,$$
默认档
$$\sum_{j=1}^{4}\min(5000\cdot2^{j-1},60000)=5000+10000+20000+40000=70\,\text{s}$$

(b) **总 $T_{\text{repair}}$ 的方差不等于 0，且不可由代码算出**：$\sum_j\tau_j$ 里的 $\tau_j$
代码里没有常量，且单次重启是否成功是随机的（成功即提前收尾、失败才继续爬梯）
⇒ $T_{\text{repair}}$ 是随机变量，$\mathrm{Var}(T_{\text{repair}})$ 既非 0 也无代码载体。

> **旧文档订正**：014.2 原写「$T_{\text{repair}}$ 是常数序列之和，$\mathrm{Var}(T_{\text{repair}})=0$」。
> 同节自己已声明 $\tau_j$ 是未建模量，把含 $\tau_j$ 的整个等式加上零方差断言不成立；
> 本回合拆成 (a)(b) 两条，零方差只留给退避梯。另需注意退避窗由
> 「`timeSinceLastRestart < _currentBackoffMs` 即跳过本次尝试」（`:130-136`）执行，
> 故 $70\,\text{s}$ 是退避等待的确定性下界，真实墙钟还叠加探测周期 $T$ 与 $\tau_j$。

*证明要点*：$b_k$ 由 `_currentBackoffMs` 的确定性递推给出，每次重启失败才前进一步
（`:206`），$K=5$ 次尝试之间恰有 $K-1=4$ 段等待。
**注意**：`watchdogService.js` 头部注释写「5s → 10s → 20s → max 60s」，与代码实际序列
（5000/10000/20000/**40000**/60000）不一致，漏了 40s 一档——文档漂移，记 §14 G-4。
**测试锚点**：无对应断言（见 §14 G-3）。

**命题 014.3（放弃是吸收态）.** $a=1$ 后 `_tick` 的两条早退保证不再发生重启：
`if (_abandonedAt && healthy)` → 恢复监控并复位全部计数器；`if (_abandonedAt)` → 只观测、绝不重启
（`:265-297`）。⇒ 状态机的重启转移在 $a=1$ 后被切断，唯一出路是探测重新变健康
（自愈回 $a=0$，`_consecutiveFailures/_consecutiveRestartFailures/_currentBackoffMs` 全部归零）。
这正是 k8s liveness-probe 语义：**放弃的是重启，不是观测**。
**测试锚点**：无（§14 G-3）。

**命题 014.4（三值观测不制造假失败）.** `_checkHealth` 在 `_daemon=null` 时返回 `null`，
`_tick` 立即 `return` 且不触碰任何计数器（`:254-257`）⇒ 「未绑定」既不是健康也不是失败，
$f$ 不被无据递增。这是「未知 $\ne$ 不健康」在可靠性过程里的对应物。

**命题 014.5（探测互斥，防重启风暴）.** `_tickRunning` in-flight latch 保证同一时刻至多一次
`_checkHealth`/`_attemptRestart` 在飞（`:247-250`、`finally` 释放）⇒ 不会出现两次重叠重启
双订同一进程。指数退避存在的理由正是防重启风暴，故这条是退避有效性的前提。
**测试锚点**：无（§14 G-3）。

**接入点**：`services/watchdogService.js` :: `start` / `stop` / `status` / `triggerRecovery` /
`_checkHealth` / `_attemptRestart` / `_tick` / `_normalizeInterval`；`triggerRecovery` 被
`baseSelfCheckService._checkDaemonWatchdog` 在探测到 `daemonStatus().running===false` 时调用
（源码注释 `:459`，调用点 `:465`；旧文档写的 `:391-393` 实为插件 doctor 错误聚合段，与 watchdog 无关，本回合订正）。

---

## 3. 重试型 MTTR：指数退避与轮次硬上界

**定义（全抖动指数退避）.** 第 $k$ 次重试（$k\ge1$），$\xi_k\sim U(0,1)$ 独立：

$$
\text{base}_k=\begin{cases}
\max\big(\text{retryAfter}_k,\ \Delta_\min\big), & \text{retryAfter}_k>0\\[4pt]
\Delta_\min\cdot 2^{\,k-1}, & \text{否则}
\end{cases},
\qquad
\tilde d_k=\text{base}_k+(\xi_k\cdot2-1)\,j\cdot\text{base}_k,\qquad
d_k=\mathrm{clip}\big(\mathrm{round}(\tilde d_k),\,\Delta_\min,\,\Delta_\max\big)
$$

> **旧文档订正**：原式写 $\text{base}_k=\min\big(\Delta_\min 2^{k-1},\max(\text{retryAfter},\Delta_\min)\big)$，
> 即「指数与服务指定延迟取小」。实测 `retryWithBackoff.js:102-108` 是**互斥分支**而非取小：
> `if (serverDelay > 0) baseDelay = Math.max(serverDelay, minDelayMs); else baseDelay = minDelayMs * Math.pow(2, attempt - 1);`
> ——有 `retryAfter` 时**指数项被整体丢弃**。反例：`attempt=3`、`retryAfter=60000` 时代码给
> `base=60000`，旧式给 $\min(1200,60000)=1200$，相差 50 倍。无偏性结论不受影响
> （它只依赖 $\tilde d_k=\text{base}_k(1+u_j)$ 且 $\mathbb{E}[u_j]=0$，对两种分支同样成立），
> 但定义必须与实现同构，故改为分段函数。

**命题 014.6（全抖动无偏性）.** $\mathbb{E}[\tilde d_k]=\text{base}_k$，且
$\tilde d_k/\text{base}_k\in[1-j,\,1+j]=[0,2]$（默认 $j=1.0$）⇒ 抖动只改分布不改期望；
多进程不会因同步重试而同刻再击（thundering herd 的对策）。
*证明要点*：$\mathbb{E}[2\xi_k-1]=0$；`retryWithBackoff.js:111-114` 的 `(Math.random()*2-1)*jitterRange`。
**测试锚点**：`tests/services/retryWithBackoff.test.js` (23)。

**命题 014.7（重试型 MTTR 的确定性封顶）.** 总轮次 $R\le$`MAX_RETRY_ROUNDS=10` ⇒

$$
W\le (R-1)\Delta_\max=9\times30000\,\text{ms}=270\,\text{s}
$$

持久档（`KHY_UNATTENDED_RETRY=true`，仅 429/529）：

$$
W\le\min\Big((R-1)\cdot\texttt{PERSISTENT\_MAX\_BACKOFF\_MS},\ \texttt{PERSISTENT\_ABSOLUTE\_CAP\_MS}\Big)
=\min(9\times300000,\,21600000)=\min(45\,\text{min},\,6\,\text{h})=45\,\text{min}
$$

⇒ 「轮次与墙钟谁先到算谁」；`HEARTBEAT_INTERVAL_MS=30000` 每 30s 发一次保活遥测。
*证明要点*：`clampRetryRounds` 是纯常量投影（下条命题）；持久档起点从
`PERSISTENT_MIN_DELAY_MS=20000` 起步，因为 300ms 起步的 10 轮指数退避只覆盖约 2.5 分钟，
等不出一个限流窗口（源码注释 `:38-43`）。
**测试锚点**：`tests/services/retryWithBackoff.test.js` (23)、`tests/services/retryRoundCap.test.js` (18)、
`tests/aiGateway.retryBudget.test.js`。

**命题 014.8（投影单调且不可抬升）.** `clampRetryRounds(r)=\min(10,\max(1,\lfloor r\rfloor))` 满足
幂等性 $\mathrm{clamp}(\mathrm{clamp}(r))=\mathrm{clamp}(r)$ 与单调性 $r\le r'\Rightarrow\mathrm{clamp}(r)\le\mathrm{clamp}(r')$；
且 `MAX_RETRY_ROUNDS` 是**硬常量而非 env 门**（`retryBudget.js:23`：「可被 env 抬高的上界等于没有上界」）
⇒ 调用方或 env 传 999 只会被收敛到 10，`onRetry` 报出去的 `maxAttempts` 也是收敛后的真值
（不会显示「3/999」这种做不到的承诺）。
**测试锚点**：`tests/constants/retryBudget.test.js` (9)。

**接入点**：`services/retryWithBackoff.js` :: `retryWithBackoff` / `parseRetryAfter` /
`isRetryableError`；`constants/retryBudget.js` :: `MAX_RETRY_ROUNDS` / `clampRetryRounds`。

---

## 4. 惯性执行：动量随机游走、首达时与影子模式

**定义（受控随机游走）.** 事件流 $e_1,e_2,\dots$，$\delta(e)$ 由 `DEFAULTS.decay` 给出：

$$
m_{t+1}=\mathrm{clip}\big(m_t+\delta(e_t),\,0,\,1\big),\qquad
\hat m_t=Q(m_t)=\frac{\mathrm{round}\big(10^4\cdot\mathrm{clip}(m_t,0,1)\big)}{10^4}
$$

$\hat m\in\mathcal{M}=\{0,10^{-4},\dots,1\}$，$|\mathcal{M}|=10001$。

**命题 014.9（有界性、有限状态、量化消漂）.**
(a) $m_t\in[0,1]$ 恒成立；$\hat m_t$ 落在有限格点集 $\mathcal{M}$ 上。
(b) 量化把比较搬到十进制格点：$1.0-0.4-0.4$ 在 IEEE754 双精度下等于
$0.19999999999999996<0.2$，会**伪判**跌破 `stopBelow`；$Q$ 后得恰 $0.2$，$0.2<0.2$ 为假
⇒ 伪首达被消除。
*证明要点*：`momentum.js:71` 每个事件后施加 `_clamp01`，`:74` 段末施加
`Math.round(_clamp01(m)*1e4)/1e4`；注释自述「消除浮点累积漂移」。
**测试锚点**：`tests/inertia/momentum.test.js` (18)：
`'momentum: 各衰减事件按常数扣减'`(:30)、`'momentum: 跌破 stopBelow → stopDecision decay'`(:45)、
`'momentum: clamp 到 [0,1]，不出现负数'`(:56)、
`'momentum: 未知事件忽略；坏输入不抛（绝不抛纪律）'`(:62)。

**命题 014.10（加法性与保界）.** 若递推途中不触 $0$ 或 $1$，则
$\hat m_{t+k}-\hat m_t=\sum_{i}\delta(e_{t+i})$——段末动量只依赖事件的**多重集**（加法交换律）；
触界时 `_clamp01` 使其保界。未知事件走 `default` 分支被忽略且绝不抛 ⇒ 输入空间对任意字符串封闭。
**测试锚点**：`tests/inertia/momentum.test.js` `'momentum: 多事件顺序累加'`(:38)、
`'momentum: 不改入参（events 数组原样）'`(:74)。

**命题 014.11（首达时 / 停时）.** decay 停机对应停时

$$
\tau=\inf\{t:\hat m_t<m^\*\},\qquad m^\*=\texttt{stopBelow}=0.2
$$

(a) 若某段内无 `progress` 事件，则每个事件使 $m$ **至少减** `noProgressPenalty=0.15`、
**至多减** `errorPenalty=0.4`（单事件最大减量；常量面见 `defaults.js:31-35`，逐事件施加见
`momentum.js:58-66` 的 switch）。由 $\mathcal{M}$ 有限且 $0$ 处被 `_clamp01` 吸收 ⇒
从最坏档 $m=1$ 起至多 $\lceil(1-0.2)/0.15\rceil=6$ 个事件即触底，触底后无 `progress` 可回补
⇒ $\tau<\infty$（此处甚至是确定性有限界，不只是几乎必然）。

> **旧文档订正**：原写「$m$ 每事件至多减 `progressRestore=0.2`、至少减 `noProgressPenalty=0.15`」。
> `progressRestore=0.2` 是**加项**不是减项，且单事件最大减量是 `errorPenalty=0.4`
> （`deny` 0.3 / `repeat` 0.25 / `no_progress` 0.15）——「至多减 0.2」与常量面直接冲突。
> 终止性只依赖下界 0.15，故定理走向不变，但量已改正。

(b) S1 **抑制** decay 停机：`inertialRunService.js:521-527` 只在
`shadow.firstDecayStopSeq===null` 时记录 seq 与动量并写 disclosures，**不停车** ⇒
S1 下 $\tau$ 是被观测量而非控制量；S2 才把它变成控制量。
⇒ 命题：**decay 至今永不停车**，`firstDecayStopSeq` 只进 disclosures 与 `envelope.shadow`。
*意义*：把「换词绕圈子」这类失败模式的停机判据，从拍脑袋的固定步数改成势函数首达时。
**测试锚点**：`tests/inertia/inertialRunService.test.js` (14) 覆盖影子字段；
`tests/services/inertiaCompletion.test.js`、`tests/inertialContinuation.test.js` 覆盖探针完成判定与续推不重跑。

**命题 014.12（重复签名近窗）.** 段内以 `tool:argsDigest` 签名判 repeat，签名窗容量 10 个**不同**
签名（`inertialRunService.js:451-457`，超长即 `shift`）⇒ 判定只依赖最近 10 个不同签名，内存 $O(1)$；
命中即扣 `repeatPenalty=0.25`。

$$
\texttt{argsDigest}=\texttt{\_sha12}(\text{JSON.stringify(params)})
=\mathrm{sha256}(\cdot)\text{ 十六进制串的前 }12\text{ 字符}
=12\times4=\mathbf{48}\ \text{bit}
$$

⇒ 理论可碰撞导致漏判 repeat；生日界约 $2^{48/2}=2^{24}\approx1.68\times10^{7}$ 个**不同**参数
即可能撞上（§14 G-10，无测试覆盖碰撞场景）。

> **旧文档订正**：原写「96-bit 截断哈希」。实测 `inertialRunService.js:41-47` 是
> `crypto.createHash('sha256').update(...).digest('hex').slice(0, 12)`——取的是 **hex 串**前 12 个
> **字符**，每字符 4 bit，共 48 bit；96-bit 会把碰撞风险低估 $2^{48}$ 量级。
> （对照：同文件 `planHashOf` 用 `digest('hex')` **全长**，那才是 256-bit。）

**接入点**：`services/inertia/momentum.js` :: `nextMomentum` / `decideStop`（叶子纪律：零 IO、绝不抛、不读 env、不改入参）；
`services/inertia/defaults.js` :: `DEFAULTS` / `MOMENTUM_START` / `HARD_DENY_BASH` / `MOMENTUM_EVENTS`。

---

## 5. 停机规则：全预序与预算单向棘轮

**定义（停止规则全预序）.** 七类停机构成全预序

$$
\texttt{completed}\succ\texttt{external}\succ\texttt{error}\succ\texttt{privilege}
\succ\texttt{ambiguity}\succ\texttt{budget}\succ\texttt{decay}
$$

其中 $\texttt{budget}$ 内部再分 $\texttt{idle}\succ\texttt{wall}\succ\texttt{turns}\succ\texttt{cost}$；
实现为 `momentum.js:104-137` 的链式早退。治理类（completed/external/error/privilege/ambiguity）
整体先于资源类（budget）与动量类（decay）。

**命题 014.13（单值性与归因确定性）.** `decideStop` 对每个状态快照 $s$ 恰好返回一个
`(stop, reason)`（链式早退 ⇒ 无并列）⇒ 停机原因是 $s$ 的确定性函数，不依赖任何求值顺序之外的量。
越权（privilege）排在 budget 之前 ⇒ **越权不被「预算还够」掩盖**——这是把「停机原因的价值排序」
编码进控制流，而非留给调用方解释。
**测试锚点**：`tests/inertia/momentum.test.js` `'decideStop: 优先级——治理类先于资源类'`(:149)、
`'decideStop: 无停机 → null；坏输入不抛'`(:163)、`'decideStop: budget 四细分（idle > wall > turns > cost）'`(:135)。

**命题 014.14（可行惯性单集是「对冻结 `DEFAULTS`」的固定序理想）.** `validatePlan` 对惯性单施加

$$
\forall k\in\{\text{turns},\text{cost},\text{wall},\text{idle}\}:\
\text{plan.budget}[k]>\text{DEFAULTS.budget}[k]\Rightarrow\texttt{budget\_widening\_forbidden}
$$

$$
\text{penalty}\ge d^\*,\qquad \text{progressRestore}\le d^\*,\qquad \text{stopBelow}\ge d^\*
\quad(\text{三个方向全部只许「更容易停」})
$$

⇒ 可行集

$$
\mathcal{F}=\Big\{\text{plan}:\ \forall k\ \text{plan.budget}[k]\le\text{DEFAULTS.budget}[k]\ \wedge\
\text{plan.decay 各字段满足上列方向}\Big\}
$$

是关于「分量逐项 $\le$」的**序理想**（下闭集）：任一可行计划的任一分量再收紧，仍落在 $\mathcal{F}$ 内。
`DEFAULTS` 经 `Object.freeze`（`defaults.js:20,22,30`）⇒ 参照物本身不可就地改。
*证明要点*：`planSchema.js:241-243`（预算逐字段，与 `DEFAULTS.budget[k]` 比）、
`:263-270`（decay 逐字段，与 `DEFAULTS.decay[k]` 比；`progressRestore` 单独反向）。
**测试锚点**：`tests/inertia/planSchema.test.js` (15)，对应 `validatePlan` 的 fail-closed 与棘轮校验。

> **它不成立的部分（旧文档已删，移 §14 P-13）**：`validatePlan(plan)` **只接收一个参数**
> （`planSchema.js:145`；全仓唯一调用点 `inertialRunService.js:216`），整条链路不存在
> 「上一版计划」这个参照物——所有比较对象都是冻结的 `DEFAULTS`。反例：先提交 `turns=10` 的计划，
> 再提交 `turns=40`（恰等于 `DEFAULTS.budget.maxTurns`）的计划，**照样通过**。
> 所以「可行集随迭代单调下降」「自主权限跨迭代只减不加」在代码里没有载体；
> 代码给出的是「对固定出厂默认的单向棘轮」，不是「对历史版本的棘轮」。
> 术语订正：滤子（filter）按定义是**上**闭集，与「单调下降」自相矛盾；此处正确名词是**序理想**（下闭集）。

**命题 014.15（单实例租约互斥 + 不可变指纹）.**
(a) 互斥性：$\text{lease.expiresAt}>\text{now}\Rightarrow\texttt{lease\_held}$，拒绝启动
（`inertialRunService.js:234`）；同一 `runId` 同时至多一个活运行。
(b) 顺序无关性：$\text{planHash}=\mathrm{sha256}(\text{canonical}(\text{plan}))$，canonical = 递归键排序
⇒ 同一计划两种书写顺序哈希相同。
(c) 不可变性：哈希绑定「落盘正文（含 `runId`、去 `planHash` 字段）」，
`plan.json` 落盘后不再重写（`:266-270`）⇒ 审计回放以 `plan.json` 为准，与内存态漂移无关。
(d) `ledger.jsonl` append-only；写失败一次即置 `ledgerWriteFailed` 并不再尝试（`:273-281`）
⇒ 账本降级不会反复拖慢 run。
**测试锚点**：`tests/inertia/inertialRunService.test.js` (14)。

**命题 014.16（完成判据的机械性）.** `_defaultProbe` 以 `spawnSync` 跑 `completion.command`，
`timeout=120000` ms ⇒ `completed` 判定是退出码的确定性函数，无模型参与
⇒ 「声称完成」与「模型认为完成」被分离。进度 = 相邻段探针退出码发生变化
（`prevProbeExit` 对比，`:346`）⇒ `progress`/`no_progress` 也是机械量而非语义量。
`SUPPORTED_COMPLETION_KINDS=['command_green']` ⇒ 其余判据种类具名拒绝（fail-closed）。
**测试锚点**：`tests/services/inertialCompletion.test.js`、`tests/inertialContinuation.test.js`。

**接入点**：`services/inertia/inertialRunService.js` :: `runInertialPlan` / `planHashOf` /
`_defaultProbe`；`services/inertia/planSchema.js` :: `validatePlan` / `evaluateCommandAuthorization`。

---

## 6. 还原收敛：有限未决集上的 Lyapunov 函数

**定义（未决集与 Lyapunov 函数）.** 三面镜子快照 $s$ 的未决键集合

$$
U(s)=\{\texttt{restore}:id\}\cup\{\texttt{integrity}:id\}\cup\{\texttt{hydration}:id\}
$$

由 `_unresolvedKeys` 抽取（**唯一**读快照结构处）。取 Lyapunov 函数 $V(s)=|U(s)|$，
单步差分

$$
\Delta^-_t=U_{t-1}\setminus U_t\;(\text{已消解}),\qquad
\Delta^+_t=U_t\setminus U_{t-1}\;(\text{新引入})
$$

**命题 014.17（四判定的差分刻画）.**

$$
\text{converged}\iff \texttt{ready}\wedge\texttt{intact}\wedge\texttt{healthy}\ \wedge\ V(s_t)=0
$$

$$
\text{regressed}\iff |\Delta^+_t|>0,\qquad
\text{advanced}\iff |\Delta^+_t|=0\ \wedge\ V(s_t)<V(s_{t-1}),\qquad
\text{stalled}\iff U_t=U_{t-1}
$$

优先级严格按 converged $>$ regressed $>$ advanced $>$ stalled 链式早退。
*证明要点*：`verifyConvergence` 的四段 if（`restoreConvergenceVerifier.js:186`（converged）、
`196`（regressed）、`206`（advanced）、`217`（stalled 达限升级））。
> **旧文档订正**：第四段原写 `:216`；实测 `:216` 是 `const stallCount = prevStall + 1;`，
> 第四个 `if (stallCount >= stallLimit)` 在 `:217`。前三段（186/196/206）原本即精确。
>
> 附带证明（支撑 $\text{stalled}\iff U_t=U_{t-1}$）：能走到第四段说明
> $|\Delta^+_t|=0$ 且 $\neg(|\Delta^-_t|>0\wedge V(s_t)<V(s_{t-1}))$；若 $|\Delta^-_t|>0$ 而
> $\Delta^+_t=\varnothing$，则 $V(s_t)=V(s_{t-1})-|\Delta^-_t|<V(s_{t-1})$，与否定矛盾
> ⇒ $|\Delta^-_t|=0$ ⇒ $U_t=U_{t-1}$。
**测试锚点**：`core/scripts/tests/restoreConvergenceVerifier.test.js` (20)：
`'_unresolvedKeys 归一化三镜子未决项为 mirror:id 键'`(:57)、
`'_isFullyRestored 仅在三镜子全绿且无未决项时为真'`(:77)、
`'after 全绿 → converged / converged-stop / 声称成功'`(:89)、
`'未决项严格减少且无新增 → advanced / continue'`(:135)。

**命题 014.18（倒退最优先）.** 若 $\Delta^+_t\ne\varnothing$ 则无论 $\Delta^-_t$ 多大，
一律 `regressed`/`escalate-human` ⇒ 安全性严格优先于进度；$V$ 上升的步永不被放行。
*证明要点*：`introduced.length>0` 分支位于 `resolved.length>0` 分支之前（`:196` 早于 `:206`）。
**测试锚点**：`core/scripts/tests/restoreConvergenceVerifier.test.js`
`'倒退即使同时消解了旧项也判 regressed（新增最危险）'`(:123)、
`'after 冒出新未决项 → regressed / escalate-human（倒退立即交人）'`(:111)。

**命题 014.19（有限状态上的终止性；关键是「推进即复位」）.**

首先明确计数语义：`stallCount` 是**连续**计数而非累计计数——
`converged` 与 `advanced` 两个分支都把它**复位为 0**（`restoreConvergenceVerifier.js:190, 210`），
只有 `stalled` 分支做 `prevStall+1`（`:216`）；测试钉死了这一点：
`core/scripts/tests/restoreConvergenceVerifier.test.js:144`
`assert.strictEqual(r.stallCount, 0); // 推进重置无进展计数`。

设自动执行段内 `advanced` 步数为 $A$、`stalled` 步数为 $S$、段长 $L=A+S$。

- 每个 `advanced` 步要求 $|\Delta^+_t|=0\wedge V(s_t)<V(s_{t-1})$（`:206`）⇒ $V$ 严格下降 $\ge1$；
  而 $V\ge0$ 且在段内单调不增 ⇒ $A\le V(s_0)$。
- 每个 `stalled` 步不改变 $U$（见 014.17 附带证明）并把连续计数 $+1$；连续第 $q$ 次即
  escalate 停机 ⇒ 任一**非终结**的连续 stalled 游程长度 $\le q-1$，游程之间必隔至少一个
  `advanced` 步 ⇒ 游程数 $\le A+1$ ⇒ $S\le q(A+1)$。

$$
\boxed{\;L=A+S\;\le\;A+q(A+1)\;\le\;V(s_0)+q\big(V(s_0)+1\big)=(q+1)\,V(s_0)+q\;}
$$

必然终止（不会无限 `continue`）。

> **旧文档订正**：原界写 $L\le V(s_0)+q$，证明要点写「stalled 每 $q$ 次必升级 ⇒ 至多再 $q$ 次」，
> 漏掉了「复位」这一句。计数在每次 `advanced` 后归零，于是「推进、停滞、推进、停滞……」可以无限交替：
> 默认档 $q=2$、$V(s_0)=5$ 时可走 5 次 advanced + 4 次单长 stalled 游程 = 9 步，
> 已超过旧界 $5+2=7$。新界给 $3\times5+2=17$ 步（不紧，但是正确且可证的）。

**边界声明**：给定初始快照，$V(s_0)=|U(s_0)|$ 由 `_unresolvedKeys` 直接可读，上式是**可算**的；
但若要一个**先验的统一界**（不读快照），就需要 $|\mathcal{K}|$ 的上界，而它由镜子谓词表决定、
代码未给出解析上界 ⇒ 那一层仍是存在性的（§14 P-9）。
**测试锚点**：`core/scripts/tests/restoreConvergenceVerifier.test.js`
`'无进展首次 → stalled / continue 且 stallCount 递增'`(:150)、
`'连续无进展达 STALL_LIMIT → stalled / escalate-human（判死循环）'`(:159)、
`'自定义 stallLimit 生效'`(:169)（`stallLimit=1` 时**首次**即升级，正说明判据是连续计数）。

**命题 014.20（fail-safe 收敛红线）.** `_isFullyRestored` 只在三镜全 ok 且 $U=\varnothing$ 时为真；
`verifyConvergence` 整体包在 try/catch 中，任何内部异常一律降级 `escalate-human`
（`converged:false`）⇒ 绝不明状「已收敛」。同理 `_redact` 对回执文本过 `_DANGER_TOKENS`
⇒ 验证器绝不诱导 agent 跑 `git commit`/`git push`/`rm `/`curl `/`npm publish`。
*证明要点*：`restoreConvergenceVerifier.js:132-142, 231-241`；`_DANGER_TOKENS` 见 `:61-64`。
**测试锚点**：`core/scripts/tests/restoreConvergenceVerifier.test.js`
`'输入完全非法 → 绝不假报已收敛（核心安全不变量）'`(:198)、
`'内部判定异常 → catch 安全降级 escalate-human（不确定即交人）'`(:208)、
`'move.action 含危险令牌 → 回执隐去原文'`(:177)、`'CLI buildDoc 与判定常量同源（含 STALL_LIMIT 与四判定）'`(:232)。

**复杂度**：`_unresolvedKeys` $O(|s|)$，`_diff` $O(|U_{t-1}|+|U_t|)$，全程零 IO、绝不抛。

**接入点**：`services/domain/backup/restore/restoreConvergenceVerifier.js` :: `verifyConvergence` /
`_unresolvedKeys` / `_diff` / `_isFullyRestored` / `STALL_LIMIT`；
上游五层家族：`restoreReadiness.js` :: `_RULES`(:59) / `assessRestoreReadiness`(:159)；
`installIntegrity.js` :: `CRITICAL_BUNDLE_PATHS`(:39) / `assessInstallIntegrity`(:76)；
`hydrationHealth.js` :: `_RULES`(:100) / `assessHydrationHealth`(:215)；
`restoreConflictDetector.js` :: `detectRestoreConflicts`(:164)；
`restoreConflictResolver.js` :: `_RESOLUTIONS`(:60) / `resolveRestoreConflicts`(:204)。

---

## 7. 自持基建：依赖传递闭包与裸奔淬火

**定义（依赖图与传递闭包）.** 文件集 $V$，边 $u\to v$ 当且仅当 $u$ 的源码含相对引用到 $v$
（`REQUIRE_RE`/`IMPORT_RE`，只解析 `./` 与 `../`）。反向图 $G^R$，影响面

$$
\mathrm{Impact}(x)=\{y:\ y\leadsto x\ \text{in}\ G^R\}\cup\{x\}
$$

由 `impactedBy` 的 BFS 求**去重**可达集，每项带 `depth`（最短反向距离）。

**命题 014.21（闭包规模与复杂度）.** BFS 去重 ⇒ $|\mathrm{Impact}(x)|\le|V|$，
时间 $O(|V|+|E|)$，空间 $O(|V|)$；$\text{hasDownstream}\iff|\mathrm{Impact}(x)|>1$。
*证明要点*：`seen` 集合保证每节点入队一次（`dependencyImpactScanner.js:88-113`）。
**测试锚点**：`tests/services/selfSustainingInfra/selfSustainingInfra.test.js`
`'§3.2 反向依赖传递闭包正确'`(:81)、`'§3.2 无下游依赖的文件改动影响面为空'`(:98)。

**命题 014.22（guardRefactor 是可行集上的安全投影）.**
$$
\mathrm{hasDownstream}(x)\wedge\neg\mathrm{reviewed}\Rightarrow\mathrm{allowed}=\text{false}
$$

⇒ 把「未评估影响面即改公共契约」从动作集中切除；$\neg\mathrm{hasDownstream}\Rightarrow\mathrm{allowed}=\text{true}$
（可安全盲改内部实现）。这正是 CB-SSP 的 $\Pi_{\mathcal C}$ 在本域的实例。
**缺口（必须记账）**：$G$ 只含项目内相对引用，第三方包与内置模块被刻意忽略
（`dependencyImpactScanner.js:13`）⇒ $\mathrm{Impact}_\text{computed}\subseteq\mathrm{Impact}_\text{real}$，
guardRefactor 的「安全」结论建立在**不完备图**上（§14 P-5）。
**测试锚点**：`tests/services/selfSustainingInfra/selfSustainingInfra.test.js`
`'防呆④：有下游且未评估影响面→禁止重构公共契约'`(:198)、`'防呆④：评估影响面后放行重构'`(:209)。

**定义（裸奔淬火）.** 四类裸奔

$$
\mathcal{G}=\{\texttt{missing-contract},\ \texttt{untyped-any},\ \texttt{implicit-dependency},\ \texttt{missing-test}\}
$$

淬火映射 $\Phi_\text{quench}:\mathcal{G}\to\text{EvoRequirement}$，复用 `evoRequirement.forge`
（`SIGNALS.INTERCEPTOR_BLOCK`，`WEAK_TYPES={any,*,object,{},''}`），
`_decorate` 附加 `infraGap`/`gapKind`/`targetSymbol`/`gapFile`。

**命题 014.23（淬火去重 + 爆炸半径上界）.**
(a) `quenchAll` 以 `kind::symbol::file` 为键去重 ⇒ 同一裸奔点只铸一条需求，
需求数 = 裸奔点集的势，与扫描次数无关。
(b) `_decorate` 恒把失手升到 L2 的措辞归一回 L1（`executionLevel=L1, validationSteps=1`）
⇒ 基建补全的演进级上界 $L_1$，爆炸半径有界（防呆②）。
*证明要点*：`infraGapQuencher.js:213-225, 227-240`。
**测试锚点**：`tests/services/selfSustainingInfra/selfSustainingInfra.test.js`
`'§3.4 淬火出 L1 基建自愈需求（复用 evoRequirement，含 targetSymbol）'`(:163)。

**命题 014.24（commitGate 阻断面）.** 阻断面

$$
\mathcal{B}=\{\texttt{missing-test},\ \texttt{missing-contract},\ \texttt{untyped-any}\},\qquad
\text{blocked}\iff\big|\text{gaps}\cap\mathcal{B}\big|>0
$$

阻断即把需求写 `evoLedger`（append-only）。
**分级说明**：`implicit-dependency` 检出但**不阻断**——它进需求池而不拦提交。这是有意的分级，不是遗漏。
*证明要点*：`selfSustainingInfra/index.js:116-137`。
**测试锚点**：`tests/services/selfSustainingInfra/selfSustainingInfra.test.js`
`'防呆③：commitGate 检出裸奔→阻断提交+淬火落账本'`(:181)、
`'防呆③：完备模块（有契约+已测）放行提交'`(:192)、
`'§3.4 裸奔公共函数→missing-contract 裸奔点'`(:133)、
`'防呆②：{any}/{Object} 弱类型契约触发 untyped-any'`(:145)、
`'§3.2 直读全局态触发 implicit-dependency'`(:157)。

**接入点**：`services/domain/maintenance/selfSustainingInfra/index.js` :: `SelfSustainingInfra.generateDocs` /
`impactOf` / `scaffoldTests` / `audit` / `commitGate` / `guardRefactor` / `pool` / `verifyPool`；
`infraGapQuencher.js` :: `InfraGapQuencher.audit`(:40) / `quench` / `quenchAll`(:213) / `_decorate`(:227)。
**生产接线（已核实）**：`services/maintainerCockpit.js:582-584` 的 `_defaultAuditInfra` 与
`cli/handlers/maintain.js:106,115` 均 `require('.../services/selfSustainingInfra')`，
该路径由**自动生成的 shim** `services/selfSustainingInfra/index.js`
（内容仅 `module.exports = require('../domain/maintenance/selfSustainingInfra')`）承接。
**封装裂缝**：`index.js:92-93` 直接调用 `this.quencher._publicSymbols` / `_functionNames` 两个私有方法
来做 missing-test 扫描（§14 P-6）。

---

## 8. 演进格与防篡改哈希链

**定义（格）.** $\mathcal{L}=(\{L_0,L_1,L_2\},\sqsubseteq)$，严格度秩 $\rho:$`RANK`，
$\rho(L_0)=0<\rho(L_1)=1<\rho(L_2)=2$；$a\sqsubseteq b\iff\rho(a)\le\rho(b)$。
`escalate(a,b)=argmax ρ` 即最小上界 $\sqcup$；未知级经 `_norm` 归一为 $L_2$。

**命题 014.25（格公理 + fail-safe）.** `escalate` 幂等、交换、结合、保序 ⇒
$(\mathcal{L},\sqcup)$ 是上半格，且 $\rho$ 是到 $(\mathbb{N},\max)$ 的格同态；
`rankOf` 对未知输入返回 $\rho(L_2)$ ⇒ **认不出的级按最严处理**。
*证明要点*：`evoLevels.js:36-47`。
**测试锚点**：`src/services/domain/maintenance/evoEngine/evoLevels.test.js` (24)。

**命题 014.26（L2 强制降级是幂等收缩）.**
$$
\Pi_\text{L2}(p)=\big(\text{declaredLevel}=L_2,\ \text{executionLevel}=L_0,\ \text{validationSteps}=3\big),
\qquad \Pi_\text{L2}^2=\Pi_\text{L2}
$$

且缺 `architectureDiff` 或 `blastRadius`（各需 $\ge8$ 字符）即 `valid=false` 拦在闸门外
⇒ 任何 L2 都不可能以 L2 的权限直接重写核心运行态；`L2_DOWNGRADE_TO='L0'` 与
`L2_VALIDATION_STEPS=3` 写死不可调。
*证明要点*：`evoLevels.js:87-107`。
**测试锚点**：`src/services/domain/maintenance/evoEngine/evoLevels.test.js` (24)。

**定义（哈希链）.** 第 $i$ 条记录

$$
h_i=\mathrm{sha256}\big(\text{seq}_i\,\|\,\text{kind}_i\,\|\,\text{prevHash}_i\,\|\,\text{payload}_i\,\|\,\text{at}_i\big),
\qquad \text{prevHash}_i=h_{i-1},\quad h_0=\texttt{GENESIS\_PREV}
$$

**命题 014.27（防篡改可检测性）.** `verify` 逐链重算 ⇒ 任何中途改动使后续所有 $h$ 校验失败
并报 `brokenAt` ⇒ 账本提供 **tamper-evidence**（非 tamper-proof：它不能阻止有人手改盘上文件，
但任何手改都会被当场抓出）。
结构性不变量：模块只暴露 `append`/`read`/`verify`，**没有** update/delete API
⇒ append-only 是接口级约束而非约定；原子写（tmp + fsync + rename，`fsync` 显式 `true`
不随 `KHY_ATOMIC_FSYNC` 全局默认）⇒ 崩溃不留半截链。
*证明要点*：`evoLedger.js:64-73`（`_hashEntry`）、`:88-97`（`_writeRaw`）、`:106-118`（`append`）。
**测试锚点**：`src/services/domain/maintenance/evoEngine/evoLedger.test.js` (26)；
`tests/services/selfSustainingInfra/selfSustainingInfra.test.js` `'账本哈希链完整可校验'`(:250)。

**接入点**：`services/domain/maintenance/evoEngine/evoLevels.js` :: `escalate` / `rankOf` /
`classify` / `planL2` / `atLeast`；`evoLedger.js` :: `append` / `read` / `verify` / `KIND`。

---

## 9. 备份：分层格、冷导出补集与 SQLite 一致性边界

**定义（分层格 + 冷导出补集）.** tier 两级 $\{\texttt{core},\texttt{full}\}$，

$$
\text{tierIncludes}(t,x)=(t=\texttt{full})\vee(t=x)
$$

⇒ `full` 是格顶（吸收元），$\texttt{core}\subseteq\texttt{full}$ 恒成立。记录时间
$t_\text{rec}=\texttt{recordTimeMs}(\cdot)$（十位数按秒 $\times10^3$、十三位按毫秒，$<10^{11}$ 即乘 1000）。
冷导出判据

$$
\text{cold}\iff \text{now}-t_\text{rec}>\text{windowDays}\cdot86400000
$$

**命题 014.28（保守默认的不对称代价）.** 用**排除黑名单**而非收录白名单 ⇒ 数据家新增状态目录
不会静默漏备，最坏情况只是多备一个小的未知目录 ⇒ 「漏备（不可恢复）」与「多备（可丢弃）」
的代价不对称性被机器化。`tierIncludes(full,x)=true` ⇒ 格顶吸收一切。
时间戳不可判定（`NaN`）⇒ `withinColdWindow` 返回 `true`（一律收录），`windowDays<=0` 亦返回 `true`
⇒ 判据的每个退化分支都倒向「收录」这一侧。
*证明要点*：`backupAssetPlan.js:138-152`（`recordTimeMs`）、`:169-180`（`withinColdWindow`）、
`:241-245`（`tierIncludes`）、`:269-292`（`classifyDir`）、`:294-310`（`classifyFile`）。
**测试锚点**：`tests/backupAssetPlan.test.js` (22)、`tests/backupColdExport.test.js` (19)。

**命题 014.29（SQLite 一致性边界）.** 文件遍历排除

$$
\texttt{*.db},\ \texttt{*.sqlite},\ \texttt{*.sqlite3},\ \texttt{*.db-wal},\ \texttt{*.sqlite-shm},\ \texttt{*-journal}
$$

（理由 `sqlite:hot-copy-only`，`backupAssetPlan.js:223-225`）⇒ 备份集内不存在裸拷的 SQLite 文件。
唯一出境原语 `hotCopySqlite` 用 `VACUUM INTO`（单读事务内把逻辑内容写成新的、已 checkpoint 的库），
三条硬约束：目标必须不存在（先写 `<target>.tmp-<pid>` 再 rename）、不能在事务内、路径分隔符转 POSIX；
副本 `integrity_check` 非 ok 即视为失败并删除残留。
⇒ 撕裂副本（`copyFileSync` 在 `sessions.db-wal` 1.2MB > 本体 1.1MB 时拿到的「缺了大半已提交事务」的库）
在结构上不可能进入备份集。
*证明要点*：`sqliteHotCopy.js` 头部「为什么绝不直接拷 .db」与「三条硬约束（实测，违反即失败而非静默降级）」。
**测试锚点**：`tests/sqliteHotCopy.test.js` (22)、`tests/backupNoRawDbCopy.test.js` (11)
（后者把「靠人自觉」变成「规则不允许」）、`tests/backupRestoreDrill.test.js`、`tests/backupManifest.test.js`。

**接入点**：`services/domain/backup/backup/backupAssetPlan.js` :: `classifyDir` / `classifyFile` /
`withinColdWindow` / `tierIncludes` / `recordTimeMs` / `SQLITE_ASSETS` / `restoreHints`；
`services/domain/backup/backup/sqliteHotCopy.js` :: `hotCopySqlite`。

---

## 10. 速率有界性：唤醒节流、主动监听、升级冷却

**定义（唤醒节流双闸）.** 意图四类（`manual`/`immediate`/`scheduled`/`event`）：

$$
\text{defer}\iff \text{now}<\text{nextDue}\ \vee\ \big(\text{now}-\text{lastRun}<S\big)\ \vee\
\Big(\#\{\text{recentRunStarts}\ge\text{now}-W\}\ge n_f\Big)
$$

$S=$`DEFAULT_MIN_WAKE_SPACING_MS=30000`，$W=$`DEFAULT_FLOOD_WINDOW_MS=60000`，
$n_f=$`DEFAULT_FLOOD_THRESHOLD=5`。`manual` 永不被 defer ⇒ **人的指令不被机器节流**。

**命题 014.30（洪水守卫的稳态速率上界）.** 环形缓冲容量 $=n_f+1=6$
（`recordRunStart`：`const max = floodThreshold + 1`）⇒ 只要窗口内计数达到 $n_f$ 即 defer ⇒

$$
\lambda_\text{wake}\le\frac{n_f}{W}=\frac{5}{60\,\text{s}}=\frac{1}{12}\,\text{s}^{-1},
\qquad \text{内存}\ O(n_f+1)=O(1)
$$

*证明要点*：`heartbeatCooldown.js:100-121`（`_checkFloodGuard` 自后向前扫到越窗即 break）、
`:131-138`（`recordRunStart` 的 `max = floodThreshold+1`）。
**测试锚点**：`tests/services/heartbeatCooldown.test.js` (17)。

**定义（主动监听）.** `bugSentinel` 主环形缓冲 `MAX_RECORDS=200`（drop-oldest）、
异常保留 `MAX_ANOMALIES=50`；同 code 滑窗

$$
\#\{t_i\in[\text{now}-W_b,\text{now}]:\ \text{code}(t_i)=c\}\ge\theta_b\Rightarrow\text{预警}
$$

$W_b=$`DEFAULT_WINDOW_MS=60000`，$\theta_b=$`DEFAULT_THRESHOLD=5`。
`invariant` 在 `NODE_ENV==='test'` 或显式 `KHY_BUG_SENTINEL=strict` 下立即抛 `BugSentinelError`。

**命题 014.31（内存上界与零误报）.** (a) drop-oldest ⇒ 内存上界 200 条，与运行时长无关。
(b) 单次吞咽永不告警（阈值 5）⇒ 健康会话里偶发的 fail-soft `catch` 不产生信号；
`_activeAnomalyCodes` 去重 ⇒ 同一 code 不重复告警。
*意义*：这是本域唯一一条**提高可观测性**的性质——把「fail-soft 吞掉 bug」从不可观测
变成有界可观测；其余性质全是**限制行为**。
*证明要点*：`bugSentinel.js:45-48`（三个上限）、`:60`（`_activeAnomalyCodes`）。
**测试锚点**：`tests/services/bugSentinel.test.js` (15)。

**命题 014.32（自愈升级的速率限制 + fail-soft 边界）.** 三级梯 $L_1\to L_2\to L_3$，每组件冷却

$$
\Delta t_\text{cool}=\texttt{KHY\_HEAL\_ESCALATION\_COOLDOWN\_HOURS}\cdot3600\,\text{ms}
\quad(\text{默认 }24\,\text{h})
$$

⇒ 升级事件速率 $\le1/\Delta t_\text{cool}$ 每组件；`_throttled` 命中即记 `escalation_throttled` 并跳过
⇒ 启动路径不会反复触发重活（L2 可能是 `khy restore`：联网 + 整树解包）。
fail-soft 边界：本服务任何环节出错只降级为「本次不升级」，绝不把异常抛回自愈调用方
⇒ 善后机制自己把宿主搞崩是最坏结果，这条把它排除。
*证明要点*：`healEscalationService.js:75`（`DEFAULT_COOLDOWN_HOURS=24`）、
`:407-421`（`_cooldownMs`）、`:424-431`（`_throttled`）、`:28-29`（fail-soft 红线）。
**测试锚点**：`tests/services/healEscalationService.test.js` (19)。

**命题 014.33（多日耐力视界判定）.** `goalEndurance` 以视界 $H=$`DEFAULT_TARGET_HOURS=72`
扫描所有**决定目标寿命**的开关，分类

$$
\text{blockers}\ (\text{寿命}<H),\qquad \text{warnings},\qquad \text{notes}\ (\text{已就绪})
$$

每条阻断项附可照抄的 env 修法；`STOP_GATE` clamp $[0,10]$（`STOP_GATE_DEFAULT=1`、`STOP_GATE_MAX=10`）。
⇒ 判定是「最小寿命开关 vs 视界」的确定性比较；不发明新机制，只如实汇报既有边界。
*证明要点*：`goalEndurance.js:29-46`（视界/轮次预警/stop-gate/会话超时常量族）；
「闲置退役窗口默认 12 小时」的真相在模块头注释 `:8`（`goalCore.GOAL_DEFAULT_IDLE_MS`），
`KHY_GOAL_IDLE_MS=0` 关停它在评估器里（`:179` 注释「Infinity 表关闭」、
`:189` `fix: 'KHY_GOAL_IDLE_MS=0'`、`:198-202` 关闭即入 notes）与推荐 env 里
（`:144` `buildEnduranceEnv`）。

> **旧文档订正**：原写「`KHY_GOAL_IDLE_MS=0` 关闭 12h 退役（源码注释 `:13-15`）」。
> 实测 `:13-15` 通篇讲的是 **token 侧**（capacityFlow/seamManager 自动压缩、
> `KHY_TOKEN_BUDGET` 默认关、把唯一会因 token 截断本轮的开关标 warning），
> 既无 `KHY_GOAL_IDLE_MS` 也无 12h 闲置退役；12h 在 `:8`，`KHY_GOAL_IDLE_MS=0` 在 `:144/179/189/201`。
> 属张冠李戴，已按上述真实行号重写。

**测试锚点**：`tests/services/goalEndurance.test.js` (41)、`tests/services/goalEnduranceWiring.test.js` (14)。

**接入点**：`services/heartbeatCooldown.js` :: `AgentCooldownTracker` / `shouldDeferWake` /
`recordRunStart`；`services/bugSentinel.js` :: `invariant` / `tripwire`；
`services/healEscalationService.js` :: `planEscalation`(:150) / `classifySourceHealFailure`；
`services/goalEndurance.js` :: `buildEnduranceEnv` / `assessGoalEndurance`。

---

## 11. 有界扫描与阈值族

**定义（孤儿清扫的安全谓词与有界 DFS）.** 删除谓词

$$
D(\text{name})\iff \text{name}[0]=\texttt{\textasciitilde}\ \wedge\ \text{name}\notin\{\texttt{.},\texttt{..}\}
$$

剪枝集 $\mathcal{P}=\{\texttt{node_modules},\texttt{.git}\}$，删除上限 $N_\text{cap}=$`DEFAULT_MAX_SWEEP=50000`。

**命题 014.34（删除安全性「三不」）.**
(a) 只删 $D$ 为真的**目录**：合法 bundled 内容永不以 `~` 开头 ⇒ 零歧义损坏标记；
`~` 前缀**文件**一律不动（Office `~$` 锁文件等非我方产物）。
(b) 不跟符号链接（`Dirent.isSymbolicLink` → 跳过）⇒ 不会 `rmSync` 穿出树外。
(c) `_isInside` 二次校验不越出 root。
⇒ 删除面被限制在
$\{x\in\text{Tree}(\text{root}):D(\text{basename}(x))\wedge x\notin\text{Prune}^{\downarrow}\}$ 内；
删除数 $\le N_\text{cap}$ ⇒ 有界；全程 fail-soft 绝不抛。

复杂度 $O\big(|\text{Tree}(\text{root})\setminus\text{Prune}^{\downarrow}|\big)$
（$\text{Prune}^{\downarrow}$ = 剪枝目录的子树闭包；剪枝子树整棵不入栈。
若不计剪枝，遍历本身是 $O(|\text{Tree}(\text{root})|)$）。

> **旧文档订正**：原写 $O(|Tree|-|Prune|)$。基数之差不是合法的复杂度表达式
> （差可为 0 甚至负），已改为集差；遍历成本确实是 $O(|Tree|)$，此处原为记号不良构。

*证明要点*：`orphanSweep.js:38`（`PRUNE_DIRS`）、`:41`（`DEFAULT_MAX_SWEEP`）、
`:77`（`isCorruptOrphanName`）、`:92`（`_isInside`）、`:165-166`（符号链接跳过）。
**测试锚点**：`tests/services/orphanSweep.test.js` (11) +
`src/services/domain/maintenance/orphanSweep/orphanSweep.test.js` (11)
（真实 fs 递归删 `~` 目录且 `~` 文件不动、剪枝 `node_modules`/`.git`、
limit 达上限报 `reason=limit`、root 不存在 → `no-root`、注入 fs 跳符号链接、删除失败跳过）。

**定义（垃圾清理护栏）.** `junkCatalog.thresholds`：`defaultAgeHours=24`（只清早于该时长）、
`keepRecentHours=2`（树内有更新文件则整组跳过）、`maxScanDepth=6`（递归深度上限）、
`minPathSegments=2`（路径段数下限）；四个均由 `KHY_CLEAN_*` 覆盖。

**命题 014.35（深度/路径双护栏 + liveness 护栏）.** $\text{depth}\le6\ \wedge\ \#\text{segments}\ge2$
⇒ 删除面被限制在「足够深且足够具体」的路径上，太靠近盘根一律拒删；
`keepRecentHours` 是 liveness 护栏：$\exists f:\text{now}-m_f<2\text{h}\Rightarrow$ 整组跳过
⇒ 绝不会删「刚生成还在用」的东西。
*证明要点*：`junkCatalog.js:54-63`。
**测试锚点**：`tests/diskCleanup.test.js` (17)。

**定义（有界 top-N 扫描）.** `diskAnalyze.analyze`：

$$
\text{top}=\min\big(1000,\lfloor\text{top}\rfloor\big),\qquad \text{缺省 }\texttt{DEFAULT\_TOP}=20
$$

三重上限（墙钟预算 + 条目上限 + hash 候选上限）。

**命题 014.36（截断的诚实性）.** 三重上限中任一生效 ⇒ `truncated:true` 且 `notes` 明说
「扫描在上限内提前结束(<reason>)，结果为部分视图」⇒ 部分结果永不被冒充为全量结论。
这是「未知 $\ne$ 健康」在扫描域的对应物。
*证明要点*：`diskAnalyze/index.js:24`（`DEFAULT_TOP`）、`:97-98`（top clamp）、`:117-123`（truncated 语义）。
**测试锚点**：`tests/diskAnalyze.test.js` (10)、`tests/diskAnalyzeCatalog.test.js`、`tests/diskAnalyzeReport.test.js`。

**定义（驾驶舱阈值族与严重度全序）.** `maintainerCockpit`：
`AUDIT_MAX_FILES=40`（`KHY_MAINTAIN_AUDIT_MAX_FILES`）、`GIT_TIMEOUT_MS=4000`、
`MAX_FILE_BYTES=512*1024`、`GOD_WARN_PCT=80`、`SCC_DRIFT_MAX_RATIO=1.25`（clamp $\ge1.0$）；
严重度全序

$$
\texttt{red}\succ\texttt{yellow}\succ\texttt{unknown}\succ\texttt{green}
$$

巨石预警带 $\text{warnFloor}=\big\lfloor\theta\cdot\texttt{GOD\_WARN\_PCT}/100\big\rfloor$；`red` → 退码 1。

**命题 014.37（预警带是阈值的仿射收缩；unknown 排在 green 之上）.**
(a) $\text{warnFloor}=\lfloor\theta\cdot0.8\rfloor$ ⇒ 预警带是巨石阈值 $\theta$ 的 $80\%$ 等距线
⇒ 阈值整体缩放时预警带同比缩放，无需第二处调参。
(b) `unknown` 严于 `green` ⇒ 查不了的项不会被算成健康。
*证明要点*：`maintainerCockpit.js:41-50`（阈值族）、`:462`（`warnFloor`）。
**测试锚点**：`tests/services/maintainerCockpit.test.js` (32)。

**接入点**：`services/domain/maintenance/orphanSweep/orphanSweep.js` :: `sweepBundledOrphans` /
`isCorruptOrphanName` / `_isInside` / `resolveMaxSweep`；唯一生产接线点
`services/sourceHealService.js:945`（`runStartupHeal` 在同一指纹节流后调用）；
`services/domain/backup/diskCleanup/junkCatalog.js` :: `thresholds` / `ENTRIES` / `CATEGORY`；
`services/domain/backup/diskAnalyze/index.js` :: `analyze`；
`services/maintainerCockpit.js` :: `runCockpit` / `_classifyCycles` / `_defaultAuditInfra`。

---

## 12. 部署台账对账

**定义（三值进程对账）.** `isAlive(pid)` 由 `process.kill(pid,0)` 给出三值：

$$
\text{alive}(p)=
\begin{cases}
\top & \text{信号发送成功}\\[2pt]
\bot & \texttt{ESRCH}\\[2pt]
\top & \texttt{EPERM}\ (\text{进程存在但非我所有，保守视为活})
\end{cases}
$$

**命题 014.38（对账幂等 + 保守性）.** `listReconciled` 只把记录态 `running` 且 $\neg\text{alive}(p)$
的条目改判 `exited`，其余原样返回 ⇒ 重复调用结果相同（幂等）；
EPERM 视为活 ⇒ 不会把「别人的进程」误报成退出。
*证明要点*：`deployLedger.js:37-48`（`defaultDeps.isAlive`）、`:111-118`（`listReconciled`）。
**测试锚点**：`tests/deploy.ledger.test.js` (7)。

**命题 014.39（单点损坏不致全局归零）.** 台账 JSON 损坏 → `load` 返回 `[]` 并由下次写自愈
⇒ 可用性不因单文件损坏降到零（fail-soft）；`upsert` 按 `name` 定位后合并，写回整表
⇒ 记录态收敛到「最后一次 upsert 的视图」。
*证明要点*：`deployLedger.js:56-70`（`load` 的 catch）、`:79-94`（`upsert`）。

**定义（日志截断）.** `runners.js` `MAX_CAPTURE=4000` 字符，保留尾部（`slice(-MAX_CAPTURE)`）
⇒ 输出截断有界且保留最新信息（尾部通常比头部更接近失败原因）。

**复杂度**：`listReconciled` 需 $n=|\text{ledger}|$ 次系统调用，$O(n)$；
除 `MAX_CAPTURE` 外本子域**没有**重试/退避/健康判据常数（§14 G-8）。

**接入点**：`services/domain/deploy/deploy/deployLedger.js` :: `listReconciled` / `upsert` /
`defaultDeps.isAlive`；`services/domain/deploy/deploy/runners.js` :: `MAX_CAPTURE`。
**测试锚点**：`tests/deploy.ledger.test.js` (7)、
`src/services/domain/deploy/deploy/runners.test.js` (18，`:72` 断言 output 超长保留尾部 `MAX_CAPTURE` 字符)、
`tests/deploy.orchestrator.test.js`、`tests/deploy.detector.test.js`、`tests/deploy.syncEngine.test.js`、
`tests/services/deployOrchestrator.test.js`。

---

## 13. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\cdot\Delta t+\lambda_\text{tok}\cdot\Delta\text{tok}
+\lambda_\$\cdot\Delta\$+\lambda_\text{risk}\cdot\text{Risk}+\lambda_\text{irrev}\cdot\text{Irrev}
$$

### 13.1 本域折进 $J$ 分量的局部度量

| 本域局部度量 | 折进哪个分量 | 代码载体 |
|---|---|---|
| 探测周期 $T$、退避 $b_k$、租约 $\ell$、`maxWallMs`/`maxIdleMs`、升级冷却 24h、`STALL_LIMIT` 步数、扫描墙钟预算 | $\lambda_\text{time}\cdot\Delta t$ | `watchdogService.js`、`retryWithBackoff.js`、`inertia/defaults.js`、`healEscalationService.js`、`restoreConvergenceVerifier.js`、`diskAnalyze/index.js` |
| 重试轮次 × 单轮开销、`maxCostCny=5`、持久档 6h 绝对上限 | $\lambda_\$\cdot\Delta\$$（轮次先经 `clampRetryRounds` 封顶，故这一项**有确定上界**） | `retryWithBackoff.js`、`constants/retryBudget.js`、`inertia/defaults.js` |
| L2 重手段（`khy restore` 联网 + 整树解包）、孤儿清扫删除、`hotCopySqlite` | $\lambda_\text{risk}\cdot\text{Risk}$ | `healEscalationService.js`、`orphanSweep.js`、`sqliteHotCopy.js` |
| `HARD_DENY_BASH`（`git push --force`/`rm -rf`/`npm publish`/`*.pem`…）、L2 核心覆写、`evoLedger` append-only | $\lambda_\text{irrev}\cdot\text{Irrev}$ | `inertia/defaults.js`、`evoLevels.js`、`evoLedger.js` |
| $\Delta\text{tok}$ | **本域无度量**——本域不产生 token 计量 | 见 §14 P-1 |

### 13.2 本域提供的是 $J$ 的约束（$\Pi_{\mathcal C}$），不是 $J$ 的加项

| 约束 | 数学形式 | 载体 |
|---|---|---|
| 轮次硬上界 | $\sum_k\mathbf{1}[\text{attempt}_k]\le$`MAX_RETRY_ROUNDS=10` | `constants/retryBudget.js` |
| 级联广度预算 | 总尝试 $\le$`KHY_GATEWAY_MAX_TOTAL_ATTEMPTS`（默认 48，clamp $[4,500]$；显式 `0/off/false/no` → $\infty$） | `_gatewayHardDeadline.js` :: `resolveMaxTotalAttempts`(:171) / `shouldStopForAttemptCap`(:204) |
| 删除条目上限 | $|\text{removed}|\le$`DEFAULT_MAX_SWEEP=50000` | `orphanSweep.js` |
| 扫描三重上限 | 墙钟 $\wedge$ 条目 $\wedge$ hash 候选 | `diskAnalyze/index.js` |
| 内存上限 | 环形缓冲 200 / 6 / 50 | `bugSentinel.js`、`heartbeatCooldown.js` |
| 单实例互斥 | $\text{lease.expiresAt}>\text{now}\Rightarrow$ 拒绝启动 | `inertialRunService.js:234` |
| 不可变指纹 | $\text{planHash}=\mathrm{sha256}(\text{canonical}(\text{plan}))$ | `inertialRunService.js:266-270` |
| 停机全序 | 治理类 $\succ$ 资源类 $\succ$ 动量类 | `momentum.js:104-137` |
| 权限上界（**对冻结出厂默认**的单向棘轮） | 预算/decay 只许朝「更容易停」收紧；**不是**跨迭代棘轮 | `planSchema.js:241-270`（跨迭代部分见 §14 P-13） |
| 影响面已评估 | $\text{hasDownstream}\Rightarrow\text{reviewed}$ | `selfSustainingInfra/index.js:146-164` |
| 演进级上界 | $\mathrm{Lv}\le L_1$（基建补全）；L2 强制降级执行 | `infraGapQuencher.js:227-240`、`evoLevels.js:87-107` |

### 13.3 本域的终势 $\Phi$（仅还原侧有权式）

$$
\Phi(s)=\big|U(s)\big|+\mathbf{1}\big[\neg(\texttt{ready}\wedge\texttt{intact}\wedge\texttt{healthy})\big]
$$

- $|U(s)|$ 由 `_unresolvedKeys` 给出；`_isFullyRestored(s)` 的实现正是
  `oks ∧ _unresolvedKeys(s).size === 0`（`restoreConvergenceVerifier.js:132-142`）
  ⇒ $\Phi(s)=0\iff\texttt{\_isFullyRestored}(s)$，这正是 `Verify(s_T)=PASS` 的机器化判据。
- **两个系数被删掉了**：旧文档写 $\Phi=\kappa_1\cdot|U|+\kappa_2\cdot\mathbf{1}[\neg(\cdots)]$，
  而 $\kappa_1,\kappa_2$ 在代码里没有任何载体。按本文第 13 行纪律移入 §14 P-12；
  删去后 $\Phi$ 仍是代码的真函数（就是 `_isFullyRestored` 的整数化），
  且 $\Phi=0$ 的判据一字未变。
- **惯性侧没有同一个 $\Phi$**：`_defaultProbe`（`inertialRunService.js:119-129`）的自变量是
  「completion 命令的退出码」，$\Phi$ 的自变量是「restore/integrity/hydration 三镜快照」——
  两者无共同载体。旧文档写的「`_defaultProbe` 退出码为 0 $\iff\Phi=0$」是范畴误配，已删
  （§14 P-12）。可说的只有一句：两者都是「机械量、无模型参与」的终态判据（命题 014.16）。
- 动量与启发式的关系：$1-m$ 是由历史事件标定的「进展势亏欠」，其首达时 $\tau$ 给出对剩余代价的
  一个**无模型**估计。它与 CB-SSP 的 $h(s)$ 同向（都不高估），但标定源不同——
  $h$ 由未满足验收谓词数给出，$1-m$ 由五类事件常数给出。**二者尚未对齐**（§14 P-3）。

### 13.4 未折进 $J$ 的本域特有两件

(1) **吸收态**（看门狗 `_abandonedAt`）与 (2) **升级梯**（$L_1\to L_2\to L_3$）。
二者是**不可加的离散控制决策**：用加性 $J$ 表达会丢失「放弃 / 交人」的非连续语义。
它们应建模为 $J$ 的策略参数 $\pi$ 的**停机集**，而非 $g$ 的一项。

---

## 14. 未建模项与缺口台账

### 第一档：已实现且有性质证明（本文命题 + 测试锚点双落）

| 命题 | 性质 | 测试锚点 |
|---|---|---|
| 014.1 / 014.6 / 014.7 / 014.8 | 检测延迟上界；退避无偏；MTTR 封顶；轮次不可抬升 | `watchdogService.test.js`(6)、`retryWithBackoff.test.js`(23)、`retryBudget.test.js`(9)、`retryRoundCap.test.js`(18) |
| 014.4 / 014.5 | 三值观测不制造假失败；探测互斥 | `watchdogService.test.js`(6) 部分覆盖；latch 本身见 G-3 |
| 014.9 / 014.10 / 014.13 | 动量有界 + 量化消漂；加法性；停机全序单值 | `momentum.test.js`(18) |
| 014.11 | 首达时有限性；S1 影子抑制 | `inertialRunService.test.js`(14) |
| 014.14 | 对冻结 `DEFAULTS` 的序理想（**非**跨迭代棘轮，见 P-13） | `planSchema.test.js`(15) |
| 014.15 / 014.16 | 租约互斥 + 不可变指纹；完成判据机械性 | `inertialRunService.test.js`(14)、`inertiaCompletion.test.js`、`inertialContinuation.test.js` |
| 014.17 / 014.18 / 014.19 / 014.20 | 四判定差分刻画；倒退最优先；终止性（含计数复位）；fail-safe 红线 | `restoreConvergenceVerifier.test.js`(20) |
| 014.21 / 014.22 | 传递闭包规模；guardRefactor 安全投影 | `selfSustainingInfra.test.js`(20) |
| 014.23 / 014.24 | 淬火去重 + L1 上界；commitGate 阻断面 | `selfSustainingInfra.test.js`(20) |
| 014.25 / 014.26 | 格公理 + fail-safe；L2 强制降级幂等 | `evoLevels.test.js`(24) |
| 014.27 | 哈希链防篡改可检测 | `evoLedger.test.js`(26)、`selfSustainingInfra.test.js:250` |
| 014.28 / 014.29 | 保守默认；SQLite 一致性边界 | `backupAssetPlan.test.js`(22)、`sqliteHotCopy.test.js`(22)、`backupNoRawDbCopy.test.js`(11)、`backupColdExport.test.js`(19) |
| 014.30 / 014.31 / 014.32 / 014.33 | 唤醒速率上界；监听内存上界 + 零误报；升级冷却；耐力视界 | `heartbeatCooldown.test.js`(17)、`bugSentinel.test.js`(15)、`healEscalationService.test.js`(19)、`goalEndurance.test.js`(41) |
| 014.34 / 014.35 / 014.36 / 014.37 | 删除三不；清理双护栏；截断诚实性；预警带仿射 | `orphanSweep.test.js`(11)×2、`diskCleanup.test.js`(17)、`diskAnalyze.test.js`(10)、`maintainerCockpit.test.js`(32) |
| 014.38 / 014.39 | 对账幂等 + 保守；单点损坏不致归零 | `deploy.ledger.test.js`(7)、`runners.test.js`(18) |

### 第二档：已实现但性质未证明（代码在，无测试断言对应该性质）

- **G-3 看门狗吸收态与 in-flight latch**：`_abandonedAt` 后永不重启、`_tickRunning` 互斥，
  均无测试断言。`tests/services/watchdogService.test.js` 仅 6 例，覆盖 start/stop/status/
  interval 归一化/constants/reset。⇒ 命题 014.3 / 014.5 由读码确认，未被测试锁定。
- **G-4 探测退避序列与头部注释不一致**：`watchdogService.js` 头部（`:12`）写「5s → 10s → 20s → max 60s」，
  代码实际 $b_k=\min(5000\cdot2^k,60000)$ = 5000/10000/20000/**40000**/60000，漏 40s 一档。
- **G-5 还原家族第四层未刻画**：`restoreConflictResolver._RESOLUTIONS` / `resolveRestoreConflicts`
  与 `agentRestorePlan` 有实现且 `core/scripts/tests/restoreConflictResolver.test.js`、
  `core/scripts/tests/agentRestorePlan.test.js` 在盘上存在，但「`firstHumanMove` 选取语义」
  「`residualConflicts` 计算方式」未被任何命题刻画。
- **G-6 三面镜子谓词表无独立测试**：`installIntegrity.CRITICAL_BUNDLE_PATHS`、
  `hydrationHealth._RULES` 与 `indeterminate` 位、`restoreReadiness._RULES` 均无独立测试文件，
  性质只经家族测试间接覆盖。**本回合实测修正路径**：
  `tests/services/restore/` 子目录下**只有** `index.test.js`(7) 与 `restore.test.js`(9) 两个文件；
  旧文档把另外五个文件也归到该子目录是错的，它们实际都在上一级 `tests/services/`（无 restore 子目录）：

  | 文件（真实路径） | 本回合实测条数 |
  |---|---|
  | `tests/services/restore/restore.test.js` | 9 |
  | `tests/services/restoreCompletenessCheck.test.js` | 11 |
  | `tests/services/restorePreflightCheck.test.js` | 15 |
  | `tests/services/restoreProvenanceCheck.test.js` | 22 |
  | `tests/services/restorePathPortabilityCheck.test.js` | 25 |
  | `tests/services/restoreArchiveExtractCheck.test.js` | 15 |

  （另：`tests/services/restore/index.test.js` 7 条，是家族门面测试。）
- **G-7 驾驶舱聚合语义未逐行核实**：`maintainerCockpit` 五检查的裁决聚合与
  `_attributeCycles` 措辞生成本回合未逐行读码；表中阈值族已核实（`:41-50`、`:462`），聚合语义未证。
- **G-8 deploy 子域几无数学**：除 `MAX_CAPTURE=4000` 外无重试/退避/健康判据常数；
  `deployLedger` 一次性对账，无租约、无心跳、无 TTL ⇒
  「进程被外部杀掉后记录态要等下一次 `list` 才纠正」这一延迟无数学刻画。
- **G-9 management 装配点零算法**：`services/management/index.js` 仅 `module.exports`
  DI 绑定（`apiKeyPool`/`customProviderRegistrar`/`visionEndpointStore`），
  本域建模价值几乎全在 maintenance / backup / deploy 三支。
- **G-10 动量签名的截断哈希**：`argsDigest=_sha12(...)` 取 sha256 的 **hex 串前 12 字符
  = 48 bit**（`inertialRunService.js:41-47`：`digest('hex').slice(0, 12)`）⇒
  理论可碰撞导致漏判 repeat；生日界约 $2^{24}\approx1.68\times10^{7}$ 个不同参数即可能撞上。
  无测试覆盖碰撞场景。
  > **旧文档订正**：原写「96-bit」，比真实值高 $2^{48}$ 量级，碰撞风险被严重低估。
- **G-11 `goalEndurance` 闲置退役锚点曾张冠李戴**：`KHY_GOAL_IDLE_MS=0` 关停 12h 闲置退役的
  真实位置是 `:8`（12h 默认值，`goalCore.GOAL_DEFAULT_IDLE_MS`）与 `:144/179/189/201`
  （推荐 env 与评估器）；`:13-15` 讲的是 token 侧。已在命题 014.33 订正，此处留痕。
- **G-12 `baseSelfCheckService` 的 watchdog 调用点曾指错段**：`triggerRecovery` 的真实调用在
  `_checkDaemonWatchdog`（`:453-473`，调用点 `:465`，注释 `:459`）；旧文档写的 `:391-393`
  是插件 doctor 错误聚合段。已在 §2 接入点订正，此处留痕。

### 第三档：仅是提案，**不得当事实引用**

- **P-1 全域可用性账面**：代码中**不存在**任何把事件流聚合成 `uptime`/`MTBF`/`MTTR`/`A` 的地方。
  §0 的 $\boxed{A(\pi)}$ 与 §2 的 $T_{\text{detect}}$/$T_{\text{repair}}$ 是**建模提案**。
  watchdog 每次尝试都写 `writeHealAudit` + `healAuditService.logHealEvent`，
  `retryWithBackoff` 有 `onRetry` 遥测——数据源**可能**已存在
  （未读 `services/healAuditService.js` / `utils/healAudit.js` 确认其是否带可聚合的时长字段），
  **聚合器确定不存在**。
- **P-2 看门狗退避加 jitter**：对比 `retryWithBackoff` 的 ±100% 全抖动，
  watchdog 的 $b_k$ 无抖动 ⇒ 同机多进程同步重启仍可构成重启风暴。加 jitter 是提案。
- **P-3 动量常数的样本校准**：`stopBelow=0.2` 与五个 delta 常数全是拍值，无首达时间分析、
  无校准样本；S1 明确「S2 按样本校准后启用」，校准机制未实现 ⇒ decay 至今永不停车，
  `firstDecayStopSeq` 只进 disclosures。**是否已有生产消费者读取做统计，未确认。**
- **P-4 `STALL_LIMIT` 的 env 化**：本域唯一硬编码且不可 env 调的防循环阈值，
  对比 `maintainerCockpit` 那批阈值全走 `KHY_MAINTAIN_*`；调灵敏度当前要改源码。env 化是提案。
- **P-5 依赖图扩面**：当前只解析相对引用 ⇒ 传递闭包系统性低估真实影响面
  （`dependencyImpactScanner.js:13` 自述「第三方包与内置模块刻意忽略」）。扩图是提案。
- **P-6 封装裂缝**：`selfSustainingInfra/index.js:92-93` 直接调用
  `this.quencher._publicSymbols` / `_functionNames` 两个私有方法。提取公开 API 是提案。
- **P-7 `backupAssetPlan` 存量缺陷（未修）**：`taskboard.db` 的 `rel` 是裸名，
  `path.join` 后指向数据家根，与库真实位置（`T0-authoritative/state/`）不一致；
  注释明说「那是存量问题，不在本 phase 修」。**不得当作已修事实引用。**
- **P-8 文档漂移**：[DESIGN-ARCH-030] 标 superseded（`self_healer.js` / `entry.js` /
  `packaging/self-heal` 已不在仓库），其「目标机自愈」结论不可当事实引用；
  [DESIGN-ARCH-037] 标 `IMPL-STATUS: todo` 而 `evoEngine` 代码已存在且被 `dualTrackForge` 消费。
- **P-9 $|\mathcal{K}|$ 无解析上界** ⇒ 命题 014.19 的界分两层说：**给定初始快照**时
  $L\le(q+1)V(s_0)+q$ 可算（$V(s_0)$ 由 `_unresolvedKeys` 直接读）；**不读快照的先验统一界**
  需要 $|\mathcal{K}|$ 的上界，而代码未给出 ⇒ 那一层仍是存在性的。给出可算上界是提案。
- **P-10 `orphanSweep` 上限与实测样本差 27 倍**：`DEFAULT_MAX_SWEEP=50000` vs 注释自述
  「真实累积样本约 1.8k 目录」，且无任何触及上限的实测记录。
- **P-11 本回合未运行任何测试**：所有测试条目仅确认文件在盘 + 逐条计数
  （`Select-String "^\s*(test|it)\("`），未确认当前全绿；runner 混用
  （`tests/services/watchdogService.test.js` 用 `describe/it`，
  `tests/inertia/momentum.test.js` 用 `test(`），未逐条判定 node:test 还是 jest。
- **P-12 终势的权重与跨域同一性均无载体**（本回合新增）：
  (a) 旧 §13.3 的 $\kappa_1,\kappa_2$ 代码里不存在，已改为无权
  $\Phi=|U|+\mathbf{1}[\neg(\text{三镜全绿})]$；
  (b) 旧文档写的「inertia completion 探针退出码 0 $\iff\Phi=0$」两侧自变量不同构
  （探针退出码 vs 三镜快照），该等价已删。要把它立起来，需先定义
  「探针退出码 → 三镜快照」的映射，代码中不存在。
- **P-13 跨迭代权限棘轮未实现**（本回合新增）：命题 014.14 的棘轮参照物是冻结 `DEFAULTS`
  而非上一版计划——`validatePlan(plan)` 单参数（`planSchema.js:145`），
  全仓唯一调用点 `inertialRunService.js:216` 也只传一个计划 ⇒ 链路里没有「上一版」这个量。
  后果：`turns=10` 之后提交 `turns=40`（= `DEFAULTS`）照样通过，
  「自主权限随迭代单调不增」目前只是「不超过出厂默认」。
  要立起来需给 `validatePlan` 传第二参照物（上一版计划本体或其预算快照），该参数不存在。
  另注：`DEFAULTS` 冻结保证的是**参照物**不变，不是**计划**不变。

---

## 15. 零硬编码原则

所有阈值/权重/时间片/格位经 **env + 命名常量默认值**，默认值与旧行为逐点等价。

**走 env 的（可调，均带 clamp）**：
`KHY_WATCHDOG_INTERVAL`（clamp $[5000,300000]$）·
`KHY_CLEAN_{DEFAULT_AGE_HOURS,KEEP_RECENT_HOURS,MAX_SCAN_DEPTH,MIN_PATH_SEGMENTS}` ·
`KHY_MAINTAIN_{AUDIT_MAX_FILES,GIT_TIMEOUT_MS,MAX_FILE_BYTES,GOD_WARN_PCT,SCC_DRIFT_MAX_RATIO}` ·
`KHY_ORPHAN_SWEEP` / `KHY_ORPHAN_SWEEP_MAX` ·
`KHY_HEAL_ESCALATION` / `KHY_HEAL_ESCALATION_L2` / `KHY_HEAL_ESCALATION_COOLDOWN_HOURS` ·
`KHY_BUG_SENTINEL` / `KHY_BUG_SENTINEL_WINDOW_MS` / `KHY_BUG_SENTINEL_THRESHOLD` ·
`KHY_GATEWAY_MAX_TOTAL_ATTEMPTS` · `KHY_UNATTENDED_RETRY` ·
`KHY_DISKANALYZE_CATALOG` / `KHY_DISKANALYZE_REPORT` ·
惯性单各 `budget` / `decay` 字段（只许**对冻结出厂默认**收紧，见命题 014.14 与 §14 P-13）。

**硬常量（不可 env 抬高）**：
`MAX_RETRY_ROUNDS=10`（理由写在 `retryBudget.js:23`：「可被 env 抬高的上界等于没有上界」）·
`HEARTBEAT_FAILURE_THRESHOLD=3` · `MAX_RESTART_ATTEMPTS=5` · `STALL_LIMIT=2` ·
`L2_DOWNGRADE_TO='L0'` · `L2_VALIDATION_STEPS=3` · `MAX_RECORDS=200` ·
`DEFAULT_MAX_SWEEP=50000` · `MAX_CAPTURE=4000` · `DEFAULT_TARGET_HOURS=72` ·
`DEFAULT_MIN_WAKE_SPACING_MS=30000` / `DEFAULT_FLOOD_THRESHOLD=5`。

**逐点等价的字节回退语义**（每个 env 门都有「默认 = 旧行为」的退路）：
`KHY_ORPHAN_SWEEP` 关 → `sweepBundledOrphans` 返回 skipped 空结果，等于「不做深扫」，
把清理留给 `cli.py` 的顶层浅扫；`KHY_HEAL_ESCALATION` 关 → `escalate()` 直接短路，
字节回退「失败就是失败」；`KHY_GATEWAY_MAX_TOTAL_ATTEMPTS` 显式 `0/off/false/no` → `Infinity`，
逐字节回退今日行为；`KHY_BUG_SENTINEL=off` → `invariant` 退化为透传布尔、`tripwire` 不记录不告警。

**一个反向纪律**：上界类常量**不给 env 门**。`MAX_RETRY_ROUNDS` 之所以是硬常量而非 env，
是因为「上界本身就是用户拍板的产品约束」——可被 env 抬高的上界等于没有上界。
这是本域唯一一条与「全都可配」相反、且必须相反的原则。
