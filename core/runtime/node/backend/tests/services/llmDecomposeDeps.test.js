'use strict';

/**
 * llmDecomposeDeps.test.js — LLM 语义拆解的依赖注入与首个回归锁（T-D1）。
 *
 * 锁：
 *   1. decompose(message, complexResult, {callModel}) 的 llm_semantic 路径（含 2 子任务下限）；
 *   2. 门 KHY_LLM_DECOMPOSE 未设 → 不调用模型，回落 no_pattern；
 *   3. harness 把 chat 包成 callModel 传入（_isFollowUp=true），且 chat 未注入时 deps=null。
 */

jest.mock('../../src/services/toolUseLoop', () => ({
  runToolUseLoop: jest.fn(),
  _isComplexTask: jest.fn(() => ({ isComplex: true, reason: 'mocked complex', score: 6 })),
  _shouldAutoDecompose: jest.fn(() => true),
}));

jest.mock('../../src/services/domain/state/orchestrator/dependencyWaveScheduler', () => ({
  planWaves: jest.fn(() => null),
}));

jest.mock('../../src/tools/AgentTool', () => ({
  _runOrchestrated: jest.fn(async () => ({
    subtaskResults: [
      { name: 'subtask-1', result: { success: true, filesModified: [] } },
      { name: 'subtask-2', result: { success: true, filesModified: [] } },
    ],
    subtaskCount: 2,
    successCount: 2,
    failCount: 0,
  })),
}));

jest.mock('../../src/tools/_taskStore', () => ({ add: jest.fn(), update: jest.fn() }));

const { decompose } = require('../../src/services/taskDecomposer');
const { _internals } = require('../../src/services/agenticHarnessService');

const MSG = '请把这次重构梳理清楚，让整体结构更清晰';

const LLM_REPLY = JSON.stringify([
  { title: 'A', description: '先梳理现状', role: 'explore', dependencies: [] },
  { title: 'B', description: '再落地改动', role: 'implement', dependencies: [] },
]);

describe('LLM 语义拆解依赖注入（T-D1）', () => {
  const originalLlm = process.env.KHY_LLM_DECOMPOSE;
  const originalAuto = process.env.KHY_AUTO_DECOMPOSE;
  const originalBoard = process.env.KHY_TASK_STRUCT_BOARD;

  afterAll(() => {
    if (originalLlm === undefined) delete process.env.KHY_LLM_DECOMPOSE; else process.env.KHY_LLM_DECOMPOSE = originalLlm;
    if (originalAuto === undefined) delete process.env.KHY_AUTO_DECOMPOSE; else process.env.KHY_AUTO_DECOMPOSE = originalAuto;
    if (originalBoard === undefined) delete process.env.KHY_TASK_STRUCT_BOARD; else process.env.KHY_TASK_STRUCT_BOARD = originalBoard;
  });

  test('callModel 返回合法子任务 → llm_semantic；返回 [] → no_pattern', async () => {
    process.env.KHY_LLM_DECOMPOSE = 'true';
    const okModel = jest.fn(async () => ({ reply: LLM_REPLY }));
    const plan = await decompose(`${MSG}-A`, { score: 6 }, { callModel: okModel });
    expect(plan.shouldDecompose).toBe(true);
    expect(plan.reason).toBe('llm_semantic');
    expect(plan.subtasks).toHaveLength(2);

    const emptyModel = jest.fn(async () => ({ reply: '[]' }));
    const empty = await decompose(`${MSG}-B`, { score: 6 }, { callModel: emptyModel });
    expect(empty.shouldDecompose).toBe(false);
    expect(empty.reason).toBe('no_pattern');
  });

  test('门 KHY_LLM_DECOMPOSE 未设 → 不调用模型', async () => {
    delete process.env.KHY_LLM_DECOMPOSE;
    const model = jest.fn(async () => ({ reply: LLM_REPLY }));
    const plan = await decompose(`${MSG}-C`, { score: 6 }, { callModel: model });
    expect(plan.shouldDecompose).toBe(false);
    expect(model).not.toHaveBeenCalled();
  });

  test('harness 把 chat 包成 callModel（_isFollowUp=true）传入 decompose', async () => {
    process.env.KHY_LLM_DECOMPOSE = 'true';
    process.env.KHY_AUTO_DECOMPOSE = '1';
    process.env.KHY_TASK_STRUCT_BOARD = '0';

    const chat = jest.fn(async () => ({ reply: LLM_REPLY }));
    const face = await _internals._tryAutoDecompose(`${MSG}-D`, {
      onEvent: () => {},
      chatOpts: { preferredAdapter: 'mock' },
      chat,
    });

    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][1]).toMatchObject({ preferredAdapter: 'mock', _isFollowUp: true });
    expect(face).not.toBeNull();
    expect(face.decomposePlan.reason).toBe('llm_semantic');
  });

  test('未注入 chat → deps 为空，走 no_pattern（不影响确定性策略）', async () => {
    process.env.KHY_LLM_DECOMPOSE = 'true';
    process.env.KHY_AUTO_DECOMPOSE = '1';
    const face = await _internals._tryAutoDecompose(`${MSG}-E`, { onEvent: () => {} });
    expect(face).toBeNull();
  });
});
