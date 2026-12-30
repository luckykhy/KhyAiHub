'use strict';

/**
 * processDisclosure — unit tests (node:test).
 *
 * The event strings below are copied verbatim from their production sites in
 * src/cli/aiChatCore.js (the ritual-chain emitter `_makeRitualStatusEmitter`
 * and its direct onStatus twins), so a wording change upstream breaks this
 * suite instead of silently changing what the TUI folds.
 *
 * Run: `node --test tests/cli/tui/processDisclosure.test.js`
 */

const assert = require('node:assert');
const test = require('node:test');
const path = require('node:path');

const SRC = path.resolve(__dirname, '../../../../../../../terminal/src/cli');
const P = require(path.join(SRC, 'processDisclosure'));
const foldedHelpers = require(path.join(SRC, 'repl/foldedErrorHelpers'));

// ── Real ritual-chain events, by production site in aiChatCore.js ────────────
const RITUAL_EVENTS = [
  { phase: 'init', message: '步骤 1/5: 初始化 AI 对话管线', site: ':535' },
  { phase: 'init', message: '步骤 2/5: 任务规模识别 — large', site: ':581' },
  {
    phase: 'init',
    message: '步骤 2/5: 任务规模识别 — small（轻量对话，优先首包速度）',
    site: ':581',
  },
  { phase: 'init', message: '步骤 4/5: 预检 — 检查网关通道可用性', site: ':1716' },
  { phase: 'init', message: '步骤 5/5: 安全检查 — 输入安全审查', site: ':1741' },
  {
    phase: 'init',
    message: '步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文',
    site: ':1851',
  },
  { phase: 'init', message: '步骤 3/5: RAG 检索 — 未命中可用上下文', site: ':1844' },
  { phase: 'init', message: '轻量任务优化: 跳过 RAG 检索以降低首包延迟', site: ':1824' },
  { phase: 'init', message: '代码库预取：找到 3 个相关文件', site: ':1904' },
  { phase: 'init', message: '代码库预取：搜索相关文件 (debug)', site: ':1912' },
  {
    phase: 'init',
    message: '任务自检: 已注入能力边界与执行策略（large，步骤 1/1）',
    site: ':2863',
  },
  {
    phase: 'init',
    message: '意图保护: 已提取主目标、5 条约束、8 个细节锚点（步骤 1/1）',
    site: ':2870',
  },
  {
    phase: 'intent_assurance_debug',
    message: '意图保护调试: 来源 runtime，主目标 1 条，约束 5 条，锚点 8 个，尾部补充 0 条（步骤 1/1）',
    site: ':2876',
  },
];

// ── Events that must keep flowing through the existing renderer ──────────────
const KEY_EVENTS = [
  { phase: 'request', message: '正在生成响应（已耗时 12s）', why: 'elapsed heartbeat is the spinner body' },
  { phase: 'request', message: '请求上游模型', why: 'dynamic progress line' },
  { phase: 'request', message: '尝试通道: api:opencode-zen', why: 'gateway chatter stays on the spinner' },
  { phase: 'request', message: '模型已连接', why: 'connection milestone' },
  { phase: 'init', message: '代码库预取：超时（>3s），跳过', why: 'timeout is a failure signal' },
  { phase: 'tool_progress', message: '读取文件失败', success: false, why: 'tool failure' },
  { phase: 'init', message: '网关重试中（第 2 次）', why: 'retry is a failure signal' },
  { phase: 'request', message: '失败率 0 %', why: 'metric-only noise is never worth a line' },
  { phase: 'done', message: '', why: 'empty text' },
];

test('isRitualProcessText recognizes every real ritual event', () => {
  for (const evt of RITUAL_EVENTS) {
    assert.ok(P.isRitualProcessText(evt.message), `should be ritual (${evt.site}): ${evt.message}`);
  }
});

test('isRitualProcessText rejects non-ritual status text', () => {
  const nonRitual = [
    '正在生成响应（已耗时 12s）',
    '请求上游模型',
    '尝试通道: api:opencode-zen',
    '模型已连接',
    '网关重试中（第 2 次）',
    '读取文件失败',
    '',
    '   ',
  ];
  for (const text of nonRitual) {
    assert.ok(!P.isRitualProcessText(text), `should NOT be ritual: ${text}`);
  }
});

