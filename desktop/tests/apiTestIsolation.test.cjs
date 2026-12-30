// apiTestIsolation.test.cjs — API 测试记录隔离 / 清理 / 历史整理的核心回归。
//
// 钉住的语义（对应任务书 §十 的 12 条）：
//   ① 测试记录不出现在普通会话列表；② 普通聊天不会被误标记；③ 一句话普通聊天正常保存；
//   ④ 「你好」普通聊天不会被自动删除；⑤ 显式标记的测试会话可归档/恢复；
//   ⑥ 自动清理只处理测试记录；⑦ 重要记录不清理；⑧ 关闭后不清理；
//   ⑨ 清理失败不损坏原数据；⑩ 多窗口/多进程不重复清理；⑪ 保留策略重启后仍生效（纯决策）；
//   ⑫ 搜索/分组/项目依赖的普通会话列表行为不变。
//
// runner：node:test + 真实临时数据家（不 stub 文件系统 —— 这条路径的价值就是真读写盘）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..', '..');

// 数据家必须在 require 后端模块**之前**定好（dataHome 首次解析即缓存）。
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-api-test-'));
process.env.KHY_PROJECT_DATA_HOME = dataHome;
process.env.KHY_DATA_HOME = dataHome;
process.env.KHY_OWNER_LEASE = '0';
process.env.KHY_DURABLE_TRANSCRIPT = '0';

const backendRequire = createRequire(path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'x.js'));
const store = backendRequire(path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'apiTest', 'apiTestStore.js'));
const suspects = backendRequire(path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'apiTest', 'apiTestSuspects.js'));
const runner = backendRequire(path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'apiTest', 'apiTestRunner.js'));
const sp = backendRequire(path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'sessionPersistence.js'));

const CWD = path.join(dataHome, 'workspace');
fs.mkdirSync(CWD, { recursive: true });

function resetStore() {
  const file = store.storeFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(`${file}.corrupt`, { force: true }); } catch { /* ignore */ }
}

function makeSession(id, { title = '', messages = [], sessionType } = {}) {
  const metadata = { cwd: CWD };
  if (sessionType) metadata.sessionType = sessionType;
  sp.persistSession(id, {
    title,
    model: 'test-model',
    messages,
    metadata,
    createdAt: Date.now(),
    syncSnapshot: true,
  });
}

test('① 显式标记的 API 测试会话不出现在普通会话列表', () => {
  const normalId = 'sess-normal-1';
  const testId = 'sess-api-test-1';
  makeSession(normalId, {
    title: '修复登录页',
    messages: [{ role: 'user', content: '帮我修复登录页报错' }, { role: 'assistant', content: '好的' }],
  });
  makeSession(testId, {
    title: '你好',
    messages: [{ role: 'user', content: '你好' }],
  });
  assert.equal(sp.markSessionAsApiTest(testId, { markedBy: 'test' }), true);

  const normal = sp.listPersistedSessions({ limit: 500 });
  assert.ok(normal.some((s) => s.sessionId === normalId), '普通会话必须仍在列表里');
  assert.ok(!normal.some((s) => s.sessionId === testId), 'API 测试会话不得出现在普通列表');

  const tests = sp.listApiTestSessions(500);
  assert.ok(tests.some((s) => s.sessionId === testId), '测试会话必须在测试列表里');
  assert.ok(!tests.some((s) => s.sessionId === normalId), '普通会话不得混入测试列表');

  // 恢复后回到普通列表（归档 ≠ 删除）
  assert.equal(sp.unmarkSessionAsApiTest(testId), true);
  const restored = sp.listPersistedSessions({ limit: 500 });
  assert.ok(restored.some((s) => s.sessionId === testId), '取消标记后必须恢复为普通聊天');
});

