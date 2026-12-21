'use strict';

/**
 * transcriptLinesHybrid.js — 终端唯一形态：应用内 Viewport 的已提交转录。
 *
 * 默认路径（KHY_INLINE_TRANSCRIPT 默认开）的已提交转录不是 React 组件，而是
 * transcriptLines.js 产出的**纯文本行**。这一层把工具行重写成与实时区 / 经典
 * REPL **逐字段相同**的一行：
 *
 *   ⏺ 读取 src/x.js · 340 行 · 0.2s
 *   ✗ 执行 false — EXIT_1 failed
 *
 * 不再有 `◆/✓/⚙`、不再有 `── 工具 ──` 分区标签、不再折成 `⚙ N 个工具` 计数头、
 * 工具行之间不留空行。工具名/结果量/耗时全部来自 terminalStructure.describeTool，
 * 三个面因此不可能各拼一套措辞。
 *
 * 为什么是包装而不是直接改 transcriptLines.js：
 *   该文件现为 981 行，超过 R2c「改动文件 > 800 行 = error」且不在巨石豁免里。
 *   这里整棵投影原样调用，只重建 lines 数组；roles / folds / zones 同步删同一批
 *   下标（分区标签），Viewport 的「屏幕行 == lines 下标」不变量保持不变。
 */

const _orig = require('./transcriptLines');

// 行首：可选缩进 + 旧字形 + 一个空白。只认行首，正文里的同名符号不动。
const _HEAD_GLYPH = /^(\s*)[◆✓⚙](\s)/;
// 已提交工具行：`  ◆ Read(src/a.js)` / `  ✓ Read(...)` / `  ✗ Bash(...) — 失败`。
const _TOOL_LINE = /^(\s*)([◆✓✗])\s+([A-Za-z][\w.-]*)(?:\((.*)\))?( — .*)?$/;
// T-045 主动线分区标签：`── 工具 ──` / `── 通知 ──`。
const _ZONE_LABEL = /^── .+ ──$/;

function _withNoGroups(opts) {
  // 统一文法：连续工具不再折成计数头，每个工具都留一行。
  const base = opts && typeof opts === 'object' ? opts : {};
  const env = Object.assign({}, base.env || process.env, {
    KHY_TUI_INLINE_TOOL_GROUPS: '0',
  });
  return Object.assign({}, base, { env });
}

function _coalesceToolEntries(messages) {
  // 把连续的 {type:'tool'} / {type:'tools'} 合并成一个 tools 段：投影只插一次
  // 分区标签，工具行之间不插空行；单条工具也不再依赖 Group 路径才可见。
  if (!Array.isArray(messages)) {
    return messages;
  }
  let changed = false;
  const out = messages.map((msg) => {
    if (!msg || !Array.isArray(msg.timeline)) {
      return msg;
    }
    const timeline = [];
    let pending = [];
    const flush = () => {
      if (pending.length > 0) {
        timeline.push({ type: 'tools', tools: pending });
        pending = [];
      }
    };
    for (const e of msg.timeline) {
      if (e && e.type === 'tool') {
        pending.push(e.tool);
        changed = true;
        continue;
      }
      if (e && e.type === 'tools' && Array.isArray(e.tools)) {
        pending.push(...e.tools);
        changed = true;
        continue;
      }
      flush();
      timeline.push(e);
    }
    flush();
    return changed ? Object.assign({}, msg, { timeline }) : msg;
  });
  return changed ? out : messages;
}

function _toolSeq(messages) {
  const seq = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg) {
      continue;
    }
    if (Array.isArray(msg.timeline)) {
      for (const e of msg.timeline) {
        if (e && e.type === 'tool' && e.tool) {
          seq.push(e.tool);
        } else if (e && e.type === 'tools' && Array.isArray(e.tools)) {
          seq.push(...e.tools);
        }
      }
    } else if (Array.isArray(msg.tools)) {
      seq.push(...msg.tools);
    }
  }
  return seq;
}

function _canonicalHeaders(messages) {
  const ts = require('../terminalStructure');
  return _toolSeq(messages).map((t) => {
    if (!t) {
      return null;
    }
    const name = t.name || t.toolName || t.tool || '';
    const input = t.input ?? t.args ?? t.parameters ?? t.arguments ?? {};
    const result = t.result ?? null;
    const dur = t.durationMs != null ? t.durationMs : result && result.durationMs;
    try {
      const d = ts.describeTool(name, input, result, dur || 0);
      return { header: d.header, reason: d.reason || '' };
    } catch {
      return null;
    }
  });
}

