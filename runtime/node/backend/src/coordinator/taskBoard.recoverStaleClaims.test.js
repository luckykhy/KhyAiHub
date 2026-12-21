'use strict';
// taskBoard.recoverStaleClaims.test.js — 启动恢复契约（P0）。
// Run: node --require ./tests/nodeTestEnvPin.cjs --test src/coordinator/taskBoard.recoverStaleClaims.test.js
//
// 为什么用桩 sqlite-adapter：真实 taskboard.db 的路径由数据家解析，测试里会把
// 文件写到用户数据家；桩让我们只验证「initDb 时启动恢复确实跑了、导出可调用」，
// SQL 语义（running + 过期 claim → ready）由 listTasks 既有路径承担。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-recover-'));
process.env.KHY_DATA_HOME = TMP;

const ADAPTER = require.resolve('../config/sqlite-adapter');
const OWNER_LEASE = require.resolve('../services/ownerLease');
let statements = [];

function installStub() {
  statements = [];
  // 租约桩：degraded 等于「门控关 → 无租约」，让每个测试都能独立开库。
  require.cache[OWNER_LEASE] = {
    id: OWNER_LEASE,
    filename: OWNER_LEASE,
    loaded: true,
    exports: {
      LEASE_NAMES: { TASKBOARD_WRITER: 'taskboard-writer' },
      acquire: () => ({ degraded: true }),
    },
  };
  require.cache[ADAPTER] = {
    id: ADAPTER,
    filename: ADAPTER,
    loaded: true,
    exports: class StubDatabase {
      constructor() {}
      pragma() {}
      exec() {}
      prepare(sql) {
        const flat = String(sql).replace(/\s+/g, ' ').trim();
        statements.push(flat);
        return {
          run: () => ({
            // 启动恢复的 expire 语句返回 2，模拟两条过期 claim 被放回 ready。
            changes:
              flat.includes("SET status='ready'") && flat.includes('claim_expires IS NOT NULL')
                ? 2
                : 0,
          }),
          get: () => null,
          all: () => [],
        };
      }
      close() {}
    },
  };
}

function freshTaskBoard() {
  delete require.cache[require.resolve('./taskBoard')];
  return require('./taskBoard');
}

test('initDb 首次打开库时自动跑一次过期 claim 恢复（重启即恢复）', () => {
  installStub();
  const tb = freshTaskBoard();
  tb._resetForTests();
  const ok = tb.initDb();
  assert.equal(ok, true, '桩适配器下 initDb 应成功');
  const ranExpire = statements.some(
    (s) => s.includes("SET status='ready'") && s.includes('claim_expires IS NOT NULL')
  );
  assert.ok(ranExpire, 'initDb 必须执行 expireStaleClaims —— 重启后不依赖 listTasks 副作用');
});

test('recoverStaleClaims 是显式导出且返回恢复条数', () => {
  installStub();
  const tb = freshTaskBoard();
  tb._resetForTests();
  tb.initDb();
  const r = tb.recoverStaleClaims();
  assert.equal(r.ok, true);
  assert.equal(r.recovered, 2, '桩的 expire 返回 2 changes，应原样透出');
});

test('recoverStaleClaims 在库不可用时 fail-soft，不抛', () => {
  installStub();
  const tb = freshTaskBoard();
  tb._resetForTests();
  // 不调用 initDb；把适配器换成会抛的桩，initDb 返回 false。
  require.cache[ADAPTER].exports = class {
    constructor() {
      throw new Error('no sqlite');
    }
  };
  const r = tb.recoverStaleClaims();
  assert.equal(r.ok, false);
  assert.equal(r.recovered, 0);
});