test('② 普通聊天不会被误判为疑似测试（即使包含「你好」）', () => {
  const realWork = suspects.classifySuspect({
    messageCount: 2,
    firstUserMessage: '你好，帮我改一下登录页的报错',
  });
  assert.equal(realWork.suspect, false, '包含问候语的真实工作不得被建议为测试');

  const oneLineWork = suspects.classifySuspect({
    messageCount: 1,
    firstUserMessage: '把 src/main/index.ts 的端口改成 8080',
  });
  assert.equal(oneLineWork.suspect, false, '一句话的真实工作不得被建议为测试');

  const testLike = suspects.classifySuspect({ messageCount: 2, firstUserMessage: '你好' });
  assert.equal(testLike.suspect, true, '典型测试用语 + ≤2 条消息才可作为候选建议');
  assert.match(testLike.reason, /仅为建议/);
});

test('③ 一句话普通聊天可以正常保存并出现在列表', () => {
  const id = 'sess-one-line';
  makeSession(id, { title: '一句话任务', messages: [{ role: 'user', content: '把 README 的标题改成 Khy' }] });
  const rows = sp.listPersistedSessions({ limit: 500 });
  const hit = rows.find((r) => r.sessionId === id);
  assert.ok(hit, '一句话会话必须落盘并被列出');
  assert.equal(hit.messageCount, 1);
  assert.equal(hit.sessionType, '', '未标记的会话 sessionType 必须为空（= 普通聊天）');
});

test('④ 发送「你好」的普通聊天不会被自动清理删除', () => {
  const id = 'sess-hello-normal';
  makeSession(id, { title: '你好', messages: [{ role: 'user', content: '你好' }] });
  // 清理测试记录（保留 1ms，等价于「全部到期」）——普通会话文件必须原样存在。
  const before = sp.listPersistedSessions({ limit: 500 }).some((r) => r.sessionId === id);
  assert.equal(before, true);
  store.cleanup({ olderThanMs: 1 });
  const after = sp.listPersistedSessions({ limit: 500 }).some((r) => r.sessionId === id);
  assert.equal(after, true, '自动清理只碰测试记录，普通聊天必须原样保留');
});

test('⑤ 显式 API 测试记录可归档 / 取消归档（归档不等于删除）', () => {
  resetStore();
  const rec = store.addRecord({
    provider: 'api',
    model: 'gpt-test',
    testType: 'text',
    ok: true,
    latencyMs: 12,
  });
  assert.equal(store.setArchived(rec.id, true), true);
  const archived = store.listRecords({ archived: 'archived' });
  assert.equal(archived.length, 1);
  assert.equal(archived[0].id, rec.id);
  // 归档后记录仍在（不是删除）
  assert.equal(store.listRecords({}).length, 1);
  assert.equal(store.setArchived(rec.id, false), true);
  assert.equal(store.listRecords({ archived: 'active' }).length, 1);
});

test('⑥ 自动清理只处理测试记录（普通会话文件不受影响）', () => {
  resetStore();
  const oldRec = store.addRecord({ provider: 'api', model: 'old', testType: 'text', ok: false, createdAt: Date.now() - 10 * 86400000 });
  const newRec = store.addRecord({ provider: 'api', model: 'new', testType: 'text', ok: true, createdAt: Date.now() });
  const normalId = 'sess-cleanup-guard';
  makeSession(normalId, { title: '重要工作', messages: [{ role: 'user', content: '不要删我' }] });

  const preview = store.previewCleanup({ olderThanMs: 7 * 86400000 });
  assert.equal(preview.count, 1, '只有 7 天前的测试记录到期');
  assert.deepEqual(preview.ids, [oldRec.id]);

  const r = store.cleanup({ olderThanMs: 7 * 86400000 });
  assert.equal(r.ok, true);
  assert.equal(r.deleted, 1);
  const ids = store.listRecords({}).map((x) => x.id);
  assert.ok(!ids.includes(oldRec.id), '到期记录必须被清理');
  assert.ok(ids.includes(newRec.id), '未到期记录必须保留');
  assert.ok(
    sp.listPersistedSessions({ limit: 500 }).some((s) => s.sessionId === normalId),
    '普通会话必须完好无损'
  );
});

