'use strict';

/**
 * thinkingSteps — pure projection of model thinking text into ThinkCard steps.
 *
 * A step = one thinking paragraph / numbered reasoning line. Each step carries
 * an index, a one-line summary clipped to 40 display columns and an honest
 * duration (stamped durationMs distributed by paragraph width; never invented
 * when the source has no timing).
 */

const { cjkWidth, truncateCjk, padCjk, fitLineLeftRight } = require('./wrapCjk');

const SUMMARY_COLS = 40;
const SIMILARITY_THRESHOLD = 0.85;

function stripAnsi(text) {
  return String(text == null ? '' : text).replace(
    /\x1b(?:\[[0-9:;<=>?]*[ -/]*[@-~]|\][\s\S]*?(?:\x07|\x1b\\)|[@-Z\\-_])/g,
    ''
  );
}

// 规范化文本：去空白/标点、转小写。用于判断「换了个标点/空白但其实是同一句」。
function normalizeStepText(text) {
  return stripAnsi(text)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?，。；：！？、'"“”‘’()`~～\[\]{}<>《》…—\-_/\\|]+/g, '');
}

// 32-bit FNV-1a：确定性、无依赖、跨进程稳定。
function stepHash(text) {
  const s = normalizeStepText(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${s.length}:${h.toString(36)}`;
}

function _bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i += 1) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

// Sørensen-Dice + 前缀包含度。流式增量常表现为「同一句越长越全」，包含度能把它
// 识别成同一步；Dice 处理同义改写改写幅度不大的重复确认。
function textSimilarity(a, b) {
  const x = normalizeStepText(a);
  const y = normalizeStepText(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  let dice = 0;
  if (x.length < 2 || y.length < 2) {
    dice = x === y ? 1 : 0;
  } else {
    const ax = _bigrams(x);
    const ay = _bigrams(y);
    let overlap = 0;
    for (const [g, n] of ax) {
      const m = ay.get(g);
      if (m) overlap += Math.min(n, m);
    }
    dice = (2 * overlap) / (x.length - 1 + (y.length - 1));
  }
  let contain = 0;
  if (x.includes(y) || y.includes(x)) {
    const ratio = Math.min(x.length, y.length) / Math.max(x.length, y.length);
    contain = 0.1 + 0.9 * ratio;
  }
  return Math.max(dice, contain);
}

function isSimilarText(a, b, threshold = SIMILARITY_THRESHOLD) {
  const x = normalizeStepText(a);
  const y = normalizeStepText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return textSimilarity(x, y) >= threshold;
}

function _ts(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function _ms(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 时间锚点：优先取真实的 startedAt/endedAt（timeline item 的 at/endedAt 也认），
// 缺省时用「开始 + 时长」推结束时刻，供合并步骤计算跨度。
function stepStartTs(step) {
  if (!step || typeof step !== 'object') return 0;
  return _ts(step.startedAt ?? step.startAt ?? step.startTime ?? step.timestamp ?? step.at);
}

function stepEndTs(step) {
  if (!step || typeof step !== 'object') return 0;
  const explicit = _ts(step.endedAt ?? step.endAt ?? step.endTime ?? step.completedAt);
  if (explicit) return explicit;
  const start = stepStartTs(step);
  const dur = _ms(step.durationMs);
  return start && dur ? start + dur : 0;
}

// 合并两个近似步骤的耗时不累加：保留首次开始时间与最新结束时间，用跨度算该步耗时。
// 两段都无时间戳时取较长的单步时长（不是相加），避免重复步骤把同一段耗时算两遍。
function mergeStepTiming(prev, step) {
  const pStart = stepStartTs(prev);
  const cStart = stepStartTs(step);
  if (pStart && cStart) {
    const start = Math.min(pStart, cStart);
    const end = Math.max(stepEndTs(prev) || pStart, stepEndTs(step) || cStart);
    prev.startedAt = start;
    prev.endedAt = end;
    prev.durationMs = Math.max(0, end - start);
    return prev;
  }
  const pDur = _ms(prev.durationMs);
  const cDur = _ms(step.durationMs);
  if (pDur > 0 || cDur > 0) prev.durationMs = Math.max(pDur, cDur);
  return prev;
}

// 合并连续近似步骤：保留较早一步的文本/摘要（除非新文本是它的更长前缀），
// 步骤编号不增加；耗时走 mergeStepTiming（首开始→末结束，不重复累加）。
function dedupeSimilarSteps(steps, threshold = SIMILARITY_THRESHOLD) {
  const out = [];
  for (const raw of Array.isArray(steps) ? steps : []) {
    if (!raw || typeof raw !== 'object') continue;
    const step = { ...raw };
    const prev = out[out.length - 1];
    if (prev && isSimilarText(prev.text || prev.summary || '', step.text || step.summary || '', threshold)) {
      mergeStepTiming(prev, step);
      const prevNorm = normalizeStepText(prev.text || prev.summary || '');
      const curNorm = normalizeStepText(step.text || step.summary || '');
      if (curNorm.length > prevNorm.length && curNorm.includes(prevNorm)) {
        prev.text = step.text || prev.text;
        prev.summary = step.summary || prev.summary;
      }
      prev.mergedCount = (Number(prev.mergedCount) || 1) + (Number(step.mergedCount) || 1);
      continue;
    }
    out.push(step);
  }
  return out;
}

// 文本分块级去重：合并相邻近似段（保留更长前缀文本），返回 `{text, mergedCount}`。
function dedupeSimilarChunks(chunks, threshold = SIMILARITY_THRESHOLD) {
  const out = [];
  for (const raw of Array.isArray(chunks) ? chunks : []) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) continue;
    const prev = out[out.length - 1];
    if (prev && isSimilarText(prev.text, text, threshold)) {
      const prevNorm = normalizeStepText(prev.text);
      const curNorm = normalizeStepText(text);
      if (curNorm.length > prevNorm.length && curNorm.includes(prevNorm)) prev.text = text;
      prev.mergedCount += 1;
      continue;
    }
    out.push({ text, mergedCount: 1 });
  }
  return out;
}

function formatDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  const total = Math.round(n / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m ${s}s`;
}

function splitNumbered(text) {
  const s = String(text || '');
  const re = /(?:^|\s)(\d{1,2}[.、)]\s+)/g;
  const hits = [];
  let m;
  while ((m = re.exec(s))) {
    hits.push(m.index + (m[0].length - m[1].length));
  }
  if (hits.length < 2) return null;
  const out = [];
  for (let i = 0; i < hits.length; i++) {
    const seg = s.slice(hits[i], i + 1 < hits.length ? hits[i + 1] : s.length).trim();
    if (seg) out.push(seg);
  }
  return out.length > 1 ? out : null;
}

