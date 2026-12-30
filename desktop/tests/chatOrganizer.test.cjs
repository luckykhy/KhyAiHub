// chatOrganizer.test.cjs — 本地智能整理的规则 / 归档 / 撤销 / 性能回归。
//
// Runner：node:test + 真实临时数据家（归档与撤销必须真写盘才有意义）。
//
// 钉住的语义（任务书 §九 10 条 / §十）：
//   ① 单条「你好」不会被删除（最多建议移入测试记录）；
//   ② 重复测试任务能识别，且组内保留信息最完整的一条；
//   ③ 相似但不同的技术对话不被误判；
//   ④ 收藏 / 置顶 / 重要任务强制保护；
//   ⑤ 代码 / 附件任务得到保护；
//   ⑥ 归档可恢复，归档不改消息字节；
//   ⑦ 不确定任务只建议人工确认；
//   ⑧ 扫描路径不含任何网络调用；
//   ⑨ 大量历史数据分页扫描、支持取消、缓存不重复计算；
//   ⑩ 普通会话列表字段与 api_test 隔离行为不变。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..', '..');

// 数据家必须在 require 后端模块之前定好（dataHome 首次解析即缓存）。
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-organizer-'));
process.env.KHY_PROJECT_DATA_HOME = dataHome;
process.env.KHY_DATA_HOME = dataHome;
process.env.KHY_OWNER_LEASE = '0';
process.env.KHY_DURABLE_TRANSCRIPT = '0';

const backendRequire = createRequire(
  path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'x.js'),
);
const organizerBase = path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'chatOrganizer');
const phrases = backendRequire(path.join(organizerBase, 'testPhrases.js'));
const fingerprint = backendRequire(path.join(organizerBase, 'contentFingerprint.js'));
const classify = backendRequire(path.join(organizerBase, 'classifySession.js'));
const scanner = backendRequire(path.join(organizerBase, 'scanSessions.js'));
const policy = backendRequire(path.join(organizerBase, 'organizerPolicy.js'));
const organizerStore = backendRequire(path.join(organizerBase, 'organizerStore.js'));
const sp = backendRequire(
  path.join(repoRoot, 'runtime', 'node', 'backend', 'src', 'services', 'sessionPersistence.js'),
);

const CWD = path.join(dataHome, 'workspace');
fs.mkdirSync(CWD, { recursive: true });
const NOW = Date.now();

const CONFIG = classify.normalizeConfig();

function msg(role, content) {
  return { role, content };
}

function analyze(messages, meta = {}) {
  const features = classify.extractFeatures(messages, meta, CONFIG, NOW);
  return classify.classifyFeatures(features, {}, CONFIG);
}

// ── 分类规则 ────────────────────────────────────────────────────────────────

test('① 单条「你好」：只建议移入测试记录，绝不删除', () => {
  const verdict = analyze(
    [msg('user', '你好'), msg('assistant', '你好！有什么可以帮你？')],
    { messageCount: 2, updatedAt: NOW },
  );
  assert.equal(verdict.category, 'high_confidence_test');
  assert.equal(verdict.recommendedAction, 'mark_api_test');
  assert.notEqual(verdict.recommendedAction, 'delete');
  assert.match(verdict.reasons.join('；'), /测试用语/);
});

test('② 含「你好」的真实工作句不会被判成测试', () => {
  const verdict = analyze([msg('user', '你好，帮我改一下登录页的报错')], {
    messageCount: 1,
    updatedAt: NOW,
  });
  assert.notEqual(verdict.category, 'high_confidence_test');
  assert.notEqual(verdict.recommendedAction, 'mark_api_test');
  assert.notEqual(verdict.recommendedAction, 'archive');
});

test('③ 相似但不同的技术对话（多轮）判为正常任务', () => {
  const long = '这个问题需要检查网关的超时配置与重试策略。'.repeat(30);
  const messages = [
    msg('user', '帮我看看网关超时'),
    msg('assistant', long),
    msg('user', '为什么会这样'),
    msg('assistant', long),
    msg('user', '那怎么改'),
    msg('assistant', long),
    msg('user', '给我补丁'),
    msg('assistant', long),
  ];
  const verdict = analyze(messages, { messageCount: messages.length, updatedAt: NOW });
  assert.equal(verdict.category, 'normal');
  assert.equal(verdict.recommendedAction, 'keep');
  assert.ok(verdict.score < 30);
});

