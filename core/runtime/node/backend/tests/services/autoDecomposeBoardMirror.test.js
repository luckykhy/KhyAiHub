'use strict';

/**
 * autoDecomposeBoardMirror.test.js — 拆解结果登记/回填会话板（T-A2）。
 *
 * 契约（任务书面 C）：
 *   1. 门开（KHY_TASK_STRUCT_BOARD 未设）→ 每个 subtask 一条 _taskStore.add，
 *      blockedBy 来自 plan.dependencies（1-based → 同批 ID）；
 *   2. 单波与多波两条组装分支都要回填：success → completed、失败/跳过 → error；
 *   3. 门关（=0/false）→ 一次 add 都不发生；
 *   4. 系统写入不得混进 toolCallLog（收尾门只看本轮工具日志，混进去会误判「本轮有任务板活动」）。
 */

jest.mock('../../src/services/toolUseLoop', () => ({
  runToolUseLoop: jest.fn(),
  _isComplexTask: jest.fn(() => ({ isComplex: true, reason: 'mocked complex' })),
  _shouldAutoDecompose: jest.fn(() => true),
}));

jest.mock('../../src/services/taskDecomposer', () => ({
  decompose: jest.fn(async () => ({
    shouldDecompose: true,
    reason: 'mocked_plan',
    subtasks: [
      { role: 'explore', prompt: '先看清现状', originIndex: 0, dependencies: [] },
      { role: 'implement', prompt: '再改代码', originIndex: 1, dependencies: [1] },
    ],
  })),
  mergeResults: jest.fn(() => 'MERGED-OUTPUT'),
}));

const mockPlanWaves = jest.fn(() => null);
jest.mock('../../src/services/domain/state/orchestrator/dependencyWaveScheduler', () => ({
  planWaves: (...args) => mockPlanWaves(...args),
  partitionWaveBySurvivors: (_idx, _edges, failed) => {
    const toRun = [];
    const toSkip = [];
    for (const g of _idx) {
      // Sequential-chain semantics: any earlier failed index poisons downstream.
      let blocked = failed.has(g);
      if (!blocked) {
        for (const f of failed) {
          if (f < g) {
            blocked = true;
            break;
          }
        }
      }
      (blocked ? toSkip : toRun).push(g);
    }
    return { toRun, toSkip };
  },
  buildPredecessorContext: () => '',
  injectPredecessorContext: (prompt) => prompt,
}));

const mockRunOrchestrated = jest.fn();
jest.mock('../../src/tools/AgentTool', () => ({
  _runOrchestrated: (...args) => mockRunOrchestrated(...args),
}));

const mockStoreAdd = jest.fn();
const mockStoreUpdate = jest.fn();
jest.mock('../../src/tools/_taskStore', () => ({
  add: (...args) => mockStoreAdd(...args),
  update: (...args) => mockStoreUpdate(...args),
}));

const { _internals } = require('../../src/services/agenticHarnessService');

function okWaveResult() {
  return {
    subtaskResults: [
      { name: 'subtask-1', result: { success: true, filesModified: [] } },
      { name: 'subtask-2', result: { success: true, filesModified: [] } },
    ],
    subtaskCount: 2,
    successCount: 2,
    failCount: 0,
  };
}

