'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pa = require('./portableAdapter');

// copyState moves the portable install's live data into the incoming tree. Both
// things under test here are correction of real defects (plan §3.5 / §5.6), so the
// cases assert the new behaviour and the shape of the fallback, not a mock script.

let TMP;
let seq = 0;
function sandbox() {
  if (!TMP) TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-copystate-'));
  const dir = path.join(TMP, `case-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return { oldRoot: path.join(dir, 'live'), newRoot: path.join(dir, 'incoming'), dir };
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

after(() => {
  if (TMP) {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe('portableAdapter — copyState 排除 updates/cache', () => {
  test('updates/cache 整棵不复制，updates 下其它文件与普通数据照旧复制', () => {
    const { oldRoot, newRoot } = sandbox();
    const dataHome = path.join(oldRoot, 'state', '.khy');
    const cache = path.join(dataHome, 'T1-domains', '_unsorted', 'updates', 'cache', 'portable', '1.4.0', 'download');
    write(path.join(cache, 'portable-runtime-1.4.0-win-x64.zip'), Buffer.alloc(4096, 1));
    write(path.join(dataHome, 'T1-domains', '_unsorted', 'updates', 'state.json'), '{"state":"staged"}');
    write(path.join(dataHome, 'T2-regenerable', 'sessions', 's1.json'), '{"id":"s1"}');
    write(path.join(oldRoot, 'state', 'cache', 'npm', 'loose.txt'), 'not the staging cache');

    const summary = pa._copyState(oldRoot, newRoot);

    assert.equal(summary.copied, true);
    assert.equal(summary.sessionsDb, 'absent');
    const copiedCache = path.join(newRoot, 'state', '.khy', 'T1-domains', '_unsorted', 'updates', 'cache');
    assert.equal(fs.existsSync(copiedCache), false, 'updates/cache must not be copied');
    // Narrow filter: the update state file and unrelated caches are not "updates/cache".
    assert.equal(fs.readFileSync(path.join(newRoot, 'state', '.khy', 'T1-domains', '_unsorted', 'updates', 'state.json'), 'utf8'), '{"state":"staged"}');
    assert.equal(fs.readFileSync(path.join(newRoot, 'state', '.khy', 'T2-regenerable', 'sessions', 's1.json'), 'utf8'), '{"id":"s1"}');
    assert.equal(fs.readFileSync(path.join(newRoot, 'state', 'cache', 'npm', 'loose.txt'), 'utf8'), 'not the staging cache');
  });
});

describe('portableAdapter — copyState 的 sessions.db 走热备原语', () => {
  test('sessions.db 交给热备原语，wal/shm 不随 cpSync 搬过去', () => {
    const { oldRoot, newRoot } = sandbox();
    const stateDir = path.join(oldRoot, 'state', '.khy', 'T2-regenerable');
    const db = path.join(stateDir, 'sessions.db');
    write(db, 'live-db-bytes');
    write(`${db}-wal`, 'live-wal-bytes');
    write(`${db}-shm`, 'live-shm-bytes');

    const calls = [];
    const summary = pa._copyState(oldRoot, newRoot, {
      hotCopy: (source, target) => {
        calls.push({ source, target });
        write(target, 'hot-copy-bytes');
        return { ok: true };
      },
    });

    const copy = path.join(newRoot, 'state', '.khy', 'T2-regenerable', 'sessions.db');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].source, db);
    assert.equal(calls[0].target, copy);
    assert.equal(summary.sessionsDb, 'hot-copy');
    // Content proves the copy came from the primitive, not from cpSync.
    assert.equal(fs.readFileSync(copy, 'utf8'), 'hot-copy-bytes');
    assert.equal(fs.existsSync(`${copy}-wal`), false);
    assert.equal(fs.existsSync(`${copy}-shm`), false);
    // The live database is untouched.
    assert.equal(fs.readFileSync(db, 'utf8'), 'live-db-bytes');
    assert.equal(fs.readFileSync(`${db}-wal`, 'utf8'), 'live-wal-bytes');
  });

  test('真实 WAL 库：副本含全部已提交行（直拷 .db 会缺事务）', () => {
    const Database = require('@khy/shared/config/sqlite-adapter');
    const { oldRoot, newRoot } = sandbox();
    const stateDir = path.join(oldRoot, 'state', '.khy', 'T2-regenerable');
    const db = path.join(stateDir, 'sessions.db');
    fs.mkdirSync(stateDir, { recursive: true });

    const writer = new Database(db);
    try {
      writer.pragma('journal_mode = WAL');
      writer.exec('CREATE TABLE t (v TEXT)');
      writer.exec("INSERT INTO t VALUES ('a'), ('b'), ('c')");
      // Keep the writer open so the committed pages stay in the WAL — exactly the
      // state the updater used to copy out from under SQLite.
      const summary = pa._copyState(oldRoot, newRoot);
      assert.equal(summary.sessionsDb, 'hot-copy', summary.hotCopyError);

      const copy = new Database(path.join(newRoot, 'state', '.khy', 'T2-regenerable', 'sessions.db'), { readonly: true });
      try {
        const rows = copy.prepare('SELECT count(*) AS n FROM t').all();
        assert.equal(Number(rows[0].n), 3);
      } finally {
        copy.close();
      }
    } finally {
      writer.close();
    }
  });

  test('热备失败 → 保留库文件与 sidecar（旧行为兜底）并如实记录', () => {
    const { oldRoot, newRoot } = sandbox();
    const db = path.join(oldRoot, 'state', '.khy', 'T2-regenerable', 'sessions.db');
    write(db, 'live-db-bytes');
    write(`${db}-wal`, 'live-wal-bytes');

    const summary = pa._copyState(oldRoot, newRoot, { hotCopy: () => ({ ok: false, error: 'boom' }) });

    const copy = path.join(newRoot, 'state', '.khy', 'T2-regenerable', 'sessions.db');
    assert.equal(summary.sessionsDb, 'raw-fallback');
    assert.equal(summary.hotCopyError, 'boom');
    assert.equal(fs.readFileSync(copy, 'utf8'), 'live-db-bytes');
    assert.equal(fs.readFileSync(`${copy}-wal`, 'utf8'), 'live-wal-bytes');
  });

  test('没有 state 树 → 什么都不做，不抛', () => {
    const { oldRoot, newRoot } = sandbox();
    const summary = pa._copyState(oldRoot, newRoot);
    assert.equal(summary.copied, false);
    assert.equal(summary.sessionsDb, 'absent');
    assert.equal(fs.existsSync(path.join(newRoot, 'state')), false);
  });
});
