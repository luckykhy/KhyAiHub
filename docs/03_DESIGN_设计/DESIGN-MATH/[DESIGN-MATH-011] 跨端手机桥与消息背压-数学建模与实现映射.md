<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-011 | 阶段: 设计 -->
# 跨端手机桥与消息背压：数学建模与实现映射（cross-device-bridge）

> 本文档是**落地后的形式化规格**：讲「系统现在是什么数学对象、每个构件满足什么性质、哪条测试证明哪条性质、性质对应哪段代码」。不讲动机，不复述背景。
>
> 代码锚点以 `core/runtime/node/backend/` 为根（源码 `src/`）。本域测试落点**有三处**，本文按实际落点书写：
> `tests/`（jest 与 `node:test` 混居）、`src/services/crossPlatform/ws/*.test.js`、`src/services/domain/network/phone/*.test.js`（后两处是与源码同目录共置的 `node:test` 套件）。
>
> 统一目标 $J$ 沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1 的定义。
>
> **行数读数方法**：本文所有「文件共 N 行」一律由 `[System.IO.File]::ReadAllLines(path).Length` 得出，**计入空行**。`Get-Content | Measure-Object -Line` 不计空行，曾让 14 个测试文件的行数全部偏低 11–125 行；该读数法在本域已废用。

**阅读前的四条边界（先声明，避免误读）**：

1. 本域**没有统一的背压框架**。三条互不相连的信道（4 端 WS 同步、TLS 设备链、ilink 微信长轮询）各自实现自己的一套容量与丢弃策略，彼此不共享令牌桶、信用量或拥塞窗口。本文分别建模，不假装它们是同一个调度器。
2. 本域**没有任何 $\lambda/\mu$ instrumentation**。所有 $\rho=\lambda\,\mathbb{E}[S]$ 判据只能作为**设计判据**写下，不能从运行系统算出——这是 §8.3 第一号提案。
3. `services/realtime/index.js` 的 provider 连接器（openai / gemini / azure / bedrock / vertex / xai）**只解析 URL 与 key**，创建 WebSocket 后无 `onclose`、无重连、无背压；`services/{messaging,remote,remotedev,syscallGateway}/index.js` 是转发到 `services/domain/` 的自动生成 shim。二者**不在本域的数学模型内**，只在 §8 台账里点名。
4. `crossPlatformHub.js:70` 的 `_maxDevicesPerUser = 10` 全 `src/` 只有这一处赋值、零引用（本轮 Grep 确认），是**声明未执行的容量上限**，本文不把它当性质。

---

## 0. 一页纸总览

### 0.1 目标问题

本域在数学上是**一组带准入控制的有界缓冲存储转发网络（$M/G/1/K$ 损失系统家族），外加一个确定性重放窗口认证谕示**。设计问题不是在「丢」与「等」之间取平衡，而是**在内存预算的约束下，选取容量 $K$ 与丢弃策略 $\sigma$ 使加权丢失最小**：

$$
\boxed{\;
(K^\*,\sigma^\*)=\arg\min_{(K,\sigma)\in\mathcal K\times\Sigma}\ \sum_{i=0}^{3} w_i\,P^{(i)}_\text{loss}\big(\lambda,\mathbb{E}[S],K,\sigma\big)
\quad\text{s.t.}\quad K\,\bar b\le R_\text{mem}
\;}
$$

其中 $P^{(i)}_\text{loss}$ 是优先级类 $i$ 的丢失概率，$w_0>w_1>w_2>w_3$ 是类权重，$\bar b$ 是单条目的平均字节数，$R_\text{mem}$ 是内存预算。到达率 $\lambda$、服务时间 $S$、$\bar b$、$R_\text{mem}$ 在代码里**都没有对应载体**（§8.3），所以上式是**设计判据**而非运行时可估值；代码实际给出的是对 $(K,\sigma)$ 的一次具体选取：

$$
(K,\sigma)\in\Big\{\underbrace{(1000,\ \sigma_\text{evict-oldest-LOW})}_{\text{hub 离线队列}},\ \underbrace{(10,\ \sigma_\text{drop-newest})}_{\text{ilink 串行队列}},\ \underbrace{(3,\ \sigma_\text{drop-oldest})}_{\text{出站草稿桶}},\ \underbrace{(4096,\ \sigma_\text{FIFO 淘汰最旧 1 条})}_{\text{nonce 表}},\ \underbrace{(1000,\ \sigma_\text{FIFO 淘汰最旧一半})}_{\text{去重表}}\Big\}
$$

**命题 011.42（目标问题的良构性；本节三处更正）.** 上式为良构优化问题；本文早期版本把同一件事写成

$$
(K^\*,\sigma^\*)=\arg\min_{(K,\sigma)}\,P_\text{loss}(\lambda,\mathbb{E}[S],K,\sigma)\ \ \text{s.t.}\ \ |Q_t|\le K\ \ \forall t,\qquad \rho=\lambda\mathbb{E}[S]<1
$$

该式**病态**，三处均已修正：

- **(a) $\rho<1$ 不是约束，是前提。** 原式把它写进 $\text{s.t.}$，但它既不含 $K$ 也不含 $\sigma$，可行集与决策变量完全无关。它的真实身份是**稳定性前提**：$\rho\ge1$ 时队列不存在稳态分布，$P_\text{loss}$ 本身无定义，谈不上最小化。故已移出约束集、改列为「$\rho<1$ 时方可谈 $P_\text{loss}$」。
- **(b) 原目标对 $K$ 单调不增，且无代价项 ⇒ 最优解退化。** 损失系统的 $P_\text{loss}$ 对容量 $K$ 单调不增，而 CB-SSP 的 $J$（§1、§7）里没有任何 $K$ 的资源/内存代价项。缺了这一项，最优解必然落在可行 $K$ 的最大端、$\sigma$ 任意取，$(K^\*,\sigma^\*)$ 不是真正被确定的。补上内存预算 $K\bar b\le R_\text{mem}$ 后，$P_\text{loss}$ 对 $K$ 递减、预算对 $K$ 递增，二者交出一条可行前沿，问题才有内点解。
- **(c) $|Q_t|\le K$ 不是约束，是策略的不变量。** 它是策略自身的产物，对任何 $K$ 都自动成立（已由命题 011.1 / 011.5 / 011.8 / 011.11 分别证明），写进 $\text{s.t.}$ 不改变可行集。已移出约束集，改列为定理。

*证明要点*：(a) 由 $M/G/1$ 稳定性定理，$\rho<1\iff$ 存在稳态；(b) 由 Erlang 损失系统容量单调性；(c) 四个容量不变式各自在 §2 给出代码级证明。

**未闭环（登记于 §8.3）**：$R_\text{mem}$ 与 $\bar b$ 无代码载体；且「代码的点测规则 $\sigma_\text{evict-oldest-LOW}$ 是否达到上述加权最优 $\sigma^\*$」在没有 $(\lambda,\mathbb{E}[S])$ 观测时**不可判**——本文不断言它最优，只断言它是权重序 $w_0>\dots>w_3$ 诱导出的点测（myopic）规则。

三条时限尺（看门狗 $T_q=600\,\text{s}$、权限截止期 $T_p=120\,\text{s}$、轮询预算 $N_\max=\lceil T/p\rceil$）与三种退避函数（二进制指数、两级阶梯、截断指数）共同把**持锁时长**的尾部钉住；安全侧由 $\pm300\,\text{s}$ 时钟窗 $\cap\ 4096$ 容量 nonce 集给出**确定性**（错误拒绝率为 0，非概率）的重放拒绝，但该拒绝的**完全性是有条件的**（命题 011.31），由容量 1 的信号量 $+$ fail-closed 默认值 `deny` 保证「没人理 $\ne$ 默许」。

### 0.2 构件总表

| 构件 | 数学对象 | 核心性质 | 模块（`src/` 相对路径） | 测试 |
|---|---|---|---|---|
| hub 有界离线队列 | $M/G/1/K$ 损失系统，$K=1000$，四级优先级类 | 长度恒 $\le1000$；满时淘汰最旧 LOW、否则丢新 | `services/crossPlatform/crossPlatformHub.js` | `tests/services/crossPlatform/crossPlatformHub.unit.test.js` |
| 设备心跳清扫 | 离散时间清扫器 + 整数倍陈旧判据 | $T_\text{stale}=3\,T_\text{sweep}=90\,\text{s}$；判据严格大于 | 同上 `_evictStaleDevices` | 同上（fake timers） |
| 会话版本号 | 每会话单调计数器（单参与者 Lamport 全序） | register $\Rightarrow1$，update $\Rightarrow v+1$，重启续接 | 同上 `updateSession`；`services/crossPlatform/ws/syncServer.js` | 同上（version 1 → 2） |
| 落盘写穿透合并 | 有界速率压降（debounce） | $r_\text{out}\le1/5\,\text{s}^{-1}$，与 $\lambda$ 无关 | `services/crossPlatform/ws/syncServer.js` | （无直接单测） |
| 客户端重连退避 | 确定性二进制指数函数（无抖动） | $t_{n+1}=\min(2t_n,60000)$，$t_1=5000$；hello 复位 | `services/crossPlatform/wsClientCore.js` | （无直接单测） |
| 设备身份派生 | 抗碰撞哈希截断函数 | $\text{deviceId}=\mathrm{SHA256}(\text{SPKI DER})[0{:}8]$ 的小写 hex | `services/crossPlatform/ws/deviceSignatureAuth.js` | `src/services/crossPlatform/ws/deviceSignatureAuth.test.js` |
| 重放窗口认证谕托 | $\pm\theta$ 时钟窗 $\cap$ 容量 $N_\text{seen}$ 已用集 | $\lvert\text{now}-ts\rvert\le\theta$ 且 $ts\notin\text{seen}$；$\lvert\text{seen}\rvert\le4096$ | 同上 `verifyAuthFrame` | 同上（`clock_skew` / `nonce_replay`） |
| 登记名额闸门 | 容量 $M$ 的准入，无淘汰路径 | 满则拒新；同 key 幂等不占名额 | 同上 `enroll`；`services/crossPlatform/ws/deviceLinkWss.js` | `deviceRegistrationFlow.test.js` / `deviceRegistryShared.test.js` / `deviceLinkWss.test.js` |
| presence 广播 | userId 等价类划分 | 只披露同一 userId 的设备 | `services/crossPlatform/ws/syncServer.js` | `tests/routes/crossPlatform.auth.test.js` |
| ilink 串行队列 | $M/G/1/K$，$K=10$，$c=1$ | 全局 FIFO + drop-newest；$\rho<1$ 才稳 | `services/domain/messaging/channels/ilinkDispatcher.js` | `tests/services/channels/ilinkChannel.test.js`（串行不重叠） |
| 进程级执行互斥 | 容量 1 的二值信号量（promise 链尾） | **持锁区间**互斥；被看门狗弃掉的轮次可并发放飞（011.40） | `services/domain/messaging/channels/ilinkExecutionLock.js` | `tests/services/channels/ilinkExecutionLock.test.js` |
| 墙钟看门狗 | $\mathrm{Promise.race}([turn, timer])$ | 超时即放行队列；被弃 promise 必挂 catch | `ilinkDispatcher.js` `_chatWithWatchdog` | `tests/services/channels/ilinkStability.test.js` |
| 单槽权限会合 | 容量 1 信号量 + 截止期 + fail-closed 默认 | 超时一律 `deny`，绝不 resolve 空串 | `ilinkDispatcher.js` `_askPermission` | `tests/services/channels/ilinkPermission.test.js` |
| 出站草稿桶 | 按发送者分桶的有界 FIFO + TTL | $\lvert\text{bucket}(u)\rvert\le3$；过期只清不送 | `services/domain/messaging/channels/ilinkReplyDraft.js` | `tests/services/channels/ilinkDraft.test.js` |
| 轮询/出站退避 | 两级阶梯函数 + 截断指数函数（纯叶子） | $d(n)=30000\,\mathbb 1[n\ge3]+3000\,\mathbb 1[n<3]$；$d(a)=\min(800\cdot2^{a-1},8000)$ | `services/domain/messaging/messaging/ilinkSendPolicy.js` | `tests/services/messaging/ilinkCore.test.js` / `tests/services/channels/ilinkStability.test.js` |
| 去重表 | LRU 的 2-近似（溢出淘汰最旧一半） | 摊还 $O(1)$；无 message_id 一律放行 | 同上 `createDedupe` | `tests/services/messaging/ilinkCore.test.js` |
| 信箱轮询预算 | deadline 算术 | $N_\max=\max(1,\lceil T/p\rceil)=60$ | `services/domain/network/phone/phoneBridgeMailbox.js` | `src/services/domain/network/phone/phoneBridgeMailbox.test.js` |
| 告警抑制窗 | **固定/翻滚窗口**计数 + 内存上界 | 窗口 $W=600\,\text{s}$；表 $>256$ 项整表清空 | `ilinkDispatcher.js` `_noteUnlistedSender` | （无直接单测，§8.2） |

### 0.3 统一性论断

本域全部机制不是十几套启发式，而是**同一个决策的四种投影**：在「来多少（$\lambda$）、服务多快（$\mathbb{E}[S]$）、缓冲多大（$K$）」三者中，代码只选了第三者——**用有限的 $K$ 换取「无界等待」不可能出现**。于是：

