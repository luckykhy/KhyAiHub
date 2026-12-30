'use strict';

/**
 * taskPanelVersionedPoll.test.js — T-047 项② 任务看板版本号与版本化拉取。
 *
 * 背景（用户实测三断之「没送达」）:全链零推送,taskPanelState.onChange 唯一消费者
 * renderPanel() 已整体停用,UI 仅靠 1s heartbeat 拉取;_readMergedTaskLines() 每拍重扫
 * _taskStore(实测占一帧 45%),而任务状态在绝大多数帧里根本没变。
 *
 * 本套件钉住:
 *   1. _taskStore.snapshotVersion():写入(add/update/remove/stopTask/clear)自增,
 *      纯读取不增——消费方据此做「版本不变则跳过合并」的短路;
 *   2. App._readMergedTaskLinesPolled() 与今日路径输出逐字节一致(同一 mergeTaskLines);
 *   3. 版本/计划签名不变 → 跳过扫盘(零 snapshot 调用);写入后下一拍立即可见(不靠
 *      250ms 时间窗);计划侧 taskPanelState 原地改状态也被签名覆盖(版本号看不见它);
 *   4. 门控 KHY_TASK_PANEL_VERSIONED_POLL 关 → 委托 _readMergedTaskLines(逐字节回退今日)。
 *
 * store 数据落 jest 隔离的临时 data home(tests/jest.taskStoreIsolation.setup.js),
 * 不碰 live 任务清单。
 */

const App = require('../../../../../terminal/src/cli/tui/ink-components/App');
const taskStore = require('../src/tools/_taskStore');
const taskPanelState = require('../src/services/taskPanelState');
const { mergeTaskLines } = require('../../../../../terminal/src/cli/tui/ink-components/taskPanelLines');

const GATE = 'KHY_TASK_PANEL_VERSIONED_POLL';

describe('_taskStore.snapshotVersion — 快照版本号（T-047 项②）', () => {
  beforeEach(() => {
    taskStore.clear();
  });
  afterAll(() => {
    taskStore.clear();
  });

  test('纯读取不 bump;add/update/remove/clear 各自 bump 且单调递增', () => {
    const v0 = taskStore.snapshotVersion();
    expect(typeof v0).toBe('number');

    // 纯读取路径不 bump（snapshot/list/get/count/currentActivity）。
    taskStore.snapshot();
    taskStore.list();
    taskStore.count();
    taskStore.currentActivity();
    expect(taskStore.snapshotVersion()).toBe(v0);

    taskStore.add({ id: 't047-v1', subject: '建任务', status: 'pending' });
    const v1 = taskStore.snapshotVersion();
    expect(v1).toBeGreaterThan(v0);

    taskStore.update('t047-v1', { status: 'in_progress' });
    const v2 = taskStore.snapshotVersion();
    expect(v2).toBeGreaterThan(v1);

    // claim/release/bindWorktree 都经 update() → 同样 bump。
    taskStore.claim('t047-v1', 'owner-a');
    const v3 = taskStore.snapshotVersion();
    expect(v3).toBeGreaterThan(v2);
    taskStore.release('t047-v1');
    expect(taskStore.snapshotVersion()).toBeGreaterThan(v3);

    taskStore.add({ id: 't047-v2', subject: '第二个', status: 'pending' });
    const v4 = taskStore.snapshotVersion();
    expect(v4).toBeGreaterThan(v3);

    taskStore.remove('t047-v2');
    const v5 = taskStore.snapshotVersion();
    expect(v5).toBeGreaterThan(v4);

    // 删不存在的任务:没有写入 → 不 bump。
    taskStore.remove('t047-does-not-exist');
    expect(taskStore.snapshotVersion()).toBe(v5);

    taskStore.clear();
    expect(taskStore.snapshotVersion()).toBeGreaterThan(v5);

    // 空 clear 无删除 → 不 bump。
    const v6 = taskStore.snapshotVersion();
    taskStore.clear();
    expect(taskStore.snapshotVersion()).toBe(v6);
  });
});

