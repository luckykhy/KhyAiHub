'use strict';

/**
 * atomicConfig.js — Atomic config rewrite preserving comments/order/format.
 *
 * Replaces only the target key's value line, keeping everything else byte-
 * identical. Supports `key = value`, `key: value`, and JSON-ish lines.
 */

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function applyEdit(content, key, newValue) {
  const text = String(content == null ? '' : content);
  const lines = text.split('\n');
  const re = new RegExp('^(\\s*' + escapeRegExp(key) + '\\s*[:=]\\s*)"[^"]*"');
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) {
      lines[i] = lines[i].replace(re, '$1"' + String(newValue).replace(/"/g, '\\"') + '"');
      return lines.join('\n');
    }
  }
  // not found: append
  return text.replace(/\n?$/, '\n') + `${key} = "${String(newValue).replace(/"/g, '\\"')}"\n`;
}

function applyEdits(content, edits) {
  let cur = String(content == null ? '' : content);
  for (const e of (edits || [])) {
    if (e && e.key) cur = applyEdit(cur, e.key, e.value);
  }
  return cur;
}

module.exports = { applyEdit, applyEdits };
