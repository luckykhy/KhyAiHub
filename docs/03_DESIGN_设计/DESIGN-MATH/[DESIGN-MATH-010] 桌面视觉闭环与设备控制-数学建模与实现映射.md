<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-010 | 阶段: 设计 -->
# [DESIGN-MATH-010] 桌面视觉闭环与设备控制 —— 数学建模与实现映射

> 本文档是**落地后的形式化规格**：讲「系统现在是什么数学对象、每个构件满足什么性质、
> 哪条测试证明哪条性质、性质对应哪段代码」，不讲动机、不复述背景。
> 符号沿用 [`[DESIGN-ARCH-002] Khyos-CB-SSP-数学建模与实现映射.md`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1。
> 代码锚点以 `core/runtime/node/backend/src/services/` 为根（测试以 `core/runtime/node/backend/` 为根）。
> **唯一例外**：§10 的 `toolDisplayPolicy.js` 实际位于 `terminal/src/cli/`，
> 在 `services/` 子树之外，该锚点按全仓路径书写（见 §10 接入点与 §12 G-10）。

---

## 0. 一页纸总览

本域（desktop-vision）在数学上是一个**量化观测 + 离散动作 + 无模型验证**的反馈控制系统：
感知把连续坐标回归压成有限假设集上的选择，状态是带 round 分箱量化的元素多重集，验证是两个互补度量的
或复合检验，控制是纯耐心的首达时间停机，安全是五元全序格上的审批自动机叠加吸收态预算计数器。
四层都只有前两层有标定过的数学，第三层（验证）阈值未标定，第四层（控制）没有进度泛函。

$$
\boxed{\;
\pi^\*=\arg\min_{\pi}\ \mathbb{E}\Big[\sum_{n=0}^{\tau-1} J_n+\Phi(s_\tau)\Big],
\quad
J_n=\lambda_t\Delta t_n+\lambda_k\Delta\mathrm{tok}_n+\lambda_{\$}\Delta_{\$}+\lambda_r\mathrm{Risk}_n+\lambda_i\mathrm{Irrev}_n
\;}
$$

$$
\text{s.t.}\quad
\tau=\inf\{\,n:\ \mathrm{Verify}(s_n)=\mathrm{PASS}\ \wedge\ n<N_{\max}\,\},\quad
A_{\text{act}}(\tau)\le B,\quad
\mathrm{risk}_n\preceq r_{\max},\quad
a_n\in A(s_n)\neq\varnothing
$$

其中 $\tau$ 的集合可能为空（从未 PASS），约定 $\inf\varnothing=N_{\max}$（跑满迭代上界即失败）；
$N_{\max}=30$（`DEFAULT_MAX_ITERATIONS`）、$B=500$（`DEFAULT_BUDGET`）是**已实现**的约束；
$\Phi$ 与 $\mathrm{Verify}=\mathrm{PASS}$ 目前**只有弱化版**（见 §6、§11 台账）。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 观测几何 | 各向异性仿射 $T:[0,1000]^2\to[0,W]\times[0,H]$ | 非相似变换；每轴舍入 $\le0.5$px | `computerUse/computerUseAgent.js` | `computerUseAgent.test.js` |
| 感知标注 | 有限假设集 $\{1..k\}\cup\{\bot\}$，$k\le30$ | 回归→分类；marked+skipped=min(n,30) | `computerUse/setOfMarks.js` | `computerUseAgent.test.js` |
| 状态空间 | $\mathbb Z^2$ 上 round 分箱（非商映射）的键多重集 | 多重集差（非对称差）；同格内不变（格直径 7px），$\ge8$px 必然换格 | `computerUse/stateDetector.js` | `computerUseAgent.test.js` |
| 变化判定 | 二维观测 $(d,L)$ 的或复合检验 | $d$ 对递增亮度变换不变（**反色否**）、$L$ 补绝对亮度盲区；三值逻辑不塌缩 | `computerUse/stateDetector.js` | `computerUseStuckVerify.test.js` |
| 停机规则 | 首达时间 $\tau=\inf\{n:I_n\ge3\}$ | 递增绑定动作身份；无下降保证 | `computerUse/computerUseAgent.js` | `computerUseStuckVerify.test.js` |
| 安全闸门 | 五元全序格 + 吸收态计数自动机 | revoked 吸收；每条放行路径过预算；fail-closed 全函数 | `desktopControl/safetyGate.js` | `desktopControl.test.js` |
| 页面遍历 | 一维单调量不动点迭代 + 集合差累积 | 三取或停机确定性；截断吸收；ref 白名单 | `browser/scrollPlan.js` / `ariaSnapshot.js` | `scrollPlan.test.js` / `ariaSnapshot.test.js` |
| 设备与沙箱 | 平台键全序优先表首次命中 + 布尔格 $2^7$ | appId 白名单⇒argv 免疫；能力=子集包含 | `deviceApps/deviceAppsPolicy.js` / `wasm-sandbox/m1Constants.js` | `deviceAppsPolicy.test.js` / `m1Constants.test.js` |

**统一性论断**：本域没有任何一个局部度量是"自说自话"的——每一次 actuate 都在四个方向同时
记账：墙上时钟（`waitMs` 600ms / `settleMs` 400ms / `ELEMENT_REFRESH_INTERVAL=3`）折
$\lambda_t\Delta t$；注入提示词的 SoM 标注与进度摘要（`MAX_SOM_MARKS=30`、
`PROGRESS_SUMMARY_CAP=12`、`NOTES_CAP=24`）折 $\lambda_k\Delta\mathrm{tok}$；LLM 决策调用与
截图/OCR 折 $\lambda_{\$}\Delta_{\$}$；`OP_RISK` 的五元等级折 $\lambda_r\mathrm{Risk}$；
`drag/fillForm/closeWindow` 与 `uninstall` 折 $\lambda_i\mathrm{Irrev}$。四层共享同一个 $J$ 的
**分量语义**，但只有分量、没有求和器——本域没有把 $J$ 实际算出来并据以选动作的代码（见 §11）。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体 |
|---|---|---|
| $s=(F,\mathcal E)$ | 观测状态 = 当前帧 $F$（PNG 像素）+ 规范化元素清单 $\mathcal E$ | `screenCapture` 产出的 PNG 路径 + `a11yTreeProvider.getTree` 返回的 `elements` |
| $A(s)$ | 可行动作集：`observe/inspect/click/type/key/scroll/drag/activate/wait/finish/escalate/…` | `computerUseAgent.js` 的动作名册 + `NON_ACTUATE_ACTIONS` |
| $T$ | 归一化坐标→像素的各向异性仿射 | `computerUseAgent.js` · `_resolvePoint` |
| $q$ | 元素身份键的 round 分箱 $q(x,y)=(\mathrm{round}(x/8),\mathrm{round}(y/8))$（**不是商映射**，见 §4） | `stateDetector.js` · `elementKey` |
| $G\in\mathbb R^{9\times 8}$ | dHash 专用的 $9\times8$ 亮度网格（72 元） | `stateDetector.js` · `lumaGrid(...,9,8)`（`dHash` :213） |
| $H\in\mathbb R^{8\times 8}$ | 绝对差专用的另一张 $8\times8$ 亮度网格（64 元） | `stateDetector.js` · `lumaGrid(...,8,8)`（`pngInfo` :306） |
| $d\in\{0,\dots,64\}$ | 64 位 dHash 的汉明距离 | `stateDetector.js` · `hammingDistance` / `dHash` |
| $L\in[0,255]$ | $8\times8$ 亮度网格 $H$ 的平均绝对差 | `stateDetector.js` · `meanLumaDiff` / `lumaGrid` |
| $I_n$ | 已确证无效动作的连续计数 | `computerUseAgent.js` · `_ineffectiveStreak` |
| $\tau$ | 硬止损首达时间 $\inf\{n:I_n\ge3\}$ | `computerUseAgent.js` · `_stuckStopResult` |
| $\mathcal R=\{0,1,2,3,4\}$ | 风险五元全序格（none..critical） | `safetyGate.js` · `RISK_ORDER` / `OP_RISK` |
| $\delta$ | 信任区域风险降级；**只定义在** $\{\text{high},\text{critical}\}$ 上，下三档恒等（见定义 7.2） | `safetyGate.js` · `_downgradeRisk` |
| $A_{\text{act}}$ | 会话 actuation 计数器 | `safetyGate.js` · `noteActuation` / `_sessions` |
| $B$ | 会话熔断预算（默认 500） | `safetyGate.js` · `DEFAULT_BUDGET` / `_budget` |
| $h_n,s_n$ | 页面滚动高度与停滞计数 | `browser/scrollPlan.js` · `nextStagnant` |
| $\mathcal K$ | harvest 已见归一化行集合 | `browser/scrollPlan.js` · `mergeHarvest` 的 `keys` |
| $M\subseteq2^{\mathrm{CAP}}$ | 能力位掩码（\|CAP\|=7） | `wasm-sandbox/m1Constants.js` · `capMask` / `hasCapability` |

零硬编码原则见 §12。

---

## 2. 观测几何 —— 两个缩放映射，一套不保长宽比

**定义 2.1（归一化映射）.** 模型输出的归一化坐标 $(x,y)\in[0,1000]^2$ 与实际像素 $(x_{px},y_{py})$ 的关系是
两个轴各自独立的仿射：

$$
x_{px}=\mathrm{round}\!\left(\tfrac{x}{1000}\,W\right),\qquad
y_{py}=\mathrm{round}\!\left(\tfrac{y}{1000}\,H\right)
$$

其中 $W,H$ 来自 `stateDetector.pngDimensions` 只读 IHDR（不解码全图），该函数注释明写
「用于归一化坐标 → 实际像素的映射」。`normalized !== true` 时走恒等支
（`Math.round(x), Math.round(y)`），即绝对像素模式。

**命题 010.1（非相似变换）.** $T$ 的两轴尺度 $s_x=W/1000$、$s_y=H/1000$ 一般不等
（$1920\times1080$ 时 $s_x=1.92,\ s_y=1.08$），故 $T$ 不保长宽比、不保角：模型在归一化空间里
画的"正方形"落到屏幕是 $W\times H$ 的矩形。*证明要点*：相似变换要求单一 $s$ 同作用于两轴，
此处两轴尺度比 $s_x/s_y=W/H\neq1$。**域内没有逆映射**（无 px→norm 的代码路径），
因此"模型猜的坐标错了多少像素"不可反算。

**命题 010.2（舍入误差界）.** 每轴绝对误差 $\le0.5$ px，总定位误差下界 0、上界
$\sqrt{0.5^2+0.5^2}\approx0.71$ px（两轴独立舍入，无插值/重采样）。该界只覆盖量化，
不覆盖感知误差（元素框本身来自无障碍树的边界近似）。

**命题 010.3（同域第二套几何：相似变换 + 银行家舍入）.** `screenshotToContentBlocks` 的 Windows 降采样走

$$
\mathrm{scale}=\min\!\big(1,\min(1024/W,\,768/H)\big),\qquad
n_w=[\,W\cdot\mathrm{scale}\,],\ n_h=[\,H\cdot\mathrm{scale}\,]
$$

其中 $[\,\cdot\,]$ 是 PowerShell `[int]` 转换（`screenshotToContentBlocks.js:135`
`'$nw = [int]($w * $scale); $nh = [int]($h * $scale);'`），语义是**银行家舍入**
（round-half-to-even：$[2.5]=2,\ [3.5]=4$），**不是** $\lfloor\cdot\rfloor$（向下取整）、
也不是算术舍入。该式是**保长宽比**的单尺度相似缩放。与 010.1 并置有两处不一致：
(i) "喂给模型的图"按相似变换缩、"模型回给的坐标"按各向异性仿射放大，两套几何不一致；
(ii) 同域两套取整模式——010.1 的 `Math.round` 是 round-half-away-from-zero，此处是
round-half-to-even，半整数点上可差 1 px。二者一并登记 §12 台账 G-1。

**不变量/复杂度.** $T$ 是 $O(1)$；坐标盒约束 $x\in\mathbb Z\cap[0,10^5]$
（`inputController._isCoord` / `MAX_COORD=100000`），偏移夹取 $|x|,|y|\le2000$
（`_offsetOf`，超出即忽略并回退到元素中心）；`pngDimensions` 只读 24 字节，$O(1)$ IO。

**测试锚点.**
- `core/runtime/node/backend/tests/services/computerUse/computerUseAgent.test.js`：
  `normalized:true 按屏幕尺寸换算为实际像素`、`未标 normalized 视为绝对像素原样使用`、
  `归一化但缺屏幕尺寸 → 返回 null（无法换算）`、`坐标缺失 → 返回 null`、
  `完整循环：截图尺寸 → 归一化点击落点正确`、`带 offset 时按元素中心 + 偏移点击`、
  `非法 offset 忽略`。
- `core/runtime/node/backend/tests/services/desktopControl/desktopControl.test.js`：
  `坐标校验：负数/超大/小数被拒`。

**接入点.**
- `services/domain/desktop/computerUse/computerUseAgent.js` · `_resolvePoint`（:446-463）、`_offsetOf`（:423-435）
- `services/domain/desktop/computerUse/stateDetector.js` · `pngDimensions`（:268-292）
- `services/domain/desktop/desktopControl/inputController.js` · `_isCoord`（:22-26）、`MAX_COORD`（:20）
- `services/domain/desktop/desktopControl/screenshotToContentBlocks.js` · `_winDownsampleScript`（:125-146）、`_downsampleThreshold`（:28-31）

---

## 3. 感知层 —— 把连续回归换成有限假设集上的选择

**定义 3.1（SoM 候选集）.** 对一帧截图与规范化元素清单 $\mathcal E=(e_1,\dots,e_n)$，
`renderMarks` 产出候选集

$$
\mathcal M=\{(b_i,\ell_i)\}_{i=1}^{k},\qquad k=\min(n,30)
$$

其中 $b_i$ 是描边框、$\ell_i$ 是左上角编号徽标的**有限数字串**

$$
\ell_i=\texttt{\_numberOf}(e_i)\in\{0,1,\dots,9\}^{\ast}
$$

$\ell_i$ 的两个来源是 `id` 匹配正则 `/^e(\d+)$/i`（`setOfMarks.js:188`）或 `index+1`
（`setOfMarks.js:193-195`）；
**两支都不命中时返回空串** $\varepsilon$（$\varepsilon\notin\mathbb N^{+}$），此时
$\mathrm{chipW}=0\cdot(\texttt{FONT\_W}+1)+2\texttt{CHIP\_PAD\_X}=6$，且 `if (label)`
（:236-238）不画任何数字——该元素**仍计入 `marked`**。
于是模型的定位动作空间从 $\mathbb R^2$（连续统）变为有限集 $\{1,\dots,k\}\cup\{\bot\}$
（$\bot$ = 无标注/不可点击元素）。

**命题 010.4（完备划分）.** `markedCount + skipped = min(n, 30)`。
*证明要点*：`elements.slice(0, max)` 是保序前 30 投影；循环内每个元素**要么**因
`bounds` 无效（`w>0 ∧ h>0` 不成立）计 `skipped`，**要么**计 `marked`，无第三分支；
`markedCount===0` 时恒等返回原图路径（不写新文件）。

**命题 010.5（标注预算压缩假设空间）.** 定位假设数 $\le k+1$，其信息下界为
$\log_2(k+1)$ bit（$k=30$ 时 $\approx4.95$ bit）；对照连续统假设空间，这是一个
**有限的、可枚举的**搜索空间。*意义*：这是本域唯一一处"把回归变成分类"的结构性操作，
也是"标注预算 $k$ vs 定位误差"标定曲线的可建模起点——该曲线本身**未建**（§11 台账 G-2），
$k=30$ 目前是魔数。**注意上界不一定紧**：$\ell_i=\varepsilon$ 的元素有框无号，
模型无法用数字引用它，故**有效**假设数可严格小于 $k+1$（空串标签的口径登记 §12 G-14）。

**不变量/复杂度.** 截断 $O(1)$；每元素描边 $O((w+h)\cdot\texttt{BORDER_WIDTH}=2)$；
徽标宽度 $|\ell|\cdot(\texttt{FONT\_W}+1)+2\texttt{CHIP\_PAD\_X}$ ⇒ 标注密度有解析上界
（$|\ell|=\varepsilon$ 时为常数 6，是该上界的下端）；
`encodePng` 用 `filter=0`（None）+ `zlib.deflateSync`，产出的字节流可被
`stateDetector.decodePng` 解回（编码器/解码器互补，零外部依赖）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/computerUse/computerUseAgent.test.js`：
  `决策循环对含包围盒元素调用 SoM 标注，并把标注图喂给模型`。
- `core/runtime/node/backend/tests/services/computerUse/setOfMarks.test.js`：
  `为有包围盒的元素画描边 + 编号，输出可解码新图`（010.4 的两分支 + 产物可解码）、
  `无包围盒元素跳过，全无时回退原图（markedCount=0）`（010.4 的恒等回退支）、
  `max 限制标注数量`（010.4/010.5 的 $k=\min(n,30)$ 截断）、
  `_numberOf 从 id 提取编号（e12 → "12"）`——该条同时断言 `_numberOf({})` 返回 `''`，
  是定义 3.1「$\ell_i$ 可为空串」的**直接测试证据**（见 §12 G-14）。

**接入点.**
- `services/domain/desktop/computerUse/setOfMarks.js` · `renderMarks`（:207-248）、`FONT`（:31-42）、`_drawString`（:99-116）、`_numberOf`（:186-197）、`encodePng`（:149-177）、`_crc32`（:120-137）
- `services/domain/desktop/desktopControl/elementModel.js` · `normalizeAll`（:208-225）、`toMarks`（:272-282）

---

## 4. 状态空间 —— 元素身份是 $\mathbb Z^2$ 上的 round 分箱，结构 diff 是多重集差

**定义 4.1（身份键与 round 分箱）.** 规范化元素的中心 $c=(c_x,c_y)\in\mathbb Z^2$ 经

$$
q(c)=\big(\mathrm{round}(c_x/8),\ \mathrm{round}(c_y/8)\big)\in\mathbb Z^2
$$

量化，身份键

$$
\kappa(e)=\mathrm{role}\mid\mathrm{name}\mid q(c)\mid \mathbf 1[\mathrm{clickable}]\mid \mathbf 1[\mathrm{editable}]
$$

**$q$ 是 round 分箱（Voronoi 量化器），不是商映射。** 第 $k$ 个水平切片是

$$
Q_k=\{\,c\in\mathbb Z:\ 8k-4\le c\le 8k+3\,\}=\big[\,8k-4,\;8k+4\,\big)\cap\mathbb Z
$$

恰 8 个连续整数；而 $8\mathbb Z^2$ 的陪集是 $\{8k,\dots,8k+7\}$——两套划分相差一个 4 的偏移，
**不是同一个等价关系**。$q$ 的上域是无界 $\mathbb Z^2$（格号可任意大），不是 64 元的
$\mathbb Z^2/8\mathbb Z^2$。此外中心缺失或非有限时 $q$ 取哨兵 `'?'`
（`stateDetector.js:364-365`），即 $q$ 在 $\mathcal E$ 上是**部分函数**。

**命题 010.6（round 分箱的直径与分离度；"≤8px 位移不变"是假命题）.** 记
$\|c-c'\|_\infty=\max(|c_x-c'_x|,\ |c_y-c'_y|)$。则

$$
q(c)=q(c')\ \Longrightarrow\ \|c-c'\|_\infty\le 7,
\qquad
\|c-c'\|_\infty\ge 8\ \Longrightarrow\ q(c)\neq q(c')
$$

*证明要点*：每个 $Q_k$ 恰含 8 个连续整数 ⇒ 同格两点的整数距离 $\le7$（**格直径**）；
半开区间宽 8 ⇒ 距离 $\ge8$ 的两个整数不可能同落一个 $Q_k$（**分离度**）。

**反向不成立。** $\|c-c'\|_\infty=1$ 且两点跨在 $8k+3\,/\,8k+4$ 边界上时 $q$ 已经改变：
`elementKey`（`stateDetector.js:364-365`）对 $c=0$ 与 $c=8$ 分别算得
$\mathrm{round}(0/8)=0$ 与 $\mathrm{round}(8/8)=1$，$\kappa$ 随之改变。
⇒ `elementKey` 注释「容忍元素在动作后发生 ≤8px 位移」是**过强声明**。可证明的只有两条：
"同格内不变"（重言——$\kappa$ 里就含 $q(c)$，前提与结论同值，**不是**一条有内容的不变性）
与"$\ge8$px 必然换格"（大位移不漏检）。$1\sim7$ px 的位移既不被保证不变、也不被保证改变，
完全取决于是否跨格（见 §12 G-5）。

**命题 010.7（多重集差，不是集合对称差）.** 设 $A,B$ 为动作后/前的键计数映射，则

$$
\mathrm{added}=\mathrm{supp}(A)\setminus\mathrm{supp}(B),\quad
\mathrm{removed}=\mathrm{supp}(B)\setminus\mathrm{supp}(A),\quad
\mathrm{changed}=\{k:A_k\neq B_k,\ A_k>0,\ B_k>0\}
$$

三者两两不交，且

$$
\|A-B\|_1=\sum_{k\in\mathrm{added}}A_k+\sum_{k\in\mathrm{removed}}B_k+\sum_{k\in\mathrm{changed}}|A_k-B_k|
$$

*证明要点*：$\mathbb Z_{\ge0}$ 上 $A_k\neq B_k$ 恰分三类（一侧为 0、两侧均正）。
**注意**：代码报出的 `addedCount/removedCount/changedCount` 是 $\mathrm{supp}$ 差的**基数**，
不是 $\|\cdot\|_1$ 的贡献；二者只在无重复键时相等（§11 台账 G-4：多重度被丢弃）。

**命题 010.8（身份函数不连续）.** $q$ 是 round 分箱（逐格常值、跨格跳变）⇒ 元素跨格边界抖 1px
即换身份，被 `diffElements` 报成"一消一增"；代码中**无迟滞带**（hysteresis），
故量化边界处的误报率没有被任何机制压低。

**不变量/复杂度.** `diffElements` 建表 $O(n+m)$，取样 `_sample` 是线性查找 ⇒ 最坏
$O(n\cdot|\mathrm{added}|)$；`elementFingerprint` 排序 $O(n\log n)$；
`normalizeAll` 的去重 `_isDuplicate` 是 $O(n^2)$ 线性扫描（无空间索引），
去重判据是 IoU $>0.85$ 的**硬编码魔数**（`_overlapRatio`，`elementModel.js:227-261`）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/computerUse/computerUseAgent.test.js`：
  `元素集合变化被识别为 elementChange`、`无基线（首次观察）→ 返回 null，不注入反馈`。
- `core/runtime/node/backend/tests/services/desktopControl/desktopPerception.test.js`：
  `normalizeAll：去重叠重复 + 丢空节点 + 重排 id`、`normalizeElement：计算中心点 + 可点击/可编辑 + 稳定 id`、
  `无包围盒 → 绝不臆造坐标：center=null 且 clickable=false`。

**接入点.**
- `services/domain/desktop/computerUse/stateDetector.js` · `elementKey`（:360-367）、`diffElements`（:375-430）、`elementFingerprint`（:435-437）
- `services/domain/desktop/desktopControl/elementModel.js` · `centerOf`（:146-154）、`_validBounds`（:134-144）、`_overlapRatio`（:227-247）、`_isDuplicate`（:249-261）、`resolveTarget`（:291-346）

---

## 5. 验证层 —— 双观测量的或复合检验与三值逻辑

**定义 5.1（两个度量、两张网格）.** 亮度用 BT.601 luma

$$
Y=0.299R+0.587G+0.114B
$$

**结构度量**用 $9\times8$ 网格（`lumaGrid(rgba,w,h,9,8)`，72 元，`stateDetector.js:213`）：

$$
G\in\mathbb R^{9\times 8},\qquad
G_{r,c}=\text{第 }r\text{ 行第 }c\text{ 列的平均亮度},\qquad
r\in\{0,\dots,7\},\ c\in\{0,\dots,8\}
$$

取其**水平相邻格**比较位（第 9 列只作右邻参考，自己不作左操作数）：

$$
\mathrm{bit}_{r,c}=\mathbf 1[\,G_{r,c}>G_{r,c+1}\,],\qquad r,c\in\{0,\dots,7\}^2
$$

共 $8\times 8=64$ 位，拼成 64 位 dHash（`stateDetector.js:215-219` 的
`idx = row*9+col; grid[idx] > grid[idx+1]` 正是 $G_{r,c}>G_{r,c+1}$ 的行主序写法）。

**绝对度量**用**另一张** $8\times8$ 网格（`lumaGrid(data,width,height,8,8)`，64 元，
`pngInfo` 在 `stateDetector.js:306` 单独算一份）：

$$
H\in\mathbb R^{8\times 8}
$$

两观测量为

$$
d(a,b)=\mathrm{popcount}(h_a\oplus h_b)\in\{0,\dots,64\},\qquad
L(a,b)=\frac1{64}\sum_{i=0}^{63}\big|H^a_i-H^b_i\big|\in[0,255]
$$

**两张网格不是同一张**（$9\times8$ 的 72 元 vs $8\times8$ 的 64 元），故本文用 $G$ 专指 dHash 的
网格、$H$ 专指 $L$ 的网格；`pngInfo` 一次调用各算一份，底层 `decodePng` 只做一次
（`stateDetector.js:299-308`）。把两者混用同一个符号会让 $L$ 的定义域与实现脱节。

**定义 5.2（或复合判定）.**

$$
\mathrm{changed}\iff d\ge\theta_d\ \lor\ L\ge\theta_L,\qquad \theta_d=3,\ \theta_L=2.0
$$

**命题 010.9（两度量的盲区互补，故必须"或"）.**

- $d$ 的盲区：$h$ 只由相邻格的**大小比较**构成 ⇒ 对**严格递增**仿射亮度变换
  $G\mapsto \alpha G+\beta\ (\alpha>0)$ 不变。*证明要点*：$G_{r,c}>G_{r,c+1}$ 在公共递增仿射下保持，
  $\mathbf 1[\cdot]$ 逐位不变。因此整体提亮/压暗不改 $d$，而 $L$ 恰捕捉这种绝对变化。
- **反色不是不变式。** 反色是 $G\mapsto 255-G$（**递减**仿射），每个比较位翻转
  （$\mathbf 1[G_{r,c}>G_{r,c+1}]\mapsto\mathbf 1[G_{r,c}<G_{r,c+1}]$），两帧结构稳定时
  $d\approx64$——这是**最大**差异而非不变。`stateDetector.js:209` 的注释
  「dHash 只记录相对梯度方向，对整体亮度/反色不敏感」把反色也算进不变式，与实现相反；
  本文以命题形式纠正它（登记 §12 G-13）。
- $L$ 的盲区：$8\times8$ 均值把局部变化稀释——一个元素移动数像素只动 1-2 个格，
  $L$ 在 $\theta_L=2.0$ 下可能不判变，而 $d$ 的结构位已经翻。

⇒ "结构鲁棒"与"绝对亮度敏感"覆盖的是**不同**的失效模式，单用任一度量都漏一类可见变化；
复合"或"不是冗余。

**命题 010.10（判定区域是上集）.** $\{d\ge\theta_d\}\cup\{L\ge\theta_L\}$ 是
$\mathbb Z_{\ge0}\times\mathbb R_{\ge0}$ 上的上集；$d,L$ 各自随画面差异单调不减 ⇒
阈值收紧只可能减少"判变"，不会把"更不同的两帧"判成更不变。

**命题 010.11（哨兵值与度量值同形，且下游无法区分）.** 尺寸不等时 `screenshotChanged`
直接返回 `ok:true, changed:true, distance:64, lumaDiff:255, sizeChanged:true,
reason:'size_changed'`（`stateDetector.js:327-336`）；同时 `hammingDistance` 对空串返回 64
（:249-250）、`meanLumaDiff` 对长度不等返回 255（:233-235）。⇒ 64 与 255 这两个常数兼
"不可比/哨兵"与"最大差异"两义。

**但消费侧并不区分它们。** `computerUseAgent._verifyActionEffect`（:979-1016）只读
`cmp.ok / cmp.changed / cmp.error / cmp.distance / cmp.lumaDiff`（:1008-1014），
**从不引用 `reason` 或 `sizeChanged`**——尺寸不等这条哨兵路径到下游被压成
`effective:true` + 证据 `{distance:64, lumaDiff:255}`，与"两帧结构真的 64 位全反"不可区分。
⇒ 该同形性是**已实现的歧义**，不是被下游消解的设计（登记 §12 G-11）。

**命题 010.12（三值逻辑的信息保真）.** $\mathrm{effective}\in\{T,F,\bot\}$，且

$$
\bot\ \text{（no\_baseline / same\_frame / 解码失败 / detector ok:false）}\ \neq\ F
$$

*证明要点*：`_verifyActionStep` 的三分支只对 `true`/`false` 写账，`null` 两本账都不动
（:1106-1112）；`_verifyActionEffect` 对四类"无证据"全部返回 `effective:null` 且带 `error` 串。
⇒ 一次 PNG 解码 hiccup 不会把一个正常任务推下悬崖。

**不变量/复杂度.** dHash 的比较次数**恰为 64**：$9\times8$ 网格的水平相邻对
= 8 行 × 每行 8 次（每行 8 次而非 9 次，因第 9 列只作右邻），产出 64 bit。
若把垂直相邻对也算入是 $8\times7=56$，合计 120；"$9\times8-1=71$"既不对应水平相邻对、
也不对应对全部相邻对，且与"共 64 位"自相矛盾，本文不再使用该数（§12 G-3 同步改正）。
随机噪声下的碰撞/漏报概率**无解析亦无蒙特卡洛估计**（§11 台账 G-3）；单次比对
$O(WH)$ 解码 + $O(72)$ 结构比较 + $O(64)$ 绝对差。

**测试锚点**（`core/runtime/node/backend/src/services/domain/desktop/computerUse/computerUseStuckVerify.test.js`）：
`同内容的两帧（不同文件名）→ 未生效`、`画面变化的两帧 → 已生效，并带 distance / lumaDiff 证据`、
`缺基线 / 缺后帧 → 无证据（null），不退化成「未生效」`、`同一帧（同一路径）→ 无证据，不是「未生效」`、
`解码失败 → null 且不抛`、`detector 报 ok:false → null 并转述原因，不抛`、
`已算好的 detector 结果被直接采用（不再自己解码）`、
`外部已算好的结果优先于阈值（thresholds 只影响内部自己解码的那条路）`
（以上 8 条覆盖 010.9-010.12 的度量与三值逻辑；:208-244 三条覆盖提示词措辞，:296-596 九条覆盖 §6 停机）。

**接入点.**
- `services/domain/desktop/computerUse/stateDetector.js` · `_luma`（:174-176）、`lumaGrid`（:182-204）、`dHash`（:212-226）、`meanLumaDiff`（:232-241）、`hammingDistance`（:248-261）、`screenshotChanged`（:321-351）、`decodePng`（:39-170）、`_paeth`（:20-32）
- `services/domain/desktop/computerUse/computerUseAgent.js` · `_verifyActionEffect`（:979-1016）、`SCREEN_CHANGE_THRESHOLD_BITS/LUMA`（:49-50）

---

## 6. 控制层 —— 无模型的耐心停机（首达时间）

**定义 6.1（停机计数器与首达时间）.** 设 $I_n$ 为"已确证无效动作"的连续计数，则

$$
\tau=\inf\{n:\ I_n\ge\theta_2\},\qquad \theta_1=2\ (\text{提示}),\ \theta_2=3\ (\text{止损})
$$

迭代上界 $N_{\max}=30$（`DEFAULT_MAX_ITERATIONS`），actuation 上界 200（`DEFAULT_MAX_ACTUATIONS`），
元素清单刷新间隔 3 轮（`ELEMENT_REFRESH_INTERVAL`）。

**命题 010.13（递增绑定动作身份）.** $I_{n+1}=I_n+1$ 当且仅当

$$
\mathrm{isActuate}(a_n)\ \wedge\ \mathrm{success}(a_n)\ \wedge\ \mathrm{verify}(a_n)=F\ \wedge\ \text{未被同一 iteration 重复裁决}
$$

*证明要点*：`_updateNoChangeStreak` 用 `last.actionKey` 与 `state._verifyJudgedAction === last.iteration`
双重去重——按**动作的 iteration** 而非轮号，因为 LLM 解析失败/observe 失败会 `continue` 若干轮，
轮号对不上而动作仍是那一个（注释原文）。⇒ $I$ 的每次递增都挂在一个具体动作上，不存在无主递增。

**命题 010.14（归零的充分条件是真实变化）.** $I\mapsto0$ 由两类事件触发：
(a) `verify=T`；(b) 迟到的真实画面变化（`sc.changed===true ∧ 上一步是 actuate`）。
$\bot$ 不动账。⇒ $I$ 计的是"确证无效的动作个数"，不是"轮次"。

**命题 010.15（无下降保证）.** 本域没有运动模型、没有协方差、没有"点击→预期画面增量"的
观测模型（全仓 `bilinear|kalman|particle filter|monte carlo|convex hull` 在
`core/runtime/node/backend/src` 下 0 命中），因此不存在进度泛函 $\Phi(s)$ 与 Lyapunov 式下降判据；
$\tau$ 是纯耐心的首达时间，$\mathbb E[\tau]$ 无解析上界，目标是否达成由 LLM 自述
（`finish` 动作的 summary），无独立 verifier。这是与 CB-SSP 的 $\pi^\*$ 最本质的差别。

**不变量/复杂度.** 每个 actuate 轮多落一张 PNG 并多一次 $O(WH)$ 解码（`_verifyActionStep`
的 `controller.screenshot({})`），`screenCapture` 无清理机制（存量问题，此处不新增）；
`ELEMENT_REFRESH_INTERVAL=3` 把 Windows UIA 抓取（约 3-4s/次）频率降到 1/3。

**测试锚点**（`core/runtime/node/backend/src/services/domain/desktop/computerUse/computerUseStuckVerify.test.js`）：
`连续三轮「有证据的未生效」→ 第 3 轮后止损（提示在 2，止损在 3）`、
`已生效 → 计数清零，继续原来的流程（不误止损）`、
`无证据（同一帧）→ verify 不计数，提示词写「无法判断」`、
`纯观察轮不触发 verify，也不会把旧裁决带到下一轮`、
`wait 轮不是操作轮：2 次无效点击 + 1 次 wait 不会止损`、
`LLM 输出解析失败（continue 轮）不重计上一个动作：2 次无效点击不止损`、
`执行失败的动作不进止损账（没碰到界面，「画面没变」不是它无效的证据）`、
`画面迟到变化 → 止损账清零，不误止损`、
`verify 恒无证据（同一帧）→ 不触发硬止损，兜底提示照旧给出`（共 9 条）。

**接入点.**
- `services/domain/desktop/computerUse/computerUseAgent.js` · `_verifyActionStep`（:1076-1118）、`_updateNoChangeStreak`（:1032-1051）、`_stuckStopResult`（:1126-1140）、`NON_ACTUATE_ACTIONS`（:68-76）、`ELEMENT_REFRESH_INTERVAL`（:45）、`DEFAULT_MAX_ITERATIONS/ACTUATIONS`（:36-37）

---

## 7. 安全层 —— 五元全序格上的审批自动机 + 吸收态预算计数器

**定义 7.1（格与态）.**
$$
\mathcal R=\langle\{\text{none},\text{low},\text{medium},\text{high},\text{critical}\},\preceq\rangle,
\quad \mathrm{rank}:\mathcal R\to\{0,1,2,3,4\},\ \ r\preceq r'\iff \mathrm{rank}(r)\le\mathrm{rank}(r')
$$

