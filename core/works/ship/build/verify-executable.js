'use strict';

/**
 * Smoke-test generated executables.
 *
 * Verifies that each executable:
 *   1. Exists at the expected path
 *   2. Has reasonable file size (> 1MB, < 200MB)
 *   3. Runs --version or --help without crashing
 *
 * Usage:
 *   node core/works/ship/build/verify-executable.js
 *   node core/works/ship/build/verify-executable.js --module khy-ai
 *   node core/works/ship/build/verify-executable.js --platform win-x64
 */

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 本脚本住在 core/works/ship/build/（方案 P 把顶层 packaging/ 物理化迁来），往上三级
// 才是仓库根。曾在搬家后按两级算，ROOT 落到 works/，读 modules.json 直接 ENOENT。
const ROOT = path.resolve(__dirname, '../../../..');
const MODULES_JSON = path.join(ROOT, 'core/works/ship/modules/modules.json');
const DIST_EXECUTABLES = path.join(ROOT, 'core/entries/executables/executables');

const catalog = JSON.parse(fs.readFileSync(MODULES_JSON, 'utf8'));

const args = process.argv.slice(2);
const moduleFilter = (() => {
  const idx = args.indexOf('--module');
  return idx !== -1 ? args[idx + 1] : null;
})();
const platformFilter = (() => {
  const idx = args.indexOf('--platform');
  return idx !== -1 ? args[idx + 1] : null;
})();

const EXTENSIONS = {
  'win-x64': '.exe',
  'linux-x64': '',
  'macos-x64': '',
  'macos-arm64': '',
};

const MIN_SIZE = 1 * 1024 * 1024;       // 1 MB
const MAX_SIZE = 200 * 1024 * 1024;     // 200 MB

/**
 * Load candidate manifests produced by scripts/release/build-candidate-manifest.js
 * into a flat lookup. Each manifest records file paths relative to its own source
 * root, so a hit requires the exe to live under that root — executables built
 * without a manifest step are honestly reported as SKIP, never as a pass.
 */
function loadCandidateManifests() {
  const candidatesRoot = path.join(ROOT, 'core/entries/candidates');
  let versions = [];
  try {
    versions = fs
      .readdirSync(candidatesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  const loaded = [];
  for (const version of versions) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(candidatesRoot, version, 'manifest.json'), 'utf8'));
    } catch {
      continue; // a half-written manifest is not evidence; skip it rather than trust it
    }
    const byPath = new Map();
    for (const f of manifest.files || []) {
      if (f && typeof f.path === 'string' && typeof f.sha256 === 'string') byPath.set(f.path, f.sha256);
    }
    loaded.push({ version, sourceAbs: path.resolve(ROOT, String(manifest.source || '')), byPath });
  }
  return loaded;
}

const CANDIDATE_MANIFESTS = loadCandidateManifests();

/**
 * Test a single executable.
 */