test('ritualLabel extracts a short stable label', () => {
  const cases = [
    ['步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文', 'RAG 检索'],
    ['步骤 2/5: 任务规模识别 — large', '任务规模识别'],
    ['步骤 1/5: 初始化 AI 对话管线', '初始化 AI 对话管线'],
    ['任务自检: 已注入能力边界与执行策略（large，步骤 1/1）', '任务自检'],
    ['意图保护: 已提取主目标、5 条约束、8 个细节锚点（步骤 1/1）', '意图保护'],
    ['代码库预取：找到 3 个相关文件', '代码库预取'],
    ['轻量任务优化: 跳过 RAG 检索以降低首包延迟', '轻量任务优化'],
    ['步骤 4/5: 预检 — 检查网关通道可用性', '预检'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(P.ritualLabel(input), expected, input);
  }
});

test('processEventTier folds ritual events and keeps everything else', () => {
  for (const evt of RITUAL_EVENTS) {
    assert.strictEqual(
      P.processEventTier(evt, {}),
      'detail',
      `should fold (${evt.site}): ${evt.message}`
    );
  }
  for (const evt of KEY_EVENTS) {
    assert.strictEqual(P.processEventTier(evt, {}), 'key', `should stay key: ${evt.why} — ${evt.message}`);
  }
});

test('processEventTier never folds a bare phase string or a non-object', () => {
  for (const evt of ['init', 'request', null, undefined, 42]) {
    assert.strictEqual(P.processEventTier(evt, {}), 'key', String(evt));
  }
});

test('noteProcessEvent returns true only for folded events', () => {
  const ledger = P.createProcessLedger({});
  for (const evt of RITUAL_EVENTS.slice(0, 3)) {
    assert.strictEqual(P.noteProcessEvent(ledger, evt), true);
  }
  for (const evt of KEY_EVENTS) {
    assert.strictEqual(P.noteProcessEvent(ledger, evt), false);
  }
  assert.strictEqual(ledger.records.length, 3);
});

test('noteProcessEvent is fail-soft on a bad ledger or broken deps', () => {
  assert.strictEqual(P.noteProcessEvent(null, RITUAL_EVENTS[0]), false);
  assert.strictEqual(P.noteProcessEvent(undefined, RITUAL_EVENTS[0]), false);
  assert.strictEqual(P.noteProcessEvent({}, RITUAL_EVENTS[0]), false);
  assert.strictEqual(P.noteProcessEvent({ records: 'nope' }, RITUAL_EVENTS[0]), false);
  const ledger = P.createProcessLedger({});
  assert.strictEqual(P.noteProcessEvent(ledger, null), false);
  assert.strictEqual(P.noteProcessEvent(ledger, 'init'), false);
  assert.strictEqual(ledger.records.length, 0);
});

test('an empty ledger discloses nothing', () => {
  const ledger = P.createProcessLedger({});
  assert.strictEqual(P.foldSummary(ledger, {}), '');
  assert.deepStrictEqual(P.foldDetailLines(ledger, {}), []);
  assert.strictEqual(P.buildProcessNotice(ledger, {}), null);
});

test('a repeated ritual event inside the merge window collapses to xN', () => {
  const ledger = P.createProcessLedger({});
  const evt = RITUAL_EVENTS.find((e) => e.message.startsWith('步骤 3/5: RAG 检索 — 正在召回'));
  P.noteProcessEvent(ledger, evt);
  P.noteProcessEvent(ledger, evt);
  P.noteProcessEvent(ledger, evt);
  assert.strictEqual(ledger.records.length, 1, 'one record, not three');
  assert.strictEqual(ledger.records[0].count, 3);
  const lines = P.foldDetailLines(ledger, {});
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].endsWith(' ×3'), lines[0]);
  assert.ok(P.foldSummary(ledger, {}).startsWith('本轮过程 · 3 步'), P.foldSummary(ledger, {}));
});

test('detail lines are numbered user verbs with time at the end (no timestamp/phase tags)', () => {
  const ledger = P.createProcessLedger({});
  P.noteProcessEvent(ledger, RITUAL_EVENTS[0]);
  P.noteProcessEvent(ledger, RITUAL_EVENTS.find((e) => e.message.startsWith('步骤 2/5: 任务规模识别')));
  P.noteProcessEvent(ledger, RITUAL_EVENTS.find((e) => e.message.startsWith('步骤 4/5: 预检')));
  const lines = P.foldDetailLines(ledger, {});
  assert.strictEqual(lines.length, 3);
  for (const line of lines) {
    assert.match(line, /^\d+\. /, line);
    assert.match(line, /\d+(?:\.\d)?s$/, line);
    assert.ok(!/\[\d{2}:\d{2}:\d{2}\]/.test(line), line);
    assert.ok(!/\[(init|request)\]/.test(line), line);
  }
  assert.match(lines[0], /初始化对话管线/);
  assert.match(lines[1], /识别任务规模/);
  assert.match(lines[2], /预检网关通道可用性/);
  // The normalization key must also be the classic one, so the two ledgers
  // cannot drift on what counts as "the same event".
  const rec = ledger.records[0];
  assert.strictEqual(
    rec.key,
    foldedHelpers._normalizeFoldedStatusKey('init-brief', rec.phase, rec.text)
  );
});

