'use strict';

/**
 * factualClaimChecker.js — 事实性声称与引用的确定性复核叶子(台账 T-016/T-017/T-018)。
 *
 * answerVerifier 只覆盖三类可计算声称(算式等式/动作声称/结构化 khy-check 块);事实性
 * 声称——版本行为、路径+行号、引用来源——没有生成后复核层:模型写「根据 docs/X.md」
 * 而该文件不存在、「引用」某段话实为编造、「v2 起废弃」纯属心造,均直接抵达用户。本叶子
 * 在答复抵达用户前,用**受限模式**识别高置信事实声称,并对**调用方注入的只读核对源**核对:
 *
 *   ① path-claim    仓内相对路径+行号(src/foo.js:42 / 第 42 行)——存在性 + 行号区间内容
 *   ② version-claim 版本号+行为词(v2 起废弃/移除/改名/默认)——对注入 versionCatalog 存在性核对
 *   ③ citation      引用框架(根据/参见/引用…)+仓内相对路径——存在性;句内带引文时做
 *                   归一空白后的逐字包含核对(T-018 quote-existence)
 *
 * 零假阳性底线(与 answerVerifier 同纪律):**查不到 ≠ 证伪**。路径不存在、行号区间无
 * 内容、版本不在登记表 → 一律标 unverified(未经核对);只有「句内有成对引文且文件正文
 * 可读、归一空白后逐字不命中」这一种有正文本可对照的情形才标 mismatched(与文件不符)。
 * 绝不产出 falsified —— 证伪判定权留给有正本的核对,不在本叶子。
 *
 * T-021 硬/软分档(intercept 用,status 词汇不变,最小 diff):findings 带 definite 布尔
 * 字段标记**可证伪硬档**——① mismatched(引文逐字不符,有正本对照);② 路径/引用未找到
 * 且读取器已注入并实查未命中(exists:false,已在仓库基准内查找)。其余(未注入读取器 /
 * 超限跳过 / 内容不可读 / 行号越界或区间为空 / 版本未登记 / 引用核对上限)→ definite
 * 缺失或 false,属软档:只进末尾 VERIFY_MARKER 注记,不升级为前置警告(防误报扰民)。
 * 硬档 findings 由 answerVerifier.buildInterceptWarning 组装成正文前的 ⚠ 警告块
 * (点名具体声称),末尾注记仍原样保留作审计痕迹。
 *
 * 纯叶子:零 IO(不 require fs)、确定性、绝不抛;核对源全部由调用方注入(同步):
 *   deps.fileReader(path)    → { exists:boolean, content:string|null } | null
 *   deps.versionCatalog(ver) → { known:boolean, note?:string } | null
 * 门控 KHY_FACTUAL_CLAIM_CHECK(默认开;仅显式 0/false/off/no 关;优先 flagRegistry,
 * 不可用回退本地 CANON —— 与 confidenceCalibration 同款)。关 → recognize/verify 返空、
 * buildFactCheckNote 返 null,接缝字节回退到「不复核」。
 *
 * 注记锚与 answerVerifier.VERIFY_MARKER 同一真源(【khyos 确定性复核】);接线时应与
 * answerVerifier 在同一收尾接缝合并成一段(见汇报的接线方案),不双开两段同头注记。
 */

// ── 注记锚:单一真源是 answerVerifier.VERIFY_MARKER,require 失败时本地同值兜底
// (两处字面必须逐字节一致,接缝去重依赖它)。
let _VERIFY_MARKER = '【khyos 确定性复核】';
try {
  const _av = require('./answerVerifier');
  if (_av && typeof _av.VERIFY_MARKER === 'string' && _av.VERIFY_MARKER) {
    _VERIFY_MARKER = _av.VERIFY_MARKER;
  }
} catch {
  /* 复用失败 → 本地同值兜底 */
}

// ── 门控(默认开;flagRegistry 优先,不可用回退本地 CANON)────────────────────
const _FALSY = new Set(['0', 'false', 'off', 'no']);

function isEnabled(env) {
  const e = env || process.env || {};
  try {
    const reg = require('./flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_FACTUAL_CLAIM_CHECK', e);
    }
  } catch {
    /* 注册表不可用 → 本地回退 */
  }
  const v = e.KHY_FACTUAL_CLAIM_CHECK;
  return !(v !== undefined && _FALSY.has(String(v).trim().toLowerCase()));
}

