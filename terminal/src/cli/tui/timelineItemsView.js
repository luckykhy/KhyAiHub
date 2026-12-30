'use strict';

/**
 * Pure projection of TimelineStore items into TUI text rows.
 * Shared by the inline viewport projection and the committed <Static> renderer
 * so both show the same arrival order and styles.
 */

const { collectToolUrls, isEvaluationNarration } = require('../../../../core/runtime/node/backend/src/services/processWorkflow');
const { parseJsonLoose, formatJsonFence, formatJsonLines, describeJsonShape } = require('../../../../core/runtime/node/backend/src/services/structuredJson');
const { wrapCell } = require('./wrapCell');

const TOOL_LABELS = {
  websearch: 'search',
  web_search: 'search',
  webfetch: 'fetch',
  web_fetch: 'fetch',
  read: 'read',
  readfile: 'read',
  write: 'write',
  writefile: 'write',
  createfile: 'write',
  create_file: 'write',
  edit: 'edit',
  editfile: 'edit',
  multiedit: 'edit',
  multi_edit: 'edit',
  applypatch: 'edit',
  apply_patch: 'edit',
  patch: 'edit',
  replaceatlocation: 'edit',
  replace_at_location: 'edit',
  delete: 'delete',
  deletefile: 'delete',
  delete_file: 'delete',
  remove: 'delete',
  removefile: 'delete',
  rm: 'delete',
  unlink: 'delete',
  rmdir: 'delete',
  bash: 'shell',
  shell: 'shell',
  powershell: 'shell',
  pwsh: 'shell',
  cmd: 'shell',
  terminal: 'shell',
};

function toolLabel(name) {
  const raw = String(name || 'tool').trim();
  return TOOL_LABELS[raw.toLowerCase().replace(/[\s_-]/g, '')] || raw;
}

function summarizeArgs(input) {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input : '';
  const rec = input;
  const keys = ['query', 'q', 'command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'url', 'keyword', 'prompt', 'description'];
  for (const key of keys) {
    const value = rec[key];
    if (typeof value === 'string' && value.trim()) {
      const one = value.replace(/\s+/g, ' ').trim();
      return one.length > 60 ? `${one.slice(0, 60)}…` : one;
    }
  }
  return Object.keys(rec).slice(0, 3).join(', ');
}

function clipOne(text, max = 56) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

function summarizeResult(result, error, structuredResult) {
  const raw = error !== undefined && error !== '' ? error : result;
  if (raw == null && structuredResult == null) return '';
  const parsed =
    structuredResult !== undefined && structuredResult !== null
      ? structuredResult
      : parseJsonLoose(raw);
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed)) return `JSON 数组 · ${parsed.length} 项`;
    for (const key of ['results', 'items', 'entries', 'matches', 'hits', 'sources']) {
      if (Array.isArray(parsed[key])) return `${parsed[key].length} 条结果`;
    }
    if (typeof parsed.count === 'number') return `${parsed.count} 条结果`;
    if (typeof parsed.total === 'number') return `${parsed.total} 条结果`;
    if (typeof parsed.summary === 'string') return clipOne(parsed.summary);
    if (typeof parsed.message === 'string') return clipOne(parsed.message);
    if (parsed.deleted === true) return '已删除';
    if (typeof parsed.lines === 'number') return `${parsed.lines} 行`;
    if (typeof parsed.text === 'string') return clipOne(parsed.text);
    if (parsed.success === true) return '成功';
    const shape = describeJsonShape(parsed);
    if (shape) return clipOne(shape);
  }
  const text = typeof raw === 'string' ? raw : JSON.stringify(parsed || raw);
  const first = String(text || '').split('\n').map((ln) => ln.trim()).find(Boolean) || '';
  return clipOne(first);
}