$\mathcal R$ 是五元全序格（自动满足偏序三公理与格公理，$\sqcup=\max_\mathrm{rank}$、
$\sqcap=\min_\mathrm{rank}$）。类别 $\mathrm{klass}(op)\in\{\text{capability},\text{capture},\text{actuate},\text{voice}\}$，
未知动作保守归 `actuate`；模式 $m\in\{\text{off},\text{on},\text{ask},\text{strict}\}$，未知归 `off`。
会话态 $\sigma=(\mathrm{granted},\mathrm{highGranted},A_{\text{act}},\mathrm{revoked},\mathcal W)$，
其中 $\mathcal W$ 为已批量授权的工作流名集合。

**定义 7.2（降级映射，定义域只有两元）.** 信任区域命中时的降级**只对 high 与 critical 生效**：

$$
\delta(r)=
\begin{cases}
\text{high}, & r=\text{critical}\\[2pt]
\text{medium}, & r=\text{high}\\[2pt]
r, & r\in\{\text{medium},\text{low},\text{none}\}
\end{cases}
$$

等价地，记 $\rho=\mathrm{rank}$、可降档集 $D=\{\text{high},\text{critical}\}$：

$$
\delta(r)=\begin{cases}\rho^{-1}\!\big(\rho(r)-1\big), & r\in D\\[2pt] r, & r\notin D\end{cases}
\qquad\text{（`safetyGate.js:170-178` `_downgradeRisk`）}
$$

