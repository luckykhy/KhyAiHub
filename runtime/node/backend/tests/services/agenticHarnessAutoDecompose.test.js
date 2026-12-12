'use strict';

/**
 * agenticHarnessAutoDecompose.test.js — 自动拆解主路径回归锁（T-A1）。
 *
 * 断点（2026-12-03 实测）：agenticHarnessService.js:1648 的 `decompose(...)` 返回
 * Promise，未 await 时 `plan.shouldDecompose` / `plan.subtasks` 恒 undefined，唯一
 * 机器拆解路径恒 return null。本文件用 async 替身把这条路径钉死：
 *
 *   1. 异步 decompose 返回合法 plan → 返回面非 null（修复前必红：当场是 Promise）；
 *   2. 异步 decompose 返回 no_pattern → null，且不发起编排（不空跑）；
 *   3. 门 KHY_AUTO_DECOMPOSE=0 → decompose 一次都不调用（回退开关仍有效）。
 */

jest.mock('../../src/services/toolUseLoop', () => ({
  runToolUseLoop: jest.fn(),
  _isComplexTask: jest.fn(() => ({ isComplex: true, reason: 'mocked complex' })),
  _shouldAutoDecompose: jest.fn(() => true),
}));

const mockDecompose = jest.fn();
jest.mock('../../src/services/taskDecomposer', () => ({
  decompose: (...args) => mockDecompose(...args),
  mergeResults: jest.fn(() => 'MERGED-OUTPUT'),
}));

jest.mock('../../src/services/domain/state/orchestrator/dependencyWaveScheduler', () => ({
  planWaves: jest.fn(() => null),
}));

const mockRunOrchestrated = jest.fn();
jest.mock('../../src/tools/AgentTool', () => ({
  _runOrchestrated: (...args) => mockRunOrchestrated(...args),
}));

const { _internals } = require('../../src/services/agenticHarnessService');

const PLAN = {
  shouldDecompose: true,
  reason: 'mocked_plan',
  subtasks: [
    { role: 'explore', prompt: '子任务一', originIndex: 0, dependencies: [] },
    { role: 'implement', prompt: '子任务二', originIndex: 1, dependencies: [1] },
  ],
};

describe('agenticHarness 自动拆解主路径（async decompose 必须被 await）', () => {
  const originalAutoDecompose = process.env.KHY_AUTO_DECOMPOSE;

  beforeEach(() => {
    process.env.KHY_AUTO_DECOMPOSE = '1';
    mockDecompose.mockReset();
    mockRunOrchestrated.mockReset();
  });

  afterAll(() => {
    if (originalAutoDecompose === undefined) {
      delete process.env.KHY_AUTO_DECOMPOSE;
    } else {
      process.env.KHY_AUTO_DECOMPOSE = originalAutoDecompose;
    }
  });

  test('异步 decompose 返回合法 plan → 返回面非 null（未 await 时恒 null）', async () => {
    mockDecompose.mockResolvedValue(PLAN);
    mockRunOrchestrated.mockResolvedValue({
      subtaskResults: [
        { name: 'subtask-1', result: { success: true, filesModified: [] } },
        { name: 'subtask-2', result: { success: true, filesModified: [] } },
      ],
      subtaskCount: 2,
      successCount: 2,
      failCount: 0,
    });

    const face = await _internals._tryAutoDecompose('把仓库拆成两个独立模块', { onEvent: () => {} });

    expect(face).not.toBeNull();
    expect(face.decomposed).toBe(true);
    expect(face.finalResponse).toBe('MERGED-OUTPUT');
    expect(face.subtaskResults).toHaveLength(2);
    expect(mockRunOrchestrated).toHaveBeenCalledTimes(1);
  });

  test('异步 decompose 返回 no_pattern → null 且不发起编排', async () => {
    mockDecompose.mockResolvedValue({ shouldDecompose: false, subtasks: [], reason: 'no_pattern' });

    const face = await _internals._tryAutoDecompose('把仓库拆成两个独立模块', { onEvent: () => {} });

    expect(face).toBeNull();
    expect(mockRunOrchestrated).not.toHaveBeenCalled();
  });

  test('门 KHY_AUTO_DECOMPOSE=0 → decompose 一次都不调用（回退开关）', async () => {
    process.env.KHY_AUTO_DECOMPOSE = '0';

    const face = await _internals._tryAutoDecompose('把仓库拆成两个独立模块', { onEvent: () => {} });

    expect(face).toBeNull();
    expect(mockDecompose).not.toHaveBeenCalled();
    expect(mockRunOrchestrated).not.toHaveBeenCalled();
  });
});