/**
 * Split one thinking blob into step texts.
 * @param {string} text
 * @returns {string[]}
 */
function splitThinkingText(text) {
  const raw = stripAnsi(text).replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  let blocks = raw
    .split(/\n\s*\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (blocks.length <= 1) {
    const only = blocks[0] || raw.trim();
    const numbered = splitNumbered(only);
    if (numbered) {
      blocks = numbered;
    } else {
      const lines = only
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length > 1) {
        blocks = lines;
      } else {
        const sentences = only
          .split(/(?<=[。！？!?])\s*/)
          .map((s) => s.trim())
          .filter(Boolean);
        blocks = sentences.length > 1 ? sentences : [only];
      }
    }
  }
  return blocks;
}

/**
 * One-line step summary: strip list markers, collapse whitespace, clip to
 * `maxCols` display columns (default 40).
 */
function summarizeStep(text, maxCols = SUMMARY_COLS) {
  const cap = Math.max(4, Math.floor(Number(maxCols) || SUMMARY_COLS));
  const one = stripAnsi(text)
    .replace(/^\s*(?:\d{1,2}[.、)]|[-*•])\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncateCjk(one, cap);
}

function _distribute(chunks, totalMs) {
  const weights = chunks.map((c) => Math.max(1, cjkWidth(c)));
  const sum = weights.reduce((a, b) => a + b, 0);
  let left = Math.max(0, Number(totalMs) || 0);
  return chunks.map((chunk, i) => {
    if (left <= 0) return null;
    let ms;
    if (i === chunks.length - 1) ms = left;
    else {
      ms = Math.round((Number(totalMs) * weights[i]) / sum);
      left -= ms;
    }
    return Math.max(0, ms);
  });
}

/**
 * Build ThinkCard steps from committed timeline entries and/or a text blob.
 *
 * @param {{entries?:Array<{type?:string,text?:string,durationMs?:number}>, text?:string, totalDurationMs?:number}}
 * @returns {Array<{index:number, summary:string, text:string, durationMs:number|null}>}
 */
function buildThinkingSteps(input = {}) {
  const steps = [];
  const entries = Array.isArray(input.entries) ? input.entries : [];
  const thinkingEntries = entries.filter(
    (e) => e && e.type === 'thinking' && typeof e.text === 'string' && e.text.trim()
  );
  // 先在分块层合并近似重复段，再把耗时摊到唯一步骤上：
  // 重复段不占步骤编号，同一段耗时也不会被摊两次。
  const addChunks = (chunks, totalMs, anchors) => {
    const unique = dedupeSimilarChunks(chunks);
    if (unique.length === 0) return;
    const durs = _distribute(unique.map((c) => c.text), totalMs);
    let cursor = anchors ? anchors.start : 0;
    unique.forEach((chunk, i) => {
      const dur = durs && durs[i] != null ? durs[i] : null;
      const step = {
        index: 0,
        summary: summarizeStep(chunk.text),
        text: chunk.text,
        durationMs: dur,
        mergedCount: chunk.mergedCount,
      };
      if (anchors && anchors.start && dur != null) {
        step.startedAt = cursor;
        step.endedAt = cursor + dur;
        cursor += dur;
      }
      steps.push(step);
    });
  };
  if (thinkingEntries.length > 0) {
    for (const entry of thinkingEntries) {
      const start = _ts(entry.startedAt ?? entry.at ?? entry.timestamp);
      const end = _ts(entry.endedAt ?? entry.completedAt);
      const explicit = _ms(entry.durationMs);
      const totalMs = explicit || (start && end > start ? end - start : 0);
      const anchors = start ? { start, end: end || start + totalMs } : null;
      addChunks(splitThinkingText(entry.text), totalMs, anchors);
    }
  } else if (typeof input.text === 'string' && input.text.trim()) {
    addChunks(splitThinkingText(input.text), Number(input.totalDurationMs) || 0, null);
  }
  // 跨 entry 边界上的近似步骤仍按跨度合并；编号只按唯一逻辑步骤重排。
  const rawSteps = dedupeSimilarSteps(steps);
  return rawSteps.map((s, i) => ({ ...s, index: i + 1 }));
}