- 容量 $K$ 是**唯一的资源分配手段**（没有令牌桶、没有信用量、没有速率控制）；
- 丢弃策略 $\sigma$ 是**唯一的调度手段**（优先级只在丢的时候起作用，不在送的时候起作用）；
- 时限（看门狗 / 截止期 / 轮询预算）是**唯一的长尾截断手段**；
- 退避是**唯一的供给侧节流手段**（且确定性、无抖动，因此会同步——见命题 011.24）。

**Little 定律对损失系统同样成立，只需换分子。** 记 $\lambda$ 为到达率、$\lambda_\text{acc}=\lambda(1-P_\text{loss})$ 为**获准入**的到达率，则稳态下

$$
L=\lambda_\text{acc}\,W=\lambda\,(1-P_\text{loss})\,W .
$$

本文早期版本写「Little 定律只在队列未满的瞬态成立；满时 $L$ 被 $K$ 截断」——这是**错的**：定律不因队列满而失效，失效的只是把 $\lambda$ 当分子的写法；$K$ 截断的是队列长度的取值上界，与定律的适用性无关（两件不同的事）。本域没有 $\lambda$、$W$、$P_\text{loss}$ 的采集点，故该式只能作为设计判据写下（§8.3 第四、五号提案）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体（代码里的真实名字） |
|---|---|---|
| $Q$ | hub 的有界离线队列 | `crossPlatformHub._messageQueue`（`crossPlatformHub.js:67`） |
| $K_Q$ | 离线队列容量 $=1000$ | `this._maxQueueSize = 1000`（`crossPlatformHub.js:69`） |
| $p(m)$ | 消息优先级类，$p\in\{0,1,2,3\}$ | `PRIORITY`（`crossPlatformHub.js:52`：`CRITICAL:0 / HIGH:1 / NORMAL:2 / LOW:3`） |
| $D$ | 设备表 $\text{deviceId}\mapsto\text{DeviceInfo}$ | `crossPlatformHub._devices` |
| $\mathrm{lastSeen}(d)$ | 设备最近心跳时刻 | `DeviceInfo.lastSeen`（`registerDevice` / `touchDevice` 写） |
| $T_\text{sweep}$ | 心跳清扫周期 $=30000$ ms | `setInterval(…, 30000)`（`crossPlatformHub.start`，:97-99） |
| $T_\text{stale}$ | 陈旧阈值 $=90000$ ms | `STALE_THRESHOLD = 90_000`（`crossPlatformHub.js:601`） |
| $v_s$ | 会话版本号（每会话单调整数） | `SessionState.version`（`registerSession` 置 1 / `updateSession` +1） |
| $\Delta_\text{persist}$ | 落盘合并窗 $=5000$ ms | `PERSIST_INTERVAL_MS`（`ws/syncServer.js:62`） |
| $t_n$ | 第 $n$ 次重连间隔 | `_reconnectInterval`（`wsClientCore.js:46`） |
| $t_1,\ t_\max$ | $5000$ / $60000$ ms | `DEFAULT_RECONNECT_INTERVAL_MS` / `MAX_RECONNECT_INTERVAL_MS`（`wsClientCore.js:34-35`） |
| $T_\text{ping}$ | 客户端 ping 周期 $=25000$ ms | `PING_INTERVAL_MS`（`wsClientCore.js:36`） |
| $\theta$ | 设备时钟偏差窗 $=300000$ ms | `MAX_SKEW_MS = 5*60*1000`（`deviceSignatureAuth.js:40`） |
| $N_\text{seen}$ | 每设备 nonce 表容量 $=4096$ | `SEEN_LIMIT`（`deviceSignatureAuth.js:43`） |
| $M$ | 设备登记名额上限 $=8$ | `DEVICE_LINK_MAX_DEVICES`（`constants/serviceDefaults.js:177`） |
| $B_\text{frame}$ | 单帧准入 $=2^{20}$ 字节 | `maxPayload: 1024*1024`（`ws/deviceLinkWss.js:262`） |
| $K_d$ | ilink 串行队列容量 $=10$ | `ilinkDispatcher.js:879` 字面 `>= 10` |
| $T_q$ | 单次查询看门狗 $=600000$ ms | `ILINK_QUERY_TIMEOUT_MS`（`serviceDefaults.js:485`） |
| $T_p,\ g$ | 权限截止期 / 迟到宽限 $=120000$ / $15000$ ms | `ILINK_PERMISSION_TIMEOUT_MS` / `ILINK_PERMISSION_GRACE_MS`（`serviceDefaults.js:474,478`） |
| $K_b,\ \tau$ | 每发送者草稿桶上限 / TTL $=3$ / $120000$ ms | `ILINK_DRAFT_MAX` / `ILINK_DRAFT_TTL_MS`（`serviceDefaults.js:562,551`） |
| $C$ | 去重表容量 $=1000$ | `ILINK_DEDUPE_MAX`（`serviceDefaults.js:471`） |
| $T_\text{poll}$ | ilink 长轮询挂起上限 $=35000$ ms | `ILINK_GETUPDATES_TIMEOUT_MS`（`serviceDefaults.js:388`） |
| $T_\text{hb},\ T_\text{hb,stale}$ | 跨进程心跳最小写入间隔 / 停摆阈值 $=60000$ / $240000$ ms | `ILINK_HEARTBEAT_MIN_INTERVAL_MS` / `ILINK_HEARTBEAT_STALE_MS`（`serviceDefaults.js:492,498`） |
| $T_m,\ p_m$ | 信箱轮询总时限 / 步长 $=30000$ / $500$ ms | `PHONE_BRIDGE_MAILBOX_TIMEOUT_MS` / `PHONE_BRIDGE_MAILBOX_POLL_MS`（`serviceDefaults.js:220-221`） |
| $W$ | 告警抑制窗 $=600000$ ms | `ILINK_ALLOW_WARN_WINDOW_MS`（`serviceDefaults.js:533`） |
| $A_\text{warn}$ | 告警表内存上界 $=256$ 项 | `ilinkDispatcher._noteUnlistedSender` 内 `size > 256`（:745） |
| $J$ | CB-SSP 统一目标 | $g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\$\Delta\$+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}$（`[DESIGN-ARCH-002]` §1） |

---

## 2. 有界缓冲：$M/G/1/K$ 损失系统家族

### 2.1 hub 离线队列（$K=1000$，四级优先级丢弃）

**定义.** 记队列 $Q=(m_1,\dots,m_n)$ 按插入序排列，$n=|Q|\le K_Q$。丢弃策略

$$
\sigma(m_\text{new})=
\begin{cases}
\text{evict }m_{i^\*}\ \big(i^\*=\min\{i: p(m_i)\ge p_\text{LOW}\}\big),\ \text{then push} & n=K_Q\ \wedge\ i^\*\ \text{存在}\\[4pt]
\text{drop }m_\text{new} & n=K_Q\ \wedge\ \neg\exists i: p(m_i)\ge p_\text{LOW}\\[4pt]
\text{push} & n<K_Q
\end{cases}
$$

其中 $p_\text{LOW}=\texttt{PRIORITY.LOW}=3$。

**命题 011.1（容量不变式）.** $\forall t:\ |Q_t|\le K_Q=1000$。
*证明要点*：`_enqueueMessage` 的 push 只发生在两个分支——$n<K_Q$ 直接 push（长度 $+1\le K_Q$），或 $n=K_Q$ 时先 `splice(lowIdx, 1)` 再 push（长度不变）。见 `crossPlatformHub.js:541-552`。

**命题 011.2（淘汰候选恰为 LOW 类）.** 因 $p$ 的定义域是 $\{0,1,2,3\}$ 且 $p_\text{LOW}=3$ 是上界，条件 $p(m_i)\ge p_\text{LOW}$ 等价于 $p(m_i)=3$。故该策略的准确语义是「**只在队列里存在 LOW 级消息时，牺牲其中最旧的一条；否则牺牲新到的消息**」——不是「牺牲最旧的低优先级消息」这种连续语义。
*证明要点*：`findIndex((m) => m.priority >= PRIORITY.LOW)`（`crossPlatformHub.js:544`）；`PRIORITY` 经 `Object.freeze` 冻结（:52-57）。

**命题 011.3（优先级只作用于丢弃，不作用于投递）.** $Q$ 内部是纯 FIFO：`_flushQueue` 对同一 `deviceId` 按插入序投递，全程无 `sort`、无按 $p(m)$ 的重排。
*证明要点*：`_flushQueue` 单次线性扫描 `for (const item of this._messageQueue)`，命中即 `emit('message:deliver')`（`crossPlatformHub.js:554-568`）。

**不变量与复杂度.** `_flushQueue(deviceId)` 对全队列线性扫（$O(K_Q)$，$K_Q\le1000$）且**无按 deviceId 的索引**，一次上线触发一次全扫。`getStatus().queuedMessages` 只报 $|Q|$ 的瞬时长度，**不报到达率、不报丢失计数**——这是 §8.3 instrumentation 缺口在本构件的落点。

**测试锚点.** `tests/services/crossPlatform/crossPlatformHub.unit.test.js`（439 行，jest，41 个 test）：
- `'PRIORITY levels are ordered CRITICAL(0) < LOW(3)'`（L85）逐值断言四档取值（011.2 的定义域）；
- `'queues for offline device and returns false'`（L299）断言 `sendToDevice` 对离线设备返回 `false` 且 `getStatus().queuedMessages === 1`（011.1 的入队侧）；
- `'delivers to a connected device and emits message:deliver'`（L290）与 `'broadcastToUser delivers to all user devices except excluded'`（L315）断言 `envelope._meta.priority` 等于传入的 `PRIORITY.HIGH`（011.3：优先级随信封透传，不被队列重排）。

**未覆盖**：$K_Q=1000$ 的上界、满时淘汰最旧 LOW、满且无 LOW 时丢新——三条均无断言（§8.2 第一行）。

**接入点.** `services/crossPlatform/crossPlatformHub.js :: CrossPlatformHub._enqueueMessage / _flushQueue / sendToDevice / sendToPlatform / broadcastToUser / getStatus`；调用方 `services/crossPlatform/ws/syncServer.js` 与 `services/crossPlatform/notifier.js :: CrossPlatformNotifier.notifyUser / notifyPlatform / broadcast`（后者是纯转发层，自身无队列无背压）。

---

### 2.2 设备心跳清扫（整数倍陈旧判据）

**定义.** 离散时间清扫器以周期 $T_\text{sweep}$ 唤醒，对每个设备施加判据

$$
\mathrm{evict}(d)\iff \mathrm{now}-\mathrm{lastSeen}(d)>T_\text{stale},\qquad T_\text{stale}=3\,T_\text{sweep}
$$

代码取值 $T_\text{sweep}=30000$ ms（`setInterval(…, 30000)`，`crossPlatformHub.js:97-99`）、$T_\text{stale}=90000$ ms（`STALE_THRESHOLD = 90_000`，:601）。

**命题 011.4（驱逐恰发生在第 4 次清扫，侦测时延 $\in(3T,4T]$）.** 设设备最后一次心跳在 $L$，清扫时刻为 $kT$（$k\in\mathbb Z_{>0}$）。驱逐条件为

$$
kT-L>3T\iff k>3+\frac{L}{T}.
$$

因 $L/T$ 的小数部分 $\mathrm{frac}(L/T)\in[0,1)$，右端落在 $(3,4)$，故满足条件的**最小整数 $k$ 恒等于 4**。即：一个设备从最后一次心跳到被驱逐，**恰好经过 4 次清扫**（3 次不驱逐 + 第 4 次驱逐）；判据用严格大于，故 $\mathrm{now}-\mathrm{lastSeen}=90000$ 本身**不**驱逐。等价地，侦测时延 $\in(3T,\,4T]=(90\,\text{s},\,120\,\text{s}]$。
*证明要点*：`_evictStaleDevices` 用 `>`（`crossPlatformHub.js:606`）；两个常量一处在 `start()`、一处在函数内 `STALE_THRESHOLD = 90_000`，二者无共享真源（§8.2）。

**本条为对早期版本的更正**：早期版本写「最多经过 3 次清扫、最少经过 2 次」。按上式，$k$ 与 $\mathrm{frac}(L/T)$ 无关地恒为 4，「最少 2 次」在任何相位下都不可能；「最多 3 次」也只是把「不含驱逐那次」与「含驱逐那次」两种计数混为一谈。正确表述只有一种：**恰好 4 次**（或「3 次前置 + 1 次驱逐」）。

**不变量.** 清扫幂等：驱逐只经 `unregisterDevice`，对未知 deviceId 是 no-op（`crossPlatformHub.unit.test.js` :: `describe('unregisterDevice')` › `'is a no-op for an unknown deviceId'`，L163）。

**测试锚点.** `tests/services/crossPlatform/crossPlatformHub.unit.test.js` :: `'evicts devices older than 90s without heartbeat, keeps fresh ones'`（L418，`jest.useFakeTimers()` 推进时钟，断言陈旧设备被摘、新鲜设备保留）。

**接入点.** `services/crossPlatform/crossPlatformHub.js :: CrossPlatformHub.start / _evictStaleDevices / touchDevice / unregisterDevice`。

---

### 2.3 ilink 串行队列（$K_d=10$，drop-newest）

