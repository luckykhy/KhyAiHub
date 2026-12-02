// khy-canary: Khy-20261101-189-777M2MWN
'use strict';

/**
 * answerVerifier.js — 「不轻信任何模型的自报」的确定性活体复核单一真源。
 *
 * 立场(用户目标 2026-06-27):把 khyos 看成婴儿,**不信任 khyos 上运行的任何模型**
 * (gateway 路由到的 deepseek / sensenova / ollama / 本地小模型……都不可信)。本仓最有
 * 价值、最该「agent 化」的能力,正是一个可信工程师与不可信模型的根本分野:**先验证再下
 * 结论 —— 模型说出口的可验证声称,必须用确定性代码复核;被证伪的地方如实标注,绝不静默
 * 当真。** 本叶子就是这条原则的代码化:在模型答复抵达用户前,用确定性代码复核它实际写出
 * 的可证伪声称。
 *
 * 与既有「确定性真值优先于模型猜测」族(groundTruth/deterministicFacts)互补:那一族在
 * 生成**前**把真值注入系统提示词(命令模型采用);本叶子在生成**后**复核模型**实际吐出**
 * 的内容(模型可能无视注入、或在无注入处自行心算/伪造)。两段一前一后闭合「不信任模型」。
 *
 * 两类复核,均**确定性、无模型、零假阳性优先**(宁可漏报,绝不误报):
 *   ① 算式真值 —— 复用 groundTruth.computeArithmetic(精确有理数求值器)复核模型在正文里
 *      写出的等式 `<算式> = <结果>`。仅取**含强算符/括号**的高置信算式;近似(≈/约)、非
 *      终止小数(合理四舍五入)、日期/版本号一律跳过。模型写错算式(心算/浮点)即被点名。
 *   ② 动作声称 —— 复用 trajectoryProvenance/claimReconciler.reconcile,把正文里的动作声称
 *      (「已删库/测试全过/已部署」)与本次工具调用日志交叉核对;缺对应**成功**工具 → 矛盾。
 *      关键:这里对**所有**模型(含本地)都跑(既有 CLI 接线只对中转 producer 跑、跳过本地、
 *      且只写元数据不进活体答复 —— 那正是本轮要补的缺口),且把结果**带进用户可见答复**。
 *   ③ 数学解声称(T-020) —— 在既有结构化 ```khy-check 块之外,对自由散文里「可无歧义提取的
 *      单变量**线性**方程 + 紧随其后的推导式解声称(所以/解得/即 x=N)」的窄模式做有限代入
 *      复核:线性唯一根探针拦住多解/多变量/非线性(一律不碰),复用 groundTruth 的同一精确核,
 *      结果并入下方 math 通道(不新起段)。门控 KHY_MATH_PROSE_VERIFY(默认开,关 → 散文
 *      通道不动作,逐字节回退到「只认 khy-check 块」)。
 *   ④ 拦截(T-021) —— 硬确定性失败不再只挂末尾脚注(那正是 T-021 的用户可见缺陷:用户先读到
 *      错正文,纠错在末尾 VERIFY_MARKER 脚注里)。硬档三类:数学散文代入不成立(段内唯一单变量
 *      线性方程可解时给出正确解,解不出明说「勿信」)、groundTruth 算式等式与 deterministic-
 *      Facts 单位换算声称同确定性真值矛盾、factualClaimChecker DEFINITE 档(引用文件不存在/
 *      引文逐字不符,点名具体声称)。命中任一类 → 警告块(**一行 ⚠ 起头 + 大白话 + 纠正值**)
 *      **前置到正文最前**,末尾注记原样保留作审计痕迹(拦截只前置警告,不改写正文)。门控
 *      KHY_VERIFY_INTERCEPT(默认开;仅显式 0/false/off/no 关;关 → 不产出 intercept 字段与
 *      警告块,两条消费缝逐字节回退今日 APPEND 行为)。软信号(confidenceSpotCheck 的存疑/
 *      覆盖类)不升级,仍只进末尾注记,一字不改。
 *
 * 纯叶子:零 IO、确定性、绝不抛、fail-soft、单一真源(仅 require 同族纯叶子 groundTruth /
 * claimReconciler / deterministicFacts(单位换算真值),绝不另写一份算术求值器、动作词库或
 * 单位换算表)。env 门控 KHY_ANSWER_VERIFIER(默认开;仅显式 0/false/off/no 关闭;关闭后
 * verify* 返空、buildVerificationNote 返 null,接缝字节回退到「不复核」,答复逐字节不变)。
 */

const { computeArithmetic } = require('./groundTruth');

const _FALSY = new Set(['0', 'false', 'off', 'no']);

/**
 * 门控判定。默认开,仅显式 0/false/off/no 关闭。
 * @param {object} [env]
 * @returns {boolean}
 */
function isEnabled(env) {
  const v = (env || process.env || {}).KHY_ANSWER_VERIFIER;
  return !(v !== undefined && _FALSY.has(String(v).trim().toLowerCase()));
}

/**
 * 门控:KHY_VERIFY_INTERCEPT(T-021 复核拦截化)。默认开,仅显式 0/false/off/no 关。
 * 关 → 本叶不产出 intercept 字段、不组装警告块,两条消费缝逐字节回退今日 APPEND 行为。
 * @param {object} [env]
 * @returns {boolean}
 */
function _interceptEnabled(env) {
  const v = (env || process.env || {}).KHY_VERIFY_INTERCEPT;
  return !(v !== undefined && _FALSY.has(String(v).trim().toLowerCase()));
}

// 复核注记的首行标记,用于去重(接缝据此判断是否已追加过本段)。
const VERIFY_MARKER = '【khyos 确定性复核】';

