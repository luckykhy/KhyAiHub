'use strict';

const test = require('node:test');
const assert = require('node:assert');

const plan = require('./agentPlanState');

test('inferConfirmedFacts marks explicit instructions confirmed and leaves questions open', () => {
  const confirmed = plan.inferConfirmedFacts('帮我修复 src/a.js 里的语法错误');
  assert.equal(confirmed.length, 1);
  const state = plan.createPlanState({ userMessage: '帮我修复 src/a.js 里的语法错误', at: 1000 });
  assert.equal(state.current_stage, plan.STAGES.THINK);
  assert.equal(state.confirmed_facts.length, 1);

  const open = plan.createPlanState({ userMessage: '你好', at: 1000 });
  assert.deepEqual(open.confirmed_facts, []);
  assert.equal(open.current_stage, plan.STAGES.CLARIFY);
});

test('confirmed facts block re-entering Clarify and stage transitions are recorded once', () => {
  let state = plan.createPlanState({ confirmed_facts: ['refactor login'], at: 1000 });
  assert.equal(plan.canEnterStage(state, plan.STAGES.CLARIFY), false);
  const back = plan.transitionStage(state, plan.STAGES.CLARIFY, { at: 1100 });
  assert.equal(back.accepted, false);
  assert.equal(back.reason, 'intent-already-confirmed');
  assert.equal(back.state, state);

  const toAnswer = plan.transitionStage(state, plan.STAGES.ANSWER, { at: 1200, reason: 'facts ready' });
  assert.equal(toAnswer.accepted, true);
  assert.equal(toAnswer.state.current_stage, plan.STAGES.ANSWER);
  assert.equal(toAnswer.state.stage_transitions.length, 1);
  assert.deepEqual(
    { from: toAnswer.state.stage_transitions[0].from, to: toAnswer.state.stage_transitions[0].to },
    { from: plan.STAGES.THINK, to: plan.STAGES.ANSWER }
  );
  const same = plan.transitionStage(toAnswer.state, plan.STAGES.ANSWER, { at: 1300 });
  assert.equal(same.accepted, true);
  assert.equal(same.reason, 'same-stage');
  assert.equal(same.state.stage_transitions.length, 1);
});

test('shouldSuppressThinking drops confirm-only and near-duplicate text', () => {
  const state = plan.createPlanState({ confirmed_facts: ['refactor the login module'], at: 1000 });
  assert.equal(plan.shouldSuppressThinking(state, '好的，用户已明确要重构登录模块').reason, 'confirm-only');
  assert.equal(
    plan.shouldSuppressThinking(state, 'refactor the login modules').reason,
    'similar-to-confirmed-fact'
  );
  assert.equal(plan.shouldSuppressThinking(state, 'Inspect authService exports').suppress, false);

  const accepted = plan.acceptThinking(state, 'Inspect authService exports');
  assert.equal(accepted.suppressed, false);
  const dup = plan.acceptThinking(accepted.state, 'Inspect authService exports');
  assert.equal(dup.suppressed, true);
  assert.equal(dup.reason, 'similar-to-previous-thinking');
  assert.equal(dup.state.suppressed_count, 1);
  assert.equal(dup.state.seen_thinking.length, 1);
});

test('streaming prefixes below 85% of the previous thinking are not dropped', () => {
  const seen = 'a'.repeat(100);
  let res = plan.acceptThinking(plan.createPlanState({ confirmed_facts: [], at: 1000 }), seen);
  const prefix84 = plan.acceptThinking(res.state, 'a'.repeat(84));
  assert.equal(prefix84.suppressed, false, '84% prefix is still streaming, keep it');
  const prefix95 = plan.acceptThinking(res.state, 'a'.repeat(95));
  assert.equal(prefix95.suppressed, true);
  assert.equal(prefix95.reason, 'similar-to-previous-thinking');
});

