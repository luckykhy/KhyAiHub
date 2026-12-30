'use strict';

/**
 * contextCompressor 的压缩保真接缝测试（node:test）：
 *   - State Capsule 注入摘要提示与摘要结果；
 *   - 被折叠原文归档可回读；
 *   - 增量摘要失败时不再静默折叠（无账本/归档则不折叠）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 数据家先钉到临时目录，再 require 压缩器（dataHome 首次解析后缓存）。
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-capsule-test-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_HOME, 'project');

const cc = require('../../src/services/contextCompressor');

const ENV_KEYS = [
  'KHY_CONTEXT_CAPSULE',
  'KHY_COMPACT_ARCHIVE',
  'KHY_COMPACT_QUALITY_GATE',
  'KHY_COMPACT_NO_LOSS',
  'KHY_CLUE_VAULT',
];

const SAVED = {};
for (const k of ENV_KEYS) {
  SAVED[k] = process.env[k];
}
process.on('exit', () => {
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
  try {
    fs.rmSync(TMP_HOME, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

function setGates(gates) {
  for (const k of ENV_KEYS) {
    if (gates[k] === undefined) delete process.env[k];
    else process.env[k] = gates[k];
  }
  cc.resetAntiJitter();
}

const ALL_ON = {
  KHY_CONTEXT_CAPSULE: '1',
  KHY_COMPACT_ARCHIVE: '1',
  KHY_COMPACT_QUALITY_GATE: '1',
  KHY_COMPACT_NO_LOSS: '1',
  KHY_CLUE_VAULT: '1',
};

const ALL_OFF = {
  KHY_CONTEXT_CAPSULE: '0',
  KHY_COMPACT_ARCHIVE: '0',
  KHY_COMPACT_QUALITY_GATE: '0',
  KHY_COMPACT_NO_LOSS: '1',
  KHY_CLUE_VAULT: '0',
};

const EST = (text) => Math.ceil(String(text || '').length / 4);

function longFixture() {
  return [
    { role: 'user', content: '帮我修好网关启动，必须保持 CLI 行为不变，不要动 router.js。' },
    { role: 'assistant', content: '先读 bootstrap/init.js 定位同步扫盘。' },
    { role: 'tool', content: '[Tool execution results]\nTool: read [tool_use_id=a1]\n' + 'x'.repeat(400) },
    { role: 'assistant', content: '决定: 把扫盘改成异步，因为 B: 网络盘会阻塞事件循环。' },
    { role: 'tool', content: '[Tool execution results]\nTool: bash [tool_use_id=a2]\nError: ENOENT core/runtime/node/backend/src/old.js' },
    { role: 'user', content: '继续，待确认 KHY_GATEWAY_PORT 的默认值。' },
    { role: 'assistant', content: '下一步要跑网关初始化探针。' },
    { role: 'tool', content: '[Tool execution results]\nTool: read [tool_use_id=a3]\n' + 'y'.repeat(400) },
    { role: 'assistant', content: '探针结果：初始化耗时 3s，瓶颈在 readdir。' },
  ];
}

async function runCompress(messages, callModelFn) {
  return cc.compress(messages, {
    estimateTokensFn: EST,
    callModelFn,
    contextWindowTokens: 200,
    force: true,
    sessionId: 'test-capsule-session',
  });
}

function summaryMessageOf(result) {
  return (result.compressed || []).find(
    (m) => typeof m.content === 'string' && m.content.includes('<compressed_context>')
  );
}

test('全量压缩：摘要有 State Capsule 与归档指针，归档文件可回读', async () => {
  setGates(ALL_ON);
  const messages = longFixture();
  const prompts = [];
  const result = await runCompress(messages, async (prompt) => {
    prompts.push(String(prompt));
    return { reply: '摘要：目标是修网关，约束是不改 CLI 行为、不动 router.js。'.repeat(2) };
  });
  assert.ok(
    prompts[0].includes('Goal / Decisions / Constraints'),
    '摘要提示含结构化模板段名'
  );
  assert.ok(prompts[0].includes('[STATE-CAPSULE v1]'), '摘要提示含账本');
  assert.equal(result.summaryGenerated, true);
  const summary = summaryMessageOf(result);
  assert.ok(summary, '有摘要消息');
  assert.ok(summary.content.includes('[STATE-CAPSULE v1]'), '摘要含账本');
  assert.ok(summary.content.includes('<state_capsule>'), '账本包在标签内');
  assert.ok(summary.content.includes('必须保持 CLI 行为不变'), '关键约束仍在');

  const m = /\[Compression archive\]\s+(\S+)/.exec(summary.content);
  assert.ok(m, '摘要含归档路径');
  assert.ok(fs.existsSync(m[1]), `归档文件存在：${m[1]}`);
  const archived = fs.readFileSync(m[1], 'utf8');
  assert.ok(archived.includes('"type":"meta"'), '归档首行是元信息');
  assert.ok(archived.includes('"type":"message"'), '归档是逐条消息的 JSONL');
  assert.ok(archived.includes('bootstrap/init.js'), '归档含被折叠的早期原文');
  assert.ok(archived.includes('"type":"capsule"'), '归档附带本轮账本');
});

test('全量压缩：门控关时没有账本/归档，消息结构与开时一致', async () => {
  const messages = longFixture();
  const promptsOn = [];
  const promptsOff = [];
  const reply = { reply: '摘要：同一段足够长的摘要文本，用于对照。'.repeat(2) };

  setGates(ALL_ON);
  const on = await runCompress(messages, async (p) => {
    promptsOn.push(String(p));
    return reply;
  });
  setGates(ALL_OFF);
  const off = await runCompress(messages, async (p) => {
    promptsOff.push(String(p));
    return reply;
  });

  assert.ok(promptsOn[0].includes('Goal / Decisions / Constraints'), '开：含结构化模板');
  assert.ok(!promptsOff[0].includes('Goal / Decisions / Constraints'), '关：模板逐字节回退');

  const offSummary = summaryMessageOf(off);
  assert.ok(offSummary);
  assert.ok(!offSummary.content.includes('[STATE-CAPSULE v1]'), '关：无账本');
  assert.ok(!offSummary.content.includes('[Compression archive]'), '关：无归档指针');
  assert.equal(on.compressed.length, off.compressed.length, '账本不改变消息条数');
  assert.equal(on.splitIndex, off.splitIndex, '账本不改变分割点');
});

function incrementalFixture() {
  return [
    { role: 'system', content: 'You are khy.' },
    {
      role: 'user',
      content:
        '[Compressed context summary]\n此前摘要：优化启动。必须保持 CLI 行为不变。',
    },
    { role: 'assistant', content: '决定: 改用惰性 require。' },
    { role: 'user', content: '好' },
    { role: 'assistant', content: '又读了一遍 init.js。' },
    { role: 'user', content: '继续' },
    { role: 'assistant', content: '跑了一次时间统计。' },
    { role: 'user', content: '继续推进' },
    { role: 'assistant', content: '还在看启动链。' },
    { role: 'user', content: '注意：不要再动 router.js。' },
  ];
}

async function runIncremental(callModelFn) {
  return cc.compress(incrementalFixture(), {
    estimateTokensFn: () => 2000,
    callModelFn,
    contextWindowTokens: 100,
    force: true,
    sessionId: 'test-capsule-session',
  });
}

test('增量摘要失败但有账本：降级并入账本，不静默丢弃', async () => {
  setGates({ ...ALL_ON, KHY_COMPACT_ARCHIVE: '0' });
  const result = await runIncremental(async () => {
    throw new Error('upstream 500');
  });
  assert.equal(result.summaryGenerated, true);
  const summary = result.compressed.find((m) =>
    String(m.content || '').includes('[Compressed context summary]')
  );
  assert.ok(summary);
  assert.ok(summary.content.includes('[Compressed segment:'), '明确标注未生成 AI 摘要');
  assert.ok(summary.content.includes('[STATE-CAPSULE v1]'), '确定性账本兜底');
  assert.ok(result.compressed.length < incrementalFixture().length, '确实折叠了');
});

test('增量摘要失败且无账本/归档：本轮不折叠（no-loss）', async () => {
  setGates({ ...ALL_OFF, KHY_CLUE_VAULT: '0' });
  const messages = incrementalFixture();
  const result = await cc.compress(messages, {
    estimateTokensFn: () => 2000,
    callModelFn: async () => {
      throw new Error('upstream 500');
    },
    contextWindowTokens: 100,
    force: true,
    sessionId: 'test-capsule-session',
  });
  assert.equal(result.summaryGenerated, false);
  assert.strictEqual(result.compressed, messages, '原数组原样返回，不折叠');
});