test('④ 收藏 / 置顶 / 重要：强制保护（分类为重要、保持原位）', () => {
  for (const flag of ['starred', 'pinned', 'important']) {
    const verdict = analyze([msg('user', '你好')], {
      messageCount: 1,
      updatedAt: NOW,
      [flag]: true,
    });
    assert.equal(verdict.category, 'important', `${flag} 必须强制保护`);
    assert.equal(verdict.recommendedAction, 'keep');
    assert.match(verdict.protectionReason, /受保护|重要/);
  }
});

test('⑤ 代码 / 附件任务得到保护', () => {
  const codeVerdict = analyze(
    [
      msg('user', '测试一下这个函数'),
      msg('assistant', '```js\nfunction add(a, b) { return a + b }\n```'),
      msg('user', '再检查一下边界'),
    ],
    { messageCount: 3, updatedAt: NOW },
  );
  assert.equal(codeVerdict.recommendedAction, 'keep');
  assert.ok(!['high_confidence_test', 'duplicate', 'temporary_debug'].includes(codeVerdict.category));

  const attachVerdict = analyze(
    [
      msg('user', [{ type: 'text', text: '看一下这张图' }, { type: 'image', source: { type: 'base64', data: 'xx' } }]),
      msg('assistant', '已收到图片'),
    ],
    { messageCount: 2, updatedAt: NOW },
  );
  assert.equal(attachVerdict.category, 'important');
  assert.equal(attachVerdict.recommendedAction, 'keep');
  assert.match(attachVerdict.protectionReason, /附件/);
});

test('⑥ 不确定任务只交人工确认，推荐动作不是归档/测试', () => {
  const verdict = analyze([msg('user', '帮我测试一下这个函数')], {
    messageCount: 1,
    updatedAt: NOW,
  });
  assert.equal(verdict.category, 'uncertain');
  assert.equal(verdict.recommendedAction, 'review');
});

test('⑦ 词典：整句命中 vs 短句弱命中区分清楚', () => {
  assert.equal(phrases.detectTestPhrase('Hello').level, 'strong');
  assert.equal(phrases.detectTestPhrase('  只回复两个字：收到  ').level, 'strong');
  assert.equal(phrases.detectTestPhrase('API 是否正常？').level, 'strong');
  assert.equal(
    phrases.detectTestPhrase('只回复两个字：收到 --model api/api:deepseek/deepseek-v4').level,
    'strong',
    'CLI 参数不参与整句匹配',
  );
  assert.equal(phrases.detectTestPhrase('你好，帮我改一下登录页').level, 'weak');
  assert.equal(phrases.detectTestPhrase('把 src/main/index.ts 的端口改成 8080').level, 'none');
});

test('⑧ 指纹：相同用户文本指纹相等，相似文本 SimHash 距离近', () => {
  const a = fingerprint.fingerprintMessages([msg('user', '你好'), msg('assistant', '你好！')]);
  const b = fingerprint.fingerprintMessages([msg('user', ' 你好 '), msg('assistant', '嗯')]);
  assert.equal(a.userDigest, b.userDigest, '用户文本相同 → 精确指纹必须相同');
  assert.notEqual(a.fullDigest, b.fullDigest, '助手回复不同 → 全文指纹不同');

  const c = fingerprint.fingerprintMessages([msg('user', '测试一下模型是否正常')]);
  const d = fingerprint.fingerprintMessages([msg('user', '测试模型是否正常')]);
  assert.ok(
    fingerprint.hammingDistanceHex(c.simhash, d.simhash) <= 12,
    '高度相似的测试文本 SimHash 距离应较近',
  );
});

// ── 重复 / 爆发 ─────────────────────────────────────────────────────────────

async function scanFixture(rows, readMap) {
  return scanner.scanSessions({
    rows,
    readMessages: async (id) => readMap[id] || [],
    config: CONFIG,
    now: NOW,
    cache: {},
  });
}