// 等式 `<算式> = <结果>`:左侧为纯数值算式(数字/算符/空白/括号/千分逗号),右侧为一个
// 带可选符号、可选千分逗号与小数的数。左侧前不得紧贴字母/下划线/点(避免 `x2=...`/`v1.2=`)。
// 捕获:1=左侧算式 2=可选近似标记 3=右侧数。最多扫描有限个,绝不正则灾难性回溯。
const _EQ_RE =
  /(?<![\w.])([0-9][0-9\s.,()+\-*/^%]*[0-9)])\s*[=＝]\s*(≈|≅|约等于|约|大约|~|＝约)?\s*(-?[0-9](?:[0-9,]*[0-9])?(?:\.[0-9]+)?)/g;
const _STRONG_OP_RE = /[*/^%()]/; // 高置信算符:乘除幂模与括号
const _DATE_RE = /\b\d{4}\s*-\s*\d{1,2}\s*-\s*\d{1,2}\b/;
const _VERSION_RE = /\b\d+\.\d+\.\d+/;
const _MAX_EQ = 16;

/** 归一一个十进制数字串以便逐字符比较:去千分逗号/空白、去小数尾随零与尾随小数点。 */
function _normNum(s) {
  let t = String(s == null ? '' : s).replace(/[,\s]/g, '');
  if (t.includes('.')) {
    t = t.replace(/0+$/, '').replace(/\.$/, '');
  }
  if (t === '-0') {
    t = '0';
  }
  return t;
}

/**
 * 复核模型正文里写出的算式等式;返回被**确定性证伪**的条目(零假阳性)。
 * @param {string} text  模型答复正文
 * @param {object} [env]
 * @returns {Array<{expr:string, stated:string, exact:string}>}
 */
function verifyArithmeticClaims(text, env) {
  const out = [];
  try {
    if (!isEnabled(env)) {
      return out;
    }
    const raw = String(text == null ? '' : text);
    if (!raw) {
      return out;
    }
    const seen = new Set();
    let m;
    let scanned = 0;
    _EQ_RE.lastIndex = 0;
    while ((m = _EQ_RE.exec(raw)) !== null) {
      if (scanned >= _MAX_EQ) {
        break;
      }
      scanned += 1;
      const lhsRaw = m[1];
      const approx = m[2];
      const rhsRaw = m[3];
      if (approx) {
        continue;
      } // 模型明示近似 → 不算证伪
      const lhs = lhsRaw.trim();
      if (!_STRONG_OP_RE.test(lhs)) {
        continue;
      } // 仅取高置信算式(含 * / ^ % 或括号)
      if (_DATE_RE.test(lhs) || _VERSION_RE.test(lhs)) {
        continue;
      }
      const exprForEval = lhs.replace(/,/g, ''); // 去千分逗号再交给精确求值器
      const r = computeArithmetic(exprForEval);
      if (!r || !r.ok) {
        continue;
      }
      if (r.terminating === false) {
        continue;
      } // 非终止小数:模型四舍五入合理 → 不证伪
      const exact = _normNum(r.exact);
      const stated = _normNum(rhsRaw);
      if (!exact || !stated) {
        continue;
      }
      if (exact === stated) {
        continue;
      } // 算对了 → 不报
      const key = exprForEval.replace(/\s+/g, '') + '=' + stated;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      out.push({ expr: lhs.replace(/\s+/g, ' '), stated: String(rhsRaw).trim(), exact: r.exact });
    }
  } catch {
    /* fail-soft:复核是附加证据,出错绝不阻断答复 */
  }
  return out;
}

/**
 * 复核模型正文里的动作声称 vs 本次工具调用日志(委派既有 claimReconciler 单一真源)。
 * 与既有 CLI 接线不同:此处对**所有**模型(含本地)都跑,结果进入活体答复。
 * @param {string} text
 * @param {Array}  toolCallLog  `[{tool, params, result:{success}|success, ...}]`
 * @param {object} [env]
 * @returns {Array<{claim:string, expectedTool:string}>}
 */
function verifyActionClaims(text, toolCallLog = [], env) {
  try {
    if (!isEnabled(env)) {
      return [];
    }
    const { reconcile } = require('./domain/trajectory/trajectoryProvenance/claimReconciler');
    const r = reconcile(
      String(text == null ? '' : text),
      Array.isArray(toolCallLog) ? toolCallLog : [],
      { env }
    );
    return r && Array.isArray(r.contradictions) ? r.contradictions : [];
  } catch {
    return [];
  }
}

/**
 * 把证伪条目组装成诚实的、第一人称的用户可见复核注记(追加到答复末尾)。
 * 无证伪 → null(接缝据此不改动答复)。
 * @param {{arithmetic?:Array, action?:Array, math?:Array}} [contradictions]
 * @returns {string|null}
 */