**这不是** $\mathcal R$ 上的全函数 $\rho^{-1}(\rho(r)-1)$：后者会给出
$\delta(\text{medium})=\text{low}$、$\delta(\text{low})=\text{none}$，而 `_downgradeRisk`
对 medium/low/none **原样返回**（函数注释原文「critical→high、high→medium；medium/low/none 不再降」）。
把这两条局部分支外推成全格上的 $-1$ 档是装饰式定义（且 $\max(\text{none},\rho(r)-1)$ 混用格元素与整数、
类型不良构），本文不采用；该口径差登记 §12 G-7。

**命题 010.16（$\delta$ 保序但非幂等，且在下三档恒等）.** 按定义 7.2，
$\rho(\delta(r))$ 在 $r=(\text{critical},\text{high},\text{medium},\text{low},\text{none})$
上取 $(3,2,2,1,0)$，单调不减 ⇒ $r\preceq r'\Rightarrow\delta(r)\preceq\delta(r')$（格序保序映射）。
非幂等**只在 critical 上显现**：
$\delta^2(\text{critical})=\delta(\text{high})=\text{medium}\neq\text{high}=\delta(\text{critical})$
（信任区域命中**不叠加**）；而在 medium/low/none 上 $\delta$ 是恒等的（$\delta^2(r)=r$），
不存在"再降一档"的语义。
`strict` 模式不降级：`riskLevel = mode==='strict' || !tz.hit ? baseRisk : δ(baseRisk)`
（`safetyGate.js:485`）。