// ── 受限识别模式(高置信;零假阳性优先)───────────────────────────────────────
// 仓内相对路径核:白名单前缀目录,或任意相对段+白名单扩展名结尾。段字符含 CJK
// (仓内目录名含中文);不含反斜杠/盘符/协议 —— 绝对路径与 URL 天然排除。
const _REPO_DIR_SRC =
  'src|docs|runtime|delivery|scripts|works|tests|apps|packages|config|entries|tools|libs|public|assets|examples|contracts';
const _EXT_SRC =
  'js|mjs|cjs|ts|tsx|jsx|py|pyi|md|markdown|json|json5|jsonl|ya?ml|toml|vue|css|scss|less|html?|sh|bat|cmd|ps1|psm1|sql|rs|go|java|kt|swift|rb|php|c|h|cpp|hpp|cs|txt|csv|ini|cfg|conf|lock|proto|mbt';
const _SEG = '[\\w.\\-\\u3400-\\u4dbf\\u4e00-\\u9fff]';
// 目录白名单必须自包一层 (?:…):裸交替会让 `/段+` 只粘在最后一个词上,
// 「docs/README.md」就退化成抓到裸「docs」(2026-11-22 首轮测试实测)。
const _PATH_BODY_SRC = `(?:(?:${_REPO_DIR_SRC})/${_SEG}+(?:/${_SEG}+)*|${_SEG}+(?:/${_SEG}+)*\\.(?:${_EXT_SRC}))`;
// 匹配点前不得紧贴词字符/路径分隔记号(阻断 https://… 与 @包名、a.b.js 中段起配,
// 反斜杠挡 Windows 盘符路径的中段起配)。刻意不含冒号:「详见:docs/x.md」这类带冒号
// 引导的引用仍可命中(URL 由 '/' 兜住)。
const _NOT_BEFORE = '[\\w@.\\-/#~\\\\]';

// ① 路径+行号(存在性/内容声称):src/foo.js:42、src/foo.js:42-48、src/foo.js 第 42 行
const _PATH_LINE_RE = new RegExp(
  `(?<!${_NOT_BEFORE})(${_PATH_BODY_SRC})\\s*[:：]\\s*(\\d{1,5})(?:\\s*[-~]\\s*(\\d{1,5}))?`,
  'g'
);
const _PATH_LINE_CN_RE = new RegExp(
  `(?<!${_NOT_BEFORE})(${_PATH_BODY_SRC})\\s*的?\\s*第\\s*(\\d{1,5})\\s*行`,
  'g'
);

// ③ 引用框架 + 路径(不带行号):根据/参见/引用… 仅允许紧邻空白或引号后接路径,
// 零假阳性 —— 「根据用户的要求,我们改了 src/a.js」这类远距离共现不命中。
const _CITE_FRAME_SRC =
  '根据|参见|參見|详见|詳見|参考|參考|引自|引用自|引用|来源|來源|出处|出處|依据|基於|基于|出自|摘自|见|per|see|according to|as documented in|as described in|as shown in';
const _CITATION_RE = new RegExp(
  `(?:${_CITE_FRAME_SRC})\\s*[\\s:：]?\\s*[「『“]?\\s*(?<!${_NOT_BEFORE})(${_PATH_BODY_SRC})`,
  'gi'
);

// ② 版本 token(v2 / v1.6.3 / 3.12;两位数字段或 v 前缀,纯单数字不取——避开行号/序数)。
const _VERSION_TOKEN_RE = /\b(?:[vV]\d{1,3}(?:\.\d{1,3}){0,2}|\d{1,4}\.\d{1,4}(?:\.\d{1,4})?)\b/g;
// 版本行为词:token ±24 字窗内出现才算版本行为声称(窗口收紧,压 FP)。
const _VERSION_ACTION_RE =
  /(废弃|弃用|已弃|移除|删除|去掉|改名|更名|重命名|更改为|改为|变更为|不再支持|不再兼容|不再提供|不再随附|默认(?:启用|关闭|开启|开|关|为|值|使用)?|新增|引入|拆分|合并|替换|取代|breaking|deprecat\w*|remov\w*|renam\w*|default\w*(?:\s+to)?|no longer|replac\w*|superseded)/i;

// 句内成对引文(仅 CJK 角/弯引号;ASCII " 歧义大,零假阳性优先不收)。
const _QUOTE_RE = /[「『“]([^「」『』“”]{4,200})[」』”"]/g;

const _SENT_END_RE = /[。！？!?；;\n]/;

// 扫描上限(病态输入的确定性截断)与引文核对上限(T-018:性能护栏,超限跳过并注明)。
const _MAX_SCANNED = 80;
const MAX_CITATIONS_DEFAULT = 8;

function _clampMaxCitations(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) {
    return MAX_CITATIONS_DEFAULT;
  }
  return Math.min(Math.floor(v), 64);
}