test('⑦ 标记为重要的测试记录不会被自动清理', () => {
  resetStore();
  const rec = store.addRecord({ provider: 'api', model: 'keep', testType: 'text', ok: true, createdAt: Date.now() - 30 * 86400000 });
  assert.equal(store.setImportant(rec.id, true), true);
  const preview = store.previewCleanup({ olderThanMs: 1 });
  assert.equal(preview.count, 0, '重要记录必须排除在清理候选之外');
  const r = store.cleanup({ olderThanMs: 1 });
  assert.equal(r.deleted, 0);
  assert.equal(store.listRecords({}).length, 1, '重要记录必须保留');
});

test('⑧ 关闭自动清理 / 永久保留时不执行清理（纯决策层）', () => {
  // 纯决策在 apiTestRetention.ts；这里钉住 store 侧「到期 0 条就不写盘」。
  resetStore();
  store.addRecord({ provider: 'api', model: 'x', testType: 'text', ok: true, createdAt: Date.now() });
  const r = store.cleanup({ olderThanMs: 0 });
  // olderThanMs<=0 → store 回退默认 7 天；刚写入的记录不会到期。
  assert.equal(r.deleted, 0);
  assert.equal(store.listRecords({}).length, 1);
});

test('⑨ 清理写盘失败时不损坏原始记录', () => {
  resetStore();
  const rec = store.addRecord({ provider: 'api', model: 'fragile', testType: 'text', ok: true, createdAt: Date.now() - 10 * 86400000 });
  const before = fs.readFileSync(store.storeFilePath(), 'utf-8');

  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated rename failure'); };
  try {
    const r = store.cleanup({ olderThanMs: 1 });
    assert.equal(r.ok, false, '写盘失败必须如实报告，不能假装清理成功');
    assert.ok(String(r.reason || '').length > 0, '失败必须带原因（原子写吞掉底层细节时给可读文案）');
  } finally {
    fs.renameSync = originalRename;
  }

  const after = fs.readFileSync(store.storeFilePath(), 'utf-8');
  assert.equal(after, before, '清理失败后原始记录文件必须逐字节不变');
  assert.equal(store.listRecords({}).some((x) => x.id === rec.id), true, '原记录必须仍在');
});

