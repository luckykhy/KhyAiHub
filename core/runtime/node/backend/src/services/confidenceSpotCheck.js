'use strict';

/**
 * confidenceSpotCheck.js — 「自称已验证 vs 本轮工具实据」的确定性抽查叶子(台账
 * T-019/T-022)。
 *
 * confidenceCalibration 头注自认:三档自检是每轮注入的提示词文本,无运行时判定;
 * claimReconciler 的 CLAIM_FAMILIES 只有 delete/write/edit/test/commit/deploy 六族,
 * 「已验证/已确认/查过了/我检查过」这类 read/check 系自称不在词库内,而工具循环的两道
 * 证据门又都以「已发生过工具调用」为前提 —— 零工具轮次里的自称核验,既有机制全都不
 * 覆盖(T-022)。本叶子补这一格:答复出现「已验证」类自称,而本轮没有任何成功工具调用、
 * 且该句不属确定性真值域(调用方注入谓词,groundTruth/deterministicFacts 已算过的类型
 * 不重复提醒)→ 产出提醒 finding,走 answerVerifier 同款 VERIFY_MARKER 注记通道。
 *
 * 词形为有限正则(中英),只收高置信的完成态自称;否定判定复用
 * claimReconciler._isNegatedClaim 单一真源(只读引用,不修改该文件;复用失败 → 保守
 * 跳过,少报不误报)。疑问/条件/情态语境不是自称,一律不提醒。**只提醒,不断言模型错**
 * —— 跨轮确有查证(前几轮跑过工具)的本叶子不判假,措辞即「本轮无对应工具记录,请自行
 * 留意」;确定性断言留给出过正本的核对层。
 *
 * 与 confidenceCalibration 的分工:那边是 S1 观察器(样本旁路落账,绝不改写答复,含
 * 笃定措辞统计);本叶子面向用户可见注记,只做「自称无实据」一格,不重复计量
 * certaintyMarkers。与 claimReconciler 的分工:动作族矛盾归它,read/check 系自称归本叶。
 *
 * 纯叶子:零 IO、确定性、绝不抛。门控 KHY_CONFIDENCE_SPOT_CHECK(默认开;仅显式
 * 0/false/off/no 关;优先 flagRegistry,不可用回退本地 CANON —— 与
 * confidenceCalibration 同款)。关 → scan 返空、buildSpotCheckNote 返 null,接缝字节
 * 回退到「不抽查」。
 */

// ── 注记锚:单一真源是 answerVerifier.VERIFY_MARKER,require 失败时本地同值兜底。
let _VERIFY_MARKER = '【khyos 确定性复核】';
try {
  const _av = require('./answerVerifier');
  if (_av && typeof _av.VERIFY_MARKER === 'string' && _av.VERIFY_MARKER) {
    _VERIFY_MARKER = _av.VERIFY_MARKER;
  }
} catch {
  /* 复用失败 → 本地同值兜底 */
}

// ── 门控(与 confidenceCalibration 同款:flagRegistry 优先,不可用回退本地 CANON)──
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
      return reg.isFlagEnabled('KHY_CONFIDENCE_SPOT_CHECK', e);
    }
  } catch {
    /* 注册表不可用 → 本地回退 */
  }
  const v = e.KHY_CONFIDENCE_SPOT_CHECK;
  return !(v !== undefined && _FALSY.has(String(v).trim().toLowerCase()));
}

// ── 复用既有单一真源(不重建否定判定)────────────────────────────────────────
let _claimReconciler = null;
try {
  _claimReconciler = require('./domain/trajectory/trajectoryProvenance/claimReconciler');
} catch {
  _claimReconciler = null;
}

/**
 * 否定判定:复用 claimReconciler._isNegatedClaim(「没有验证过 / 未确认」紧邻否定不算
 * 自称)。复用目标不可用 → 保守返 true(整条跳过:少报,不误报)。
 */
