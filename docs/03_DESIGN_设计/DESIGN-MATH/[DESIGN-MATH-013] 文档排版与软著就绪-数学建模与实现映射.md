<!-- IMPL-STATUS: done -->
<!-- 文档分类: DESIGN-MATH-013 | 阶段: 设计 -->
# 文档排版与软著就绪（typeset-ip）数学建模与实现映射

> 本文讲「系统现在是什么数学对象、每个构件满足什么性质、哪条测试证明哪条性质、性质对应哪段代码」，
> 不讲动机、不复述背景。代码锚点根目录为 `core/runtime/node/backend/src/`（记作 `services/` = `core/runtime/node/backend/src/services/`）
> 与仓库根 `core/scripts/`。所有命题编号形如 `013.x`；所有 LaTeX 量均在代码中有唯一具名载体，指不出载体的量一律进
> §12 缺口台账，不进公式。
>
> **本轮（对抗复核）修订说明**：本文初版有 11 条缺陷被复核抓出，逐条处置登记在 §12「R 档」表，每条只有
> **改正**或**移库**两种结局，不许静默消失。凡本文出现 $\bot$（未定义值）、凡本文把某量称作「只读诊断」或
> 「借来的记号」，均对应 R 档中的一条。

---

## 0. 一页纸总览

本域是**两层耦合的形式对象**：第一层是**带类型树文法 + 度量赋值的编译问题**，第二层是**带排除约束的装箱可行性问题**。两层共享同一条信条——内容与样式分离。

$$
\boxed{\;
\begin{aligned}
&\text{(P1 编译可行性)}\quad \exists\,\tau:\;\Theta\big(\rho(d,\tau)\big)=1,\qquad
d\in\mathcal{L},\quad \mathrm{scan}\Big(\mathrm{Text}(d)\setminus\mathrm{Text}(d)_{\mathrm{code}}\Big)=\varnothing \\[4pt]
&\text{(P2 装箱可行性)}\quad \exists\,\mathcal{S}\subseteq\mathcal{U}:\;
N(\mathcal{S})\in[1644,1649]\;\wedge\;\mathrm{excl}(\mathcal{S})=0
\end{aligned}\;}
$$

两处相对初版的修正（对应 §12 R-1/R-7）：

- P1 的 $\Theta$ 是**两个可修补不变式** $\mathrm{I}_1\wedge\mathrm{I}_2$ 的合取，前置条件 $\tau.\texttt{page.size}=\texttt{A4}$；第三个写后校验量 $\mathrm{I}_3$ 是**只读诊断**，不进 P1 的门条件（§5.2）。
- P2 原写作 $\mathrm{excl}(\mathcal{S})=0\wedge\mathrm{cov}(\mathcal{S})=\top$ 且复用 $\mathcal{F}$ 表示候选文件全集。$\mathcal{F}$ 在 §1 已定为禁格式码正则语言（一符二义），候选文件全集改记 $\mathcal{U}$；$\mathrm{cov}$ 无任何代码载体，已整体移入 §12 D 档，不参与合取。

**本域没有最小化的目标函数。** P1/P2 都是带约束的可行性问题；`_verify_and_patch` 的修补算子 $\mathcal{P}$ 把 P1 从「判定」升级为「求修复」，但仍不以任何代价最小化为目标（详见 §12 关于 Knuth-Plass 的缺口）。数学灵魂不在断行优化，而在「一个度量单位制 + 一组可证不变式 + 一个宽度仅 6 的整数可行窗口 + 一个可数的未满足项数 $u$」。

| 构件 | 数学对象 | 核心性质 | 模块 | 测试 |
|---|---|---|---|---|
| 块文法 | 封闭类型集 $\mathcal{L}$（9 类） | 内容/样式分离由 $\mathcal{F}^c$ 判定器强制 | `services/domain/structured/typeset/contentSchema.js` | `contentSchema.test.js`（25 例） |
| Markdown 解析 | 确定性全函数 $\mathrm{parse}:\mathrm{Md}\to\mathcal{L}$ | 换页来源封闭性 | `.../typeset/markdownToAst.js` | `markdownToAst.test.js`（27 例） |
| 样式模板 | 度量赋值 $\tau$（AST→度量向量） | 基线完备性（键面不减） | `.../typeset/styleTemplates.js` | `styleTemplates.test.js`（19 例） |
| 渲染器 | 单位制 EMU 下的同态 $\rho$ + 谓词 $\Theta$ + 修补 $\mathcal{P}$ | 两条可修补不变式 + 一条只读诊断；限定修补闭合性 | `services/docTypeset.py` | `tests/tools/renderDocument.test.js`（10 例） |
| 反解器 | $\rho^{-1}$ 的只读实现 | 度量互逆；有界性 | `services/docInspect.py` | 无专测（见 §12） |
| 强调层 | 离散映射 $\delta,\beta$ + env 三值语义 | 门控关闭 ⇒ 零字节差 | `.../typeset/textEmphasisPolicy.js` | `textEmphasisPolicy.test.js`（20 例） |
| 软著排版 | 折行算子 + 装箱可行窗口 | 窄窗口 ⇒ 页数 30 且末页 ≥50 | `core/scripts/copyright/build-materials.js` | **无 JS 测试**（§12 B 档） |
| 软著守卫 | 排除约束 + 五处一致 | 排除命中 = 0；名称单一真源 | `core/scripts/ci/check-copyright-readiness.js` | 无（S1 恒 exit 0） |
| 上游学习 | 加权线性序 + 有界遍历预算 | 全预序；**预算门开时**遍历必终止 | `services/upstreamStudyCatalog.js` | `services/domain/data/upstreamStudy/index.test.js`（13 例） |
| 安全名派生 | 向安全字母表的投影 $\sigma$ | 全函数；输出恒无分隔符 | `services/domain/quality/artifact/artifactPlan.js` | `artifactPlan.test.js`（18 例） |

**统一性论断.** 两层都**不做加性代价最小化**。它们各自把局部度量钳成常数或 0，再把「是否达标」折进同一个取非负整数的标量 $u=\lvert\texttt{problems}\rvert$（§11）：编译层的字节/时间预算（`MAX_CONTENT_SIZE` / `IDLE_TIMEOUT_MS` / PDF `timeout: 180000`）是**超限即失败**的封顶器；软著层的排除约束（`EXCLUDE_DIRS`/`EXCLUDE_FILE`）把第三方命中压到 0；upstreamStudy 的「只忠告不合并」把写盘恒置 0（**仅由头注释声明，无任何测试钉住**，见 §12 B13）。数学灵魂不在目标函数，而在上面那句「一个单位制 + 一组不变式 + 一个宽 6 的窗口 + 一个可数的 $u$」。

---

## 1. 状态空间与符号总表

| 符号 | 含义 | 落地载体（代码真实名字） |
|---|---|---|
| $\mathcal{L}$ | 封闭块类型集，$\lvert\mathcal{L}\rvert=9$ | `contentSchema.js :: BLOCK_TYPES` |
| $n_{\max}$ | 文档块数上限 $20000$ | `contentSchema.js :: MAX_BLOCKS` |
| $\ell_{\max}$ | 标题级别上限 $6$ | `contentSchema.js :: MAX_HEADING_LEVEL` |
| $\mathcal{F}$ | 禁格式码正则语言（5 族）——**不是文件全集** | `contentSchema.js :: FORMAT_CODE_PATTERNS` |
| $\mathrm{scan}(t)$ | 文本 $t$ 的禁码扫描，返 `{clean,label,match}` | `contentSchema.js :: scanFormatCodes` |
| $\Pi$ | 换页哨兵正则（默认 2 个） | `markdownToAst.js :: PAGEBREAK_SENTINELS` |
| $\tau$ | 样式模板解析（AST→度量向量） | `styleTemplates.js :: resolveTemplate` / `_deepMerge` |
| $\rho$ | 渲染同态 $(d,\tau)\mapsto\mathrm{docx}$ | `docTypeset.py :: _render_document` / `_set_page` |
| $\Theta$ | **可修补**不变式合取 $\mathrm{I}_1\wedge\mathrm{I}_2$（值域 $\{0,1\}$） | `docTypeset.py :: _verify_and_patch` |
| $\hat\Theta$ | 全量写后诊断 $\Theta\wedge\mathrm{I}_3$（值域 $\{0,1,\bot\}$） | 同上 |
| $\mathrm{I}_3$ | H1 字号 spot check，**只读**、$\mathcal{P}$ 不触碰 | `docTypeset.py:468-481` |
| $\mathrm{runs}_{\mathrm{body}}$ | 校验侧 run 作用域（body 段落，**不含表格/页眉页脚**） | `docTypeset.py:445-446` |
| $\mathrm{seen}(b)$ | $b$ 之前已渲染过 title 或任一非 pagebreak 块 | `docTypeset.py:393/:401/:406` |
| $\mathcal{P}$ | 就地修补算子（绝不退回模型） | `docTypeset.py :: _verify_and_patch` 内 XML 补丁 |
| $E_{\mathrm{mm}}$ | 单位制：$1\,\mathrm{mm}=36000$ EMU | `docTypeset.py :: A4_WIDTH_EMU = 210*36000` 等 |
| $\varepsilon$ | A4 校验容差 $36000$ EMU（=1 mm） | `docTypeset.py :: EMU_TOLERANCE` |
| $w(c)$ | 字符显示列宽 $w\in\{1,2\}$ | `build-materials.js :: displayWidth` |
| $C$ | 折行列宽 $90$ | `build-materials.js :: WRAP_COLS` |
| $N(\mathcal{S})$ | 选材折行后总行数（判据用 `allLines.length`，产出用 $N'=\min(N,N_{\max})$） | `build-materials.js :: allLines.length / body.length` |
| $L$ | 每页行数 $55$ | `build-materials.js :: LINES_PER_PAGE` |
| $P$ | 目标页数 $30$ | `build-materials.js :: TARGET_PAGES` |
| $m$ | 末页行数下限 $50$（官方硬指标） | `build-materials.js :: MIN_LINES_PER_PAGE` |
| $\mathcal{U}$ | 候选源码文件全集（三段清单） | `docs/10_规范/registry/COPYRIGHT-MATERIALS.json` |
| $u$ | 一次运行的未满足硬指标数 $=\lvert\texttt{problems}\rvert$ | `build-materials.js:580`；`check-copyright-readiness.js:117/:119` |
| $q(e,d)$ | 上游学习价值分 | `upstreamStudyCatalog.js :: scoreEssence` |
| $B$ | 桶基础分表 | `upstreamStudyCatalog.js :: BUCKET_BASE` |
| $\mathbb{1}_{\mathrm{walk}}$ | 遍历预算总开关（默认开） | `_walkBudget.js :: isWalkBudgetEnabled` |
| $T_{\mathrm{bud}}$ | 遍历墙钟预算（默认 8000 ms，clamp $[250,600000]$） | `_walkBudget.js :: createWalkDeadline` / `resolveWalkBudgetMs` |
| $N_{\mathrm{ent}}$ | 基线遍历条目硬上限 $200000$ | `upstreamStudy/index.js :: MAX_BASELINE_ENTRIES` |
| $\mathbb{1}_{\mathrm{on}},\mathbb{1}_{\mathrm{off}}$ | env 默认开 / 默认关两套三值语义 | `textEmphasisPolicy.js :: _truthyDefaultOn / _truthyDefaultOff` |
| $\delta,\beta$ | 标题层级离散映射 | `textEmphasisPolicy.js :: headingDescriptor / bigHeadingPrefix` |
| $\sigma$ | 安全名投影 | `artifactPlan.js :: deriveSafeName` |
| $g,\Phi,\lambda_{\ast},\kappa,s_T,T,\mathrm{Verify}$ | CB-SSP 记号——**本域无载体，禁止当事实引用** | 见 §12 D 档（无代码真名可填） |

