<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-008 | 阶段: 设计 -->
# 会话状态隔离与恢复：数学建模与实现映射（落地规格）

> 本文档是**落地后的形式化规格**：「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明了哪条性质、性质对应哪段代码」。它不讲动机、不复述背景、不承诺未落地的东西。
>
> **锚点根目录约定**（全文生效）：
> - 代码锚点以 `core/runtime/node/backend/src/` 为根（例：`services/domain/session/chatStateIsolation/index.js`
>   的全路径是 `core/runtime/node/backend/src/services/domain/session/chatStateIsolation/index.js`）；
> - **两个例外**：`bin/khy.js` 与 `server.js` 位于 `core/runtime/node/backend/` 根（**不在** `src/` 下），
>   这两个文件的锚点以 `core/runtime/node/backend/` 为根；
> - 测试锚点以 `core/runtime/node/backend/` 为根（例：`tests/sessionTopology.test.js`）；
> - 与源码同目录的伴随测试写作 `src/services/domain/.../xxx.test.js`；
> - 守卫脚本以仓库根 `D:/Portable/1-code/Khyaihub/` 为根。
>
> 符号 $g(s,a,s')$ 与 $\Phi$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1 的定义，本文只声明本域新增的部分。
>
> **本轮亲自复核并修正的两处勘察结论**（原文勘误，非本篇新增主张）：
> 1. `createStartupFsm` **有**生产消费者：`bin/khy.js:125`（31 处 `fire` 站点，:1496–:2489）
>    与 `server.js:70`（:90/:143/:283/:895/:2063/:2084），并经 `domain/state/stateMachine/debugLog.js`
>    的 `attachDebugLog` 挂载；`createAgentLifecycleFsm` 由 `src/coordinator/processAgent.js:86`
>    与 `src/services/cliAgentRunner.js:374` 消费。二者均非「已设计未接线」。
> 2. `tools/_fileLock.js` **有**行为覆盖：`tests/fileLock.test.js`（18 条 `node:test`），
>    含 8 个 fork 子进程对同一文件读-改-写的跨进程互斥实证。
>
> **本轮对抗复核后的修正说明**（2026-11-30，逐条对应复核清单）：命题 008.1 的形式化由
> 「Commit 不含 role=assistant」改为「Commit 不新增任何消息」（前者按字面为假，见 §2.2）；
> §2.1 的滑窗公式与命题 008.3 修正差一错误（窗宽恰为 $k$ 而非 $k+1$）；§0 的 S1 与 §10.3 的
> $\Phi$ 等式由全状态 $S$ 收缩到历史分量 $H$（本域回滚只复位 $H$，见台账 I-14）；
> 命题 008.11 改为逐机器表述并撤回收敛态全集 $T$；命题 008.33 补上「带 id」前件并撤回「充要条件」；
> 命题 008.34 把 `.bak` 从必然产物降为 best-effort；命题 008.26 补全读出函数的定义域并剥离出真正的
> 判别式 $\mathrm{sched}$；命题 008.29 补上「异机 + 无 pid」第四条路径；§8.1 互斥式拆成 M1/M2 两条；
> 台账 I-12 删去一个数学上不可达的故障模式。凡未修对而移入台账者，均在 §11.2 以 I-14…I-17 显式登记。

---

## 0. 一页纸总览

本域在数学上是**三样东西叠加在一台求解器上**：消息序列上的事务型提交协议、部分确定性
转移系统的 fail-soft 补全、由反向边反推的森林。三者共用同一个目标——**让「一次失败」
在结构上不可能污染后续任何一轮**。

$$
\boxed{\;
\begin{aligned}
&\textbf{目标：}\quad \forall t:\ \ \mathrm{Next}(S_t, r_t)=\mathcal T(S_t, r_t)\ \ \wedge\ \ \mathrm{Pollution}(S_{t+1})=0\\[2pt]
&\textbf{s.t.}\quad
\text{(S1 原子性)}\ \ \mathrm{err}(r_t)\ \Rightarrow\ H_{t+1}\preceq H_{t-1}\ \wedge\ \text{本轮零新增}\\[2pt]
&\phantom{\textbf{s.t.}\quad}
\text{(S2 良构)}\ \ \forall i,(q,e,q')\in\delta_i:\ q,q'\in Q_i\,;\ \ \delta_i^\*(q,e)=\bot\Rightarrow q\text{ 不变}\\[2pt]
&\phantom{\textbf{s.t.}\quad}
\text{(S3 无环)}\ \ \mathrm{Forest}=(V,E)\ \text{无环}\ \wedge\ \exists!\ \mathrm{label}:V\to\mathbb N\times\mathbb N\\[2pt]
&\phantom{\textbf{s.t.}\quad}
\text{(S4 互斥)}\ \ \forall k:\ \#\{\,i:\mathrm{mkdir}_i(k)=1\,\}\le 1\\[2pt]
&\phantom{\textbf{s.t.}\quad}
\text{(S5 无损)}\ \ \mathrm{Repair}\ \text{保 tool\_call/tool\_result 配对}\ \wedge\ \text{原子替换（}\texttt{.bak}\text{ best-effort）}
\end{aligned}
\;}
$$

其中 $S=(H,\mu,\pi)$ 是会话状态（历史、metadata 三槽、拓扑位置），$r$ 是一轮模型调用的最终结果，
$\mathcal T$ 是本域的转移函数，$\mathrm{err}$ 是结构化判错谓词，$\preceq$ 是序列的前缀序。

> **S1 是分量级性质，不是全状态性质。** 本域唯一的回滚机制只复位 $H$ 一个分量
> （`chatStateIsolation/index.js:66` 的单语句 `messages.length = historyMark`），
> $\mu$ 与 $\pi$ 一个字节不被恢复；故 $S_{t+1}=S_{t-1}$ 作为全状态等式**不成立**，
> 成立的是 $H_{t+1}\preceq H_{t-1}$。完整论证与登记见 §10.3 与台账 I-14。
> 同理 S4 的「互斥」只针对**真获取**（`mkdirSync` 成功）；同进程重入是设计意图，拆成 M1/M2 见 §8.1。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 原子轮提交 | 序列 $\mathcal M^\*$ 上的二段事务 | 失败轮零新增消息（S1） | `domain/session/chatStateIsolation/index.js` | `src/services/domain/session/chatStateIsolation/index.test.js`（10 条） |
| 孤儿轮回滚 | 尾部单元素删除（引用相等守卫） | 只撤一条，绝不回滚整轮 | `cli/aiSession.js` | 无专属单测（经 `cli/aiChatCore.js` 四处调用点间接在产） |
| 显式 FSM | 部分转移系统 $\delta_i$ 补全为全函数 $\delta_i^\*$ | 非法转移保态；吸收态不可逃逸（逐机器，S2） | `domain/state/stateMachine/fsm.js` | `src/services/domain/state/stateMachine/startupPhases.test.js`（12 条） |
| 环形缓冲 | 模运算写指针 $p\leftarrow(p+1)\bmod L$ | $O(1)$ 有限记忆（$L=50$） | 同文件 `_pushHistory` / `getHistory` | 无覆盖（台账 I-1） |
| 会话森林 | 反向边反推的有根森林 + DFS 前序标号 | 无环、无孤儿丢失、标号唯一确定（S3） | `utils/sessionTopology.js` | `tests/sessionTopology.test.js`（20 条） |
| 三槽 | 带策略投影的标号同态 | insight 只读一次；memory 绝不入注入集 | `utils/sessionSlots.js` | `tests/sessionSlots.test.js`（17 条） |
| fork 规划 | 身份字段的剥离投影 | 子节点 uuid 与溯源链自铸 | `domain/session/session/sessionForkPlan.js` | `tests/services/session/sessionForkPlan.test.js`（5 describe） |
| 新近度分类 | 分段常值分类器（无滞回） | $\alpha_1=1\text{h},\alpha_2=7\text{d}$ 两边界三分 | `domain/session/session/sessionForestService.js` `_deriveStatus` | 无（台账 I-7） |
| 跨实例锁 | 命名空间上的原子 test-and-set | 互斥 + 僵尸可回收 + 硬超时（S4） | `tools/_fileLock.js` | `tests/fileLock.test.js`（18 条） |
| 文件修复 | 最大一致子序列 + 最大可解析前缀 | 配对完整 + 原子替换（`.bak` best-effort，S5） | `services/sessionFileRepair.js` | `tests/services/sessionFileRepair.test.js`（9 条）+ `tests/services/sessionFileRepairWiring.test.js` |

**统一性论断**：本域所有局部度量最终只做三件事——折进 $J$、升级为 $J$ 的**约束**、或兑现为
终势 $\Phi$。回滚把「重放一次被污染的上下文」的 $\Delta\text{tok}$ 压成 $0$；FSM 的吸收态与
森林的无环性不是优化项而是**可行域收缩算子**（与 CB-SSP 的 $\Pi_{\mathcal C}$ 同构）；
而「失败轮绝不在历史上留下痕迹」正是 $\Phi(s_T)$ 在本域的主要形态——它保证失败不累积进终势
（**在历史分量上**；全状态等式见台账 I-14）。**本域与 CB-SSP（期望代价最小化）
的分工差异在于：CB-SSP 在随机路径上求期望最小，本域在单条确定性路径上排除一类状态。**

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $S$ | 会话状态 $=(H,\mu,\pi)$（历史、metadata 三槽、拓扑位置） | `queryEngine` 的 `this._messages` / `aiSession` 的 `_chatState.messages` |
| $H\in\mathcal M^\*$ | 会话历史（消息序列） | 同上；`sessionPersistence` 的 JSONL 权威链 |
| $m_u,m_a$ | 本轮 user / assistant 消息 | `queryEngine.js:377` push；`chatStateIsolation/index.js:77` push |
| $\ell$ | 轮前 LSN 快照（本轮 user 消息的下标） | `queryEngine.js` `_turnHistoryMark`（:264 初始化、:385 赋值） |
| $k$ | 历史窗口上限（滑窗宽度） | `queryEngine.js:38` `MAX_HISTORY = 30`；`aiSession.js:30` `MAX_HISTORY = resolveMaxHistory(env)` |
| $\preceq$ | 序列前缀序（$A\preceq B\iff\exists C: B=A\oplus C$） | 用于 S1 与命题 008.1 的精确表述 |
| $\epsilon(r)$ | 结构化判错谓词 | `chatStateIsolation/index.js` `isErrorTurn`（取 `errorType`/`error_code` 的 truthy 语义） |
| $\mathrm{text}(r)$ | 本轮最终回复文本 | `commitTurn` 的 `opts.reply`，经 `String(reply \|\| '')` |
| $\delta_i\subseteq Q_i\times\Sigma_i\to Q_i$ | 第 $i$ 台机器声明的部分转移表 | 四张 `*_TRANSITIONS`（`startupPhases` / `agentLifecycle` / `toolLoopPhases` / `replPhases`） |
| $\delta_i^\*$ | fail-soft 补全后的全函数 | `fsm.js` `FiniteStateMachine.fire` |
| $\bot$ | 「未定义转移」哨兵，保态 | `fire` 返回的 `{ ok: false, to: from }` + 历史里的 `{ illegal: true }` |
| $L$ | 环形缓冲容量，恒 $50$ | `fsm.js:24` `DEFAULT_HISTORY_LIMIT` |
| $T_i\subseteq Q_i$ | 第 $i$ 台机器的吸收态集合（表中**无行**的态） | 见 §4.3；**不存在**单一 $T$ 使 $Q\setminus T$ 良构（$Q_i$ 之间不互斥） |
| $V$ | 会话节点集 | `sessionPersistence.listPersistedSessions` 产出的记录 |
| $\mathrm{parent}:V\to V\cup\{\bot\}$ | fork 反向边（child → parent） | 会话 metadata 的 `forkedFrom` |
| $\mathrm{depth},\mathrm{index}$ | DFS 前序标号 | `utils/sessionTopology.js` `buildForest` |
| $\preceq_{\!R}$ | 稳定全序键（渲染确定性，$a\preceq_R b$ 见命题 008.16） | 同文件 `_byRecency` |
| $\sigma$ | 三槽集合 $\{\texttt{systemPrompt},\texttt{insight},\texttt{memory}\}$ | `utils/sessionSlots.js` `SLOT_NAMES` |
| $I\subsetneq\sigma$ | 注入集，刻意不含 memory | 同文件 `INJECTABLE_SLOTS` |
| $B$ | 槽文本上限 $\{8000,4000,4000\}$ | 同文件 `SLOT_MAX` |
| $\kappa(P)$ | 文件锁键 $=\mathrm{SHA256}(\mathrm{lc}(P))[0:32]$ | `tools/_fileLock.js` `_lockPaths` |
| $H_b,S$ | 心跳周期 $5000\,\mathrm{ms}$、陈旧阈 $15000\,\mathrm{ms}=3H_b$ | 同文件 `HEARTBEAT_MS` / `STALE_MS` |
| $\Theta_\text{lock}$ | 获取超时硬顶 $30000\,\mathrm{ms}$ | 同文件 `DEFAULT_TIMEOUT_MS` |
| $\Theta$ | 争用退避随机变量，支撑集 $\{25,\dots,249\}\,\mathrm{ms}$ | 同文件 `POLL_MIN_MS` / `POLL_MAX_MS`（:289） |
| $\alpha_1,\alpha_2$ | 新近度分段阈值 $1\text{h}$ / $7\text{d}$ | `sessionForestService.js` `_statusThresholds` |
| $N$ | consolidate 节拍：每 $N=5$ 轮蒸馏一次 memory | 同文件 `_consolidateEvery` |
| $T_\text{ttl}$ | 森林 SWR 缓存 TTL $=15000\,\mathrm{ms}$ | 同文件 `_FOREST_TTL_MS` |
| $C$ | 轮次轨迹封顶 $=14$ | `domain/state/stateMachine/turnPhaseTracker.js` `TRAIL_CAP` |
| $g(s,a,s')$ | 单步代价（五分量加权和） | 继承 CB-SSP §1；本域只贡献其分量 |
| $\Phi(s_T)$ | 终端势 | 继承 CB-SSP §1；本域的形态见 §10 |

---

## 2. 构件一 —— 序列 $\mathcal M^\*$ 上的原子轮提交（S1）

### 2.1 定义

把会话历史看作有限消息序列 $H\in\mathcal M^\*$，一轮模型调用产出结果 $r$。判错谓词是**结构化**的
（不匹配文案，只读 `errorType` / `error_code`）：

$$
\epsilon(r)=\mathbf 1\big[\,r\in\mathrm{Obj}\ \wedge\ \big(r.\texttt{errorType}\ \vee\ r.\texttt{error\_code}\big)\,\big],
\qquad
\mathrm{err}(r)\triangleq \epsilon(r)=1
$$

提交操作是一个**二段原子函数** $\mathrm{Commit}:\mathcal M^\*\times R\times\mathbb N\times(\mathbb N_{\ge0}\cup\{\bot\})\to\mathcal M^\*$：

$$
\mathrm{Commit}(H,r,k,\ell)=
\begin{cases}
H[\,0:\ell\,] & \mathrm{err}(r)\ \wedge\ \ell\in\mathbb Z_{\ge0}\ \wedge\ \ell\le|H|\\[2pt]
H & \mathrm{err}(r)\ \wedge\ \neg(\ell\in\mathbb Z_{\ge0}\wedge\ell\le|H|)\\[2pt]
(H\oplus m_a)[\,-k:] & \neg\mathrm{err}(r)\ \wedge\ \mathrm{text}(r)\ne\emptyset\ \wedge\ k\in\mathbb Z_{>0}\ \wedge\ |H|+1>k\\[2pt]
H\oplus m_a & \neg\mathrm{err}(r)\ \wedge\ \mathrm{text}(r)\ne\emptyset\ \wedge\ \neg(k\in\mathbb Z_{>0}\wedge|H|+1>k)\\[2pt]
H & \neg\mathrm{err}(r)\ \wedge\ \mathrm{text}(r)=\emptyset
\end{cases}
$$

其中 $\oplus$ 是序列拼接，$A[-k:]$ 是保留末 $k$ 个元素的尾部切片。
**代码次序是先 push 后截断**（`index.js:77` push，:78-84 判 `messages.length > maxHistory` 后
`slice(-maxHistory)` 重推），故数学上也必须写成 $(H\oplus m_a)[-k:]$ 而不是 $H[-k:]\oplus m_a$——
这两者差一个元素（见命题 008.3）。

### 2.2 命题

**命题 008.1（失败轮零新增——安全性属性）.**
$$\mathrm{err}(r)=1\ \Rightarrow\ \mathrm{Commit}(H,r,k,\ell)\preceq H\quad\big(\Rightarrow\ \#\{m:\text{本轮新增}\}=0\big)$$
*证明要点*：`commitTurn` 在 `isErrorTurn(finalResult)` 为真时**先于任何 push** 返回
（`index.js:62-70`），控制流不经过 `messages.push(...)`（:77）。两个错误分支的返回值分别是
$H[0:\ell]$（$\ell\le|H|$）与 $H$，都是 $H$ 的前缀，故新增消息数为 $0$。这是结构性不可能，不是概率保证。

**为什么原稿的写法是错的**：原稿写作 $\neg\exists m\in\mathrm{Commit}(H,r,k,\ell):\mathrm{role}(m)=\texttt{assistant}$，
按字面为假——$\mathrm{Commit}$ 在错误轮返回的是**既有**会话历史（$H[0:\ell]$ 或 $H$），
任何发生过成功轮次的会话其 $H$ 里本来就含 role=assistant 的消息，Commit 原样返回它们。
被测试钉住的也不是角色而是**文案**：`index.test.js:87` 的用例断言
`!m.some(x => String(x.content).includes('抱歉'))`——查的是内容，不是角色。
故本篇的安全性属性应表述为「Commit 不新增任何消息」；「兜底文案不入史」是它在该测试夹具下的
内容层推论。$\square$

**命题 008.2（失败轮原子回滚到 LSN）.**
$$\mathrm{err}(r)=1\ \wedge\ \ell\in\mathbb Z_{\ge0}\ \wedge\ 0\le\ell\le|H|\ \Rightarrow\ |\mathrm{Commit}(H,r,k,\ell)|=\ell$$
*证明要点*：唯一回滚入口是 `index.js:66` 的单语句 `messages.length = historyMark`。
$\ell$ 取自 `queryEngine.js:385` 的 `this._turnHistoryMark = this._messages.length - 1`，
即 user push **且** maxHistory trim 之后的位置，故 $\ell$ 恒为尾部下标（trim-safe），
且置长度到 $\ell$ 会把下标 $\ell$ 处的本轮 user 消息一并撤回。$\square$

**命题 008.3（成功轮提交 + 滑窗保尾；窗宽恰为 $k$）.**
$$k\in\mathbb Z_{>0}\ \wedge\ |H|+1>k\ \Rightarrow\ \mathrm{Commit}(H,r,k,\ell)=(H\oplus m_a)[-k:]=H[\,|H|+1-k:\,]\oplus m_a,\qquad |\mathrm{Commit}|=k$$
*证明要点*：`index.js:78-84` 的截断只在 `Number.isInteger(maxHistory) && maxHistory > 0` 时发生。
此时 $|H\oplus m_a|=|H|+1\ge k+1$，`slice(-k)` 保留的恰是末 $k$ 个元素，即从 $H$ 的开头
丢掉 $|H|+1-k\ge1$ 条；等价写法是 $H[-(k-1):]\oplus m_a$（因为 $|H|+1-k=|H|-(k-1)$）。
末元素恒为本轮 $m_a$。

**原稿的差一错误**：原稿写作 $H[-k:]\oplus m_a$，按该式 $H[-k:]$ 有 $k$ 个元素、接上 $m_a$ 得
$k+1$ 个——恰好冲破它要执行的窗口上界 $k$。而命题的前提 $|H|+1>k$（即 $|H|\ge k$）恰是该式错的那个
区间。**计量口径**：本域一切「条数」读数（$k=30$ 历史窗、$L=50$ FSM 轨迹、$C=14$ 轮次轨迹）
以及折进 $\lambda_\text{tok}\Delta\text{tok}$ 的 token 计量，都按修正后的 $k$ 计，不是 $k+1$。

**$k\notin\mathbb Z_{>0}$ 时不截断**：$k=0$ 或 $k=3.5$ 时 `Number.isInteger(k) && k>0` 为假，
Commit $=H\oplus m_a$（长度无界）——这正是测试 `maxHistory 非整数或非正数不截断（实测：3.5 与 0 都放行）`
钉住的形态。故命题 008.3 的前提必须含 $k\in\mathbb Z_{>0}$，漏掉它则结论在 $k=0$ 时反例。$\square$

**命题 008.4（非法 LSN 的保守防呆）.**
$$\ell\notin\mathbb Z_{\ge0}\ \vee\ \ell>|H|\ \Rightarrow\ \mathrm{Commit}(H,r,k,\ell)=H\ \wedge\ \mathrm{rolledBack}=\texttt{false}$$
*证明要点*：`index.js:65` 的合法域守卫失败时落到 `index.js:69` 的 `{ persisted:false, rolledBack:false }`，
数组一字节未改。设计取向是**至少不落兜底文案**（命题 008.1 仍成立，因为连 push 都没执行），
而「是否撤回孤儿 user」让位于「绝不因坏 mark 误删历史」。这是 fail-soft 方向：宁可留一条孤儿 user，
不可错删前轮。$\square$

**命题 008.5（$\ell=|H|$ 是合法的零撤回点，但返回值语义误导）.**
$$\ell=|H|\ \Rightarrow\ \mathrm{rolledBack}=\texttt{true}\ \wedge\ |H'|=|H|$$
*证明要点*：$\ell\le|H|$ 的合法域含等号（`index.js:65`），而 `length = length` 是恒等操作。
**这是已登记的数值缺陷，不是设计**：调用方若据 `rolledBack` 记账会对不上——见台账 I-2。$\square$

**不变量/复杂度.** 回滚是 $O(1)$（单次 `length` 赋值，无逐元素删除）；滑窗是 $O(k)$（一次 slice + 重推）；
判错是 $O(1)$（两次属性读取）。**零 IO、零依赖、就地变异调用方数组**（`index.js:77` 不重绑引用），
故调用方持有的引用始终有效——这条由测试直接钉死。

**测试锚点.** `src/services/domain/session/chatStateIsolation/index.test.js`（10 条 `node:test`）逐条钉死：
- 命题 008.1：`commitTurn: 失败轮回滚到 historyMark，撤回本轮 user 且不落兜底文案` 断言
  `!m.some(x => String(x.content).includes('抱歉'))`——**内容**谓词，非角色谓词（见 §2.2 的修正说明）；
- 命题 008.4：`commitTurn: 失败轮 + 非法 historyMark → 不回滚也不落文案，数组原样` 对
  `[-1, 1.5, 99, undefined, null, '0']` 六个坏值一律断言 `{persisted:false, rolledBack:false}` 且 `deepEqual(m, snap)`；
- 命题 008.5：`commitTurn: historyMark === 当前长度是合法边界（rolledBack:true 但零撤回）` 如实钉死；
- 命题 008.3：`commitTurn: maxHistory 截断保留末尾切片`（截掉的是最前面的 `u0`）与
  `commitTurn: maxHistory 非整数或非正数不截断（实测：3.5 与 0 都放行）`；
- 判错谓词：`isErrorTurn: errorType 或 error_code 任一存在即判错误轮`（含假值 `''`/`0` 不命中）、
  `isErrorTurn: 非对象输入一律 false，绝不抛`；
- 提交契约：`commitTurn: 非数组输入返回双 false，不尝试变异`、`commitTurn: 成功轮 push assistant 并保持调用方数组引用`、
  `commitTurn: 空回复不落历史（含数字假值与字符串化边界）`——注意 `reply: 123` 经 `String()` 变成 `'123'` **会**落历史。

**接入点.** `services/domain/session/chatStateIsolation/index.js` → `isErrorTurn` / `commitTurn`；
调用方 `services/queryEngine.js:772` 与 `:1103`（两处 commit 站点，`historyMark: this._turnHistoryMark`）；
模块登记 `services/domain/session/chatStateIsolation/khy.module.json`（`lifecycle.stage = "staged"`、`fanIn = 1`）。

---

## 3. 构件二 —— 孤儿轮的外科删除：尾部单元素删除（前轮耐久性）

### 3.1 定义

`queryEngine` 的账本与 CLI 的**权威历史**是两份不同的东西：前者管 toolUseLoop 的轮次账，
后者（`aiSession._chatState.messages`）是真正喂给模型的东西。后者上的回滚是**引用相等**的尾部删除：

$$
\mathrm{Uncommit}(H,m)\triangleq
\begin{cases}
H[\,0:|H|-1\,] & H[|H|-1]=m\\[2pt]
H & \text{otherwise}
\end{cases}
$$

### 3.2 命题

**命题 008.6（只撤一条，绝不回滚整轮）.**
若第 $t$ 轮开始前 $H_{t-1}$ 已含若干已完成工具迭代留下的消息，且本轮只追加了单条 $m$，
则 $\mathrm{Uncommit}(H_{t-1}\oplus m,\,m)=H_{t-1}$，即**前序工具迭代原样保留**。
*证明要点*：`aiSession.js:358-363` 的双重守卫——`_chatState.messages.length > 0` 且
`_chatState.messages[_chatState.messages.length - 1] === committedMsg`（**引用相等**，不是内容相等），
命中才 `pop()`。引用相等保证了「要删的正是本 call 刚追加的那一个对象」，即使内容与更早的某条相同
也不会误删。$\square$

**命题 008.7（scope switch 软超时期间不撤）.**
$$
\mathrm{\_scopeSwitching}\ \wedge\ (t-t_\text{switch})<\texttt{SCOPE\_SWITCH\_TIMEOUT\_MS}=3000\ \Rightarrow\ \mathrm{Uncommit}\equiv\mathrm{id}
$$
*证明要点*：`aiSession.js:351-357` 在任何数组操作之前返回。切换作用域时历史正在被别处重写，
此时删尾部是不可救药的（删错的概率远大于删对的收益），故选择 no-op。$\square$

**命题 008.8（两层回滚互补且不可互相替代）.** `chatStateIsolation` 用**下标**（LSN）回滚，
作用于 `queryEngine._messages`；`_uncommitOrphanTurn` 用**引用**回滚，作用于 CLI 权威历史。
下标法能一次撤回「本轮 user + 本轮可能的多条工具迭代」，引用法只撤一条但绝不碰前序。
二者商关系不同，覆盖的失败形态不同。

**不变量/复杂度.** $O(1)$（一次下标读取 + 一次 `pop`）。零 IO。

**测试锚点.** **无专属单测文件**。该函数经依赖注入进入 `cli/aiChatCore.js`：
`:128` 声明、`:237-238` 注入、`:2109` 记录 `_turnCommittedMsg`，四个消费点为
`:3784` / `:3860` / `:3937` / `:4086`（取消/失败路径）。注入方为 `cli/ai.js:645` 与 `:723`。
`cli/aiChatCore.js:2101-2108` 的注释自述「un-commit ONLY this one message … never the prior
tool iterations that carry mission progress」——即命题 008.6 的**设计声明**，无测试执行它（台账 I-3）。

**接入点.** `cli/aiSession.js` → `_uncommitOrphanTurn`（:347）/ `MAX_HISTORY`（:30）/ `SCOPE_SWITCH_TIMEOUT_MS`（:56）；
`cli/aiChatCore.js` → 注入点与四调用点；`cli/ai.js` → `:645` / `:723` 的 deps 注入。

---

## 4. 构件三 —— 部分确定性转移系统的 fail-soft 补全（S2）

### 4.1 补全为全函数

**定义.** 四张声明表各自给出一个**部分**转移函数 $\delta_i\subseteq Q_i\times\Sigma_i\to Q_i$
（下标 $i$ 标识机器）。`fsm.js` 把每一张补全为一个**全函数**，未定义处映到一个保态哨兵：

$$
\delta_i^\*:Q_i\times\Sigma_i\to Q_i\cup\{\bot\},\qquad
\delta_i^\*(q,e)=
\begin{cases}
\delta_i(q,e) & (q,e)\in\mathrm{dom}(\delta_i)\\[2pt]
\bot & \text{otherwise}
\end{cases}
\qquad
\delta_i^\*(q,e)=\bot\ \Rightarrow\ q'=q
$$

> **四台机器的 $Q_i$ 不互斥**（如 `running` 同现于 startupPhases 与 agentLifecycle，
> `interrupted` 同现于 toolLoopPhases 与 replPhases），故不存在单一 $Q$ 使 $Q\setminus T$
> 成为良构的集合运算。本篇一切涉及状态集合的等式一律带机器下标；这是对原稿
> 「$T\subseteq Q$ + $Q\setminus T$」写法的修正（原稿的 $T$ 是四机的并集，与不互斥的 $Q_i$ 无法配平）。

**命题 008.9（非法转移永不抛、状态不变、只落痕）.**
$$\delta_i^\*(q,e)=\bot\ \Rightarrow\ \mathrm{getState}()=q\ \wedge\ \mathrm{fire}(e)=\{\texttt{ok:false},\texttt{from}:q,\texttt{to}:q\}$$
*证明要点*：`fsm.js:130-137`——`row[event]` 取到 `undefined` 时走 illegal 分支：
`_pushHistory({ illegal: true, from, event, at, meta })`（:135）后直接 `return`，**不触碰 `this._state`**（:139 才赋值）。
这是影子观测层的红线：观测者永远不可能通过一个坏事件把宿主热路径搞崩。$\square$

**命题 008.10（构造期封闭性校验）.**
$$\forall i,\forall(q,e,q')\in\delta_i:\ q\in Q_i\ \wedge\ q'\in Q_i,\qquad\text{否则构造抛 }\texttt{TypeError}$$
*证明要点*：`fsm.js:34-54` 的 `buildTable` 对每个 `from` 查 `stateSet.has(from)`（:37-39），
对每个 `to` 查 `stateSet.has(to)`（:44-48），任一不命中即抛。含义是：**定义期越界直接抛错，
执行期静默保态**——表的良构性在实例化那一刻就被强制，而不是靠运行期检查兜。
另：`buildTable` 用 `Object.create(null)`（:35/:40）建表，故事件名 `'constructor'` / `'__proto__'`
不可能撞上 `Object.prototype`。$\square$

**命题 008.11（吸收态不可逃逸，逐机器）.**
$$\forall i:\ \forall q\in T_i:\ \forall e\in\Sigma_i:\ (q,e)\notin\mathrm{dom}(\delta_i)$$
其中 $T_i$ 是第 $i$ 台机器中「表中**不写行**」的态集合，逐台列举如下：

| $i$ | 机器 | $T_i$ | 载体 |
|---|---|---|---|
| 1 | `startupPhases` | $\{\texttt{shutdown}\}$ | `startupPhases.js:81` 注释 + 表内无该键 |
| 2 | `agentLifecycle` | $\{\texttt{completed},\texttt{error},\texttt{killed}\}$ | `agentLifecycle.js:67` 注释 + 表内无这些键 |
| 3 | `toolLoopPhases` | $\{\texttt{final\_response},\texttt{interrupted}\}$ | `toolLoopPhases.js:112` 注释 + 表内无这些键 |
| 4 | `replPhases` | $\varnothing$ | `replPhases.js:53-91`：七个态**每一个**都有 `[E.RESET]: P.READY`，无任何吸收态 |

*证明要点*：吸收性由「表中不写该态的行」表达，故 $(q,e)\notin\mathrm{dom}(\delta_i)$ 对一切 $e$ 成立；
结合命题 008.9 的 $\delta_i^\*(q,e)=\bot\Rightarrow q'=q$，得保态，即**不可逃逸**。

**对原稿的三处修正**：
1. 原稿把 `interrupted` 列入统一的 $T$，这是被文档自己的例外推翻的反例——`replPhases.js:87-90`
   给 `interrupted` 写了 `[E.RESUME]: P.READY` 与 `[E.RESET]: P.READY` 两条出边。
   这是**有意的**（用户可从中断恢复），不是缺陷；正确的做法是把 $T_4$ 定为 $\varnothing$。
2. 原稿写 $\delta(q,e)=\emptyset$ 是**类型错误**：$\delta$ 的值域是 $Q$，「无转移」必须写成
   $(q,e)\notin\mathrm{dom}(\delta)$。
3. 原稿的 $T$ 是四机并集而 $Q_i$ 不互斥，$Q\setminus T$（§4.3 曾使用）不是良构运算。$\square$

**命题 008.12（`reset` 是 ANY 态合法事件）.**
`repl` 表对七个态中的每一个都声明了 `[E.RESET]: P.READY`（`replPhases.js:53-91`），
故 $\mathrm{dom}(\delta_4\,\cdot\,\texttt{reset})=Q_4$。它是 `unhandledRejection` 的安全网：
任何态都能一键回 `ready`。*意义*：把「未知异常把 REPL 卡死在某个中间态」从设计上消灭。

**命题 008.13（钩子异步派发 + 异常吞掉）.**
`onStateChange` 经 `queueMicrotask` 在 `fire()` 返回**之后**派发（`fsm.js:147-153`），
且 `try { hook(...) } catch {}`（:148-152）把一切异常折叠为空。故钩子既不能阻塞也不能毒化调用方栈帧。
*意义*：观测层（debugLog / `/state`）与宿主之间是**因果隔离**的。

**命题 008.14（NoopFsm 降级保持 API 同形）.**
当 `KHY_FSM_ENABLED` 关时 `createFsm` 返回 `NoopFsm`（`fsm.js:201-238`），其 `fire()` 恒返回
$\{\texttt{ok:false},\texttt{disabled:true}\}$、`getHistory()` 恒 `[]`、`toJSON()` 带 `disabled:true` 标记
（:235-236）。故关时观测层**字节级零成本**，且读方能区分两种「空」：
「**门关着**」由 `cli/handlers/state.js:111-113` 显式播报（`fsm.disabled === true` → 「状态机已通过
KHY_FSM_ENABLED=0 关闭」）；「**真 FSM 无活动**」由 `:143-145` 播报（「该状态机尚无转移记录
（历史 0/… 条，可能为 NoopFsm 或刚创建）」）。
*（原稿把这两个行号写反了：:109-113 是门关分支，:143-145 才是无活动分支。）*

**不变量/复杂度.** `fire` 是 $O(1)$：一次原型查找 + 一次属性访问 + 一次环形缓冲 push。
空行（无出边的态）走 `row ? row[event] : undefined` 的快路（:131），同样是 $O(1)$。

**测试锚点.** `src/services/domain/state/stateMachine/startupPhases.test.js`（12 条 `node:test`）：
- 命题 008.9：`fire 未知事件不抛：保态、返回 ok:false`；
- 命题 008.11：`转换表：shutdown 为终态、无任何出边`——注意它钉的是 $T_1$（startup 机的吸收态），
  **不**覆盖 repl 机的 $T_4=\varnothing$；
- 命题 008.12/008.13 的表层事实：`转换表：parse_args 各事件落到对应后继`、
  `转换表：env_check 无 skip_to_modules（该跳跃只在 parse_args 定义）`；
- 命题 008.14 的门控：该文件 :8-14 显式保存/删除/恢复 `process.env.KHY_FSM_ENABLED`，
  以 flagRegistry 的 `default-on` 语义钉住「缺省即真机」；
- 机器契约：`STARTUP_PHASES 冻结且键值对应规范阶段名`、`STARTUP_EVENTS 冻结且含 advance/shutdown`、
  `工厂：默认名 startupPhases 且初始态 parse_args`、`工厂：opts.name 覆盖机器名`、
  `fire advance 沿线性阶段推进并返回转移记录`、`线性推进 5 步到 running，running 上 advance 非法、shutdown 合法`、
  `skip_to_running 一步跳到 running`、`history 记录每次 fire 且 toJSON 暴露四字段`。

> **命题 008.10 无直接测试锚点**：封闭性校验抛 `TypeError` 这条，本轮在两个仓内测试文件中
> 均未找到对应断言（`startupPhases.test.js` 的「env_check 无 skip_to_modules」断言的是表的**内容**，
> 不是 `buildTable` 抛错）。进台账 I-1。

### 4.2 环形缓冲：对轨迹的有限记忆抽象

**定义.** 历史是一段长度恒 $\le L$ 的环形存储，写指针按模前进：

$$
p\leftarrow(p+1)\bmod L,\qquad
\mathrm{count}\leftarrow\min(\mathrm{count}+1,L),\qquad
\mathrm{oldest}=\begin{cases}0 & \mathrm{count}<L\\ p & \mathrm{count}=L\end{cases}
$$

$$
\mathrm{getHistory}()=\big[\,b_{(\mathrm{oldest}+i)\bmod L}\,\big]_{i=0}^{\mathrm{count}-1}
\quad(\text{旧} \to \text{新})
$$

**命题 008.15（$O(1)$ push 与保序读出）.**
`_pushHistory` 是常数时间（`fsm.js:109-115`：一次写、一次取模、一次比较），
`getHistory` 在已环绕时从写指针起读、未环绕时从 $0$ 起读（`fsm.js:175` 的 `start` 二选一），
故输出恒为时间序且恰为最近 $\min(n,L)$ 条。$L=\texttt{DEFAULT\_HISTORY\_LIMIT}=50$（`fsm.js:24`）。
*意义*：用模运算换掉 `shift()`（后者是 $O(L)$），使「记轨迹」这件事在热路径上从线性退化为常数——
这是本域唯一一处纯粹的算法级改进。$\square$

**不变量/复杂度.** push $O(1)$；`getHistory` $O(L)=O(50)$；`toJSON` $O(L)$。

**测试锚点.** `startupPhases.test.js` 的 `history 记录每次 fire 且 toJSON 暴露四字段`
覆盖了「每次 fire 都记录」与 `{name, state, since, history}` 四字段，
但**没有覆盖环绕淘汰与 `oldest` 计算**（即 $n>50$ 时的行为无断言）。进台账 I-1。

### 4.3 四张已装机表与 turnPhaseTracker

| 表 | 态数 | 初态 | 吸收态 $T_i$ | 生产消费者 |
|---|---|---|---|---|
| `STARTUP_TRANSITIONS` | 7 | `parse_args` | $\{\texttt{shutdown}\}$ | `bin/khy.js:125`（:1496–:2489 共 31 处 fire）、`server.js:70`（:90/:143/:283/:895/:2063/:2084）、`domain/state/stateMachine/debugLog.js` `attachDebugLog` |
| `AGENT_TRANSITIONS` | 7 | `created` | $\{\texttt{completed},\texttt{error},\texttt{killed}\}$ | `src/coordinator/processAgent.js:86`、`src/services/cliAgentRunner.js:374` |
| `TOOL_LOOP_TRANSITIONS` | 10 | `init` | $\{\texttt{final\_response},\texttt{interrupted}\}$ | `src/services/tool/toolUseLoopCore.js:200`（惰性 require 作 shadow 观察） |
| `REPL_TRANSITIONS` | 7 | `startup` | $\varnothing$（七态均有 `reset` 出边，见命题 008.11） | `src/cli/replSession.js:1860` |

**`AGENT_TRANSITIONS` 的结构性事实.** `fail` 与 `kill` 自**每一个非终态**合法
（`agentLifecycle.js:47-66` 四行各含 `[E.FAIL]` 与 `[E.KILL]`），与 `processAgent.js` 注释自述的
三条真实世界路径对应（depth-guard 在 `created` 直接失败、子进程 `exit`/`error` 在
`initializing`/`running` 失败、`kill()` 可自任意非终态落下）。含义是：
$\mathrm{dom}(\delta_2\,\cdot\,\texttt{fail})=Q_2\setminus T_2$，即**失败不挑状态**。

**`toolUseLoopCore` 是纯影子观测层.** 全部 14 个 `fire` 站点都被 `if (_loopFsm)` 守卫
（:2168/:2874/:2949/:3093/:3184/:3792/:4256/:4778/:4979/:5151/:5990/:6819/:6922/:10015），
且本轮 Grep `getHistory|getState|toJSON\(\)` 在该文件**零命中**（10,802 行全扫）——
即影子层只 `fire` 不读，不参与任何控制流决策。这是命题 008.13 的因果隔离在最大热路径上的实例。

**`turnPhaseTracker`：把四态机投影到 16 个用户可读阶段.** `TURN_PHASES`（`turnPhaseTracker.js:26-42`）
是 16 元的用户可读阶段枚举，另有三张镜像映射表 `_LOOP_STATE_MAP` / `_SHELL_STATE_MAP` / `_TUI_STATUS_MAP`
（:46/:60/:71）分别把 toolLoop 机、shell 态、TUI status 映到用户阶段。
轨迹 $\tau$ 是封顶 $C=\texttt{TRAIL\_CAP}=14$ 的滑窗（:88 常量、:119-121 实现）：

$$
\tau\leftarrow\begin{cases}
[\,\tau[|\tau|-C+1:],\,e\,] & |\tau|\ge C\\[2pt]
\tau\oplus e & |\tau|<C
\end{cases}
$$

*注*：这条滑窗用 `slice` + 展开实现，每次 push 是 $O(C)$；与 `fsm.js` 的模运算环形缓冲（$O(1)$）
是同一数学对象的两种复杂度实现。两者并存而无共同抽象——进台账 I-4。

**测试锚点.** `startupPhases.test.js`（见 §4.1）。`AGENT` / `TOOL_LOOP` / `REPL` 三张表
**无任何转移语义测试**；`turnPhaseTracker` 无测试文件（两轮 Glob 均无命中）。进台账 I-1。

---

## 5. 构件五 —— 由反向边反推的会话森林（S3）

### 5.1 定义

会话记录的多重集 $R$ 上每条记录带一个 `forkedFrom`（child → parent 的**反向**边）。
森林构造把它反推为正向索引：

$$
V=\{\,v:\ v\in R,\ v.\texttt{id}\ne\emptyset,\ v \text{ 为首个该 id}\,\},\qquad
E=\{\,(\mathrm{parent}(v),v):\ \mathrm{parent}(v)\ne\bot\ \wedge\ \neg\mathrm{cycle}(v)\,\}
$$

四条防呆规则把任意病态输入收敛为良构森林：
孤儿父（`forkedFrom` 指向已删会话）→ 当独立根；自指 → 当根；闭环 → 在闭环处**断边**并标
`cycleBroken`；重复 id → **保留首条**。

### 5.2 命题

**命题 008.16（渲染是记录多重集的确定函数）.**
定义稳定全序键
$$
a\preceq_R b\iff \big(a.\texttt{updatedAt}>b.\texttt{updatedAt}\big)\ \vee\ \big(a.\texttt{updatedAt}=b.\texttt{updatedAt}\ \wedge\ a.\texttt{id}<b.\texttt{id}\big)
$$
则 `roots.sort(_byRecency)` 与每层 `children.sort(_byRecency)`（`sessionTopology.js:124` 与 `:126`）
使同一份 $R$ 在任何进程、任何时刻产出字节一致的树。
*证明要点*：`_byRecency`（:50-55）是**全序**——updatedAt 提供主键，id 提供打破平局的次键，
不存在两个不同节点不可比。`Array.prototype.sort` 在全序 comparator 下的结果是唯一确定的。$\square$

**命题 008.17（DFS 前序标号是双射）.**
$$\mathrm{index}:V\to\{0,\dots,n-1\}\ \text{双射},\qquad
\mathrm{depth}(r)=0,\qquad \mathrm{depth}(c)=\mathrm{depth}(p)+1$$
*证明要点*：`buildForest` 用显式栈做迭代式前序（:131-143）：`counter++` 单调递增且每节点恰赋值一次
⇒ 单射；$n$ 个节点取到 $0..n-1$ ⇒ 满射。`depth` 由压栈时的 `depth + 1` 传播，与 `index` 同源故一致。$\square$

**命题 008.18（产出图无环、无节点丢失）.**
$$E\ \text{无环}\quad\wedge\quad |V|=|\text{roots}|+\sum_{v}\deg^-_\text{child}(v)$$
*证明要点*：环检测 `_wouldCycle`（:149-163）从 `parent` 沿 `parentId` 上溯，
遇 `targetId`（成环，:153-155）或 `seen` 中重复 id（已存在的旧环，:156-157）即判真，
判真则该节点进 `roots` 且**不**建边（:115-119）。
每节点要么成根、要么恰有一条入边（`parent.children.push(node)`，:120）——不存在既成根又有父的节点。
孤儿与自指经 `!parent` 快路（:109-113）成根，故**绝不丢节点**。$\square$

**命题 008.19（环检测上溯必然终止）.**
`_wouldCycle` 的 `while (cur)` 循环带 `seen` 访问集（:152-158），每轮或命中返回、或把 `cur.id` 加入 `seen`，
故迭代次数 $\le |V|$。**这是防死循环的结构保证**，不依赖输入无环。
*测试锚点*：`sessionTopology.test.js` 的 `cycle is broken, marked, no throw/infinite loop`（:95-108）
正是这条的行为口径——它构造 a↔b 二环，断言至少一条边被断、两节点都仍可达。

**不变量/复杂度.** 建图 $O(n)$（两趟线性扫描 + 排序 $O(n\log n)$）；
`_wouldCycle` 最坏 $O(|V|)$ 每节点 ⇒ 整体最坏 $O(n^2)$。$n$ 受 `listForest` 的
`limit`（缺省 50）与设计文档 [`[DESIGN-ARCH-078]`](../DESIGN-ARCH/[DESIGN-ARCH-078]%20khyos桌面端与CLI-TUI互联共享方案.md)
§ routes/khySessions.js 的 `limit ≤ 200` 双重封顶，故 $O(n^2)$ 在实践中不爆发。
零 IO、零 `process.env` 读取（gate 函数除外）、零 `Date`/`crypto`/`child_process`——契约写死在文件头（:12-14）。

**测试锚点.** `tests/sessionTopology.test.js`（本轮 Grep 实测 20 条 `node:test`）：
- 命题 008.16：`buildForestRows: 结构化行与 renderForestTree 同序、glyph 一致`；
- 命题 008.17：`buildForest: depth + index (DFS pre-order)`；
- 命题 008.18：`buildForest: forward children derived from reverse forkedFrom edges`、
  `orphan parent → independent root, node never dropped`、`self-parent → root`、
  `duplicate id keeps first, ignores rest`；
- 命题 008.19：`buildForest: cycle is broken, marked, no throw/infinite loop`；
- 门控与退化：`topologyEnabled: default on (unset)` / `0/false/off/no (case + whitespace) off` /
  `other values on`、`buildForest flat: every node a root, no children derived`；
- 渲染与注入：`renderForestTree: glyphs + structure + current highlight`、`空森林 → no lines`、
  `buildHereLine: path root→current + branch count, wrapped in <topology>`、
  `leaf node says it is a branch tip`、`unknown / empty id → empty string`；
- 标签折叠：`nodeDisplayText: 标签 + (turns · status),markCurrent 缀 you are here`、
  `nodeLabel: (untitled) 占位符折叠为会话 id,真标签原样保留`、`buildForestRows: 空森林 → []`。

**接入点.** `utils/sessionTopology.js` → `topologyEnabled`（:32）/ `buildForest` / `_wouldCycle` /
`buildForestRows` / `buildHereLine` / `nodeLabel` / `nodeDisplayText` / `renderForestTree`；
IO 薄壳 `services/domain/session/session/sessionForestService.js` → `listForest`（:125-170）/
`buildHereLineForCurrent`（:266）/ `_forestCached`（:236）。

---

## 6. 构件六 —— 三槽：带策略投影的标号树同态

### 6.1 定义

每个会话节点挂三个**生命周期各异**的槽 $\sigma=\{\texttt{systemPrompt},\texttt{insight},\texttt{memory}\}$，
其中注入集 $I=\{\texttt{systemPrompt},\texttt{insight}\}\subsetneq\sigma$ **刻意不含 memory**
（`sessionSlots.js:34`）。`systemPrompt` 是持久四层合并；`insight` 是**只读一次寄存器**；
`memory` 是外向摘要，只写不注入本节点。

### 6.2 命题

**命题 008.20（insight 只读一次，再次消费为 no-op）.**
$$
\mathrm{applyInsightOnce}(\mu)=
\begin{cases}
(\mu.\texttt{insight},\ \mu[\texttt{insight}:=\emptyset],\ \texttt{true}) & \mu.\texttt{insight}.\mathrm{trim}()\ne\emptyset\\[2pt]
(\emptyset,\ \mu,\ \texttt{false}) & \text{otherwise}
\end{cases}
$$
*证明要点*：`sessionSlots.js:101-103` 在 `_cloneMeta(metadata)` 的**浅拷贝**上置 `next.insight = ''`，
入参 `metadata` 一字节未改（这正是 `writeSlot` 的「绝不就地改」同款契约）。
二次消费时 `text` 为空 ⇒ 走 :99 的 no-op 分支。$\square$

**命题 008.21（memory 绝不进本节点注入集）.**
$$\texttt{memory}\notin I\quad\Longrightarrow\quad \forall \mu:\ \mathrm{inject}(\mu)\ \text{不含}\ \mu.\texttt{memory}$$
*证明要点*：`isInjectableSlot`（:158-160）只查 `INJECTABLE_SLOTS`，而该数组（:34）字面就不含 `memory`。
这是 Stello 不对称语义的落地：子节点不冒领父的外向摘要，也不把自己的外向摘要喂给自己。
`writeSlot` 仍允许写 memory（:143-151），写它不改变注入语义。$\square$

**命题 008.22（四层有序合并 + 空层剔除 + 整体钳位）.**
$$\mathrm{merge}(\mathcal L)=\mathrm{clamp}\Big(\mathrm{join}\big(\texttt{\textbackslash n\textbackslash n},\ [\,\mathcal L_1,\dots,\mathcal L_4\,]_{\ne\emptyset}\big),\ B_\texttt{systemPrompt}=8000\Big)$$
*证明要点*：`sessionSlots.js:114-131` 的层序恒为 `defaults → parent → profile → fork`
（对象入参时 :119 显式按此序展开；数组入参时按下标序），后者更贴近本节点；
每层 `_str(layer).trim()` 非空才纳入（:125-127）；末了经 `_truncate(..., SLOT_MAX.systemPrompt)` 整体钳位（:130）。
*（原稿把连接符写成 `\texttt{\\n\\n}`：`\\` 在 LaTeX 里是换行命令而非字面反斜杠，在 `\texttt` 组内会触发
line-break 语义；字面量 `\n\n` 必须写 `\texttt{\textbackslash n\textbackslash n}`。）* $\square$

**命题 008.23（fork 身份剥离：子节点自铸链）.**
设 $\mathrm{sanitize}$ 是只保留 $\{\texttt{role},\texttt{content},\texttt{isMeta},\texttt{isCompactSummary}\}$ 的投影，则
$$
\forall m\in\mathrm{buildForkState}(\rho).\mathrm{messages}:\ m.\texttt{uuid}=m.\texttt{parentUuid}=m.\texttt{timestamp}=m.\_\texttt{khyTrace}=m.\_\texttt{khyProvenance}=\bot
$$
*证明要点*：`sessionForkPlan.js:99-118` 的 `_sanitizeMessages` 逐条**重建**对象
（`const clean = { role, content }` 后按旗标条件加字段，:108-115），而非拷贝后删字段——故源对象上的任何
身份字段在结构上不可能漏进来。若不剥离，`appendMessage` 的 `msg.uuid || _uuid()`
会**复用原 uuid**，导致两个会话共享 uuid 与溯源哈希链（该文件 :21-24 的自述）。
*意义*：这不是卫生问题，是「两条会话的审计链串味」这一正确性缺陷。$\square$

**命题 008.24（fork 三槽策略是保序投影；systemPrompt 一支是条件投影）.**
$$
\mathrm{policy}=\texttt{none}\Rightarrow\sigma\mapsto\emptyset;\qquad
\mathrm{policy}\in\{\texttt{inherit},\texttt{compress}\}\Rightarrow
\begin{cases}
\texttt{insight},\texttt{memory}\mapsto\emptyset & \text{（无条件，先于 policy 分支）}\\[2pt]
\texttt{systemPrompt}\mapsto
\begin{cases}
\texttt{merged} & \text{薄壳显式传入非空串}\\
\text{baseMeta}.\texttt{systemPrompt} & \text{否则（恒等投影，非合并）}
\end{cases}
\end{cases}
$$
*证明要点*：`sessionForkPlan.js:175-176` 的 `delete metadata.insight` / `delete metadata.memory`
在 policy 分支**之前**无条件执行，故 insight/memory 两种 policy 下恒空。
systemPrompt 被覆写的**唯一**通路是 :179 的 `else if (typeof slotOpt.systemPrompt === 'string' && slotOpt.systemPrompt)`
——条件不满足时 `metadata.systemPrompt` 原样保留 `buildForkState` 里
`Object.assign({}, baseMeta, { forkedFrom … })`（:141）从父节点展开来的那一份。
**故无显式入参时该投影是恒等映射，不是合并映射。** 原稿无条件写 `systemPrompt ↦ merged` 过强。
测试锚点 `薄壳传入 merged systemPrompt → 覆盖父` 与 `不传 slots → 字节回退(legacy:父槽原样展开)`
正是这两支的行为口径。$\square$

**不变量/复杂度.** 全部为 $O(|\mathcal L|)$ 或 $O(|H|)$ 的纯数据变换；零 IO、零 `Date`/`crypto`。
`writeSlot` 与 `applyInsightOnce` 都返回**新 metadata**，绝不就地改入参——这条由测试直接钉死。

**测试锚点.**
- 命题 008.20/008.21/008.22：`tests/sessionSlots.test.js`（17 条）——`applyInsightOnce: 非空 insight → 返回文本并在 nextMetadata 清空(一次性)`、
  `applyInsightOnce: 再次消费已清空的 metadata → 无注入、无变更`、`applyInsightOnce: 空/空白 insight → no-op`、
  `applyInsightOnce: 防呆非对象入参不抛`；
  `memory 刻意不在注入集;systemPrompt/insight 在`；
  `mergeSystemPrompt: 对象 4 层按 defaults→parent→profile→fork 顺序拼接`、`mergeSystemPrompt: 数组形式同序拼接`、
  `mergeSystemPrompt: 空层/空白层剔除`、`mergeSystemPrompt: 防呆非法入参 → 空串`、`mergeSystemPrompt: 超长截断到上限`；
  `readSlots: 规整读三槽,缺失/非串 → 空串`、`writeSlot: 合法 slot → 返回新 metadata(绝不就地改入参)`、
  `writeSlot: 非法 slot → null`、`writeSlot: 各槽截断到上限`；门控 `slotsEnabled` 三条。
- 命题 008.23/008.24：`tests/services/session/sessionForkPlan.test.js`（5 个 describe）——
  `剥离身份/溯源字段,只留 role/content + 旗标`、`标题派生 + model 透传 + forkedFrom/forkedAt 元数据`、
  `非有限 forkedAt → 不写 forkedAt`、`空/无消息 → null(绝不写空会话)`、`坏消息条目被跳过`；
  `slots.enabled inherit → 清空 insight/memory,保留 systemPrompt`、`policy none → 三槽全清(仅 history 继承)`、
  `薄壳传入 merged systemPrompt → 覆盖父`、`不传 slots → 字节回退(legacy:父槽原样展开)`、
  `slots.enabled=false → 不触发整理(字节回退)`；`parseForkArgs` 5 条、`deriveForkTitle` 4 条、`isEnabled` 2 条。

**接入点.** `utils/sessionSlots.js` → `applyInsightOnce`（:95）/ `mergeSystemPrompt`（:114）/ `writeSlot`（:143）/
`readSlots`（:76）/ `isInjectableSlot`（:158）/ `INJECTABLE_SLOTS`（:34）/ `SLOT_NAMES`（:33）/ `SLOT_MAX`（:37）；
`services/domain/session/session/sessionForkPlan.js` → `buildForkState` / `_sanitizeMessages` /
`_applyForkSlots` / `deriveForkTitle` / `parseForkArgs` / `isEnabled` / `_MAX_TITLE_LEN = 200`（:35）；
薄壳 `sessionForestService.js` → `consolidateCurrent`（:390）/ `_consolidateEvery`（:370）/ `putInsight` / `putMemory`；
跨支综合 `utils/crossBranchSynthesis.js` → `planSynthesis`（:57）/ `applySynthesis`（:122）/ `synthesisEnabled`（:33）。

---

## 7. 构件七 —— 新近度分段常值分类器与森林 SWR 缓存

**定义.** 会话新近度 $a_t = t - \mathrm{updatedAt}$ 上的三分段常值分类器：

$$
\mathrm{status}(a)=
\begin{cases}
\texttt{active} & a\le\alpha_1=3.6\times10^{6}\ \mathrm{ms}\\[2pt]
\texttt{idle} & \alpha_1<a\le\alpha_2=6.048\times10^{8}\ \mathrm{ms}\\[2pt]
\texttt{archived} & a>\alpha_2
\end{cases}
$$

**命题 008.25（分段常值、无滞回）.**
$\mathrm{status}$ 是 $\mathbb R_{\ge0}\to\{\texttt{active},\texttt{idle},\texttt{archived}\}$ 的常值分段函数，
**无滞回、无历史依赖**（`sessionForestService.js:105-114` 只读当前 `age` 与阈值）。*推论（已登记的缺陷）*：会话可在 $\alpha_1$ 边界反复 $\texttt{active}\leftrightarrow\texttt{idle}$ 抖动
——因为函数没有记忆，两次调用之间没有任何去抖。**这是事实缺陷，不是设计**（台账 I-5）。
*env 可覆盖*：`KHY_TOPOLOGY_ACTIVE_MS` / `KHY_TOPOLOGY_IDLE_MS`（:96-97），
非有限或非正时回落缺省（:99-100）。

**命题 008.26（SWR 缓存：命中恒返旧值，过期且空闲才调度重算）.**
$$
\mathrm{read}(t)=
\begin{cases}
\mathrm{build}() & \text{缓存未命中（冷建）}\\[2pt]
v_\text{stale} & \text{缓存命中}
\end{cases}
\qquad\qquad
\mathrm{sched}(t)\iff \text{缓存命中}\ \wedge\ (t-t_0\ge T_\text{ttl})\ \wedge\ \neg\mathrm{refreshing}
$$
刷新经 $\texttt{setImmediate}$ 异走，$T_\text{ttl}=\texttt{\_FOREST\_TTL\_MS}=15000$（`sessionForestService.js:234`）。
*证明要点*：`sessionForestService.js:236-255` 的 `_forestCached`——缓存非空时**无论是否过期都立刻返回旧值**
（:250）；仅当过期且未在刷新时才置 `_forestRefreshing = true`（:240）并把重算丢进 `setImmediate`
（:241-248），回调里 `try/catch` 保住失败，异常时注释明写 `/* keep stale */`（:244-246）。
缓存为空时同步 `listForest` 冷建并写入缓存（:252-254）。

**对原稿公式的三处修正**：
1. **定义域不全**：原稿只有两支，条件分别是 $t-t_0\ge T_\text{ttl}\wedge\neg\mathrm{refreshing}$ 与
   $t-t_0<T_\text{ttl}$，漏掉了「过期 ∧ 正在刷新」这一格——该区域内两个 case 的条件都不满足，
   $\mathrm{read}(t)$ 无定义，而代码在此格确实有行为（返旧值）。
2. **装饰性并联**：原稿两支的结论完全相同（都是 $v_\text{stale}$），条件不携带任何区分信息，
   既没说清新值何时被返回（**永不**——命中路径只返旧值），也没说出真正的判别式。
3. **判别式不在返回值里**：「刷新被调度」是 $\mathrm{sched}$，是一个**副作用谓词**而非读出值；
   把它塞进 $\mathrm{read}$ 的 case 条件里只会制造空转。另有一个公式完全没有的分支：
   `buildHereLineForCurrent`（:279-291）在 `forest.byId[current]` 缺失时做**一次**同步重扫
   （每新会话至多一次，约 150ms）。$\square$

**不变量/复杂度.** 分类器 $O(1)$；`listForest` 是 $O(n)$ 次 `loadSessionMeta`（$n$ 受 `limit` 封顶）；
`prewarmForest`（:258）在空闲时预热，避免首次提交路径冷建。

**测试锚点.** **无**。`_deriveStatus` 的边界值（恰在 $\alpha_1$ / $\alpha_2$ 上）、
SWR 的陈旧窗口与并发 fork 下的一致性，本轮均未找到断言。进台账 I-5 / I-6。

**接入点.** `services/domain/session/session/sessionForestService.js` → `_statusThresholds`（:94）/
`_deriveStatus`（:105）/ `listForest`（:125）/ `_forestCached`（:236）/ `_FOREST_TTL_MS`（:234）/
`prewarmForest`（:258）/ `_consolidateEvery`（:370）/ `buildHereLineForCurrent`（:266）。

---

## 8. 构件七 —— 跨实例写互斥：命名空间上的原子 test-and-set（S4）

### 8.1 定义

多个 khyos 实例可在同一工作目录并发运行，而编辑族工具是**读-改-写**。互斥被归约到
锁目录命名空间上的一次原子 test-and-set：

$$
\kappa(P)=\mathrm{SHA256}\big(\mathrm{lc}(P)\big)[0:32]\in\{0,1\}^{128},\qquad
\mathrm{lockDir}(P)=\langle\texttt{KHY\_FILE\_LOCK\_DIR}\ \text{或}\ \mathrm{tmpdir}\rangle/\kappa(P).\texttt{lock}
$$

其中 $\mathrm{lc}$ 是 Windows 上的 `toLowerCase()`（`_fileLock.js:124`，使 `A.txt` 与 `a.txt`
在大小写不敏感文件系统上相撞，与 FS 行为一致）。

**「成功」在本域有两个含义，必须分成两条写**（原稿用一支「同进程不同调用」的析取把它们混在一起，
导致该式要么是空话、要么与命题 008.30 自相矛盾）：

$$
\text{(M1 真获取互斥)}\quad \forall i,j\ (i\ne j):\ \neg\big(\mathrm{mkdir}_i(\kappa)\wedge\mathrm{mkdir}_j(\kappa)\big)
$$
$$
\text{(M2 重入是设计意图)}\quad i,j\ \text{同进程}\ \wedge\ \kappa_i=\kappa_j\ \Rightarrow\ \mathrm{acquire}_i=\mathrm{acquire}_j=\texttt{ok}\ \wedge\ \mathrm{refcount}(\kappa)\ge 2
$$

M1 由 `fs.mkdirSync` 的原子性给出（`_fileLock.js:257`）：同进程对同一 $\kappa$ 的第二次 acquire 走
`_heldLocks` refcount 快路（:240-244），**从不调用 mkdir**，故 M1 的两个 Success 不可能同时为真
（包括同进程的情形）。M2 则是防自死锁的显式设计：两次 acquire 都返回成功句柄
（:243 `_makeHandle(key, absPath, true)`），内层 release 只把计数减一（:310-313）。

### 8.2 命题

**命题 008.27（原子 test-and-set ⇒ 互斥，无丢失更新）.**
恰有一个 acquirer 能让 `mkdirSync(lockDir)` 成功（`_fileLock.js:257`），其余得 `EEXIST` 并进入轮询。
*测试锚点*：`tests/fileLock.test.js:55` 的 `8 forked workers RMW one file under lock → all 8 updates survive`。
这是**跨进程**的行为口径实证：8 个子进程各自读-改-写同一文件，若互斥失效则必有更新被静默吞掉。$\square$

**命题 008.28（绝不静默覆盖 + 硬超时）.**
争用超过 $\Theta_\text{lock}=\texttt{DEFAULT\_TIMEOUT\_MS}=30000\,\mathrm{ms}$ ⇒ 抛
`FileLockTimeoutError`（`_fileLock.js:285-286`），其 message 明示
「Retry, write to a conflict copy, or ask the user which version to keep — do not overwrite」，
并携带 `holder` 信息（pid@host + acquiredAt）。*意义*：系统**永不无限挂起**，也**永不静默覆盖**——
两个失败模式都被显式化。配套的 `conflictCopyPath`（:372-378）给出 `/dir/app.py → /dir/app_conflict_khy<tag>.py`
这条「不覆盖」的落地出口。$\square$

**命题 008.29（僵尸锁可回收，且回收是原子 rename-steal）.**
$$
\mathrm{stale}(m)\iff
\underbrace{m=\bot}_{\text{meta 损坏/缺失}}
\ \vee\
\underbrace{\neg\mathrm{pid}(m)}_{\text{pid 缺失或 }0\text{（该检查先于 host 检查）}}
\ \vee\
\underbrace{\big(m.\texttt{host}\ne H\ \wedge\ \mathrm{age}(m.\texttt{heartbeatAt})>S\big)}_{\text{异机：仅凭心跳}}
\ \vee\
\underbrace{\big(m.\texttt{host}= H\ \wedge\ \neg\mathrm{alive}(m.\texttt{pid})\big)}_{\text{本机：探活失败}}
$$
$$
\neg\mathrm{stale}(m)\iff
\big(m.\texttt{host}\ne H\ \wedge\ \mathrm{age}(m.\texttt{heartbeatAt})\le S\big)
\ \vee\
\big(m.\texttt{host}= H\ \wedge\ \mathrm{alive}(m.\texttt{pid})\big)
$$
（$\mathrm{age}<0$ 即时钟未来，落在 $\le S$ 支内，判不 stale。）
*证明要点*：`_isPidAlive`（:150-169）的判定次序是**先** `if (!pid) return false;`（:151）
**再** `if (host && host !== HOST) return null;`（:154）。因此一条「**异机 + 无 pid**」的 meta 会在
心跳之前就被判死，`_isStale`（:176-179）立即返 true，心跳新鲜度根本没被检查。
**这是原稿三支公式漏掉的第四条路径。** 只有 `alive === null`（异机且 pid 存在）才落到心跳比较
（:184-189），`age < 0` 时返 false（:186-188）。探活用 `process.kill(pid, 0)`：
`ESRCH` ⇒ 死、`EPERM` ⇒ 活、**未知错误保守判活**（:167「be conservative」）。
回收用 `renameSync(lockDir, steal)`（:200-213）——rename 原子，故抢回收者只有一人成功，
败者得 `ENOENT` 后重读（此时读到的是刚被活实例刷新的 meta），**绝不会删掉别人刚拿到的锁**。
`release()` 还多一道 token 守门（:322-326）：只删 `meta.token === held.token` 的目录。$\square$

**命题 008.30（重入计数 + release 幂等）.**
同进程对同一 $\kappa$ 再次 `acquire` 走 `_heldLocks` 的 refcount（:240-244），
不真的去 mkdir；`release()` 有 `released` 幂等标记（:302-304）且计数归零才真删目录（:310-313）。
*意义*：自死锁从结构上不可能；且「外层还持有时内层释放」不会误删。

**命题 008.31（心跳与陈旧阈的 3 倍比例 + 退避均值）.**
$$S=\texttt{STALE\_MS}=15000=3\times\texttt{HEARTBEAT\_MS}=3\times5000$$
含义是「连续三次心跳未更新才判亡」，给单次写盘抖动留了 $2H_b$ 的容错。
退避为区间均匀抖动 $\Theta\sim U[\,\texttt{POLL\_MIN\_MS},\texttt{POLL\_MAX\_MS}\,)=U[25,250)\,\mathrm{ms}$
（:289），其实现是 `25 + floor(U·225)`，故支撑集为 $\{25,26,\dots,249\}\,\mathrm{ms}$、
$\mathbb E[\Theta]=25+112=137\,\mathrm{ms}$；用于打散多实例的重试（避免 thundering herd）。

**不变量/复杂度.** 无争用时 `acquire` 摊还 $O(1)$（一次 mkdir + 一次 meta 写 + 起一个 unref 的 interval）；
争用时轮询代价 $\le \Theta_\text{lock}/\mathbb{E}[\Theta]=30000/137\approx 219$ 次（支撑集与均值见命题 008.31）。
`timer.unref()`（:221）保证心跳**永不把进程留活**。锁是 **advisory** 的：锁子系统自身出意外错
（非 `EEXIST`）时抛 `EFILELOCKUNAVAILABLE`（:272-278），由装饰方选择放行——锁**永远不可能**因为与真争用
无关的原因让一次写失败。

**测试锚点.** `tests/fileLock.test.js`（18 条 `node:test`，含 `child_process.fork`）：
- 命题 008.27：`8 forked workers RMW one file under lock → all 8 updates survive`（:55）；
- 命题 008.28：`acquire throws FileLockTimeoutError when an alive holder owns the lock`（:79）；
- 命题 008.29：`dead PID (same host) → lock is reclaimed and acquired`（:100）、
  `stale heartbeat from another host → reclaimed`（:111），以及 `_isStale logic` **五条**
  （:124 `dead pid → stale` / :127 `alive pid (this process) fresh → not stale` /
  :130 `other host, stale heartbeat → stale` / :133 `other host, fresh heartbeat → not stale` /
  :136 `null meta → stale (reclaimable)`）；
- 命题 008.30：`same process re-acquire is reentrant; inner release keeps outer`（:142）、
  `release is idempotent`（:156）；
- 装饰方契约：`acquireForToolCall returns null for non-write tools`（:166）、
  `returns null when no path resolvable`（:171）、`locks a write tool with a path, releasable`（:175）、
  `KHY_FILE_LOCK_DISABLED=1 disables locking`（:182）、`isWriteTool covers the file-mutating tools`（:191）、
  `resolveTargetPath honors path / file_path / notebook_path`（:200）、
  `conflictCopyPath builds file_conflict_khy<tag>.<ext>`（:207）。

> 命题 008.31 的 **3 倍比例无常量断言**（测试不读 `STALE_MS / HEARTBEAT_MS`）；进台账 I-8。

**接入点.** `tools/_fileLock.js` → `acquire` / `acquireForToolCall` / `resolveTargetPath` /
`isWriteTool` / `conflictCopyPath` / `_lockPaths` / `_isStale` / `_isPidAlive` / `_heldLocks` /
`FileLockTimeoutError` / `DEFAULT_TIMEOUT_MS` / `HEARTBEAT_MS` / `STALE_MS` / `POLL_MIN_MS` / `POLL_MAX_MS`；
写工具名单单一真源 `tools/_writeToolNames.js` `WRITE_TOOL_NAMES`。

---

## 9. 构件八 —— 文件修复：最大一致子序列 + 最大可解析前缀（S5）

### 9.1 定义

损坏的会话文件 $\rho$（字符串）上的两个恢复算子：

$$
\mathrm{MaxParse}(\rho)=\max\{\,i:\ \rho[0:i]\in\mathrm{JSON}\,\}
\qquad(\text{取最大使前缀可解析的 }i)
$$

$$
\mathrm{MaxConsistent}(S)=\mathrm{pass}_2\big(\mathrm{pass}_1(S)\big),\qquad
\mathrm{pass}_1=\text{按角色/必填字段过滤},\quad
\mathrm{pass}_2=\text{删去引用不存在 }\texttt{callId}\text{ 的孤儿 tool 结果}
$$

### 9.2 命题

**命题 008.32（最大可解析前缀：存在则必得，全坏则诚实返空）.**
$$
\mathrm{MaxParse}(\rho)=
\begin{cases}
i^\* & \exists i:\rho[0:i]\in\mathrm{JSON}\ (\text{返回其中一个})\\[2pt]
\bot & \text{otherwise}
\end{cases}
$$
*证明要点*：`sessionFileRepair.js:365-381` 从末尾向前扫，只在字符是 `}` 或 `]` 时试 `JSON.parse`，
成功即 `return`（故是「从后往前第一个可解析的闭合点」，即最大前缀的候选）；
扫完返 `null`。**不抛、不猜**——完全不可解析时上游 `repairSessionFile` 走 :266-277 的
`repaired:false` 出口。$\square$

**命题 008.33（最大一致子序列保 tool_call/tool_result 配对——必要条件）.**
$$\forall m\in\mathrm{MaxConsistent}(S):\ m.\texttt{role}=\texttt{tool}\ \wedge\ m.\texttt{tool\_call\_id}\ne\bot\ \Rightarrow\ m.\texttt{tool\_call\_id}\in\mathrm{CallIds}(\mathrm{pass}_1(S))$$
*证明要点*：两遍算法——第一遍（:178-206）建 `toolCallMap: callId → valid[] 下标`，
第二遍（:209-218）把 `role === 'tool'` 且 `resultId` 不在 map 里的消息 `continue` 掉。

**对原稿的两处修正**：
1. **等式按字面为假**：第二遍的摘除条件是 `if (resultId && !toolCallMap.has(resultId)) continue;`（:213）——
   `resultId` 为假（tool 消息既无 `tool_call_id` 也无 `toolCallId`）时该条**不被摘除**，会带着
   `tool_call_id === undefined` 进入输出；而第一遍的 `if (callId)` 守卫（:201）不会把 `undefined` 设进 map，
   故 `undefined` 不可能属于 `CallIds`。不变式只对**带 id 的** tool 结果成立（缺口进台账 I-16）。
2. **「充要条件」是无证明的强断言，撤回**：配对完整既非充分也非必要。角色交替在 `validateSession`
   里只降级为 warning（:134-136 `consecutive user messages`），截断也可能产生以 assistant 开头的历史
   （I-7）——这些同样让重放失败。故本条只是**必要条件**。$\square$

**命题 008.34（原子替换 ⇒ 无部分写；`.bak` 是 best-effort）.**
$$\mathrm{Repair}\ \text{成功}\ \Rightarrow\ \text{无部分写}\ \wedge\ \big(\texttt{opts.backup}\ne\texttt{false}\ \Rightarrow\ \mathrm{bestEffort}(\texttt{.bak})\big)$$
*证明要点*：原子性是无条件的——`tmpPath` 带 4 字节随机后缀（:326）→ `writeFileSync`（:328）→
`renameSync(tmpPath, filePath)`（:329），rename 在同一文件系统上原子 ⇒ 观察者只会看到
「完整的旧文件」或「完整的新文件」，绝不会看到半截。写失败时 `unlinkSync(tmpPath)` 清场（:332-335）
并返 `repaired:false`（:337-343）。
**`.bak` 则不是必然产物**：`if (backup)`（:316）为假（调用方传 `backup:false`，公开入参见 :236）时零 `.bak`；
`copyFileSync` 抛错时 `backupPath = undefined`（:320-322）但函数继续走到 :346 返 `repaired:true`。
即「修复成功 ⇒ 必有 .bak」这条数据无损约束在代码里只有 best-effort 拷贝，没有强制点（进台账 I-15）。
测试锚点 `assert.ok(r.backupPath && fs.existsSync(r.backupPath), '.bak should exist')`（wiring :63）钉住的
只是**默认参数下**的行为。$\square$

**命题 008.35（结构校验与修复是分离的两级，且修复只降级不升级）.**
`validateSession`（:43-156）产出 `{valid, errors, warnings, messageCount, repairable}`，
其中 `valid = errors.length === 0`（:150）——**warning 不影响 valid**。
`repairSessionFile` 只在 `!valid || warnings.length > 0` 时才动手（:283-285），
`dryRun` 时不写（:287-289）。*意义*：校验是**观测**，修复是**行动**，二者不耦合。

**不变量/复杂度.** $\mathrm{MaxParse}$ 最坏 $O(n^2)$（最多 $n$ 个候选前缀各 $O(n)$ 解析）
且**无长度上限、无超时**——MB 级截断会话上是延迟隐患，无测试对其设界（台账 I-9）。
$\mathrm{MaxConsistent}$ 是 $O(n)$ 两趟。修复的 IO 是 $O(n)$ 一次拷贝 + 一次写 + 一次 rename。

**测试锚点.**
- `tests/services/sessionFileRepair.test.js`（9 条，jest 风格）：
  命题 008.32 的 `tryParsePartialJson recovers truncated JSON`（输入
  `'{"messages":[{"role":"user","content":"hi"}]}extra garbage'`，断言 `result.messages` 有值）与
  `tryParsePartialJson returns null for totally invalid input`（`'not json at all without braces'` → `toBeNull`）；
  命题 008.33 的 `extractValidMessages filters out invalid messages` 与
  `extractValidMessages removes orphaned tool results`；
  命题 008.35 的 `validateSession returns valid for well-formed session` /
  `validateSession detects non-object session` / `validateSession detects invalid role` /
  `validateSession warns on consecutive user messages` /
  `repairSessionFile repairs a file with issues`（断言 `repaired:true` 且 `validation.valid:true`）。
- `tests/services/sessionFileRepairWiring.test.js`（纯 `assert` 脚本，可 `node <file>` 直跑）：
  命题 008.34 的 `.bak` 断言 `assert.ok(r.backupPath && fs.existsSync(r.backupPath), '.bak should exist')`（:63）
  与 `assert.ok(fs.existsSync(path.join(SESSIONS_DIR, sid + '.json.bak')), 'repair backup created')`（:89）；
  命题 008.33 的 `assert.strictEqual(re.messages.length, 2, 'invalid message dropped')`（:65）与
  `salvage yields messages` / `salvaged.messages.length === 1`（:72-73）；
  接线断言 `res._source === 'json-repaired'`（:86/:102）证明 `sessionPersistence.restoreSession`
  **真消费**了修复路径（而非只有单测在调）；
  门控断言 `gate off must not repair — falls back to null`（:118）与
  `no backup when gate off`（:120），以及源码级**六条** `assert.ok(/.../.test(src))`（:142-147：
  requires ./sessionFileRepair / calls repairSessionFile / uses tryParsePartialJson / reads the gate flag /
  tags repaired sessions / off-word byte-revert pattern）
  与 flagRegistry 的 `KHY_SESSION_FILE_REPAIR` 默认开（:157-160）。

**接入点.** `services/sessionFileRepair.js` → `validateSession` / `extractValidMessages` /
`tryParsePartialJson` / `repairSessionFile` / `validateSessionFile`；
门控 `KHY_SESSION_FILE_REPAIR`（flagRegistry :2630，default-on，真源由 `sessionFileRepairWiring.test.js:145/157-160` 钉住）；
上游 `services/sessionPersistence.js` → `restoreSession`（:1005）/ `persistSession`（:823）。

---

## 10. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\$\Delta\$+\lambda_\text{risk}\mathrm{Risk}(a)+\lambda_\text{irrev}\mathrm{Irrev}(a)
$$

本域与 $J$ 的关系分三类，**不重复声明 $\lambda$ 家族**（$\lambda$ 旋钮归 CB-SSP，本域不新开一套）：

### 10.1 折进 $J$ 的局部度量（分量）

| 本域局部度量 | 折进 $J$ 的哪个分量 | 载体 |
|---|---|---|
| 一次失败轮被回滚 ⇒ 下一轮**不重放**被污染的上下文 | $\lambda_\text{tok}\Delta\text{tok}$（此项恒为 $0$，是负向贡献的消除） | `commitTurn` 的回滚出口（命题 008.2） |
| 兜底文案若入史 ⇒ 模型照抄 ⇒ 多轮无用迭代 | $\lambda_\text{time}\Delta t$、$\lambda_\text{tok}\Delta\text{tok}$ | 命题 008.1 守的正是这条链的源头 |
| 成功轮滑窗把历史压回 $k$ 条 | $\lambda_\text{tok}\Delta\text{tok}$（窗宽恰为 $k$，**不是 $k+1$**） | 命题 008.3（修正后） |
| 森林扫描 / consolidate 蒸馏 / 文件锁等待 | $\lambda_\text{time}\Delta t$（异步化后不入用户可见路径） | `_forestCached` 的 SWR、`consolidateCurrent` 的 fire-and-forget |
| 一次 `FileLockTimeoutError` ⇒ Agent 转冲突副本 | $\lambda_\text{time}\Delta t$ 与 $\lambda_\text{risk}$（不覆盖是降险） | `conflictCopyPath` |
| fork 开新支而非把当前线拉长 | $\lambda_\text{tok}\Delta\text{tok}$（长线的上下文成本被切成两段各自封顶） | `sessionForkPlan.buildForkState` |

> **计量口径（承接 §2.2 的差一修正）**：本域一切「条数」读数——$k=30$ 历史窗、$L=50$ FSM 轨迹、
> $C=14$ 轮次轨迹——以及折进 $\lambda_\text{tok}\Delta\text{tok}$ 的 token 计量，都按**修正后**的
> $k$ 计。原稿的 $H[-k:]\oplus m_a$ 会得出 $k+1$ 条，使每轮的 $\Delta\text{tok}$ 系统性多算一条消息。

### 10.2 升级为 $J$ 的约束（可行域收缩，不是优化项）

| 约束 | 对应 §0 的哪条 | 与 CB-SSP 的关系 |
|---|---|---|
| 失败轮零新增；失败轮回到轮前 LSN | S1 | 与 $\Pi_{\mathcal C}$ 的活性约束同构：把「可能的状态集」裁到「无污染子集」。本域不降低 $J$，它保证 $J$ 的采样点干净 |
| 转移表良构 + 非法转移保态 + 吸收态不可逃逸（逐机器） | S2 | 结构化约束；CB-SSP 侧对应 `A(s) ≠ ∅` 的活性要求 |
| 森林无环 + 标号唯一确定 | S3 | 渲染的确定性是**可复现性约束**，CB-SSP 无对应物（它的路径本来就随机） |
| 跨实例写互斥（真获取）+ 硬超时 + 绝不静默覆盖 | S4 | 把「两个 Agent 同时改一个文件」从动作空间中整体切除 |
| 修复保 tool 配对 + 原子替换（`.bak` best-effort） | S5 | 数据无损约束；CB-SSP 侧对应 $r_T\preceq R_\text{max}$ 的风险封顶 |
| $L=50$（FSM 轨迹）/ $C=14$（轮次轨迹）/ $k=30$（历史窗） | 附加 | 有限记忆约束：观测层不得无限增长。CB-SSP 用预算表达同一意图 |

### 10.3 兑现为终势 $\Phi(s_T)$

本域对 $\Phi$ 的贡献不是「新定义一个大常数」，而是一条**分量等式**：

$$
\boxed{\;\mathrm{err}(r_t)=1\ \Rightarrow\ H_{t+1}\preceq H_{t-1}\ \wedge\ \text{本轮零新增}\;}
$$

即：**一次失败不在历史分量上留下痕迹**。载体是命题 008.1 与 008.2——失败轮不新增任何消息，
又把历史长度复位到轮前 LSN，于是「已发生的事」这一侧完全没变。这与
[DESIGN-MATH-007] §14 的 $\Phi$（交付为空则 $\infty$）是同一终势的两个观察面：
007 保证「终局必交付」，008 保证「中途失败不改写终局的历史分量」。

**为什么不是 $S_{t+1}=S_{t-1}$（原稿的全状态等式为何被撤回）**：
$S=(H,\mu,\pi)$，而本域唯一的回滚机制只复位 $H$ 一个分量——`chatStateIsolation/index.js:66`
的单语句 `messages.length = historyMark`。$\mu$ 在本轮内有自己的变异子且**没有任何恢复机制**：
`sessionSlots.js:101-103` 的 `applyInsightOnce` 把 insight 清空进 nextMetadata（一次性收件箱，
注入即消费，薄壳在 `sessionForestService.js:320-327` 回写），`consolidateCurrent`
（`sessionForestService.js:390`，节拍 `_consolidateEvery` :370）每 $N=5$ 轮把 memory 写回
metadata（:438-443）。$\pi$（拓扑位置）在本轮内不变，但也没有机制把它恢复到 $S_{t-1}$。
故全状态等式不成立；成立的是 $H_{t+1}\preceq H_{t-1}$，且 $\ell$ 非法时连 $H$ 都不回滚（命题 008.4）。
**把「$S_{t+1}=S_{t-1}$」当作 $\Phi$ 不变量的前提，是把一个分量的性质冒充成整个状态空间的性质。**
进台账 I-14。

另有一处**弱终势**：$\Phi$ 的另一形态是「恢复后序列必须可重放」。命题 008.33 的配对完整性
是它的**必要**检验形式（非充分，见该命题的修正）——孤儿 tool 结果会让下一次模型调用直接失败，
等价于把 $\Phi$ 推向 $\infty$。`sessionFileRepairWiring.test.js` 的 `res._source === 'json-repaired'`
断言即此约束的执行。

**一句话**：CB-SSP 在**期望代价**上做优化，本域在**单条确定性路径的状态洁净度**上做保证；
本域不降低 $J$ 的下界，它保证 $J$ 的每一个采样点都是干净的、且失败不累积进终势的历史分量。
两域对着同一个 $J$，但一个负责「选得便宜」，一个负责「绝不把一次失败变成永久状态」。

---

## 11. 未建模项与缺口台账

严格分三档。**提案不得写成事实**；标 `[提案]` 者在本仓无代码、无测试。

### 11.1 已实现且有性质证明（本篇的正式内容）

| # | 性质 | 证明 | 测试 |
|---|---|---|---|
| P-1 | 失败轮零新增消息（输出是 $H$ 的前缀） | 命题 008.1 | `chatStateIsolation/index.test.js` |
| P-2 | 失败轮原子回滚到 LSN 且撤回孤儿 user | 命题 008.2 | 同 P-1 |
| P-3 | 成功轮提交 + 滑窗保尾（$k\in\mathbb Z_{>0}$ 时恰为 $k$ 条） | 命题 008.3 | 同 P-1（含 `3.5`/`0` 放行边界） |
| P-4 | 非法 LSN 保守防呆（数组一字节不改） | 命题 008.4 | 同 P-1（六个坏值） |
| P-5 | 非法转移永不抛、状态不变、只落痕 | 命题 008.9 | `startupPhases.test.js` |
| P-6 | 吸收态不可逃逸（逐机器；$T_4=\varnothing$，repl 无吸收态） | 命题 008.11 | 同 P-5（仅覆盖 $T_1$） |
| P-7 | `reset` 是 ANY 态合法事件（REPL 安全网） | 命题 008.12 | 表内事实，无专属断言（见 I-1） |
| P-8 | NoopFsm 降级保持 API 同形、门控 default-on | 命题 008.14 | `startupPhases.test.js` 的 env 保存/恢复 |
| P-9 | 渲染是记录多重集的确定函数（稳定全序） | 命题 008.16 | `sessionTopology.test.js` |
| P-10 | DFS 前序标号双射 + depth 一致 | 命题 008.17 | 同 P-9 |
| P-11 | 森林无环、无孤儿丢失、重复 id 保留首条 | 命题 008.18 | 同 P-9（四条对应用例） |
| P-12 | 环检测上溯必然终止（防死循环） | 命题 008.19 | 同 P-9（`no throw/infinite loop`） |
| P-13 | insight 只读一次、再消费 no-op | 命题 008.20 | `sessionSlots.test.js` |
| P-14 | memory 绝不进本节点注入集 | 命题 008.21 | 同 P-13 |
| P-15 | 四层有序合并 + 空层剔除 + 钳位 8000 | 命题 008.22 | 同 P-13 |
| P-16 | fork 身份剥离（子节点自铸链） | 命题 008.23 | `sessionForkPlan.test.js` |
| P-17 | fork 三槽策略保序投影（inherit/none；systemPrompt 为条件投影） | 命题 008.24 | 同 P-16 |
| P-18 | 新近度三分段常值分类（1h / 7d） | 命题 008.25 | 表内事实，无边界断言（见 I-5） |
| P-19 | SWR：缓存命中恒返旧值 + 过期且空闲才调度重算 + 失败留旧 | 命题 008.26 | 无（见 I-6） |
| P-20 | 原子 test-and-set 跨进程互斥（无丢失更新） | 命题 008.27 | `fileLock.test.js`（8 fork workers） |
| P-21 | 硬超时抛错、绝不静默覆盖 | 命题 008.28 | 同 P-20 |
| P-22 | 僵尸锁可回收（四支判据）+ rename-steal 原子 + token 守门 | 命题 008.29 | 同 P-20（含 5 条 `_isStale`） |
| P-23 | 重入计数 + release 幂等 | 命题 008.30 | 同 P-20 |
| P-24 | 最大可解析前缀：存在则得、全坏则诚实返空 | 命题 008.32 | `sessionFileRepair.test.js` |
| P-25 | 最大一致子序列：**带 id 的** tool 结果必配对（必要条件，非充分） | 命题 008.33 | 同 P-24 + `sessionFileRepairWiring.test.js` |
| P-26 | 原子替换无部分写；`.bak` 为 best-effort | 命题 008.34 | `sessionFileRepairWiring.test.js`（默认参数下两处 `.bak` 断言） |
| P-27 | 校验与修复分离；warning 不影响 valid | 命题 008.35 | `sessionFileRepair.test.js` |
| P-28 | 孤儿轮只撤一条、绝不回滚整轮 | 命题 008.6 | **无测试**（设计声明在 `aiChatCore.js:2101-2108`）——降级记入 I-3 |

### 11.2 已实现但性质未证明（有观测、无证明、无度量）

| # | 现状 | 缺什么 | 风险 |
|---|---|---|---|
| I-1 | `fsm.js` 核心零行为覆盖：`tests/services/domain/state/stateMachine/__tests__/fsm.test.js` 是隔离空壳（:2-6 自述「原始测试因 UTF-8 CJK mojibake 损坏丢失，无本地恢复源」，全文仅 `expect(true).toBe(true)`）；`tests/services/stateMachine/stateMachine.test.js`（9 条 jest）只对 7 个 shim 导出断言 `toBeDefined()`/`typeof 'object'` | 环形缓冲模运算与环绕淘汰（命题 008.15 的后半）、`buildTable` 封闭性抛 `TypeError`（命题 008.10）、钩子 `queueMicrotask` + 吞异常（命题 008.13）、`NoopFsm` 降级行为（命题 008.14）**全部无断言** | 本域「数学灵魂」最集中的一处（模运算 + 全函数补全 + 吸收态）恰好是测试真空。债务登记在 `docs/05_TEST_测试/tests-debt/DEBT.md`（:335 逐条列出该空壳文件）；`fsm.test.js:6` 自述里的 `tests/DEBT.md` 是**代码与文档共用的陈旧指针**，该路径在仓内不存在 |
| I-2 | `commitTurn` 在 `historyMark === messages.length` 时返回 `rolledBack:true` 但数组一字节未变（命题 008.5） | 返回值语义与数组语义脱钩；调用方若据 `rolledBack` 记账会对不上 | 测试**如实钉死了这条边界**，所以它不是隐蔽 bug；但它是一个「测试保护着的误导性 API」 |
| I-3 | `_uncommitOrphanTurn`（`aiSession.js:347`）无专属单测 | 命题 008.6/008.7 只有源码注释作声明 | 「绝不回滚整轮」是 DESIGN-ARCH-046 的核心安全属性，却零执行验证；四个调用点（`aiChatCore.js:3784/3860/3937/4086`）也只在生产中被动触发 |
| I-4 | `turnPhaseTracker` 无测试文件（两轮 Glob 均无命中），且其滑窗用 `slice` + 展开（$O(C)$）而 `fsm.js` 用模运算环形缓冲（$O(1)$） | 16 阶段映射表、三张镜像表、`TRAIL_CAP=14` 全无断言；两个同数学对象的实现无共同抽象 | 映射表错一行 = 用户看到错误的阶段名；无测试即无保护 |
| I-5 | `_deriveStatus` 是无滞回分段常值分类器（命题 008.25） | 边界值 $\alpha_1$ / $\alpha_2$ 无断言；无去抖 | 会话可在 1h 边界反复 `active↔idle` 抖动，森林视图随之闪动 |
| I-6 | 森林 SWR 缓存 `_FOREST_TTL_MS = 15000`（命题 008.26） | 陈旧窗口、并发 fork 下的一致性、`_forestRefreshing` 竞态无测试 | 「15 秒内看不到刚 fork 的新分支」无任何断言或文档说明这个窗口的可见后果 |
| I-7 | `maxHistory` 截断与角色交替存在**未被测试覆盖的冲突**：成功轮保留末尾切片时，若 $k$ 过小可能把本轮 user 消息切掉，留下以 assistant 开头的历史——正是失败轮那条防线（命题 008.1/008.2）想保护的形态 | `index.test.js` 只验了「切片保留谁」（`m.slice(0,2)` 等于 `before.slice(2,4)`），**没验交替性** | 部分 API 严格要求 user/assistant 交替；`queryEngine` 的 `MAX_HISTORY=30` 目前够大故未爆，但性质未被证明 |
| I-8 | `_fileLock.js` 的 `STALE_MS = 3 × HEARTBEAT_MS` 这一比例（命题 008.31） | 无常量断言；`POLL_MIN_MS`/`POLL_MAX_MS` 的区间与均值（$\mathbb E[\Theta]=137\,\mathrm{ms}$）也无断言 | 改任一回让另一定律失效而不红 |
| I-9 | `tryParsePartialJson` 最坏 $O(n^2)$（最多 $n$ 个候选前缀各 $O(n)$ 解析）且**无长度上限、无超时** | 无测试对其设界；MB 级截断会话上是延迟隐患 | 恢复路径本身可能成为挂起点——与 `_fileLock` 的硬超时设计取向相反 |
| I-10 | fork 的 `compress` 策略在无 LLM 时「诚实退化为 inherit」（`sessionForkPlan.js:169` 注释） | 退化无任何可观测信号、无测试 | 用户以为做了压缩，实际只是继承 |
| I-11 | `tools/_fileLock.js` 的 `meta.mode` 是「为将来共享读锁计数预留」，读路径实际零锁（advisory） | 文档状态口径未对齐：[DESIGN-ARCH-022] 文档头标 `IMPL-STATUS: todo` 而实现已存在 | 读侧并发无保护这件事没有任何地方明说 |
| I-12 | `_wouldCycle`（`sessionTopology.js:149-163`）的 `seen` 支（:156-157「已存在的旧环，保守判真」）无测试 | `cycle is broken, marked, no throw/infinite loop`（:95-108）只覆盖 a↔b 直接闭环（命中 `targetId` 的 :153-155 支）；「长链 + 祖先环不含本节点」这一形态零断言 | 缺的只是该形态的覆盖。**原稿把风险写成「保守判真会把一条合法长链误判成环并断边，静默改变拓扑」——该故障模式在数学上不可达**：`seen.has(cur.id)` 为真当且仅当同一次上溯中同一 id 出现两次，而合法（无环）链上每个 id 至多出现一次，循环至 `parentId` 为空自然返 false（:162）。它真正的问题只是无测试，不是有误判风险 |
| I-13 | `services/workflow/index.js` 与 `services/marshal/index.js` 只是自动生成 shim（真源在 `domain/project/workflow` 与 `domain/security/marshal`） | 本域取证未深入这两个真源目录 | 若它们也持有会话状态，本域覆盖不全 |
| I-14 | **回滚只复位 $H$，不复位 $\mu$ 与 $\pi$**：`chatStateIsolation/index.js:66` 只改 `messages.length` | 没有任何机制把本轮内被改过的 metadata 恢复到 $S_{t-1}$：`applyInsightOnce`（`sessionSlots.js:101-103`）注入即消费并由薄壳回写（`sessionForestService.js:320-327`），`consolidateCurrent`（:390）每 5 轮写 memory（:438-443） | 「失败轮原子回滚」是**分量级**性质。原稿 §0 的 $S_{t+1}=S_{t-1}$ 与 §10.3 的全状态 $\Phi$ 等式因此被撤回；若未来要求全状态原子性，需先定义 $\mu$ 的快照点与回放点 |
| I-15 | `repairSessionFile` 的 `.bak` 是 best-effort | `opts.backup === false`（:236 公开入参）或 `copyFileSync` 失败（:320-322）时仍返 `repaired:true` 而零 `.bak` | 「修复成功 ⇒ 必有 .bak」这条数据无损约束无强制点；调用方不能据 `repaired` 推断 `.bak` 存在。原稿命题 008.34 与 §0 的 S5 已相应降级 |
| I-16 | 缺 `tool_call_id` / `toolCallId` 的 tool 结果不被摘除 | 第二遍守卫 `if (resultId && …)`（:213）在 `resultId` 为假时放行，输出带 `tool_call_id === undefined`；第一遍 `if (callId)`（:201）不会把 `undefined` 设进 map | 命题 008.33 的不变式对该形态不成立（已加「带 id」前件）；这类消息进入重放时的行为未测 |
| I-17 | 配对完整只是「恢复后可重放」的**必要**条件 | 角色交替在 `validateSession` 里只降级为 warning（:134-136）；截断可产生以 assistant 开头的历史（I-7） | 充分性无证明。原稿命题 008.33 自称「充要条件」已撤回；要升级需先解决 I-7 |

### 11.3 仅是提案（本仓无代码、无测试；严禁当作事实引用）

| # | 曾被提出的模型 | 为何不成立 / 缺什么 |
|---|---|---|
| P-1' | **会话历史的角色交替不变量**（$\forall i: \mathrm{role}(H_i)\ne\mathrm{role}(H_{i+1})$） | 代码里只有 `sessionFileRepair.validateSession` 把它降级为 **warning**（`consecutive user messages`，:134-136），`commitTurn` 完全不检查交替。要把 warning 升成不变量，需先解决 I-7 的截断冲突 |
| P-2' | **历史窗口的 LRU / 淘汰策略** | 实际是 `slice(-k)` 的**纯尾部截断**（命题 008.3），没有任何使用频率或重要度权重。LRU 需要命中计数器，代码里不存在 |
| P-3' | **锁的公平性 / 队列顺序保证** | `acquire` 是「重试直到成功」，退避为 $U[25,250)$ 均匀抖动（命题 008.31），**无 FIFO 队列、无票据**。公平性在此设计中不被追求——只追求「最终互斥 + 不饿死（有硬超时出口）」 |
| P-4' | **读写锁的共享计数**（`meta.mode: 'shared'` 的真正语义） | `mode` 字段被写入但读路径零锁（I-11）。要实现共享读锁需先有计数器和相应的排斥规则，本仓无此代码 |
| P-5' | **修复质量的度量**（恢复了百分之多少的消息、多少条配对被补救） | `repairSessionFile` 只返回 `{messageCount: n → m}` 的字符串 warning（:351），无结构化保留率、无落盘、无聚合。有观测无估计 |
| P-6' | **森林拓扑的在线不变量监控**（环率、孤儿率、最大深度分布） | `buildForest` 每次调用从头算，无计数器、无直方图。要做需先补遥测 |
| P-7' | **回滚率 / 污染率作为系统健康指标** | `commitTurn` 的三种返回组合不进任何统计。这是本域最直接的「数学灵魂」空白：$\Pr(\mathrm{err}(r_t))$ 这个量**根本没有被估计** |

### 11.4 未读文件（本篇未据其下任何结论）

`utils/crossBranchSynthesis.js` 的 `planSynthesis` / `applySynthesis` **函数体**与
`[[SYNTHESIS]]` / `[[NODE ...]]` 标记的具体算法（只读了导出 :184-186 与 `synthesisEnabled` :33）；
`services/sessionPersistence.js` 的 `restoreSession` / `persistSession` **函数体**（只确认了签名
:823/:1005 与 :940 行附近「权威恢复源是已同步 fsync 落盘的 JSONL」的注释，
以及 `sessionFileRepairWiring.test.js` 对 `_source === 'json-repaired'` 的断言）；
`cli/ai.js` 中 DESIGN-ARCH-046 §2.4 所述「权威历史孤儿轮回滚」的调用现场（只确认了 :645/:723 两处注入）；
`sessionForestService.listForest` 的 :125-170（记录 → forest 的映射细节）；
`tests/tui/topologyPanel.test.js`（130 行，Glob 确认存在；5 条 jest `test`，需
`NODE_OPTIONS=--experimental-vm-modules` 否则自跳过，本轮未读其断言）；
`utils/flagRegistry/index.js` 的实现（只 Grep 到 `KHY_FSM_ENABLED` 在 :3283 的
`{ mode: 'default-on', off: 'CANON', default: true }` 与 `KHY_SESSION_FILE_REPAIR` 在 :2630 的默认开）；
`services/tool/toolUseLoopCore.js` 的 `getHistory()` 消费方（本轮 Grep 该文件
`getHistory|getState|toJSON\(\)` 零命中，但未做全仓符号普查确认别处是否读 toolLoop 影子机的历史。

---

## 12. 零硬编码原则

**可调项全部经 env + 命名常量，默认值与旧行为逐点等价**：

| env | 命名常量（缺省） | 夹取/校验 | 载体 |
|---|---|---|---|
| `KHY_FSM_ENABLED` | flagRegistry `default-on`（`off: 'CANON'`） | — | `utils/flagRegistry/index.js:3283`；`domain/state/stateMachine/fsm.js:246-252`（registry 不可用时保守回落「开」） |
| `KHY_SESSION_TOPOLOGY` | 缺省开 | falsy 集 `{0,false,off,no}`（大小写 + trim） | `utils/sessionTopology.js:32-39` |
| `KHY_SESSION_SLOTS` | 缺省开 | 同上 | `utils/sessionSlots.js:48-55` |
| `KHY_FORK` | 缺省开 | falsy 集 ∪ 空串 | `domain/session/session/sessionForkPlan.js:189-196` |
| `KHY_TOPOLOGY_ACTIVE_MS` | $3.6\times10^{6}$（1h） | 须有限且 $>0$ | `sessionForestService.js:94-102` |
| `KHY_TOPOLOGY_IDLE_MS` | $6.048\times10^{8}$（7d） | 同上 | 同文件 |
| `KHY_CONSOLIDATE_EVERY` | $N=5$ | 有限且 $>0$，`Math.floor` | 同文件 `_consolidateEvery`（:370-374） |
| `KHY_FILE_LOCK_DIR` | `<tmpdir>/khy-file-locks` | 惰性解析（每次调用重读，可热改） | `tools/_fileLock.js:45-47` |
| `KHY_FILE_LOCK_TIMEOUT_MS` | $30000$ | 有限且 $>0$ | 同文件 `DEFAULT_TIMEOUT_MS`（:48）+ `_envInt`（:88-91） |
| `KHY_FILE_LOCK_HEARTBEAT_MS` | $5000$ | 同上 | 同文件 `HEARTBEAT_MS`（:49） |
| `KHY_FILE_LOCK_STALE_MS` | $15000$（$=3\times$ 心跳） | 同上 | 同文件 `STALE_MS`（:50） |
| `KHY_FILE_LOCK_DISABLED` | `'1'` 时整体关闭 | 精确等于 `'1'` | 同文件 `acquireForToolCall`（:347） |
| `KHY_SESSION_FILE_REPAIR` | flagRegistry default-on | falsy 集 | `services/sessionPersistence.js`（经 `sessionFileRepairWiring.test.js:145/157-160` 钉住） |
| `queryEngine` 的 `maxHistory` | `MAX_HISTORY = 30` | `options.maxHistory \|\| MAX_HISTORY` | `services/queryEngine.js:38/:260` |
| `aiSession` 的 `MAX_HISTORY` | `resolveMaxHistory(process.env)` | 解析器单一真源 | `cli/aiSession.js:30` |

**刻意不可配的防呆硬上限**（命名常量即单一真源，无 env 放大通道——放大它们等于推翻防呆设计）：

| 常量 | 值 | 载体 | 为何不可配 |
|---|---|---|---|
| `DEFAULT_HISTORY_LIMIT` | $50$ | `domain/state/stateMachine/fsm.js:24` | 环形缓冲容量；构造参数 `historyLimit` 可覆盖，但必须是正整数（:88-91），非整数/非正回落本值 |
| `TRAIL_CAP` | $14$ | `domain/state/stateMachine/turnPhaseTracker.js:88` | 轮次轨迹封顶；可配则「有限记忆」不再是结构常数 |
| `SLOT_MAX` | $\{8000,4000,4000\}$ | `utils/sessionSlots.js:37-41` | 槽文本上限；注释明写「env 不参与：确定性纯叶子」——可配则纯叶子的确定性契约破裂 |
| `_MAX_TITLE_LEN` | $200$ | `domain/session/session/sessionForkPlan.js:35` | fork 标题钳位；纯叶子不读 env（契约 :6-7） |
| `SCOPE_SWITCH_TIMEOUT_MS` | $3000$ | `cli/aiSession.js:56` | scope switch 期间的撤回豁免窗 |
| `POLL_MIN_MS` / `POLL_MAX_MS` | $25$ / $250$ | `tools/_fileLock.js:51-52` | 退避抖动区间；与 `STALE_MS` 的比例关系（I-8）依赖它们稳定 |
| `VALID_ROLES` / `REQUIRED_MESSAGE_FIELDS` | 4 角色 / `['role','content']` | `services/sessionFileRepair.js:24-26` | 结构校验的判据真源 |

**$\lambda$ 家族不归本域**：$g(s,a,s')$ 的五个权重继承 CB-SSP §1，本域不新开一套 env 旋钮，
只贡献分量与约束（见 §10）。本域若自行引入 $\lambda$ 旋钮，等于在两域之间制造第二个 $J$——
这是明确的**反模式**。

---

*本文档只描述已落地之物。凡本篇未列为「已实现且有性质证明」的，一律不得在评审或软著材料中
当作既有事实引用。*