function _isNegated(text, index) {
  try {
    if (_claimReconciler && typeof _claimReconciler._isNegatedClaim === 'function') {
      return _claimReconciler._isNegatedClaim(text, index);
    }
  } catch {
    /* 复用失败 → 保守跳过 */
  }
  return true;
}

// ── 「已验证」类自称词形(有限正则;中英,只收完成态)────────────────────────
// 裸「验证/确认」不收:「待验证/未验证/是否验证」由词形(须 已…/…过)天然排除,
// 否定紧邻由复用的 _isNegatedClaim 兜住。
const _CONFIDENCE_RE = new RegExp(
  '已(?:经)?(?:验证|确认|核实|核对|查证)(?:过)?了?' +
    '|查过(?:了)?|检查过(?:了)?|核实过(?:了)?|验证过(?:了)?|确认过(?:了)?|核对过(?:了)?|看过了?|读过了?|跑过了?' +
    '|\\bI\\s+(?:have\\s+|just\\s+)?(?:checked|verified|confirmed|validated|inspected|reviewed)\\b',
  'g'
);

// 情态/条件前窗:命中前若紧邻这些词,是假设/建议/疑问语境而非自称(「如果已验证」
// 「是否已验证」「等我查过了」)—— 非自称,跳过。否定紧邻不在此列,归 _isNegatedClaim。
const _MODAL_BEFORE_RE =
  /(如果|若|是否|假如|一旦|要是|待|等我|让我|帮我|帮忙|建议|可以|能否|需要|先|再|尚未|还没|还未|难道|莫非|未必|或者)$/;

const _SENT_END_RE = /[。！？!?；;\n]/;

// 注记容量上限(防长答复里同类自称刷屏;超限静默截断,提醒性质不逐条穷举)。
const MAX_FINDINGS = 4;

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

