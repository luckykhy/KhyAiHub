#!/usr/bin/env node
'use strict';

/**
 * The Apex bridge is in-process. The retired AmooMITM package/authority may
 * survive only as documentation, tests, or migrator references.
 */
const fs = require('fs');
const path = require('path');

const LEGACY = 'com.khyos.amoomitm';
const TEXT_EXT = /\.(?:kt|java|dart|gradle|kts|xml|json|js|cjs|mjs|ts|tsx|ps1|bat|cmd|sh|properties)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'build', '.dart_tool', '.gradle', '.kotlin', '.cxx', 'dist', 'out', 'data']);
// Runtime data is not source: it contains stale mirrors that would report the
// same retired reference many times (and cost a full extra tree walk).
const SKIP_PATHS = new Set(['works/data']);

function allowed(rel) {
  const normalized = rel.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts.some((part) => /^(?:docs?|tests?|__tests__)$/i.test(part))
    || /(?:^|\/)[^/]*migrat(?:e|or|ion|ions?)(?=[./-]|$)/i.test(normalized)
    || normalized === 'core/scripts/ci/check-no-amoomitm-dependency.js';
}

function walk(dir, root, findings) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if ([...SKIP_PATHS].some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, root, findings);
      continue;
    }
    if (!entry.isFile() || !TEXT_EXT.test(entry.name) || allowed(rel)) continue;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch (_) { continue; }
    text.split(/\r?\n/).forEach((line, index) => {
      if (line.includes(LEGACY)) findings.push({ file: rel, line: index + 1 });
    });
  }
}

function scan(root) {
  const findings = [];
  walk(root, root, findings);
  return findings;
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '../../..'));
  const findings = scan(root);
  if (findings.length) {
    console.error(`check-no-amoomitm-dependency: ${findings.length} retired runtime reference(s)`);
    for (const finding of findings) console.error(`  ${finding.file}:${finding.line}`);
    process.exitCode = 1;
  } else {
    console.log('check-no-amoomitm-dependency: OK (Apex runs in the host process)');
  }
}

module.exports = { LEGACY, allowed, scan };
