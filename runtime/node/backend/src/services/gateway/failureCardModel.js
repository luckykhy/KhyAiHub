'use strict';

/**
 * failureCardModel.js — 把一次失败渲染成**一张卡片**的纯叶子。
 *
 * ## 为什么需要这个文件
 *
 * 今天一次失败在屏幕上印**三层各自独立推导**的东西：
 *   ① 信封首屏（cliFailureEnvelope 的 renderCliFailureEnvelope）
 *   ② 「诊断（确定性）」块
 *   ③ 「真实失败原因」墙（aiGatewayGenerateHelpers._formatGatewayFailureDetails）
 * 三层各用自己的规则挑主因，于是同一块屏幕上可以一边说 kiro 是原因、一边说
 * step-5-preview 是原因；而唯一三条可行动 hint 被墙的噪音挤到末位再被截断。
 * 用户报障原话：「错误混乱不直中要害」。
 *
 * 本叶子不改那三层的判据（它们各自有测试锁着），只把它们**已经算出来**的结论
 * 收成一张卡片：什么失败了 → 为什么（真因，绝不拿级联噪音充数）→ 下一步做什么。
 * 四个消费面（一次性打印 / 经典 REPL 面板 / TUI 转录 / errorSummary 的紧凑卡）
 * 从此读同一份字段，不再各自用正则从拼接文本里刮。
 *
 * ## 输入
 *
 * 优先吃 `buildCliFailureEnvelope` 的产物——那是主因、判词、hint 的既有单一真源。
 * 拿不到信封时退到裸 `result`（gateway 失败结果），此时只填能确定的字段，
 * 缺的一律省略，**绝不猜**。
 *
 * ## 契约
 *
 * 纯叶子：零 IO、零 require、确定性、绝不抛。不碰 Date.now()/Math.random()。
 * 渲染出的每一行都预先按内容宽折好——消费面（ink / 控制台）会二次折行，
 * 不预折会把卡片边框撑歪。
 *
 * @module services/gateway/failureCardModel
 */

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控 KHY_FAILURE_CARD（默认开）。本地 CANON 判定，绝不抛。 */
function _enabled(env = process.env) {
  try {
    const raw = String((env && env.KHY_FAILURE_CARD) ?? '')
      .trim()
      .toLowerCase();
    return !_OFF.has(raw);
  } catch {
    return true;
  }
}

/** 卡片内容宽度（不含边框字符）。 */
const WIDTH = 62;

/** 下一步最多列几条。多了用户不会读，少了丢动作——3 是既有 hint 表的常见长度。 */
const MAX_ACTIONS = 3;

/** 可换候选最多列几个。 */
const MAX_ALTS = 3;

/** 未安装通道一行最多点名几个，其余折叠成计数。 */
const MAX_NOISE_NAMES = 3;