function formatToolLine(item, opts = {}) {
  const rawLabel = toolLabel(item.name);
  const label =
    item.toolKind && ['write', 'edit', 'delete'].includes(item.toolKind) && rawLabel === 'shell'
      ? item.toolKind
      : rawLabel;
  let args = summarizeArgs(item.input);
  if (
    (label === 'write' || label === 'edit') &&
    item.input &&
    typeof item.input === 'object' &&
    typeof item.input.content === 'string' &&
    item.input.content
  ) {
    args = `${args}${args ? ' ' : ''}(${item.input.content.split('\n').length} 行)`;
  }
  const status = item.status === 'running' ? '… 运行中' : item.status === 'error' ? '✗ 失败' : '✓ 完成';
  const now = Number(opts.now) || Date.now();
  const durMs =
    Number(item.elapsedMs) > 0
      ? Number(item.elapsedMs)
      : item.completedAt && item.startedAt && item.completedAt > item.startedAt
        ? item.completedAt - item.startedAt
        : item.status === 'running' && item.startedAt
          ? Math.max(0, now - Number(item.startedAt))
          : 0;
  const dur = durMs > 0 ? ` ${(durMs / 1000).toFixed(1)}s` : '';
  const summary = summarizeResult(item.result, item.error, item.structuredResult);
  return `▸ ${label}${args ? ` ${args}` : ''}  ${status}${dur}${summary ? ` · ${summary}` : ''}  [Enter/点击 展开]`;
}

