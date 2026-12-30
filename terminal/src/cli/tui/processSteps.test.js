'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ps = require('./processSteps');

test('timelineItems project ordered Clarifying/Thinking/Tool/Answering steps with durations', () => {
  const items = [
    { kind: 'thinking', id: 1, text: '1. Clarifying the question\n2. Check files', state: 'complete', at: 1000, endedAt: 1400 },
    { kind: 'narration', id: 2, text: 'Let me look at the file', state: 'complete', at: 1400 },
    { kind: 'tool', id: 3, name: 'Read', input: { file_path: 'src/a.js' }, status: 'success', startedAt: 1500, completedAt: 1700, elapsedMs: 200 },
    { kind: 'answer', id: 4, text: 'Done.', state: 'complete', at: 1700, endedAt: 2000 },
  ];
  const steps = ps.stepsFromTimelineItems(items, { now: 2000, startedAt: 1000, endedAt: 2000 });
  assert.deepStrictEqual(
    steps.map((s) => s.type),
    ['Clarifying', 'Thinking', 'Clarifying', 'Tool', 'Answering']
  );
  assert.equal(steps[0].title, 'Clarifying the question');
  assert.equal(steps[3].title, '读取 src/a.js');
  assert.equal(steps[3].durationMs, 200);
  assert.equal(steps[4].title, 'Done.');
  assert.equal(steps[4].durationMs, 300);
  assert.ok(steps.every((s) => s.running === false));
  assert.deepStrictEqual(steps.map((s) => s.index), [1, 2, 3, 4, 5]);
});

test('streaming timelineItems marks the current step running with live duration', () => {
  const items = [
    { kind: 'thinking', id: 1, text: 'Working through it', state: 'streaming', at: 1000 },
  ];
  const steps = ps.stepsFromTimelineItems(items, {
    now: 3000,
    running: true,
    startedAt: 1000,
  });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].type, 'Thinking');
  assert.equal(steps[0].running, true);
  assert.equal(steps[0].status, 'running');
  assert.equal(steps[0].durationMs, 2000);
});

test('legacy timeline entries distribute thinking duration and keep tool/answer', () => {
  const entries = [
    { type: 'thinking', text: 'First\n\nSecond', durationMs: 1000 },
    {
      type: 'tool',
      tool: {
        name: 'Read',
        input: { file_path: 'src/a.js' },
        result: { success: true, text: 'ok' },
        durationMs: 300,
      },
    },
    { type: 'text', text: 'final answer' },
  ];
  const steps = ps.stepsFromTimelineEntries(entries, { now: 5000, endedAt: 5000 });
  assert.deepStrictEqual(
    steps.map((s) => s.type),
    ['Thinking', 'Thinking', 'Tool', 'Answering']
  );
  const thinkingTotal = steps.slice(0, 2).reduce((sum, s) => sum + s.durationMs, 0);
  assert.equal(thinkingTotal, 1000);
  assert.equal(steps[2].durationMs, 300);
  assert.equal(steps[3].title, 'final answer');
});

test('collectTurnProcess uses streaming timelineItems for the live turn', () => {
  const proc = ps.collectTurnProcess({
    query: {
      streaming: {
        timelineItems: [
          { kind: 'thinking', id: 1, text: 'Clarifying the question', state: 'complete', at: 1000, endedAt: 1400 },
          { kind: 'tool', id: 2, name: 'Grep', input: { pattern: 'todo' }, status: 'running', startedAt: 1400 },
        ],
      },
      turnStartedAt: 1000,
      status: 'tool',
      taskStatus: 'running',
    },
    messages: [],
    nowTick: 3400,
    turnDurationMs: 2400,
  });
  assert.equal(proc.running, true);
  assert.equal(proc.statusLabel, '进行中');
  assert.equal(proc.stepCount, 2);
  assert.equal(proc.totalMs, 2400);
  assert.equal(proc.steps[1].running, true);
  assert.equal(proc.steps[1].type, 'Tool');
});

test('collectTurnProcess idle shows only the last turn from committed messages', () => {
  const proc = ps.collectTurnProcess({
    query: {
      messages: [
        { role: 'user', content: 'old' },
        { role: 'assistant', content: 'old answer', timeline: [{ type: 'text', text: 'old answer' }] },
        { role: 'user', content: 'new' },
        {
          role: 'assistant',
          content: 'new answer',
          timelineItems: [
            { kind: 'thinking', id: 1, text: 'Think', state: 'complete', at: 1000, endedAt: 1500 },
            { kind: 'answer', id: 2, text: 'new answer', state: 'complete', at: 1500, endedAt: 2000 },
          ],
        },
      ],
      turnStartedAt: 1000,
      turnEndedAt: 2000,
      status: 'done',
      taskStatus: 'succeeded',
    },
    messages: undefined,
    nowTick: 3000,
    turnDurationMs: 1000,
  });
  assert.equal(proc.running, false);
  assert.equal(proc.statusLabel, '已完成');
  assert.deepStrictEqual(proc.steps.map((s) => s.type), ['Thinking', 'Answering']);
  assert.equal(proc.totalMs, 1000);
});