function _str(v) {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

function _trim(v) {
  return _str(v).trim();
}

/** 按显示宽截断（中文按 2 列计）。绝不抛。 */
function _clip(s, max) {
  const text = _str(s);
  if (!text) return '';
  let out = '';
  let w = 0;
  for (const ch of text) {
    const cw = ch.codePointAt(0) > 0x2e80 ? 2 : 1;
    if (w + cw > max) {
      return out + '…';
    }
    out += ch;
    w += cw;
  }
  return out;
}

/**
 * 按显示宽折行（中文按 2 列计），不丢字、不加省略号。
 * 原因行此前用 `_clip` 硬截，长句（如「上游返回了无法识别的错误（400）：本机无法判断该…」）
 * 在卡片里永远只剩前半句；折成续行后全文可见，行宽仍不超 WIDTH。
 */
function _wrap(s, max) {
  const text = _str(s);
  const limit = Math.max(4, Math.floor(Number(max)) || 4);
  if (!text) return [];
  const out = [];
  let line = '';
  let w = 0;
  for (const ch of text) {
    if (ch === '\n') {
      out.push(line);
      line = '';
      w = 0;
      continue;
    }
    const cw = ch.codePointAt(0) > 0x2e80 ? 2 : 1;
    if (w + cw > limit && line) {
      out.push(line);
      line = ch;
      w = cw;
    } else {
      line += ch;
      w += cw;
    }
  }
  if (line) out.push(line);
  return out;
}

/** 可见宽度（中文 2 列）。 */
function _width(s) {
  let w = 0;
  for (const ch of _str(s)) {
    w += ch.codePointAt(0) > 0x2e80 ? 2 : 1;
  }
  return w;
}

/** 右Padding 到目标宽，返回不带边框的正文。 */
function _pad(text, target = WIDTH) {
  const gap = target - _width(text);
  return gap > 0 ? text + ' '.repeat(gap) : text;
}

/**
 * 「本机没装/没启用」的 attempt 判据。
 *
 * 与 cliFailureEnvelope 的 `_isEnvironmentNoise` 同口径（本地复刻是因为那个函数未导出，
 * 而本叶子要零 require）。判据只用于**把噪音归拢成一行计数**，不参与主因选择——
 * 主因选择永远由信封的 `_pickPrimaryCause` 做，本叶子不 second-guess 它。
 *
 * ⚠ 两道闸缺一不可（2026-11-25 在同一天里踩过两次，见下）：
 *   ① `statusCode > 0` → 绝不是环境事实。真的打过上游就不可能同时是"本机没装"。
 *   ② 有结构化上游 errorType 且不属缺席词表 → 绝不是环境事实。
 *
 * 为什么必须加：下面的文本正则**未锚定**且含 `not found`，而上游 404 自己的措辞
 * ("model not found")正好命中它。本叶子第一版就栽在这里——`noiseCount` 把那条真实的
 * 404 attempt 也数成噪音（实测 4 而不是 3），于是"归拢噪音"反而把真因吞了。
 * 同一个坑当天已在 cliFailureEnvelope.js:250 修过一遍（那边是 headline 指向 kiro），
 * 这里写第二份时必须把闸一起带过来——**判据的副本要和原件一起修**。
 */
const _ABSENCE_ERR_TYPES = new Set([
  'unavailable',
  'not_installed',
  'not_configured',
  'not_enabled',
  'disabled',
  'channel_absent',
]);

function _isEnvNoise(a) {
  if (!a) return false;
  try {
    if (Number(a.statusCode) > 0) {
      return false;
    }
  } catch {
    /* 坏状态码 → 继续走下面的判据 */
  }
  const type = _trim(a.errorType).toLowerCase();
  if (type && type !== 'unknown' && !_ABSENCE_ERR_TYPES.has(type)) {
    return false;
  }
  if (type === 'unavailable') {
    return true;
  }
  const text = _trim(a.error || a.message).toLowerCase();
  return /not installed|not found|未安装|未配置|未启用|no such file|enoent|is not available|unavailable/.test(
    text
  );
}

/** 裸模型名：`api:pool:model` / `pool:model` → `model`。 */
function _bareModel(raw) {
  const s = _trim(raw);
  if (!s) return '';
  const m3 = s.match(/^api[:/]([a-z0-9_-]+)[:/](.+)$/i);
  if (m3) return m3[2].trim();
  const m2 = s.match(/^([a-z0-9_-]+)[:/](.+)$/i);
  if (m2) return m2[2].trim();
  return s;
}

/** 取数字字段；非有限数 → 0。 */
function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 把「人话」字段归一成字符串。
 *
 * 信封的 `cause.human` **不是字符串**——它是 `cliErrorDescriptor.humanizeFailure` 的产物，
 * 一个 `{kind, label, code, reason, fix, sentence, …}` 对象（cliErrorDescriptor.js:786-796）。
 * 本叶子第一版直接 `String(human)`，渲染出 `原因: [object Object]`——用户报障要治的
 * 正是这种"看起来是原因、其实是垃圾"的行，故这里显式挑 `sentence`（那是同一个文件里
 * 已经拼好的完整人话：`<label><code>：<reason>，<fix>`）。
 *
 * 顺序：sentence → reason → label → 裸 String()。字符串原样返回。绝不抛。
 */
function _humanText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'object') {
    const o = v;
    for (const k of ['sentence', 'reason', 'label', 'text', 'message']) {
      const s = typeof o[k] === 'string' ? o[k].trim() : '';
      if (s) return s;
    }
    try {
      return JSON.stringify(o);
    } catch {
      return '';
    }
  }
  try {
    return String(v).trim();
  } catch {
    return '';
  }
}