describe('自动拆解 → 会话任务板镜像（T-A2）', () => {
  const originalBoard = process.env.KHY_TASK_STRUCT_BOARD;
  const originalAuto = process.env.KHY_AUTO_DECOMPOSE;
  const originalLedger = process.env.KHY_TASK_LEDGER_FILE;

  beforeEach(() => {
    delete process.env.KHY_TASK_STRUCT_BOARD;
    process.env.KHY_AUTO_DECOMPOSE = '1';
    // 台账测试接缝：写到临时目录，不污染仓内数据根。
    process.env.KHY_TASK_LEDGER_FILE = require('path').join(
      require('os').tmpdir(),
      `khy-ledger-test-${process.pid}.jsonl`
    );
    try {
      require('fs').unlinkSync(process.env.KHY_TASK_LEDGER_FILE);
    } catch {
      /* 首次运行时不存在 */
    }
    mockStoreAdd.mockReset();
    mockStoreUpdate.mockReset();
    mockRunOrchestrated.mockReset();
    mockPlanWaves.mockReset();
    mockPlanWaves.mockReturnValue(null);
  });

  afterAll(() => {
    if (originalLedger === undefined) {
      delete process.env.KHY_TASK_LEDGER_FILE;
    } else {
      process.env.KHY_TASK_LEDGER_FILE = originalLedger;
    }
    if (originalBoard === undefined) {
      delete process.env.KHY_TASK_STRUCT_BOARD;
    } else {
      process.env.KHY_TASK_STRUCT_BOARD = originalBoard;
    }
    if (originalAuto === undefined) {
      delete process.env.KHY_AUTO_DECOMPOSE;
    } else {
      process.env.KHY_AUTO_DECOMPOSE = originalAuto;
    }
  });

  test('单波：每个 subtask 一条 add，blockedBy 按 1-based 依赖映射；全部成功回填 completed', async () => {
    mockRunOrchestrated.mockResolvedValue(okWaveResult());

    const face = await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });
    expect(face).not.toBeNull();

    expect(mockStoreAdd).toHaveBeenCalledTimes(2);
    const first = mockStoreAdd.mock.calls[0][0];
    const second = mockStoreAdd.mock.calls[1][0];
    expect(first.subject).toBe('先看清现状');
    expect(first.activeForm).toBe('执行子任务 1/2');
    expect(first.blockedBy).toEqual([]);
    expect(second.blockedBy).toEqual([first.id]);

    expect(mockStoreUpdate).toHaveBeenCalledTimes(2);
    expect(mockStoreUpdate.mock.calls[0][0]).toBe(first.id);
    expect(mockStoreUpdate.mock.calls[0][1]).toEqual({ status: 'completed' });
    expect(mockStoreUpdate.mock.calls[1][1]).toEqual({ status: 'completed' });

    // 系统写入不得混进 toolCallLog（本轮没有文件改动）。
    expect(face.toolCallLog).toEqual([]);
  });

  test('多波：两条组装分支汇流后统一回填（成功 completed / 失败 error）', async () => {
    mockPlanWaves.mockReturnValue({
      waves: [
        [{ role: 'explore', prompt: '先看清现状', originIndex: 0, dependencies: [] }],
        [{ role: 'implement', prompt: '再改代码', originIndex: 1, dependencies: [1] }],
      ],
      edges: [{ from: 1, to: 2 }],
      waveGlobalIndex: [[0], [1]],
    });
    mockRunOrchestrated
      .mockResolvedValueOnce({
        subtaskResults: [{ name: 'subtask-1', result: { success: true, filesModified: [] } }],
        subtaskCount: 1,
        successCount: 1,
        failCount: 0,
      })
      .mockResolvedValueOnce({
        subtaskResults: [{ name: 'subtask-1', result: { success: false, filesModified: [] } }],
        subtaskCount: 1,
        successCount: 0,
        failCount: 1,
      });

    const face = await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });
    expect(face).not.toBeNull();
    expect(face.errorType).toBe('subtask_failed');

    expect(mockStoreUpdate.mock.calls.map((c) => c[1])).toEqual([
      { status: 'completed' },
      { status: 'error' },
    ]);
  });

  test('依赖失败被跳过 → 跳过项也回填 error（不静默留 pending）', async () => {
    mockPlanWaves.mockReturnValue({
      waves: [
        [{ role: 'explore', prompt: '先看清现状', originIndex: 0, dependencies: [] }],
        [{ role: 'implement', prompt: '再改代码', originIndex: 1, dependencies: [1] }],
      ],
      edges: [{ from: 1, to: 2 }],
      waveGlobalIndex: [[0], [1]],
    });
    mockRunOrchestrated.mockResolvedValueOnce({
      subtaskResults: [{ name: 'subtask-1', result: { success: false, filesModified: [] } }],
      subtaskCount: 1,
      successCount: 0,
      failCount: 1,
    });

    await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });

    // 第二波整波跳过，不发起编排；对应的板任务仍拿到 error。
    expect(mockRunOrchestrated).toHaveBeenCalledTimes(1);
    const statuses = mockStoreUpdate.mock.calls.map((c) => c[1].status);
    expect(statuses).toEqual(['error', 'error']);
  });

  test('门 KHY_TASK_STRUCT_BOARD=0 → 不写板（拆解照常执行）', async () => {
    process.env.KHY_TASK_STRUCT_BOARD = '0';
    mockRunOrchestrated.mockResolvedValue(okWaveResult());

    const face = await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });

    expect(face).not.toBeNull();
    expect(mockStoreAdd).not.toHaveBeenCalled();
    expect(mockStoreUpdate).not.toHaveBeenCalled();
  });

  test('台账：门开时写一行事件（时间/计数/门态，不含任务字段值）', async () => {
    mockRunOrchestrated.mockResolvedValue(okWaveResult());
    await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });

    const fs = require('fs');
    const file = process.env.KHY_TASK_LEDGER_FILE;
    expect(fs.existsSync(file)).toBe(true);
    const line = JSON.parse(fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).pop());
    expect(line.subtasks).toBe(2);
    expect(line.waves).toBe(1);
    expect(typeof line.msgHash).toBe('string');
    expect(line.gate).toBe('on');
    expect(JSON.stringify(line)).not.toContain('先看清现状');
  });

  test('台账：门关时不写台账', async () => {
    process.env.KHY_TASK_STRUCT_BOARD = '0';
    mockRunOrchestrated.mockResolvedValue(okWaveResult());
    await _internals._tryAutoDecompose('先看清现状再改代码', { onEvent: () => {} });
    const fs = require('fs');
    expect(fs.existsSync(process.env.KHY_TASK_LEDGER_FILE)).toBe(false);
  });
});
