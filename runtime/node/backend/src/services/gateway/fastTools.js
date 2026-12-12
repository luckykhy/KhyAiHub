'use strict';

/**
 * fastTools.js — Batch tools (magpie fast-tools parity).
 *
 * batchSearch: many queries in one call.
 * readSlices:  many files' line ranges; big files return an outline.
 * applyEdits:  in-memory edits applied only when every one matches.
 * runChecks:   parallel commands; only failures surface output.
 * Every result is capped at 8000 bytes.
 */

const OUT_CAP = 8000;

function cap(s) {
  const t = String(s == null ? '' : s);
  return t.length <= OUT_CAP ? t : t.slice(0, OUT_CAP) + '\n…[capped]';
}

function nearest(text, needle) {
  const lines = String(text || '').split('\n');
  let best = null, bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let score = 0;
    for (const ch of String(needle || '')) if (line.includes(ch)) score++;
    if (score > bestScore) { bestScore = score; best = i + 1; }
  }
  return best;
}

function batchSearch(queries, searchFn) {
  const out = [];
  for (const q of (queries || []).slice(0, 20)) {
    try {
      const r = typeof searchFn === 'function' ? searchFn(q) : [];
      out.push({ query: q, results: Array.isArray(r) ? r.slice(0, 50) : [r] });
    } catch (e) {
      out.push({ query: q, error: String(e && e.message ? e.message : e), results: [] });
    }
  }
  return { text: cap(JSON.stringify(out, null, 2)), items: out };
}

function outlineOf(content) {
  const lines = String(content || '').split('\n');
  const hits = [];
  lines.forEach((line, i) => {
    if (/^\s*(function|class|const|let|var|def|export|import)\b/.test(line) || /^\s*#/.test(line)) hits.push((i + 1) + ': ' + line.trim().slice(0, 120));
  });
  return hits.slice(0, 40).join('\n');
}

function readSlices(requests, readFn) {
  const out = [];
  for (const req of (requests || []).slice(0, 20)) {
    const file = req && req.file;
    try {
      const content = typeof readFn === 'function' ? readFn(file) : '';
      const lines = String(content || '').split('\n');
      if (lines.length > 250 && !(req && typeof req.start === 'number')) {
        out.push({ file, outline: outlineOf(content), totalLines: lines.length });
      } else {
        const start = (req && typeof req.start === 'number') ? req.start : 0;
        const end = (req && typeof req.end === 'number') ? req.end : lines.length;
        out.push({ file, text: cap(lines.slice(start, end).join('\n')) });
      }
    } catch (e) {
      out.push({ file, error: String(e && e.message ? e.message : e) });
    }
  }
  return { text: cap(JSON.stringify(out, null, 2)), items: out };
}

function applyEdits(files, edits) {
  // files: { [path]: content }; edits: [{ file, find, replace }]
  const next = { ...(files || {}) };
  const results = [];
  for (const e of (edits || []).slice(0, 100)) {
    const cur = next[e.file];
    if (typeof cur !== 'string') { results.push({ file: e.file, ok: false, error: 'no such file' }); continue; }
    if (!cur.includes(e.find)) {
      results.push({ file: e.file, ok: false, error: 'not found', nearLine: nearest(cur, e.find) });
      continue;
    }
    next[e.file] = cur.replace(e.find, e.replace);
    results.push({ file: e.file, ok: true });
  }
  const allOk = results.every(r => r.ok);
  return { ok: allOk, files: allOk ? next : (files || {}), results };
}

async function runChecks(commands, runFn) {
  const list = (commands || []).slice(0, 8);
  const settled = await Promise.all(list.map(async (cmd) => {
    try {
      const r = typeof runFn === 'function' ? await runFn(cmd) : { ok: true, output: '' };
      const ok = r && r.ok !== false;
      return { cmd, ok, output: ok ? '' : cap((r && r.output) || '') };
    } catch (e) {
      return { cmd, ok: false, output: cap(String(e && e.message ? e.message : e)) };
    }
  }));
  return { ok: settled.every(s => s.ok), results: settled };
}

module.exports = { OUT_CAP, batchSearch, readSlices, applyEdits, runChecks, cap, outlineOf, nearest };