/**
 * 冷却跳过 attempt 的 error 形如 `recent X failure cached: … (cooldown Ns)`。
 * 主因是 live 失败时冷却秒数不进 envelope.cause，故从 attempts 里找那条带后缀的。
 * 秒数是快照，实时递减交给 TUI 的倒计时定时器。绝不抛。
 */
const _COOLDOWN_SUFFIX_RE = /\(\s*cooldown\s+(\d+)\s*s\s*\)/i;

function _cooldownSeconds(attempts) {
  if (!Array.isArray(attempts)) return 0;
  for (const a of attempts) {
    if (!a || a.virtualSkip !== true) continue;
    const m = _COOLDOWN_SUFFIX_RE.exec(String(a.error || a.message || ''));
    if (m) return Math.max(0, _num(m[1]));
  }
  return 0;
}

/**
 * 从「信封 or 裸 result」里取主因。信封优先——它是既有单一真源。
 * @returns {{adapter:string, statusCode:number, errorType:string, model:string,
 *            pool:string, endpoint:string, human:string, virtualSkip:boolean,
 *            cooldownSeconds:number}}
 */
function _readCause(envelope, result) {
  const c = envelope && typeof envelope.cause === 'object' && envelope.cause ? envelope.cause : null;
  const r = result && typeof result === 'object' ? result : {};
  const attempts = Array.isArray(r.attempts) ? r.attempts : [];
  // 无信封时自己挑一条：第一条带 HTTP 状态码的，否则第一条。绝不猜更多。
  const fallback =
    attempts.find((a) => a && _num(a.statusCode) > 0) || attempts[0] || null;

  const adapter = _trim(c && c.adapter) || _trim(fallback && (fallback.adapterKey || fallback.provider)) || '未知通道';
  const statusCode = _num(c && c.statusCode) || _num(fallback && fallback.statusCode);
  const errorType = _trim(c && c.errorType) || _trim(fallback && fallback.errorType) || 'unknown';
  const model = _trim(c && c.model) || _trim(fallback && fallback.model) || _trim(r.model) || '';
  const pool = _trim(c && c.poolProvider) || _trim(fallback && fallback.poolProvider) || '';
  const endpoint = _trim(c && c.endpoint) || _trim(fallback && fallback.endpoint) || '';
  const human =
    _humanText(c && c.human) ||
    _humanText(c && c.detail) ||
    _trim(fallback && (fallback.error || fallback.message));
  const virtualSkip = (c && c.virtualSkip === true) || (fallback && fallback.virtualSkip === true);
  const cooldownSeconds = virtualSkip ? _cooldownSeconds(attempts) : 0;

  return { adapter, statusCode, errorType, model, pool, endpoint, human, virtualSkip, cooldownSeconds };
}

/**
 * 构建卡片字段。
 *
 * @param {object} input
 * @param {object} [input.envelope] buildCliFailureEnvelope 的产物
 * @param {object} [input.result]   gateway 失败结果
 * @param {object} [input.alternatives] 预计算的「可换」候选（缺省则本叶子不补——补它需要
 *        枚举密钥池，那是 IO，纯叶子不做；调用方传进来）
 * @param {object} [input.env]
 * @returns {object} 卡片字段；缺字段一律省略而不是填占位假数据
 */