test('filterPlanningOutput removes duplicate confirmation lines and buildPlanStateDirective injects rules', () => {
  const state = plan.createPlanState({ confirmed_facts: ['fix the parser bug'], at: 1000 });
  const out = plan.filterPlanningOutput(
    state,
    ['好的，用户已明确要修复解析器问题', 'Locate parser entry points', 'Locate parser entry points!', 'Patch tokenizer'].join('\n')
  );
  const kept = out.text.split('\n').filter(Boolean);
  assert.deepEqual(kept, ['Locate parser entry points', 'Patch tokenizer']);
  assert.equal(out.state.suppressed_count, 2);

  const directive = plan.buildPlanStateDirective(state);
  assert.match(directive, /阶段化规划 \(PlanState\)/);
  assert.match(directive, /Clarify -> Think\/Plan -> Answer/);
  assert.match(directive, /CLARIFYING/);
  assert.match(directive, /禁止再次进入 CLARIFYING/);
  assert.match(directive, /depends_on/);
  assert.match(directive, /不计入思考步骤数/);
  assert.equal(plan.classifyStage('先澄清问题'), plan.STAGES.CLARIFY);
  assert.equal(plan.classifyStage('最终回答如下'), plan.STAGES.ANSWER);
  assert.equal(plan.classifyStage('分析依赖'), plan.STAGES.THINK);
});

test('addConfirmedFact dedupes similar facts and advances Clarify to Think', () => {
  let state = plan.createPlanState({ userMessage: '你好', at: 1000 });
  assert.equal(state.current_stage, plan.STAGES.CLARIFY);
  state = plan.addConfirmedFact(state, '把表格导出为 csv');
  assert.equal(state.current_stage, plan.STAGES.THINK);
  assert.equal(state.confirmed_facts.length, 1);
  const dup = plan.addConfirmedFact(state, '把表格导出为 CSV！');
  assert.equal(dup.confirmed_facts.length, 1);
});

test('PlanState stages use CLARIFYING/THINKING/ANSWERING and facts force exit from CLARIFYING', () => {
  assert.equal(plan.STAGES.CLARIFYING, 'CLARIFYING');
  assert.equal(plan.STAGES.THINKING, 'THINKING');
  assert.equal(plan.STAGES.ANSWERING, 'ANSWERING');
  assert.equal(plan.normalizeStage('Clarify'), 'CLARIFYING');

  const forced = plan.createPlanState({ confirmed_facts: ['fix bug'], stage: 'CLARIFYING', at: 1000 });
  assert.equal(forced.current_stage, 'THINKING');
  assert.equal(plan.canEnterStage(forced, 'CLARIFYING'), false);

  const open = plan.createPlanState({ userMessage: '你好', at: 1000 });
  assert.equal(open.current_stage, 'CLARIFYING');
  const added = plan.addConfirmedFact(open, '导出 CSV', { at: 1100 });
  assert.equal(added.current_stage, 'THINKING');
  assert.equal(added.stage_transitions.length, 1);
  assert.deepEqual(
    { from: added.stage_transitions[0].from, to: added.stage_transitions[0].to },
    { from: 'CLARIFYING', to: 'THINKING' }
  );
  assert.equal(plan.transitionStage(added, 'CLARIFYING', { at: 1200 }).reason, 'intent-already-confirmed');

  const answering = plan.advanceAfterClarify(added, { answer: true, at: 1300 });
  assert.equal(answering.accepted, true);
  assert.equal(answering.state.current_stage, 'ANSWERING');
  assert.equal(plan.transitionStage(answering.state, 'THINKING', { at: 1400 }).reason, 'stage-regression');
  const direct = plan.advanceAfterClarify(open, { fact: '生成报表', at: 1500 });
  assert.equal(direct.state.current_stage, 'THINKING');
  assert.equal(direct.state.confirmed_facts.length, 1);
});

test('clarify-after-confirmed thinking is suppressed once facts exist', () => {
  const state = plan.createPlanState({ confirmed_facts: ['修复解析器 bug'], at: 1000 });
  assert.equal(plan.shouldSuppressThinking(state, '请问你想修复哪个文件？').reason, 'clarify-after-confirmed');
  assert.equal(plan.shouldSuppressThinking(state, '我需要先澄清一下需求').reason, 'clarify-after-confirmed');
  const accepted = plan.acceptThinking(state, '定位 parser 入口函数');
  assert.equal(accepted.suppressed, false);
  const dup = plan.acceptThinking(accepted.state, '定位 parser 入口函数。');
  assert.equal(dup.suppressed, true);
  assert.equal(dup.reason, 'similar-to-previous-thinking');
  // 无 facts 时允许一次澄清，且不会误杀后续不同内容
  const open = plan.createPlanState({ userMessage: '你好', at: 1000 });
  const first = plan.acceptThinking(open, '请问你想做什么？');
  assert.equal(first.suppressed, false);
  assert.equal(plan.canEnterStage(first.state, 'CLARIFYING'), true);
});