function buildVerificationNote(contradictions = {}) {
  try {
    const arithmetic = Array.isArray(contradictions.arithmetic) ? contradictions.arithmetic : [];
    const action = Array.isArray(contradictions.action) ? contradictions.action : [];
    const math = Array.isArray(contradictions.math) ? contradictions.math : [];
    const lines = [];
    if (arithmetic.length) {
      lines.push('· 算式真值(khyos 用精确有理数运算复核,模型心算/浮点不可信):');
      for (const a of arithmetic) {
        lines.push(
          `    ${a.expr} 的确定性结果是 ${a.exact},上文写的是 ${a.stated} —— 以 ${a.exact} 为准。`
        );
      }
    }
    if (action.length) {
      lines.push('· 动作声称对不上工具记录(本次无对应的成功工具调用,请勿当作已执行):');
      for (const c of action) {
        lines.push(`    声称「${c.claim}」缺少成功的 ${c.expectedTool} 记录。`);
      }
    }
    if (math.length) {
      lines.push('· 解代入复核(khyos 用精确有理数把你给出的解代回原方程):');
      for (const f of math) {
        lines.push(
          `    代入后「${f.eqText}」左边 = ${f.lhs},右边 = ${f.rhs},两边不相等 —— 此解不满足该方程,请重解。`
        );
      }
    }
    if (!lines.length) {
      return null;
    }
    return `\n\n${VERIFY_MARKER} 我不轻信模型自报,已用确定性代码复核本次答复,发现以下可证伪之处:\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

// ── T-020: 数学自由散文复核(高置信模式有限解析,零假阳性优先)──────────────────
//
// 既有立场是「绝不解析自由散文」下的全面回避;本节只在**证伪性可机械保证**的窄模式上
// 开口:同一段内「可无歧义提取的单变量线性方程 + 紧随其后的推导式解声称(所以/解得/
// 即 x=N)」。四道护栏:
//   ① 无歧义提取:段内含该变量的单变量方程**恰好一条**,且就是回走紧邻声称的那条
//      (两条及以上 → 段内歧义,不碰;方程后置/跨段引用,不碰 —— 推导方向必须向前);
//   ② 线性唯一根:f(t)=lhs−rhs 在 t∈{0,1,2,3,1/2} 五点与仿射一致且斜率≠0。二次/多根
//      在一阶差分上露馅;含变量分母/取模的探针点求值即失败 → 一律不碰(多解情形连
//      「确认」也不给,维持现状,杜绝「 endorsement 不完整解」的假阳性);
//   ③ 同一精确核:evaluateRational / equalsUnderBindings,绝不重写求值器;
//   ④ 门控 KHY_MATH_PROSE_VERIFY(默认开),且随 mathSolvePolicy(KHY_MATH_SOLVE)
//      通道一起关。
// 残余边界(如实登记):五点探针无法区分「在探针点恰与仿射重合的高次人为构造式」——
// 现实散文不存在该形态,普通二次/三次/有理分式均被①②拦截。
// 通知语义:结果并入既有 VERIFY_MARKER 注记的 math 段(证伪)与解题复核正向确认(满足),
// 不新起段;与 khy-check 块结果按键去重,同一方程不重复点名。

/** 门控:KHY_MATH_PROSE_VERIFY(默认开;仅显式 0/false/off/no 关闭)。 */
function _proseVerifyEnabled(env) {
  const v = (env || process.env || {}).KHY_MATH_PROSE_VERIFY;
  return !(v !== undefined && _FALSY.has(String(v).trim().toLowerCase()));
}

// 解声称:推导连接词 + 单字母变量 + 精确数值(整数/小数/简单分数)。连接词与变量之间允许
// 空白/常见标点/markdown 强调符桥接;数值后紧跟 "/数字" 或 ".数字" 视为截断,不取。
const _PROSE_CLAIM_RE =
  /(?:所以|于是|因此|因而|解得|可得|得到|即|故|得|\b(?:therefore|thus|hence|so)\b)[\s，,：:（）()『』「」*]*([A-Za-z])\s*[=＝]\s*(-?(?:\d+\s*\/\s*\d+|\d+(?:\.\d+)?))(?!\s*[/.]\s*\d)/gi;
// 方程体字符(回走用):数学字符 + 横向空白;刻意不含换行/中文 —— 跨行/跨词拼接一律不取。
const _PROSE_EQ_CHAR_RE = /[0-9A-Za-z+*/^().=·\t \u3000×÷＝＋（）－-]/;
// 连接词与方程之间的桥接间隙:空白 + 常见标点/引用/markdown 符号(不含字母数字)。
const _PROSE_GAP_RE = /[\s，,、;；:：.。!！?？*"'‘’“”()（）\-–—·»>【】[\]]/;
// 段内方程候选扫描:一段连续方程体字符(逐段独立扫描,供无歧义判定);起始含 '-' 以对齐
// 回走提取(负系数开头方程两侧必须看到同一条方程,否则判不一致跳过)。
const _PROSE_EQ_SPAN_RE = /[0-9A-Za-z(-][0-9A-Za-z+*/^().=·\t \u3000×÷＝＋（）－-]{0,100}/g;
const _MAX_PROSE_CLAIMS = 8;
const _MAX_PROSE_EQS = 24;
const _MAX_PROSE_EQ_LEN = 80;

/** 全角/常见变体归一(与 groundTruth._normalizeExpr 同族映射的本地一份;该函数未导出)。 */
function _normalizeProseMath(s) {
  return String(s || '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[×∗·＊]/g, '*')
    .replace(/[÷／]/g, '/')
    .replace(/＋/g, '+')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[−–—－]/g, '-')
    .replace(/＝/g, '=')
    .replace(/．/g, '.');
}

/** 去重键:归一后剥掉空白与显式乘号(块内 "2*x-3=7" 与散文 "2x-3=7" 同键)。 */
function _proseEqKey(s) {
  return _normalizeProseMath(s).replace(/[\s*]/g, '');
}

/**
 * 校验并归一一个候选方程。恰好一个等号、不含不等号、字母全部为同一变量、
 * 非平凡(归一后除等号外须含算符 —— 排除把上一条声称 "x=5" 误读成方程)、
 * 隐式乘法补 *(求值器要求显式乘号,2x → 2*x)。任何不满足 → null(不碰)。
 */
function _parseProseEquation(rawEq) {
  try {
    const norm = _normalizeProseMath(rawEq).trim();
    if (!norm || norm.length < 3 || norm.length > _MAX_PROSE_EQ_LEN) {
      return null;
    }
    if ((norm.match(/=/g) || []).length !== 1 || /[<>]/.test(norm)) {
      return null;
    }
    const parts = norm.split('=');
    const lhs = parts[0].trim();
    const rhs = parts[1].trim();
    if (!lhs || !rhs) {
      return null;
    }
    const letters = norm.match(/[A-Za-z]/g) || [];
    if (!letters.length) {
      return null; // 纯数值等式归 verifyArithmeticClaims 管,散文解通道不碰
    }
    // 裸变量一侧 = 解声称的尾巴("x=5"/"x=5/2"/"x=0.5")或平凡式,不是待解方程 → 不碰。
    // 这条同时保证声称尾巴不会被段内扫描误收为候选(否则分数/小数声称全因"段内两条
    // 方程"的歧义守卫而漏检)。
    if (/^[A-Za-z]$/.test(lhs) || /^[A-Za-z]$/.test(rhs)) {
      return null;
    }
    const evalForm = norm.replace(/(\d)(?=[A-Za-z(])/g, '$1*');
    if (!/[+*/^%()-]/.test(evalForm.replace('=', ''))) {
      return null; // 平凡式 "x=5" 型 → 不碰
    }
    // lhs/rhs 必须取自 evalForm(补过显式乘号)——求值器要求显式乘法,拿 norm 原串
    // (如 "2x-3")会在 tokenizer 处静默解析失败 → 全部探针 null → 永远不动作。
    const efParts = evalForm.split('=');
    return {
      evalForm,
      display: `${lhs}=${rhs}`,
      lhs: efParts[0].trim(),
      rhs: efParts[1].trim(),
      varSet: new Set(letters),
    };
  } catch {
    return null;
  }
}

/** 从声称匹配起点向前回走提取紧邻方程:先吃桥接间隙,再回走方程体(≤80 字符)。 */
function _extractEquationBefore(text, matchStart) {
  try {
    let i = matchStart - 1;
    while (i >= 0 && _PROSE_GAP_RE.test(text[i])) {
      i--;
    }
    if (i < 0) {
      return '';
    }
    let j = i;
    let steps = 0;
    while (j >= 0 && steps < _MAX_PROSE_EQ_LEN && _PROSE_EQ_CHAR_RE.test(text[j])) {
      j--;
      steps++;
    }
    return text.slice(j + 1, i + 1).trim();
  } catch {
    return '';
  }
}

// 对 evaluateRational 的 n/d 字符串做 BigInt 精确四则(分母恒正 —— groundTruth._rat 归一保证)。
function _ratFromEval(r) {
  return r && r.ok ? { n: BigInt(r.n), d: BigInt(r.d) } : null;
}
function _ratSub(a, b) {
  return { n: a.n * b.d - b.n * a.d, d: a.d * b.d };
}
function _ratAdd(a, b) {
  return { n: a.n * b.d + b.n * a.d, d: a.d * b.d };
}
function _ratScale(a, k) {
  return { n: a.n * BigInt(k), d: a.d };
}
function _ratDivInt(a, k) {
  return { n: a.n, d: a.d * BigInt(k) };
}
function _ratEqual(a, b) {
  return a.n * b.d === b.n * a.d;
}
function _ratIsZero(a) {
  return a.n === 0n;
}
function _ratGcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * f(t)=lhs−rhs 在绑定 var=t 处的精确有理数值(任一侧求值失败 → null)。
 * 探针与求根共用同一求值口径(单一真源,不各写一份)。
 */
function _ratEvalDiffAt(gt, lhsExpr, rhsExpr, varName, lit) {
  try {
    const a = _ratFromEval(gt.evaluateRational(lhsExpr, { [varName]: lit }));
    const b = _ratFromEval(gt.evaluateRational(rhsExpr, { [varName]: lit }));
    return a && b ? _ratSub(a, b) : null;
  } catch {
    return null;
  }
}

/**
 * 线性唯一根探针:f(t)=lhs−rhs(绑定 var=t)须在 t∈{0,1,2,3,1/2} 与仿射 a+b·t 一致且
 * b≠0。任何探针点求值失败(变量分母/非整取模/越界)→ false(不碰)。恒等式(斜率 0)
 * → false(无穷多解,不碰)。
 */
function _probeLinearUniqueRoot(gt, lhsExpr, rhsExpr, varName) {
  try {
    const evalAt = (lit) => _ratEvalDiffAt(gt, lhsExpr, rhsExpr, varName, lit);
    const f0 = evalAt('0');
    const f1 = evalAt('1');
    const f2 = evalAt('2');
    const f3 = evalAt('3');
    const fh = evalAt('1/2');
    if (!f0 || !f1 || !f2 || !f3 || !fh) {
      return false;
    }
    const slope = _ratSub(f1, f0);
    if (_ratIsZero(slope)) {
      return false;
    }
    return (
      _ratEqual(f2, _ratAdd(f0, _ratScale(slope, 2))) &&
      _ratEqual(f3, _ratAdd(f0, _ratScale(slope, 3))) &&
      _ratEqual(fh, _ratAdd(f0, _ratDivInt(slope, 2)))
    );
  } catch {
    return false;
  }
}

/**
 * 段内唯一单变量线性方程的确定性解:探针已证 f(t)=lhs−rhs 为仿射且斜率≠0,
 * 唯一根 = −f(0)/slope(精确有理数,B 恒正)。求值失败 → null(拦截时明说「勿信」)。
 */
function _proseEquationRoot(gt, lhsExpr, rhsExpr, varName) {
  try {
    const evalAt = (lit) => _ratEvalDiffAt(gt, lhsExpr, rhsExpr, varName, lit);
    const f0 = evalAt('0');
    const f1 = evalAt('1');
    if (!f0 || !f1) {
      return null;
    }
    const slope = _ratSub(f1, f0);
    if (_ratIsZero(slope)) {
      return null;
    }
    let n = -f0.n * slope.d;
    let d = f0.d * slope.n;
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = _ratGcd(n < 0n ? -n : n, d);
    if (g > 0n) {
      n /= g;
      d /= g;
    }
    return { n, d };
  } catch {
    return null;
  }
}

/** 有理数根格式化:整数 → "5";分数 → "5/2"。null → null(不可解)。 */
function _formatRoot(rat) {
  if (!rat) {
    return null;
  }
  try {
    return rat.d === 1n ? String(rat.n) : `${rat.n}/${rat.d}`;
  } catch {
    return null;
  }
}

/** 收集段内单变量方程候选(上限 _MAX_PROSE_EQS;供无歧义判定与紧邻配对一致性比对)。 */
function _collectProseEquations(para) {
  const out = [];
  let scanned = 0;
  _PROSE_EQ_SPAN_RE.lastIndex = 0;
  let span;
  while ((span = _PROSE_EQ_SPAN_RE.exec(para)) !== null) {
    if (scanned >= _MAX_PROSE_EQS) {
      break;
    }
    scanned += 1;
    const parsed = _parseProseEquation(span[0]);
    if (parsed && parsed.varSet.size === 1) {
      out.push(parsed);
    }
  }
  return out;
}

/**
 * 复核一条「方程 + 解声称」对(护栏①②③在此收口);实际写入 confirmed/falsified → true。
 * 四个 continue 位点对应四类不碰:段内歧义 / 紧邻配对失败 / 非线性多解 / 无法精确求值。
 */
function _verifyProseClaim(result, para, claim, cands, gt, confirmedKeys, falsifiedKeys) {
  const varName = claim[1];
  const value = claim[2].replace(/\s+/g, '');
  const own = cands.filter((c) => c.varSet.has(varName));
  if (own.length !== 1) {
    return false; // 段内无/多条该变量方程 → 无歧义提取失败,不碰
  }
  const paired = _parseProseEquation(_extractEquationBefore(para, claim.index));
  if (!paired || paired.evalForm !== own[0].evalForm) {
    return false; // 声称前没有紧邻方程(或与段内唯一候选不一致) → 推导方向不明,不碰
  }
  if (!_probeLinearUniqueRoot(gt, paired.lhs, paired.rhs, varName)) {
    return false; // 多解/非线性/无法精确求值 → 一律不碰(维持现状)
  }
  const r = gt.equalsUnderBindings(paired.lhs, paired.rhs, { [varName]: value });
  if (!r || !r.ok) {
    return false;
  }
  const eqText = `${paired.display}（${varName}=${value}）`;
  if (r.equal) {
    const key = _proseEqKey(paired.display);
    if (!confirmedKeys.has(key)) {
      confirmedKeys.add(key);
      result.confirmed.push({ eqText });
      result.ran = true;
      return true;
    }
    return false;
  }
  const key = _proseEqKey(paired.display) + '|' + r.lhs + '|' + r.rhs;
  if (!falsifiedKeys.has(key)) {
    falsifiedKeys.add(key);
    // T-021:散文通道证伪属硬档。prose:true 标记来源(块通道证伪不升级为拦截),
    // correct=段内唯一单变量线性方程的确定性解(可解时给纠正值,求值失败 → null)。
    result.falsified.push({
      eqText,
      lhs: r.lhs,
      rhs: r.rhs,
      prose: true,
      varName,
      correct: _formatRoot(_proseEquationRoot(gt, paired.lhs, paired.rhs, varName)),
    });
    result.ran = true;
    return true;
  }
  return false;
}

/** 扫一段散文,复核其中全部「方程 + 解声称」高置信对;返回本次扫描的声称条数。 */
function _verifyProseParagraph(result, para, gt, confirmedKeys, falsifiedKeys, claimsSeen) {
  let scanned = 0;
  const cands = _collectProseEquations(para);
  _PROSE_CLAIM_RE.lastIndex = 0;
  let claim;
  while ((claim = _PROSE_CLAIM_RE.exec(para)) !== null) {
    if (claimsSeen + scanned >= _MAX_PROSE_CLAIMS) {
      break;
    }
    scanned += 1;
    _verifyProseClaim(result, para, claim, cands, gt, confirmedKeys, falsifiedKeys);
  }
  return scanned;
}

/**
 * T-020 主入口:复核散文里「方程 + 解声称」高置信对,就地并入 result(mathSolvePolicy.
 * verifySolution 的返回形态),与块结果按键去重。绝不抛;任何不确定 → 不动作。
 */
function _verifyProseSolutionsInto(result, text, env) {
  try {
    if (!result || !Array.isArray(result.confirmed) || !Array.isArray(result.falsified)) {
      return;
    }
    if (!_proseVerifyEnabled(env)) {
      return;
    }
    let gt;
    try {
      gt = require('./groundTruth');
    } catch {
      return;
    }
    if (
      typeof gt.evaluateRational !== 'function' ||
      typeof gt.equalsUnderBindings !== 'function'
    ) {
      return;
    }
    const raw = String(text == null ? '' : text);
    if (!raw) {
      return;
    }
    // 代码块/行内码不是散文(示例字样会污染),置空后再扫描(与 mathSolvePolicy 同一真源)。
    const prose = require('../utils/stripCodeSpans')(raw);
    if (!prose.trim()) {
      return;
    }
    const confirmedKeys = new Set(
      (result.confirmed || []).map((c) => _proseEqKey((c && c.eqText) || ''))
    );
    const falsifiedKeys = new Set(
      (result.falsified || []).map(
        (f) => _proseEqKey((f && f.eqText) || '') + '|' + ((f && f.lhs) || '') + '|' + ((f && f.rhs) || '')
      )
    );
    let claimsSeen = 0;
    for (const para of prose.split(/\n{2,}/)) {
      if (claimsSeen >= _MAX_PROSE_CLAIMS) {
        break;
      }
      claimsSeen += _verifyProseParagraph(
        result,
        para,
        gt,
        confirmedKeys,
        falsifiedKeys,
        claimsSeen
      );
    }
  } catch {
    /* fail-soft:复核是附加证据,出错绝不阻断答复 */
  }
}

/**
 * 复核模型答复里「解方程/方程组」声明的解(委派 mathSolvePolicy + groundTruth 精确有理数核)。
 * 消费模型吐出的结构化 ```khy-check 块;T-020 起另对自由散文里「可无歧义提取的单变量线性
 * 方程 + 推导式解声称」的窄模式做有限代入复核(见上方块注释,零假阳性优先)。门控由
 * mathSolvePolicy 自管(KHY_MATH_SOLVE);本叶子门控关时一并跳过。
 * @returns {{ran:boolean, confirmed:Array, falsified:Array}}
 */
function _verifySolutions(text, env) {
  try {
    const m = require('./mathSolvePolicy');
    if (typeof m.verifySolution !== 'function' || typeof m.isEnabled !== 'function') {
      return { ran: false, confirmed: [], falsified: [] };
    }
    if (!m.isEnabled(env)) {
      return { ran: false, confirmed: [], falsified: [] };
    }
    const result = m.verifySolution(text, env);
    // T-020:散文高置信对并入同一 math 通道(KHY_MATH_PROSE_VERIFY 关 → 不动作,逐字节回退)。
    _verifyProseSolutionsInto(result, text, env);
    return result;
  } catch {
    return { ran: false, confirmed: [], falsified: [] };
  }
}

// ── T-021:硬确定性失败拦截(警告块前置,末尾注记保留作审计痕迹)──────────────────
//
// 接缝今日行为是 APPEND(证伪只挂末尾 VERIFY_MARKER 脚注):用户先读到错正文,纠错在脚注
// 里(T-021 缺陷)。本节把**硬确定性失败**升级为「警告块前置到正文最前」,软信号不动。
// 硬档三系(均确定性、零假阳性优先):
//   ① math-prose   散文通道解代入不成立(段内唯一单变量线性方程,可解时带正确解);
//   ② groundTruth / deterministicFacts 正文等式与单位换算声称同确定性真值矛盾
//      (groundTruth.computeArithmetic / deterministicFacts._convertUnit 同一精确核);
//   ③ factualClaim  factualClaimChecker DEFINITE 档(引用文件不存在/引文逐字不符,
//      点名具体声称)—— 该叶在接缝侧运行,findings 由消费缝传入 buildInterceptWarning。
// 拦截只前置警告、**不改写正文**(不当答案改写器);纠正值只在确定性可解时给。
// 只产拦截块、不产末尾注记的只有单位换算一档(新检查,无今日行为要保留);
// KHY_VERIFY_INTERCEPT 关 → 整节不动作,两缝逐字节回退今日 APPEND 行为。

const _INTERCEPT_MAX_PER_TIER = 8;
const _MAX_UNIT_CLAIMS = 8;
// 一行 ⚠ 起头 + 一句大白话(风格对齐仓库既有 VERIFY_MARKER 注记与长度截断警示)。
const _INTERCEPT_HEAD =
  '⚠ khyos 确定性复核:下面这段回复里有确定性错误,请勿直接采用正文说法,以本条纠正为准(逐条记录见文末注记)。';

/** 取 deterministicFacts 真值源(require + 门 + 查表齐备才返 df);不可用 → null。 */
function _deterministicFactsSource(env) {
  try {
    const df = require('./deterministicFacts');
    if (!df || typeof df._convertUnit !== 'function' || !df.isEnabled(env)) {
      return null;
    }
    return df._UNIT_LOOKUP ? df : null;
  } catch {
    return null;
  }
}

/**
 * 单条单位换算声称的核对:与权威真值不符 → 条目(含纠正值);相符 / 触护栏 → null。
 * 护栏:量纲不同 / 同单位 / data 量纲(活约定争议)/ 非终止小数(模型合理四舍五入)。
 */
function _unitClaimVerdict(m, lookup, df, seen) {
  try {
    const num1 = m[1].replace(/,/g, '');
    const num2 = m[3].replace(/,/g, '');
    const from = lookup[m[2].toLowerCase()];
    const to = lookup[m[4].toLowerCase()];
    if (!from || !to) {
      return null;
    }
    if (from.dim !== to.dim || from.canonical === to.canonical) {
      return null;
    }
    if (from.dim === 'data') {
      return null; // KB=1000/KiB=1024 活约定争议,不收(见上方护栏注释)
    }
    const truth = df._convertUnit(num1, from, to);
    if (truth === null || String(truth).includes('…')) {
      return null; // 非终止小数:模型四舍五入合理 → 不碰
    }
    const key = `${num1}|${from.canonical}|${to.canonical}|${num2}`;
    if (seen.has(key)) {
      return null;
    }
    seen.add(key);
    if (_normNum(truth) === _normNum(num2)) {
      return null; // 换算正确 → 不报
    }
    return {
      num: m[1],
      fromLabel: from.label,
      toLabel: to.label,
      stated: m[3],
      exact: String(truth),
    };
  } catch {
    return null;
  }
}

/**
 * 单位换算声称复核(T-021 硬档 deterministicFacts 半):对正文里
 * 「<数值><单位> <等值连接词> <数值><单位>」的换算声称,用 deterministicFacts 的同一
 * _convertUnit 精确核求真值再比对(护栏见 _unitClaimVerdict)。代码块/行内码不是散文,
 * 置空后再扫。三重门:本叶主门(KHY_ANSWER_VERIFIER)+ 真值源门(KHY_DETERMINISTIC_FACTS)
 * + 拦截门(KHY_VERIFY_INTERCEPT)。
 * @param {string} text
 * @param {object} [env]
 * @returns {Array<{num:string, fromLabel:string, toLabel:string, stated:string, exact:string}>}
 */
function verifyUnitConversionClaims(text, env) {
  const out = [];
  try {
    if (!isEnabled(env) || !_interceptEnabled(env)) {
      return out;
    }
    const df = _deterministicFactsSource(env);
    if (!df) {
      return out;
    }
    const raw = String(text == null ? '' : text);
    if (!raw.trim()) {
      return out;
    }
    const prose = require('../utils/stripCodeSpans')(raw);
    if (!prose.trim()) {
      return out;
    }
    const re = _unitClaimRe(df._UNIT_LOOKUP);
    if (!re) {
      return out;
    }
    const seen = new Set();
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(prose)) !== null) {
      if (out.length >= _MAX_UNIT_CLAIMS) {
        break;
      }
      const claim = _unitClaimVerdict(m, df._UNIT_LOOKUP, df, seen);
      if (claim) {
        out.push(claim);
      }
    }
  } catch {
    /* fail-soft:拦截是附加证据,出错绝不阻断答复 */
  }
  return out;
}

