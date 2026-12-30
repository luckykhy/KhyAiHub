'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ad = require('./activeDraft');

test('thinking deltas update the same step in place instead of appending rows', () => {
  let r = ad.applyThinkingDelta(
    ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 }),
    'The user is asking about ',
    { seq: 1, at: 1100 }
  );
  assert.equal(r.accepted, true);
  r = ad.applyThinkingDelta(r.draft, 'elements that ', { seq: 2, at: 1200 });
  r = ad.applyThinkingDelta(r.draft, 'matter here', { seq: 3, at: 1300 });
  const draft = r.draft;
  assert.equal(draft.steps.length, 1);
  assert.equal(draft.steps[0].type, 'Thinking');
  assert.equal(draft.steps[0].text, 'The user is asking about elements that matter here');
  assert.equal(draft.steps[0].chars, 'The user is asking about elements that matter here'.replace(/\s+/g, '').length);
  assert.equal(draft.snapshot.stepCount, 1);
  assert.equal(draft.snapshot.thinking.active, true);
  assert.equal(draft.snapshot.thinking.chars, draft.steps[0].chars);
  assert.ok(draft.snapshot.revision >= 4);
  assert.equal(draft.snapshot.totalMs, 300);
});

test('events are deduped monotonically by (turn_id, stream_id, seq)', () => {
  const d0 = ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 });
  const a = ad.applyThinkingDelta(d0, 'first', { seq: 5, at: 1100 });
  assert.equal(a.accepted, true);
  const replay = ad.applyThinkingDelta(a.draft, 'first', { seq: 5, at: 1150 });
  assert.equal(replay.accepted, false);
  assert.equal(replay.reason, 'duplicate-seq');
  assert.equal(replay.draft, a.draft, 'rejected events return the same draft reference');
  const older = ad.applyAnswerDelta(a.draft, 'stale', { seq: 4, at: 1200 });
  assert.equal(older.accepted, false);
  assert.equal(older.reason, 'duplicate-seq');
  const fresh = ad.applyAnswerDelta(a.draft, 'answer', { seq: 6, at: 1300 });
  assert.equal(fresh.accepted, true);
  assert.equal(fresh.draft.steps.length, 2);

  const otherTurn = ad.applyThinkingDelta(a.draft, 'x', { seq: 7, turnId: 't2' });
  assert.equal(otherTurn.accepted, false);
  assert.equal(otherTurn.reason, 'stale-turn');
  const otherStream = ad.applyThinkingDelta(a.draft, 'x', { seq: 7, streamId: 's2' });
  assert.equal(otherStream.accepted, false);
  assert.equal(otherStream.reason, 'stale-stream');
});

test('snapshot events replace state without appending transcript entries', () => {
  let r = ad.applyThinkingDelta(
    ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 }),
    'plan the edit',
    { seq: 1, at: 1100 }
  );
  r = ad.finalizeDraft(r.draft, { seq: 2, at: 2000 });
  const before = r.draft.steps.length;
  r = ad.applySnapshot(r.draft, { seq: 3, at: 2100, status: 'thinking', phase: 'Thinking' });
  assert.equal(r.accepted, true);
  assert.equal(r.draft.steps.length, before);
  assert.equal(r.draft.snapshot.status, 'thinking');
  assert.equal(r.draft.snapshot.phase, 'Thinking');
});

test('confirmed facts suppress confirm-only and near-duplicate thinking', () => {
  const draft = ad.createActiveDraft({
    turnId: 't1',
    streamId: 's1',
    startedAt: 1000,
    confirmed_facts: ['refactor the login module'],
  });
  const confirmOnly = ad.applyThinkingDelta(
    draft,
    'The user is asking about refactoring the login module',
    { seq: 1, at: 1100 }
  );
  assert.equal(confirmOnly.accepted, true);
  assert.equal(ad.visibleSteps(confirmOnly.draft).length, 0);
  assert.equal(confirmOnly.draft.snapshot.stepCount, 0);
  assert.equal(confirmOnly.draft.stages.length, 0);
  assert.equal(confirmOnly.draft.suppressed_thinking, 1);

  // 同一段思考继续吐出实质规划后应恢复可见（不把后续内容一起丢掉）
  const real = ad.applyThinkingDelta(confirmOnly.draft, ' In addition inspect authService exports', {
    seq: 2,
    at: 1200,
  });
  const visible = ad.visibleSteps(real.draft);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].type, 'Thinking');
  assert.equal(real.draft.snapshot.stepCount, 1);
  assert.equal(real.draft.suppressed_thinking, 1);
});