**命题 010.17（revoked 是吸收态）.** 一旦 $\mathrm{revoked}=\top$，`authorize` 在**任何**
fast-path（workflow 批量 :348、宿主逐项 hostApproved :459）与 env 主闸门（:471）**之前**
返回 deny。*证明要点*：`s.revoked` 检查位于 :319-325，是 capability/voice 早退之后的第一道。
⇒ 不存在离开该态的放行路径（除 `reset`/`resetAll`）。预算触顶时
（`s.actuations >= budget`）当场置 `revoked=true` 并写 `revokeReason`。

**命题 010.18（每条放行路径都过预算检查）.** $\mathrm{klass}=\text{actuate}$ 时预算检查
位于 :327-338，与 010.17 同一位置、同样前置于所有 fast-path；workflow fast-path 的注释
明言"Session budget still applies (checked above)"，且 fast-path 内 `s.actuations++`
之后直接 allow、**不重复检查**。⇒ 该性质由"检查点唯一且前移"保证，是**顺序依赖**的
不变量：任何把预算检查后移/复制到分支内的重构都会破坏它。

**命题 010.19（fail-closed 是全函数）.** `authorize:\mathrm{Call}\to\{\text{allow:false}\}\cup\{\text{allow:true}\}$
永不抛。四类未知全部保守化：未知 env 值 → `off`（`_envMode` :46-47）、未知动作 → `actuate`→`high`
（`classifyOp` :95 / `riskOf` :135-140）、backstop 抛错 → deny（:414-420、:535-542）、
`authorize` 自身抛错 → deny（:573-575 的总 catch）。

**命题 010.20（预算只记 actuate）.** `noteActuation` 对非 actuate 直接 return（:597-602）
⇒ `capture` 类（截图/see/inspect/observe/listWindows）与 `voice` 类**完全不计数**。
这是已实现的语义（"截图轰炸不计预算"是后果，不是 bug），也是 §11 台账 G-6 的缺口：
没有 ops/sec 速率限制，500 次 actuate 可在 1 秒内跑完。

**不变量/复杂度.** `authorize` 全程 $O(1)$（`_needPrompt` 是模式×风险的查表 + 布尔）；
`_trustZoneHit` 是 $O(|\text{allowed}|)$ 的**子串匹配**（`t.includes(al)`，无词边界、
无归一化、无编辑距离）——`allowed='code'` 会命中 `'vscode'`（§11 台账 G-7）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/desktopControl/desktopControl.test.js`
  （`describe('safetyGate — fail-closed 默认关闭 + 会话授权 + 熔断预算')` :390，8 条）：
  `默认(off)：actuate 与 capture 被拒，capability/voice 放行`、`off 拒绝信息含启用指引`、
  `on：本会话自主放行`、`on：熔断预算耗尽 → 吊销并拒绝`、
  `ask：首次走审批 backstop，通过后会话内自主（backstop 只调一次）`、
  `strict：每步都走审批 backstop`、`审批 backstop 判拒 → 拒绝`、
  `未知动作保守按 actuate 处理（off 即拒）`；
  （`describe('safetyGate — 宿主逐项审批 hostApproved 放行')` :456，6 条）：
  `env=off 但宿主已审批(hostApproved=true) → 放行(不再硬拒)`、
  `hostApproved 对 capture(截屏) 同样放行`、
  `hostApproved 仍受熔断预算约束（防失控循环正交于单项同意）`、
  `hostApproved 仍受会话吊销约束（吊销后即便已审批也拒绝）`、
  `KHY_DESKTOP_HONOR_APPROVAL=off → 回退：hostApproved 不再放行(env off 即拒)`、
  `hostApproved!=true（如 undefined/假值）不放行（仅真实戳生效）`（合计 14 条）。