// 单位/连接词正则片段懒构造(单位表以 deterministicFacts._UNIT_LOOKUP 为单一真源,
// ascii 别名加词边界、按长度降序保证「千米」先于「米」)。数值上限 15 位防 ReDoS
// (与 deterministicFacts._UNIT_RE 同一纪律),允许千分逗号。
let _UNIT_CLAIM_RE = null;
function _unitClaimRe(lookup) {
  try {
    if (_UNIT_CLAIM_RE) {
      return _UNIT_CLAIM_RE;
    }
    const escapeRegExp = require('../utils/escapeRegExp');
    const unitAlt = Object.keys(lookup)
      .map((a) => {
        const esc = escapeRegExp(a);
        return { a, re: /[a-zA-Z]/.test(a) ? `(?<![a-zA-Z])${esc}(?![a-zA-Z])` : esc };
      })
      .sort((x, y) => y.a.length - x.a.length)
      .map((p) => p.re)
      .join('|');
    const connAlt = '等于|是|相当于|折合成|折合为|折合|换算成|换算为|转换成|转换为|=|＝|→';
    const num = '(\\d{1,15}(?:,\\d{3})*(?:\\.\\d{1,15})?)';
    _UNIT_CLAIM_RE = new RegExp(
      `${num}\\s*(${unitAlt})\\s*(?:${connAlt})\\s*${num}\\s*(${unitAlt})`,
      'gi'
    );
    return _UNIT_CLAIM_RE;
  } catch {
    return null;
  }
}

