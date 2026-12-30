'use strict';

/**
 * sidebarProcessLedger — 右栏「过程」段的单元测试（node:test）。
 *
 * 覆盖 [DESIGN-ARCH-223] §9 / Phase 3：SidebarPanel.buildSidebarLines 新增的
 * `props.processLedger` 可选分支。契约与 tools / queue / notify 三段一致 ——
 * prop 缺席或账本为空 ⇒ 整段不渲染 ⇒ 看板与今日逐字节相同。
 *
 * 之所以单独成文件而不是追加进 sidebarPanel.test.js：那个文件 757 行、71 个既有
 * 测试，追加有回归风险；且本段的依赖（processDisclosure 叶子）与它不同。
 *
 * Run: `node --test tests/cli/tui/sidebarProcessLedger.test.js`
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const SRC = path.resolve(__dirname, '../../../../../../../terminal/src/cli');
const { buildSidebarLines } = require(path.join(SRC, 'tui/ink-components/SidebarPanel'));
const processDisclosure = require(path.join(SRC, 'processDisclosure'));

function ledgerOf(events) {
  const led = processDisclosure.createProcessLedger({});
  for (const e of events) processDisclosure.noteProcessEvent(led, e);
  return led;
}

// 与 aiChatCore.js 生产点逐一对应的真实仪式链事件。
const RITUAL = [
  { phase: 'init', message: '步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文' },
  { phase: 'init', message: '任务自检: 已注入能力边界与执行策略（large，步骤 1/1）' },
  { phase: 'init', message: '意图保护: 已提取主目标、5 条约束、8 个细节锚点（步骤 1/1）' },
];

const BASE_PROPS = { width: 60, hideTaskSection: true, cwd: 'D:\\x' };
const texts = (lines) => lines.map((l) => l.text);

test('过程段：ledger 缺席 ⇒ 不渲染，看板与今日逐字节相同', () => {
  const base = buildSidebarLines({ ...BASE_PROPS });
  const withNull = buildSidebarLines({ ...BASE_PROPS, processLedger: null });
  assert.deepStrictEqual(texts(withNull), texts(base), 'null 账本不得改变任何一行');
  assert.ok(!withNull.some((l) => l.text.includes('过程')), 'null 账本不得出现过程段');
});

test('过程段：空账本（records 为空）⇒ 同样不渲染', () => {
  const empty = processDisclosure.createProcessLedger({});
  const lines = buildSidebarLines({ ...BASE_PROPS, processLedger: empty });
  assert.ok(!lines.some((l) => l.text.includes('过程')), '空账本不得出现过程段');
});

test('过程段：有记录 ⇒ 出现「过程」头 + 一行摘要', () => {
  const lines = buildSidebarLines({ ...BASE_PROPS, processLedger: ledgerOf(RITUAL) });
  assert.ok(lines.some((l) => l.text === '过程'), '应有过程段标题');
  assert.ok(
    lines.some((l) => l.text.includes('本轮过程 · 3 步')),
    '摘要应报真实折叠数（不编数）'
  );
});

test('过程段：摘要行的 full 携带明细，供既有行内展开原语使用', () => {
  const led = ledgerOf(RITUAL);
  const lines = buildSidebarLines({ ...BASE_PROPS, processLedger: led });
  const summary = lines.find((l) => l.text.includes('本轮过程'));
  assert.ok(summary, '应有摘要行');
  assert.strictEqual(typeof summary.full, 'string', 'full 必须是字符串（点击展开的锚）');
  const detail = processDisclosure.foldDetailLines(led, {});
  assert.strictEqual(summary.full.split('\n').length, detail.length + 1, 'full = 摘要 + 全部明细');
  for (const ln of detail) {
    assert.ok(summary.full.includes(ln), `full 应含明细行：${ln}`);
  }
});

test('过程段：窄栏下摘要被裁，full 仍带未被裁的全文', () => {
  const led = ledgerOf(RITUAL);
  const lines = buildSidebarLines({ ...BASE_PROPS, width: 30, processLedger: led });
  const summary = lines.find((l) => l.text.includes('本轮过程'));
  assert.ok(summary, '窄栏下仍应有摘要行');
  const fullSummary = processDisclosure.foldSummary(led, {});
  assert.ok(summary.full.includes(fullSummary), '被裁时 full 必须仍含完整摘要');
});

test('过程段：段序在通知之后、环境段之前', () => {
  const lines = buildSidebarLines({
    ...BASE_PROPS,
    notifications: [{ title: '模型已切换', detail: 'opus', level: 'info', timestamp: 1 }],
    processLedger: ledgerOf(RITUAL),
  });
  const idxNotify = lines.findIndex((l) => l.text.includes('通知'));
  const idxProcess = lines.findIndex((l) => l.text === '过程');
  const idxCwd = lines.findIndex((l) => l.text.includes('D:\\x'));
  assert.ok(idxNotify >= 0, '通知段应在场（对照组）');
  assert.ok(idxProcess > idxNotify, '过程段须在通知段之后');
  assert.ok(idxCwd > idxProcess, '过程段须在环境段(cwd)之前');
});

test('过程段：畸形账本（records 非数组）⇒ fail-soft，不抛不渲染', () => {
  const lines = buildSidebarLines({ ...BASE_PROPS, processLedger: { records: 'nope' } });
  assert.ok(!lines.some((l) => l.text.includes('过程')), '畸形账本不得渲染过程段');
  assert.ok(lines.some((l) => l.text.includes('D:\\x')), '其余段照常');
});

test('过程段：reset 之后回到不渲染（下一回合不残留）', () => {
  const led = ledgerOf(RITUAL);
  assert.ok(
    buildSidebarLines({ ...BASE_PROPS, processLedger: led }).some((l) => l.text === '过程'),
    '重置前应渲染'
  );
  led.reset();
  assert.ok(
    !buildSidebarLines({ ...BASE_PROPS, processLedger: led }).some((l) => l.text === '过程'),
    'reset 后不得残留上一回合的过程段'
  );
});

test('过程段：失败信号不折叠，故不会出现在过程段里', () => {
  // 超时是失败信号 → key 档 → 不进账本 → 过程段只含真正的仪式链叙述。
  const led = ledgerOf([
    { phase: 'init', message: '步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文' },
    { phase: 'init', message: '代码库预取：超时（>3s），跳过' },
  ]);
  const lines = buildSidebarLines({ ...BASE_PROPS, processLedger: led });
  const summary = lines.find((l) => l.text.includes('本轮过程'));
  assert.ok(summary, '应有摘要行');
  assert.ok(!summary.full.includes('超时'), '失败信号不得被折叠进过程段（必须留在 key 档可见）');
});
