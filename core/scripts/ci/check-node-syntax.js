#!/usr/bin/env node
/**
 * @pattern Template Method, Visitor
 */

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const vm = require('vm');

const root = process.cwd();
const targets = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['core/runtime/node/backend', 'core/runtime/node/ai-backend', 'core/runtime/substrate/platform/packages', 'web/ai-frontend', 'scripts'];

const validExts = new Set(['.js', '.cjs', '.mjs']);
const ignoreDirs = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.cache',
  '.tmp',
  'coverage',
  'android',
  'android-sdk',
  'khy_os.egg-info',
  '__pycache__',
]);

function shouldIgnore(relPath) {
  const parts = relPath.split(path.sep);
  return parts.some((part) => ignoreDirs.has(part));
}

function collectFiles(relPath, out) {
  const normalized = path.normalize(relPath);
  // Prune ignored directories (node_modules, build, …) BEFORE descending so we
  // never walk into them. This also stops the walker from following workspace
  // self-symlinks like core/runtime/substrate/platform/packages/shared/node_modules/@khy/shared →
  // itself, which previously recursed until fs.statSync threw ELOOP.
  if (shouldIgnore(normalized)) return;

  const absPath = path.resolve(root, relPath);
  // lstatSync (not statSync) so symlinks are inspected, not followed. We skip
  // symlinks entirely: real source files are never symlinks, and following them
  // risks cyclic links / broken targets crashing the syntax sweep.
  let stats;
  try {
    stats = fs.lstatSync(absPath);
  } catch {
    return; // missing or unreadable entry — nothing to syntax-check
  }
  if (stats.isSymbolicLink()) return;

  if (stats.isDirectory()) {
    for (const entry of fs.readdirSync(absPath)) {
      collectFiles(path.join(relPath, entry), out);
    }
    return;
  }

  if (!stats.isFile()) return;
  if (!validExts.has(path.extname(normalized))) return;

  out.push(normalized);
}

function spawnCheck(absFile) {
  return new Promise((resolve) => {
    const child = cp.spawn(process.execPath, ['--check', absFile], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      resolve({ status: 1, stdout, stderr: stderr + String((err && err.message) || err) });
    });
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });
}

// Node's CJS loader wraps a file in a function, so top-level `return` is legal
// there but illegal in a bare vm.Script. compileFunction reproduces the wrapper
// body (and still parses without running anything).
const _moduleTypeCache = new Map();
const rootAbs = path.resolve(root);
// Node 22+ detects ESM syntax in an ambiguous `.js` (no explicit package type),
// so a file with `export` must be accepted even though the CJS wrapper rejects
// it. Return 'module' | 'commonjs' | 'auto' to mirror node's resolution.
function moduleKind(absFile) {
  const ext = path.extname(absFile).toLowerCase();
  if (ext === '.mjs') return 'module';
  if (ext === '.cjs') return 'commonjs';
  let dir = path.dirname(absFile);
  while (true) {
    if (_moduleTypeCache.has(dir)) return _moduleTypeCache.get(dir);
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      let kind = 'auto';
      try {
        const type = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).type;
        if (type === 'module') kind = 'module';
        else if (type === 'commonjs') kind = 'commonjs';
      } catch {
        kind = 'auto';
      }
      _moduleTypeCache.set(dir, kind);
      return kind;
    }
    const parent = path.dirname(dir);
    if (parent === dir || dir === rootAbs) break;
    dir = parent;
  }
  _moduleTypeCache.set(path.dirname(absFile), 'auto');
  return 'auto';
}

function parseAsScript(source, absFile) {
  vm.compileFunction(source, [], { filename: absFile });
}

function parseAsModule(source, absFile) {
  new vm.SourceTextModule(source, { identifier: absFile });
}

function parseInProcess(absFile) {
  const source = fs.readFileSync(absFile, 'utf8');
  const kind = moduleKind(absFile);
  if (kind === 'module') {
    if (typeof vm.SourceTextModule !== 'function') return null;
    parseAsModule(source, absFile);
    return { status: 0, stdout: '', stderr: '' };
  }
  if (kind === 'commonjs') {
    parseAsScript(source, absFile);
    return { status: 0, stdout: '', stderr: '' };
  }
  // Ambiguous .js: accept if either wrapper parses. Node's own --check accepts
  // an ESM .js even when the module parser would reject it, so a both-fail file
  // is reported rather than silently passed.
  try {
    parseAsScript(source, absFile);
    return { status: 0, stdout: '', stderr: '' };
  } catch (cjsErr) {
    if (typeof vm.SourceTextModule !== 'function') return null;
    try {
      parseAsModule(source, absFile);
      return { status: 0, stdout: '', stderr: '' };
    } catch (esmErr) {
      const both = new Error(
        `script parse: ${cjsErr && cjsErr.message}\nmodule parse: ${esmErr && esmErr.message}`,
      );
      both.stack = `${both.message}\n${String((esmErr && esmErr.stack) || esmErr)}`;
      throw both;
    }
  }
}

async function main() {
  const files = [];
  for (const target of targets) {
    collectFiles(target, files);
  }

  const deduped = [...new Set(files)].sort();
  if (deduped.length === 0) {
    console.log('No JavaScript files found for syntax check.');
    return;
  }

  // Parsing in-process is ~70x faster than spawning `node --check` per file
  // (828 files: ~0.6s vs ~42s). SourceTextModule needs the experimental flag;
  // when it is unavailable we fall back to the exact old subprocess path for
  // module files only.
  const results = new Array(deduped.length);
  for (let index = 0; index < deduped.length; index += 1) {
    const absFile = path.resolve(root, deduped[index]);
    let result = null;
    try {
      result = parseInProcess(absFile);
    } catch (err) {
      result = {
        status: 1,
        stdout: '',
        stderr: String((err && err.stack) || err),
      };
    }
    if (result === null) {
      result = await spawnCheck(absFile);
    }
    results[index] = result;
  }

  let failed = 0;
  for (let index = 0; index < deduped.length; index += 1) {
    const result = results[index];
    if (result.status === 0) continue;
    failed += 1;
    console.error(`\n[syntax-error] ${deduped[index]}`);
    if (result.stderr) {
      console.error(result.stderr.trim());
    } else if (result.stdout) {
      console.error(result.stdout.trim());
    }
  }

  console.log(`Checked ${deduped.length} JavaScript files.`);
  if (failed > 0) {
    console.error(`Node syntax check failed: ${failed} file(s) contain syntax errors.`);
    process.exit(1);
  }

  console.log('Node syntax check passed.');
}

// SourceTextModule is only present under --experimental-vm-modules. Re-exec once
// with the flag so direct `node core/scripts/ci/check-node-syntax.js` (CI, docs) gets
// the fast path too; KHY_NODE_SYNTAX_NO_REEXEC=1 keeps the old subprocess path.
if (typeof vm.SourceTextModule !== 'function' && !process.env.KHY_NODE_SYNTAX_NO_REEXEC) {
  const child = cp.spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--no-warnings', __filename, ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(child.status === null ? 1 : child.status);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