test('buildProcessNotice produces the shape transcriptLines case notice consumes', () => {
  const ledger = P.createProcessLedger({});
  for (const evt of RITUAL_EVENTS) {
    P.noteProcessEvent(ledger, evt);
  }
  const notice = P.buildProcessNotice(ledger, {});
  assert.ok(notice, 'a full ritual turn must produce a notice');
  assert.strictEqual(notice.gateway, true);
  assert.strictEqual(typeof notice.content, 'string');
  assert.strictEqual(typeof notice.detail, 'string');
  const detail = notice.detail.split('\n');
  assert.strictEqual(detail[0], notice.content, 'detail[0] repeats the summary');
  assert.ok(detail.length > 1, 'detail must be expandable (length > 1)');
  for (const line of detail.slice(1)) {
    assert.match(line, /^\d+\. /, line);
    assert.ok(!/\[\d{2}:\d{2}:\d{2}\]/.test(line), line);
  }
});

test('foldSummary counts every folded event, not every record', () => {
  const ledger = P.createProcessLedger({});
  const evt = RITUAL_EVENTS.find((e) => e.message.startsWith('步骤 3/5: RAG 检索 — 正在召回'));
  P.noteProcessEvent(ledger, evt);
  P.noteProcessEvent(ledger, evt);
  P.noteProcessEvent(ledger, RITUAL_EVENTS[0]);
  // 3 events folded into 2 records — the summary must say 3, not 2.
  assert.ok(P.foldSummary(ledger, {}).startsWith('本轮过程 · 3 步'), P.foldSummary(ledger, {}));
});

test('snapshot: 6-step turn renders collapsed header + expanded numbered lines', () => {
  const ledger = P.createProcessLedger({});
  const steps = [
    { phase: 'request', elapsed: 200, message: '步骤 1/5: 初始化 AI 对话管线' },
    { phase: 'request', elapsed: 300, message: '步骤 2/5: 任务规模识别 — small（轻量对话，优先首包速度）' },
    { phase: 'request', elapsed: 600, message: '步骤 4/5: 预检 — 检查网关通道可用性' },
    { phase: 'request', elapsed: 700, message: '步骤 5/5: 安全检查 — 输入安全审查' },
    { phase: 'request', elapsed: 800, message: '轻量任务优化: 跳过 RAG 检索以降低首包延迟' },
  ];
  for (const evt of steps) P.noteProcessEvent(ledger, evt);
  ledger.turnOutcome = {
    status: 'cancelled',
    code: 'client_timeout',
    rawStatus: 'cancelled',
    adapter: 'commandcode',
    elapsedMs: 30000,
  };
  const notice = P.buildProcessNotice(ledger, {});
  assert.strictEqual(notice.content, '本轮过程 · 5 步 · 0.8s');
  const lines = notice.detail.split('\n').slice(1);
  assert.strictEqual(lines.length, 6);
  assert.match(lines[0], /^1\. 初始化对话管线\s+0\.2s$/);
  assert.match(lines[1], /^2\. 识别任务规模：small\s+0\.1s$/);
  assert.match(lines[2], /^3\. 预检网关通道可用性\s+0\.3s\s+✓ commandcode$/);
  assert.match(lines[3], /^4\. 安全检查\s+0\.1s$/);
  assert.match(lines[4], /^5\. 轻量优化：跳过 RAG\s+0\.1s$/);
  assert.match(lines[5], /^6\. 请求模型 → cancelled\s+30\.0s\s+✗$/);
  for (const line of lines) {
    assert.ok(!/\[\d{2}:\d{2}:\d{2}\]/.test(line), line);
    assert.ok(!/\[(init|request)\]/.test(line), line);
  }
});

test('reset clears the ledger for the next turn', () => {
  const ledger = P.createProcessLedger({});
  P.noteProcessEvent(ledger, RITUAL_EVENTS[0]);
  assert.strictEqual(ledger.records.length, 1);
  ledger.reset();
  assert.strictEqual(ledger.records.length, 0);
  assert.strictEqual(P.buildProcessNotice(ledger, {}), null);
});

test('the record cap matches the classic leaf so neither ledger grows unbounded', () => {
  const ledger = P.createProcessLedger({});
  for (let i = 0; i < foldedHelpers._MAX_FOLDED_STATUS_RECORDS + 25; i += 1) {
    P.noteProcessEvent(ledger, {
      phase: 'init',
      message: `步骤 3/5: RAG 检索 — variant ${i}`,
    });
  }
  assert.ok(
    ledger.records.length <= foldedHelpers._MAX_FOLDED_STATUS_RECORDS,
    `records=${ledger.records.length}`
  );
});