describe('_readMergedTaskLinesPolled — 版本化拉取（T-047 项②）', () => {
  const saved = {};
  let snapshotCalls;
  let origSnapshot;

  beforeEach(() => {
    saved[GATE] = process.env[GATE];
    saved.KHY_TASK_PANEL = process.env.KHY_TASK_PANEL;
    saved.KHY_PLAN_TASK_PANEL = process.env.KHY_PLAN_TASK_PANEL;
    saved.KHY_TASK_LINES_MEMO = process.env.KHY_TASK_LINES_MEMO;
    delete process.env[GATE];
    delete process.env.KHY_TASK_PANEL;
    delete process.env.KHY_PLAN_TASK_PANEL;
    // 关掉今日的 TTL memo:让「门控开跳过扫盘 vs 门控关每拍扫盘」的差异可数。
    process.env.KHY_TASK_LINES_MEMO = '0';
    taskStore.clear();
    taskPanelState.clearTasks();
    App._resetTaskPollCacheForTest();
    origSnapshot = taskStore.snapshot;
    snapshotCalls = 0;
    taskStore.snapshot = function patched() {
      snapshotCalls += 1;
      return origSnapshot.apply(this, arguments);
    };
  });

  afterEach(() => {
    taskStore.snapshot = origSnapshot;
    taskStore.clear();
    taskPanelState.clearTasks();
    App._resetTaskPollCacheForTest();
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  function groundTruth() {
    return mergeTaskLines(taskStore.snapshot(), taskPanelState.getTasks());
  }

  test('输出与今日纯函数逐字节一致（空 / 有货 / 计划在途三态）', () => {
    expect(App._readMergedTaskLinesPolled()).toEqual([]);

    taskStore.add({ id: 't047-a', subject: '改 coordination', status: 'in_progress' });
    taskStore.add({ id: 't047-b', subject: '补测试', status: 'pending' });
    const withTasks = App._readMergedTaskLinesPolled();
    expect(withTasks).toEqual(groundTruth());
    expect(withTasks.length).toBe(2);

    taskPanelState.setTasks([
      { description: '计划步骤 1', status: 'completed' },
      { description: '计划步骤 2', status: 'in_progress' },
    ]);
    const withPlan = App._readMergedTaskLinesPolled();
    expect(withPlan).toEqual(groundTruth());
    expect(withPlan.some((l) => l.startsWith('→ 计划步骤 2'))).toBe(true);
  });

  test('版本/签名不变 → 跳过扫盘;写入后下一拍立即可见', () => {
    taskStore.add({ id: 't047-c', subject: '第一次', status: 'pending' });
    App._readMergedTaskLinesPolled();
    const afterFirst = snapshotCalls;
    expect(afterFirst).toBe(1);

    // 连拉三拍,零写入 → 零新扫盘（今日路径在 KHY_TASK_LINES_MEMO=0 下会每拍拍一次）。
    App._readMergedTaskLinesPolled();
    App._readMergedTaskLinesPolled();
    App._readMergedTaskLinesPolled();
    expect(snapshotCalls).toBe(afterFirst);

    // 同进程写入（模型调 TaskUpdate 的路径）→ 版本 bump → 下一拍立即反映。
    taskStore.update('t047-c', { status: 'in_progress' });
    const lines = App._readMergedTaskLinesPolled();
    expect(snapshotCalls).toBe(afterFirst + 1);
    expect(lines[0].startsWith('→')).toBe(true);
  });

  test('计划侧原地改状态也被覆盖（版本号看不见它,签名看得见）', () => {
    taskPanelState.setTasks([
      { description: '步骤一', status: 'pending' },
      { description: '步骤二', status: 'pending' },
    ]);
    const first = App._readMergedTaskLinesPolled();
    expect(first.filter((l) => l.startsWith('○')).length).toBe(2);

    // _taskStore 版本没变,但 taskPanelState.updateTask 原地改了状态。
    const versionBefore = taskStore.snapshotVersion();
    taskPanelState.updateTask(0, 'completed');
    expect(taskStore.snapshotVersion()).toBe(versionBefore);

    const second = App._readMergedTaskLinesPolled();
    expect(second).toEqual(groundTruth());
    expect(second.some((l) => l === '✓ 步骤一')).toBe(true);

    // clearTasks（计划结束）同样被签名变化覆盖。
    taskPanelState.clearTasks();
    expect(App._readMergedTaskLinesPolled()).toEqual([]);
  });

  test('门控关 → 委托今日路径（KHY_TASK_LINES_MEMO=0 下每拍拍一次真扫）', () => {
    process.env[GATE] = '0';
    taskStore.add({ id: 't047-d', subject: '回退路径', status: 'pending' });
    App._readMergedTaskLinesPolled();
    const afterFirst = snapshotCalls;
    App._readMergedTaskLinesPolled();
    App._readMergedTaskLinesPolled();
    expect(snapshotCalls).toBe(afterFirst + 2);
    // 输出仍与纯函数一致（委托不改变值）。
    expect(App._readMergedTaskLinesPolled()).toEqual(groundTruth());
  });

  test('KHY_TASK_PANEL=0 逃生阀在版本化拉取里同样最先生效', () => {
    process.env.KHY_TASK_PANEL = '0';
    taskStore.add({ id: 't047-e', subject: '看不见', status: 'pending' });
    expect(App._readMergedTaskLinesPolled()).toEqual([]);
    expect(snapshotCalls).toBe(0);
  });
});