function buildFailureCard(input) {
  const o = input && typeof input === 'object' ? input : {};
  const env = o.env || (typeof process !== 'undefined' ? process.env : {});
  const envelope = o.envelope && typeof o.envelope === 'object' ? o.envelope : null;
  const result = o.result && typeof o.result === 'object' ? o.result : {};
  const attempts = Array.isArray(result.attempts) ? result.attempts : [];

  const cause = _readCause(envelope, result);
  const code = _trim(envelope && envelope.code) || 'NONE';
  const title = _trim(envelope && envelope.title) || '请求未能完成';
  const hints = Array.isArray(envelope && envelope.hint) ? envelope.hint.filter((h) => _trim(h)) : [];

  // 未安装/未启用的通道：归拢成一行计数，不与真因平级。
  const noise = attempts.filter(_isEnvNoise);
  const noiseNames = [...new Set(noise.map((a) => _trim(a.adapterKey || a.provider)).filter(Boolean))];

  // 可换候选：调用方算好传进来（枚举密钥池是 IO，纯叶子不做）。
  const alts = Array.isArray(o.alternatives) ? o.alternatives.map(_trim).filter(Boolean).slice(0, MAX_ALTS) : [];

  // 级联失败的逐通道明细（阶段 3 表格化展示）。未安装/未启用的环境噪音不进表，
  // 仍归拢到「另有 N 个通道」那一行。
  const failedAttempts = attempts
    .filter((a) => a && a.success !== true && !_isEnvNoise(a))
    .map((a) => {
      const sc = _num(a.statusCode);
      const elapsedMs = _num(a.elapsedMs) || _num(a.durationMs) || _num(a.ms);
      return {
        adapter: _trim(a.adapterKey || a.provider || a.adapter),
        status: sc > 0 ? String(sc) : _trim(a.errorType) || '网络错误',
        elapsed: elapsedMs > 0 ? (elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : `${Math.round(elapsedMs)}ms`) : '',
        reason: _trim(a.human && (a.human.sentence || a.human.reason)) || _trim(a.error),
      };
    })
    .slice(0, 6);

  return {
    attempts: failedAttempts,
    code,
    title,
    cause,
    actions: hints.slice(0, MAX_ACTIONS),
    actionCount: hints.length,
    alternatives: alts,
    noiseCount: noise.length,
    noiseNames: noiseNames.slice(0, MAX_NOISE_NAMES),
    noiseNamesHidden: Math.max(0, noiseNames.length - MAX_NOISE_NAMES),
    backendAvailability:
      (o.backendAvailability && typeof o.backendAvailability === 'object' && o.backendAvailability) ||
      (result.backendAvailability && typeof result.backendAvailability === 'object' && result.backendAvailability) ||
      null,
    resumable: (envelope && envelope.resumable === true) || result.resumable === true,
    width: WIDTH,
  };
}

/**
 * 渲染成文本行（不含结尾换行）。
 *
 * 版面（宽 WIDTH，中文按 2 列对齐）：
 *   ┌─ 模型请求失败 ──────────────────────────────── [CODE]
 *   │ ✗ <什么失败了>
 *   │   原因: <why> · <HTTP 状态>
 *   │   来源: <池> · <端点> · <模型>
 *   │
 *   │ 下一步
 *   │   1. <action>
 *   │
 *   │ 可换: a · b · c
 *   │
 *   │ ▸ 另有 N 个通道未安装/未启用（x, y, z）——与本轮失败无关
 *   └──────────────────────────────────────────────────────────
 *
 * 每一行都**只在有内容时**出现——空行折叠掉，不留占位假数据。
 *
 * @param {object} card buildFailureCard 的产物
 * @param {object} [env]
 * @returns {string[]}
 */