test('dedupeProcessSteps merges similar consecutive steps without double counting duration', () => {
  const steps = ps.dedupeProcessSteps([
    { index: 1, type: 'Thinking', title: 'The user is asking about elements', durationMs: 1000, startedAt: 10000, endedAt: 11000, running: false, status: 'done' },
    { index: 2, type: 'Thinking', title: 'The user is asking about elements!', durationMs: 600, startedAt: 11000, endedAt: 11600, running: true, status: 'running' },
    { index: 3, type: 'Thinking', title: 'Inspect src/a.js', durationMs: 400, running: false, status: 'done' },
  ]);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].mergedCount, 2);
  // 首次开始 → 最新结束的跨度；不是 1000 + 600
  assert.equal(steps[0].startedAt, 10000);
  assert.equal(steps[0].endedAt, 11600);
  assert.equal(steps[0].durationMs, 1600);
  assert.equal(steps[0].running, true);

  // 无时间戳：取较长单步，不累加
  const bare = ps.dedupeProcessSteps([
    { type: 'Thinking', title: '重复确认意图', durationMs: 1000 },
    { type: 'Thinking', title: '重复确认意图！', durationMs: 600 },
  ]);
  assert.equal(bare.length, 1);
  assert.equal(bare[0].durationMs, 1000);

  // overlapping duplicate must not double count
  const overlap = ps.dedupeProcessSteps([
    { type: 'Thinking', title: 'The user is asking about elements', durationMs: 1000, startedAt: 10000, endedAt: 11000 },
    { type: 'Thinking', title: 'The user is asking about elements!', durationMs: 1000, startedAt: 10000, endedAt: 11000 },
  ]);
  assert.equal(overlap.length, 1);
  assert.equal(overlap[0].durationMs, 1000);

  // different types with same title are not merged
  const mixed = ps.dedupeProcessSteps([
    { type: 'Clarifying', title: 'Confirm scope', durationMs: 100 },
    { type: 'Thinking', title: 'Confirm scope', durationMs: 200 },
  ]);
  assert.equal(mixed.length, 2);
});

test('summarizeStages groups by stage type in Clarifying/Thinking/Tool/Answering order', () => {
  const stages = ps.summarizeStages([
    { type: 'Tool', durationMs: 300, running: false, status: 'done' },
    { type: 'Thinking', durationMs: 100, running: false, status: 'done' },
    { type: 'Clarifying', durationMs: 50, running: false, status: 'done' },
    { type: 'Thinking', durationMs: 200, running: true, status: 'running' },
    { type: 'Answering', durationMs: 400, running: false, status: 'done' },
  ]);
  assert.deepEqual(stages.map((s) => s.type), ['Clarifying', 'Thinking', 'Tool', 'Answering']);
  const thinking = stages.find((s) => s.type === 'Thinking');
  assert.equal(thinking.count, 2);
  assert.equal(thinking.durationMs, 300);
  assert.equal(thinking.running, true);
  assert.equal(stages.reduce((n, s) => n + s.durationMs, 0), 1050);
});

test('collectTurnProcess prefers activeDraft.steps as the single step source', () => {
  const draft = {
    steps: [
      { type: 'Thinking', title: '规划修改', text: '规划修改', durationMs: 500, running: false, status: 'done' },
      { type: 'Tool', title: 'Read src/a.js', durationMs: 200, running: true, status: 'running' },
    ],
  };
  const proc = ps.collectTurnProcess({
    query: {
      streaming: {
        activeDraft: draft,
        timelineItems: [
          { kind: 'thinking', id: 1, text: 'legacy duplicate', state: 'complete', at: 1000, endedAt: 1500 },
        ],
      },
      turnStartedAt: 1000,
      status: 'tool',
      taskStatus: 'running',
    },
    messages: [],
    nowTick: 2000,
    turnDurationMs: 1000,
  });
  assert.deepEqual(proc.steps.map((s) => s.title), ['规划修改', 'Read src/a.js']);
  assert.equal(proc.stepCount, 2);
  assert.equal(proc.running, true);
  assert.ok(Array.isArray(proc.stages));
  assert.equal(proc.stages.length, 2);
  assert.equal(proc.stages[1].type, 'Tool');
  assert.equal(proc.stages[1].running, true);
});

test('formatProcessSummaryLine renders collapsed/expanded one-line summary', () => {
  const proc = {
    steps: [{}, {}, {}],
    totalMs: 13200,
    running: false,
  };
  assert.equal(
    ps.formatProcessSummaryLine(proc, { expanded: false }),
    '▸ 过程 3 步 · 总耗时 13.2s [Enter 展开]'
  );
  assert.equal(
    ps.formatProcessSummaryLine(proc, { expanded: true }),
    '▾ 过程 3 步 · 总耗时 13.2s [Enter 收起]'
  );
  assert.equal(
    ps.formatProcessSummaryLine({ steps: [], totalMs: 0 }, {}),
    ''
  );
});

test('gateway status narrations are not counted as process steps', () => {
  const items = [];
  for (let i = 0; i < 11; i += 1) {
    items.push({
      kind: 'narration',
      source: 'status',
      text: `跳过通道 provider-${i}: strict pinned to api`,
      state: 'complete',
      at: 1000 + i,
    });
  }
  items.push({
    kind: 'answer',
    text: '真实失败原因:\n- api [no_available_key]',
    state: 'complete',
    at: 1100,
  });
  const steps = ps.stepsFromTimelineItems(items, { now: 1200, startedAt: 1000, endedAt: 1200 });
  assert.deepEqual(steps.map((s) => s.type), ['Answering']);
  assert.equal(steps.length, 1);

  const withNarration = ps.stepsFromTimelineItems(
    [
      { kind: 'narration', text: 'Let me look at the file', state: 'complete', at: 1000 },
      { kind: 'answer', text: 'Done.', state: 'complete', at: 1100 },
    ],
    { now: 1200, startedAt: 1000, endedAt: 1200 }
  );
  assert.deepEqual(withNarration.map((s) => s.type), ['Clarifying', 'Answering']);
});