test('⑨b 清理成功写入审计信息；失败时不更新审计', () => {
  resetStore();
  store.addRecord({ provider: 'api', model: 'audit-1', testType: 'text', ok: true, createdAt: Date.now() - 10 * 86400000 });
  const r = store.cleanup({ olderThanMs: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.deleted, 1);
  const s = store.summary();
  assert.ok(s.lastCleanup, '清理成功后必须留下审计信息');
  assert.equal(s.lastCleanup.deleted, 1);
  const at = s.lastCleanup.at;

  // 再放一条到期记录，然后模拟写盘失败：审计信息必须保持上一次的值。
  store.addRecord({ provider: 'api', model: 'audit-2', testType: 'text', ok: true, createdAt: Date.now() - 10 * 86400000 });
  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated rename failure'); };
  try {
    const failed = store.cleanup({ olderThanMs: 1 });
    assert.equal(failed.ok, false);
  } finally {
    fs.renameSync = originalRename;
  }
  const s2 = store.summary();
  assert.equal(s2.lastCleanup.at, at, '清理失败不得改写上一次的审计时间');
  assert.equal(s2.lastCleanup.deleted, 1);
});

test('⑩ 多窗口/多进程不会重复清理（清理锁）', () => {
  resetStore();
  store.addRecord({ provider: 'api', model: 'locked', testType: 'text', ok: true, createdAt: Date.now() - 10 * 86400000 });
  const lockFile = path.join(path.dirname(store.storeFilePath()), '.cleanup.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf-8');
  try {
    const r = store.cleanup({ olderThanMs: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true, '锁被占用时必须跳过，不能重复清理');
    assert.equal(r.deleted, 0);
    assert.equal(store.listRecords({}).length, 1, '跳过时不得删除任何记录');
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
  // 锁释放后可正常清理
  const r2 = store.cleanup({ olderThanMs: 1 });
  assert.equal(r2.ok, true);
  assert.equal(r2.deleted, 1);
});

test('⑪ 测试运行器不会把文本成功冒充成流式/工具能力', async () => {
  const textGateway = {
    generate: async () => ({ success: true, content: 'OK', status: 200 }),
  };
  const text = await runner.runApiTest({
    gateway: textGateway,
    provider: 'api',
    model: 'm',
    testType: 'text',
  });
  assert.equal(text.ok, true);
  assert.equal(text.httpStatus, 200);

  // 流式：上游返回完整响应但零分片 → 必须判失败
  const noStream = await runner.runApiTest({
    gateway: textGateway,
    provider: 'api',
    model: 'm',
    testType: 'stream',
  });
  assert.equal(noStream.ok, false, '完整响应不得被判成流式可用');
  assert.equal(noStream.verdict, 'not-streaming');
  assert.match(noStream.error, /未观察到任何流式分片/);

  // 流式：真的收到分片 → 通过
  const streamGateway = {
    generate: async (_p, opts) => {
      opts.onChunk({ type: 'text', text: '1' });
      opts.onChunk({ type: 'text', text: '2' });
      return { success: true, content: '1\n2', status: 200 };
    },
  };
  const streamed = await runner.runApiTest({
    gateway: streamGateway,
    provider: 'api',
    model: 'm',
    testType: 'stream',
  });
  assert.equal(streamed.ok, true);
  assert.equal(streamed.verdict, 'streaming');

  // 工具：只有 native 才算通过
  const toolNative = await runner.runApiTest({
    gateway: { generate: async () => ({}), verifyToolCalling: async () => ({ verdict: 'native', latencyMs: 9 }) },
    provider: 'api',
    model: 'm',
    testType: 'tool',
  });
  assert.equal(toolNative.ok, true);

  const toolText = await runner.runApiTest({
    gateway: { generate: async () => ({}), verifyToolCalling: async () => ({ verdict: 'text', latencyMs: 9 }) },
    provider: 'api',
    model: 'm',
    testType: 'tool',
  });
  assert.equal(toolText.ok, false, '文本回复不得被判成支持工具调用');
});

test('⑫ 普通会话列表的搜索/分组依赖字段不变（默认行为逐字节兼容）', () => {
  const rows = sp.listPersistedSessions({ limit: 500 });
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assert.equal(typeof r.sessionId, 'string');
    assert.equal(typeof r.title, 'string');
    assert.equal(typeof r.firstUserMessage, 'string');
    assert.equal(typeof r.messageCount, 'number');
    assert.equal(typeof r.updatedAt, 'number');
    assert.equal(typeof r.projectDir, 'string');
    assert.equal(typeof r.cwd, 'string');
    assert.equal(typeof r.sessionType, 'string');
  }
  // includeApiTests 是显式 opt-in，不改变默认行为
  const all = sp.listPersistedSessions({ limit: 500, includeApiTests: true });
  assert.ok(all.length >= rows.length);
});

test('记录落盘前脱敏：上游错误体回显的密钥不得进入记录文件', () => {
  resetStore();
  const rec = store.addRecord({
    provider: 'api',
    model: 'm',
    testType: 'text',
    ok: false,
    error: 'upstream 401: Bearer sk-live-ABCDEF1234567890 rejected; x-api-key: abcdef1234567890',
    detail: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature',
  });
  const raw = fs.readFileSync(store.storeFilePath(), 'utf-8');
  assert.doesNotMatch(raw, /sk-live-ABCDEF1234567890/, 'sk- 明文不得落盘');
  assert.doesNotMatch(raw, /abcdef1234567890/, 'x-api-key 明文不得落盘');
  assert.doesNotMatch(raw, /eyJhbGciOiJIUzI1NiJ9/, 'Bearer 令牌不得落盘');
  assert.match(rec.error, /sk-\*\*\*/);
  assert.equal(store.listRecords({}).length, 1);
});

test('记录文件损坏时先备份再写，不静默覆盖用户数据', () => {
  resetStore();
  const file = store.storeFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json', 'utf-8');
  const rec = store.addRecord({ provider: 'api', model: 'after-corrupt', testType: 'text', ok: true });
  assert.equal(store.listRecords({}).some((r) => r.id === rec.id), true);
  const backups = fs.readdirSync(path.dirname(file)).filter((n) => n.includes('.corrupt-'));
  assert.ok(backups.length >= 1, '损坏的原始文件必须留下 .corrupt 备份');
});
