'use strict';

// 收敛到 utils/collapseWhitespaceLoose 单一真源(逐字节委托,调用点不变)
const _normalizeSpace = require('../../../core/runtime/node/backend/src/utils/collapseWhitespaceLoose');

function _toLines(raw = '') {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => _normalizeSpace(line))
    .filter(Boolean);
}

function _truncate(text = '', maxLen = 160) {
  const normalized = _normalizeSpace(text);
  if (!normalized) {
    return '';
  }
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLen - 1))}…`;
}

function _extractNumberedItems(text = '') {
  const normalized = _normalizeSpace(text);
  if (!normalized) {
    return [];
  }
  const matches = [];
  const re = /(\d+)[).、]\s*([^]+?)(?=\s+\d+[).、]\s*|$)/g;
  let m;
  while ((m = re.exec(normalized))) {
    const body = _normalizeSpace(m[2] || '');
    if (!body) {
      continue;
    }
    matches.push(`${m[1]}) ${body}`);
  }
  return matches;
}

function _extractSectionLines(lines, headerRe) {
  const idx = lines.findIndex((line) => headerRe.test(line));
  if (idx < 0) {
    return [];
  }
  const out = [];
  const first = lines[idx].replace(headerRe, '').trim();
  if (first) {
    out.push(first);
  }
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[\u4e00-\u9fa5A-Za-z][^:：]{0,20}[:：]\s*$/.test(line)) {
      break;
    }
    if (/^(?:建议下一步|真实失败原因|失败原因)[:：]/.test(line)) {
      break;
    }
    if (/^[-•]\s*/.test(line) || /^\d+[).、]\s*/.test(line)) {
      out.push(line.replace(/^[-•]\s*/, '').trim());
      continue;
    }
    if (out.length > 0) {
      out.push(line);
      continue;
    }
    if (/^[\u4e00-\u9fa5A-Za-z]/.test(line)) {
      out.push(line);
    }
  }
  return out;
}

function _extractPrimaryReason(raw = '', lines = []) {
  const normalized = _normalizeSpace(raw);
  const patterns = [
    /已选择模型通道[^。\n]{0,140}(?:[:：]\s*[^。\n]{1,200})?/,
    /AI 网关异常[:：]?\s*[^。\n]{1,220}/,
    /请求已取消[:：]?\s*[^。\n]{1,220}/,
    /失败原因[:：]?\s*[^。\n]{1,220}/,
  ];
  for (const re of patterns) {
    const m = normalized.match(re);
    if (m && m[0]) {
      return _normalizeSpace(m[0]);
    }
  }
  for (const line of lines) {
    if (/^(?:真实失败原因|建议下一步)[:：]?/.test(line)) {
      continue;
    }
    if (/^[-•]\s*/.test(line)) {
      continue;
    }
    if (/^\d+[).、]\s*/.test(line)) {
      continue;
    }
    return _normalizeSpace(line);
  }
  return '';
}

function _extractFailureItems(raw = '', lines = []) {
  const sectionLines = _extractSectionLines(lines, /^真实失败原因[:：]\s*/);
  const bulletItems = sectionLines
    .map((line) => line.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean);
  if (bulletItems.length > 0) {
    return bulletItems;
  }

  const normalized = _normalizeSpace(raw);
  const idx = normalized.indexOf('真实失败原因');
  if (idx < 0) {
    return [];
  }
  const tail = normalized.slice(idx);
  const segment = tail.split(/建议下一步[:：]/)[0];
  const byDash = segment
    .split(/\s+-\s+/)
    .map((s) => _normalizeSpace(s))
    .filter(Boolean);
  return byDash
    .filter((item) => !/^真实失败原因[:：]?/.test(item))
    .map((item) => item.replace(/^[-•]\s*/, '').trim())
    .filter(Boolean);
}

function _extractSuggestionItems(raw = '', lines = []) {
  const sectionLines = _extractSectionLines(lines, /^建议下一步[:：]\s*/);
  const normalizedSection = _normalizeSpace(sectionLines.join(' '));
  let items = _extractNumberedItems(normalizedSection);
  if (items.length > 0) {
    return items;
  }

  const normalized = _normalizeSpace(raw);
  const idx = normalized.indexOf('建议下一步');
  if (idx < 0) {
    return [];
  }
  const tail = normalized.slice(idx).replace(/^建议下一步[:：]?\s*/, '');
  items = _extractNumberedItems(tail);
  if (items.length > 0) {
    return items;
  }

  if (tail) {
    return [_truncate(tail, 120)];
  }
  return [];
}

/**
 * 「本机没装/没启用」的 attempt 判据——与 gateway/failureCardModel.js 的同名判据同口径。
 *
 * 本地复刻是因为本叶子要零 require（它被 replSession / errorReporting 在早春路径加载）。
 * **判据的副本必须和原件一起修**：2026-11-25 当天在 cliFailureEnvelope.js:250 修过
 * 「未锚定正则把上游 404 的措辞误判成本机噪音」这个坑，failureCardModel 写第二份时
 * 又踩进去过一次。改这里前先看那两个文件。
 */
const _ABSENCE_ERR_TYPES = new Set([
  'unavailable',
  'not_installed',
  'not_configured',
  'not_enabled',
  'disabled',
  'channel_absent',
]);

function _isEnvNoiseAttempt(a) {
  if (!a) {
    return false;
  }
  try {
    if (Number(a.statusCode) > 0) {
      return false;
    }
  } catch {
    /* 坏状态码 → 继续走下面的判据 */
  }
  const type = _normalizeSpace(a.errorType).toLowerCase();
  if (type && type !== 'unknown' && !_ABSENCE_ERR_TYPES.has(type)) {
    return false;
  }
  if (type === 'unavailable') {
    return true;
  }
  const text = _normalizeSpace(a.error || a.message).toLowerCase();
  return /not installed|not found|未安装|未配置|未启用|no such file|enoent|is not available|unavailable/.test(
    text
  );
}

/** 人话字段归一：信封的 cause.human 可能是 humanizeFailure 的对象（见 failureCardModel）。 */
function _humanTextOf(v) {
  if (v == null) {
    return '';
  }
  if (typeof v === 'string') {
    return v.trim();
  }
  if (typeof v === 'object') {
    for (const k of ['sentence', 'reason', 'label', 'text', 'message']) {
      const s = typeof v[k] === 'string' ? v[k].trim() : '';
      if (s) {
        return s;
      }
    }
    return '';
  }
  return String(v).trim();
}

/**
 * 信封存在时，从**结构**里取摘要/失败项/建议项，而不是用正则从拼接文本里刮。
 *
 * 为什么值得：旧路径 `_extractFailureItems` 按 `真实失败原因` 段落刮，而那段是墙的
 * 原始输出——里面 kiro/cursor/trae 三条"没装 IDE"和真因平级罗列，刮出来的
 * `failurePreview` 有相当概率是条噪音。用户报障原话「错误混乱不直中要害」。
 *
 * 信封侧：主因、判词、hint 都是 `buildCliFailureEnvelope` 已经算出来的，本函数只是读。
 *
 * @returns {{summary:string, failureItems:string[], suggestionItems:string[]}|null}
 *          null = 信封不可用或形状不符 → 调用方走原有正则路径（逐字节不变）
 */
function _fromEnvelope(envelope) {
  try {
    if (!envelope || typeof envelope !== 'object' || envelope.enabled !== true) {
      return null;
    }
    const cause = envelope.cause && typeof envelope.cause === 'object' ? envelope.cause : null;
    if (!cause) {
      return null;
    }
    const attempts = Array.isArray(envelope.attempts) ? envelope.attempts : [];
    const sc = Number(cause.statusCode) || 0;
    const title = _normalizeSpace(envelope.title) || '请求未能完成';
    const human = _humanTextOf(cause.human) || _humanTextOf(cause.detail);
    const summary = _normalizeSpace(
      [title, human].filter(Boolean).join('：') + (sc > 0 ? ` (${sc})` : '')
    );

    // 失败项只收**非噪音**的 attempt——噪音由卡片归拢成一行，不该再占预览位。
    const failureItems = attempts
      .filter((a) => a && a.success === false && !_isEnvNoiseAttempt(a))
      .map((a) => {
        const who = _normalizeSpace(a.adapterKey || a.provider) || '未知通道';
        const why = _humanTextOf(a.error || a.message) || _normalizeSpace(a.errorType) || '失败';
        return `${who}: ${why}`;
      })
      .filter(Boolean);

    const suggestionItems = Array.isArray(envelope.hint)
      ? envelope.hint.map((h) => _normalizeSpace(h)).filter(Boolean)
      : [];

    if (!summary && failureItems.length === 0 && suggestionItems.length === 0) {
      return null;
    }
    return { summary, failureItems, suggestionItems };
  } catch {
    return null;
  }
}

function compactAiErrorReply(raw = '', options = {}, envelope = null) {
  const text = String(raw || '').trim();
  const lines = _toLines(text);

  // 信封优先：结构比正则刮得准。拿不到 → 原有路径，逐字节不变。
  const fromEnv = envelope ? _fromEnvelope(envelope) : null;
  const primary = fromEnv ? fromEnv.summary : _extractPrimaryReason(text, lines);
  const failures = fromEnv ? fromEnv.failureItems : _extractFailureItems(text, lines);
  const suggestions = fromEnv ? fromEnv.suggestionItems : _extractSuggestionItems(text, lines);

  const hasStructuredDetails =
    failures.length > 0 || suggestions.length > 0 || /真实失败原因|建议下一步/.test(text);
  const maxSummaryLen = Math.max(60, parseInt(String(options.maxSummaryLen || 160), 10) || 160);
  const maxSuggest = Math.max(1, parseInt(String(options.maxSuggestionLines || 2), 10) || 2);
  const maxFailurePreview = Math.max(1, parseInt(String(options.maxFailurePreview || 1), 10) || 1);

  const summarySource = primary || lines[0] || text || 'AI 请求失败';
  const summary = _truncate(summarySource, maxSummaryLen);
  const suggestionPreview = suggestions.slice(0, maxSuggest);
  const failurePreview = failures.slice(0, maxFailurePreview);

  return {
    summary,
    hasStructuredDetails,
    failureItems: failures,
    suggestionItems: suggestions,
    suggestionPreview,
    failurePreview,
    hiddenFailureCount: Math.max(0, failures.length - failurePreview.length),
    hiddenSuggestionCount: Math.max(0, suggestions.length - suggestionPreview.length),
    fromEnvelope: !!fromEnv,
    raw: text,
  };
}

function compactGatewayStatusText(raw = '', options = {}) {
  const text = _normalizeSpace(raw);
  if (!text) {
    return '';
  }
  const maxLen = Math.max(80, parseInt(String(options.maxLen || 180), 10) || 180);
  const compacted = compactAiErrorReply(text, {
    maxSummaryLen: maxLen,
    maxSuggestionLines: 1,
    maxFailurePreview: 1,
  });

  if (!compacted.hasStructuredDetails) {
    return _truncate(text, maxLen);
  }

  const segs = [`失败摘要: ${compacted.summary}`];
  if (compacted.suggestionPreview.length > 0) {
    segs.push(`建议: ${compacted.suggestionPreview.join('；')}`);
  }
  return _truncate(segs.join(' · '), maxLen);
}

module.exports = {
  compactAiErrorReply,
  compactGatewayStatusText,
};