function _snippet(text) {
  let t = String(text || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (t.length > 80) {
    t = t.slice(0, 79) + '…';
  }
  return t;
}

/** 取一条工具日志的成功标志(兼容 entry.success 与 entry.result.success 两种形状)。 */
function _entrySuccess(entry) {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  if (entry.success === true) {
    return true;
  }
  return !!(entry.result && entry.result.success === true);
}

/**
 * 扫描答复中的「已验证」类自称,结合本轮工具实据产出提醒 findings。
 *
 * 工具实据注入两形任选:
 *   - deps.hasSuccessfulTool() → boolean  谓词优先(调用方可自行实现族级对应);
 *   - deps.toolCallLog         → Array    [{tool, params, success|result:{success}}]
 * 两者皆缺 → 视为本轮无工具记录(纯聊天 seam 正是此形态 —— 与 claimReconciler 对空
 * 日志判矛盾同一取向)。有成功工具 → 有实据,不提醒。
 *
 * deps.isDeterministicTruthDomain(sentence) → boolean:确定性真值域谓词
 * (groundTruth/deterministicFacts 已算过的类型,如算式/解代回),命中不提醒 —— 那些句
 * 已由 answerVerifier/groundTruth 通道确定性背书,不再叠报。
 *
 * @param {string} text  模型答复正文
 * @param {object} [deps] { toolCallLog, hasSuccessfulTool, isDeterministicTruthDomain }
 * @param {object} [opts] { env }
 * @returns {Array<{kind:'confidence-claim', status:'unbacked', claim:string, target:string, detail:string}>}
 */
function scanConfidenceClaims(text, deps = {}, opts = {}) {
  const out = [];
  try {
    if (!isEnabled(opts && opts.env)) {
      return out;
    }
    const raw = String(text == null ? '' : text);
    if (!raw.trim()) {
      return out;
    }
    const d = deps || {};

    let backed = null; // null = 调用方未注入任何工具实据 → 按零工具处理
    if (typeof d.hasSuccessfulTool === 'function') {
      try {
        backed = d.hasSuccessfulTool() === true;
      } catch {
        backed = true; // 谓词异常 → 保守当作有实据,不提醒(零假阳性优先)
      }
    } else if (Array.isArray(d.toolCallLog)) {
      backed = d.toolCallLog.some(_entrySuccess);
    }

    const seen = new Set();
    let m;
    _CONFIDENCE_RE.lastIndex = 0;
    while ((m = _CONFIDENCE_RE.exec(raw)) !== null) {
      if (m.index === _CONFIDENCE_RE.lastIndex) {
        _CONFIDENCE_RE.lastIndex += 1; // 防零宽匹配死循环
      }
      if (out.length >= MAX_FINDINGS) {
        break;
      }
      if (_isNegated(raw, m.index)) {
        continue;
      }
      if (_MODAL_BEFORE_RE.test(raw.slice(Math.max(0, m.index - 6), m.index))) {
        continue;
      }
      const [ss, se] = _sentenceBounds(raw, m.index);
      const sentence = raw.slice(ss, se).trim();
      if (!sentence) {
        continue;
      }
      // 疑问句不是自称:句界标点(?/？)落在句界字符上不进 sentence,须连同句界字符一起看;
      // 句尾语气词(吗/呢/么/吧)同判 —— 「已验证了吗」是提问,不是自称。
      const tail = raw.slice(ss, Math.min(raw.length, se + 1));
      if (/[?？]\s*$/.test(tail) || /(?:吗|呢|么|吧)\s*$/.test(sentence)) {
        continue;
      }
      if (typeof d.isDeterministicTruthDomain === 'function') {
        let det = false;
        try {
          det = d.isDeterministicTruthDomain(sentence) === true;
        } catch {
          det = true; // 谓词异常 → 保守不提醒
        }
        if (det) {
          continue;
        }
      }
      if (backed === true) {
        continue; // 本轮有成功工具 → 有实据,不提醒
      }
      if (seen.has(sentence)) {
        continue;
      }
      seen.add(sentence);
      out.push({
        kind: 'confidence-claim',
        status: 'unbacked',
        claim: _snippet(sentence),
        target: m[0],
        detail:
          '标注「已验证/已确认」类自称,但本轮无对应成功工具调用记录,且不属于确定性真值域 —— 该自称未经运行时背书,请自行留意',
      });
    }
  } catch {
    /* fail-soft:抽查是附加证据,出错绝不阻断答复 */
  }
  return out;
}

/**
 * 把 findings 组装成与 answerVerifier 同锚(VERIFY_MARKER)的用户可见提醒注记。
 * 无 findings → null(接缝据此不改动答复)。门控关 → null。
 * @param {Array} findings  scanConfidenceClaims 的输出
 * @param {object} [env]
 * @returns {string|null}
 */
function buildSpotCheckNote(findings, env) {
  try {
    if (!isEnabled(env)) {
      return null;
    }
    const arr = (Array.isArray(findings) ? findings : []).filter(
      (f) => f && typeof f === 'object' && f.kind === 'confidence-claim' && f.status === 'unbacked'
    );
    if (!arr.length) {
      return null;
    }
    const lines = [
      '· 以下「已验证/已确认」类自称,本轮没有对应的成功工具调用可背书(前几轮确有查证的不判假,仍请自行核对):',
    ];
    for (const f of arr.slice(0, MAX_FINDINGS)) {
      lines.push(`    「${f.claim}」—— ${f.detail}`);
    }
    return `\n\n${_VERIFY_MARKER} 我不轻信模型自报,已把「自称已验证」与本轮工具实据做了确定性对账,以下各处请自行留意:\n${lines.join('\n')}`;
  } catch {
    return null;
  }
}

module.exports = {
  isEnabled,
  MAX_FINDINGS,
  scanConfidenceClaims,
  buildSpotCheckNote,
  // 内部导出供测试。
  _VERIFY_MARKER,
  _claimReconciler,
};
