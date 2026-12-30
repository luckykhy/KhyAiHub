'use strict';

/**
 * Tool artifact extractor — derives the displayable products of a tool call
 * (files written/edited/deleted, diff stats, shell mutation targets) from the
 * tool name/input/result/diff, so both UIs render artifacts and results
 * instead of only JSON blobs.
 *
 * Pure leaf: deterministic, never throws.
 */

const { classifyToolCall } = require('./processWorkflow');

const PATH_KEYS = ['file_path', 'filePath', 'path', 'file', 'target', 'outputPath', 'output_path', 'destination'];
const RESULT_LISTS = [
  ['createdFiles', 'create'],
  ['created_files', 'create'],
  ['addedFiles', 'create'],
  ['modifiedFiles', 'edit'],
  ['modified_files', 'edit'],
  ['changedFiles', 'edit'],
  ['updatedFiles', 'edit'],
  ['deletedFiles', 'delete'],
  ['deleted_files', 'delete'],
  ['removedFiles', 'delete'],
];

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function stringPath(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!s || s.length > 500) return '';
  return s;
}

function pickPath(rec) {
  if (!rec) return '';
  for (const key of PATH_KEYS) {
    const p = stringPath(rec[key]);
    if (p) return p;
  }
  return '';
}

function countLines(content) {
  if (typeof content !== 'string' || !content) return 0;
  return content.split('\n').length;
}

function normalizeDiff(rawDiff, rawResult) {
  const src =
    asRecord(rawDiff) ||
    (rawResult && typeof rawResult === 'object' &&
      (asRecord(rawResult.diff) || asRecord(rawResult._khyWriteDiff))) ||
    null;
  if (!src) return null;
  const rows = Array.isArray(src.rows)
    ? src.rows
        .filter((row) => row && typeof row === 'object')
        .slice(0, 200)
        .map((row) => ({
          kind: String(row.kind || ''),
          num: typeof row.num === 'number' ? row.num : undefined,
          numNew: typeof row.numNew === 'number' ? row.numNew : undefined,
          text: typeof row.text === 'string' ? row.text.slice(0, 400) : '',
        }))
    : [];
  let added = Number.isFinite(Number(src.added)) ? Number(src.added) : 0;
  let removed = Number.isFinite(Number(src.removed)) ? Number(src.removed) : 0;
  if (rows.length > 0 && added === 0 && removed === 0) {
    for (const row of rows) {
      if (row.kind === 'add') added += 1;
      else if (row.kind === 'del' || row.kind === 'remove') removed += 1;
    }
  }
  if (rows.length === 0 && added === 0 && removed === 0) return null;
  return {
    filePath: stringPath(src.filePath || src.path) || '',
    rows,
    added,
    removed,
    truncated: src.truncated === true,
  };
}

function shellTarget(command) {
  const c = String(command || '').trim();
  if (!c) return '';
  const tokens = c
    .split(/\s+/)
    .map((t) => t.replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  const skipFirst = /^(rm|del|erase|rmdir|rd|unlink|Remove-Item|mv|move|rename|ren|copy|cp|sed|tee|touch|mkdir)/i.test(
    tokens[0] || ''
  );
  for (let i = skipFirst ? 1 : 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (!t || /^-/.test(t) || /^(if|then|else|fi|for|do|done)$/i.test(t)) continue;
    if (/^s[\\/|#]/.test(t)) continue;
    if (/^[A-Za-z]:[\\/]|^\//.test(t) || /\.\w{1,8}$/.test(t)) return t;
  }
  return c;
}

function extractToolArtifacts(name, input, result, diff) {
  try {
    const recInput = asRecord(input) || {};
    const recResult = asRecord(result) || {};
    const kind = classifyToolCall(name, recInput);
    const out = [];
    const seen = new Set();
    const diffInfo = normalizeDiff(diff, result);
    const add = (action, path, extra = {}) => {
      const p = stringPath(path);
      if (!p) return;
      const normAction = ['create', 'write', 'edit', 'delete', 'read'].includes(action)
        ? action
        : kind === 'delete'
          ? 'delete'
          : kind === 'edit'
            ? 'edit'
            : 'write';
      const key = `${normAction}|${p}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        kind: 'file',
        action: normAction,
        path: p,
        ...extra,
      });
    };

    for (const [key, action] of RESULT_LISTS) {
      const list = recResult[key];
      if (!Array.isArray(list)) continue;
      for (const item of list.slice(0, 100)) {
        if (typeof item === 'string') add(action, item);
        else {
          const rec = asRecord(item);
          if (rec) add(action, pickPath(rec) || stringPath(rec.name || rec.output));
        }
      }
    }
    if (Array.isArray(recResult.artifacts)) {
      for (const item of recResult.artifacts.slice(0, 100)) {
        if (typeof item === 'string') add(kind === 'search' ? 'write' : kind, item);
        else {
          const rec = asRecord(item);
          if (rec) {
            const action = String(rec.action || rec.operation || kind || 'write');
            add(action, pickPath(rec) || stringPath(rec.name), {
              ...(typeof rec.lines === 'number' ? { lines: rec.lines } : {}),
            });
          }
        }
      }
    }

    const isMutation = ['write', 'edit', 'delete'].includes(kind);
    if (isMutation) {
      const resultPath = pickPath(recResult);
      if (resultPath) add(kind, resultPath);
      const inputPath = pickPath(recInput);
      if (inputPath) add(kind, inputPath);
      if (diffInfo && diffInfo.filePath) add(kind === 'delete' ? 'delete' : kind, diffInfo.filePath);
      if (kind === 'write' || kind === 'edit') {
        const lines = countLines(recInput.content || recInput.new_string || recInput.newString);
        if (lines > 0 && out.length > 0 && out[0].lines === undefined) out[0].lines = lines;
      }
      if (/^(bash|shell|shellcommand|powershell|pwsh|cmd|terminal)$/i.test(String(name || ''))) {
        const target = shellTarget(recInput.command || recInput.cmd);
        if (target) add(kind, target, { via: 'shell' });
      }
    } else if (diffInfo && diffInfo.filePath) {
      add('edit', diffInfo.filePath);
    }

    const stats = diffInfo ? { added: diffInfo.added, removed: diffInfo.removed } : null;
    if (stats && out.length > 0) {
      for (const artifact of out) {
        if (artifact.added === undefined) artifact.added = stats.added;
        if (artifact.removed === undefined) artifact.removed = stats.removed;
      }
    }
    return { artifacts: out, diff: diffInfo };
  } catch {
    return { artifacts: [], diff: null };
  }
}

module.exports = {
  extractToolArtifacts,
  normalizeDiff,
  shellTarget,
};