test('⑨ 重复测试任务：组内保留信息最完整的一条，其余建议归档', async () => {
  const rows = [
    { sessionId: 'dup-a', title: '你好', messageCount: 2, createdAt: NOW - 3000, updatedAt: NOW - 3000 },
    { sessionId: 'dup-b', title: '你好', messageCount: 4, createdAt: NOW - 2000, updatedAt: NOW - 2000 },
    { sessionId: 'dup-c', title: '你好', messageCount: 2, createdAt: NOW - 1000, updatedAt: NOW - 1000 },
  ];
  const readMap = {
    'dup-a': [msg('user', '你好'), msg('assistant', '你好')],
    'dup-b': [
      msg('user', '你好'),
      msg('assistant', '你好！'),
      msg('assistant', '有什么可以帮你？'),
      msg('assistant', '我在。'),
    ],
    'dup-c': [msg('user', '你好'), msg('assistant', 'hi')],
  };
  const result = await scanFixture(rows, readMap);
  const byId = new Map(result.items.map((i) => [i.sessionId, i]));
  assert.equal(byId.get('dup-b').isDuplicatePrimary, true, '消息最多的 dup-b 应为组内保留主条');
  assert.equal(byId.get('dup-b').duplicateSize, 3);
  assert.equal(byId.get('dup-a').category, 'duplicate');
  assert.equal(byId.get('dup-a').recommendedAction, 'archive');
  assert.equal(byId.get('dup-c').recommendedAction, 'archive');
  assert.match(byId.get('dup-a').reasons.join('；'), /重复/);
});

test('⑩ 同一时间段连续创建相似测试任务 → 标记爆发', async () => {
  const rows = [
    { sessionId: 'burst-1', title: '测试', messageCount: 1, createdAt: NOW - 120000, updatedAt: NOW - 120000 },
    { sessionId: 'burst-2', title: '测试', messageCount: 1, createdAt: NOW - 60000, updatedAt: NOW - 60000 },
  ];
  const readMap = {
    'burst-1': [msg('user', '测试')],
    'burst-2': [msg('user', '测试')],
  };
  const result = await scanFixture(rows, readMap);
  const items = result.items;
  assert.equal(items.filter((i) => i.burst).length, 2, '两条都应被标记为连续创建');
  assert.ok(items.every((i) => i.score >= 50));
});

test('⑪ 无关的正常长对话不进入重复比较集合', async () => {
  const long = '这是完全不同的项目讨论内容。'.repeat(120);
  const rows = [
    { sessionId: 'work-1', title: '架构讨论', messageCount: 4, createdAt: NOW, updatedAt: NOW },
    { sessionId: 'work-2', title: '发布流程', messageCount: 4, createdAt: NOW, updatedAt: NOW },
  ];
  const readMap = {
    'work-1': [msg('user', '讨论架构'), msg('assistant', long), msg('user', '继续'), msg('assistant', long)],
    'work-2': [msg('user', '讨论发布'), msg('assistant', long + '发布'), msg('user', '继续'), msg('assistant', long)],
  };
  const result = await scanFixture(rows, readMap);
  assert.ok(result.items.every((i) => i.duplicateSize === 0), '正常长对话不得被判为重复组');
});

// ── 扫描：分页 / 取消 / 缓存 / 性能 ─────────────────────────────────────────

test('⑫ 300 条历史：分页扫描、进度上报、总耗时可控', async () => {
  const rows = [];
  const readMap = {};
  for (let i = 0; i < 300; i += 1) {
    const id = `perf-${i}`;
    rows.push({
      sessionId: id,
      title: i % 3 === 0 ? '你好' : `任务 ${i}`,
      messageCount: 2,
      createdAt: NOW - i * 60000,
      updatedAt: NOW - i * 60000,
    });
    readMap[id] = i % 3 === 0
      ? [msg('user', '你好'), msg('assistant', '你好')]
      : [msg('user', `请帮我处理第 ${i} 个文件的构建问题，涉及多行说明与上下文。`), msg('assistant', `收到，处理第 ${i} 项。`)];
  }
  const progress = [];
  let reads = 0;
  const started = Date.now();
  const result = await scanner.scanSessions({
    rows,
    readMessages: async (id) => {
      reads += 1;
      return readMap[id] || [];
    },
    config: CONFIG,
    now: NOW,
    cache: {},
    batchSize: 20,
    onProgress: (p) => progress.push(p),
  });
  const elapsed = Date.now() - started;
  assert.equal(reads, 300);
  assert.equal(result.items.length, 300);
  assert.equal(result.cancelled, false);
  assert.ok(progress.length >= 15, '每批都应上报进度');
  assert.equal(progress[progress.length - 1].phase, 'done');
  assert.ok(elapsed < 5000, `300 条扫描应在 5s 内完成（实测 ${elapsed}ms）`);
});

