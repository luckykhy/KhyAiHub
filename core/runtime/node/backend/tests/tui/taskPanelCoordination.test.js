'use strict';

/**
 * taskPanelCoordination.test.js — T-047 项① App 侧 coordination 契约。
 *
 * 背景（用户实测「右栏只有 cwd+工具计数,无任务清单」）:三断之三在「没渲染」——
 * 空清单时 TaskListPanel 返 null 无占位;App 又向 SidebarPanel 传 hideTaskSection
 * 防与全宽面板重复,于是全宽空时右栏任务段被整体跳过,两处同时空白。
 *
 * 本套件钉住 coordination 的三处接线（App.js 的这三段在 React 渲染体里,无法在
 * node:test 里廉价实例化——组件依赖 inkRuntime 惰性加载,故按 appViewportScrollKeys
 * 的源码契约范式锚定结构;行为面由 SidebarPanel/TaskListPanel 的直测覆盖）:
 *   1. 全宽面板空且未被主动隐藏 → placeholder 放行（_taskProps.placeholder）;
 *   2. 高度账本两处（resolveStreamReserve 的 taskLineCount + _viewportHeight 的
 *      taskH）都把占位行算进去——漏算 ⇒ live 区触顶 ⇒ ink fullscreen 清屏（规则 4）;
 *   3. 右栏 hideTaskSection 只在全宽面板画得出任务行时为 true;空（仅占位）时放行,
 *      让右栏画它自己的空态占位——两处不会同时空白。
 */

const fs = require('fs');
const path = require('path');

const APP_JS = path.resolve(__dirname, '../../../../../../terminal/src/cli/tui/ink-components/App.js');
const appSrc = fs.readFileSync(APP_JS, 'utf8');

function sliceBetween(fromMarker, toMarker) {
  const from = appSrc.indexOf(fromMarker);
  expect(from).toBeGreaterThan(-1);
  const to = appSrc.indexOf(toMarker, from);
  expect(to).toBeGreaterThan(from);
  return appSrc.slice(from, to);
}

describe('App.js 任务看板 coordination（T-047 项①）', () => {
  test('拉取位：_taskPanelUserHidden 命名 + 版本化拉取接线 + placeholder 放行', () => {
    const block = sliceBetween('const _taskPanelUserHidden', '_splitLabelRows');
    expect(block).toContain('const _taskPanelUserHidden = tasksHidden || !_panelsFilled;');
    expect(block).toContain('_readMergedTaskLinesPolled()');
    // 占位只在「不主动隐藏 + 门控开 + 清单空」时放行。
    expect(block).toContain('const _taskPlaceholderRow =');
    expect(block).toContain('!_taskPanelUserHidden &&');
    expect(block).toContain('TaskListPanel.emptyHintEnabled(process.env)');
    expect(block).toContain('_capped.lines.length === 0');
    expect(block).toContain('placeholder: _taskPlaceholderRow');
  });

  test('reserve 前馈：占位行计入 taskLineCount（防 live 区触顶清屏）', () => {
    const block = sliceBetween('_streamReserve = _liveBudget.resolveStreamReserve(', 'planActive:');
    expect(block).toContain(
      'taskLineCount: _capped.lines.length + _splitLabelRows + (_taskPlaceholderRow ? 1 : 0)'
    );
  });

  test('高度账本 taskH：空态占位行按 1 行记账（与 reserve 同一口径）', () => {
    const block = sliceBetween('const taskLines = Array.isArray(_taskProps.lines)', 'const _compactingNow');
    expect(block).toContain('const taskPlaceholderH = taskLines === 0 && _taskProps.placeholder === true ? 1 : 0;');
    expect(block).toContain('const taskH = taskLines > 0 ? 1 + taskLines + (_taskProps.hidden > 0 ? 1 : 0) : taskPlaceholderH;');
  });

  test('右栏 hideTaskSection：全宽空（仅占位）时放行,有货/主动隐藏时保持今日', () => {
    const block = sliceBetween('const _fullWidthTaskRows', 'currentLine: _sidebarCurrent');
    // 真清单永远只在全宽面板：右栏 taskLines 恒 []。
    expect(block).toContain('taskLines: [],');
    expect(block).toContain(
      'hideTaskSection: _fullWidthTaskRows || _taskProps.placeholder !== true'
    );
  });
});

describe('SidebarPanel 空态占位（coordination 的行为面）', () => {
  const { buildSidebarLines, EMPTY_PLACEHOLDER } = require('../../../../../../terminal/src/cli/tui/ink-components/SidebarPanel');

  test('hideTaskSection=false + 空清单 → 画「暂无任务」空态占位（右栏不再整段跳过）', () => {
    const lines = buildSidebarLines({ hideTaskSection: false, taskLines: [], width: 30, cwd: 'D:\\work' });
    const empty = lines.find((l) => l.text === EMPTY_PLACEHOLDER.text);
    expect(empty).toBeTruthy();
    expect(empty.color).toBe('gray');
    expect(empty.dim).toBe(true);
    expect(lines.some((l) => l.text === '发送消息后将显示任务')).toBe(true);
  });

  test('hideTaskSection=true + 空清单 → 不画任务段（今日行为:全宽面板是 canonical）', () => {
    const lines = buildSidebarLines({ hideTaskSection: true, taskLines: [], width: 30, cwd: 'D:\\work' });
    expect(lines.some((l) => l.text === EMPTY_PLACEHOLDER.text)).toBe(false);
    expect(lines.some((l) => l.text === '发送消息后将显示任务')).toBe(false);
  });

  test('hideTaskSection=false + 有清单 → 画真清单（占位不出现,不重复 canonical）', () => {
    const lines = buildSidebarLines({
      hideTaskSection: false,
      taskLines: ['→ 进行中项', '✓ 完成项'],
      width: 30,
    });
    expect(lines.some((l) => l.text === EMPTY_PLACEHOLDER.text)).toBe(false);
    expect(lines.some((l) => l.text.includes('进行中项'))).toBe(true);
    expect(lines.some((l) => l.text.includes('完成项'))).toBe(true);
  });
});