**定义.** 全局单消费者 FIFO，容量 $K_d=10$：

$$
\text{到达}:\ |Q_d|\ge K_d\Rightarrow \text{drop-newest}+\text{可见回执（「排队的消息太多了」）};\qquad
\text{服务}:\ \text{单消费者 } \_drain
$$

push 成功且新消息不在队首时，另发一条位置回执「你这条排在第 $|Q_d|$ 位」——**该回执与满否无关**，只要 `_queue.length > 1 || _running` 就发（`ilinkDispatcher.js:884-886`）。

服务时间 $S$ 被看门狗截断到 $T_q$（§3.1），故**持锁时长** $\mathbb{E}[S]\le T_q=600000$ ms。注意这是「槽位服务时间」的上界，不是系统实际工作量：被弃轮次的工作量不计入 $S$，却仍占用 agent 与网络资源（命题 011.40）。

**命题 011.5（容量硬上界 + 满时丢新）.** $\forall t:\ |Q_{d,t}|\le K_d=10$。
*证明要点*：`handle` 在 push 前判 `if (this._queue.length >= 10) { await this._say(…); return; }`（`ilinkDispatcher.js:879-882`）。

**命题 011.6（持锁区间互斥——条件形式）.** 记持锁区间为「`runExclusive(fn)` 中 `await fn()` 的存活期」。则：

1. `_drain` 的忙守卫 `if (this._running) return;`（`ilinkDispatcher.js:1102-1104`）保证进程内至多一个 `_drain` 循环；
2. `ilinkExecutionLock.runExclusive` 把每次调用挂到模块级 `_tail` promise 链尾，`await prior` 之后才执行 `fn`（`ilinkExecutionLock.js:35-52`），故同一时刻至多一个 `fn` 在执行；
3. 因此在**没有看门狗超时**的路径上，$\_\text{chatWithWatchdog}$ 的调用区间两两不重叠。

*证明要点*：`_drain` 的 `while (this._queue.length)` + 忙守卫（`ilinkDispatcher.js:1101-1119`）；`ilinkExecutionLock.js:40-51` 的 `prior`/`_tail` 链。

**命题 011.7（稳定性判据与可达吞吐上界）.** 把队列视作 $M/G/1/K$（$c=1$，$K=K_d$），稳定条件为

$$
\rho=\lambda_d\,\mathbb{E}[S]<1
\quad\Longrightarrow\quad
\lambda_d<\frac{1}{\mathbb{E}[S]}.
$$

代入最坏 $\mathbb{E}[S]=T_q=600\,\text{s}$ 得

$$
\lambda_d<\frac{1}{600}\ \text{s}^{-1}=0.001667\ \text{s}^{-1}
=\frac{1}{10}\ \text{min}^{-1}
=\mathbf{0.1}\ \text{条/分钟}
=6\ \text{条/小时}.
$$

**该数值是设计判据，不是运行时可估值**（§8.3）；且它封顶的是**获准入的到达率**——由命题 011.40，被弃轮次额外占用 agent 与网络并发，不计入这个 $\lambda_d$。
*证明要点*：$T_q$ 的载体是 `ILINK_QUERY_TIMEOUT_MS`（`serviceDefaults.js:485`，字面 `600000` ms = 600 s）。

**本条为对早期版本的更正（量纲错误，放大 16.7 倍）**：早期版本写「代入最坏 $\mathbb{E}[S]=T_q=600000$ ms 得 $\lambda_d<1.67$ 条/分钟」。$1.67$ 只能由「$\frac{1}{600}$ 后误乘 $1000$」得到——把 $\text{s}^{-1}$ 当成了 $\text{min}^{-1}$。正确换算是

$$
\frac{1}{600\ \text{s}}=\frac{1}{600/60\ \text{min}}=\frac{1}{10\ \text{min}}=0.1\ \text{min}^{-1},
$$

即 **0.1 条/分钟**（6 条/小时），不是 1.67 条/分钟。$1.67$ 条/分钟反推要求 $\mathbb{E}[S]\le36\,\text{s}$，与 $T_q=600\,\text{s}$ 相差 16.7 倍。

**命题 011.40（看门狗超时不收回在飞轮次 ⇒ 并发放飞）.** 命题 011.6 的**全称形式**「进程内任一时刻至多一个 agent 查询在执行」**不成立**。原因在 `_chatWithWatchdog`：

$$
\texttt{const p = this.\_runAgentTurn(chat, msg);}\quad\text{（`ilinkDispatcher.js:1536`，**未 await**）}
$$

随后 `winner = await Promise.race([p, timeout])`（:1550）。超时分支只做三件事：给 `p` 挂 `catch`（:1559）、`cancelActiveRequest()`（:1562-1566，best-effort）、`return` 话术串（:1567-1570）——**没有等 `p` 结算**。于是 `runExclusive` 的 `finally`（`ilinkExecutionLock.js:48-51`）在 `fn()` 返回时立刻 `release()`，`_drain` 的 `while` 随即 shift 下一条并再次拿到锁，而被弃的 `p`（`_runAgentTurn`，:1584-1628，内部无任何互斥）仍在跑。故

$$
\#\{\text{同时在飞的 agent 轮次}\}\ =\ 1\ +\ \#\{\text{已超时且未结算的被弃轮次}\},
$$

其右端**没有常数上界**（每次超时各贡献一项）。看门狗设计的正是「两个 agent 查询同时在飞」这个形态。
*证明要点*：`:1536` 无 await；`:1550` race；`:1567-1570` 超时 return；`ilinkExecutionLock.js:47-51` 的 `return await fn()` + `finally { release(); }`。

**命题 011.41（还原早于结算 ⇒ 进程级态交叠）.** `_chatWithWatchdog` 在 :1532 先 `scopeSession(buildSessionKey(...))` 把进程级会话切到本账号，再在 :1536 启动 `p`；而 `_runQuery` 的 `finally`（`ilinkDispatcher.js:1154-1158`）在 `_chatWithWatchdog` **返回时**（超时即返回）就执行 `restorePermission()` 与 `restoreWorkspace()`。因此被弃轮次的后半段跑在**已被还原**的 scope/workspace 下，与下一个持锁者交叠——这正是 `ilinkExecutionLock.js:7-11` 文件头「overlapping runs would interleave tool approvals and corrupt per-run state」想要排除的形态。
*证明要点*：`:1532` 切 scope → `:1536` 起 `p` → `:1154-1158` 提前还原，三步时序见源码。

**测试锚点.**
- `tests/services/channels/ilinkChannel.test.js`（471 行，31 个 test）`'dispatcher: 串行队列 —— 两条并发进来也不重叠执行'`（L299）——证明的是 011.6 的**条件形式**（无超时注入）。
- `tests/services/channels/ilinkDispatcher.test.js`（175 行，14 个 test）`'dispatcher: 两个账号并发 handle,chat 执行区间不重叠(全局串行锁)'`（L155）——011.6 的跨账号面。
- `tests/services/channels/ilinkExecutionLock.test.js`（56 行，node:test，3 个 test）三条：`'runExclusive: 两个并发调用严格串行,执行区间不重叠'`（L8）、`'runExclusive: fn 抛错时异常向调用方透传,且锁可再次获取'`（L32）、`'runExclusive: 一个调用抛错不阻塞排在其后的调用'`（L44）——011.6 的底层原语 + 抛错不毒化队列。
- 011.40 / 011.41 **无任何测试**：`ilinkStability.test.js` 的五条看门狗用例断言的是「队列被放行」「`running===false`」「无 unhandledRejection」「$T_q=0$ 不砍」，**没有一条断言被弃轮次已停止**。登记于 §8.2。

**未覆盖**：$K_d=10$ 的满队列丢弃分支与「排在第 N 位」回执（§8.2）。

**接入点.** `services/domain/messaging/channels/ilinkDispatcher.js :: IlinkDispatcher.handle / _drain / _queue / _running / _chatWithWatchdog / _runAgentTurn`；
`services/domain/messaging/channels/ilinkExecutionLock.js :: runExclusive / _isBusy`（模块级 `_tail`）。

---

### 2.4 出站草稿桶（$K_b=3$，TTL $\tau$，按发送者分桶）

**定义.** 桶映射 $B:\mathcal U\to\mathcal L_u$，$\mathcal U$ 为发送者集合，每桶是有界 FIFO：

$$
|B(u)|\le K_b=3;\qquad \mathrm{expiresAt}(d)=\mathrm{createdAt}(d)+\tau,\ \ \tau=120000\ \text{ms}
$$

溢出动作是 $\text{shift}$（丢最旧）并把被丢者回传调用方；过期动作是 $\text{delete}$，**不是** $\text{send}$。

**命题 011.8（桶容量不变式 + 丢最旧）.** $\forall u,t:\ |B_t(u)|\le K_b$，且溢出时被淘汰者是队首（最旧）。
*证明要点*：`push` 的 `while (list.length > this._max) { dropped = list.shift(); }`（`ilinkReplyDraft.js:65-67`）。

**命题 011.9（过期是清除语义，不是投递语义）.** $\mathrm{expire}(now)$ 的动作空间是 $\{\text{delete}\}$；没有任何路径在过期时调用出站发送。
*证明要点*：`expire` 只 `filter` + 回传被清条目（`ilinkReplyDraft.js:111-124`），无出站调用。

**命题 011.10（分桶即隔离）.** 批准权索引是 $(u)$ 本身：`resolve(u)` / `pending(u)` 只碰 $B(u)$。因此 peer $v\ne u$ 的「发」既不消费 $B(u)$，也不被吞掉（会作为普通消息进 agent）。
*证明要点*：`pending` / `resolve` 均以 `String(userId)` 取桶（`ilinkReplyDraft.js:79-104`）；该类**刻意不提供**无参全清方法。

**测试锚点.** `tests/services/channels/ilinkDraft.test.js`（717 行，node:test，45 个 test）：
- `'草稿过期:不自动发送,并回执「未发送」'`（L281）与 `'迟到的「发」:不进 agent,回执已过期'`（L292）（011.9）；
- `'作者绑定:B 的「发」既不消费 A 的草稿,也不被吞掉'`（L224）、`'作者绑定:FIFO 只在同发送者内部排'`（L272）、`'/clear 只清发起者自己的桶:uB 的待批草稿原样留着'`（L401）（011.10）；
- `'诊断面隔离:漏传 userId 是 fail-closed(报 0 条,不是报全量)'`（L557）（011.10 的 fail-closed 面）。

**接入点.** `services/domain/messaging/channels/ilinkReplyDraft.js :: ReplyDraftQueue.push / pending / pendingCount / resolve / expire / clear / stats`；消费者 `ilinkDispatcher.js` 的 `_draftQueue`（`push` 读 `dropped` 并回执，`:1265` 附近）。

---

### 2.5 去重表（LRU 的 2-近似）

**定义.** 有界插入序集合 $S$，$|S|\le C=1000$：

$$
\mathrm{accept}(x)=
\begin{cases}
\text{true} & x=\bot\ \text{（无 message\_id，无法去重）}\\
\text{false} & x\in S\\
\text{true},\ S\leftarrow S\cup\{x\};\ \text{若 }|S|>C\text{ 则淘汰最旧 }\lfloor C/2\rfloor\text{ 条} & \text{否则}
\end{cases}
$$

**命题 011.11（容量不变式 + 摊还 $O(1)$）.** $\forall t:\ |S_t|\le C$；单次 `accept` 均摊 $O(1)$。
*证明要点*：`createDedupe` 的 `seen.size > cap` 分支按 `seen.values()` 插入序删 $\lfloor cap/2\rfloor$ 个（`ilinkSendPolicy.js:60-73`）；JS `Set` 保插入序。一次溢出删掉 $\lfloor C/2\rfloor$ 条，需约 $\lfloor C/2\rfloor$ 次插入才会再次溢出，故淘汰成本 $\Theta(C)$ 被摊到 $\Theta(C)$ 次插入上。

**命题 011.12（无 id 一律放行 ⇒ 宁可重复不可丢）.** $x=\bot\Rightarrow\mathrm{accept}(x)=\text{true}$，去重器**永不丢弃**无 id 报文。
*证明要点*：`if (messageId == null) return true;`（`ilinkSendPolicy.js:53-55`）。

**测试锚点.** `tests/services/messaging/ilinkCore.test.js`（293 行，20 个 test）`'createDedupe: 只认 message_id;无 id 一律放行;容量满淘汰最旧'`（L243）——用 `createDedupe(4)` 连插 5 个 id 后断言 `size() <= 4` 且 `accept(4) === false`（**最新的 id 不被淘汰**，即淘汰的是最旧一半而不是最新一半），另断言 `accept(null) === true`（011.11、011.12）。

**接入点.** `services/domain/messaging/messaging/ilinkSendPolicy.js :: createDedupe`；经 `services/domain/messaging/messaging/ilinkCore.js` 再导出（`:54-56` 与 `:143-145`）；实例化点 `services/domain/messaging/channels/ilinkChannel.js:44`（`createDedupe(defaults.ILINK_DEDUPE_MAX)`）。

---

### 2.6 落盘写穿透合并（速率压降）

**定义.** 脏标志 $+$ 单发定时器把事件流压成有界落盘速率：

$$
r_\text{out}\le\frac{1}{\Delta_\text{persist}}=\frac{1}{5000\ \text{ms}}=0.2\ \text{s}^{-1}
$$