function renderFailureCard(card, env = process.env) {
  if (!_enabled(env)) return [];
  const c = card && typeof card === 'object' ? card : {};
  const rows = [];
  // 阶段 1：错误块只用左侧 1 列红色竖条，不再画四边框（┌ ┐ └ ┘）。
  const top = '│ ✗ ' + _clip(_str(c.title) || '请求未能完成', WIDTH - 12);
  const codeTag = c.code ? ` [${_clip(_str(c.code), 24)}]` : '';
  rows.push(top + ' '.repeat(Math.max(1, WIDTH - _width(top) - _width(codeTag))) + codeTag);

  const cause = c.cause || {};
  const whatFailed = _clip(_str(cause.adapter) || '未知通道', WIDTH - 6);
  rows.push('│ ✗ ' + _pad(whatFailed, WIDTH - 4));

  // 原因行：人话优先；没有就退回裸 errorType（绝不做中文猜测）。
  // 折行而非截断——完整原因比卡片齐整更重要（用户报障：句子在「无法判断该…」处被切掉）。
  const whyFull = _str(cause.human) || `上游未返回可读原因（${_str(cause.errorType) || 'unknown'}）`;
  const sc = _num(cause.statusCode);
  const scTag = sc > 0 ? ` · HTTP ${sc}` : '';
  _wrap(whyFull + scTag, WIDTH - 10).forEach((ln, i) => {
    rows.push((i === 0 ? '│   原因: ' : '│         ') + ln);
  });

  // 来源行：三者有任何一个才出现；缺的省掉，不打印「该通道」这种模糊词。
  const srcParts = [_str(cause.pool), _str(cause.endpoint), _str(cause.model)].filter(Boolean).map((s) => _clip(s, 24));
  if (srcParts.length > 0) {
    rows.push('│   来源: ' + _pad(_clip(srcParts.join(' · '), WIDTH - 9), WIDTH - 9));
  }
  if (cause.virtualSkip === true) {
    rows.push('│   ⚠ 该通道此前失败，处于冷却中——这是缓存跳过，不是新的上游拒绝');
    const cd = _num(cause.cooldownSeconds);
    if (cd > 0) {
      // 「冷却时间剩余: N 秒」是 TUI 倒计时定时器的识别格式（useQueryBridge），
      // 这里的 N 只是快照；实时递减由 TUI 收到消息后按本地时钟接管。
      rows.push('│   ' + _pad('冷却时间剩余: ' + cd + ' 秒', WIDTH - 4));
    }
  }

  // 网关级联失败：表格化逐通道列出（阶段 3）。完整原因已在上方「原因」行折行给出，
  // 这里只放短原因，不丢失信息。
  const failed = Array.isArray(c.attempts) ? c.attempts.filter(Boolean) : [];
  if (failed.length > 0) {
    rows.push('│');
    rows.push('│ 通道        状态码    耗时    原因');
    for (const a of failed) {
      const name = _pad(_clip(_str(a.adapter) || '?', 12), 14);
      const status = _pad(_clip(_str(a.status) || '-', 9), 11);
      const elapsed = _pad(_clip(_str(a.elapsed) || '-', 6), 8);
      const reason = _clip(_str(a.reason) || '-', Math.max(8, WIDTH - 35));
      rows.push('│ ' + name + status + elapsed + reason);
    }
    rows.push('│ 建议：khy doctor');
  }

  const actions = Array.isArray(c.actions) ? c.actions.filter(Boolean) : [];
  if (actions.length > 0) {
    rows.push('│');
    rows.push('│ 下一步');
    actions.forEach((a, i) => {
      rows.push('│   ' + (i + 1) + '. ' + _pad(_clip(_str(a), WIDTH - 8), WIDTH - 8));
    });
  }

  const alts = Array.isArray(c.alternatives) ? c.alternatives.filter(Boolean) : [];
  if (alts.length > 0) {
    rows.push('│');
    rows.push('│ 可换: ' + _pad(_clip(alts.join(' · '), WIDTH - 8), WIDTH - 8));
  }

  // 可用后端统计：仅 1 个可用时明确列出为什么没切换（阶段 2）。
  const avail = c.backendAvailability;
  if (avail && typeof avail === 'object' && _str(avail.line)) {
    rows.push('│ ' + _pad(_clip(_str(avail.line), WIDTH - 4), WIDTH - 4));
  }

  const noiseCount = _num(c.noiseCount);
  if (noiseCount > 0) {
    rows.push('▸ 另有 ' + noiseCount + ' 个通道未启用（Enter 查看）');
  }

  if (c.resumable === true) {
    rows.push('│');
    rows.push('│   本轮可恢复：重试或继续即可，不必重新开始');
  }

  return rows;
}

/** 便捷入口：信封/result → 文本行数组。 */
function renderFailureCardFrom(input) {
  try {
    return renderFailureCard(buildFailureCard(input), (input && input.env) || process.env);
  } catch {
    return [];
  }
}

module.exports = {
  buildFailureCard,
  renderFailureCard,
  renderFailureCardFrom,
  WIDTH,
  MAX_ACTIONS,
  MAX_ALTS,
  MAX_NOISE_NAMES,
};