/** 数学散文档拦截行:代入不成立 + (可解时)确定性正确解;解不出明说「勿信」。 */
function _mathInterceptLines(math) {
  const lines = [];
  try {
    const falsified = (math && Array.isArray(math.falsified) ? math.falsified : []).filter(
      (f) => f && f.prose === true
    );
    for (const f of falsified.slice(0, _INTERCEPT_MAX_PER_TIER)) {
      const base = `· 数学解代入不成立:「${f.eqText}」代回后左边 = ${f.lhs}、右边 = ${f.rhs},两边不相等`;
      lines.push(
        f.correct
          ? `${base} —— 该方程的唯一解是 ${f.varName || 'x'}=${f.correct}。`
          : `${base} —— 该解不满足方程,勿信。`
      );
    }
  } catch {
    /* fail-soft */
  }
  return lines;
}

/** groundTruth 档拦截行:正文算式等式 vs 精确有理数真值。 */
function _arithInterceptLines(arithmetic) {
  const lines = [];
  try {
    const arr = Array.isArray(arithmetic) ? arithmetic : [];
    for (const a of arr.slice(0, _INTERCEPT_MAX_PER_TIER)) {
      lines.push(
        `· 算式真值:${a.expr} 的确定性结果是 ${a.exact},上文写的是 ${a.stated} —— 以 ${a.exact} 为准。`
      );
    }
    if (arr.length > _INTERCEPT_MAX_PER_TIER) {
      lines.push(`· (另有 ${arr.length - _INTERCEPT_MAX_PER_TIER} 条算式证伪,见文末复核注记)`);
    }
  } catch {
    /* fail-soft */
  }
  return lines;
}