---

## 2. 封闭块文法 $\mathcal{L}$ 与禁格式码语言 $\mathcal{F}$（内容/样式分离的形式化）

**定义.** 文档 $d=(\text{title},\text{meta},\text{blocks})$，$\text{blocks}=[b_1,\dots,b_n]$，$b_i\in\mathcal{L}$，
$n\le n_{\max}$；$\mathcal{L}=\{\texttt{heading},\texttt{paragraph},\texttt{list},\texttt{table},\texttt{quote},\texttt{code},\texttt{pagebreak},\texttt{figure},\texttt{reference}\}$。
文本投影 $\mathrm{Text}(d)$ 取 title 与各块的 `text`/`runs[].text`/`items`/`entries`/`caption`/`header`/`rows` 中所有字符串；
$\mathrm{Text}(d)_{\mathrm{code}}$ 为 `code` 块正文。判定器：

$$
\mathrm{Accept}(d)\iff \bigwedge_i \mathrm{validateBlock}(b_i,i)=\mathrm{valid}\;\wedge\;\forall t\in \mathrm{Text}(d)\setminus\mathrm{Text}(d)_{\mathrm{code}}:\;\mathrm{scan}(t)=\mathrm{clean}
$$

**命题 013.1（carve-out 正确性）.** `code` 块正文豁免禁码扫描，不破坏内容/样式分离。
*证明要点*：`_render_code` 把 `code.text` 逐字送入等宽样式，全链路上不存在把该文本解释为格式控制字的通道；
故 $\mathcal{F}$ 在 `code` 上的补集判定被跳过，而该子语言本就不可触达格式层。∎

**命题 013.2（级别封闭性）.** $\mathrm{Accept}(d)=\mathrm{valid}\Rightarrow \forall\,\texttt{heading}\in d:\ \ell\in\mathbb{Z}\cap[1,6]$。
*证明要点*：`validateBlock` 的 heading 分支以 `Number.isInteger(level) && 1<=level<=MAX_HEADING_LEVEL` 为前置，否则首违即返。∎

**不变量 / 复杂度.** 扫描是**线性**的：$O(\sum_i \lvert t_i\rvert \times \lvert\mathcal{F}\rvert)$，$\lvert\mathcal{F}\rvert=5$ 为常量
（`FORMAT_CODE_PATTERNS` 的 5 个 label：`LaTeX command` / `LaTeX macro` / `HTML/XML tag` / `inline CSS` / `RTF control word`，`contentSchema.js:44-66`）；
判定**首违即返**（`validateBlock` 第一条 `_err` 即中断），故最坏一次全扫、平均提前退出。
`DOCUMENT_JSON_SCHEMA` 自述 advisory，权威判据是 `validateDocument`（JSON Schema 的 `enum` 与 `BLOCK_TYPES` 逐项相等，见测试第一条）。

**测试锚点.**
- `core/runtime/node/backend/src/services/domain/structured/typeset/contentSchema.test.js`
  - `'九种块型，且 JSON Schema 的 enum 与真源逐项相等'` → 证明 $\lvert\mathcal{L}\rvert=9$ 与 schema 同源；
  - `'heading：level 必须是 1..6 的整数，text 非空'` → 命题 013.2；
  - `'LaTeX 排版/分页命令'` / `'裸宏（\word{）即便不在命令清单里也拦'` / `'HTML / XML（含 WordprocessingML 的 w: 前缀）'` / `'行内 CSS 与 RTF 控制字'` → $\mathcal{F}$ 的 5 族逐族在场；
  - `'不误伤普通正文：不等式、英文单词里的 end/bf、空串与非字符串'` → 精度（不等式 `a < b` 不误判）；
  - `'code 正文里的反斜杠与标签放行（逐字进等宽，永不被解释）'` → 命题 013.1；
  - `'块数上限 20000'` → $n_{\max}$；
  - `'meta 夹带 LaTeX 与 HTML，validateDocument 仍判 valid'`、`'块上的任意未知字段不影响 valid'` → **KNOWN-DEFECT 钉住**（见 §12）。

**接入点.** `services/domain/structured/typeset/contentSchema.js`：`BLOCK_TYPES`(:23) / `MAX_BLOCKS`(:36) /
`FORMAT_CODE_PATTERNS`(:44) / `scanFormatCodes`(:73) / `validateBlock`(:148) / `validateDocument`(:267)；
`src/tools/renderDocument.js:87` 调 `validateDocument(ast)` 于任何渲染之前。

---

## 3. Markdown→AST 的确定性子集与换页来源封闭性

**定义.** $\mathrm{parse}:\mathrm{Md}\to\mathcal{L}$ 为纯函数（零 IO、无模型在环）。输出 docx 中的分页只有两个来源——
结构化 `pagebreak` 块（仅由哨兵行产生）与模板布尔 `pagination.pageBreakBeforeHeading1` 施加的段落属性：

$$
\mathrm{PB}_{\text{块}}\subseteq \Pi
$$

$\Pi=\texttt{PAGEBREAK\_SENTINELS}$，默认两个形态（`markdownToAst.js:19`）。正则原文置于代码块、数学模式只放语言名
——这是 `[DESIGN-MATH-006]` T4-11 立下的处置纪律（`\s`/`\b` 等进数学模式会打断 KaTeX 渲染）：

```js
const PAGEBREAK_SENTINELS = [/^\s*\[\[\s*newpage\s*\]\]\s*$/i, /^\s*<<<\s*pagebreak\s*>>>\s*$/i];
```

**段级分页.** 真正的条件是 `_render_heading` 收到的 `is_first_content`，而它等于 `not seen_content`
（`docTypeset.py:400`）。`seen_content` 的初值是 `bool(title)`（:393），在每个**非 pagebreak** 块渲染后被置真
（:401、:406）；`pagebreak` 块走 `continue`（:396-398），**不**置 `seen_content`。故：

$$
\mathrm{PB}_{\text{段}}=\{b\in d:\ \tau.\texttt{pagination.pageBreakBeforeHeading1}\wedge b=\texttt{heading}\wedge \ell(b)=1\wedge\neg\mathrm{seen}(b)\}
$$

其中 $\mathrm{seen}(b)$ 读作「$b$ 之前已渲染过 title 或任一非 pagebreak 块」。

**修正记录（对应 §12 R-8）.** 初版写作 $b\ne b_1$ 并解释为「文档第一个内容块前不插分页」，与实现在**两个方向**上都不等价：

- 带 title 时 $b=b_1$ 也插分页（`seen_content` 初值已为真 ⇒ `is_first_content=False`，:222-223），$b\ne b_1$ **漏计**；
- 前邻是 `pagebreak` 块时，紧随的首个 heading 的 `seen_content` 仍为假 ⇒ **不**插分页，$b\ne b_1$ **多计**。

**命题 013.3（换页来源封闭性）.** 空白（空行、连续空行、水平线、换页符）**不**产生 `pagebreak`。
*证明要点*：`markdownToAst.js:215-219` 显式忽略水平分隔线（注释 `NOT a page break; pagination is template-driven`），
:222-226 空行只结束当前段落；`parseInlineRuns` 只把 `**`/`*`/`` ` `` 折成语义 run 标志，不产生块级分页。∎

**不变量 / 复杂度.** 确定性：同一 Markdown 串恒得同一 AST（测试 `'CRLF / CR 一律先归一成 LF，块面不受换行符影响'` 钉住行尾归一，消掉一个不确定性源）。
单遍扫描，$O(\lvert\text{输入}\rvert)$；围栏不闭合仍出块（不抛、不丢正文）。

**测试锚点.** `core/runtime/node/backend/src/services/domain/structured/typeset/markdownToAst.test.js`
- `'水平分隔线被丢弃，不是块也不是分页'`、`'防呆：空行与连续空行都不产生分页'` → 命题 013.3；
- `'[[newpage]] 与 <<<pagebreak>>> 都识别，空白/大小写宽容'`、`'opts.pagebreakSentinels 可整体替换哨兵集'` → $\Pi$ 可配置且默认两形态；
- `'加粗 / 斜体映射成 run 标志，纯文本段坍缩成单一 text'` → 强调是语义标志而非格式码；
- `'一份覆盖全部块型的 Markdown，解析结果 validateDocument 全绿'` → $\mathrm{parse}$ 的像 $\subseteq\mathcal{L}$（与 §2 复合后仍 $\mathrm{Accept}$）；
- `'| - | - | 形态的表格静默降级'` → **KNOWN-DEFECT 钉住**（`_isTableSep` 要求 `-{2,}`）。

**接入点.** `services/domain/structured/typeset/markdownToAst.js`：`PAGEBREAK_SENTINELS`(:19) / `parseInlineRuns`(:22) /
`_isTableSep`(:87) / `markdownToAst`(:108)；样式侧的 `pagination.pageBreakBeforeHeading1` 在
`src/templates/docstyles/default.json:32-33`（默认 `false`），由 `docTypeset.py :: _render_heading`（:222-223）消费。

---

## 4. 样式模板：度量赋值 $\tau$ 与两段式深合并

**定义.** 度量向量 $m(b)=\big(\mathrm{size}_{\mathrm{pt}},\mathrm{lineSpacing},\mathrm{lineSpacingRule},\mathrm{firstLineIndentChars},\mathrm{align},\mathrm{pageBreakBefore},\mathrm{ascii},\mathrm{eastAsia}\big)$ 由模板给出。$\tau$ 为两段式：

$$
\tau(\mathrm{spec},\mathrm{over})=\begin{cases}
\Gamma(\mathrm{spec},\mathrm{over}), & \mathrm{source}=\texttt{builtin:default}\\[2pt]
\Gamma\big(\Gamma(\tau_{\mathrm{default}},\mathrm{spec}),\mathrm{over}\big), & \text{否则}
\end{cases}
\qquad
\Gamma=\texttt{\_deepMerge}
$$

**修正记录（对应 §12 R-6）.** 初版第一分支写作裸 $\mathrm{spec}$，漏掉 $\Gamma(\mathrm{spec},\mathrm{over})$ 这一层。
`styleTemplates.js:133-137` 的原文是：

```js
const merged =
  source === `builtin:${DEFAULT_TEMPLATE}`
    ? base
    : _deepMerge(builtins[DEFAULT_TEMPLATE] || {}, base);