test('a thinking step similar to a previous one is discarded after a tool cut', () => {
  let r = ad.applyThinkingDelta(
    ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 }),
    '检查配置读取逻辑',
    { seq: 1, at: 1100 }
  );
  r = ad.applyToolStart(r.draft, { toolCallId: 'tool-1', name: 'Read', input: { file_path: 'a.js' } }, { seq: 2, at: 1200 });
  assert.equal(r.draft.steps.length, 2);
  // duplicate start for the same tool id updates in place
  r = ad.applyToolStart(r.draft, { toolCallId: 'tool-1', name: 'Read', input: { file_path: 'a.js' } }, { seq: 3, at: 1250 });
  assert.equal(r.draft.steps.length, 2);
  r = ad.applyToolResult(r.draft, { toolCallId: 'tool-1', success: true, elapsedMs: 200 }, { seq: 4, at: 1400 });
  const tool = r.draft.steps[1];
  assert.equal(tool.running, false);
  assert.equal(tool.status, 'done');
  assert.equal(tool.durationMs, 200);

  r = ad.applyThinkingDelta(r.draft, '检查配置 读取逻辑。', { seq: 5, at: 1500 });
  assert.equal(ad.visibleSteps(r.draft).length, 2);
  assert.equal(r.draft.snapshot.stepCount, 2);
  assert.equal(r.draft.suppressed_thinking, 1);
});

test('aggregate stages group by type in order and sum durations', () => {
  const stages = ad.aggregateStages([
    { type: 'Thinking', durationMs: 100, running: false, status: 'done' },
    { type: 'Clarifying', durationMs: 50, running: false, status: 'done' },
    { type: 'Thinking', durationMs: 150, running: true, status: 'running' },
    { type: 'Tool', durationMs: 300, running: false, status: 'done' },
    { type: 'Tool', durationMs: 100, running: false, status: 'error' },
    { type: 'Answering', durationMs: 200, running: false, status: 'done' },
  ]);
  assert.deepEqual(stages.map((s) => s.type), ['Clarifying', 'Thinking', 'Tool', 'Answering']);
  const thinking = stages.find((s) => s.type === 'Thinking');
  assert.equal(thinking.count, 2);
  assert.equal(thinking.durationMs, 250);
  assert.equal(thinking.running, true);
  assert.equal(stages.find((s) => s.type === 'Tool').durationMs, 400);
});

test('_rendered tracks mounted row keys so existing rows update in place', () => {
  const d0 = ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 });
  assert.ok(d0._rendered);
  assert.equal(d0._rendered.rowKeys.length, 0);

  let r = ad.applyThinkingDelta(d0, 'The user is asking about ', { seq: 1, at: 1100 });
  let rd = r.draft._rendered;
  assert.deepEqual(rd.rowKeys, ['step:1']);
  assert.deepEqual(rd.addedRowKeys, ['step:1']);
  assert.deepEqual(rd.updatedRowKeys, []);
  assert.equal(rd.rows['step:1'].inPlace, false);
  assert.equal(rd.rows['step:1'].mountedAt, 1100);
  assert.equal(rd.rows['step:1'].revision, 1);
  const mountedAt = rd.rows['step:1'].mountedAt;

  // second delta stretches the same step: same row key, no new mount
  r = ad.applyThinkingDelta(r.draft, 'elements that ', { seq: 2, at: 1200 });
  rd = r.draft._rendered;
  assert.deepEqual(rd.rowKeys, ['step:1']);
  assert.deepEqual(rd.addedRowKeys, []);
  assert.deepEqual(rd.updatedRowKeys, ['step:1']);
  assert.equal(rd.rows['step:1'].inPlace, true);
  assert.equal(rd.rows['step:1'].mountedAt, mountedAt);
  assert.equal(rd.rows['step:1'].revision, 2);
  assert.equal(ad.renderedRows(r.draft).length, 1);

  // a new logical step (tool) is the only thing that adds a row
  r = ad.applyToolStart(
    r.draft,
    { toolCallId: 'tool-1', name: 'Read', input: { file_path: 'a.js' } },
    { seq: 3, at: 1300 }
  );
  rd = r.draft._rendered;
  assert.deepEqual(rd.rowKeys, ['step:1', 'step:2']);
  assert.deepEqual(rd.addedRowKeys, ['step:2']);
  assert.deepEqual(rd.updatedRowKeys, ['step:1']);

  // deduped events leave the render ledger untouched
  const replay = ad.applyThinkingDelta(r.draft, 'elements that ', { seq: 2, at: 1400 });
  assert.equal(replay.accepted, false);
  assert.equal(replay.draft._rendered.revision, rd.revision);
});

test('suppressed thinking stays out of the render ledger until it becomes real content', () => {
  const draft = ad.createActiveDraft({
    turnId: 't1',
    streamId: 's1',
    startedAt: 1000,
    confirmed_facts: ['refactor the login module'],
  });
  let r = ad.applyThinkingDelta(draft, 'The user is asking about refactoring the login module', {
    seq: 1,
    at: 1100,
  });
  assert.equal(r.draft._rendered.rowKeys.length, 0);
  assert.equal(ad.renderedRows(r.draft).length, 0);
  r = ad.applyThinkingDelta(r.draft, ' In addition inspect authService exports', { seq: 2, at: 1200 });
  assert.deepEqual(r.draft._rendered.rowKeys, ['step:1']);
  assert.deepEqual(r.draft._rendered.addedRowKeys, ['step:1']);
});