- `core/runtime/node/backend/tests/services/desktopControl/desktopPerception.test.js`：
  `inspect 受闸门管辖：off 下被拒，不触达感知后端`、`clickElement off → 拒绝（感知本身就被闸门挡下）`、
  `clickElement 属 actuation（高危物理操控）`。

**接入点.**
- `services/domain/desktop/desktopControl/safetyGate.js` · `authorize`（:299-576）、`_needPrompt`（:188-211）、`_downgradeRisk`（:170-178）、`_trustZoneHit`（:151-167）、`_envMode`（:30-48）、`_budget`（:50-53）、`noteActuation`（:597-602）、`OP_CLASS`（:66-96）、`OP_RISK`（:105-131）、`RISK_ORDER`（:132）、`DEFAULT_BUDGET`（:28）
- `services/domain/desktop/desktopControl/index.js` · `_guarded`（:35-46）：`safetyGate.authorize` → 执行 → `noteActuation`，是感知/操控的唯一咽喉

---

## 8. 页面遍历 —— 一维单调量的不动点迭代 + 集合差累积 + ref 白名单

**定义 8.1（滚动不动点迭代与耐心停机）.**

$$
h_{n+1}=h_n+\mathrm{round}(v_h\cdot0.9),\qquad
s_n=\mathbf 1[h_n\le h_{n-1}]\cdot(s_{n-1}+1)
$$

$$
\mathrm{stop}\iff s_n\ge\theta_s\ \lor\ n\ge N_p\ \lor\ C_n\ge C_{\max},
\qquad \theta_s=3,\ N_p=60,\ C_{\max}=2\cdot10^6
$$

**命题 010.21（停机是确定性纯函数，且优先级全序）.** `decideContinue` 的全部事实由调用方
逐轮探测后传入 ⇒ 同一探测序列必得同一停机点；且分支顺序
`max-passes → char-cap → stable` 给出**确定的优先级**（`max-passes` 优先于 `stable`），
不是评分或加权。*证明要点*：三段 `if` 依次 return，无并列。

**命题 010.22（harvest 是集合差累积，截断为吸收态）.**

$$
\mathcal K_{n+1}=\mathcal K_n\cup\{\ell\},\qquad C\leftarrow C+|\ell|+1\ (\ell=\text{trim 后整行})
$$

一旦 $\mathrm{truncated}=\top$，后续 chunk 被 `!truncated` 守卫整体忽略 ⇒ 累积的单调增长
在 $C_{\max}$ 处**戛然而止且不可恢复**（吸收态）。`mergeHarvest` 不改入参（纯函数）。

**命题 010.23（ref 白名单是正则语言 ⇒ 注入不可达）.** 合法 ref 的语言

$$
L_\text{ref}=\{\texttt{e}\}\cdot\mathbb N^{+}
$$

（`REF_RE` 的字面量为 `/^e\d+$/`，见 `ariaSnapshot.js:121`。）

`refSelector` 是全函数：$r\in L_\text{ref}\Rightarrow\texttt{[data-khy-ref="r"]}$，否则 `null`
（**绝不拼接**）。⇒ agent 可控的字符串无法进入属性选择器语法，注入红线的可达性为 0。

**命题 010.24（可操作性是三判合取）.** $\mathrm{actionable}\iff\text{attached}\wedge\text{visible}\wedge\text{enabled}$
（`decideActionable`），任一为 false 给出互斥理由串
（`not-attached`/`not-visible`/`disabled`/`ok`）。

**不变量/复杂度.** `mergeHarvest` 每 chunk $O(\text{lines})$ 查 `keys` 表，总字符 $O(C_{\max})$；
`clampMax` 只夹**上界** 5000（`Math.min(Math.round(n),5000)`），$n\le0$ 或非有限时回退默认 2000
（`ariaSnapshot.js:36-42`）——**下界并未夹住**：$0<n<0.5$ 经 `Math.round` 得 0，
返回值落在 $[1,5000]$ 之外。测试 `clampMax: 默认 2000,夹到 [1,5000]`（:123-129）
只覆盖 `undefined/0/-5/100/99999/'abc'`，未覆盖 $0<n<0.5$，**测试名本身是过强声明**
（登记 §12 G-12）；`resolveIndexTarget` 的
`anchor > index > text > selector` 是**全序优先级首次命中**，不是评分；
`_evalTimeout.resolveEvalTimeoutMs` 默认 15000、clamp $[1000,300000]$。

**测试锚点.**
- `core/runtime/node/backend/tests/services/browser/scrollPlan.test.js`：
  `first round (no prevHeight) is never stagnant`、`height grows → reset to 0`、
  `height unchanged → increment`、`height shrinks (still no growth) → increment`、
  `unreadable height → keep streak unchanged`、`continues by default`、`stops at max-passes`、
  `stops at char-cap`、`stops when stable (height not growing)`、
  `max-passes takes priority over stable`、`appends new lines, dedupes repeats`、
  `blank lines skipped and lines trimmed`、`respects maxChars and sets truncated`、
  `does not mutate the input state (pure)`、`once truncated, further chunks are ignored`、
  `priority: anchor > index > text > selector`、`no target → mode none (fail-soft)`、
  `opts override and are clamped to bounds`、`env supplies defaults when opts omit them`。
- `core/runtime/node/backend/tests/services/browser/ariaSnapshot.test.js`：
  `refSelector: 只接受 e<数字>,其余一律 null(注入防护)`、
  `decideActionable: not-attached/not-visible/disabled/ok`、
  `buildLocatorSpec: 未知 by / 空值 → null(绝不抛)`、`clampMax: 默认 2000,夹到 [1,5000]`、
  `确定性:同输入多次调用结果一致`。
- `core/runtime/node/backend/src/services/domain/desktop/browser/_evalTimeout.test.js`（与
  `core/runtime/node/backend/tests/services/browser/_evalTimeout.test.js`、
  `evalTimeout.integration.test.js`）：超时夹取与集成路径。

**接入点.**
- `services/domain/desktop/browser/scrollPlan.js` · `DEFAULTS`（:22-28）、`_clampNum/_clampInt`（:31-48）、`normalizeScrollConfig`（:67-106）、`nextStagnant`（:113-124）、`decideContinue`（:137-155）、`newHarvestState`（:157-160）、`mergeHarvest`（:172-213）、`resolveIndexTarget`（:232-265）
- `services/domain/desktop/browser/ariaSnapshot.js` · `clampMax`（:36-42）、`escapeName`（:45-50）、`formatNode`（:57-96）、`serializeAriaTree`（:102-116）、`REF_RE`（:121）、`refSelector`（:124-130）、`decideActionable`（:138-150）、`buildLocatorSpec`（:170-207）、`LOCATOR_METHODS`（:153-161）
- `services/domain/desktop/browser/_evalTimeout.js` · `resolveEvalTimeoutMs`