test('execution plan is parsed into a stage DAG with depends_on and parallel groups', () => {
  const text = [
    '<execution_plan>',
    '1. [CLARIFYING] 明确导出格式',
    '2. [THINKING] 读取表格解析器 ← depends_on: 1',
    '3. [THINKING] 检查列映射 ← parallel_group: A',
    '4. [THINKING] 检查编码 ← parallel_group: A',
    '5. [ANSWERING] 汇总结论',
    '</execution_plan>',
  ].join('\n');
  const parsed = plan.parsePlanLines(text);
  assert.equal(parsed.length, 5);
  assert.equal(parsed[0].stage, 'CLARIFYING');
  assert.deepEqual(parsed[1].depends_on, [1]);
  const dag = plan.buildPlanDag(parsed);
  const byId = new Map(dag.steps.map((s) => [s.id, s]));
  assert.deepEqual(byId.get(2).depends_on, [1]);
  assert.deepEqual(byId.get(3).depends_on, [1]);
  assert.deepEqual(byId.get(4).depends_on, [1], 'parallel siblings share prerequisites, not each other');
  assert.deepEqual(byId.get(5).depends_on, [2, 3, 4]);
  assert.ok(dag.edges.some((e) => e.from === 1 && e.to === 2));
  assert.ok(dag.edges.some((e) => e.from === 4 && e.to === 5));

  // 意图已确认：CLARIFYING 步骤被丢弃，依赖改接后仍可执行
  const confirmedState = plan.createPlanState({ confirmed_facts: ['导出格式为 CSV'], at: 1000 });
  const planned = plan.ingestExecutionPlan(confirmedState, text);
  assert.equal(planned.plan_steps.length, 4);
  assert.equal(planned.plan_steps.some((s) => s.stage === 'CLARIFYING'), false);
  assert.equal(planned.current_stage, 'THINKING');
  const step2 = planned.plan_steps.find((s) => s.id === 2);
  assert.deepEqual(step2.depends_on, []);
  const ready = plan.readyPlanSteps(planned);
  assert.ok(ready.some((s) => s.id === 2));
  assert.equal(plan.completePlanStep(planned, 5).accepted, false);
  const done2 = plan.completePlanStep(planned, 2, { at: 2000 });
  assert.equal(done2.accepted, true);
  assert.equal(done2.state.plan_steps.find((s) => s.id === 2).status, 'done');
});

test('countThinkingSteps ignores answer detail and duplicate thinking', () => {
  assert.equal(
    plan.countThinkingSteps([
      { type: 'Clarifying', title: '明确需求' },
      { type: 'Thinking', title: 'Locate parser entry points' },
      { type: 'Thinking', title: 'Locate parser entry points!' },
      { type: 'Answering', title: '最终回答细节 1' },
      { type: 'Answering', title: '最终回答细节 2' },
      { type: 'Tool', title: 'Read a.js' },
    ]),
    2
  );
});

test('all planning prompt paths inject the PlanState stage/DAG directive', () => {
  const tc = require('./taskComplexity');
  const bug = '帮我修复 src/a.js 中的解析 bug';
  const fromComplexity = tc.injectPlanningPrompt(bug, { userMessage: bug, autoDecompose: false });
  assert.match(fromComplexity, /阶段化规划 \(PlanState\)/);
  assert.match(fromComplexity, /当前阶段: THINKING/);
  assert.match(fromComplexity, /depends_on/);
  assert.match(fromComplexity, /CLARIFYING -> THINKING\/PLAN -> ANSWERING/);
  assert.match(fromComplexity, /不计入思考步骤数/);

  const helpers = require('./tool/toolUseLoopHelpers');
  const injected = helpers._injectPlanningPrompt(bug, {
    userMessage: bug,
    autoDecompose: false,
  });
  assert.match(injected, /阶段化规划 \(PlanState\)/);
  assert.match(injected, /当前阶段: THINKING/);
  assert.match(injected, /depends_on/);
  assert.match(injected, /clarification is complete, advance directly to THINKING or ANSWERING/);
});