const finalTemplate = overrides ? _deepMerge(merged, overrides) : merged;
```

即 `builtin:default` 分支同样施加 `overrides`；且 `_deepMerge` 以 `{...base}` 起步（:84）**返回新对象**，不动模块级缓存
（缓存污染是 `over` 缺省时 `finalTemplate === merged === base` 这一支，属 KNOWN-DEFECT #1，与本分支不是同一件事）。

**命题 013.4（基线完备性）.**
$$
\mathrm{source}\ne\texttt{builtin:default}\Rightarrow \mathrm{dom}\big(\tau(\mathrm{spec})\big)\supseteq \mathrm{dom}(\tau_{\mathrm{default}})
$$
即任何非 default 模板都铺在 default 基线上，每个 font key 与页面参数必然在场。
*证明要点*：`_deepMerge` 以 `{...base}` 起步（:84），只对 `over` 的键逐个赋值或递归，从不 `delete`；
故 base 的键集是结果的键集的子集。∎

**不变量 / 复杂度.** 合并深度 $O(\lvert\mathrm{over}\rvert)$，浅合并即返回，无环风险（输入是 JSON 树）。模板是**纯数据**：`src/templates/docstyles/{default,gbt7714,ieee}.json` 三个文件，`_loadBuiltins` 一次读入后模块级缓存。

**测试锚点.** `core/runtime/node/backend/src/services/domain/structured/typeset/styleTemplates.test.js`
- `'内置名 → 该模板的身份字段生效，其余键仍来自基线'`、`'内联对象 → source:inline，同样铺在 default 基线上（只写一个键也完整）'`、`'绝对路径 spec → source:file:<原样路径>，取文件身份字段'` → 命题 013.4 的三种 spec 形态；
- `'TEMPLATE_DIR 指向真实存在的模板目录（相对深度 4 级，搬文件必须同步）'` → `TEMPLATE_DIR` 深度契约；
- `'数组整体替换，不逐元素合并'`、`'嵌套对象逐层合并，base 不被改写'`、`'overrides 改不动 source'` → $\Gamma$ 的结合语义；
- `'resolveTemplate("constructor") 不报错，template 是个函数'`、`'resolveTemplate("__proto__") 静默退回 default 内容'`、`'builtin:default 交出的是模块级缓存对象本体，改它即污染全进程后续解析'`、`'基线里不存在的键，overrides 的子对象按引用进结果（调用方后续改写会穿透）'` → **四条 KNOWN-DEFECT 由测试钉住**（`khy.module.json :: knownDefectsPinned` 共 9 条）。

**接入点.** `services/domain/structured/typeset/styleTemplates.js`：`TEMPLATE_DIR`(:28) / `DEFAULT_TEMPLATE`(:29) /
`_loadBuiltins`(:34) / `_deepMerge`(:72) / `resolveTemplate`(:97)；`services/typeset/index.js` 为 re-export 壳（flat spread + 文件基名双形态，见其头注释）。

---

## 5. 单位制 EMU 下的渲染同态 $\rho$ 与写后不变式

### 5.1 单位制与度量恒等式

**定义.** 唯一定义的单位制（EMU）与页面度量：

$$
1\,\mathrm{mm}=36000\ \mathrm{EMU},\qquad
\mathrm{A4}_W=210\times36000,\quad \mathrm{A4}_H=297\times36000,\quad \varepsilon=36000\ \mathrm{EMU}\;(=1\,\mathrm{mm})
$$

CJK 字宽 $\approx$ 字身 em，故「$c$ 字符」缩进折成 Pt：

$$
\mathrm{firstLineIndent}=\mathrm{Pt}(s\cdot c),\qquad
\mathrm{leftIndent}=\mathrm{Pt}(s\cdot c),\qquad
\mathrm{hanging}:\ \mathrm{left}=+\mathrm{Pt}(s\cdot c),\ \mathrm{first}=-\mathrm{Pt}(s\cdot c)
$$

其中 $s$ 为该段落字体 `size`（`_fonts(template)` 取，缺省 12）。

### 5.2 三条写后校验量与修补闭合性（限定版）

**定义（值域先行）.** 三个写后校验量**不是**布尔合取——`docTypeset.py:420` 的初值字典与 :481 的三值分支决定了它们的值域：

$$
\mathrm{I}_1,\mathrm{I}_3\in\{1,0,\bot\},\qquad \mathrm{I}_2\in\{1,0\}
$$

- $\mathrm{I}_1$（页面尺寸）：`want_a4` 为假（模板 `page.size` 非 `A4`）时实现只写 `report["pageSizeA4"]=None`（:437）——那是 $\bot$（未定义），**不是** `false`；
- $\mathrm{I}_2$（body run 的 eastAsia）：:464 是 `(missing == 0)`，二值；
- $\mathrm{I}_3$（H1 字号 spot check）：:481 是 `bool(checked) if checked is not None else None`——没有任何 run 落在容差内时 $\bot$。

由这三个分量定义两个谓词（$\bot$ 按克林三值逻辑向上传播）：

$$
\Theta \triangleq \mathrm{I}_1\wedge\mathrm{I}_2\quad\text{（可修补不变式；前置条件 }\tau.\texttt{page.size}=\texttt{A4}\text{）}
$$

$$
\hat\Theta \triangleq \Theta\wedge\mathrm{I}_3\quad\text{（全量写后诊断，值域 }\{0,1,\bot\}\text{）}
$$

$\mathrm{I}_2$ 与 $\mathrm{I}_3$ 的量词范围必须与实现逐字对齐，否则纯表格文档下会空真：

$$
\mathrm{runs}_{\mathrm{body}}(x)=\bigcup_{p\in x.\mathrm{paragraphs}}\mathrm{runs}(p)
$$

$$
\begin{aligned}
\mathrm{I}_1&:\ \big\lvert \mathrm{sec}.w-\mathrm{A4}_W\big\rvert\le\varepsilon\ \wedge\ \big\lvert \mathrm{sec}.h-\mathrm{A4}_H\big\rvert\le\varepsilon\\
\mathrm{I}_2&:\ \forall\,r\in\mathrm{runs}_{\mathrm{body}}(x):\ r.\texttt{w:rFonts}/@\texttt{w:eastAsia}\ne\varnothing\\
\mathrm{I}_3&:\ \exists\,r\in\mathrm{runs}_{\mathrm{body}}(x):\ \Big\lvert \mathrm{int}(r.\mathrm{font.size})-\mathrm{int}\big(\mathrm{Pt}(\texttt{want\_h1})\big)\Big\rvert\le \mathrm{int}\big(\mathrm{Pt}(2)\big)
\end{aligned}
$$

> `doc.paragraphs` 不含表格内段落（`_render_table` 把 run 放进 `cell.paragraphs[0]`，:311-312），故
> $\mathrm{runs}_{\mathrm{body}}$ 系统性漏掉表格单元格 run 与页眉页脚 run；纯表格文档下 $\mathrm{runs}_{\mathrm{body}}=\varnothing$，
> $\mathrm{I}_2$ **空真**。该作用域缺口登记为 §12 B12，不冒充「全覆盖」。

**命题 013.5（修补闭合性，限定版）.** 设 $x=\rho(d,\tau)$ 且 $\tau.\texttt{page.size}=\texttt{A4}$，则

$$
\Theta\big(\mathcal{P}(x)\big)=1
$$

*证明要点*：`_verify_and_patch` 重新 `Document(output_path)` 读回已存盘件（:421）。$\mathrm{I}_1$ 侧：`want_a4` 为真时无论原值如何都覆写 `sec.page_width/page_height`（:431-432）并置 `patched`（:434）。$\mathrm{I}_2$ 侧：对 $\mathrm{runs}_{\mathrm{body}}$ 全量遍历，凡 `w:rFonts` 缺失或缺 `@w:eastAsia` 者经 `get_or_add_rPr()` + `OxmlElement("w:rFonts")` 就地补 `@w:eastAsia`，缺 `@w:ascii` 时同补 `ascii/hAnsi`（:452-461），每补一个 `missing += 1` 且 `patched = True`（:462-463）。故退出循环时所有不合规 run 均被改写，$\mathrm{I}_2$ 的后像为真。`patched` 为真即 `doc.save(output_path)`（:483-484）。全部为 XML 层补丁；渲染侧的失败模式是「修好」而非「问模型」。∎

**命题 013.16（$\mathrm{I}_3$ 是只读诊断，$\mathcal{P}$ 对它恒等）.**

$$
\forall x:\ \mathrm{I}_3\big(\mathcal{P}(x)\big)=\mathrm{I}_3(x)
$$

*证明要点*：`patched` 在整个函数内**只有两处**置位——:434（`page_size->A4`，即 $\mathrm{I}_1$）与 :463（`eastAsia_runs`，即 $\mathrm{I}_2$）。第三段（:468-481）只读 `run.font.size` 做 spot check，既无 `report["patched"].append` 也无任何写侧调用，循环结束后直接落到 `if patched:`。∎

**反例（$\mathrm{I}_3$ 可被造到 $\bot$，而 $\mathcal{P}$ 一个字节都不动）.** 取 default 模板，`want_h1` = `heading1.size` = 16pt（`default.json:21`），容差 `int(Pt(2))` = 2pt。一份只含 H2（14pt，:22）/H3（12pt，:23）标题、或只含正文（`default` 12pt，:19）的文档，其 $\mathrm{runs}_{\mathrm{body}}$ 中每个 run 的 `font.size` 都离 16pt 超过 2pt ⇒ `checked` 停留 `None`（:473）⇒ `report["headingSizeOk"]=None`（:481）⇒ $\mathrm{I}_3=\bot$，而 $\mathcal{P}$ 不改写任何字号。**故初版命题「$\Theta\ne1\Rightarrow\Theta(\mathcal{P}(x))=1$」为假**：三条合取项中 $\mathrm{I}_3$ 从未被 $\mathcal{P}$ 触及。本版把它从修补闭合性中拆出，降级为只读诊断。

**命题 013.17（$\mathrm{I}_1$ 的 `want_a4` 门）.**

$$
\tau.\texttt{page.size}\ne\texttt{A4}\ \Longrightarrow\ \mathrm{I}_1=\bot\ \wedge\ \mathcal{P}\text{ 不触碰页面尺寸}
$$

*证明要点*：`_set_page` 显式支持 `LETTER`（:159-161，写 $8.5\times11\ \mathrm{in}$ 的 EMU），此时 `want_a4` 为假（:425），实现走 else 分支只写 `report["pageSizeA4"]=None`（:437）而**不补**。故 LETTER 模板下 $\mathcal{P}$ 对 $\mathrm{I}_1$ 同样无所作为——初版证明宣称的「全覆盖」在这一点上也为假。∎

**命题 013.18（构造侧 eastAsia 全覆盖，与校验侧作用域是两个集合）.** 设 $\mathrm{runs}_{\mathrm{text}}(x)$ 为块渲染器与标题产出的全部 run，则

$$
\forall\,r\in\mathrm{runs}_{\mathrm{text}}(x):\ r.\texttt{w:rFonts}/@\texttt{w:eastAsia}\ne\varnothing
$$

*证明要点*：所有产 run 的路径——title（:390-391）、`_render_heading`（:226-227）、`_render_paragraph`（:241-243）、`_render_list`（:264-265）、`_render_quote`（:275-276）、`_render_code`（:286-287）、`_render_table._fill_row`（:312-316）、`_render_figure`（:340-341）、`_render_reference`（:352-353）——都在 `add_run` 之后**立刻**调 `_set_run_font`，而后者无条件 `rfonts.set(qn("w:eastAsia"), east_asia)`（:70，注释自称 "the critical attribute"）。这条不变式由构造保证，与校验侧 $\mathrm{I}_2$ 的 $\mathrm{runs}_{\mathrm{body}}$ 作用域不同：表格单元格 run 由 013.18 覆盖、不由 $\mathrm{I}_2$ 覆盖。∎

**反例（「文档中所有 run」的全称为假）.** 页脚 PAGE 域 run（`_add_page_number` :192）不经 `_set_run_font`，其 `w:rPr` 下没有 `w:rFonts`；default 模板 `footer.pageNumber: true`（`default.json:9`）⇒ 该 run 恒在场。它不含可见文本（纯 `fldChar`/`instrText`），无害，但「$\forall$ run 都带 eastAsia」按字面读即为假。登记为 §12 B12。

**命题 013.6（度量互逆）.** 写入 $\mathrm{Pt}(s\cdot c)$ 与读取 $\mathrm{indent\_pt}/s$ 互为逆运算，故

$$
\texttt{firstLineIndentChars}=\mathrm{round}\big((\mathrm{indent\_emu}/\mathrm{EMU\_PER\_PT})/s,\,1\big)\approx c
$$

*证明要点*：`docTypeset.py:127-129` 写 $\mathrm{Pt}(s\cdot c)$；`docInspect.py:219-225` 读 `_emu_to_pt(first_line_emu)/size_pt`，
两侧共用同一 pt→EMU 常数（`EMU_PER_PT=12700.0`），误差仅来自 round 到 1 位小数。∎

**不变量 / 复杂度.**
- 有界性（防呆层）：内容 $\le$ `MAX_CONTENT_SIZE = 4*1024*1024`（4 MB，**字节数**判据见 `renderDocument.js:243` 的 `Buffer.byteLength`）；Python 子进程 `IDLE_TIMEOUT_MS = 60000` 为**滑动**空闲超时（有输出即重置，`renderDocument.js:103-112`）；
- 反解侧有界性：`docInspect.py :: MAX_PARA = 800`、`MAX_PAGES = 50`、样式继承链 `_style_font` 最多 **12** 跳（`seen < 12`，:100）；
- `_render_document` 以 `seen_content` 追踪首个内容块（:393/:401/:406），使「H1 前自动换页」**在无 title 时**不在文档开头留空白页；带 title 时首个 H1 仍会分页（§3 修正记录）。

**测试锚点.** `core/runtime/node/backend/tests/tools/renderDocument.test.js`
- `'renders a real .docx and verifies A4 + applied formatting'` → $\mathrm{I}_1$ 与度量施加的端到端反解（有 python-docx 时跑；本轮未运行，见 §12 B 档）；
- `'防呆: a LaTeX command in content is rejected before any render'` / `'防呆: an HTML tag in content is rejected'` → §2 判定器前置；
- `'unknown template returns the available list'` → $\tau$ 的未知名错误路径；
- `'path confinement: writing outside the allowed roots is refused'` → 输出路径封禁。

**接入点.** `services/docTypeset.py`：`A4_WIDTH_EMU`(:31) / `A4_HEIGHT_EMU`(:32) / `EMU_TOLERANCE`(:33) /
`_set_run_font`(:48) / `_apply_paragraph_format`(:89) / `_apply_left_indent_chars`(:136) / `_apply_hanging_indent_chars`(:143) /
`_set_page`(:151) / `_add_page_number`(:182) / `_render_heading`(:211) / `_render_document`(:370) / `_verify_and_patch`(:414)；
`services/docInspect.py`：`EMU_PER_CM`(:30) / `EMU_PER_PT`(:31) / `_style_font`(:89) / `_inspect_docx`(:120) / `_dominant`；
`src/tools/renderDocument.js`：`MAX_CONTENT_SIZE`(:38) / `IDLE_TIMEOUT_MS`(:39) / `DOC_TYPESET`(:37)。
反解侧 A4 判据用 cm 制：`abs(w-21.0)<0.2 and abs(h-29.7)<0.2`（`docInspect.py:141`）。

---

## 6. 终端强调层：离散映射 $\delta,\beta$ 与 env 三值语义

**定义.** 层级映射与两个 env 门（三值语义刻意不对称）：

$$
\delta(\ell)=\mathrm{clamp}_{[1,6]}(\ell)\mapsto(\mathrm{bold},\mathrm{tone},\mathrm{prominent}),\qquad
\beta(\ell)=\mathbb{1}_{\mathrm{off}}\big(\texttt{KHY\_TYPESET\_BIG\_HEADINGS}\big)\cdot\mathbb{1}[\ell\le 2]\cdot\texttt{DEC\_DOUBLE\_WIDTH}
$$

$$
\mathbb{1}_{\mathrm{on}}(x)=\neg\big[x\in\{0,\mathrm{false},\mathrm{off},\mathrm{no}\}\big],\qquad
\mathbb{1}_{\mathrm{off}}(x)=\big[x\in\{1,\mathrm{true},\mathrm{on},\mathrm{yes}\}\big]
$$

`DEC_DOUBLE_WIDTH = '\x1b#6'`（VT100 DECDWL 双宽单高）。

**命题 013.7（门控关闭 ⇒ 零字节差）.** $\neg\mathbb{1}_{\mathrm{on}}\Rightarrow \mathrm{shouldBoldHeading}\equiv\mathrm{false}$；
$\neg\mathbb{1}_{\mathrm{off}}\Rightarrow \beta\equiv''$。即任一门关闭，调用方**逐字节**回退到旧行为。
*证明要点*：两个函数都以 `isEmphasisEnabled`/`isBigHeadingsEnabled` 为第一道短路（:92-95、:109-111），返回常量，不经层级分支。∎

**命题 013.8（描述子值域封闭）.** $\delta$ 的值域恰为 6 个描述子（H1/H2 prominent、H3 加粗不醒目、H4–H6 muted）。
*证明要点*：`headingDescriptor` 先 `Math.trunc` 再双向 clamp 到 $[1,6]$（:68-74），随后 4 个分支穷尽。∎

**不变量 / 复杂度.** 纯叶子：零 IO、确定性、**绝不抛**（每个导出包 `try/catch` 回退安全默认值）。两套词表**刻意不对称**：
`off/no` 关强调层但不「开」双宽门（测试 `'两门词表刻意不对称：off/no 关强调层但不「开」双宽门'`）。

**测试锚点.** `core/runtime/node/backend/src/services/domain/structured/typeset/textEmphasisPolicy.test.js`
- `'缺失/空串/null env 都视为未设置 = 开'`、`'只有显式关闭词才关，大小写与首尾空白不敏感'`、`'其余一切值视为开（含 yes/on 之外的随意字符串）'`、`'数字 0 与布尔 false 经 String 强转后命中关闭词'` → $\mathbb{1}_{\mathrm{on}}$ 全定义域；
- `'默认关：缺失/空串/任意非开启词都不开'`、`'四个开启词命中，大小写/空白不敏感'` → $\mathbb{1}_{\mathrm{off}}$ 全定义域；
- `'双宽门默认关 → 恒返空串，一个字节都不变'` → 命题 013.7；
- `'H1/H2 醒目加粗，H3 加粗不醒目，H4-H6 走 muted 调'`、`'越界夹紧、小数截断'` → 命题 013.8；
- `'bigHeadingPrefix("3") 交出双宽序列，而数值 3 交出空串'`、`'bigHeadingPrefix(0) / (-1) 交出控制序列，尽管仓里不存在 0 级标题'` → **KNOWN-DEFECT 钉住**（$\beta$ 的 `lvl<=2` 无下界；与 §2 的 `Number.isInteger` 归一化相反）。

**接入点.** `services/domain/structured/typeset/textEmphasisPolicy.js`：`ENV_EMPHASIS`(:22) / `ENV_BIG_HEADINGS`(:23) /
`DEC_DOUBLE_WIDTH`(:27) / `_truthyDefaultOn`(:29) / `_truthyDefaultOff`(:37) / `headingDescriptor`(:67) /
`shouldBoldHeading`(:91) / `bigHeadingPrefix`(:107)。

---

## 7. 折行与装箱可行窗口（软著 60 页）

**定义.** 显示列宽与确定性贪心折行：

$$
w(c)=\begin{cases}2,& c\in\bigcup_{k=1}^{8}U_k\\ 1,&\text{否则}\end{cases}
\qquad
\mathrm{wrap}:\ \text{若 } w+cw>C\ \text{则断行},\quad C=90
$$

$U_k$ 为 `displayWidth` 内 8 个 Unicode 区间（0x1100–0x115f、0x2e80–0xA4CF、0xAC00–0xD7A3、0xF900–0xFAFF、
0xFE30–0xFE6F、0xFF00–0xFF60、0xFFE0–0xFFE6、0x20000–0x3FFFD）。令 $N'=\min(N,N_{\max})$ 为进入排版的正文行数，显式分页下：

$$
\mathrm{pages}=\Big\lceil \tfrac{N'+1}{L}\Big\rceil,\qquad
\mathrm{lastChunk}=N'+1-L\cdot(\mathrm{pages}-1),\qquad L=55,\ P=30,\ m=50
$$

$$
N_{\max}=P\cdot L-1=1649,\qquad N_{\min}=(P-1)\cdot L+m-1=1644
$$

（$+1$ 为末页结束标注 `END_MARKER` 独占的一行；准入判据对 $N$ 而非 $N'$ 生效：`allLines.length < MIN_BODY` 即 `process.exit(1)`。）

**命题 013.9（窄可行窗口 ⇒ 页数与末页双达标）.** $N'\in[1644,1649]\Rightarrow \mathrm{pages}=30\ \wedge\ \mathrm{lastChunk}\ge 50$。
*证明要点*：$N'\le 1649\Rightarrow N'+1\le1650=30\cdot55\Rightarrow \lceil(N'+1)/55\rceil\le30$；
$N'\ge1644\Rightarrow N'+1\ge1645=29\cdot55+50\Rightarrow \lceil(N'+1)/55\rceil>29$。合取得 $\mathrm{pages}=30$，
代回得 $\mathrm{lastChunk}=N'+1-29\cdot55\ge50$。窗口宽度 $N_{\max}-N_{\min}+1=6$。∎

**命题 013.10（不断裂约束）.** 设 $N>N_{\max}$，$\mathcal{B}\big(\mathrm{slice}(0,N_{\max})\big)$ 收在首个以 `;` 或 `}` 结尾的行，
其中 $\mathcal{B}$ = `backToStatementBoundary(lines, MIN_BODY)`，从切点**往前**找最后一条语句边界，找不到则保持原切点（宁要悬空语句，不砍过多正文）。
*证明要点*：`floor = MIN_BODY` 保证回退后仍 $\ge N_{\min}$，命题 013.9 的前提不被破坏。∎

**不变量 / 复杂度.**
- 页数 = 块数：每 55 行切一个 `<section class="page">` + `break-after: page`，**结构保证**页数，不依赖 Chromium 的固定页眉行为（头注释记录原实现 `position:fixed` 在末页不成立的实测）；
- `countPdfPages` 数 `/Type /Page[^s]` 与结构化分页块数互为交叉验证（`pdfPages !== TARGET_PAGES` 即进 `problems`）；
- 容量常数是**经验校准值**：`COPYRIGHT-MATERIALS.json` 记「实测每页容量约 55.4 行/页（A4 / 8pt / 13pt 固定行距，经真实 PDF 页数校准；不是按 1500/30=50 估算）」，取 55 为安全值；`build-materials.js` 头注释另记「约 56.7 行」——两处口径不一致，见 §12 B 档。

**测试锚点.** **无。** `core/scripts/copyright/build-materials.js` 与 `core/scripts/ci/check-copyright-readiness.js` 均无 JS 测试覆盖
（`core/scripts/copyright/` 下只有 vendored Python 测试）。本节的正确性目前只由脚本运行时的 `problems` 自检（3 条硬指标）与人工复跑 `--measure` 保证。

**接入点.** `core/scripts/copyright/build-materials.js`：`WRAP_COLS`(:65) / `LINES_PER_PAGE`(:66) / `TARGET_PAGES`(:67) /
`MIN_LINES_PER_PAGE`(:68) / `MAX_BODY`(:81) / `MIN_BODY`(:82) / `END_MARKER`(:97) / `displayWidth`(:183) /
`wrapLine`(:202) / `stripVueStyle`(:222) / `processFile`(:233) / `buildHtmlPaged`(:291) / `countPdfPages`(:373) /
`backToStatementBoundary`(:487) / `problems`(:580)；登记真源 `docs/10_规范/registry/COPYRIGHT-MATERIALS.json` 的 `页数要求` 与 `行窗口`。

---

## 8. 排除约束、覆盖约束与单一真源一致性

**定义.** 设 $\mathcal{U}$ 为候选源码文件全集（载体：`COPYRIGHT-MATERIALS.json` 的「前30页」/「后30页」/「中段」三段清单，由 `check-copyright-readiness.js` 读入）。对 $f\in\mathcal{U}$：

$$
\mathrm{excl}(f)=\bigvee_{s\in\mathrm{seg}(f)}\big[s\in\texttt{EXCLUDE\_DIRS}\big]\ \vee\ \texttt{EXCLUDE\_FILE}\big(\mathrm{base}(f)\big)
$$

**符号纪律（对应 §12 R-7）.** $\mathcal{F}$ 在 §1 已定为禁格式码正则语言，故候选文件全集一律记 $\mathcal{U}$；初版在 P2 里复用 $\mathcal{F}$ 造成一符二义，已改正。

$$
\texttt{EXCLUDE\_DIRS}=\{\texttt{vendor},\texttt{third\_party},\texttt{node\_modules},\texttt{dist},\texttt{out},\texttt{unpacked},\texttt{dist-ts},\texttt{release}\}
$$

（8 个，`check-copyright-readiness.js:256`）。`EXCLUDE_FILE`（:257）原文：

```js
const EXCLUDE_FILE = /(_gen\.|_blob\.h$|tools_gen_|cjk_font16\.h$|font.*\.h$|\.min\.js$|\.min\.css$)/i;
```

覆盖约束 $\mathrm{cov}(\mathcal{S})$：登记全称的**每一个词**都必须在 60 页内有代码载体。该量**无代码载体、无形式定义可执行**，本节不把它写进任何合取式；其形式定义与「为什么不能进 P2」见 §12 D6。

C-X2 比例判据（.vue 样式块挤占有效代码行）：

$$
\mathrm{CX2}(f)\iff \mathrm{total}(f)>20\ \wedge\ \frac{\mathrm{styleLen}(f)}{\mathrm{total}(f)}\ge 0.5
$$

载体：`styleLen`（`check-copyright-readiness.js:472`）与阈值分支（:474）。

**命题 013.11（候选集零排除命中 + 全真实存在）.** 对已登记候选集 $\mathcal{S}$：$\mathrm{excl}(\mathcal{S})=0$ 且 $\forall f\in\mathcal{S}:\ \mathrm{existsSync}(f)=\mathrm{true}$。
*证明要点*：`check-copyright-readiness.js` 检查 2（C-X3）逐条 `f.split('/').some(s => EXCLUDE_DIRS.includes(s))`（:293）与
`EXCLUDE_FILE.test(basename)`（:297）；实测记录见 `COPYRIGHT-MATERIALS.json :: 排除清单_已核验`（全仓排除项命中总数 40：二进制 blob 37 / 字体表 1 / min.js 1 / tools_gen_ 1）。∎

**命题 013.12（名称单一真源 ⇒ 五处一致）.** $\exists!\,(\mathrm{name},\mathrm{ver})\in\texttt{COPYRIGHT.json}$，
界面标题 / README / pyproject / package.json / 源程序页眉五处取值同源。
*证明要点*：C-MAT2/C-MAT3 段把 `REG_REL` 读为唯一真源后，反向扫各处标题做整标题精确匹配（:409-438）；
`build-materials.js` 的 `HEADER = NAME + ' ' + VERSION` 直接由该文件派生（缺字段即 `process.exit(1)`，fail-closed）。∎

**不变量 / 复杂度.**
- 该守卫 `STAGE='S1'`：**观察者，恒 exit 0、只记录不阻断**（`HARD_STAGE = STAGE==='S3' || STAGE==='S4'`，:61/:71；`SEV_ERROR` 在非 HARD 档降级为 `SEV_WARNING`，:75）。即上述性质当前**不被 CI 阻断**，这是阶段设定而非缺陷，但意味着「绿灯」不等于「已验证」。
- `vendored` 树以 `upstream-manifest.json` 的 commit 做逐字节钉子，漂移即报（B-M1 #4/#5）。

**测试锚点.** 无自动化测试；验证方式是跑 `node core/scripts/ci/check-copyright-readiness.js` 读其 `add(...)` 输出（`findings` 定义于 :117，`add` 于 :119）。

**接入点.** `core/scripts/ci/check-copyright-readiness.js`：`STAGE`(:61) / `HARD_STAGE`(:71) / `EXCLUDE_DIRS`(:256) /
`EXCLUDE_FILE`(:257) / `styleLen`(:472)；`docs/10_规范/registry/COPYRIGHT.json` / `COPYRIGHT-MATERIALS.json`。

---

## 9. 上游学习价值打分与有界遍历预算

**定义.** 桶基础分 $B$ 与加权线性打分（零 IO 确定性叶子）：

$$
B=\{\texttt{changelog}:100,\ \texttt{source}:60,\ \texttt{test}:50,\ \texttt{doc}:40,\ \texttt{config}:30\},\qquad B[b]=10\ (b\notin\mathrm{dom}\,B)
$$

$$
q(e,d)=B[\mathrm{bucket}(e)]+\mathbb{1}[\mathrm{isChanged}(d)]\cdot 40+\mathbb{1}[\mathrm{isNew}(d)]\cdot 25-\mathbb{1}[\mathrm{tooLarge}(e)]\cdot 30+\begin{cases}+5,&\mathrm{depth}(e)\le 3\\ -5,&\mathrm{depth}(e)\ge 7\\ 0,&\text{否则}\end{cases}
$$

数值阈值经 `flagRegistry.resolveNumeric` + 本地 clamp：Top-$N$ 默认 25 clamp $[1,500]$；可读上限 256 KB clamp $[1,1048576]$；blob 5 MB clamp $[1,1048576]$。

**命题 013.13（全预序 + 确定性）.** $q$ 是条目集上的全函数；同一 $(e,d)$ 恒得同一分，故 $q$ 诱导一个全预序，Top-$N$ 排序确定。
*证明要点*：`scoreEssence` 只读 `entry`/`diff` 的标量字段与 `env`，无 IO、无随机、无时钟；`else if` 保证 `isChanged` 与 `isNew` 不叠加（改动优先）。∎

**命题 013.14（遍历终止性，条件式）.**

$$
\mathbb{1}_{\mathrm{walk}}=\mathrm{true}\ \Longrightarrow\ \text{基线遍历必终止}
$$

*证明要点（论证链已按实测重写）*：门开时 `createWalkDeadline` 返回非 null（`_walkBudget.js:81-90`），`_walkBaseline` 主循环每次迭代**首查** `deadline.exceeded()`（`index.js:84-87`）。墙钟预算与可达集形状无关——**即使** Windows junction 被 `readdirSync` 当普通目录从而形成环（`_walkBudget.js:16-19` 自述「`isSymbolicLink` 判不出 Windows junction……靠 Dirent 无法可靠识别」），预算仍在迭代之间被检查，环不破坏终止性。这是**比「有向无环可达集」更弱的假设、更强的结论**。

**反向（门关时不保证终止）.** `KHY_FS_WALK_BUDGET` 关 ⇒ `createWalkDeadline` 返回 null（:84-86）⇒ 循环里的检查是 `if (deadline && deadline.exceeded())`（`index.js:84`），`deadline` 为 null 时该分支恒假，墙钟这道界整体消失，只剩 $N_{\mathrm{ent}}$。而目录入栈**不**递增 `count`（:122-125 只 `stack.push(full)`；`count += 1` 仅在文件落库的分支，:136），junction 环下 `count` 恒不增长 ⇒ $N_{\mathrm{ent}}=200000$ 这道界同样失效。**故「必终止」不是无条件命题**，它依赖默认开启的预算门。

**修正记录（对应 §12 R-5）.** 初版证明写「`:121` 显式注释『不跟 symlink（防环）』——去掉环边后剩余的是有向无环可达集，与三重有界预算合取即终止」，并把墙钟预算列为三重约束之一。该论证有三处为假：`isSymbolicLink()` 判不出 junction（环边未被去掉，DAG 前提不成立）；墙钟预算可被 `KHY_FS_WALK_BUDGET` 关掉；`count` 不随目录入栈增长。本版把结论改成条件式，并把论证从「去环」换成「迭代间查钟」。

**测试锚点.** `core/runtime/node/backend/src/services/domain/data/upstreamStudy/index.test.js`（11672 B，磁盘实测存在，13 个 `test(`）——
`_walkBaseline` 的真实 fs 递归、时钟预算耗尽 → `truncated:true`、垃圾入参绝不抛，以及编排层的删除项硬截 200 条
（`removedCount===200` 且 `note===''`，KNOWN-DEFECT 钉点）与「study 正常 diff 不误报截断」。
**修正记录（对应 §12 R-10）**：初版在该锚点里写「只忠告不合并」契约由测试钉住——实测对全文 grep `不合并|合并|写盘|advise|忠告|移植|apply|merge` **零命中**（仅有的 `writeFileSync`/`mkdirSync` 是测试自建临时夹具）。该契约只存在于 `index.js:16` 的头注释，无任何测试断言；过度声明部分已登记为 §12 B13。

**接入点.** `services/upstreamStudyCatalog.js`：`BUCKET_BASE`(:431) / `classifyEntry`(:356) / `scoreEssence`(:448) /
`resolveTop`(:274) / `resolveMaxReadableBytes`(:279) / `resolveBlobBytes`(:284)；
`src/tools/_walkBudget.js`：`createWalkDeadline`(:81) / `resolveWalkBudgetMs`(:56) / `isWalkBudgetEnabled`(:32)
（`KHY_FS_WALK_BUDGET` 默认开、`KHY_FS_WALK_BUDGET_MS` 默认 8000 clamp $[250,600000]$）；
`services/domain/data/upstreamStudy/index.js`：`MAX_BASELINE_ENTRIES`(:33) / `_walkBaseline`(:75) / `study`。

---

## 10. 安全名投影 $\sigma$（artifact 面）

**定义.** 派生链为五个全函数的复合：

$$
\sigma(x)=\mathrm{ext}_{\mathrm{kind}}\Big(\Pi_{128}\big(\mathrm{trimDot}(\mathrm{collapse}(\mathrm{sub}(\mathrm{last}(x))))\big)\Big)
$$

$\mathrm{last}$ 剥目录取末段 → $\mathrm{sub}$ 非白名单字符转 `_` → $\mathrm{collapse}$ 连续点压单点 → $\mathrm{trimDot}$ 去首尾点 → $\Pi_{128}$ 按 `_MAX_NAME=128` 截断 → $\mathrm{ext}_{\mathrm{kind}}$ 按 kind 补扩展名。

**命题 013.15（全函数 + 无分隔符）.** $\sigma$ 对任意输入有定义且不抛；$\forall x:\ \sigma(x)$ 不含路径分隔符。
*证明要点*：`deriveSafeName` 每一步都是字符串替换/切片，无 throw 路径；$\mathrm{last}$ 取末段后 `\` 与 `/` 已不在串中，
`sub` 的白名单字符集不含分隔符，故后续步骤不可能重新引入。∎

**关键顺序事实.** $\Pi_{128}$ **先于** $\mathrm{ext}_{\mathrm{kind}}$，故最终长度**可 > 128**（测试逐字钉住这一语义）。

**测试锚点.** `core/runtime/node/backend/src/services/domain/quality/artifact/artifactPlan.test.js`
- `'deriveSafeName: 路径穿越样本全部剥成末段安全名'`、`'deriveSafeName: 先取末段再清洗（中段路径成分随末段一起消失）'` → $\mathrm{last}$ 优先；
- `'deriveSafeName: 128 截断先于补扩展名，最终长可 >128（真实语义）'` → 顺序事实；
- `'deriveSafeName: 任意输入绝不抛'` → 命题 013.15 前半；
- `'deriveSafeName: 清洗细节按实现事实'`、`'已有扩展名不重复补；无扩展名按 kind 映射'`、`'清洗后为空回退 fallbackStem+kind 扩展名'` → $\mathrm{sub}$/$\mathrm{collapse}$/$\mathrm{ext}$；
- `'isEnabled: 缺 key 默认开；off 值族（含大小写/空白）关闭'` → env 默认开门（与 §6 同族语义）。

**接入点.** `services/domain/quality/artifact/artifactPlan.js`：`_MAX_NAME`(:25) / `deriveSafeName`(:73) / `_extForKind`(:103) /
`validateInput`(:47) / `describeActivity`(:185)。

---

## 11. 本域自己的统一标量：未满足硬指标数 $u$

**本节没有任何借来的公式。** 初版本节整段引入 CB-SSP 的单步代价 $g$ 与终势 $\Phi$，并把本域度量往
`λ_time·Δt` / `λ_tok·Δtok` / `λ_$·Δ$` / `λ_risk·Risk` / `λ_irrev·Irrev`
五个分量上映射。对 `core/runtime/node` 全树 grep `KHY_[A-Z_]*LAMBDA` 与 `LAMBDA_[A-Z_]*=` **均零命中**——五个 $\lambda$ 在代码中没有任何具名载体
（`[DESIGN-ARCH-002]` §1 自称「各 $\lambda$ 为 env 旋钮」，该 env 并不存在）；$\kappa$ 的唯一近似载体 `KHY_HEURISTIC_COST_PER_CRITERION` 属 ARCH-002 阶段 B 的 `heuristic.js`，不在本域；$s_T,T,\mathrm{Verify}$ 在本域亦无载体；本域代码从不计算 $g$ 或 $J$。按本文开头自订铁律，这些量全部移入 §12 D 档。另外 `\lambda_\$\Delta\$` 在数学模式下不合法（`\$` 是文本模式命令），同 `[DESIGN-MATH-006]` T4-12 的处置。

**定义（本域唯一的统一标量）.** 一次排版/就绪运行映射到非负整数：

$$
u\;\triangleq\;\lvert\texttt{problems}\rvert\;\in\;\mathbb{Z}_{\ge 0}
$$

两个载体共用一个形状：`build-materials.js:580` 的 `problems` 数组（三条硬指标 push 于 :582/:585/:588）与
`check-copyright-readiness.js:117` 的 `findings` 数组（经 :119 的 `add(severity, finding, file, line, message)` 逐条入列）。

**本域局部度量的角色分工（全部有代码载体）：**

| 本域局部度量 | 量纲 / 值域 | 角色 | 载体 |
|---|---|---|---|
| `MAX_CONTENT_SIZE = 4*1024*1024` | **字节**（`Buffer.byteLength`，`renderDocument.js:243`） | 字节族封顶器：超限即拒，不进任何期望 | `renderDocument.js:38` |
| `IDLE_TIMEOUT_MS = 60000` | 毫秒（**滑动**空闲，有输出即重置） | 时间族封顶器 | `renderDocument.js:39`，:103-112 |
| PDF 渲染 `timeout: 180000` | 毫秒 | 时间族封顶器 | `build-materials.js:567` |
| `MAX_PARA=800` / `MAX_PAGES=50` / 样式链 12 跳 | 条 / 页 / 跳 | 读取面封顶器（令牌族） | `docInspect.py:149/:308/:100` |
| `Top-N` 25 / 可读 256 KB / blob 5 MB | 条 / 字节 | 读取面封顶器（令牌族） | `upstreamStudyCatalog.js:274/:279/:284` |
| `EXCLUDE_DIRS` / `EXCLUDE_FILE` 命中 = 0 | 布尔 | 硬约束：第三方不进登记材料 | `check-copyright-readiness.js:256-257` |
| upstreamStudy 零写盘 | 布尔 | 硬约束（**仅头注释声明，无测试**） | `services/domain/data/upstreamStudy/index.js:16` |
| $N\in[1644,1649]$、$\mathrm{scan}=\varnothing$、$\Theta=1$、五处一致 | 布尔 | 硬约束（可行性判据，不是可加权的代价） | `build-materials.js:81-82`；`scanFormatCodes`；`_verify_and_patch`；C-MAT2/C-MAT3 |
| $u=\lvert\texttt{problems}\rvert$ | $\mathbb{Z}_{\ge0}$ | **本域的统一标量**：把上面一切折成一个可数整数 | `build-materials.js:580`；`check-copyright-readiness.js:117/:119` |

**修正记录（对应 §12 R-9）.** 初版把「4 MB 内容上限、60 s 滑动空闲超时、PDF 渲染 180 s」三者一并归到
$\lambda_{\mathrm{time}}\Delta t$ 的封顶器。`MAX_CONTENT_SIZE` 的判据是 `Buffer.byteLength(params.content,'utf-8')`（:243），量纲是**字节**而非时间；它与同表的 `MAX_PARA`/`MAX_PAGES`/`Top-N`/256 KB 同族却跨到了时间分量。本表按量纲重新分族。

**统一性论断（改正版）.** 编译层与软著层都**不优化任何加性目标**：它们各自把某类度量钳成常数或 0（字节/时间/令牌封顶器、排除约束归零、零写盘），
再把「是否达标」完全交给 $u$。这与 CB-SSP 阶段 D「红线不可约束、验收用 $\Phi$ 封顶」是**形状同源**，但本域**没有**实现 $\Phi$、也**没有**实现 $g$——这个相似性是本文的评注，不是代码事实（§12 D 档）。

---

## 12. 未建模项与缺口台账

### A 档：已实现且有性质证明（本篇命题覆盖）

| # | 性质 | 命题 |
|---|---|---|
| A1 | 内容/样式分离由 $\mathcal{F}^c$ 判定器 + `code` carve-out 强制 | 013.1 / 013.2 |
| A2 | 换页只来自哨兵行或模板布尔，空白不换页；段级分页的真实条件是 $\neg\mathrm{seen}(b)$ | 013.3 |
| A3 | 非 default 模板必然铺在 default 基线上（键面不减） | 013.4 |
| A4 | **两条**可修补不变式（A4±1 mm / eastAsia 全覆盖）在 A4 模板下被 $\mathcal{P}$ 无条件修复；$\mathcal{P}$ 绝不退回模型 | 013.5 |
| A5 | $\mathrm{I}_3$ 是只读诊断，$\mathcal{P}$ 对它恒等；可被造到 $\bot$ | 013.16 |
| A6 | $\mathrm{I}_1$ 受 `want_a4` 门约束，LETTER 模板下不被修补 | 013.17 |
| A7 | 构造侧 eastAsia 全覆盖（含表格单元格 run） | 013.18 |
| A8 | 写入 $\mathrm{Pt}(s\cdot c)$ 与读取 $\mathrm{indent}/s$ 互为逆 | 013.6 |
| A9 | 强调层任一 gate 关闭 ⇒ 零字节差；$\delta$ 值域 6 描述子 | 013.7 / 013.8 |
| A10 | $N'\in[1644,1649]\Rightarrow$ 30 页且末页 ≥50 行；截断回退语句边界 | 013.9 / 013.10 |
| A11 | 候选集零排除命中 + 名称五处单一真源 | 013.11 / 013.12 |
| A12 | $q$ 全预序确定；**预算门开时**遍历必终止 | 013.13 / 013.14 |
| A13 | $\sigma$ 全函数且输出无分隔符；128 截断先于补扩展名 | 013.15 |

### B 档：已实现但性质未证明（本轮未运行 / 无测试 / 有测试未读明细）

| # | 事实 | 缺什么 |
|---|---|---|
| B1 | `renderDocument.test.js` 的 `'renders a real .docx and verifies A4 + applied formatting'` | 本机无 python-docx 验证环境且规则禁止运行脚本，A4/eastAsia 断言只是**文档与磁盘存在性**，不是绿灯 |
| B2 | `docInspect.py` 的 A4 判据、`_dominant` 众数字体、样式链 12 跳 | 无专测；反解侧的正确性未由任何测试钉住 |
| B3 | `build-materials.js` / `check-copyright-readiness.js` 的折行、装箱、排除、C-X2 全部判据 | **零 JS 测试覆盖**（`core/scripts/copyright/` 下只有 vendored Python 测试） |
| B4 | 55.4 行/页（`COPYRIGHT-MATERIALS.json`）与 56.7 行/页（`build-materials.js` 头注释）两个口径并存 | 校准样本量、误差棒、字体/渲染器分层模型均无记录；两处数字不一致未裁决 |
| B5 | `src/services/domain/data/upstreamStudy/index.test.js` | 存在（11672 B，13 个 `test(`）但本轮只读了断言主题，未逐条跑 |
| B6 | `styleTemplates.test.js` / `artifactPlan.test.js` 的用例名清单 | 本轮只 Grep 到顶层用例名（19 条 / 18 条），未运行；`khy.module.json` 自报「四份同名同目录测试共 91 例」是**清单自报**，未复核（四份实测 25+27+19+20=91，条数相符，运行结果仍未验） |
| B7 | `core/runtime/node/backend/tests/services/typeset/{contentSchema,markdownToAst,styleTemplates}.test.js` | 与 `src/services/domain/structured/typeset/` 下同名文件并存的旧路径副本（实测存在，分别 5179 / 4313 / 3398 B）；两套并存是否都进 runner 未确认；同目录 `textEmphasisPolicy.test.js` 实测 MISS |
| B8 | `DESIGN-ARCH-023` §13 的中文阅读习惯阈值（每段 ≤15 行、全文 ≤3 级标题、表格列数 ≤5、每格 ≤20 字、连续 3 段同句式强制改表格） | 本篇已降级为指针（真源改判 `[DESIGN-DOC-001]` §13）；**未 Grep 到任何执行器**，是否被机器强制未验证 |
| B9 | `check-copyright-readiness.js` 的 `STAGE='S1'` 分支语义 | 只确认 `HARD_STAGE` 定义（:61/:71）与降级函数（:75）；「S1 下哪些判据是软告警」未逐条读 |
| B10 | `COPYRIGHT-MATERIALS.json` 选材方案 B「问卷超时后系统按推荐项自动选定，未经人确认」；「Word 导出后的真实页数需再复核一次」 | 登记真源自陈的未决项，本篇不代为裁定 |
| B11 | `core/scripts/copyright/vendor/software-copyright-materials/scripts/` 下的 vendored Python | 实测共 **13 个** `.py`（不是初版写的「20 余个」）：`analyze_project` / `build_docx_from_md` / `capture_screenshots` / `check_environment` / `check_playwright_cli` / `common` / `confirm_stage` / `extract_code_material` / `generate_application_info` / `generate_business_context` / `generate_manual_draft` / `officecli_backend` / `propose_code_selection`。其中与「选材」直接相关的只有 `analyze_project` / `extract_code_material` / `propose_code_selection` 三个，其余是环境探测、docx 构建、截图、信息生成；同树 `tests/` 另有 4 个 `.py`。选材算法未读，「选材覆盖率的集合覆盖」是否已有形式化实现**完全未确认** |
| B12 | **$\mathrm{I}_2$ 的作用域不是「全部 run」** | `doc.paragraphs` 不含表格内段落（run 在 `cell.paragraphs[0]`，`docTypeset.py:311-312`），也不含页眉页脚；纯表格文档下 $\mathrm{runs}_{\mathrm{body}}=\varnothing$，$\mathrm{I}_2$ 空真。表格单元格 run 由命题 013.18 的构造侧不变式覆盖，页脚 PAGE 域 run（`_add_page_number:192`，无 `w:rFonts`，default 模板下恒在场）则两侧都不覆盖——无害（零可见文本）但是真实的缺口。修它要改 `_verify_and_patch` 的遍历面（不在本文授权范围），故登记不假称已成立 |
| B13 | **upstreamStudy「只忠告不合并」无测试钉住** | 该契约只存在于 `index.js:16` 头注释。对 `index.test.js` 全文 grep `不合并\|合并\|写盘\|advise\|忠告\|移植\|apply\|merge` 零命中（仅有的 `writeFileSync`/`mkdirSync` 是测试自建临时夹具）。初版把它写成「测试锚点证明的契约」属过度声明，已改；补一条断言即可闭合，但属改代码，不在本文范围 |

### C 档：仅是提案（**不是现状**，禁止当事实引用）

| # | 提案 | 现状 |
|---|---|---|
| C1 | Knuth-Plass 断行优化 / 总惩罚最小化 | **被推翻**：全仓无任何断行优化。没有 glue/stretch/badness、没有动态规划、没有惩罚目标函数——因为不存在「在一段文本里选断点」这一层。要引入须先新增行级度量与断点枚举，属设计提案 |
| C2 | 寡行/孤行（widow/orphan）控制 | 完全缺失。`_render_document` 的 `seen_content` 只为避免文档开头空白页（且仅无 title 时），不涉及页面填充率 |
| C3 | 「一个度量单位制 + 一组可证不变式」扩展到输出/发布/变更日志三个 re-export 壳背后的真实域模块 | 本轮未读 `domain/deploy/publish/` 下的 **6 个**文件（初版写 5 个，实测为 `bundleArtifacts.js` / `bundleCommon.js` / `dockerBundleBuilder.js` / `installLayout.js` / `projectState.js` / `publishUtils.js`）、`domain/structured/output/jsonSchemaValidate.js`、`domain/docs/changelog/changelogParse.js` 的数学内容；后两者有共置测试（`jsonSchemaValidate.test.js` 9101 B、`changelogParse.test.js` 5100 B，磁盘实测存在）但**未读断言**，不得据本篇推定其携带何种数学 |
| C4 | `[DESIGN-ARCH-009]`（可视化拖拽工作流编辑器）、`[DESIGN-ARCH-049]`（轨迹即教材）与 typeset-ip 的耦合 | 只确认文件名存在，未读原文；读码未发现与排版/软著链路的实际耦合点 |
| C5 | 55 行/页升级为带置信区间的分层模型 | 无样本量、无误差棒、无回归测试钉住该常数 |

### D 档：借来的记号（**本域无代码载体，禁止当事实引用**）

> 立档理由：本文开头自订铁律「所有 LaTeX 量均在代码中有唯一具名载体，指不出载体的量一律进 §12 缺口台账，不进公式」。
> 以下记号在 `[DESIGN-ARCH-002]` 中有定义，但在本域**一个载体都没有**，因此不得出现在本篇任何公式里。

| # | 记号 | 为什么不能进本篇公式 |
|---|---|---|
| D1 | $g(s,a,s')=\lambda_{\mathrm{time}}\Delta t+\lambda_{\mathrm{tok}}\Delta\mathrm{tok}+\lambda_{\mathrm{cny}}\Delta\mathrm{cny}+\lambda_{\mathrm{risk}}\mathrm{Risk}+\lambda_{\mathrm{irrev}}\mathrm{Irrev}$ | 对 `core/runtime/node` 全树 grep `KHY_[A-Z_]*LAMBDA` 与 `LAMBDA_[A-Z_]*=` **均零命中**——五个 $\lambda$ 无 env、无常量、无任何具名载体；ARCH-002 §1 自称「各 $\lambda$ 为 env 旋钮」与该实测矛盾。本域代码（`build-materials.js` / `check-copyright-readiness.js` / `renderDocument.js` / `docTypeset.py`）从不计算 $g$ |
| D2 | $\kappa$ | 唯一近似载体 `KHY_HEURISTIC_COST_PER_CRITERION` 属 ARCH-002 阶段 B 的 `heuristic.js`（`agenticHarnessService` 附加遥测），不在本域 |
| D3 | $s_T,\ T,\ \mathrm{Verify}$ | 本域无载体：排版域没有「终止状态」对象，也没有 Verify 门 |
| D4 | $\Phi(s_T)$ 的规范形态 `buildAcceptancePack` | 不在本域。本域的 $u=\lvert\texttt{problems}\rvert$ 与它**形状同源但不是同一个量的实例**——$u$ 是本域独立实现的自检计数，不得称作「$\Phi$ 在本域的落地」 |
| D5 | `\lambda_\$\Delta\$` | 数学模式下不合法（`\$` 是文本模式命令，KaTeX/LaTeX 报 `Missing $ inserted`）。若将来确需金额维度，一律写 $\lambda_{\mathrm{cny}}\Delta\mathrm{cny}$（同 `[DESIGN-MATH-006]` T4-12） |
| D6 | $\mathrm{cov}(\mathcal{S})$（登记全称每个词都有代码载体） | **无代码载体**：`check-copyright-readiness.js` 实现了名称五处一致（C-MAT2/C-MAT3，:409-438）但**没有**实现「逐词在 60 页内有载体」；该判据只以散文形式登记在 `COPYRIGHT-MATERIALS.json` 的「编制原则」里。可形式化为 $\mathrm{cov}(\mathcal{S})=\bigwedge_{w\in\mathrm{seg}(\mathrm{name})}\exists f\in\mathcal{S}:\ w\in\mathrm{Text}(f)$，但 $\mathrm{Text}(f)$ 取「60 页渲染文本」这一读法在本域无实现，取「源文件文本」又是另一个判据。**故它不能作为谓词参与 P2 的合取**，只登记在此 |

### R 档：本轮（对抗复核）抓出并已修正的缺陷

> 每条缺陷的处置只有两种：**改正**或**移库并说明为什么证不了**。下表逐条登记，不许静默消失。

| # | 缺陷 | 处置 |
|---|---|---|
| R-1 | 命题 013.5 写「$\Theta\ne1\Rightarrow\Theta(\mathcal{P}(x))=1$，$\mathcal{P}$ 绝不退回模型」，证明只覆盖 XML 补丁就宣称三条不变式全修复；实测 $\mathrm{I}_3$ 分支（:468-481）只做 spot check，无任何 `patched.append` / 写侧调用 | **改正**：$\Theta$ 重定义为 $\mathrm{I}_1\wedge\mathrm{I}_2$（可修补），$\mathrm{I}_3$ 拆为只读诊断；新增命题 013.16（$\mathcal{P}$ 对 $\mathrm{I}_3$ 恒等）+ default 模板 16pt/2pt 容差的具体反例 |
| R-2 | 同一命题的 $\mathrm{I}_1$ 被 `want_a4` 门 Gate 住：模板 `page.size='LETTER'` 时 `_set_page`(:159-161) 显式支持 LETTER，`want_a4` 假 ⇒ `report["pageSizeA4"]=None`（:437）且不补 | **改正**：新增命题 013.17 把 $\mathrm{I}_1$ 的修补写成条件式；013.5 加前置条件 $\tau.\texttt{page.size}=\texttt{A4}$ |
| R-3 | $\Theta$ 被当作取 $\{0,1\}$ 的布尔谓词使用，而 `report` 初值（:420）与 :481 决定 $\mathrm{I}_3\in\{1,0,\mathrm{None}\}$，None 时合取无定义；且 $\mathrm{I}_2$ 的「$\forall r\in\mathrm{runs}$」作用域与实现的 `doc.paragraphs` 不是同一个集合 | **改正**：§5.2 值域先行（$\mathrm{I}_1,\mathrm{I}_3\in\{1,0,\bot\}$、$\mathrm{I}_2\in\{1,0\}$，$\bot$ 按克林逻辑传播）；显式定义 $\mathrm{runs}_{\mathrm{body}}$；空真性与页脚 run 反例登记 B12 |
| R-4 | §11 整段引入 $g$、$\Phi$ 与五个 $\lambda$、$\kappa$、$s_T,T,\mathrm{Verify}$，本域零载体，属装饰性公式且未按本文自己的规则进 §12 | **移库 + 重写**：§11 整节重写为本域自己的 $u=\lvert\texttt{problems}\rvert$ 与按量纲分族的封顶器/硬约束表；全部借来记号移入 §12 D 档（D1–D5），逐条写明 grep 实测 |
| R-5 | 命题 013.14 以「不跟 symlink ⇒ 去掉环边 ⇒ 有向无环可达集」证必终止；实测 `_walkBudget.js:16-19` 自述 `isSymbolicLink()` 判不出 Windows junction，且预算门可关（:84-86 返 null）、目录入栈不递增 `count`（`index.js:122-125` vs :136） | **改正**：命题改为条件式 $\mathbb{1}_{\mathrm{walk}}\Rightarrow$ 终止，论证从「去环」换成「迭代间查钟」；反向（门关 + junction 环 ⇒ 不保证终止）写进同一命题 |
| R-6 | §4 $\tau$ 定义第一分支对 `builtin:default` 直接返回 `spec`，漏掉 $\Gamma(\mathrm{spec},\mathrm{over})$；实测 `styleTemplates.js:133-137` 该分支同样施加 overrides | **改正**：第一分支改为 $\Gamma(\mathrm{spec},\mathrm{over})$，并引原文说明 `_deepMerge` 返回新对象、不动模块级缓存 |
| R-7 | §0 P2 用 $\mathcal{F}$ 表示候选文件全集，与 §1 的「禁格式码正则语言」一符二义；且 $\mathrm{cov}(\mathcal{S})=\top$ 只有散文描述、无形式定义无载体，却作为谓词参与合取 | **改正 + 移库**：P2 改记 $\mathcal{U}$ 并把 $\mathrm{cov}$ 从合取中删除；$\mathrm{cov}$ 的形式定义与「为何不能进 P2」移入 §12 D6 |
| R-8 | §3 $\mathrm{PB}_{\text{段}}$ 写作 $b\ne b_1$ 并解释为「第一个内容块前不插分页」；实测 `seen_content=bool(title)`（:393）使带 title 时 $b_1$ 也分页，而 :396-398 的 pagebreak 块不置 `seen_content` 使紧随的首个 heading 反而不分页 | **改正**：条件改为 $\neg\mathrm{seen}(b)$，并列出两个方向的反例；§3 接入点与 §5 不变量段同步改 |
| R-9 | §11 把 4 MB 内容上限与 60 s 空闲超时、PDF 180 s 一并归到 $\lambda_{\mathrm{time}}\Delta t$；`MAX_CONTENT_SIZE` 的判据是 `Buffer.byteLength`（`renderDocument.js:243`），量纲是字节 | **随 R-4 一并改正**：§11 新表按量纲分族，`MAX_CONTENT_SIZE` 归字节族、`IDLE_TIMEOUT_MS` 与 PDF `timeout` 归时间族、`MAX_PARA`/`MAX_PAGES`/Top-N/256 KB 归令牌族 |
| R-10 | §9 测试锚点称 `upstreamStudy/index.test.js` 钉住「只忠告不合并」契约；实测全文 grep `不合并\|合并\|写盘\|advise\|忠告\|移植\|apply\|merge` 零命中 | **改正 + 登记**：锚点描述改为测试真实断言（`_walkBaseline` 三类 + 删除 200 封顶 + 不误报截断）；过度声明部分登记 B13 并说明补一条断言即可闭合但属改代码 |
| R-11 | §12 C3 写「本轮未读 `domain/deploy/publish/*.js`（5 个）」；实测该目录有 6 个文件 | **改正**：改为 6 个并逐一列名 |
| R-12 | §12 B11 写 vendored Python 选材脚本「20 余个」；实测 `core/scripts/` 下共 13 个 `.py`，且多数不是选材脚本 | **改正**：改为 13 个并逐一列名，标明仅 3 个与选材直接相关 |

### 已实测的 KNOWN-DEFECT（登记不修，由测试钉住，属现状而非提案）

`src/services/domain/structured/typeset/khy.module.json :: knownDefectsPinned` 逐条列明 9 条，本篇直接引用的最高危三条：

1. `styleTemplates.js:133-136` `resolveTemplate(null)` 交出**模块级缓存对象本体**，调用方改写即永久污染本进程后续所有 default 解析（进程级状态污染）；
2. `styleTemplates.js:109` `builtins[spec]` 无 `hasOwnProperty` 守卫 ⇒ `resolveTemplate('constructor')` 交出函数当模板、`'__proto__'` 静默退回 default，绕过「未知模板名」报错；
3. `contentSchema.js:283-286` 防呆扫描覆盖 title 与全部块文本，**却不扫 `meta`**（author/abstract/keywords）⇒ `\textbf{}` 放进 meta 长驱直入；同时 `:148-260` 只封块型不封字段，`{type:'paragraph',text:'x',fontSize:99}` 判 valid——「模型不得输出格式」的防线在**键级别是漏的**。

---

## 零硬编码原则

本域所有阈值、权重、默认值一律经 **env + 命名常量默认值**两层，默认值与旧行为逐点等价：

- **env 门 + 三值语义**：`KHY_TYPESET_EMPHASIS` 默认开（仅显式 falsy 关）、`KHY_TYPESET_BIG_HEADINGS` 默认关（仅显式 truthy 开），词表在 `_truthyDefaultOn`/`_truthyDefaultOff` 中各一份，测试逐词覆盖；
- **env + 本地 clamp**：`KHY_FS_WALK_BUDGET`（默认开，**命题 013.14 的终止性以它为前提**）、`KHY_FS_WALK_BUDGET_MS`（8000，clamp $[250,600000]$）、`KHY_UPSTREAM_STUDY_TOP`（25，$[1,500]$）、`KHY_UPSTREAM_STUDY_MAX_FILE_KB`（256，$[1,1048576]$）、`KHY_UPSTREAM_STUDY_BLOB_MB`（5，$[1,1048576]$）——不可解析时回退命名常量，绝不留魔术字面量；
- **纯命名常量**（无 env，因改变它们即改变对外契约）：`MAX_BLOCKS`/`MAX_HEADING_LEVEL`、`A4_WIDTH_EMU`/`EMU_TOLERANCE`、`MAX_CONTENT_SIZE`/`IDLE_TIMEOUT_MS`、`WRAP_COLS`/`LINES_PER_PAGE`/`TARGET_PAGES`/`MIN_LINES_PER_PAGE`、`MAX_PARA`/`MAX_PAGES`、`_MAX_NAME`、`BUCKET_BASE`、`MAX_BASELINE_ENTRIES`；
- **绝对不硬编码路径**：`findBrowser()` 从 `KHY_SOFTREG_BROWSER` / `ProgramFiles` / `PATH` 推导浏览器位置，注释明示写死盘符会让本仓自己的 `no-hardcoded-abs-path` 守卫报红；`--out-dir` 默认值由 `path.resolve(REPO_ROOT,'..','软著交付','Khy-OS')` 相对推导。