---

## 9. 设备应用与沙箱 —— 优先表首次命中 + 能力位格

**定义 9.1（包管理器选择）.** 平台键 $\pi$ 上的全序优先表 $\mathrm{order}[\pi]$，选择算子是
**线性扫描首次命中**：

$$
pm=\mathrm{first}\{\,p\in\mathrm{order}[\pi]:\mathrm{hasExecutable}(p.\mathrm{bin})\,\}
$$

**定义 9.2（appId 白名单语言）.**

$$
L_\text{id}=[A\text{-}Za\text{-}z0\text{-}9]\,[A\text{-}Za\text{-}z0\text{-}9.\_+@:/-]^{\,0,199\,}
$$

且**不以 `-` 开头**、无空白、无 shell 元字符。

**定义 9.3（能力位格）.** $\mathrm{CAP}=\{\texttt{IPC},\texttt{NET},\texttt{FS\_READ},\texttt{FS\_WRITE},\texttt{WINDOW},\texttt{SHM},\texttt{IRQ\_BIND}\}$，
$|\mathrm{CAP}|=7$，掩码落在布尔格 $2^\mathrm{CAP}$ 上，`capMask` 是按位或（join），
判定为**子集包含**：

$$
\mathrm{hasCapability}(m,c)\iff (m\ \&\ c)=c
$$

**命题 010.25（首次命中 ⇒ 确定性与可复现）.** `detectPackageManager` 对同一
$(\pi,\mathrm{hasExecutable})$ 返回同一 $pm$；谓词抛错被吞并视为不可用 ⇒ 探测异常
降级到下一候选而非崩溃；未列平台 → `null`（诚实降级）。

**命题 010.26（白名单 ⇒ argv 注入免疫）.** $id\in L_\text{id}\Rightarrow id$ 无空白、
无元字符、不以 `-` 开头 ⇒ 作为 `execFile` 的独立 argv 元素不可能被解析为选项标志；
`buildUninstallCommand`/`buildInstallCommand` 对 $id\notin L_\text{id}$ 返回 `null`
（**部分函数**：拒绝而非 throw）。

**命题 010.27（能力判定 = 布尔格上的子集包含，含两条已知缺陷）.** 由 9.3 直接得到。
`m1Constants.test.js` 明登两条 KNOWN-DEFECT：$c=0$ 时恒真（未登记位被当成已授予，
**fail-open**）；负数 mask 按补码视为全 1（任何位都算已授予）。⇒ 该判定在未登记位与负位上
**不满足**子集语义，须由调用方保证入域。

**不变量/复杂度.** `detectPackageManager` $O(|\mathrm{order}|)=O(3)$；`isSafeAppId` $O(|id|)$；
`classifyInstallSource` 对 `://` 的协议分流是 O(1) 正则；
Docker 上限是**静态魔数**（`-m 512m --cpus 0.5 --network none`），
`SANDBOX_TIMEOUT_MS=30000`、`MAX_OUTPUT_BYTES=1MB` 同理；
非 Docker 路径 `_executeJavaScript` 直接 `spawn('node')`（另有 `python3` / `bash -c`），
**无任何隔离**（§11 台账 G-9）。

**测试锚点.**
- `core/runtime/node/backend/tests/services/deviceApps/deviceAppsPolicy.test.js`：
  `win32 优先 winget`、`win32 无 winget 时退 choco`、`win32 仅 scoop`、`darwin → brew`、
  `linux 优先 apt(探测 apt-get)`、`linux 无 apt 退 dnf`、`linux 仅 pacman`、
  `无任何可用包管理器 → null`、`未知平台 → null`、`谓词非函数 → null(不抛)`、
  `谓词抛异常被吞 → 跳过该 bin`、`返回 argv 数组且为拷贝`、`不安全 appId → null(拒绝)`、
  `describe('isSafeAppId — 白名单')`、`describe('classifyInstallSource')`、
  `未知解析器 → []`、`空/垃圾输入不抛`。
- `core/runtime/node/backend/src/services/domain/system/wasm-sandbox/m1Constants.test.js`：
  `capability 位互不重叠，且 capMask 组合后逐位可判`、
  `多位子集判定要求每一位都在：mask=0b0011 不含 0b0101`、
  `KNOWN-DEFECT: capBit 为 0 时恒判通过——未登记的能力位被当成已授予（fail-open）`、
  `KNOWN-DEFECT: 负数 mask 视作「全 1 补码」，任何能力位都算已授予`、
  `capMask 无参得 0n，重复位幂等，非整数拒绝`、
  `表与其嵌套层都被冻结，写不进去也改不了嵌套引用`。
- `core/runtime/node/backend/src/services/domain/desktop/deviceApps/uninstallRoute.test.js`、
  `core/runtime/node/backend/tests/services/deviceApps/`（`deviceAppManager` / `deviceAppsDownloader` /
  `nativeUninstaller` / `nativeUninstallPolicy` / `nativeUninstallWiring` / `uninstallRoute`）。

**接入点.**
- `services/domain/desktop/deviceApps/deviceAppsPolicy.js` · `PACKAGE_MANAGERS`（:27-116）、`PLATFORM_PRIORITY`（:119-123）、`isSafeAppId`（:133-145）、`detectPackageManager`（:153-175）、`buildUninstallCommand`（:186-199）、`buildInstallCommand`（:202-215）、`classifyInstallSource`（:227-245）
- `services/domain/system/wasm-sandbox/m1Constants.js` · `CAP`（:33-41）、`capMask`（:98-104）、`hasCapability`（:106-110）、`toBigInt`（:8-16）、`IPC`（:64-76）、`ERRNO`（:78-89）、`negErrno`（:91-96）
- `services/sandbox/index.js` · `_executeDocker`（`-m 512m --cpus 0.5 --network none`，:100-101）、`SANDBOX_TIMEOUT_MS`（:14）、`MAX_OUTPUT_BYTES`（:15）

---

## 10. 位级零件 —— Paeth / CRC-32 / 位图字体 / 头尾折叠

**命题 010.28（Paeth 预测器是全函数）.**

$$
\mathrm{Paeth}(a,b,c)=\arg\min_{v\in\{a,b,c\}}|a+b-c-v|
$$

平局按 `pa<=pb && pa<=pc → a`，随后 `pb<=pc → b`，否则 `c` ⇒ 确定性、无歧义；
PNG 逆滤波 $x\leftarrow(x+\mathrm{Paeth})\bmod 256$ 在 $\mathbb Z/256\mathbb Z$ 上可逆
（`decodePng` 的 `& 0xff` 正是该群运算）。

**命题 010.29（CRC-32 反射多项式与 chunk 布局）.** `_crc32` 用反射多项式 $\texttt{0xEDB88320}$
（即正向 $\texttt{0x04C11DB7}$ 的位反射），表驱动、初值 $-1$、末异或 $-1$ ⇒
`_chunk(type, data)`（`setOfMarks.js:139-146`，**两个参数**：`len` 与 `crc` 都在函数内部算——
`len.writeUInt32BE(data.length)` 与 `_crc32(Buffer.concat([t, data]))`，
代码里不存在四参版本）产出的字节流

$$
\mathrm{chunk}=\text{len}_{BE4}\ \|\ \text{type}_{4}\ \|\ \text{data}\ \|\ \text{crc}_{BE4}
$$

与 PNG 规范的 chunk 布局逐字段一致；本域的自证是 `encodePng` 的产物可被 `decodePng`
完整解回（编码器/解码器互补）。

**命题 010.30（位图字体是位矩阵的按位或）.** $\texttt{FONT}:\{0..9\}\to(\{0..31\})^7$，
绘制

$$
\mathrm{pixel}(x+\mathrm{col},\,y+\mathrm{row})=1\iff \texttt{rows[row]}\ \&\ (1\ll(4-\mathrm{col}))
$$

⇒ 徽标宽度 $|\ell|\cdot(\texttt{FONT\_W}+1)+2\texttt{CHIP\_PAD\_X}$，标注密度有解析上界；
**非数字字符在绘制侧被跳过**（`_drawString` 的 `if (!rows) continue`，`setOfMarks.js:102-105`），
而标签串本身由 `_numberOf` 决定，可为空串（见定义 3.1）——"过滤"发生在绘制而非取号。

**命题 010.31（头尾折叠的隐藏数守恒）.**

$$
\mathrm{hiddenCount}=n-\mathrm{head}-\mathrm{tail},\qquad
\mathrm{folded}\iff n>\mathrm{maxLines}\ \wedge\ \mathrm{head}+\mathrm{tail}<n
$$

守卫 `head+tail >= n` 时不折（负数隐藏数不可达）。折叠是**显式记账的有损压缩**：
丢失的行数被写进折叠标记，原文由调用方保留。

**测试锚点.**
- `core/runtime/node/backend/tests/tui/foldOutputMarker.test.js`（3 条）：
  `short output (<= maxLines) is returned IN FULL, never folded`、
  `long output folds to head + CC marker + tail with an honest hidden count`、
  `the marker is exactly CC style: single "…" ellipsis + "+N" + "ctrl+o 展开"`
  —— 折叠标记形状与隐藏数守恒，正是 010.31 的判据。
- `core/runtime/node/backend/tests/services/computerUse/setOfMarks.test.js`：
  `encodePng 输出可被 decodePng 还原的 RGB 图`——010.28/010.29 的编码器-解码器互补自证
  （同一文件内还覆盖 `_chunk` 的 len/CRC 布局往返，见该文件 :36-43 的独立参考实现）。

**接入点.**
- `services/domain/desktop/computerUse/stateDetector.js` · `_paeth`（:20-32）
- `services/domain/desktop/computerUse/setOfMarks.js` · `_crc32`（:120-137）、`_chunk`（:139-146）、`encodePng`（:149-177）、`FONT`（:31-42）
- `terminal/src/cli/toolDisplayPolicy.js`（**在 `services/` 锚点根之外**，按全仓路径书写）· `foldOutput`（:960-990）、`POLICIES`（:37-633，每工具族一组 `(maxLines, foldHead, foldTail)`）

