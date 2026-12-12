'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderApp } = require('./appRender');

test('render leaf preserves the boot-screen early return', () => {
  const boot = { type: 'boot' };
  const rendered = renderApp({
    h: (type, props, ...children) => ({ type, props, children }),
    Box: 'Box',
    Static: 'Static',
    Text: 'Text',
    query: {
      controlRequest: null,
      turnStartedAt: 0,
      streaming: null,
      messages: [],
      contextTokens: 0,
      contextPlan: null,
      cooldownUntilMs: 0,
    },
    _overlayCols: 80,
    _resRows: 24,
    _resCols: 80,
    messageCenterOpen: false,
    modelPicker: null,
    gatewayProgress: null,
    rewindPicker: null,
    rollbackPicker: null,
    formFlow: null,
    khyosOpen: false,
    showHelp: false,
    revSearch: null,
    topologyView: false,
    _spinnerProgress: () => null,
    nowTick: 0,
    lastActivityRef: { current: 0 },
    _liveActivity: () => null,
    _taskActivity: () => null,
    _getStatusLabel: () => '',
    _turnPhaseLabel: () => '',
    inputActive: false,
    previewLayoutMode: false,
    previewLayoutActiveRef: { current: false },
    _viewportTopChromeRef: { current: 0 },
    _bootScreenEl: boot,
  });
  assert.equal(rendered, boot);
});