**命题 011.13（输出速率与到达率解耦）.** 无论入站事件到达率 $\lambda$ 多大，一个 $\Delta_\text{persist}$ 窗内至多一次 `_saveToDisk`。
*证明要点*：`_schedulePersistence` 置 `_persistenceDirty = true` 后**仅当无在飞定时器**才建定时器（`syncServer.js:113-120`），故窗内定时器唯一。

**不变量.** 合并是「可丢窗口内中间态、不丢最终态」的：每次落盘写当前全量快照，且先写 `.tmp` 再 `renameSync` 原子替换。

**测试锚点.** 无直接单测——`tests/services/crossPlatform/ws/syncServer.unit.test.js`（278 行）**实有 12 个 test**：`attach registers a connection handler` / `attach is idempotent — second call returns undefined` / `detach closes all clients and clears the server` / `after detach a fresh attach succeeds` / `getStatus returns connected, clients, devices` / `getClientCount starts at 0` / `connected is false before attach and true after` / `a hello message is sent on connection` / `auth message registers device with hub and replies auth:ok` / `ping message gets a pong reply` / `notifyUser sends notification to all clients of the same user` / `broadcast sends to every connected client`。**这 12 条无一提及持久化节流**（全文对 `persist` 的两次命中都在 dataHome mock 的注释里）。登记于 §8.2。

**本条为对早期版本的更正**：早期版本写「该文件十个用例只覆盖 attach/detach/hello/auth/ping/notify/broadcast」。「十个」为假（实为 12），且被漏掉的恰是 `getStatus` / `getClientCount` / `connected` / `detach` 四条生命周期用例。结论方向（不断言持久化）仍成立。

**接入点.** `services/crossPlatform/ws/syncServer.js :: _schedulePersistence / _saveToDisk / PERSIST_INTERVAL_MS`。

---

## 3. 时限算术：deadline、看门狗与会合

### 3.1 墙钟看门狗（$\mathrm{Promise.race}$）

**定义.** 单次查询与一个墙钟计时器赛跑：

$$
\mathrm{winner}=\begin{cases}\text{turn} & t_\text{turn}<T_q\\ \text{TIMEOUT} & \text{否则}\end{cases},
\qquad T_q=\texttt{ILINK\_QUERY\_TIMEOUT\_MS}=600000\ \text{ms}
$$

超时分支的动作是：给被弃 promise 挂 `catch`、调用 `cancelActiveRequest()`、**放行队列**、向用户发一句可看懂的中文。

**命题 011.14（看门狗不永久堵死队列）.** 若 $t_\text{turn}\ge T_q$，则忙状态复位、`_drain` 可继续处理后续消息。
*证明要点*：`_chatWithWatchdog` 超时即 `return` 话术串，`_drain` 的循环结构不依赖该 promise 的结算。**注意**：本命题只覆盖「队列不堵」，不覆盖「被弃轮次已停止」——后者为假，见命题 011.40。

**命题 011.15（被弃 promise 不成 unhandledRejection）.** 超时后 `p.catch(() => {})` 已挂，迟到的 reject 不逃逸。
*证明要点*：`ilinkDispatcher.js:1559`。

**命题 011.16（$T_q=0$ 是逃生开关）.** `limit <= 0` 时直接 `return p`，看门狗整体失效。
*证明要点*：`if (limit <= 0) { return p; }`（`ilinkDispatcher.js:1537-1539`）。

**测试锚点.** `tests/services/channels/ilinkStability.test.js`（257 行，node:test，16 个 test，文件头 `process.env.KHY_ILINK_QUERY_TIMEOUT_MS = '80'`）：
- `'看门狗: 卡死的查询不会永久堵死队列(头号「微信不理人」原因)'`（L116）——注入永不 resolve 的 chat，断言 `dt < 3000`、输出含「还没结果 / 放弃」、`d.toJSON().running === false`（011.14）；
- `'看门狗: 放行后队列能继续处理后面的消息'`（L128）（011.14 的恢复面）；
- `'看门狗: 正常查询不受影响(不误杀)'`（L141）（011.14 的假阳性面）；
- `'看门狗: 被遗弃的 promise 事后 reject 不得变成 unhandledRejection'`（L147）——装 `process.on('unhandledRejection')` 断言 `seen` 为空数组（011.15）；
- `'看门狗: 上限设为 0 = 不限时(逃生开关,给确实需要跑很久的任务)'`（L163）——把导出值改成 0 后断言 200 ms 的慢查询不被砍（011.16）。

**接入点.** `services/domain/messaging/channels/ilinkDispatcher.js :: _chatWithWatchdog / _TIMED_OUT / _runAgentTurn`；默认值 `constants/serviceDefaults.js:485`。

---

### 3.2 单槽权限会合（fail-closed 截止期）

**定义.** 容量 1 的信号量 $+$ 截止期 $+$ 宽限窗：

$$
\mathrm{cap}(\_\text{pendingPermission})=1;\qquad
\text{deadline}=T_p=120000\ \text{ms};\qquad
\text{verdict}_\text{默认}=\texttt{'deny'};\qquad
\text{grace}=g=15000\ \text{ms}
$$

**命题 011.17（默认裁决是 deny，绝不是空串）.** 超时路径 `finish('deny')`，而 `finish` 的实现是 `resolve(verdict === 'allow' ? 'allow' : 'deny')`——**任何非 `'allow'` 的输入都被折成 `'deny'`**。
*证明要点*：`ilinkDispatcher.js:1690`。空串在 `toolCallingPermissions` 的 `switch` 里等于 allow，故这条折叠是安全红线而非风格选择。

**命题 011.18（迟到回复被宽限窗吞掉）.** 超时后 $g=15000$ ms 内到达的 y/n 不进入 agent、不成为新 prompt。
*证明要点*：超时分支先置 `this._graceUntil = Date.now() + ILINK_PERMISSION_GRACE_MS` 再 `finish('deny')`（`ilinkDispatcher.js:1693-1701`）。

**命题 011.19（y/n 插队，不进队列不抢锁）.** 审批回复经 `handle` 直达 `_pendingPermission.resolve`，因此不经过 $Q_d$（容量 10）也不经过执行互斥——否则「等它自己要放行的查询」会死锁。
*证明要点*：`_askPermission` 存 `{ resolve }` 单槽；`ilinkDispatcher.js:1142` 注释明言「y/n 回复经 handle() 直达 `_pendingPermission.resolver` —— 它不入队、也不抢这把锁」。

**测试锚点.** `tests/services/channels/ilinkPermission.test.js`（220 行，node:test，11 个 test，文件头设 `KHY_ILINK_PERMISSION_TIMEOUT_MS='120'`、`KHY_ILINK_PERMISSION_GRACE_MS='200'`）：
- `'权限桥: 用户回 y → allow;回 n → deny'`（L99）（中英文四变体逐值断言 `decision`）；
- `'权限桥: 超时 → deny,且绝不 resolve 成空串(空串会被当成 allow)'`（L124）——同时断言 `decision === 'deny'` 与 `decision !== ''`（011.17）；
- `'权限桥: 超时后才来的 y 被吞掉,不当成新 prompt 丢给模型'`（L143）——断言 `prompts` 只有原始那一条（011.18）；
- `'权限桥: 审批期间队列不死锁 —— y 插队而非排队'`（L165）——断言 `d.toJSON().awaitingPermission` 先 true 后 false，且最终拿到 `决定=allow`（011.19）；
- `'权限桥: 普通消息在等授权时不会被误判为审批回复'`（L189）（011.18 的假阳性面）。

**接入点.** `services/domain/messaging/channels/ilinkDispatcher.js :: _askPermission / _pendingPermission / _graceUntil`；审批词表 `ilinkSendPolicy.parsePermissionReply`（`tests/services/messaging/ilinkCore.test.js` :: `'parsePermissionReply: 中英文与常见变体'`，L261，逐值断言 y/Y/yes/是/好/允许/同意 → allow，n/no/否/不/拒绝/不允许 → deny，`''` / `'yep'` / `'yesterday'` → null）。

---

### 3.3 信箱轮询预算（deadline 算术）

**定义.** 轮询循环的自旋上界由 deadline 算术给出：

$$
N_\max=\max\!\big(1,\lceil T_m/p_m\rceil\big),\qquad T_m=30000\ \text{ms},\ p_m=500\ \text{ms}\Rightarrow N_\max=60
$$

每步 adb 往返限额为 $\max(1000,\ 4p_m)=2000$ ms（`phoneBridgeMailbox.js:337`）。

**命题 011.20（循环自旋有整数上界）.** `for (let attempt = 1; attempt <= deadline.maxAttempts; attempt += 1)` 使循环最多 $N_\max$ 次迭代，**数学上不可能无限自旋**。
*证明要点*：`computeMailboxDeadline` 返回整数 `maxAttempts`（`phoneBridgeMailbox.js:129-138`，:132 即 `Math.max(1, Math.ceil(timeout / poll))`）；`:328` 的 for 上界即它。

**命题 011.21（载荷准入）.** $B_\text{payload}\le 512\ \text{KiB}$ 才进信箱通道，否则返回 `{ok:false, channel:'mailbox'}` 并提示改用 HTTP 主通道。
*证明要点*：`Buffer.byteLength(payload, 'utf8') > MAX_MAILBOX_PAYLOAD_BYTES`（`phoneBridgeMailbox.js:305-306`），常量 `512 * 1024`（:67）。

**测试锚点.** `src/services/domain/network/phone/phoneBridgeMailbox.test.js`（700 行，node:test，37 个 test）——**本条为对早期版本「无直接单测」的更正经**：该测试文件确实存在，且 `computeMailboxDeadline` 的三条边界各有逐值断言：
- `'deadline 算法给出整数次轮询，绝不无限等'`（L148）——断言 `d.maxAttempts===20` 且 `Number.isInteger(d.maxAttempts)`；
- `'timeout 短于一个轮询周期时也至少轮一次'`（L156）——`{startedAtMs:0, timeoutMs:5, pollMs:500}` 断言 `maxAttempts===1`，即 $T<p\Rightarrow1$；
- `'坏 timeout/poll 回退默认而不是抛或产 NaN'`（L161）——坏 timeout/poll 回退默认，断言 `maxAttempts===60`，即 $T=30000,p=500\Rightarrow60$。

另有 `parseMailboxResult` 三条（L169 空/坏 JSON/非对象都算失败、L178 桥侧 `ok:false` 原样带出 error、L185 成功时顶层字段齐）、`'payload 超过 512KB 时拒绝走信箱'`（L296，011.21）、`'信箱默认不挂起：deadline 由 maxAttempts 封顶，不会无限轮询'`（L337，011.20 的端到端面）。

**接入点.** `services/domain/network/phone/phoneBridgeMailbox.js :: computeMailboxDeadline / parseMailboxResult / MAX_MAILBOX_PAYLOAD_BYTES`；默认值 `constants/serviceDefaults.js:220-221`。

---

### 3.4 跨进程心跳与轮询周期的倍数关系

**定义.** ilink 侧的三把时钟：

$$
T_\text{poll}=35000\ \text{ms},\qquad T_\text{hb}=60000\ \text{ms},\qquad T_\text{hb,stale}=240000\ \text{ms}
$$

其中 $T_\text{poll}$ 是 getUpdates 长轮询的**挂起上限**（`serviceDefaults.js:388-391`），$T_\text{hb}$ 是心跳**落盘**的最小间隔（:492-495），$T_\text{hb,stale}$ 是跨进程判「通道停摆」的阈值（:498）。三者分属不同机制，不可混用。

**命题 011.22（停摆阈值的正确比较对象是心跳写入节奏）.** 有意义的倍数是

$$
\frac{T_\text{hb,stale}}{T_\text{hb}}=\frac{240000}{60000}=4\ \in\mathbb Z_{>0},
$$

即停摆阈值恰为最小心跳间隔的 4 倍（对应「最多连丢 3 次心跳写入仍不判停摆」）。早期版本写 $T_\text{hb,stale}/T_\text{poll}\approx6.86>1$ 是**范畴错误**：$T_\text{poll}$ 是另一套时钟（长轮询挂起），拿它证「心跳不误触发」证的是两件不相干的事。
*证明要点*：三个常量同在 `constants/serviceDefaults.js`（`:388`、`:492`、`:498`），:496-497 的注释自陈该值是「轮询周期(35s) + 心跳限流(60s) 的宽裕倍数」——是设计选择，不是推导。

**「倍数 $>1$」不足以保证「不误触发」。** 要不误触发，还依赖三件代码里**均无断言**的事：(i) 心跳落盘的写入抖动（fsync/调度延迟）；(ii) daemon 写心跳与 CLI 读心跳的时钟同源；(iii) 进程挂起（睡眠/唤醒）后 `Date.now()` 与心跳实际进度脱钩。三者登记于 §8.2 / §8.3，本文不断言「不会误触发」，只断言倍数是 4。

**测试锚点.** `tests/services/channels/ilinkStability.test.js` :: `'心跳: 自带限流,不会变成每轮一次的写'`（L180）与 `'心跳: 会话过期/恢复不得抹掉心跳(同住一个文件)'`（L193）；`tests/services/channels/ilinkChannel.test.js` :: `'轮询: 失败退避后继续,不静默停摆'`（L216）。

