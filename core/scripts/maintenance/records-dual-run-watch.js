#!/usr/bin/env node
'use strict';

/**
 * records-dual-run-watch.js — N 天双轨观察的执行器（[DESIGN-ARCH-247] §6 步骤 11）。
 *
 * 按固定间隔调用 records-dual-run-check.js，把每天的 JSON 对账结果写到
 * <archiveHome>/records-dual-run/<YYYY-MM-DD>.json；任一天 errors 非空即停止并
 * 以 1 退出。默认 dry-run，只打印计划；--apply 才真正循环与落盘。
 *
 * 用法：
 *   node core/scripts/maintenance/records-dual-run-watch.js --days 7 --interval-hours 24 --apply
 *   node core/scripts/maintenance/records-dual-run-watch.js --memory-dir DIR --strict --json
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');
const CHECK = path.join(__dirname, 'records-dual-run-check.js');

function parseArgs(argv) {
  const args = {
    days: 7,
    intervalHours: 24,
    apply: false,
    strict: false,
    json: false,
    memoryDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--days') args.days = Number(argv[++i]);
    else if (value.startsWith('--days=')) args.days = Number(value.slice('--days='.length));
    else if (value === '--interval-hours') args.intervalHours = Number(argv[++i]);
    else if (value.startsWith('--interval-hours=')) {
      args.intervalHours = Number(value.slice('--interval-hours='.length));
    } else if (value === '--apply') args.apply = true;
    else if (value === '--strict') args.strict = true;
    else if (value === '--json') args.json = true;
    else if (value === '--memory-dir') args.memoryDir = argv[++i];
    else if (value.startsWith('--memory-dir=')) args.memoryDir = value.slice('--memory-dir='.length);
    else if (value === '--help' || value === '-h') {
      console.log(
        'usage: records-dual-run-watch.js [--days N] [--interval-hours H] [--apply] ' +
          '[--memory-dir DIR] [--strict] [--json]'
      );
      process.exit(0);
    } else {
      throw new Error('unknown argument: ' + value);
    }
  }
  if (!Number.isFinite(args.days) || args.days < 1) throw new Error('--days must be >= 1');
  if (!Number.isFinite(args.intervalHours) || args.intervalHours <= 0) {
    throw new Error('--interval-hours must be > 0');
  }
  return args;
}

function sleepMs(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function runDay(args) {
  const childArgs = ['--json'];
  if (args.memoryDir) childArgs.push('--memory-dir', args.memoryDir);
  if (args.strict) childArgs.push('--strict');
  const result = spawnSync(process.execPath, [CHECK, ...childArgs], {
    encoding: 'utf8',
    stdio: 'pipe',
  });
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    /* keep raw below */
  }
  return {
    status: result.status,
    report,
    stdout: result.stdout,
    stderr: String(result.stderr || ''),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { getArchiveHome } = require(path.join(BACKEND, 'utils', 'dataHome'));
  const outDir = path.join(getArchiveHome(), 'records-dual-run');
  const intervalMs = args.intervalHours * 60 * 60 * 1000;

  const plan = {
    days: args.days,
    interval_hours: args.intervalHours,
    apply: args.apply,
    memory_dir: args.memoryDir,
    out_dir: outDir,
    check: CHECK,
  };
  if (!args.apply) {
    console.log(JSON.stringify({ ...plan, mode: 'dry-run' }, null, 2));
    return;
  }

  fs.mkdirSync(outDir, { recursive: true });
  const runs = [];
  for (let day = 1; day <= args.days; day++) {
    const run = runDay(args);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outFile = path.join(outDir, `${stamp}.json`);
    const payload = {
      day,
      of: args.days,
      at: new Date().toISOString(),
      status: run.status,
      report: run.report,
      stderr: run.stderr,
    };
    fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    runs.push({ day, outFile, status: run.status, ok: run.report ? run.report.ok : false });

    if (run.status !== 0) {
      console.log(
        JSON.stringify(
          { ...plan, mode: 'apply', stopped_at_day: day, runs, failed: true },
          null,
          2
        )
      );
      process.exit(1);
    }
    if (day < args.days) sleepMs(intervalMs);
  }

  console.log(JSON.stringify({ ...plan, mode: 'apply', runs, failed: false }, null, 2));
}

main();