function artifactLines(item) {
  const lines = [];
  const seen = new Set();
  let idx = 0;
  for (const a of Array.isArray(item.artifacts) ? item.artifacts : []) {
    if (!a || !a.path) continue;
    const key = `${a.action}|${a.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    idx += 1;
    const actionLabel =
      a.action === 'delete'
        ? '删除'
        : a.action === 'edit'
          ? '编辑'
          : a.action === 'read'
            ? '读取'
            : '写入';
    const stats = [
      typeof a.added === 'number' && a.added > 0 ? `+${a.added}` : '',
      typeof a.removed === 'number' && a.removed > 0 ? `-${a.removed}` : '',
      typeof a.lines === 'number' && a.lines > 0 ? `${a.lines} 行` : '',
      a.via === 'shell' ? 'via shell' : '',
    ]
      .filter(Boolean)
      .join(' ');
    lines.push(`产物[${idx}]: ${actionLabel} ${a.path}${stats ? ` (${stats})` : ''}`);
  }
  return lines;
}

function resultMetaLine(parsed, opts = {}) {
  const bits = [];
  if (typeof parsed.query === 'string' && parsed.query.trim()) bits.push(`查询: ${parsed.query.trim()}`);
  if (typeof parsed.engine === 'string' && parsed.engine.trim()) bits.push(`引擎: ${parsed.engine.trim()}`);
  if (typeof parsed.provider === 'string' && parsed.provider.trim()) bits.push(`来源: ${parsed.provider.trim()}`);
  if (!opts.skipCount) {
    if (typeof parsed.total === 'number') bits.push(`共 ${parsed.total} 条`);
    if (typeof parsed.count === 'number') bits.push(`共 ${parsed.count} 条`);
  }
  if (typeof parsed.elapsedMs === 'number') bits.push(`耗时 ${parsed.elapsedMs}ms`);
  if (parsed.cached === true) bits.push('缓存命中');
  return bits.join(' · ');
}

function pushResultEntryLines(lines, entry, index, expanded) {
  const rec = entry && typeof entry === 'object' ? entry : { value: entry };
  const title = String(rec.title || rec.name || rec.value || '').trim();
  const url = String(rec.url || rec.link || rec.href || '').trim();
  const snippet = String(rec.snippet || rec.description || rec.summary || '').trim();
  lines.push(`${index + 1}. ${title || url}${title && url ? ` — ${url}` : ''}`);
  if (snippet) {
    const cap = expanded ? 220 : 120;
    lines.push(`   摘要: ${snippet.length > cap ? `${snippet.slice(0, cap)}…` : snippet}`);
  }
  const extras = [
    ['source', '来源'],
    ['publishedAt', '时间'],
    ['publishDate', '时间'],
    ['date', '时间'],
    ['author', '作者'],
    ['score', '评分'],
    ['rank', '排名'],
    ['category', '分类'],
  ];
  for (const [key, label] of extras) {
    const value = rec[key];
    if (value === undefined || value === null || value === '') continue;
    lines.push(`   ${label}: ${String(value).slice(0, 120)}`);
  }
}

function resultPreviewLines(item, expanded, maxCollapsed = 4) {
  if (item.status === 'running') return [];
  const lines = [];
  const parsed = item.structuredResult;
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed)) {
      lines.push(`结果: 共 ${parsed.length} 项`);
      const lim = expanded ? 20 : maxCollapsed;
      parsed.slice(0, lim).forEach((entry, i) => pushResultEntryLines(lines, entry, i, expanded));
      if (parsed.length > lim) lines.push(`… 另有 ${parsed.length - lim} 项（展开查看全部）`);
      return lines;
    }
    for (const key of ['results', 'items', 'entries', 'matches', 'hits']) {
      if (Array.isArray(parsed[key])) {
        const meta = resultMetaLine(parsed, { skipCount: true });
        lines.push(`结果: 共 ${parsed[key].length} 条${meta ? ` · ${meta}` : ''}`);
        const arr = parsed[key];
        const lim = expanded ? 20 : maxCollapsed;
        arr.slice(0, lim).forEach((entry, i) => pushResultEntryLines(lines, entry, i, expanded));
        if (arr.length > lim) lines.push(`… 另有 ${arr.length - lim} 项（展开查看全部）`);
        return lines;
      }
    }
    const meta = resultMetaLine(parsed);
    if (meta) lines.push(`结果: ${meta}`);
    for (const key of ['text', 'output', 'content', 'summary', 'message']) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        const out = String(parsed[key]).split('\n').slice(0, expanded ? 60 : maxCollapsed);
        if (parsed.exitCode !== undefined) out.unshift(`退出码: ${parsed.exitCode}`);
        return lines.concat(out);
      }
    }
    if (typeof parsed.exitCode === 'number') lines.push(`退出码: ${parsed.exitCode}`);
    if (lines.length > 0) {
      return lines.concat(formatJsonLines(parsed, { maxLines: expanded ? 60 : maxCollapsed }));
    }
  }
  const raw = item.status === 'error' ? item.error || '' : item.result || '';
  if (!raw) return lines;
  const all = String(raw).split('\n');
  const shown = formatJsonLines(raw, { maxLines: expanded ? 60 : maxCollapsed });
  if (all.length > shown.length) shown.push(`… 共 ${all.length} 行（展开查看全部）`);
  return shown;
}
function bodyLinesOf(item) {
  const lines = [];
  const input = item.input;
  if (input && typeof input === 'object' && Object.keys(input).length > 0) {
    lines.push('输入（结构化 JSON）:');
    for (const ln of formatJsonLines(input, { maxLines: 40 })) lines.push('  ' + ln);
  }
  return lines;
}

function pushMarkdownRows(rows, text, cols, renderMarkdown, tone, prefix) {
  const source = formatJsonFence(text, { maxChars: 4000 });
  const rendered = typeof renderMarkdown === 'function' ? renderMarkdown(source, cols) : source;
  const lines = String(rendered == null ? '' : rendered).split('\n');
  for (const ln of lines) rows.push({ text: `${prefix || ''}${ln}`, tone, zone: null });
}

/**
 * @param {Array} items TimelineStore items
 * @param {{cols?:number, expanded?:boolean, expandedThinking?:Set, renderMarkdown?:Function, keyBase?:string}} opts
 * @returns {{ rows:Array<{text:string, tone:string, zone:string|null, mark?:object|null}> }}
 */
function buildTimelineRows(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const cols = Math.max(20, Number(opts.cols) || 80);
  const expanded = !!opts.expanded;
  const renderMarkdown = typeof opts.renderMarkdown === 'function' ? opts.renderMarkdown : (t) => t;
  const expandedThinking = opts.expandedThinking;
  const keyBase = String(opts.keyBase || 'msg');
  const now = Number(opts.now) || Date.now();
  const rows = [];
  let prevKind = '';
  let answerCount = 0;

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'thinking') {
      const run = [item];
      while (i + 1 < list.length && list[i + 1] && list[i + 1].kind === 'thinking') {
        i += 1;
        run.push(list[i]);
      }
      const text = run.map((it) => it.text || '').join('\n').trim();
      if (!text) continue;
      const live = run.some((it) => it.state === 'streaming');
      const thinkingLeaf = require('./thinkingSteps');
      const uniqueBlocks = thinkingLeaf.dedupeThinkingText(text);
      const lines = (uniqueBlocks.length ? uniqueBlocks.join('\n') : text).split('\n').filter((l) => l.trim());
      const key = `${keyBase}:tl:${run[0].id || i}`;
      const open = expanded || (expandedThinking && typeof expandedThinking.has === 'function' && expandedThinking.has(key));
      const bar = live ? '┃ ' : '│ ';
      const tone = live ? 'thinking-live' : 'thinking-done';
      const chars = text.replace(/\s+/g, '').length;
      const durMs = run.reduce((sum, it) => sum + (Number(it.durationMs) || 0), 0);
      // 同一轮思考只保留一个折叠摘要行；delta 只更新字数/耗时，不逐行追加。
      const summary = live
        ? `  ${bar}💭 思考中 · ${chars} 字`
        : `  ${bar}💭 思考 · ${chars} 字${durMs > 0 ? ` · ${(durMs / 1000).toFixed(1)}s` : ''}${open ? '' : '（Enter/点击 展开）'}`;
      rows.push({
        text: summary,
        tone,
        zone: 'thinking',
        mark: { kind: 'thinking', key, body: false },
      });
      if (open) {
        for (let idx = 0; idx < lines.length; idx += 1) {
          rows.push({
            text: `  ${bar}${lines[idx]}`,
            tone,
            zone: 'thinking',
            mark: { kind: 'thinking', key, body: true },
          });
        }
      }
      prevKind = 'thinking';
      continue;
    }
    if (item.kind === 'tool') {
      if (rows.length > 0 && rows[rows.length - 1].tone !== 'gap') {
        rows.push({ text: '', tone: 'gap', zone: null, mark: null });
      }
      const rawLabel = toolLabel(item.name);
      const cardLabel =
        item.toolKind && ['write', 'edit', 'delete'].includes(item.toolKind) && rawLabel === 'shell'
          ? `${item.toolKind} shell`
          : rawLabel;
      rows.push({ text: `  ╭─ 工具卡片 · ${cardLabel}`, tone: 'tool-border', zone: 'tool', mark: null });
      const header = formatToolLine(item, { now });
      const innerWidth = Math.max(20, cols - 6);
      let headerLines = [header];
      try {
        const wrapped = wrapCell(header, innerWidth);
        if (Array.isArray(wrapped)) headerLines = wrapped;
        else if (typeof wrapped === 'string') headerLines = wrapped.split('\n');
      } catch {
        headerLines = [header];
      }
      const tone = item.status === 'error' ? 'tool-err' : item.status === 'running' ? 'tool-running' : 'tool-ok';
      for (const line of headerLines) {
        rows.push({ text: `  │ ${line}`, tone, zone: 'tool', mark: null });
      }
      for (const line of artifactLines(item)) {
        rows.push({ text: `  │ ${line}`, tone: 'tool-artifact', zone: 'tool', mark: null });
      }
      const preview = resultPreviewLines(item, expanded);
      for (const line of preview) {
        rows.push({ text: `  │ ${line}`, tone: 'tool-result', zone: 'tool', mark: null });
      }
      if (!expanded && preview.length > 0) {
        const full = resultPreviewLines(item, true);
        if (full.length > preview.length) {
          rows.push({ text: '  │ … 展开查看全部结果', tone: 'tool-detail', zone: 'tool', mark: null });
        }
      }
      const diffRows = item.diff && Array.isArray(item.diff.rows) ? item.diff.rows : [];
      if (diffRows.length > 0) {
        const diffPath = item.diff && item.diff.filePath ? ` · ${item.diff.filePath}` : '';
        rows.push({
          text: `  │ 变更${diffPath} (+${item.diff.added || 0} -${item.diff.removed || 0}):`,
          tone: 'tool-diff',
          zone: 'tool',
          mark: null,
        });
        const lim = expanded ? 120 : 3;
        for (const row of diffRows.slice(0, lim)) {
          const sign = row.kind === 'add' ? '+' : row.kind === 'del' || row.kind === 'remove' ? '-' : ' ';
          const num = row.kind === 'add' ? row.numNew ?? row.num : row.num ?? row.numNew;
          const gutter = num !== undefined && num !== null ? String(num).padStart(3, ' ') : '   ';
          rows.push({ text: `  │ ${sign}${gutter} ${row.text || ''}`, tone: 'tool-diff', zone: 'tool', mark: null });
        }
        if (diffRows.length > lim) {
          rows.push({
            text: `  │   … 展开查看全部 ${diffRows.length} 变更行`,
            tone: 'tool-detail',
            zone: 'tool',
            mark: null,
          });
        }
      }
      if (expanded) {
        for (const ln of bodyLinesOf(item)) {
          rows.push({ text: `  │ ${ln}`, tone: 'tool-detail', zone: 'tool', mark: null });
        }
      }
      rows.push({ text: '  ╰─', tone: 'tool-border', zone: 'tool', mark: null });
      prevKind = 'tool';
      continue;
    }
    if (item.kind === 'narration') {
      const text = String(item.text || '').trim();
      if (!text) continue;
      const evaluation = item.evaluation != null ? !!item.evaluation : isEvaluationNarration(text);
      pushMarkdownRows(rows, text, cols, renderMarkdown, evaluation ? 'evaluation' : 'narration', evaluation ? '◌ ' : '');
      prevKind = 'narration';
      continue;
    }
    if (item.kind === 'answer' || item.kind === 'pending') {
      const text = String(item.text || '');
      if (!text.trim()) continue;
      if (answerCount > 0) rows.push({ text: '', tone: 'gap', zone: null, mark: null });
      pushMarkdownRows(rows, text, cols, renderMarkdown, 'answer', '');
      answerCount += 1;
      prevKind = 'answer';
      continue;
    }
    if (item.kind === 'permission') {
      rows.push({ text: `  ⏸ ${item.text || '权限确认'}`, tone: 'meta', zone: null, mark: null });
      prevKind = 'permission';
      continue;
    }
    if (item.kind === 'failover') {
      rows.push({ text: `  ⇄ ${item.text || '通道切换'}`, tone: 'meta', zone: null, mark: null });
      prevKind = 'failover';
      continue;
    }
    if (item.kind === 'round_meta') {
      rows.push({ text: `  · ${item.text || ''}`, tone: 'meta', zone: null, mark: null });
      prevKind = 'round_meta';
      continue;
    }
    if (item.kind === 'interjection') {
      const text = String(item.text || '').trim();
      if (!text) continue;
      if (rows.length > 0 && rows[rows.length - 1].tone !== 'gap') {
        rows.push({ text: '', tone: 'gap', zone: null, mark: null });
      }
      rows.push({ text: '  你中途插话:', tone: 'narration', zone: null, mark: null });
      for (const line of wrapCell(text, Math.max(20, cols - 4))) {
        rows.push({ text: `  › ${line}`, tone: 'narration', zone: null, mark: null });
      }
      prevKind = 'interjection';
    }
  }
  const urls = collectToolUrls(list);
  if (urls.length > 0) {
    if (rows.length > 0) rows.push({ text: '', tone: 'gap', zone: null, mark: null });
    rows.push({ text: '  来源:', tone: 'source', zone: null, mark: null });
    for (const url of urls) {
      rows.push({ text: `  - ${url}`, tone: 'source', zone: null, mark: null });
    }
  }
  return { rows };
}

module.exports = {
  buildTimelineRows,
  formatToolLine,
  summarizeArgs,
  summarizeResult,
};
