#!/usr/bin/env node
'use strict';

/**
 * test-summary.js — anti-context-flood test runner.
 *
 * Running the full backend regression suite (178 Jest suites + ~1.3k node:test
 * files) emits thousands of lines of stdout. When that stdout lands verbatim in
 * an autonomous agent's tool result, it floods the context/memory window and the
 * session crashes. A prompt instruction like "only report a summary" cannot
 * prevent this: the raw stdout is already in the tool result by the time the
 * model reads it.
 *
 * This wrapper moves the safeguard from the prompt layer to the command layer.
 * Full output is captured to a log file on disk; only a bounded summary
 * (pass/fail counts + failing suite/test names) is printed to stdout, so the
 * tool result stays small no matter how large or how red the run is.
 *
 * Memory is also bounded for the child runners (--runInBand + a heap cap) so a
 * single suite cannot OOM the box.
 *
 * Test hygiene: this script is one of the node:test entry points — the other
 * three live in package.json (test:node / test:node:src / test:routing-185).
 * Its node:test pass therefore spawns every batch with the same global
 * isolation preload those entries use: `--require tests/nodeTestEnvPin.cjs`
 * (KHY_ENV_FILE / KHY_ENV_SYNC_ROOT / KHY_DATA_HOME / KHY_PROJECT_DATA_HOME,
 * missing keys only, escape hatches KHY_TEST_USE_REAL_*; see that file's
 * header for the full rationale). Without it, `npm run test:summary` would
 * let the route*E2E suites write the real data home / real .env — the exact
 * entry-point gap batch 40 left open. A double --require is harmless by
 * design: Node's require cache executes the file once per process, the pin
 * only fills keys that are still missing (a second run in the same process,
 * or a per-file test child that inherited the pinned env, is a no-op), and
 * this script spawns `node` directly rather than through an npm script that
 * already carries the flag.
 *
 * Usage:
 *   npm run test:summary                 # full regression (jest + node:test)
 *   npm run test:summary -- tests/toolUseLoop   # scoped jest run (iteration)
 *   npm run test:summary -- --jest-only  # skip the node:test TAP pass
 *
 * Full output is written to .cbssp-test.log in the backend root.
 * Exit code is non-zero if any runner failed.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const backendRoot = path.resolve(__dirname, '..');
const LOG_PATH = path.join(backendRoot, '.cbssp-test.log');
const HEAP_CAP_MB = process.env.CBSSP_TEST_HEAP_MB || '2048';
const PRINT_LINE_CAP = 60; // hard ceiling on lines we echo, so failures can't flood either

// node:test 全局钉选预置（T-059 批40 定稿于 tests/nodeTestEnvPin.cjs）。
// package.json 的 test:node / test:node:src / test:routing-185 三条入口各自
// `node --require ./tests/nodeTestEnvPin.cjs --test …`；本脚本是 node:test
// 的第四个入口（下方 node:test pass 直通 spawn node --test），钉选必须同源
// —— 批40 遗留风险①正是「test-summary 内部直通 node --test 不带钉选」。
// 取绝对路径而非 './tests/…'：run() 虽已钉 cwd=backendRoot，绝对路径不依赖
// 调用方发起 npm run 时的工作目录。
const NODE_ENV_PIN = path.join(backendRoot, 'tests', 'nodeTestEnvPin.cjs');

const forwarded = process.argv.slice(2);
const jestOnly = forwarded.includes('--jest-only');
const jestArgs = forwarded.filter((a) => a !== '--jest-only');
// A scoped run (explicit path/pattern given) skips the node:test pass by default;
// node:test files are discovered by marker, not by path filter.
const scoped = jestArgs.some((a) => !a.startsWith('-'));

// Buffer the full output and write it synchronously at the end. Streaming +
// process.exit() races the async flush and can lose the file entirely.
const logChunks = [];
const childEnv = { ...process.env };
const heapFlag = `--max-old-space-size=${HEAP_CAP_MB}`;
childEnv.NODE_OPTIONS = childEnv.NODE_OPTIONS ? `${childEnv.NODE_OPTIONS} ${heapFlag}` : heapFlag;

function section(title) {
  logChunks.push(`\n===== ${title} =====\n`);
}

// jest's bin is hidden behind package "exports"; locate it via package.json + bin.
const jestPkgPath = require.resolve('jest/package.json', { paths: [backendRoot] });
const jestBin = path.join(path.dirname(jestPkgPath), require(jestPkgPath).bin);

function run(label, file, args) {
  section(label);
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: backendRoot,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  // A spawn that never started leaves BOTH streams empty, which downstream parses
  // as "zero tests, zero failures". Keep the reason in the log and in the returned
  // flag so no caller can present it as a measured result.
  const spawnError = result.error
    ? `!! spawnSync ${file} … failed: ${result.error.code || result.error.name} — child produced no output\n`
    : '';
  const out = `${spawnError}${result.stdout || ''}${result.stderr || ''}`;
  logChunks.push(out);
  return { out, status: result.status == null ? 1 : result.status, spawnError: Boolean(spawnError) };
}

// Discover node:test files by their runner marker (mirrors jest.config.js).
function findNodeTestFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findNodeTestFiles(full));
    } else if (entry.name.endsWith('.test.js')) {
      const src = fs.readFileSync(full, 'utf8');
      if (src.includes("require('node:test')") || src.includes('require("node:test")')) {
        found.push(full);
      }
    }
  }
  return found;
}

const summary = [];
let failed = false;

// --- Jest pass -------------------------------------------------------------
const jest = run('jest', jestBin, ['--runInBand', '--silent', ...jestArgs]);
if (jest.status !== 0) failed = true;
for (const line of jest.out.split('\n')) {
  // Keep only the verdict block + failures; drop the 170+ green "PASS" lines.
  if (/^(Test Suites:|Tests:|Snapshots:|Time:)/.test(line)) summary.push(`[jest] ${line.trim()}`);
  else if (/^FAIL /.test(line)) summary.push(`[jest] ${line.trim()}`);
  else if (/^\s*●\s/.test(line)) summary.push(`[jest] ${line.trim()}`);
}

// Windows CreateProcess refuses a command line over ~32 767 chars, and the
// discovered node:test paths are ~98 000 of them — one spawn then dies with
// ENAMETOOLONG before the child exists, producing an empty log and a
// `pass=0 fail=0` line that reads like a clean run. Batch well under the cap.
const ARGV_BUDGET = 16000;
function chunkByArgv(items) {
  const batches = [];
  let current = [];
  let size = 0;
  for (const item of items) {
    if (current.length && size + item.length + 1 > ARGV_BUDGET) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += item.length + 1;
  }
  if (current.length) batches.push(current);
  return batches;
}

// --- node:test pass --------------------------------------------------------
if (!jestOnly && !scoped) {
  const nodeFiles = findNodeTestFiles(path.join(backendRoot, 'tests'));
  if (nodeFiles.length) {
    let pass = 0;
    let fail = 0;
    let verdicts = 0;
    let spawnFailures = 0;
    const failNames = [];
    const batches = chunkByArgv(nodeFiles);
    for (let i = 0; i < batches.length; i += 1) {
      // --test-force-exit: a file whose assertions all finished but that leaves an
      // event-loop handle open otherwise blocks the whole batch forever (measured:
      // tests/aiManagementKhyosWsLocalActions.test.js — 30 s+ vs 0.34 s).
      // --require <pin>: global isolation preload, the same file the three
      // package.json entries use (T-059 batch 40). Node's test runner either
      // re-runs the pin inside each per-file child (execArgv propagation) or the
      // children simply inherit the pinned env — both are no-ops past the first
      // pin under the "missing keys only" discipline, so every batch is isolated
      // either way. Prepended to argv rather than injected via NODE_OPTIONS on
      // purpose: childEnv.NODE_OPTIONS is shared with the jest spawn above, and
      // jest's isolation belongs to jest.taskStoreIsolation.setup.js — the node
      // pin must not leak into the jest process tree.
      const node = run(`node:test batch ${i + 1}/${batches.length}`, '--test', [
        '--require',
        NODE_ENV_PIN,
        '--test-force-exit',
        ...batches[i],
      ]);
      if (node.spawnError) spawnFailures += 1;
      if (node.status !== 0) failed = true;
      for (const line of node.out.split('\n')) {
        if (/^ok\s/.test(line)) {
          pass += 1;
          verdicts += 1;
        } else if (/^not ok\s/.test(line)) {
          fail += 1;
          verdicts += 1;
          failNames.push(`[node] ${line.trim()}`);
        }
      }
    }
    // Coverage floor: a runner that produced no verdict lines did not run, no
    // matter how tidy the counts look. Never render that as "0 failed".
    if (!verdicts) {
      summary.push(
        `[node:test] NO RESULT — ${nodeFiles.length} file(s) over ${batches.length} batch(es), ` +
          `0 verdict lines${spawnFailures ? `, ${spawnFailures} batch(es) failed to spawn` : ''}`
      );
      failed = true;
    } else {
      summary.push(
        `[node:test] pass=${pass} fail=${fail} (${nodeFiles.length} files, ${batches.length} batches)`
      );
      summary.push(...failNames);
    }
  }
}

logChunks.push('');
fs.writeFileSync(LOG_PATH, logChunks.join(''));

// --- Bounded summary to stdout --------------------------------------------
const lines = summary.length ? summary : ['(no summary lines parsed — see log)'];
const shown = lines.slice(0, PRINT_LINE_CAP);
process.stdout.write(shown.join('\n') + '\n');
if (lines.length > shown.length) {
  process.stdout.write(`... ${lines.length - shown.length} more lines suppressed\n`);
}
process.stdout.write(
  `\nVERDICT: ${failed ? 'FAIL' : 'PASS'}  |  full log: ${path.relative(process.cwd(), LOG_PATH)}\n`
);

process.exit(failed ? 1 : 0);
