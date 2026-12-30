// sessionCatalog.test.mjs —— main 侧「直读会话目录」快路径的钉住用例。
//
// 背景（2026-12-09）：侧栏每次打开都是「会话列表加载超时 / host 25 秒无响应」。
// 实测 host 工作集只有 16KB、页面文件 137MB —— 子进程被系统整段换出，唤醒要调页。
// 会话列表本来是一次本地磁盘读（同进程第二次起 1ms），没理由赌子进程醒着。
//
// 本文件钉住三件事：
//   ① 直读成功时给的是**整形过的**行（占位标题回退、首条消息剥脚手架）——
//      与 host 转发同口径（shared/sessionRow 是唯一整形点）；
//   ② 直读失败时如实返回原因，不吞成空列表；
//   ③ 失败不污染后续调用（失败不缓存）。
//
// runner 纪律：node:test + 真实临时目录，不 stub 文件系统 —— 这条路径的价值
// 就在于「真读盘」，stub 掉等于没测。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 在临时根下铺一个假的 core/runtime/node/backend/src/services/sessionPersistence.js。 */
function makeRepoRoot(body) {
  const root = mkdtempSync(join(tmpdir(), 'khy-session-catalog-'));
  const svcDir = join(root, 'runtime', 'node', 'backend', 'src', 'services');
  mkdirSync(svcDir, { recursive: true });
  writeFileSync(join(svcDir, 'sessionPersistence.js'), body, 'utf-8');
  return root;
}

const ROWS = [
  // 占位标题 → 回退到首条用户消息
  { sessionId: 'place-holder', title: '(untitled)', firstUserMessage: '今天有什么新闻' },
  // 真标题原样保留
  { sessionId: 'real-title', title: '修复登录页报错', firstUserMessage: '帮我看看登录为什么报错' },
  // 首条消息带注入脚手架 → 只留人问的那句
  {
    sessionId: 'wrapped',
    title: '',
    firstUserMessage:
      '[结构化提示词] 下面是对你请求的结构解析(帮你快速抓意图);任何冲突以「## 内容」原文为准\n\n## 内容\n\ngithub上自动选择模型的智能体有哪些',
  },
];

const OK_MODULE = `module.exports = {
  listPersistedSessions: (opts) => {
    globalThis.__khyLastLimit = opts && opts.limit;
    return ${JSON.stringify(ROWS)};
  },
};`;

const THROWING_MODULE = `module.exports = {
  listPersistedSessions: () => { throw new Error('会话目录被锁'); },
};`;

const catalog = await import('../src/main/sessionCatalog.ts');
const { listSessionsDirect, warmSessionCatalog, resetSessionCatalogCache } = catalog;

test('直读：返回整形后的行（占位标题回退 / 真标题保留）', () => {
  const root = makeRepoRoot(OK_MODULE);
  try {
    resetSessionCatalogCache();
    const res = listSessionsDirect(root, 50);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.sessions.length, 3);
    const byId = Object.fromEntries(res.sessions.map((s) => [s.sessionId, s]));
    assert.equal(byId['place-holder'].title, '今天有什么新闻', '占位标题必须回退到首条用户消息');
    assert.equal(byId['real-title'].title, '修复登录页报错', '真标题不得被改写');
    assert.match(byId['wrapped'].title, /github上自动选择模型的智能体有哪些/, '首条消息里的真实提问要能被选作标题');
    assert.doesNotMatch(byId['wrapped'].firstUserMessage, /结构化提示词/, '注入的脚手架文本不得留在 firstUserMessage（否则搜索会命中模型看的提示词）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('直读：limit 原样透传（>500 夹到 500，缺省 50）', () => {
  const root = makeRepoRoot(OK_MODULE);
  try {
    resetSessionCatalogCache();
    listSessionsDirect(root, 12);
    assert.equal(globalThis.__khyLastLimit, 12);
    listSessionsDirect(root, 9000);
    assert.equal(globalThis.__khyLastLimit, 500);
    listSessionsDirect(root);
    assert.equal(globalThis.__khyLastLimit, 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('直读：底层抛错时如实返回 ok:false 与原因（不吞成空列表）', () => {
  const root = makeRepoRoot(THROWING_MODULE);
  try {
    resetSessionCatalogCache();
    const res = listSessionsDirect(root, 50);
    assert.equal(res.ok, false, '抛错必须变成 ok:false，不能当成「0 条会话」');
    assert.equal(res.sessions, undefined, '失败时不要给空数组：渲染层会把它当真空态');
    assert.match(res.error, /直读会话目录失败/);
    assert.match(res.error, /会话目录被锁/, '底层原因必须带到文案里');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('直读：模块加载失败也算失败，且不缓存失败结果', () => {
  // 空目录：sessionPersistence.js 不存在 → require 抛 MODULE_NOT_FOUND
  const emptyRoot = mkdtempSync(join(tmpdir(), 'khy-session-catalog-empty-'));
  const goodRoot = makeRepoRoot(OK_MODULE);
  try {
    resetSessionCatalogCache();
    const bad = listSessionsDirect(emptyRoot, 50);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /直读会话目录失败/);

    // 同一进程内换一个能读的根：上一次失败不得被当成永久失败缓存下来
    const good = listSessionsDirect(goodRoot, 50);
    assert.equal(good.ok, true, `失败被缓存了：${good.error}`);
    assert.equal(good.sessions.length, 3);
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true });
    rmSync(goodRoot, { recursive: true, force: true });
  }
});

test('预热：不抛（失败只记日志，慢路径会接手）', () => {
  const emptyRoot = mkdtempSync(join(tmpdir(), 'khy-session-catalog-warm-'));
  try {
    resetSessionCatalogCache();
    assert.doesNotThrow(() => warmSessionCatalog(emptyRoot));
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

// ── 接线契约（源码级）：session:list 必须先走直读 ─────────────────────
test('main：session:list 先直读，host 只做兜底', () => {
  const mainSrc = readFileSync(join(projectRoot, 'src', 'main', 'index.ts'), 'utf-8');
  const handler = mainSrc.match(/ipcMain\.handle\('session:list'[\s\S]*?\n  \}\)/);
  assert.ok(handler, 'session:list 通道必须存在');
  const body = handler[0];
  assert.match(body, /listSessionsDirect\(/, '必须先尝试主进程直读');
  assert.ok(
    body.indexOf('listSessionsDirect(') < body.indexOf('runSessionListOnce('),
    '直读必须在 host 转发之前 —— 否则又要赌子进程醒着'
  );
  assert.match(body, /host 进程也未启动/, '兜底不可用时文案要讲清是两处都失败');
  assert.match(mainSrc, /warmSessionCatalog\(/, '启动时必须预热会话目录（把首次 stat 挪出请求路径）');
});