/** deterministicFacts 档拦截行:单位换算声称 vs 权威真值(该档只进拦截块,无末尾注记)。 */
function _unitInterceptLines(answer, env) {
  try {
    return verifyUnitConversionClaims(answer, env).map(
      (u) =>
        `· 单位换算:${u.num} ${u.fromLabel} 折合 ${u.exact} ${u.toLabel},上文写的是 ${u.stated} ${u.toLabel} —— 以 ${u.exact} ${u.toLabel} 为准。`
    );
  } catch {
    return [];
  }
}

/** factualClaim 档拦截行:DEFINITE findings 点名具体声称(软档 finding 不进)。 */
function _factualInterceptLines(findings) {
  const lines = [];
  try {
    const arr = (Array.isArray(findings) ? findings : []).filter((f) => f && f.definite === true);
    for (const f of arr.slice(0, _INTERCEPT_MAX_PER_TIER)) {
      if (f.status === 'mismatched') {
        lines.push(
          `· 引文与文件不符:「${f.claim}」—— 与 ${f.target} 的正文逐字比对不命中,请以文件实际内容为准。`
        );
      } else {
        lines.push(
          `· 引用不存在:「${f.claim}」—— ${f.target} 在仓库核对基准内未找到,该引用不可信。`
        );
      }
    }
    if (arr.length > _INTERCEPT_MAX_PER_TIER) {
      lines.push(`· (另有 ${arr.length - _INTERCEPT_MAX_PER_TIER} 条同类证伪,见文末复核注记)`);
    }
  } catch {
    /* fail-soft */
  }
  return lines;
}