**接入点.** `constants/serviceDefaults.js :: ILINK_GETUPDATES_TIMEOUT_MS / ILINK_HEARTBEAT_MIN_INTERVAL_MS / ILINK_HEARTBEAT_STALE_MS`；轮询循环 `services/domain/messaging/channels/ilinkChannel.js :: _pollLoop`。

---

## 4. 退避函数族（确定性、无抖动）

### 4.1 二进制指数退避（WS 客户端重连）

**定义.**

$$
t_{n+1}=\min\big(2\,t_n,\ t_\max\big),\qquad t_1=5000\ \text{ms},\ t_\max=60000\ \text{ms}
$$

收到服务端 `hello` 时 $t\leftarrow t_1$。

**命题 011.23（闭式分两段，累计等待对 $T$ 线性）.** 记饱和指数

$$
n^\*=\min\{n\ge1:\ 2^{\,n-1}t_1>t_\max\}=5
$$

（因 $2^3\cdot5000=40000\le60000<80000=2^4\cdot5000$），序列为 $5,10,20,40,60,60,\dots$ 秒。设 $N(T)$ 为 $T$ 秒内可完成的重连次数（即 $\sum_{n=1}^{N(T)}t_n\le T<\sum_{n=1}^{N(T)+1}t_n$），则

$$
t_n=\min\!\big(2^{\,n-1}t_1,\ t_\max\big),\qquad
N(T)=
\begin{cases}
\big\lfloor\log_2(T/t_1+1)\big\rfloor & 0<T\le 75\ \text{s（未饱和段，}\sum_{n=1}^{4}t_n=75\text{ s）}\\[4pt]
5+\big\lfloor(T-135)/60\big\rfloor & T\ge 135\ \text{s（饱和段，}\sum_{n=1}^{5}t_n=135\text{ s）}
\end{cases}
$$

且 $\sum_{n=1}^{N(T)}t_n\le T$ 恒成立，故累计等待是 $O(T)$——整体是 $\Theta(T)$，**不是** $O(\log T)$。
*证明要点*：递推在 $t_n$ 触及 $t_\max$ 后饱和（`wsClientCore.js:332`）；未饱和段求和 $t_1(2^{N}-1)$，饱和段每项恒为 $60$ s。

**本条为对早期版本的更正**：早期版本把 $N(T)=\lfloor\log_2(T/t_1)\rfloor+1$ 当作**全局**闭式，且未声明定义域。该式有两处错：(i) 未饱和段的正确闭式是 $\lfloor\log_2(T/t_1+1)\rfloor$（$\sum_{n=1}^{N}t_n=t_1(2^N-1)\le T\iff 2^N\le T/t_1+1$），原式在 $T=100$ s 时给 5 而真值为 4；(ii) 它在第 5 项饱和后完全失效——$T=3600$ s 时原式给 $\lfloor\log_2 720\rfloor+1=10$，真值 $5+\lfloor3465/60\rfloor=62$，**低估 6.2 倍**。对数形式只覆盖前 75 s。

**命题 011.24（无抖动 ⇒ 确定性惊群）.** 退避项不含随机分量：`_scheduleReconnect` 只有 `Math.min(_reconnectInterval * 2, MAX_RECONNECT_INTERVAL_MS)`。四个平台在服务端重启后以**完全相同的序列**重连。
*证明要点*：`wsClientCore.js:332`；该文件的 `Math.random` 只出现两次且都用于生成 id（:62 deviceId、:146 notificationId），不参与退避。

**测试锚点.** **无直接单测**（`wsClientCore.js` 无对应测试文件，`src/services/crossPlatform/wsClientCore.test.js` 不存在；全仓 grep `createWsClientCore` 只命中 `src/services/crossPlatform/wsClientCore.js` 自身、`src/services/crossPlatform/clients/terminalClient.js` 与 `src/services/crossPlatform/ws/e2e-test.js`）——登记于 §8.2。

**接入点.** `services/crossPlatform/wsClientCore.js :: createWsClientCore / _scheduleReconnect / _startPing / _onMessage(HELLO)`；常量 `DEFAULT_RECONNECT_INTERVAL_MS` / `MAX_RECONNECT_INTERVAL_MS` / `PING_INTERVAL_MS`。

---

### 4.2 两级阶梯退避（轮询失败）

**定义.** 阶跃函数（非几何）：

$$
d(n)=\begin{cases}30000\ \text{ms} & n\ge 3\\ 3000\ \text{ms} & n<3\end{cases}
=\ 30000\cdot\mathbb 1[n\ge3]+3000\cdot\mathbb 1[n<3]
$$

**命题 011.25（两档 + 阈值即全部状态）.** $d$ 的值域是两点集 $\{3000,\,30000\}$；决策只依赖连续失败数 $n$ 与阈值 $3$，无第三档、无连续插值。
*证明要点*：`decideBackoffMs` 的 `return n >= threshold ? longMs : shortMs`（`ilinkSendPolicy.js:30`）。

**命题 011.26（坏输入自愈）.** 非有限 / 缺失的 `cfg` 字段经 `Number(x) || 默认` 回落，$d$ 永不返回 `NaN` 或 `0`。
*证明要点*：`Number(cfg.threshold) || 3` 等三行（`ilinkSendPolicy.js:26-29`）。

**测试锚点.** `tests/services/messaging/ilinkCore.test.js` :: `'decideBackoffMs: 达阈值转长退避'`（L226）——逐值断言 `decideBackoffMs(0,cfg)=3000`、`(2,cfg)=3000`、`(3,cfg)=30000`、`(99,cfg)=30000`，以及缺 cfg 时 `decideBackoffMs(1) > 0`（011.25、011.26）。

**接入点.** `services/domain/messaging/messaging/ilinkSendPolicy.js :: decideBackoffMs`（经 `ilinkCore.js` 再导出）；消费者 `services/domain/messaging/channels/ilinkChannel.js :: _pollLoop`（:173）。

---

### 4.3 截断指数退避（出站重试）

**定义.**

$$
d(a)=\min\!\big(b\cdot 2^{a-1},\ 8000\big),\qquad a\ge1,\ b=800\ \text{ms（默认）}
$$

最多重试 $R=2$ 次，故单条消息的退避总额 $\le 800+1600=2400$ ms。

**命题 011.27（封顶 + 默认 base 自愈）.** $d$ 单调非降且 $\forall a:\ d(a)\le8000$；非法 `baseMs` 回落到 800 而非 0。
*证明要点*：`Math.min(b * 2 ** (n - 1), SEND_BACKOFF_MAX_MS)`（`ilinkSendPolicy.js:161`），`b = Number(baseMs) > 0 ? Number(baseMs) : 800`（:159）。

**命题 011.28（可重试判定是分类器，不是重试次数）.** 永久错（400 / 401 / 403 / 404 / 422）立即放弃；瞬时错（超时、无 status 的传输层错、429、5xx）才退避重试。故 $R$ 与 $d$ 只作用在瞬时类上。
*证明要点*：`isRetryableSendError`（`ilinkSendPolicy.js:135-150`）；`ilinkChannel._sendChunkWithRetry` 的 `if (attempt >= maxRetries || !core.isRetryableSendError(err)) break`（`ilinkChannel.js:216`）。

**测试锚点.**
- `tests/services/channels/ilinkStability.test.js` :: `'sendBackoffMs: 指数退避且封顶(不能涨到让回复失去意义)'`（L50）——逐值断言 `(1,800)=800`、`(2,800)=1600`、`(3,800)=3200`、`(99,800)=SEND_BACKOFF_MAX_MS`、`(1,0)>0`（011.27）；
- `'isRetryableSendError: 瞬时故障重试,永久错立即放弃'`（L35）——429 / 500 / 502 / 503 / 599 与超时、socket hang up 为 true；400 / 401 / 403 / 404 / 422 与 `null` 为 false（011.28）；
- `'出站: 瞬时故障退避重试后成功,回复不丢'`（L78）/ `'出站: 永久错立即放弃,不做无谓重试'`（L87）/ `'出站: 重试用尽仍失败 → 如实回报已发片数,不假装成功'`（L96）（011.28 的端到端面）。

**接入点.** `services/domain/messaging/messaging/ilinkSendPolicy.js :: sendBackoffMs / isRetryableSendError`；`services/domain/messaging/messaging/ilinkProtocol.js :: SEND_BACKOFF_MAX_MS`（:33）；消费者 `ilinkChannel.js :: _sendChunkWithRetry`；重试次数 `constants/serviceDefaults.js:487`（`ILINK_SEND_MAX_RETRIES` 默认 2）。

---

## 5. 安全原语：重放窗口认证谕示

### 5.1 身份派生函数

**定义.**

$$
\text{deviceId}=\mathrm{SHA256}(\text{spkiDer})[0{:}8].\mathrm{hex}()\in\{0,\dots,9,a,\dots,f\}^{16}
$$

且只接受 EC P-256（`prime256v1` / `secp256r1`）SPKI。

**命题 011.29（派生是确定函数，且是唯一身份源）.** 同一 SPKI DER 恒得同一 16 字符 id；帧里自称的 `deviceId` 必须等于派生值，否则拒 `key_mismatch`。
*证明要点*：`deriveDeviceId` 无盐、无迭代、无随机（`deviceSignatureAuth.js:69-71`）；`verifyAuthFrame` 先比 `claimed !== parsed.deviceId`（:280-283）。

**命题 011.30（曲线收窄是硬约束）.** 非 EC 或非 P-256 的公钥拒 `key_mismatch`，不抛。
*证明要点*：`key.asymmetricKeyType !== 'ec'` 与 `namedCurve` 双判（`deviceSignatureAuth.js:97-100`）。

**测试锚点.** `src/services/crossPlatform/ws/deviceSignatureAuth.test.js`（337 行，node:test，17 个 test）：
- `'§3.1/§3.4 device_id 派生公式：sha256(SPKI DER) 前 8 字节 hex，与独立计算逐字节相等'`（L301）——用 `crypto.createHash('sha256').update(der).digest('hex').slice(0, 16)` 独立重算并逐字节相等，另断言 `/^[0-9a-f]{16}$/`（011.29）；
- `'device_id 必须等于公钥指纹：自称别的 id 一律拒'`（L66）（011.29 的自称面）；
- `'公钥不是 P-256 SPKI 一律拒，且不抛'`（L155）——对 `''`、`'not-base64!!'`、8 字节 base64 三个坏输入断言 code 落在 `MISSING` / `BAD_KEY`（011.30）；
- `'§3.3 base64 编码契约：标准为准，URL-safe/无 padding 容忍且派生同一 device_id（实测）'`（L311）——三种编码下 `parsed.der.equals(dev.der)` 且 `verifySignature` 全 true。

**接入点.** `services/crossPlatform/ws/deviceSignatureAuth.js :: deriveDeviceId / parsePublicKey / verifySignature / payloadOf`。

---

### 5.2 重放窗口（时钟窗 $\cap$ nonce 集）

**定义.** 一帧 $(d, ts, sig)$ 被接受当且仅当

$$
|\mathrm{now}-ts|\le\theta=300000\ \text{ms}\quad\wedge\quad ts\notin \mathrm{seen}(d)\quad\wedge\quad \mathrm{verify}\big(\text{key}_d,\ d\|ts,\ sig\big)
$$

且 $|\mathrm{seen}(d)|\le N_\text{seen}=4096$，溢出按插入序淘汰最旧 $|\mathrm{seen}|-N_\text{seen}$ 条。

**命题 011.31（窗内一次性——有条件形式）.** 时钟窗单独不足以防重放：窗内任意被抓帧可再次认证一条新 socket。加上 nonce 集后，**在该 $ts$ 尚未被淘汰的前提下**，同一 $(d,ts)$ 至多被接受一次。用条件写全是：

$$
\text{同一 }(d,ts)\text{ 被接受两次}\iff \text{该 }ts\text{ 已被淘汰}\ \wedge\ \text{第二次仍在 }\theta\text{ 窗内}.
$$

因此早期版本的全称断言「同一 $(d,ts)$ 在进程生命周期内至多被接受一次」**不成立**——它与命题 011.33（淘汰使被淘汰的 $ts$ 可被重放一次）直接冲突。该性质的**充分条件**是：自该 $ts$ 被接受起，同设备在进程内的成功帧数 $<N_\text{seen}=4096$。
*证明要点*：`if (seen.has(ts)) return { ok:false, code: ERR.REPLAY }` 在验签**之前**（`deviceSignatureAuth.js:300`），故未淘汰的 $ts$ 连签名都不验就被拒；而淘汰后 `seen.has(ts)` 为假，帧走完全程。

**命题 011.32（拒绝是确定性的；重放暴露面有硬上界）.** 与概率型过滤器不同，该判据的**错误拒绝率为 0**：$|\mathrm{now}-ts|>\theta$ 必拒、$ts\in\mathrm{seen}$ 必拒，两个判据都是精确比较，无哈希碰撞、无假阳性路径。

但早期版本由此推出的「可接受帧数被 $\theta$ 与 $N_\text{seen}$ 双重封顶」**不成立**：$\theta$ 只封顶**时间跨度**，$N_\text{seen}$ 只封顶**记忆条数**；一台设备可在 10 s 内发 5000 个互不相同 $ts$ 的帧，每个在受理时都是新的，5000 条全部通过 :293 与 :300 两道判据。正确的硬上界是**重放暴露面**：