test('TuiState keeps completed turns in items and the in-flight turn only in activeDraft', () => {
  let state = ad.createTuiState();
  assert.deepEqual(state.items, []);
  state = ad.beginTurn(state, { turnId: 't1', streamId: 's1', startedAt: 1000 });
  assert.equal(state.items.length, 0);
  assert.ok(state.activeDraft);
  let r = ad.applyThinkingDelta(state.activeDraft, 'step one', { seq: 1, at: 1100 });
  r = ad.applyAnswerDelta(r.draft, 'final answer', { seq: 2, at: 1600 });
  r = ad.finalizeDraft(r.draft, { seq: 3, at: 2000 });
  state = { ...state, activeDraft: r.draft };
  assert.equal(state.items.length, 0);
  assert.equal(state.activeDraft.snapshot.status, 'done');
  assert.equal(state.activeDraft.snapshot.stepCount, 2);

  const committed = ad.commitActiveDraft(state, { endedAt: 2000 });
  assert.equal(committed.activeDraft, null);
  assert.equal(committed.items.length, 1);
  const item = committed.items[0];
  assert.equal(item.turn_id, 't1');
  assert.equal(item.status, 'done');
  assert.equal(item.steps.length, 2);
  assert.equal(item.snapshot.status, 'done');
  assert.equal(item.stages.length, 2);
});

test('repeated "The user is asking" deltas stay in one thinking step and one render row', () => {
  let r = ad.applyThinkingDelta(
    ad.createActiveDraft({ turnId: 't1', streamId: 's1', startedAt: 1000 }),
    'The user is asking about ',
    { seq: 1, at: 1200 }
  );
  r = ad.applyThinkingDelta(r.draft, 'elements that matter. ', { seq: 2, at: 1800 });
  r = ad.applyThinkingDelta(r.draft, 'The user is asking about elements that matter.', { seq: 3, at: 2400 });
  const d = r.draft;
  assert.equal(d.steps.length, 1);
  assert.equal(d.steps[0].type, 'Thinking');
  assert.equal(d.snapshot.stepCount, 1);
  assert.equal(d.snapshot.thinking.startedAt, 1200);
  assert.equal(d.snapshot.thinking.durationMs, 1200); // 1200 → 2400 的首末跨度，不是逐 delta 累加
  assert.deepEqual(d._rendered.rowKeys, ['step:1']);
  assert.deepEqual(d._rendered.addedRowKeys, []);
  assert.equal(ad.visibleSteps(d).length, 1);
});

test('confirmed intent blocks Clarifying stages and repeated confirmation thinking', () => {
  const ps = require('../../core/runtime/node/backend/src/../services/agentPlanState');
  const planState = ps.createPlanState({ userMessage: '帮我修复 src/a.js 中的解析 bug', at: 1000 });
  assert.equal(planState.current_stage, 'THINKING');
  assert.ok(planState.confirmed_facts.length > 0);

  let r = ad.applyThinkingDelta(
    ad.createActiveDraft({
      turnId: 't1',
      streamId: 's1',
      startedAt: 1000,
      confirmed_facts: planState.confirmed_facts,
      plan_state: planState,
    }),
    '请问你想修复哪个文件？',
    { seq: 1, at: 1100 }
  );
  assert.equal(ad.visibleSteps(r.draft).length, 0);
  assert.equal(r.draft.snapshot.stepCount, 0);
  assert.equal(r.draft.suppressed_thinking, 1);
  assert.equal(r.draft.steps.some((s) => s.type === 'Clarifying'), false);

  r = ad.applyThinkingDelta(r.draft, '定位 tokenizer 入口函数', { seq: 2, at: 1500 });
  r = ad.applyAnswerDelta(r.draft, '修复方式是 ', { seq: 3, at: 2000 });
  r = ad.applyAnswerDelta(r.draft, '在 tokenizer 中补全边界判断。', { seq: 4, at: 2400 });
  const visible = ad.visibleSteps(r.draft);
  assert.deepEqual(visible.map((s) => s.type), ['Thinking', 'Answering']);
  assert.equal(r.draft.snapshot.stepCount, 2);
  // 回答细节展开成多个 delta 仍只算一个回答步骤，不计入思考步骤数。
  assert.equal(r.draft.snapshot.thinkingStepCount, 1);
  assert.equal(r.draft.stages.find((s) => s.type === 'Answering').count, 1);
  assert.equal(r.draft.steps.some((s) => s.type === 'Clarifying'), false);
});