/** 句界:从 idx 向两侧扩到句末标点(含换行)。 */
function _sentenceBounds(text, idx) {
  let s = idx;
  while (s > 0 && !_SENT_END_RE.test(text[s - 1])) {
    s -= 1;
  }
  let e = idx;
  while (e < text.length && !_SENT_END_RE.test(text[e])) {
    e += 1;
  }
  return [s, e];
}

function _snippet(text, s, e) {
  let t = text
    .slice(s, e)
    .trim()
    .replace(/\s+/g, ' ');
  if (t.length > 80) {
    t = t.slice(0, 79) + '…';
  }
  return t;
}

/** 路径杂讯守卫:目录穿越段 / 外部域名 / 超长 —— 一律不识别(零假阳性)。 */
function _isJunkPath(p) {
  if (!p || p.length > 200) {
    return true;
  }
  if (/(^|\/)\.\.(?:\/|$)/.test(p)) {
    return true;
  }
  if (/\.(?:com|org|net|io|dev|cn|gov|edu)\b/i.test(p)) {
    return true;
  }
  return false;
}

function _inSpans(spans, start, len) {
  for (const [a, b] of spans) {
    if (start < b && start + len > a) {
      return true;
    }
  }
  return false;
}

/** 句内离匹配点最近(≤80 字)的成对引文;无则 null。 */
function _quoteNear(text, idx, ss, se) {
  try {
    _QUOTE_RE.lastIndex = 0;
    let best = null;
    let m;
    while ((m = _QUOTE_RE.exec(text)) !== null) {
      if (m.index >= se) {
        break;
      }
      if (m.index < ss) {
        continue;
      }
      const dist = Math.abs(m.index - idx);
      if (dist > 80) {
        continue;
      }
      if (!best || dist < best.dist) {
        best = { dist, quote: m[1] };
      }
    }
    return best ? best.quote : null;
  } catch {
    return null;
  }
}

/**
 * 识别答复中的高置信事实声称(纯扫描,不做核对)。门控关 → []。
 * @param {string} text  模型答复正文
 * @param {object} [opts] { env, maxCitations }
 * @returns {Array<{kind:string, claim:string, target:string, index:number, line?:number, lineEnd?:number|null, quote?:string|null}>}
 */
function recognizeFactualClaims(text, opts = {}) {
  const out = [];
  try {
    if (!isEnabled(opts && opts.env)) {
      return out;
    }
    const raw = String(text == null ? '' : text);
    if (!raw.trim()) {
      return out;
    }
    const claimedPaths = new Set(); // 已被 path-claim 认领的路径(citation 按路径去重)
    const spans = []; // 已被路径/引用认领的原文区间(版本 token 落入其中则跳过)
    const seenKeys = new Set();

    const push = (item) => {
      const key = `${item.kind}|${String(item.target || '').toLowerCase()}|${item.line || ''}`;
      if (seenKeys.has(key)) {
        return;
      }
      seenKeys.add(key);
      out.push(item);
    };

    let m;
    // ① 路径+行号
    for (const re of [_PATH_LINE_RE, _PATH_LINE_CN_RE]) {
      re.lastIndex = 0;
      while ((m = re.exec(raw)) !== null) {
        if (out.length >= _MAX_SCANNED) {
          break;
        }
        const path = m[1];
        if (_isJunkPath(path)) {
          continue;
        }
        const line = Number(m[2]);
        const lineEnd = m[3] ? Number(m[3]) : null;
        const [ss, se] = _sentenceBounds(raw, m.index);
        const norm = path.toLowerCase();
        claimedPaths.add(norm);
        spans.push([m.index, m.index + m[0].length]);
        push({
          kind: 'path-claim',
          claim: _snippet(raw, ss, se),
          target: path,
          index: m.index,
          line,
          lineEnd,
          quote: _quoteNear(raw, m.index, ss, se),
        });
      }
    }
    // ③ 引用(引用框架 + 路径;已被 path-claim 认领的路径不再重复报)
    _CITATION_RE.lastIndex = 0;
    while ((m = _CITATION_RE.exec(raw)) !== null) {
      if (out.length >= _MAX_SCANNED) {
        break;
      }
      const path = m[1];
      if (_isJunkPath(path)) {
        continue;
      }
      const norm = path.toLowerCase();
      if (claimedPaths.has(norm)) {
        continue;
      }
      claimedPaths.add(norm);
      spans.push([m.index, m.index + m[0].length]);
      const [ss, se] = _sentenceBounds(raw, m.index);
      push({
        kind: 'citation',
        claim: _snippet(raw, ss, se),
        target: path,
        index: m.index,
        quote: _quoteNear(raw, m.index, ss, se),
      });
    }
    // ② 版本+行为词(token 落在已认领路径区间内 / 紧邻扩展名或行号记号 → 非版本声称)
    _VERSION_TOKEN_RE.lastIndex = 0;
    while ((m = _VERSION_TOKEN_RE.exec(raw)) !== null) {
      if (out.length >= _MAX_SCANNED) {
        break;
      }
      const tok = m[0];
      const after = raw.slice(m.index + tok.length, m.index + tok.length + 2);
      if (/^\.\w/.test(after) || /^[:：]\d/.test(after)) {
        continue;
      }
      if (_inSpans(spans, m.index, tok.length)) {
        continue;
      }
      const win = raw.slice(Math.max(0, m.index - 24), Math.min(raw.length, m.index + tok.length + 24));
      if (!_VERSION_ACTION_RE.test(win)) {
        continue;
      }
      const [ss, se] = _sentenceBounds(raw, m.index);
      push({ kind: 'version-claim', claim: _snippet(raw, ss, se), target: tok, index: m.index });
    }
  } catch {
    /* fail-soft:识别是附加证据,出错绝不阻断答复 */
  }
  return out;
}