$$
\#\{\text{可被重放的帧}\}\ =\ \#\{\text{被淘汰的 }ts\}\ =\ \max\big(0,\ A_\theta-N_\text{seen}\big),
$$

其中 $A_\theta$ 为同一 $\theta$ 窗内该设备被接受的帧数；且由命题 011.33，每个被淘汰 $ts$ **至多**被重放一次。
*证明要点*：`:293` 与 `:300` 均为精确比较；`:306-315` 的 add-then-check 使每次溢出恰淘汰 1 条。

**命题 011.33（nonce 表的 FIFO 淘汰不制造安全洞）.** `seen.add(ts)` 之后立刻检查 `seen.size > SEEN_LIMIT`，故 size 最多 $N_\text{seen}+1$，从而 `drop = seen.size - SEEN_LIMIT` **恒等于 1**：每有一条新帧被接受，至多淘汰最旧 1 条。淘汰使被淘汰的 $ts$ 可被重放一次；但该 $ts$ 必须仍在 $\theta$ 窗内才可能通过，故实际重放窗口 $\le\theta=300$ s，与 $N_\text{seen}$ 的大小无关（$N_\text{seen}$ 只决定「攒够多少条新帧才开始淘汰」）。
*证明要点*：淘汰发生在 `seen.add(ts)` 之后、只删最旧插入（`deviceSignatureAuth.js:306-315`）。

**本条同时更正 §0.1 的总览表**：nonce 表的策略是 $\sigma_\text{FIFO 淘汰最旧 1 条}$（4096），**不是**「淘汰最旧一半」。后者是去重表的策略（`ilinkSendPolicy.js:60-73`，`Math.floor(cap/2)`）。两者同名不同义，不可混记。

**测试锚点.** `src/services/crossPlatform/ws/deviceSignatureAuth.test.js`：
- `'ts 超出窗口拒：太久以前与太远未来都不算数'`（L96）——对 `NOW - MAX_SKEW_MS - 1` 与 `NOW + MAX_SKEW_MS + 1` 双向断言 `code === ERR.STALE_TS`（011.32 的窗）；
- `'同一 (deviceId, ts) 重放拒：窗口内的帧也只有一次机会'`（L115）——同一 frame 对象第二次 `verifyAuthFrame` 返回 `nonce_replay`（011.31 的**未淘汰**支）；
- `'§3.8 T-d ts 超窗 → clock_skew（不是 timestamp_out_of_window）'`（L270）与 `'§3.8 T-f 同帧重放 → nonce_replay（不是 replay_detected）'`（L285）——钉住细码字面量（拒因可区分，011.32）；
- `'§3.8 T-a 签名验不过 → payload_mismatch（不是笼统 signature_invalid）'`（L223）/ `'§3.8 T-b 呈现公钥不符注册身份 → key_mismatch'`（L243）/ `'§3.8 T-c 公钥 base64 损坏 → encoding_mismatch'`（L258）——拒因码可区分。

**011.31 的淘汰支无测试**：没有任何用例灌满 4096 条后重放被淘汰的 $ts$（§8.2）。

**接入点.** `services/crossPlatform/ws/deviceSignatureAuth.js :: DeviceKeyRegistry.verifyAuthFrame / _seen / MAX_SKEW_MS / SEEN_LIMIT / ERR`；`services/crossPlatform/ws/syncServer.js :: _handleAuth` 的签名分支（先于 token 分支且**不回落**，:212-220 注释明言「回落等于给拿旧 token 冒充设备留后门」）。

---

### 5.3 登记名额闸门（容量 $M$，无淘汰路径）

**定义.** 已登记集合 $R$，$|R|\le M=8$（$M=0$ 表示不限）：

$$
\mathrm{enroll}(k)=
\begin{cases}
\text{ok, idempotent} & \exists r\in R:\ r.\text{deviceId}=\mathrm{derive}(k)\ \wedge\ r.\text{publicKey}=k\\
\text{reject }\texttt{device\_id\_mismatch} & \exists r\in R:\ r.\text{deviceId}=\text{声称 id}\ \wedge\ r.\text{publicKey}\ne k\\
\text{reject }\texttt{device\_slots\_full} & |R|\ge M\ \wedge\ \text{新 id}\\
\text{ok},\ R\leftarrow R\cup\{r\} & \text{否则}
\end{cases}
$$

**命题 011.34（名额满只拒新，绝无淘汰路径）.** 代码里不存在任何把已登记设备移出 $R$ 的分支——除显式 `forget`。故「满」不可能顶掉一台正在用的设备。
*证明要点*：`if (this._maxDevices > 0 && this._byDeviceId.size >= this._maxDevices) return { ok:false, code: ERR.SLOTS_FULL }`（`deviceSignatureAuth.js:209-211`），:207-208 注释明写「拒绝时什么都不删——没有淘汰路径，这就是『不顶人』」。

**命题 011.35（幂等重登不占名额）.** 闸门判在「确定是新设备」之后，故同 key 重登在 $|R|=M$ 时仍成功。
*证明要点*：`enroll` 的 `alreadyEnrolled` 早退分支先于名额判断（:198-205 vs :209）。

**命题 011.36（吊销即时生效）.** `forget(d)` 之后同一把 key 立刻验不过（`device_not_enrolled`）。
*证明要点*：`forget` 从 `_byDeviceId` 删除（:249-255）；`verifyAuthFrame` 的 `!enrolled` 分支（:284-285）。

**测试锚点.**
- `src/services/crossPlatform/ws/deviceRegistrationFlow.test.js`（181 行，node:test，8 个 test）：`'maxDevices=2：第三台被拒 device_slots_full，且既有两台原样在册'`（L84）——断言 `list()` 恰为前两台且两台仍 `authOk`（011.34）；`'名额满时同 key 幂等重登仍成功：不占新名额、不拒已认识设备'`（L105）（011.35）；`'名额满时换 key 仍被拒（device_id_mismatch），且不消耗名额'`（L116）——断言闸门顺序（安全语义不放宽）；`'forget 腾位后新设备能进（腾位是显式动作，不做自动淘汰）'`（L135）（011.34 的显式腾位）；`'新登记记录 source=auto 与 registeredAt'`（L149）/ `'幂等重登刷新 registeredAt，并接受新的 source'`（L161）。
- `src/services/crossPlatform/ws/deviceRegistryShared.test.js`（103 行，node:test，4 个 test）：`'deviceLinkWss 的缺省登记文件与共享登记表同源（单点落点）'`（L59）、`'共享登记表缺省落盘：模拟进程重启后仍认得已登记设备'`（L63）、`'共享登记表缺省套名额：第三台被拒 device_slots_full，前两台原样在册'`（L78）、`'共享登记表：名额满时同 key 幂等重登仍成功（不占新名额）'`（L93）。
- `src/services/crossPlatform/ws/deviceLinkWss.test.js`（265 行，node:test，1 个 test，真 TLS 真服务）：`'出向链路：名额满只报错不顶人；/state 报 registry 与 reg；DELETE 腾位'`（L123）——名额满只报错不顶人、显式腾位（admin DELETE）后该设备立刻被拒且名额释放、`/state` 报 `registry.used/max/devices`；**缺 JDK 环境显式 skip 并写明原因，不伪造通过**。
- `src/services/crossPlatform/ws/deviceSignatureAuth.test.js` :: `'吊销后立刻失效（删设备不能只删界面）'`（L172）（011.36）。

**接入点.** `services/crossPlatform/ws/deviceSignatureAuth.js :: DeviceKeyRegistry.enroll / forget / lookup / get / list / _load / _save`；`services/crossPlatform/ws/deviceLinkWss.js :: startDeviceLinkServer / ensureDeviceLinkCert`（`maxDevices` 显式 0 = 不限，:167-170）。

---

### 5.4 presence 广播的 userId 划分

**定义.** 连接集 $C$ 上的等价关系 $c\sim_u c'\iff \mathrm{userId}(c)=\mathrm{userId}(c')$。presence 广播对每个客户端 $c$ 只披露其等价类：

$$
\mathrm{presence}(c)=\{d\in C: \mathrm{userId}(d)=\mathrm{userId}(c)\}
$$

**命题 011.37（presence 不跨用户泄露）.** $\forall c,d:\ d\in\mathrm{presence}(c)\Rightarrow \mathrm{userId}(d)=\mathrm{userId}(c)$。故一条 presence 报文不可能含他人的 deviceId / userName / connectedAt。
*证明要点*：`_broadcastPresence` 的双重循环内层判 `if (c.userId === client.userId)`（`syncServer.js:185`）。

**测试锚点.**
- `tests/crossPlatform.syncServer.auth.test.js`（248 行，jest，`describe('跨设备同步 WS：认证强制 + 对象级授权（SEC-01）')`，7 个 `it`）：`'不带 token 的连接被关闭，且拿不到 auth:ok'`（L137）、`'token 校验失败被关闭；身份不得取自消息里的自填 userId'`（L145）、`'合法 token 认证成功，身份取自 token 里的用户'`（L161）、`'未认证的连接发任何业务消息都被断开'`（L176）、`'B 用户不能加入 A 用户的会话，也拿不到它的 state'`（L186）、`'B 用户不能改写 A 用户的会话'`（L208）、`'命令只投给同一用户的设备，不投给同平台的他人设备'`（L228）（011.37 的 WS 面）。
- `tests/routes/crossPlatform.auth.test.js`（182 行，jest，`describe('routes/crossPlatform authentication')`，9 个 `it`）：`'GET /devices scopes the device listing to the authenticated user'`（L106）、`'POST /devices/register binds the device to the authenticated user id'`（L113）、`'POST /notify targets the caller, ignoring a userId in the body'`（L125）、`'POST /broadcast is admin-only: a regular user gets 403'`（L141）等（011.37 的 REST 面）。

**接入点.** `services/crossPlatform/ws/syncServer.js :: _broadcastPresence / _broadcastToUser / _broadcastToPlatform(onlyUserId)`；`services/crossPlatform/notifier.js :: CrossPlatformNotifier.notifyUser / notifyPlatform / broadcast`（纯转发，无队列无背压）；`services/crossPlatform/protocol.js :: ClientMessageTypes / ServerMessageTypes / ConnectionState / PROTOCOL_VERSION`（`PROTOCOL_VERSION = 1`，协议常量单源；JSON 解析失败只回 `{type:'error'}`）。

---

## 6. 时钟：session.version 是每会话全序

**定义.** 每会话一个整数计数器：

$$
v_s\xleftarrow{\text{registerSession}}1,\qquad v_s\xleftarrow{\text{updateSession}}v_s+1,\qquad v_s\xleftarrow{\text{持久化恢复}}v_s^\text{disk}
$$

**命题 011.38（严格单调 + 重启续接）.** 同一 sessionId 的 version 在进程内严格递增；跨进程重启后从落盘值继续，不回零。
*证明要点*：`updateSession` 的 `session.version = (session.version || 0) + 1`（`crossPlatformHub.js:317`）；`registerSession` 置 `version: 1`（:293）；`syncServer.attach` 从磁盘快照恢复 `session.version = s.version || 1`（:758）。

**命题 011.39（version 是单会话全序，不是跨会话全序）.** 该计数器只在一个 sessionId 内有序；两个不同 session 的 version **不可比**。故它是「单参与者 Lamport 时钟」的退化形式（无消息交换项，仅本地递增）。
*证明要点*：计数器挂在 `SessionState` 上，无跨 session 的同步语句。

**测试锚点.** `tests/services/crossPlatform/crossPlatformHub.unit.test.js`：`'registerSession creates a session with version 1'`（L248，断言 `session.version === 1`）、`'updateSession merges delta and increments version'`（L261，断言 `updated.version === 2` 且 `state` 合并、`modifiedBy` 透传）、`'updateSession auto-registers unknown session'`（L269，未知 session 自注册为 version 1）（011.38）。

**接入点.** `services/crossPlatform/crossPlatformHub.js :: CrossPlatformHub.registerSession / updateSession / deleteSession`；`services/crossPlatform/ws/syncServer.js :: attach`（恢复）/ `_schedulePersistence`（合并落盘）；客户端侧读数 `services/crossPlatform/wsClientCore.js :: _onMessage(SESSION_UPDATED)` 存 `_sessions[msg.sessionId].version`。

---

## 7. 与 CB-SSP 统一目标 $J$ 的关系