function _fit(text, width) {
  try {
    return require('../formatters').truncateToWidth(text, Math.max(20, width));
  } catch {
    return text;
  }
}

function _mapLine(line, queue, cols) {
  if (typeof line !== 'string' || !line) {
    return [line];
  }
  const m = line.match(_TOOL_LINE);
  if (m) {
    const canonical = queue.length > 0 ? queue.shift() : null;
    if (canonical && canonical.header) {
      const out = [`${m[1]}${_fit(canonical.header, cols - m[1].length)}`];
      if (canonical.reason) {
        out.push(`${m[1]}  ${_fit(canonical.reason, cols - m[1].length - 2)}`);
      }
      return out;
    }
    // 队列缺失（异常/旧记录）→ 至少把字形与动词统一，绝不回退到 ◆/✓。
    let verb = m[3];
    try {
      verb = require('../toolDisplayLine').toolVerb(m[3]) || verb;
    } catch {
      /* 动词表不可用 → 保留英文工具名 */
    }
    const glyph = m[2] === '✗' ? '✗' : '▸';
    const target = m[4] ? ` ${m[4]}` : '';
    return [`${m[1]}${glyph} ${verb}${target}${m[5] || ''}`];
  }
  return [line.replace(_HEAD_GLYPH, '$1▸$2')];
}

function _mapRecords(rec, queue, cols) {
  const lines = [];
  const roles = [];
  const folds = [];
  const zones = [];
  for (let i = 0; i < rec.lines.length; i++) {
    const mapped = _mapLine(rec.lines[i], queue, cols);
    for (let j = 0; j < mapped.length; j++) {
      lines.push(mapped[j]);
      roles.push(Array.isArray(rec.roles) ? rec.roles[i] : undefined);
      folds.push(Array.isArray(rec.folds) ? rec.folds[i] : undefined);
      zones.push(Array.isArray(rec.zones) ? rec.zones[i] : undefined);
    }
  }
  return { lines, roles, folds, zones };
}

function _pick(rec, keep) {
  if (keep.length === rec.lines.length) {
    return rec;
  }
  const pick = (arr) => (Array.isArray(arr) ? keep.map((i) => arr[i]) : arr);
  return Object.assign({}, rec, {
    lines: pick(rec.lines),
    roles: pick(rec.roles),
    folds: pick(rec.folds),
    zones: pick(rec.zones),
  });
}

function _dropZoneLabels(rec) {
  const keep = [];
  for (let i = 0; i < rec.lines.length; i++) {
    if (typeof rec.lines[i] === 'string' && _ZONE_LABEL.test(rec.lines[i])) {
      continue;
    }
    keep.push(i);
  }
  return _pick(rec, keep);
}

function buildTranscriptLineRecords(messages, opts) {
  const base = opts && typeof opts === 'object' ? opts : {};
  if (base.cards !== false) {
    // Default: three-card grammar (ThinkCard / tool card / SystemEventCard).
    // cards:false keeps the legacy hybrid projection for old callers.
    return require('./cardTranscript').projectCardTranscript(messages, base);
  }
  const cols = Number(base.cols) > 0 ? Number(base.cols) : 80;
  // Low-level fix: coalesce once, then derive both the canonical header queue
  // and the original records from the same coalesced result.
  const coalesced = _coalesceToolEntries(messages);
  const queue = _canonicalHeaders(coalesced);
  const rec = _orig.buildTranscriptLineRecords(coalesced, _withNoGroups(opts));
  if (!rec || !Array.isArray(rec.lines)) {
    return rec;
  }
  const noLabels = _dropZoneLabels(rec);
  const mapped = _mapRecords(noLabels, queue, cols);
  return Object.assign({}, noLabels, mapped);
}

function buildTranscriptLines(messages, opts) {
  const rec = buildTranscriptLineRecords(messages, opts);
  return rec && Array.isArray(rec.lines) ? rec.lines : [];
}

module.exports = Object.assign({}, _orig, {
  buildTranscriptLines,
  buildTranscriptLineRecords,
});