function _finding(c, status, detail, definite = false) {
  let target = c.target;
  if (c.kind === 'path-claim' && c.line != null) {
    target = c.lineEnd && c.lineEnd !== c.line ? `${c.target}:${c.line}-${c.lineEnd}` : `${c.target}:${c.line}`;
  }
  // T-021:definite=true 标记可证伪硬档(mismatched 引文逐字不符 / 读取器实查未命中),
  // 供 answerVerifier.buildInterceptWarning 决定是否前置警告;软档不设(消费侧按
  // === true 判定,缺失即软)。status/detail 词汇不变,注记组装不受影响。
  return definite
    ? { kind: c.kind, status, claim: c.claim, target, detail, definite: true }
    : { kind: c.kind, status, claim: c.claim, target, detail };
}

function _verifyPathClaim(c, reader) {
  if (typeof reader !== 'function') {
    return _finding(c, 'unverified', `未注入只读文件读取器(fileReader),${c.target} 未经核对`);
  }
  let fr = null;
  try {
    fr = reader(c.target);
  } catch {
    fr = null;
  }
  if (!fr || typeof fr !== 'object' || fr.exists !== true) {
    // T-021 DEFINITE 硬档:读取器已注入且实查未命中(exists:false)= 引用文件在核对
    // 基准内不存在,可证伪 → definite;读取器未注入 / 超限跳过(返 null)= 无从核对,
    // 保持软档(仅末尾注记)。detail 文案不变(既有测试锁「查不到≠假」措辞)。
    const definite = !!fr && typeof fr === 'object' && fr.exists === false;
    return _finding(c, 'unverified', `路径未找到:${c.target}(查不到≠假,仅标注未经核对)`, definite);
  }
  const content = typeof fr.content === 'string' ? fr.content : '';
  if (!content) {
    return _finding(c, 'unverified', `${c.target} 存在但内容不可读,未经核对`);
  }
  const lines = content.split(/\r?\n/);
  if (c.line != null) {
    const startLine = c.line;
    const endLine = c.lineEnd || c.line;
    if (endLine > lines.length) {
      return _finding(
        c,
        'unverified',
        `${c.target}:行号 ${startLine}-${endLine} 超出文件行数(${lines.length}),未经核对`
      );
    }
    if (!lines.slice(startLine - 1, endLine).join('\n').trim()) {
      return _finding(c, 'unverified', `${c.target}:行号 ${startLine} 区间无内容,未经核对`);
    }
  }
  if (c.quote) {
    const norm = (s) => String(s).replace(/\s+/g, '');
    const frags = String(c.quote)
      .split(/…+|\.{3,}|⋯+/)
      .map(norm)
      .filter((s) => s.length >= 2);
    const body = norm(content);
    for (const f of frags) {
      if (!body.includes(f)) {
        return _finding(
          c,
          'mismatched',
          `引文「${String(c.quote).slice(0, 40)}」与 ${c.target} 正文(归一空白后)不匹配 —— 请以文件实际内容为准`,
          true // T-021:引文逐字不符有正本对照,属可证伪硬档
        );
      }
    }
  }
  return _finding(c, 'ok', c.quote ? '路径与引文均已核对:引文逐字命中' : '路径与行号区间均已核对');
}

