'use strict';

/**
 * contextStateCapsule 的行为测试（node:test）。
 * 纯叶子：无 IO、无 process.env，断言全部确定性。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const cap = require('./contextStateCapsule');

const ON = { KHY_CONTEXT_CAPSULE: '1' };
const OFF = { KHY_CONTEXT_CAPSULE: '0' };

function fixture() {
  return [
    {
      role: 'user',
      content: '帮我修好网关启动，必须保持 CLI 行为不变，不要动 router.js。',
    },
    { role: 'assistant', content: '决定: 先读 bootstrap/init.js 再定位超时。' },
    {
      role: 'tool',
      content: '[Tool execution results]\nTool: read [tool_use_id=t1]\n读取了 core/runtime/node/backend/src/bootstrap/init.js 共 120 行',
    },
    {
      role: 'tool',
      content: 'Error: connect ECONNREFUSED 127.0.0.1:9100\nexit code 1',
    },
    { role: 'assistant', content: '下一步要确认 KHY_GATEWAY_PORT 的默认值。' },
    { role: 'user', content: '继续，另外记住产物都在 reports/tool-outputs 下。' },
  ];
}

test('门控：默认开，显式关闭词关', () => {
  assert.equal(cap.isEnabled({}), true);
  assert.equal(cap.isEnabled(OFF), false);
  assert.equal(cap.isEnabled(ON), true);
  assert.equal(cap.isEnabled(null), true);
});

test('buildCapsule 抽取目标/最新要求/约束/文件/错误/下一步', () => {
  const text = cap.buildCapsule(fixture(), { env: ON });
  assert.ok(text.startsWith(cap.CAPSULE_MARKER));
  assert.ok(text.includes('goal: 帮我修好网关启动'));
  assert.ok(text.includes('latest_request: 继续，另外记住产物'));
  assert.ok(text.includes('constraints:'));
  assert.ok(text.includes('必须保持'));
  assert.ok(text.includes('errors:'));
  assert.ok(text.includes('files:'));
  assert.ok(text.includes('init.js'));
  assert.ok(text.includes('next_step:'));
});

test('门控关 → 空串（接缝逐字节回退）', () => {
  assert.equal(cap.buildCapsule(fixture(), { env: OFF }), '');
  assert.equal(cap.mergeCapsule('anything', fixture(), { env: OFF }), '');
});

test('mergeCapsule 承接旧账本并去重，不随轮次膨胀', () => {
  const first = cap.buildCapsule(fixture(), { env: ON });
  const second = cap.mergeCapsule(first, fixture().slice(4), { env: ON });
  const parsed = cap.parseCapsule(second);
  assert.equal(parsed.goal, cap.parseCapsule(first).goal);
  const once = parsed.constraints.filter((c) => c.includes('必须保持'));
  assert.equal(once.length, 1, '同一约束跨轮只保留一条');
  assert.ok(second.length <= cap.DEFAULT_MAX_CHARS + cap.CAPSULE_END.length);
});

test('parseCapsule 对自身渲染幂等', () => {
  const text = cap.buildCapsule(fixture(), { env: ON });
  const a = cap.parseCapsule(text);
  const b = cap.parseCapsule(text);
  assert.deepEqual(a, b);
  assert.deepEqual(cap.parseCapsule(cap.renderCapsule(a, { maxChars: 4000 })), a);
});

test('预算裁剪优先保住高价值槽位', () => {
  const messages = [
    { role: 'user', content: '目标是修网关，必须不改公开接口。' },
    ...Array.from({ length: 40 }, (_, i) => ({
      role: 'tool',
      content: `Tool: bash [tool_use_id=c${i}] 执行 node core/scripts/check-${i}.js 于 core/runtime/node/backend/src/services/file-${i}.js`,
    })),
  ];
  const text = cap.buildCapsule(messages, { env: ON, maxChars: 500 });
  assert.ok(text.length <= 500, `预算内（实际 ${text.length}）`);
  assert.ok(text.includes('goal:'));
  assert.ok(text.includes('必须不改公开接口'));
});

test('无槽位内容 → 空串（不注入空块）', () => {
  assert.equal(cap.buildCapsule([{ role: 'system', content: 'x' }], { env: ON }), '');
});

test('结构化摘要模板：指令含全部段名，覆盖度检查确定', () => {
  const instr = cap.summaryStructureInstruction();
  for (const s of cap.SUMMARY_SECTIONS) {
    assert.ok(instr.includes(s), `指令含段名 ${s}`);
  }
  assert.deepEqual(cap.missingSummarySections(''), cap.SUMMARY_SECTIONS);
  assert.deepEqual(cap.missingSummarySections(instr), []);
  assert.deepEqual(cap.missingSummarySections('Goal: x\nErrors: y'), [
    'Decisions',
    'Constraints',
    'Progress',
    'Files',
    'Open',
    'Next',
  ]);
});