---

## 11. 与 CB-SSP 统一目标 $J$ 的关系

$J$ 沿用 [`[DESIGN-ARCH-002]`](../DESIGN-ARCH/[DESIGN-ARCH-002]%20Khyos-CB-SSP-数学建模与实现映射.md) §1：

$$
g(s,a,s')=\lambda_\text{time}\Delta t+\lambda_\text{tok}\Delta\mathrm{tok}+\lambda_{\$}\Delta_{\$}+\lambda_\text{risk}\mathrm{Risk}+\lambda_\text{irrev}\mathrm{Irrev}
$$

本域的局部度量**全部分**可归入 $J$ 的分量、约束或终势三类，无一项在 $J$ 之外：

| 本域局部度量 | 载体 | 在 $J$ 中的角色 |
|---|---|---|
| 每轮 `waitMs`(600) / `settleMs`(400) / a11y 抓取 3-4s / `ELEMENT_REFRESH_INTERVAL=3` | `computerUseAgent` / `scrollPlan.DEFAULTS` / `a11yTreeProvider` | **分量** $\lambda_t\Delta t$ |
| SoM 标注 $k\le30$ 个元素、进度摘要 cap 12、暗记 cap 24/600 字 | `MAX_SOM_MARKS` / `PROGRESS_SUMMARY_CAP` / `NOTES_CAP` / `NOTE_VALUE_MAX` | **分量** $\lambda_k\Delta\mathrm{tok}$ |
| 每轮一次 LLM 决策调用（`DEFAULT_LLM_TEMPERATURE=0.1`）、OCR 兜底、`KHY_VISION_MAX_IMAGE_BYTES` 降采样 | `computerUseAgent` / `screenshotToContentBlocks` | **分量** $\lambda_{\$}\Delta_{\$}$ |
| `OP_RISK` 五元等级、信任区域降级 $\delta$、审批 backstop 的人审中断 | `safetyGate.OP_RISK` / `_downgradeRisk` / `_needPrompt` | **分量** $\lambda_r\mathrm{Risk}$（$\lambda_\text{human}$ 同源） |
| `drag` / `fillForm` / `closeWindow`（critical）、`buildUninstallCommand`、Docker 只读挂载 | `safetyGate.OP_RISK` / `deviceAppsPolicy` / `sandbox` | **分量** $\lambda_i\mathrm{Irrev}$ |
| $N_{\max}=30$、`DEFAULT_MAX_ACTUATIONS=200`、$B=500$、`maxPasses=60`、`maxChars=2e6`、`MAX_COORD=10^5`、`clampMax` 上界 5000、`SANDBOX_TIMEOUT_MS=30000`、`MAX_OUTPUT_BYTES=1MB` | 各模块命名常量 | **约束**（可行性域，不是代价） |
| $\Phi(s_\tau)$ | **无载体** | **终势：未实现** |

**三条诚实的结论**：

1. **分量在、求和器不在。** 本域每一处都在生产 $J$ 的某个分量的**原料**（时间、token、
   风险等级、不可逆标志），但没有任何代码把这些原料加成标量 $J$ 并据以选动作。
   动作选择完全由 LLM 自述（提示词规则 + few-shot），不由 $J$ 驱动。
2. **约束是真约束。** $B=500$ 的熔断、$N_{\max}=30$ 的迭代上界、$\tau=\inf\{n:I_n\ge3\}$
   的止损都是硬可行域边界，与 CB-SSP 的 $r_T\preceq R_{\max}$ 同类；且它们**先于**
   $J$ 的任何优化发生（010.17/010.18 的顺序不变量）。
3. **$\Phi$ 缺位使 $\pi^\*$ 退化为耐心策略。** CB-SSP 要求
   $\mathrm{Verify}(s_T)=\mathrm{PASS}$；本域的 verify 只回答"画面变了没"
   （010.9-010.11 的 $(d,L)$ 检验），目标达成由 LLM 的 `finish` summary 自述，
   无独立 verifier ⇒ $\Phi$ 不可计算，$\pi^\*$ 的实际实现是
   $\pi_\text{patience}=\arg\min \tau$（最少浪费轮次），不是最小期望代价。

---

## 12. 未建模项与缺口台账

### A 档：已实现且有性质证明

| # | 性质 | 证明 | 测试 |
|---|---|---|---|
| A-1 | 归一化映射非相似、每轴舍入 ≤0.5px | 010.1 / 010.2 | `computerUseAgent.test.js` 归一化坐标四条 |
| A-2 | SoM 标注完备划分 + 假设空间有限 | 010.4 / 010.5 | `computerUseAgent.test.js` SoM 标注一条 + `setOfMarks.test.js` 四条（描边可解码 / 无 bounds 回退原图 / max 截断 / `_numberOf` 空串） |
| A-3 | 元素身份同格不变（格直径 7px）+ 多重集差分解 | 010.6 / 010.7 | `desktopPerception.test.js` normalizeAll |
| A-4 | 双度量互补的或判定 + 三值逻辑不塌缩 | 010.9-010.12 | `computerUseStuckVerify.test.js` 8 条 |
| A-5 | 止损计数绑定动作身份、只吃有证据的未生效 | 010.13 / 010.14 | `computerUseStuckVerify.test.js` 9 条 |
| A-6 | revoked 吸收态 + 每条放行路径过预算 + fail-closed 全函数 | 010.17-010.19 | `desktopControl.test.js` safetyGate 14 条 |
| A-7 | 滚动停机确定性 + 优先级全序 + harvest 截断吸收 | 010.21 / 010.22 | `scrollPlan.test.js` 19 条 |
| A-8 | ref 白名单 ⇒ 选择器注入不可达 | 010.23 | `ariaSnapshot.test.js` refSelector |
| A-9 | appId 白名单 ⇒ argv 注入免疫 | 010.26 | `deviceAppsPolicy.test.js` 不安全 appId 被拒（卸载/安装各一条 + isSafeAppId 拒绝集） |
| A-10 | 能力判定 = 布尔格子集包含（含两条 KNOWN-DEFECT） | 010.27 | `m1Constants.test.js` 6 条（§9 所列） |
| A-11 | Paeth / CRC-32 / 位图字体 / 折叠守恒 | 010.28-010.31 | `foldOutputMarker.test.js` 3 条 + `setOfMarks.test.js` 的 `encodePng→decodePng` 往返 |

### B 档：已实现但性质未证明（数学存在，标定缺失）

| # | 缺口 | 现状 | 缺什么 |
|---|---|---|---|
| G-1 | 同域两套几何 + 两套取整 | 010.1 各向异性（`Math.round`，round-half-away-from-zero）vs 010.3 相似变换（PowerShell `[int]`，round-half-to-even） | 一致性论证；逆映射；字母边栏补偿；两套取整在半整数点上可差 1px 的误差界 |
| G-2 | 标注预算无标定曲线 | $k=30$ 是魔数 | "$k$ vs 定位误差"的 ROC/标定曲线；空串标签元素（有框无号）对有效假设数的折损 |
| G-3 | 验证阈值无标定 | $\theta_d=3,\theta_L=2.0$ 纯魔数；dHash 比较次数**恰 64**（原写"≤71"已改正）；结构网格 $G$ 为 9×8/72 元、绝对网格 $H$ 为 8×8/64 元，是两张不同的网格 | 正负样本对的 ROC/PR；64 bit 碰撞概率的解析或蒙特卡洛估计；两网格分辨率不一致对 $L$ 稀释效应的影响 |
| G-4 | 多重度被丢弃 | `diffElements` 报 supp 基数而非 $\|\cdot\|_1$ 贡献 | 多重集距离与计数口径的统一 |
| G-5 | 身份量化无迟滞 | $q$ 跨格 1px 换身份；`elementKey` 注释「≤8px 位移」是过强声明（010.6 已按直径 7px / 分离度 8px 重写） | hysteresis 带；量化盒 $h$ 与误报率的核密度式灵敏度分析；$1\sim7$px 位移的跨格概率模型 |
| G-6 | 熔断只数次数不限速 | $B=500$ 无 ops/sec | 速率限流；capture 类不计数的显式代价说明 |
| G-7 | 信任区域子串匹配 + $\delta$ 定义域 | `t.includes(al)` 无词边界；$\delta$ **只定义在** $\{\text{high},\text{critical}\}$（`_downgradeRisk` :170-178），下三档恒等——原公式 $\delta(r)=\rho^{-1}(\rho(r)-1)$ 是把两条分支外推成的装饰式定义，已按定义 7.2 改正 | 词边界/归一化/编辑距离；$\delta$ 换成连续信任分 |
| G-8 | 夹取区间各自为政 | `clampMax` 只夹上界 5000（下界见 G-12）、`maxPasses[1,1000]`、`stableRounds[1,10]`、`stepRatio[0.1,1]`、`settleMs[0,30000]`、`maxChars[1000,2e7]`、`resolveEvalTimeoutMs[1000,300000]` | 统一 schema 与推导依据 |
| G-9 | 沙箱资源上限静态 | `-m 512m --cpus 0.5`、`SANDBOX_TIMEOUT_MS=30000`、`MAX_OUTPUT_BYTES=1MB` | 与任务规模挂钩的上界；非 Docker 路径 `spawn('node')` 无隔离；`length < MAX_OUTPUT_BYTES` 的字符数截断会截断多字节 UTF-8 |
| G-10 | 输出折叠与本域无因果 | `toolDisplayPolicy.foldOutput` 只落在 CLI 渲染层（DESIGN-ARCH-053）；该文件实际在 `terminal/src/cli/`，不在本域锚点根 `src/services/` 之下（§10 接入点已按全仓路径书写，`POLICIES` 起 :37 止 :633）。邻域的 `ToolLines.clip` 由 `tests/cli/tui/ink-components/toolLinesClipWidth.test.js`（9 条，全是 CJK 列宽裁切/astral emoji/前导缩进）覆盖，**与本域 010.31 无任何关系**，本文不引它作证明 | **不**作为本域数学建模依据；此处仅登记为邻域零件 |
| G-11 | 哨兵值在下游不可区分 | 010.11 已改为如实描述：`screenshotChanged` 的 `size_changed` 路径（`distance:64/lumaDiff:255/sizeChanged:true/reason`）到 `_verifyActionEffect`（:1008-1014 只读 `ok/changed/error/distance/lumaDiff`）被压成 `effective:true` + 哨兵证据，与"结构真的 64 位全反"不可区分 | 让 `_verifyActionEffect` 透传 `sizeChanged`/`reason`，或把哨兵值换成显式"不可比"标记（如 `evidence:null`） |
| G-12 | `clampMax` 下界未夹 | `Math.round(n)` 对 $0<n<0.5$ 产出 0，落在 $[1,5000]$ 之外；测试名 `clampMax: 默认 2000,夹到 [1,5000]` 未覆盖该输入 | 下界改 `Math.max(1, Math.min(...))`；测试补 $0<n<0.5$ 的边界输入 |
| G-13 | dHash 源码注释与实现相反 | 010.9 已按命题形式纠正：反色 $G\mapsto255-G$ 是递减仿射，64 位全翻（$d\approx64$，最大差异），**不是**不变式；`stateDetector.js:209` 注释「对整体亮度/反色不敏感」把反色算进不变式 | 修该注释；若要真反色鲁棒需另设计（如梯度方向对称化/差分归一化），当前没有 |
| G-14 | `_numberOf` 可返回空串 | 定义 3.1 已把 $\ell$ 的上域从 $\mathbb N^{+}$ 改为有限数字串（含空串 $\varepsilon$）：`setOfMarks.js:186-197` 双支都不命中时返回 `''`，此时 chip 宽 6 且 :236-238 不画数字，但该元素仍计 `marked` | 编号徽标与 `marked` 计数口径统一；空串元素是否该改计 `skipped`；有效假设数的折损建模 |
| G-15 | 测试归因错位（本文自查发现，非对抗复核项） | 原 §3/§10/附录把 `desktopOutputEncoding.test.js` 当作「PNG/内容块编解码往返」的证明——该文件实测 3 个 describe 全是 PowerShell `-Command`/`-File` 的 UTF-8 stdout 前导，与 PNG 无关；真正的往返证明是 `tests/services/computerUse/setOfMarks.test.js` 的 `encodePng 输出可被 decodePng 还原的 RGB 图`。已就地改锚 | 为 `screenshotToContentBlocks` 的降采样几何补一条取整模式断言；把 `desktopOutputEncoding.test.js` 的 UTF-8 前导性质补进本文或移交邻域 |

### C 档：仅是提案（**未实现，禁止当事实引用**）

| # | 提案 | 现状 |
|---|---|---|
| P-1 | 进度泛函 $\Phi(s)$：目标完成度的单调度量 | **不存在**。全仓无任何 $\Phi$ 的代码载体；目标达成由 LLM `finish` 自述 |
| P-2 | Lyapunov 式下降判据 / 收敛保证 | **不存在**。当前只有 $\tau=\inf\{n:I_n\ge3\}$ 的耐心停机（010.15） |
| P-3 | 运动模型 + 协方差 + 观测模型（卡尔曼/粒子滤波） | **不存在**。`kalman\|particle filter\|monte carlo\|bilinear\|convex hull` 在 `src` 下 0 命中 |
| P-4 | 独立 verifier（"变成预期了吗"，而非"变了没"） | **不存在**。`_verifyActionEffect` 只判 changed，且不区分尺寸哨兵（G-11） |
| P-5 | 把 $J$ 实际求和并据以选动作 | **不存在**。分量原料在生产，求和器没有 |
| P-6 | 连续信任分替代五元格 + 全格 $-1$ 降级 | **不存在**。$\delta$ 只定义在 $\{\text{high},\text{critical}\}$ 上的固定 $-1$ 档（定义 7.2） |
| P-7 | 归一化坐标的逆映射与重采样误差界 | **不存在**。只有正向 $T$ |
| P-8 | externalApps（第三方 CLI 适配器 / TOML 解析）的数学结构 | **未建模**。与本域视觉闭环无因果关系，仅作邻域记录 |

---

## 13. 零硬编码原则

本域所有阈值/权重/时间片/容量**经 env + 命名常量**进入，默认值与旧行为逐点等价：

| 常量 | 默认值 | env 旋钮 |
|---|---|---|
| `SCREEN_CHANGE_THRESHOLD_BITS/LUMA` | 3 / 2.0 | `_verifyActionEffect` 的 `thresholds` 入参（`stateDetector.screenshotChanged` 的 `opts`） |
| `MAX_SOM_MARKS` | 30 | `renderMarks` 的 `opts.max` |
| `DEFAULT_MAX_ITERATIONS/ACTUATIONS` | 30 / 200 | `run()` 入参 |
| `ELEMENT_REFRESH_INTERVAL` | 3 | 命名常量 |
| `PROGRESS_SUMMARY_CAP` / `NOTES_CAP` / `NOTE_KEY_MAX` / `NOTE_VALUE_MAX` | 12 / 24 / 60 / 600 | 命名常量 |
| `DEFAULT_BUDGET` | 500 | `KHY_DESKTOP_MAX_ACTUATIONS` |
| `KHY_DESKTOP_CONTROL` | `off` | 主授权（缺省即 fail-closed） |
| `KHY_DESKTOP_HONOR_APPROVAL` | `true` | 宿主逐项审批是否作为授权来源 |
| `KHY_COMPUTER_USE_ALLOWED_APPS` | 空 | 信任区域白名单（同时是 `_trustZoneHit` 的数据源） |
| `KHY_BROWSER_AUTOSCROLL` / `KHY_BROWSER_ARIA` | 开 | 关 → 回退单次滚到底 / 纯 innerText 转储 |
| `KHY_BROWSER_SCROLL_MAX_PASSES/SETTLE_MS/MAX_CHARS` | 60 / 400 / 2e6 | env 默认，再经 `_clampInt/_clampNum` |
| `KHY_VISION_FEEDBACK` / `KHY_VISION_MAX_IMAGE_BYTES` | 1 / 524288 | 视觉反馈开关 / 降采样软阈值 |
| `KHY_SCREENSHOT_DIR` | `%TEMP%/khy-desktop/captures` | 截图托管目录 |
| `KHY_SANDBOX_TIMEOUT_MS` / `KHY_SANDBOX_MAX_OUTPUT` | 30000 / 1048576 | 沙箱超时 / 输出上限 |
| `KHY_COMPUTER_USE_JOURNAL` / `KHY_COMPUTER_USE_EXPERIENCE` | 写 / 开 | 轨迹日志 / 经验记忆开关 |

**两条单一真源纪律（当前被违反，登记不改）**：
(1) `SCREEN_CHANGE_THRESHOLD_BITS/LUMA` 在 `computerUseAgent.js:49-50` 与
`stateDetector.screenshotChanged` 的默认参数 `:322-323` **各写一份**，改一处不改另一处会静默不一致；
(2) IoU 去重阈值 `0.85` 是 `elementModel._isDuplicate` 内的字面量，无命名常量、无 env、无测试边界覆盖。

---

## 附：测试即证明索引

| 命题 | 测试文件 | 关键断言 |
|---|---|---|
| 010.1/010.2 几何与舍入 | `tests/services/computerUse/computerUseAgent.test.js` | normalized→像素、缺尺寸→null、完整循环落点 |
| 010.3 相似变换 + 银行家舍入 | `tests/services/desktopControl/screenshotToContentBlocks.test.js` | 仅覆盖受管目录路径校验 4 条；**降采样几何与取整模式无专用断言**（见 G-1） |
| 010.4/010.5 SoM 划分 | `tests/services/computerUse/computerUseAgent.test.js` + `tests/services/computerUse/setOfMarks.test.js` | 有 bounds 元素被标注并喂模型；无 bounds 跳过且全无时回退原图；max 截断；`_numberOf({})===''` |
| 010.6/010.7 round 分箱与多重集差 | `tests/services/computerUse/computerUseAgent.test.js` + `desktopPerception.test.js` | 元素集合变化被识别；无基线→null；normalizeAll 去重 |
| 010.9-010.12 复合检验与三值 | `src/.../computerUse/computerUseStuckVerify.test.js` | 同内容→false；变化→true 带证据；四类 null 不退化为 false；外部结果优先 |
| 010.13/010.14 停机记账 | `src/.../computerUse/computerUseStuckVerify.test.js` | 提示在 2 止损在 3；生效清零；wait/解析失败/执行失败不进账 |
| 010.16-010.20 安全格与吸收态 | `tests/services/desktopControl/desktopControl.test.js` | off 全拒；预算耗尽吊销；ask/strict backstop 次数；未知动作保守；hostApproved 仍受预算/吊销约束 |
| 010.21/010.22 滚动停机 | `tests/services/browser/scrollPlan.test.js` | 首轮不停滞；收缩仍递增；max-passes 优先；截断吸收；纯函数 |
| 010.23/010.24 ref 与可操作性 | `tests/services/browser/ariaSnapshot.test.js` | 非法 ref→null；三判合取；未知 by→null |
| 010.25/010.26 优先表与白名单 | `tests/services/deviceApps/deviceAppsPolicy.test.js` | 平台优先级；谓词抛错被吞；不安全 appId→null |
| 010.27 能力位格 | `src/.../wasm-sandbox/m1Constants.test.js` | 位不重叠；多位子集；两条 KNOWN-DEFECT |
| 010.28-010.31 位级零件 | `tests/tui/foldOutputMarker.test.js`（3 条）+ `tests/services/computerUse/setOfMarks.test.js` | 折叠隐藏数守恒；`encodePng→decodePng` 往返 |
