'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeViewportHeight } = require('./appViewportLayout');

test('viewport height keeps the live region below the terminal and publishes shared budgets', () => {
  const completionPerPageRef = { current: 0 };
  const completionMaxRowsRef = { current: 0 };
  const state = {
    completionPage: -1,
    completionMenuProps: undefined,
    toolExecOpts: undefined,
    viewportHeightShares: undefined,
  };
  const height = computeViewportHeight({
    React: { useEffect() {} },
    _resRows: 24,
    _promptFrameProps: { value: '', offset: 0, placeholder: '', width: 80, rows: 24, mic: false },
    _taskProps: { lines: [], placeholder: false, hidden: 0 },
    busy: false,
    awaitingUserChoice: false,
    query: { compaction: null, messages: [] },
    hint: null,
    revSearch: null,
    _HistorySearchOverlay: null,
    previewLayoutMode: false,
    _approvalRows: 0,
    completion: { active: false },
    _completionPerPageRef: completionPerPageRef,
    _completionMaxRowsRef: completionMaxRowsRef,
    get _completionPage() { return state.completionPage; },
    set _completionPage(value) { state.completionPage = value; },
    paramPanel: null,
    _menuHoverEnabled: () => true,
    mouseDispatcherRef: { current: null },
    _decisionHoverOn: false,
    _runDecisionHoverBytes: () => {},
    get _completionMenuProps() { return state.completionMenuProps; },
    set _completionMenuProps(value) { state.completionMenuProps = value; },
    _completionMarginLeft: 0,
    _overlayCols: 80,
    selectedIndex: 0,
    value: '',
    openParamPanel: () => false,
    textInput: { setText() {} },
    acceptCompletionItem() {},
    setSelectedIndex() {},
    get _toolExecOpts() { return state.toolExecOpts; },
    set _toolExecOpts(value) { state.toolExecOpts = value; },
    toolExecutionSink: { panelRows: () => 0 },
    get _viewportHeightShares() { return state.viewportHeightShares; },
    set _viewportHeightShares(value) { state.viewportHeightShares = value; },
  });
  assert.ok(Number.isFinite(height) && height >= 3 && height < 24);
  assert.ok(completionPerPageRef.current > 0);
  assert.equal(state.completionPage, 0);
  assert.equal(state.completionMenuProps, null);
  assert.equal(state.toolExecOpts.rows, 24);
  assert.equal(state.toolExecOpts.cols, 78);
  assert.ok(state.viewportHeightShares.extraRows >= 0);
});