function totalDurationOf(steps) {
  let sum = 0;
  for (const s of steps || []) sum += Number(s.durationMs) || 0;
  return sum;
}

// 原始思考文本里可能夹着模型重复确认的整句；展开态也要按同一步骤口径去重。
function dedupeThinkingText(text) {
  const blocks = splitThinkingText(text);
  const kept = [];
  for (const block of blocks) {
    const last = kept[kept.length - 1];
    if (last && isSimilarText(last, block)) continue;
    kept.push(block);
  }
  return kept;
}

/**
 * Build the display rows for a ThinkCard.
 *
 * @param {object} opts
 * @returns {string[]} plain-text rows; the caller paints the left bar blue.
 */
function buildThinkCardLines(opts = {}) {
  const cap = Math.max(20, Math.floor(Number(opts.cols) || 80));
  const inner = Math.max(4, cap - 2);
  const steps = Array.isArray(opts.steps) ? opts.steps : [];
  const status = opts.status === 'thinking' ? 'thinking' : 'done';
  const expanded = !!opts.expanded;
  const summaryOnly = !!opts.summaryOnly;
  const spinner = opts.spinner || '◐';
  const reasoningTokens = Math.max(0, Math.floor(Number(opts.reasoningTokens) || 0));
  const processSteps = Math.max(0, Math.floor(Number(opts.processSteps) || 0));
  const processRow =
    processSteps > 0
      ? '│ ' +
        padCjk(
          `过程 ${processSteps} 步${
            formatDuration(opts.processDurationMs)
              ? ` · ${formatDuration(opts.processDurationMs)}`
              : ''
          }`,
          inner
        )
      : null;
  const rows = [];
  if (steps.length === 0 && reasoningTokens > 0) {
    rows.push(fitLineLeftRight(`╭ 思考 ${reasoningTokens} tokens（内容未返回）`, '', cap));
    if (processRow) rows.push(processRow);
    rows.push('╰');
    return rows;
  }
  if (opts.noThinking) {
    rows.push(fitLineLeftRight('╭ 思考 · 该模型不输出思考链', '', cap));
    if (processRow) rows.push(processRow);
    rows.push('╰');
    return rows;
  }
  const totalMs =
    Number(opts.totalMs) > 0 ? Number(opts.totalMs) : totalDurationOf(steps);
  const dur = formatDuration(totalMs);
  const chars =
    Number(opts.chars) > 0
      ? Math.floor(Number(opts.chars))
      : steps.reduce((sum, s) => sum + normalizeStepText(s.text || '').length, 0);
  let left;
  if (status === 'thinking') {
    const parts = [`思考 · ${steps.length || 1} 步`];
    if (chars > 0) parts.push(`${chars} 字`);
    if (dur) parts.push(dur);
    parts.push(`思考中 ${spinner}`);
    left = `╭ ${parts.join(' · ')}`;
  } else {
    left = `╭ 思考 · ${steps.length} 步${chars > 0 ? ` · ${chars} 字` : ''}${dur ? ` · ${dur}` : ''} · 已完成`;
  }
  const right = expanded ? '[Tab/点击 收起]' : '[Tab/点击 展开]';
  rows.push(fitLineLeftRight(left, right, cap));
  if (processRow) rows.push(processRow);
  // 折叠态只保留一个摘要行：同一轮思考的后续 delta 只更新字数/耗时，不新增行。
  // 展开态才渲染明细步骤（主视图的可折叠详情）。
  if (expanded && !summaryOnly) {
    for (const step of steps) {
      const d = formatDuration(step.durationMs) || '—';
      const label = `${step.index}. ${step.summary}`;
      rows.push('│ ' + fitLineLeftRight(label, d, inner));
    }
    if (steps.length === 0 && status === 'thinking') {
      rows.push('│ ' + padCjk(`${spinner} 等待模型输出思考…`, inner));
    }
  }
  rows.push('╰');
  return rows;
}

module.exports = {
  SUMMARY_COLS,
  SIMILARITY_THRESHOLD,
  stripAnsi,
  formatDuration,
  splitThinkingText,
  summarizeStep,
  normalizeStepText,
  stepHash,
  textSimilarity,
  isSimilarText,
  stepStartTs,
  stepEndTs,
  mergeStepTiming,
  dedupeSimilarChunks,
  dedupeSimilarSteps,
  dedupeThinkingText,
  buildThinkingSteps,
  totalDurationOf,
  buildThinkCardLines,
};