function _verifyVersionClaim(c, catalog) {
  if (typeof catalog !== 'function') {
    return _finding(c, 'unverified', `未注入版本登记表(versionCatalog),版本 ${c.target} 的行为声称未经核对`);
  }
  let res = null;
  try {
    res = catalog(c.target);
  } catch {
    res = null;
  }
  if (res && typeof res === 'object' && res.known === true) {
    return _finding(c, 'ok', `版本 ${c.target} 已在登记表中核对${res.note ? ':' + res.note : ''}`);
  }
  return _finding(c, 'unverified', `版本 ${c.target} 不在注入的版本登记表中 —— 未经核对(查不到≠假)`);
}

/**
 * 识别 + 核对:对所有识别出的声称,用注入的只读核对源逐条核对,产出 findings。
 * 引文/引用核对受数量上限约束(默认 8,opts.maxCitations 可配),超限跳过并附一条
 * 汇总 finding 注明。门控关 → []。绝不抛。
 * @param {string} text
 * @param {object} [deps] { fileReader(path)→{exists,content}|null, versionCatalog(ver)→{known,note?}|null }
 * @param {object} [opts] { env, maxCitations }
 * @returns {Array<{kind:'path-claim'|'version-claim'|'citation', status:'ok'|'unverified'|'mismatched', claim:string, target:string, detail:string}>}
 */
function verifyFactualClaims(text, deps = {}, opts = {}) {
  const findings = [];
  try {
    if (!isEnabled(opts && opts.env)) {
      return findings;
    }
    const claims = recognizeFactualClaims(text, opts);
    const d = deps || {};
    const reader = typeof d.fileReader === 'function' ? d.fileReader : null;
    const catalog = typeof d.versionCatalog === 'function' ? d.versionCatalog : null;
    const maxCite = _clampMaxCitations(opts && opts.maxCitations);
    let citeChecked = 0;
    let citeSkipped = 0;
    for (const c of claims) {
      if (c.kind === 'citation') {
        if (citeChecked >= maxCite) {
          citeSkipped += 1;
          continue;
        }
        citeChecked += 1;
      }
      try {
        findings.push(c.kind === 'version-claim' ? _verifyVersionClaim(c, catalog) : _verifyPathClaim(c, reader));
      } catch {
        /* 单条核对失败不拖垮整批 */
      }
    }
    if (citeSkipped > 0) {
      findings.push({
        kind: 'citation',
        status: 'unverified',
        claim: '(引文核对上限)',
        target: `共 ${citeSkipped} 处引用未核对`,
        detail: `引用超过核对上限 ${maxCite} 处,仅核对前 ${maxCite} 处,其余未经核对`,
      });
    }
  } catch {
    /* fail-soft:核对是附加证据,出错绝不阻断答复 */
  }
  return findings;
}

/**
 * 把 findings 组装成与 answerVerifier 同锚(VERIFY_MARKER)的用户可见注记。
 * ok 条目静默(复核对的不吭声,与 answerVerifier 只报证伪同纪律);全部 ok 或无
 * findings → null(接缝据此不改动答复)。门控关 → null。
 * @param {Array} findings  verifyFactualClaims 的输出
 * @param {object} [env]
 * @returns {string|null}
 */
function buildFactCheckNote(findings, env) {
  try {
    if (!isEnabled(env)) {
      return null;
    }
    const arr = Array.isArray(findings) ? findings : [];
    const mismatched = [];
    const unverified = [];
    for (const f of arr) {
      if (!f || typeof f !== 'object') {
        continue;
      }
      if (f.status === 'mismatched') {
        mismatched.push(f);
      } else if (f.status === 'unverified') {
        unverified.push(f);
      }
    }
    const lines = [];
    if (mismatched.length) {
      lines.push('· 引文与文件正文不符(已读取正文,归一空白后逐字比对不命中):');
      for (const f of mismatched) {
        lines.push(`    「${f.claim}」—— ${f.detail}`);
      }
    }
    if (unverified.length) {
      lines.push('· 未经核对(本轮查不到核对源 —— 查不到≠确定是假,请勿当作已确证):');
      for (const f of unverified) {
        lines.push(`    「${f.claim}」—— ${f.detail}`);
      }
    }
    if (!lines.length) {
      return null;
    }
    return `\n\n${_VERIFY_MARKER} 我不轻信模型自报,已对本次答复中的事实性声称与引用做确定性核对,以下各处请自行留意:\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

module.exports = {
  isEnabled,
  MAX_CITATIONS_DEFAULT,
  recognizeFactualClaims,
  verifyFactualClaims,
  buildFactCheckNote,
  // 内部导出供测试/接线诊断。
  _VERIFY_MARKER,
  _isJunkPath,
};
