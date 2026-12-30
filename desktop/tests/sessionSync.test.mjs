// sessionSync.test.mjs —— 桌面端与终端会话同步统一管理的钉住用例。
//
// 真源只有一个：后端的 sessionPersistence（`khy` CLI、host、桌面 main 三方同读同写）。
// 本文件覆盖桌面侧新加的三段：
//   1. sessionCatalog 的直调 rename/delete（与 `khy session rename|delete` 同一实现）；
//   2. sessionCatalog 的目录监听（终端写盘 → 主进程得到变更事件）；
//   3. 主进程/preload/渲染层的接线契约（广播 → AppLayout 转发 → App 处理 / 侧栏入口）。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 建一个假仓库根，fake sessionPersistence 把操作落到本地文件，便于断言。 */
function makeRepoRoot(storeDir) {
  const root = mkdtempSync(join(tmpdir(), 'khy-session-sync-'));
  const svcDir = join(root, 'runtime', 'node', 'backend', 'src', 'services');
  mkdirSync(svcDir, { recursive: true });
  const body = `const fs = require('fs');
const path = require('path');
const store = ${JSON.stringify(storeDir)};
module.exports = {
  listPersistedSessions: () => [],
  sessionsDir: () => store,
  renameSession: (id, title) => {
    if (id === 'missing') return false;
    fs.writeFileSync(path.join(store, id + '.renamed'), title, 'utf-8');
    return true;
  },
  deleteSession: (id) => {
    if (id === 'missing') return false;
    fs.writeFileSync(path.join(store, id + '.deleted'), '1', 'utf-8');
    return true;
  },
};
`;
  writeFileSync(join(svcDir, 'sessionPersistence.js'), body, 'utf-8');
  return root;
}

const catalog = await import('../src/main/sessionCatalog.ts');
const {
  resetSessionCatalogCache,
  renameSessionDirect,
  deleteSessionDirect,
  startSessionWatcher,
  sessionsDirDirect,
} = catalog;

test('直调重命名：与终端同源，失败如实报错', () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'khy-session-store-'));
  const root = makeRepoRoot(storeDir);
  try {
    resetSessionCatalogCache();
    assert.equal(sessionsDirDirect(root), storeDir);

    const ok = renameSessionDirect(root, 's-1', '  新标题  ');
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.title, '新标题');
    assert.equal(readFileSync(join(storeDir, 's-1.renamed'), 'utf-8'), '新标题');

    const missing = renameSessionDirect(root, 'missing', 'x');
    assert.equal(missing.ok, false);
    assert.match(missing.error, /重命名失败/);

    const empty = renameSessionDirect(root, 's-1', '   ');
    assert.equal(empty.ok, false);
    assert.match(empty.error, /标题不能为空/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('直调删除：与终端同源，失败如实报错', () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'khy-session-store-'));
  const root = makeRepoRoot(storeDir);
  try {
    resetSessionCatalogCache();
    const ok = deleteSessionDirect(root, 's-2');
    assert.equal(ok.ok, true, ok.error);
    assert.equal(readFileSync(join(storeDir, 's-2.deleted'), 'utf-8'), '1');

    const missing = deleteSessionDirect(root, 'missing');
    assert.equal(missing.ok, false);
    assert.match(missing.error, /删除失败/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test('目录监听：桶内会话文件写入 → 去抖回调带会话 id', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'khy-session-store-'));
  const bucket = join(storeDir, 'D-Test');
  mkdirSync(bucket, { recursive: true });
  const root = makeRepoRoot(storeDir);
  resetSessionCatalogCache();
  let stop = () => {};
  try {
    const events = [];
    let resolveHit;
    const hit = new Promise((resolve) => { resolveHit = resolve; });
    stop = startSessionWatcher(root, (event) => {
      events.push(event);
      if (event.sessionIds.includes('abc123')) resolveHit(event);
    });
    await new Promise((r) => setTimeout(r, 80));
    writeFileSync(join(bucket, 'abc123.json'), '{"sessionId":"abc123"}', 'utf-8');
    const event = await Promise.race([
      hit,
      new Promise((_, reject) => setTimeout(() => reject(new Error('watcher timeout')), 3000)),
    ]);
    assert.ok(event.sessionIds.includes('abc123'), JSON.stringify(events));
    assert.ok(typeof event.at === 'number');
  } finally {
    stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
});

// ── 接线契约（纯源码扫描，风格同 sessionStateBroadcast.test.cjs）────────────
function read(rel) {
  return readFileSync(join(projectRoot, rel), 'utf-8').replace(/^\uFEFF/, '');
}
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

test('主进程/preload/渲染层接线：终端与桌面任一方的变更都能互相看到、能统一改名删除', () => {
  const main = stripComments(read('src/main/index.ts'));
  assert.match(main, /ipcMain\.handle\('session:rename'/);
  assert.match(main, /ipcMain\.handle\('session:delete'/);
  assert.match(main, /startSessionWatcher\(resolveKhyOsRoot\(\)/);
  assert.match(main, /w\.webContents\.send\('khy:sessions-changed'/);
  assert.match(main, /renameSessionDirect\(resolveKhyOsRoot\(\)/);
  assert.match(main, /deleteSessionDirect\(resolveKhyOsRoot\(\)/);

  const preload = stripComments(read('src/preload/index.ts'));
  assert.match(preload, /renameSession:\s*\(sessionId: string, title: string\)/);
  assert.match(preload, /deleteSession:\s*\(sessionId: string\)/);
  assert.match(preload, /onSessionsChanged:\s*\(/);
  assert.match(preload, /ipcRenderer\.on\('khy:sessions-changed'/);

  const layout = stripComments(read('src/renderer/components/layout/AppLayout.tsx'));
  assert.match(layout, /api\?\.onSessionsChanged\?\.\(/);
  assert.match(layout, /khy:session-sync/);
  assert.match(layout, /new CustomEvent\('khy:sessions-changed'\)/);

  const app = stripComments(read('src/renderer/App.tsx'));
  assert.match(app, /payload\.kind === 'delete'/);
  assert.match(app, /payload\.kind === 'rename'/);
  assert.match(app, /loadSessionMessages\(currentId, \{ silent: true \}\)/);

  const sidebar = stripComments(read('src/renderer/components/layout/WorkspaceSidebar.tsx'));
  assert.match(sidebar, /重命名会话/);
  assert.match(sidebar, /const deleteTask = async/);
  assert.match(sidebar, /api\.renameSession\(/);
  assert.match(sidebar, /api\.deleteSession\(/);
});