function verifyExecutable(moduleDef, platform) {
  const ext = EXTENSIONS[platform] || '';
  // Names carry a platform suffix (see pack-executable.js) so that release
  // uploads from different platforms never collide.
  const exePath = path.join(DIST_EXECUTABLES, platform, `${moduleDef.id}-${platform}${ext}`);
  const results = { module: moduleDef.id, platform, checks: [] };

  // Check 1: existence
  if (!fs.existsSync(exePath)) {
    results.checks.push({ name: 'exists', pass: false, detail: 'File not found' });
    return results;
  }
  results.checks.push({ name: 'exists', pass: true });

  // Check 2: file size
  const stat = fs.statSync(exePath);
  const sizeMB = (stat.size / (1024 * 1024)).toFixed(1);
  if (stat.size < MIN_SIZE) {
    results.checks.push({ name: 'size', pass: false, detail: `Too small: ${sizeMB} MB (min 1 MB)` });
  } else if (stat.size > MAX_SIZE) {
    results.checks.push({ name: 'size', pass: false, detail: `Too large: ${sizeMB} MB (max 200 MB)` });
  } else {
    results.checks.push({ name: 'size', pass: true, detail: `${sizeMB} MB` });
  }

  // Check 3: execution test (only on matching platform)
  const currentPlatform = `${process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
  if (platform === currentPlatform) {
    results.checks.push({ name: 'run', pass: null, detail: 'pending' });
  } else {
    results.checks.push({ name: 'run', pass: null, detail: `Skipped (cross-platform: ${platform})` });
  }

  // Check 4: candidate manifest digest. Only runs for paths some manifest covers;
  // no covering manifest is reported as SKIP, which is not the same as a pass.
  const hits = [];
  for (const m of CANDIDATE_MANIFESTS) {
    const rel = path.relative(m.sourceAbs, exePath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const sha256 = m.byPath.get(rel.split(path.sep).join('/'));
    if (sha256) hits.push({ version: m.version, sha256 });
  }
  if (!hits.length) {
    results.checks.push({ name: 'manifest', pass: null, detail: 'Skipped (no candidate manifest covers this path)' });
  } else {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest('hex');
    const bad = hits.filter((h) => h.sha256 !== actual);
    if (bad.length) {
      results.checks.push({
        name: 'manifest',
        pass: false,
        detail: `sha256 mismatch (manifest ${bad.map((h) => h.version).join(',')})`,
      });
    } else {
      results.checks.push({ name: 'manifest', pass: true, detail: `sha256 matches ${hits.length} manifest(s)` });
    }
  }

  return results;
}

/**
 * Run execution test (async).
 */
function runExecutionTest(exePath) {
  return new Promise((resolve) => {
    execFile(exePath, ['--help'], { timeout: 10000, windowsHide: true }, (error, stdout, stderr) => {
      if (error && error.killed) {
        resolve({ pass: false, detail: 'Timed out (10s)' });
      } else if (error) {
        const output = [stdout, stderr].filter(Boolean).join('\n').trim();
        const summary = output ? output.split(/\r?\n/)[0] : 'no output';
        resolve({ pass: false, detail: `Exit ${error.code}: ${summary}` });
      } else {
        resolve({ pass: true, detail: 'OK' });
      }
    });
  });
}

// ── Main ──
async function main() {
  console.log('\n  Verifying executables...\n');

  let modules = catalog.modules;
  if (moduleFilter) modules = modules.filter(m => m.id === moduleFilter);

  const platforms = platformFilter ? [platformFilter] : Object.keys(EXTENSIONS);
  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;

  for (const mod of modules) {
    for (const platform of platforms) {
      if (!mod.platforms.includes(platform)) continue;

      const result = verifyExecutable(mod, platform);
      const label = `${mod.id}/${platform}`;

      for (const check of result.checks) {
        if (check.pass === true) {
          console.log(`  ✓ ${label} [${check.name}] ${check.detail || ''}`);
          totalPass++;
        } else if (check.pass === false) {
          console.log(`  ✗ ${label} [${check.name}] ${check.detail}`);
          totalFail++;
        } else {
          // Run test if applicable
          if (check.name === 'run' && check.detail === 'pending') {
            const ext = EXTENSIONS[platform] || '';
            const exePath = path.join(DIST_EXECUTABLES, platform, `${mod.id}-${platform}${ext}`);
            const runResult = await runExecutionTest(exePath);
            if (runResult.pass) {
              console.log(`  ✓ ${label} [run] ${runResult.detail}`);
              totalPass++;
            } else {
              console.log(`  ✗ ${label} [run] ${runResult.detail}`);
              totalFail++;
            }
          } else {
            console.log(`  ⊘ ${label} [${check.name}] ${check.detail}`);
            totalSkip++;
          }
        }
      }
    }
  }

  console.log(`\n  Results: ${totalPass} passed, ${totalFail} failed, ${totalSkip} skipped\n`);

  if (totalFail > 0) process.exit(1);
}

main().catch(err => {
  console.error('Verification failed:', err);
  process.exit(1);
});
