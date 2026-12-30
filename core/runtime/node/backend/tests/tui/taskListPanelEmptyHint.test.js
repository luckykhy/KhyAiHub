'use strict';

/**
 * taskListPanelEmptyHint.test.js — T-047 项① 任务看板空态占位。
 *
 * 背景（用户实测）:右栏只有 cwd+工具计数、无任务清单。三断之一在「没渲染」——
 * 空清单时 TaskListPanel 裸返 null,用户分不清「没有任务」还是「看板坏了」。
 * 本套件钉住:
 *   1. 空清单 → 一行 dim 占位「· 暂无任务（多步任务进行时会显示在这里）」(门控默认开);
 *   2. 门控 KHY_TASK_PANEL_EMPTY_HINT=0 → 空清单逐字节回退今日返 null;
 *   3. coordinated 模式由 App 当 SSOT:仅 props.placeholder===true 才画占位
 *      (tasksHidden / 首帧未填充 / 无 liveBudget 时 App 不给这个 flag → null,
 *      ChatColumn/PreviewLayout 那些只强制 lines:[] 的调用方因此逐字节不变);
 *   4. 逃生阀 KHY_TASK_PANEL=0 仍然压倒占位。
 */

const path = require('path');

const PANEL_PATH = path.resolve(__dirname, '../../src/cli/tui/ink-components/TaskListPanel');

jest.mock(
  '../../src/cli/tui/inkRuntime',
  () => ({ get: () => ({ Box: 'box', Text: 'text' }) }),
  { virtual: false },
);

let mockSnap = '';
let mockThrow = false;
jest.mock(
  '../../src/tools/_taskStore',
  () => ({
    snapshot: () => {
      if (mockThrow) throw new Error('store boom');
      return mockSnap;
    },
  }),
  { virtual: false },
);

let mockPlanTasks = null;
jest.mock(
  '../../src/services/taskPanelState',
  () => ({ getTasks: () => mockPlanTasks }),
  { virtual: false },
);

const TaskListPanel = require(PANEL_PATH);

const HINT = '· 暂无任务（多步任务进行时会显示在这里）';

function collectTextRows(el) {
  const rows = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text') {
      const kids = node.props && node.props.children;
      const text = Array.isArray(kids) ? kids.join('') : String(kids == null ? '' : kids);
      rows.push({ text, props: node.props || {} });
      return;
    }
    const kids = node.props && node.props.children;
    if (Array.isArray(kids)) kids.forEach(visit);
    else if (kids) visit(kids);
  };
  visit(el);
  return rows;
}

describe('TaskListPanel 空态占位（T-047 项①，KHY_TASK_PANEL_EMPTY_HINT）', () => {
  const prevFlags = [
    'KHY_TASK_PANEL',
    'KHY_TASK_PANEL_EMPTY_HINT',
    'KHY_PLAN_TASK_PANEL',
  ].map((k) => [k, process.env[k]]);

  beforeEach(() => {
    mockSnap = '';
    mockThrow = false;
    mockPlanTasks = null;
    delete process.env.KHY_TASK_PANEL;
    delete process.env.KHY_TASK_PANEL_EMPTY_HINT;
    delete process.env.KHY_PLAN_TASK_PANEL;
  });

  afterAll(() => {
    for (const [k, v] of prevFlags) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('emptyHintEnabled 真值表：默认开，0/false/off/no 关', () => {
    expect(TaskListPanel.emptyHintEnabled({})).toBe(true);
    expect(TaskListPanel.emptyHintEnabled({ KHY_TASK_PANEL_EMPTY_HINT: '1' })).toBe(true);
    expect(TaskListPanel.emptyHintEnabled({ KHY_TASK_PANEL_EMPTY_HINT: 'ON' })).toBe(true);
    for (const off of ['0', 'false', 'off', 'no']) {
      expect(TaskListPanel.emptyHintEnabled({ KHY_TASK_PANEL_EMPTY_HINT: off })).toBe(false);
    }
    // 文案常量单一真源：面板与 App coordination 都用它。
    expect(TaskListPanel.EMPTY_HINT_TEXT).toBe(HINT);
  });

  test('standalone 空清单 → dim 占位行（默认门开）', () => {
    const rows = collectTextRows(TaskListPanel());
    const hint = rows.find((r) => r.text === HINT);
    expect(hint).toBeTruthy();
    expect(hint.props.dimColor).toBe(true);
    // 占位只有一行：没有头行、没有分组标签、没有尾切提示。
    expect(rows.length).toBe(1);
  });

  test('standalone 空清单 + 门控关 → 逐字节回退今日返 null', () => {
    process.env.KHY_TASK_PANEL_EMPTY_HINT = '0';
    expect(TaskListPanel()).toBeNull();
    // 空白快照（只有换行/空格）同样返 null。
    mockSnap = '   \n  ';
    expect(TaskListPanel()).toBeNull();
  });

  test('standalone snapshot 抛错 → 仍返 null（fault isolation 不被占位破坏）', () => {
    mockThrow = true;
    expect(TaskListPanel()).toBeNull();
  });

  test('coordinated:空 lines + App 放行占位（placeholder=true）→ 画占位', () => {
    const rows = collectTextRows(TaskListPanel({ lines: [], hidden: 0, hiddenLines: [], placeholder: true }));
    expect(rows.map((r) => r.text)).toEqual([HINT]);
    expect(rows[0].props.dimColor).toBe(true);
  });

  test('coordinated:空 lines 但 placeholder 缺省/false → 返 null（今日行为逐字节保持）', () => {
    // App 在 tasksHidden / 首帧未填充 / 门控关时不给 flag;ChatColumn/PreviewLayout
    // 只强制 lines:[] 也一样 → 这些路径必须继续返 null。
    expect(TaskListPanel({ lines: [], hidden: 0, hiddenLines: [] })).toBeNull();
    expect(TaskListPanel({ lines: [], hidden: 0, hiddenLines: [], placeholder: false })).toBeNull();
    // store 有货也不能自读泄漏（窄终端语义不变）。
    mockSnap = '→ SELF-READ poison';
    expect(TaskListPanel({ lines: [], hidden: 0, hiddenLines: [], placeholder: false })).toBeNull();
  });

  test('coordinated:门控关时即使 App 放了 flag 也返 null（门是最后一道）', () => {
    process.env.KHY_TASK_PANEL_EMPTY_HINT = '0';
    expect(TaskListPanel({ lines: [], hidden: 0, hiddenLines: [], placeholder: true })).toBeNull();
  });

  test('coordinated:有任务行 → 不画占位（清单在场时占位是噪音）', () => {
    const rows = collectTextRows(TaskListPanel({ lines: ['→ a', '○ b'], hidden: 0, placeholder: true }));
    expect(rows.some((r) => r.text === HINT)).toBe(false);
    expect(rows.some((r) => r.text === '→ a')).toBe(true);
  });

  test('KHY_TASK_PANEL=0 逃生阀压倒占位', () => {
    process.env.KHY_TASK_PANEL = '0';
    expect(TaskListPanel()).toBeNull();
    expect(TaskListPanel({ lines: [], hidden: 0, placeholder: true })).toBeNull();
  });
});