/** 组装警告块:一段首行(⚠ 起头)+ 各档行。无任何行 → null。 */
function _assembleIntercept(sections) {
  const lines = [];
  const tiers = [];
  for (const s of Array.isArray(sections) ? sections : []) {
    if (!s || !Array.isArray(s.lines) || !s.lines.length) {
      continue;
    }
    tiers.push(s.tier);
    for (const l of s.lines) {
      lines.push(l);
    }
  }
  if (!lines.length) {
    return null;
  }
  return { block: `${_INTERCEPT_HEAD}\n${lines.join('\n')}`, tiers };
}

/**
 * T-021 拦截入口(两条消费缝无条件调用):有硬确定性失败 → 返回警告块文本;无 → null。
 * 门控 KHY_VERIFY_INTERCEPT 关 → 恒 null(接缝据此逐字节回退今日 APPEND 行为)。
 * @param {object} input
 * @param {string}  [input.answer]          答复正文(deterministicFacts 档扫描用)
 * @param {Array}   [input.arithmetic]      verifyAnswer 的算式证伪条目
 * @param {object}  [input.math]            verifyAnswer 的 math 结果(散文证伪带 prose:true)
 * @param {Array}   [input.factualDefinite] factualClaimChecker DEFINITE 档 findings(接缝传入)
 * @param {object}  [input.env]
 * @returns {string|null}
 */