test('⑬ 扫描支持取消，取消后不产出建议', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    sessionId: `cancel-${i}`,
    title: '你好',
    messageCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
  }));
  let reads = 0;
  let calls = 0;
  const result = await scanner.scanSessions({
    rows,
    readMessages: async () => {
      reads += 1;
      return [msg('user', '你好')];
    },
    config: CONFIG,
    now: NOW,
    cache: {},
    batchSize: 5,
    shouldCancel: () => {
      calls += 1;
      return calls > 6;
    },
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.items.length, 0, '取消后不得产出任何建议');
  assert.ok(reads < 40, '取消后不应继续读取剩余会话');
});

test('⑭ 指纹缓存：同一内容第二次扫描不再读消息', async () => {
  const rows = [
    { sessionId: 'cache-1', title: '你好', messageCount: 1, createdAt: NOW, updatedAt: NOW },
    { sessionId: 'cache-2', title: '工作', messageCount: 2, createdAt: NOW, updatedAt: NOW },
  ];
  const readMap = {
    'cache-1': [msg('user', '你好')],
    'cache-2': [msg('user', '帮我改端口'), msg('assistant', '好的')],
  };
  const cache = {};
  let reads = 0;
  const run = () => scanner.scanSessions({
    rows,
    readMessages: async (id) => {
      reads += 1;
      return readMap[id] || [];
    },
    config: CONFIG,
    now: NOW,
    cache,
  });
  await run();
  assert.equal(reads, 2);
  const second = await run();
  assert.equal(reads, 2, '第二次扫描必须命中缓存，不再读盘');
  assert.equal(second.summary.cacheHits, 2, '断点续扫必须如实上报缓存命中数');
  assert.equal(Object.keys(cache).length, 2);
});

test('⑮ 缓存可持久化并回读（organizerStore 原子写）', () => {
  const cache = {
    'persist-1': { updatedAt: 1, features: { messageCount: 1 }, fingerprint: { userDigest: 'x' } },
  };
  assert.equal(organizerStore.writeFingerprintCache(cache), true);
  const back = organizerStore.readFingerprintCache();
  assert.equal(back['persist-1'].fingerprint.userDigest, 'x');
});

// ── 归档 / 恢复 / 撤销 / 删除保护（真实落盘）────────────────────────────────

function makeSession(id, { title = '', messages = [], metadata = {} } = {}) {
  sp.persistSession(id, {
    title,
    model: 'test-model',
    messages,
    metadata: { cwd: CWD, ...metadata },
    createdAt: NOW - 10000,
    syncSnapshot: true,
  });
}

test('⑯ 归档：从普通列表隐藏，但消息字节不变；归档列表可列出、可恢复', () => {
  const id = 'sess-archive-1';
  makeSession(id, {
    title: '你好',
    messages: [msg('user', '你好'), msg('assistant', '你好')],
  });
  const jsonl = sp.jsonlPathFor(id);
  const before = fs.readFileSync(jsonl, 'utf-8');
  const originalUpdatedAt = sp.loadSessionMeta(id).updatedAt;

  assert.equal(sp.archiveSession(id, { by: 'test' }), true);
  assert.equal(
    sp.loadSessionMeta(id).updatedAt,
    originalUpdatedAt,
    '归档不得改写会话的原始最后更新时间',
  );
  const active = sp.listPersistedSessions({ limit: 500 });
  assert.ok(!active.some((r) => r.sessionId === id), '归档后不得出现在普通列表');
  assert.ok(
    sp.listPersistedSessions({ limit: 500, includeArchived: true }).some((r) => r.sessionId === id),
    '显式 includeArchived 时仍可读元数据',
  );
  const archived = sp.listArchivedSessions(500);
  assert.ok(archived.some((r) => r.sessionId === id), '归档列表必须能列出');
  assert.equal(fs.readFileSync(jsonl, 'utf-8'), before, '归档不得改写 JSONL 正文');

  assert.equal(sp.unarchiveSession(id), true);
  assert.equal(
    sp.loadSessionMeta(id).updatedAt,
    originalUpdatedAt,
    '恢复也不得改写原始最后更新时间',
  );
  assert.ok(
    sp.listPersistedSessions({ limit: 500 }).some((r) => r.sessionId === id),
    '恢复后必须回到普通列表',
  );
  assert.equal(fs.readFileSync(jsonl, 'utf-8'), before, '恢复也不得改写正文');
});