[`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1 定义单步代价

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\text{tok}+\lambda_\$\Delta\$+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}
$$

本域是这条 $J$ 在「一条消息 / 一帧从一端到另一端」这一层的**实例化**，且**只贡献时间分量与不可逆分量**。

### 7.1 是 $J$ 的分量（已接线）

| 本域局部度量 | 对应的 $J$ 分量 | 载体 |
|---|---|---|
| 重连退避等待（纯增 $\Delta t$、零产出） | $\lambda_\text{time}\cdot t_n$ | `wsClientCore._scheduleReconnect` 的 `_reconnectInterval` |
| 出站重试退避 | $\lambda_\text{time}\cdot d(a)$ | `ilinkSendPolicy.sendBackoffMs` |
| 轮询失败退避 | $\lambda_\text{time}\cdot d(n)$ | `ilinkSendPolicy.decideBackoffMs` |
| 落盘合并窗内「未持久化」的时间暴露 | $\lambda_\text{irrev}\cdot$（崩溃可丢失的更新条数） | `ws/syncServer._persistenceDirty` / `PERSIST_INTERVAL_MS` |
| 权限审批等待（人审墙钟） | $\lambda_\text{time}\cdot T_p$ + $\lambda_\text{risk}\cdot\mathbb 1[\text{超时}\Rightarrow\text{deny}]$ | `ilinkDispatcher._askPermission` |
| 会话过期导致的 $1\,\text{h}$ 暂停 | $\lambda_\text{time}\cdot3600000$ | `ILINK_SESSION_EXPIRED_PAUSE_MS`（`serviceDefaults.js:465`） |
| 被丢弃的消息（丢新 / 丢最旧） | $\lambda_\text{irrev}\cdot$（不可恢复丢失的入站/出站条目数） | `crossPlatformHub._enqueueMessage` / `ilinkDispatcher.handle` 的丢新分支 |
| **被弃轮次的尾部工作量**（011.40） | $\lambda_\text{time}\cdot$（超时后仍在飞的轮次耗时），**无载体、无计数** | 无——这正是它进不了 $J$ 的原因（§8.2） |

### 7.2 是 $J$ 的约束（不是分量）

| 本域机制 | 约束角色 |
|---|---|
| $|Q|\le1000$、$|Q_d|\le10$、$|B(u)|\le3$、$|\mathrm{seen}(d)|\le4096$、$|R|\le M$ | 对应 CB-SSP 的资源预算硬顶 $r_T\preceq R_\text{max}$；本域把它拆成五个**互不相交**的容量支票 |
| $B_\text{frame}\le2^{20}$、$B_\text{payload}\le512\,\text{KiB}$ | 单步体积上限 |
| $T_q=600\,\text{s}$、$T_p=120\,\text{s}$、$N_\max=60$ | 时限硬顶，对应 CB-SSP 的死线 |
| $|\mathrm{now}-ts|\le\theta$ + nonce 一次性 | 动作合法性约束：重放帧根本不进入 $A(s)$ |
| 默认裁决 `deny` | 约束格红线：**不可逆动作的默认是拒绝，不是放行** |
| presence 的 userId 等价类 | 对象级授权：$a$ 的作用域被裁剪到同一 userId |

### 7.3 是终势 $\Phi(s_T)$（未接线）

CB-SSP 的 $\Phi(s_T)=$「已验证则 0，否则未满足验收项数 × 大常数」。本域**没有**可枚举的终端势：

- 队列满时的丢新 / 丢最旧走的是**静默 return**（hub）或**一句中文回执**（ilink），不是一个打分的终止状态；
- 查询超时走的是**话术串返回**，不是「未满足项 × 大常数」；
- 落盘合并窗内崩溃丢失的更新**没有任何计数器**，因此无法折成 $\Phi$ 的一项。

**诚实标注**：$\Phi$ 的形式化在本域**尚未落地**，登记于 §8.3。

### 7.4 一句话

本域把 $J$ 的时间分量做成了三个确定性函数（两种退避、一种合并窗）和三条硬时限；把不可逆分量做成了「fail-closed 默认 + 非空才放行」的一处折叠；**token 分量、货币分量在本域完全不参与**（它们属于会话级 / 网关级决策）——这正是本域能用「容量 $K$ + 丢弃策略 $\sigma$」这一对标量收官的原因。唯一漏出这套收官之外的是**被弃轮次的尾部工作量**（011.40）：它产生时间代价，却不被任何时限尺、容量尺或计数器覆盖。

---

## 8. 未建模项与缺口台账

> 三档严格分开。**禁止把第三档读成现状。**

### 8.1 第一档：已实现且有性质证明

| 性质 | 载体 | 测试 |
|---|---|---|
| 优先级定义域四档且 CRITICAL 最小 | `crossPlatformHub.PRIORITY` | `crossPlatformHub.unit.test.js`（L85 逐值 0/1/2/3） |
| 离线设备入队且上报 `queuedMessages` | `_enqueueMessage` / `getStatus` | 同上 `'queues for offline device and returns false'`（L299） |
| 优先级随信封透传、不被队列重排 | `_createEnvelope` / `broadcastToUser` | 同上（L290 / L315 `envelope._meta.priority === PRIORITY.HIGH`） |
| 90 s 陈旧驱逐、新鲜保留 | `_evictStaleDevices` | 同上 `'evicts devices older than 90s…'`（L418，`jest.useFakeTimers()`） |
| 驱逐恰在第 4 次清扫、时延 $\in(90,120]$ s | `_evictStaleDevices` 的 `>` 判据 | 同上（相位无关，见 011.4 的证明） |
| version：register=1、update=+1、未知自注册=1 | `registerSession` / `updateSession` | 同上（L248 / L261 / L269） |
| deviceId = sha256(SPKI DER) 前 8 字节 hex | `deriveDeviceId` | `deviceSignatureAuth.test.js`（L301 独立重算逐字节相等） |
| $\pm300$ s 时钟窗双向拒 | `MAX_SKEW_MS` / `verifyAuthFrame` | 同上（L96 `clock_skew`：太久以前 + 太远未来） |
| 窗内同一 $(d,ts)$ 一次性（未淘汰支） | `_seen` | 同上（L115 `nonce_replay`） |
| 非 P-256 / 坏 base64 拒且不抛 | `parsePublicKey` | 同上（L155 三个坏输入） |
| 拒因码四档可区分 | `ERR` | 同上（§3.8 T-a/T-b/T-c/T-d/T-f，L223/243/258/270/285） |
| base64 三编码派生同一 id 且签名仍验 | `parsePublicKey` / `verifySignature` | 同上（L311 §3.3） |
| 名额满只拒新、不顶人 | `DeviceKeyRegistry.enroll` | `deviceRegistrationFlow.test.js`（L84 前两台仍 authOk） |
| 幂等重登不占名额 | 同上 | 同上（L105）/ `deviceRegistryShared.test.js`（L93） |
| 换 key 按 `device_id_mismatch` 先于名额拒绝 | 同上 | 同上（L116） |
| 腾位是显式动作、无自动淘汰 | `forget` | 同上（L135）/ `deviceLinkWss.test.js`（L123） |
| 共享登记表落盘、跨重启存活 | `_load` / `_save` | `deviceRegistryShared.test.js`（L59 / L63） |
| 看门狗超时放行队列、被弃 promise 不逃逸、$T_q=0$ 逃生 | `_chatWithWatchdog` | `ilinkStability.test.js`（L116/128/141/147/163 五条） |
| 权限超时一律 deny、绝不空串；迟到 y/n 被吞；y/n 插队不死锁 | `_askPermission` | `ilinkPermission.test.js`（L99/124/143/165/189 五条） |
| 审批词表中英文归一 + 普通话语不误判 | `parsePermissionReply` | `ilinkCore.test.js`（L261 逐值） |
| 草稿过期只清不送；作者绑定隔离；FIFO 只在同发送者内 | `ReplyDraftQueue` | `ilinkDraft.test.js`（L281/292/224/272/401/557） |
| 持锁区间互斥（无超时路径）+ 跨账号全局锁 | `_drain` / `runExclusive` | `ilinkChannel.test.js`（L299）/ `ilinkDispatcher.test.js`（L155）/ `ilinkExecutionLock.test.js`（L8/32/44） |
| 信箱 deadline 给出整数次轮询、$T<p$ 仍轮一次、坏值回落 60 | `computeMailboxDeadline` | `phoneBridgeMailbox.test.js`（L148 / L156 / L161） |
| 信箱载荷 $>512$ KiB 拒走路信通道 | `MAX_MAILBOX_PAYLOAD_BYTES` | 同上（L296） |
| 信箱默认不挂起（端到端） | `call` 的 for 上界 | 同上（L337） |
| 两级阶梯退避两档 + 坏 cfg 自愈 | `decideBackoffMs` | `ilinkCore.test.js`（L226：0/2/3/99 + 缺 cfg） |
| 截断指数退避封顶 + 非法 base 回落 | `sendBackoffMs` | `ilinkStability.test.js`（L50：1/2/3/99/0） |
| 可重试分类（瞬时 vs 永久） | `isRetryableSendError` | `ilinkStability.test.js`（L35 逐值 status） |
| 去重表容量受限 + 淘汰最旧一半 + 无 id 放行 | `createDedupe` | `ilinkCore.test.js`（L243：`createDedupe(4)` 五插后 size≤4 且 `accept(4)===false`） |
| 对象级授权：设备列表 / notify / broadcast / 会话都按 userId 裁剪 | `syncServer` + `routes/crossPlatform.js` | `crossPlatform.syncServer.auth.test.js`（L137-228 七条）/ `routes/crossPlatform.auth.test.js`（L106-141 等九条） |
| 心跳自带限流、不是每轮一次写 | ilink heartbeat store | `ilinkStability.test.js`（L180 / L193） |
| 轮询失败退避后继续、不静默停摆 | `_pollLoop` / `decideBackoffMs` | `ilinkChannel.test.js` :: `'轮询: 失败退避后继续,不静默停摆'`（L216） |

### 8.2 第二档：已实现但性质未证明 / 覆盖为 0

| 缺口 | 现状 | 欠的证明 |
|---|---|---|
| **hub 队列的丢弃策略零覆盖** | `_enqueueMessage` 的 $K_Q=1000$、满时淘汰最旧 LOW、满且无 LOW 时丢新，三条**一条断言都没有**；`crossPlatformHub.unit.test.js`（439 行 / 41 test）只测到「离线设备入队 → `queuedMessages===1`」 | 三个分支各自的容量 / 淘汰 / 丢弃断言 |
| **ilink 串行队列的 $K_d=10$ 丢新分支零覆盖** | `ilinkDispatcher.js:879-882` 的 `>= 10` 与「排在第 N 位」回执无任何测试（grep `tests/services/channels/` 无命中） | 灌 11 条消息断言第 11 条被丢且收到可见回执 |
| **看门狗超时后被弃轮次并发放飞（011.40）** | `ilinkDispatcher.js:1536` 不起 await、`:1550` race、`:1567-1570` 超时即 return；`runExclusive` 的 `finally`（`ilinkExecutionLock.js:48-51`）随即放锁。**没有任何测试断言被弃轮次已停止**，`ilinkStability.test.js` 五条看门狗用例全部只断言队列侧 | 注入一个可观测的假 turn，超时后断言它仍未被取消 / 或断言在飞轮次数的上界 |
| **scopeSession / workspace 还原早于轮次结算（011.41）** | `:1532` 切 scope → `:1536` 起 `p` → `:1154-1158` 提前还原，三步时序无测试 | 超时后断言进程级 scope 仍指向本账号，或断言还原发生在 `p` 结算之后 |
| **落盘合并节流零覆盖** | `syncServer._schedulePersistence` 的 $0.2\,\text{s}^{-1}$ 上限无单测；`tests/services/crossPlatform/ws/syncServer.unit.test.js`（278 行，**12 个 test**）无一提及持久化 | 「$\lambda\to\infty$ 时 `_saveToDisk` 调用次数 $\le\lceil T/5\rceil$」 |
| **WS 客户端退避零覆盖** | `wsClientCore.js` 无测试文件；$t_n=5,10,20,40,60,60$ 序列与 hello 复位均无断言 | 注入假 ws 与假时钟，逐值断言 `_reconnectInterval` 序列（含第 5 项饱和与 $T=3600$ s 时的 62 次） |
| **nonce 淘汰支的重放零覆盖** | 011.31 的条件支（被淘汰 $ts$ 可重放一次）与 011.32 的 $\max(0,A_\theta-4096)$ 上界都无断言 | 灌 4097 条后重放最旧那条，断言仍被接受（把条件形式钉住） |
| **告警抑制窗与 256 项封顶零覆盖** | `_noteUnlistedSender` 的 $W=600$ s 聚合与 `size > 256` 整表清空无断言 | 窗口内只发一条聚合；灌 257 个假 key 后表被清空 |
| **$T_\text{stale}$ 与 $T_\text{sweep}$ 无共享真源** | `30000` 在 `start()`（:97）、`90_000` 在 `_evictStaleDevices()` 内（:601）各自字面，改一个不改另一个不会报错 | 「$T_\text{stale}=k\cdot T_\text{sweep}$」应成为一个可断言的导出常量 |
| **淘汰判据的优先级越界** | `m.priority >= PRIORITY.LOW` 在调用方传入越界值（如 5）时同样命中丢最旧分支；`_enqueueMessage` 不校验 $p\in\{0,1,2,3\}$ | 入口处 clamp 或拒绝，配越界值断言 |
| **$K_Q=1000$ 与 $K_d=10$ 无 env 覆盖** | 两处都是字面量（`crossPlatformHub.js:69`、`ilinkDispatcher.js:879`），不经 `serviceDefaults` | 与其它容量一致的 env 口径 |
| **`_maxDevicesPerUser=10` 是死容量** | `crossPlatformHub.js:70` 全 `src/` 仅 1 处命中（本轮 Grep 确认），`registerDevice` 不校验每用户设备数 | 要么执行它，要么删掉它——声明未执行的上界比没有更危险 |
| **`_flushQueue` / `_broadcastPresence` 的复杂度** | `_flushQueue` 对全队列线性扫且无 deviceId 索引；`syncServer._broadcastPresence` 是 $O(N^2)$ 双重循环（每个客户端各算一份同用户清单，:182-190） | 索引化后断言单次上线成本不随 $K_Q$ 线性增长 |
| **ilink 侧测试两套 runner 混居** | `tests/services/channels/*` 用 `node:test`，`tests/services/crossPlatform/crossPlatformHub.unit.test.js` 用 jest | 统一 runner，或至少让两者都能被同一条 CI 命令跑到 |

### 8.3 第三档：仅是提案（代码零命中，不得读成现状）

| 提案 | 为什么现在做不了 |
|---|---|
| **$\rho=\lambda\mathbb{E}[S]$ 的可运行估计** | 三条信道均无 $\lambda$、$\mu$、队列深度、服务时间的任何 instrumentation：`hub.getStatus()` 只报 `queuedMessages` 瞬时长度、`totalDevices`、`platformCounts`；`deviceLinkWss` 的 state 只有 `connections/auths/pings/pongs/commands` 累计计数，无速率、无直方图。**这是本域「数学灵魂」最大的空仓，也是唯一一条「数据形状已知、公式未写、采集点未加」的提案。** |
| **内存预算 $R_\text{mem}$ 与平均条目字节 $\bar b$（命题 011.42 的缺失项）** | 011.42(b) 已证明：没有内存代价项，$(K^\*,\sigma^\*)$ 退化。全仓无任何容器/队列的字节记账，$\bar b$ 与 $R_\text{mem}$ 都取不到；因此「加权最优 $\sigma^\*$」在本域**不可判**，本文只断言代码的 $\sigma$ 是权重序诱导的点测规则 |
| **令牌桶 / 信用量 / 窗口式拥塞控制** | `routes/crossPlatform.js` 的 REST 端点逐个 Read 确认该文件内无 rateLimit / 配额中间件；`deviceLinkWss.js` 的 `ws.on('message')` 分支无每连接消息速率上限；`syncServer.js` 的 `_handleMessageSend` / `_handleCommandRoute` 亦无。本轮在 `src/` grep `tokenBucket` / `令牌桶` **零命中**（挂载处是否套全局 limiter 本轮未追） |
| **退避抖动（jitter）** | `wsClientCore.js:332` 是纯确定性翻倍；`src/` 的 `Math.random` 只用于生成 deviceId / notificationId（`wsClientCore.js:62/146`），零处参与退避。四端会以 $5,10,20,40$ s 完全同步重连（惊群）。**修法现成（full jitter / equal jitter），一行未写** |
| **Little 定律 $L=\lambda(1-P_\text{loss})W$ 的运行验证** | 无 $\lambda$、无 $W$、无 $P_\text{loss}$ 采集，$L$ 无法从运行系统核对 |
| **Erlang-B / 损失系统的闭式 $P_\text{loss}$** | 没有 $\lambda$ 与 $\mathbb{E}[S]$ 的观测，Erlang-B 只能是纸上公式 |
| **$\Phi(s_T)$ 的终端势结构** | 见 §7.3：本域没有可枚举的终端势，所有「放弃」路径都是静默 return 或话术串 |
| **「停摆不误触发」的完整证明** | 011.22 已证倍数是 4；但「不误触发」还需写入抖动、时钟同源、睡眠唤醒脱钩三者，代码里一条断言都没有 |
| **`realtime/index.js` 的连接管理** | 6 家 provider（openai / gemini / azure / bedrock / vertex / xai）创建 WebSocket 后**无 `onclose`、无重连、无背压**，resolve 之后调用方拿到 ws 即自生自灭。要建模它，先得有连接生命周期事件 |
| **`services/{messaging,remote,remotedev,syscallGateway}/index.js` 的语义** | 四个 index.js 全是转发到 `services/domain/` 的自动生成 shim，本身不含逻辑，**不构成可建模的数学对象**。行数分别为 messaging 16 / remote 4 / remotedev 7 / syscallGateway 6（早期版本记作「3-14 行」，messaging 的 16 行落在该区间外）；「自动生成、转发到 `services/domain/`」这一实质判断成立（`messaging/index.js` 第 1-2 行即 `// Auto-generated shim - re-exports from new domain location`） |

---

## 9. 零硬编码原则

本域所有阈值 / 时间片 / 容量一律经 **env + 命名常量默认值**（真源集中在 `core/runtime/node/backend/src/constants/serviceDefaults.js`），且**默认值与旧行为逐点等价**：

- 设备链端口与名额：`KHY_DEVICE_LINK_PORT`（8792）/ `KHY_DEVICE_LINK_ADMIN_PORT`（8793）/ `KHY_DEVICE_LINK_MAX_DEVICES`（8；显式 0 = 不限）；
- ilink 轮询与心跳：`KHY_ILINK_GETUPDATES_TIMEOUT_MS`（35000）/ `KHY_ILINK_HEARTBEAT_MIN_INTERVAL_MS`（60000）/ `KHY_ILINK_HEARTBEAT_STALE_MS`（240000）/ `KHY_ILINK_SESSION_EXPIRED_PAUSE_MS`（3600000）；
- ilink 时限与会合：`KHY_ILINK_QUERY_TIMEOUT_MS`（600000）/ `KHY_ILINK_PERMISSION_TIMEOUT_MS`（120000）/ `KHY_ILINK_PERMISSION_GRACE_MS`（15000）/ `KHY_ILINK_SEND_MAX_RETRIES`（2）；
- 草稿与准入：`KHY_ILINK_DRAFT_MAX`（3）/ `KHY_ILINK_DRAFT_TTL_MS`（120000）/ `KHY_ILINK_DRAFT_GRACE_MS`（15000）/ `KHY_ILINK_DEDUPE_MAX`（1000）/ `KHY_ILINK_ALLOW_WARN_WINDOW_MS`（600000）/ `KHY_ILINK_SESSION_SCOPE`；
- 手机桥信箱：`KHY_PHONE_BRIDGE_PORT`（8896）/ `KHY_PHONE_BRIDGE_MAILBOX_POLL_MS`（500）/ `KHY_PHONE_BRIDGE_MAILBOX_TIMEOUT_MS`（30000）/ `KHY_PHONE_BRIDGE_HTTP_TIMEOUT_MS` / `KHY_PHONE_BRIDGE_ADB_TIMEOUT_MS`；
- 证书定位：`KHY_KEYTOOL`（显式指定）> `JAVA_HOME` > `PATH`。

**三条例外（本文如实登记，不假装合规）**：

1. `crossPlatformHub.js:69` 的 `_maxQueueSize = 1000`、`ilinkDispatcher.js:879` 的 `>= 10`、`ilinkDispatcher.js:745` 的 `size > 256` 是**构造器内 / 函数内字面量**，不经 env；
2. `crossPlatformHub.js` 的 `30000`（清扫周期，:97）与 `90_000`（陈旧阈值，:601）是**两处独立字面量**，改其一只改一半语义；
3. `deviceSignatureAuth.js` 的 `MAX_SKEW_MS`（:40）/ `SEEN_LIMIT`（:43）是模块级常量，非 env 可调（这是**刻意的**：可被 env 抬高的重放窗等于没有重放窗）。

测试侧同样遵循 env 覆盖而非改源码：`ilinkStability.test.js:11` 在 require 之前设 `KHY_ILINK_QUERY_TIMEOUT_MS = '80'`；`ilinkPermission.test.js:11-12` 设 `KHY_ILINK_PERMISSION_TIMEOUT_MS = '120'` / `KHY_ILINK_PERMISSION_GRACE_MS = '200'`；`ilinkDraft.test.js:34-42` 设 `KHY_ILINK_DRAFT_TTL_MS = '5000'` 并在过期用例里临时压到 150 ms。坏 env 一律经 `Number(x) || 默认` / `parseInt(env || 字面量)` 回落，不抛、不让诊断字段变成故障源。

---

## 附：测试即证明索引

| 命题 | 测试文件（`core/runtime/node/backend/` 相对） | 关键断言 |
|---|---|---|
| 011.2 优先级四档 | `tests/services/crossPlatform/crossPlatformHub.unit.test.js`（439 行） | `PRIORITY` 逐值 0/1/2/3（L85） |
| 011.1 入队上报 | 同上 | `queuedMessages === 1`、`sendToDevice` 返回 false（L299） |
| 011.3 优先级随信封透传 | 同上 | `envelope._meta.priority === PRIORITY.HIGH`（L290 / L315） |
| 011.4 90 s 陈旧驱逐 | 同上 | fake timers 下陈旧被摘、新鲜保留（L418） |
| 011.38 version 单调 | 同上 | `version===1` → `version===2`；未知 session 自注册为 1（L248 / L261 / L269） |
| 011.6 持锁区间不重叠 | `tests/services/channels/ilinkChannel.test.js`（471 行） | 两条并发消息执行区间不重叠（L299） |
| 011.6 跨账号全局锁 | `tests/services/channels/ilinkDispatcher.test.js`（175 行） | 两个 accountId 的 chat 区间不重叠（L155） |
| 011.6 互斥原语 | `tests/services/channels/ilinkExecutionLock.test.js`（56 行） | 串行、抛错透传、不毒化后续（L8 / L32 / L44） |
| 011.14/15/16 看门狗 | `tests/services/channels/ilinkStability.test.js`（257 行） | `running===false`、`unhandledRejection` 为空、`limit=0` 不砍（L116/147/163） |
| 011.17/18/19 权限会合 | `tests/services/channels/ilinkPermission.test.js`（220 行） | `decision==='deny'`、`!==''`、`prompts` 只有一条、`决定=allow`（L124/143/165） |
| 011.8/9/10 草稿桶 | `tests/services/channels/ilinkDraft.test.js`（717 行） | 过期不自动发、B 的「发」不吃 A 的稿、漏传 userId 报 0 条（L281/224/557） |
| 011.11/12 去重表 | `tests/services/messaging/ilinkCore.test.js`（293 行） | `createDedupe(4)` 五插后 `size<=4` 且 `accept(4)===false`、`accept(null)===true`（L243） |
| 011.20/21 信箱 deadline 与载荷 | `src/services/domain/network/phone/phoneBridgeMailbox.test.js`（700 行） | `maxAttempts===20` 且为整数、`{t:5,p:500}→1`、坏值 `→60`、`>512KB` 拒（L148/156/161/296） |
| 011.25/26 阶梯退避 | `tests/services/messaging/ilinkCore.test.js` | `(0,cfg)=3000`、`(2,cfg)=3000`、`(3,cfg)=30000`、`(99,cfg)=30000`（L226） |
| 011.27 截断指数 | `tests/services/channels/ilinkStability.test.js` | `(1,800)=800`、`(2,800)=1600`、`(99,800)=8000`、`(1,0)>0`（L50） |
| 011.28 可重试分类 | 同上 | 429/5xx/超时 true；400/401/403/404/422 false（L35） |
| 011.29 deviceId 派生 | `src/services/crossPlatform/ws/deviceSignatureAuth.test.js`（337 行） | 独立 sha256 前 8 字节逐字节相等、`/^[0-9a-f]{16}$/`（L301） |
| 011.31/32 重放窗 | 同上 | `NOW±MAX_SKEW_MS+1` → `clock_skew`；同帧二次 → `nonce_replay`（L96 / L115） |
| 011.34/35 名额语义 | `src/services/crossPlatform/ws/deviceRegistrationFlow.test.js`（181 行） | 第三台 `device_slots_full` 且前两台仍 authOk；满员同 key 重登成功（L84 / L105） |
| 011.34 共享表落盘 | `src/services/crossPlatform/ws/deviceRegistryShared.test.js`（103 行） | 重启后仍认得；第三台被拒不顶人（L63 / L78） |
| 011.34 真 TLS 服务 | `src/services/crossPlatform/ws/deviceLinkWss.test.js`（265 行） | 名额满不顶人、腾位生效、`/state` 报 used/max；缺 JDK 显式 skip（L123） |
| 011.37 对象级授权 | `tests/crossPlatform.syncServer.auth.test.js`（248 行）/ `tests/routes/crossPlatform.auth.test.js`（182 行） | B 用户拿不到 A 的会话；`/devices` 按认证用户裁剪；`/broadcast` 非 admin 403（L186 / L106 / L141） |

---

*本文所有代码锚点（路径 / 符号 / 常量 / 测试名 / 行号）均来自本轮 Read/Grep 实测；测试文件行数由 `[System.IO.File]::ReadAllLines(path).Length` 读取（计入空行）；未运行任何测试（只读禁令），故不断言其是否通过、是否需要 keytool/JDK 才能跑。*

*本轮修订记录：修正命题 011.4（清扫次数）、011.7（$\lambda$ 量纲）、011.22（比较对象）、011.23（闭式定义域）、011.31/011.32/011.33（nonce 有条件性与淘汰量）、011.6（拆为条件形式 + 新增 011.40/011.41）、§0.1 目标问题（新增 011.42 良构性）、§0.3（Little 定律）、§2.3（$M/M/1/K\to M/G/1/K$ 与回执语义）、§0.2/§2.6/§8.2（告警窗为固定窗、测试文件行数与用例数、信箱测试从「零覆盖」改为实名引用）、§8.3（shim 行数）。*