function buildInterceptWarning({ answer = '', arithmetic, math, factualDefinite, env } = {}) {
  try {
    if (!_interceptEnabled(env)) {
      return null;
    }
    const assembled = _assembleIntercept([
      { tier: 'math-prose', lines: _mathInterceptLines(math) },
      { tier: 'groundTruth', lines: _arithInterceptLines(arithmetic) },
      { tier: 'deterministicFacts', lines: _unitInterceptLines(answer, env) },
      { tier: 'factualClaim', lines: _factualInterceptLines(factualDefinite) },
    ]);
    return assembled ? assembled.block : null;
  } catch {
    return null;
  }
}

/**
 * 复核一条模型答复:算式真值 + (可选)动作声称对账 + 解方程代入复核,组装成注记。
 * T-021 起另产 intercept 字段(硬确定性失败的警告块文本+档位;门关/无硬失败 → null)。
 * @param {object} input
 * @param {string}  input.answer        模型答复正文
 * @param {Array}   [input.toolCallLog] 本次工具调用日志(动作声称对账所需)
 * @param {boolean} [input.actions]     是否做动作声称对账(纯聊天无工具日志时传 false)
 * @param {object}  [input.env]
 * @returns {{arithmetic:Array, action:Array, math:object, note:string|null, intercept:{block:string,tiers:Array<string>}|null}}
 */
function verifyAnswer({ answer = '', toolCallLog = [], actions = true, env } = {}) {
  if (!isEnabled(env)) {
    return {
      arithmetic: [],
      action: [],
      math: { ran: false, confirmed: [], falsified: [] },
      note: null,
      intercept: null,
    };
  }
  const arithmetic = verifyArithmeticClaims(answer, env);
  const action = actions ? verifyActionClaims(answer, toolCallLog, env) : [];
  const math = _verifySolutions(answer, env);
  // 证伪段(算式/动作/解代入失败)同归一个 VERIFY_MARKER 注记,单一去重锚点。
  const falsifiedNote = buildVerificationNote({ arithmetic, action, math: math.falsified });
  // 正向确认:仅在本次**没有任何**证伪时,才给「解经确定性验证为真 ✓」(避免与失败信息冲突)。
  let confirmNote = null;
  if (
    !arithmetic.length &&
    !action.length &&
    !(math.falsified || []).length &&
    (math.confirmed || []).length
  ) {
    try {
      confirmNote = require('./mathSolvePolicy').buildSolutionConfirmation(math);
    } catch {
      confirmNote = null;
    }
  }
  const note = [falsifiedNote, confirmNote].filter(Boolean).join('') || null;
  // T-021:硬确定性失败 → 拦截字段(警告块文本+档位)。门控 KHY_VERIFY_INTERCEPT 关 →
  // null;factualClaimChecker DEFINITE 档由消费缝经 buildInterceptWarning 并入(该叶在
  // 接缝侧运行,不进本函数)。绝不抛:拦截失败不影响 note 与上方各字段。
  let intercept = null;
  try {
    if (_interceptEnabled(env)) {
      intercept = _assembleIntercept([
        { tier: 'math-prose', lines: _mathInterceptLines(math) },
        { tier: 'groundTruth', lines: _arithInterceptLines(arithmetic) },
        { tier: 'deterministicFacts', lines: _unitInterceptLines(answer, env) },
      ]);
    }
  } catch {
    intercept = null;
  }
  return { arithmetic, action, math, note, intercept };
}

module.exports = {
  isEnabled,
  VERIFY_MARKER,
  verifyArithmeticClaims,
  verifyActionClaims,
  buildVerificationNote,
  verifyAnswer,
  buildInterceptWarning,
  verifyUnitConversionClaims,
};