test('⑰ 普通聊天永远不会被「永久删除」策略放行；已归档/已标记测试才允许', () => {
  assert.equal(policy.canPermanentlyDelete({}).ok, false);
  assert.equal(policy.canPermanentlyDelete({ archived: true }).ok, true);
  assert.equal(policy.canPermanentlyDelete({ sessionType: 'api_test' }).ok, true);
  assert.equal(policy.canPermanentlyDelete({ archived: true, starred: true }).ok, false);
  assert.equal(policy.canPermanentlyDelete({ archived: true, pinned: true }).ok, false);
  assert.equal(policy.canArchive({ starred: true }).ok, false);
  assert.equal(policy.canArchive({ sessionType: 'api_test' }).ok, false);
  assert.equal(policy.canMarkApiTest({ archived: true }).ok, false);
});

test('⑱ 撤销日志：记录补丁、定位最近一条、标记已撤销', () => {
  const a = organizerStore.appendJournalEntry({
    op: 'archive',
    sessionIds: ['sess-j-1'],
    undoPatches: [{ sessionId: 'sess-j-1', patch: { archived: false }, expect: { archived: true } }],
  });
  assert.equal(a.ok, true);
  assert.ok(a.entry.id);
  const latest = organizerStore.latestJournalEntry();
  assert.equal(latest.id, a.entry.id);
  assert.equal(organizerStore.markJournalUndone(a.entry.id), true);
  assert.equal(organizerStore.latestJournalEntry(), null, '已撤销记录不再作为「最近一次」');
  assert.ok(organizerStore.findJournalEntry(a.entry.id), '历史记录仍保留供审计');
});

test('⑲ readSessionForScan 截断读取，不把整份会话搬进内存', () => {
  const id = 'sess-scan-read';
  const messages = Array.from({ length: 12 }, (_, i) => msg(i % 2 === 0 ? 'user' : 'assistant', `第 ${i} 条`));
  makeSession(id, { title: '多轮', messages });
  const r = sp.readSessionForScan(id, { maxMessages: 5 });
  assert.equal(r.messages.length, 5);
  assert.equal(r.totalLines, 12);
  assert.equal(r.truncated, true);
  assert.equal(r.source, 'jsonl');
});

test('⑳ 普通列表字段与 api_test 隔离行为不变（回归）', () => {
  const normalId = 'sess-regress-normal';
  const testId = 'sess-regress-api';
  makeSession(normalId, { title: '普通工作', messages: [msg('user', '修复登录')] });
  makeSession(testId, { title: '你好', messages: [msg('user', '你好')] });
  assert.equal(sp.markSessionAsApiTest(testId, { markedBy: 'test' }), true);

  const normal = sp.listPersistedSessions({ limit: 500 });
  assert.ok(normal.some((r) => r.sessionId === normalId));
  assert.ok(!normal.some((r) => r.sessionId === testId), '测试会话不得混入普通列表');
  for (const r of normal) {
    assert.equal(typeof r.sessionId, 'string');
    assert.equal(typeof r.title, 'string');
    assert.equal(typeof r.firstUserMessage, 'string');
    assert.equal(typeof r.messageCount, 'number');
    assert.equal(typeof r.updatedAt, 'number');
    assert.equal(typeof r.sessionType, 'string');
    assert.equal(typeof r.archived, 'boolean');
  }
  assert.equal(sp.unmarkSessionAsApiTest(testId), true);
  assert.ok(sp.listPersistedSessions({ limit: 500 }).some((r) => r.sessionId === testId));
});

// ── 零网络 / 零 AI 静态检查 ─────────────────────────────────────────────────

test('㉑ 扫描与整理路径不包含任何网络 / AI 调用', () => {
  const files = [
    path.join(organizerBase, 'testPhrases.js'),
    path.join(organizerBase, 'contentFingerprint.js'),
    path.join(organizerBase, 'classifySession.js'),
    path.join(organizerBase, 'scanSessions.js'),
    path.join(organizerBase, 'organizerPolicy.js'),
    path.join(organizerBase, 'organizerStore.js'),
    path.join(projectRoot, 'src', 'main', 'chatOrganizer.ts'),
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf-8');
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${path.basename(file)} 不得发起 fetch`);
    assert.doesNotMatch(src, /require\(['"](node:)?https?['"]\)/, `${path.basename(file)} 不得引用 http 模块`);
    assert.doesNotMatch(src, /\bhttps?:\/\//, `${path.basename(file)} 不得包含外部端点`);
  }
});
