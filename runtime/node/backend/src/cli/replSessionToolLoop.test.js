'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { runToolLoopPath } = require('./replSessionToolLoop');

test('tool-loop path renders a deterministic quick-task result without calling the model', async () => {
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === '../services/toolUseLoop') return { isEnabled: () => true };
    if (request === './replSessionChat') return { createReplChatFunction: () => async () => ({ reply: 'unused' }) };
    if (request === '../services/taskScale') return { resolveTaskScale: () => 'normal' };
    if (request === '../services/quickTaskService') {
      return {
        detectQuickTask: () => ({ type: 'calc', label: 'calculator', cooperative: false }),
        executeQuickTask: async () => ({ success: true, value: 42 }),
        formatQuickTaskResult: () => '42',
      };
    }
    if (request === '../services/localBrainService') return { pushContext() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const printed = [];
    const ctx = {
      finalAiInput: 'calculate 6 * 7',
      _featureCapabilityMap: { markAiTask() {} },
      _taskMindMapAutoShow: true,
      showBusyInterjectPrompt() {},
      renderer: {
        printStepLine() {},
        renderAiResponse: (text) => text,
      },
      spinner: { stop() {} },
      printLines: (text) => printed.push(text),
      _localMode: false,
      _inlineImageOpts: null,
      _turnChatOpts: {},
      streamState: {},
      _turnStreamedText: '',
      _streamFlushedToTerminal: false,
      _renderDedup: null,
      responseAlreadyRendered: false,
      aiResult: null,
      _taskMindMap: null,
    };
    const result = await runToolLoopPath(ctx);
    assert.deepEqual(printed, ['42']);
    assert.equal(ctx.responseAlreadyRendered, true);
    assert.equal(ctx.aiResult.reply, '42');
    assert.equal(ctx.aiResult.provider, 'khy-quick-task');
    assert.deepEqual(result, { __replReturn: false });
  } finally {
    Module._load = originalLoad;
  }
});
