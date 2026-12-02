'use strict';

/**
 * Regression coverage for two terminal-state gaps in the real tool loop:
 *   1. A long zero-tool apology used to count as delivered before closure
 *      arbitration, bypassing both the shared arbiter and the no-work nudge.
 *   2. Caught chat() errors returned without a named journal end or stopReason.
 *
 * The loop and journal are real; only the model is scripted. Data home is
 * isolated before any module load so task/journal state cannot leak.
 */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-zero-work-exit-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = TMP_HOME;
process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
process.env.KHY_TASK_CAPABILITY_GATE = 'false';
process.env.KHY_EXEC_APPROVAL = 'off';
process.env.KHY_AUTO_WEBSEARCH_MODE = 'off';
process.env.KHY_LOOP_JOURNAL = '1';
delete process.env.KHY_TOOL_LOOP_CHAT_GUARD;

const toolUseLoop = require('../../src/services/toolUseLoop');
const journal = require('../../src/services/tool/toolLoopJournal');

const ACTION = '请读取 package.json，确认版本号后告诉我结果';
const APOLOGY = [
  '抱歉，我无法完成这次读取，也没有真正打开任何文件。',
  '这一轮没有发出工具调用，我不能声称已经核实过内容。',
  '你指出的问题我确实没有接住，任务还停留在计划里。',
  '我应该先采取行动，而不是用解释代替执行。',
  '现在我把责任说清楚，不回避这次失败。',
].join('\n').repeat(12);
assert.ok(APOLOGY.replace(/\s/g, '').length >= 400, 'fixture must clear the old 400-char shortcut');

function endRecord(runId) {
  const records = journal.readJournal(runId);
  return records.findLast((record) => record.type === 'end') || null;
}

function toolReply(name, input) {
  return {
    reply: '',
    stopReason: 'tool_use',
    provider: 'mock',
    toolUseBlocks: [{ type: 'tool_use', id: `t-${name}`, name, input }],
  };
}

after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

test('long zero-tool apology is redriven and real work is required before success', async () => {
  let calls = 0;
  const opts = {
    maxIterations: 6,
    sessionId: 'zero-work-redrive',
    requestId: 'zero-work-redrive',
    chat: async () => {
      calls += 1;
      if (calls === 1) return { reply: APOLOGY, stopReason: 'stop', provider: 'mock' };
      if (calls === 2) return toolReply('readFile', { path: 'package.json' });
      return { reply: '已读取 package.json，版本号为 1.3.0，结果已确认。', stopReason: 'stop', provider: 'mock' };
    },
  };

  const result = await toolUseLoop.runToolUseLoop(ACTION, opts);
  assert.ok(calls >= 3, `apology must not end the loop after one model call; calls=${calls}`);
  assert.ok(result.toolCallLog.some((entry) => entry.tool === 'readFile' && (entry.success === true || entry.result?.success === true)));
  assert.match(result.finalResponse, /版本号为 1\.3\.0/);
  assert.equal(endRecord(opts._loopRunId).reason, 'conclude');
  assert.equal(endRecord(opts._loopRunId).ok, true);
});

test('streamed long apology is not treated as completed work merely because text streamed', async () => {
  let calls = 0;
  const opts = {
    maxIterations: 5,
    sessionId: 'zero-work-streamed',
    requestId: 'zero-work-streamed',
    chat: async (_message, chatOpts = {}) => {
      calls += 1;
      if (calls === 1) {
        if (typeof chatOpts.onChunk === 'function') chatOpts.onChunk({ type: 'text', text: APOLOGY });
        return { reply: APOLOGY, stopReason: 'stop', provider: 'mock' };
      }
      return { reply: '已完成检查：本次无需读取文件，当前目录就是 backend。', stopReason: 'stop', provider: 'mock' };
    },
  };

  const result = await toolUseLoop.runToolUseLoop(ACTION, opts);
  assert.ok(calls >= 2, 'streaming must not suppress the no-work challenge');
  assert.match(result.finalResponse, /已完成检查/);
});

test('ordinary pure-text creation remains a one-call delivery', async () => {
  let calls = 0;
  const poem = '秋风起，\n月光落在安静的窗前。\n我把思念写成一首小诗，\n愿远方的人安然入眠。';
  const result = await toolUseLoop.runToolUseLoop('请写一首关于秋天的短诗', {
    maxIterations: 4,
    sessionId: 'pure-text-creation',
    requestId: 'pure-text-creation',
    chat: async () => {
      calls += 1;
      return { reply: poem, stopReason: 'stop', provider: 'mock' };
    },
  });

  assert.equal(calls, 1, 'a pure-text creation must not acquire a tool-work challenge');
  assert.equal(result.finalResponse, poem);
  assert.deepEqual(result.toolCallLog, []);
});

test('repeated zero-work apology exhausts the bounded arbiter and closes partial, not success', async () => {
  let calls = 0;
  const opts = {
    maxIterations: 6,
    sessionId: 'zero-work-partial',
    requestId: 'zero-work-partial',
    chat: async () => {
      calls += 1;
      return { reply: APOLOGY, stopReason: 'stop', provider: 'mock' };
    },
  };

  const result = await toolUseLoop.runToolUseLoop(ACTION, opts);
  assert.equal(calls, 2, 'the shared arbiter must redrive exactly once before honest partial delivery');
  assert.equal(result.taskClosure.action, 'close_partial');
  assert.equal(endRecord(opts._loopRunId).reason, 'conclude');
  assert.equal(endRecord(opts._loopRunId).ok, false);
});

test('non-retryable chat throw keeps its error payload and writes a named error end', async () => {
  const opts = {
    maxIterations: 3,
    sessionId: 'chat-throw-exit',
    requestId: 'chat-throw-exit',
    chat: async () => { throw new TypeError("adapter bug: cannot read properties of undefined (reading 'choices')"); },
  };

  const result = await toolUseLoop.runToolUseLoop(ACTION, opts);
  assert.equal(result.unexpectedChatError, true);
  assert.equal(result.errorType, 'unexpected_error');
  assert.equal(result.error_code, 'E01');
  assert.equal(result.stopReason, 'error');
  assert.match(result.finalResponse, /choices/);
  const end = endRecord(opts._loopRunId);
  assert.equal(end.reason, 'unexpected-chat-error');
  assert.equal(end.ok, false);
  assert.equal(end.iterations, 1);
});

test('parse-error retry failure keeps its error classification and writes the named terminal state', async () => {
  let calls = 0;
  const opts = {
    maxIterations: 3,
    sessionId: 'chat-parse-retry-exit',
    requestId: 'chat-parse-retry-exit',
    chat: async () => {
      calls += 1;
      throw new SyntaxError(calls === 1 ? 'Unexpected token in JSON at position 7' : 'Unexpected token in JSON at position 19');
    },
  };

  const result = await toolUseLoop.runToolUseLoop(ACTION, opts);
  assert.equal(calls, 2, 'parse errors retain the existing one-shot retry');
  assert.equal(result.errorType, 'parse_error');
  assert.equal(result.stopReason, 'error');
  assert.equal(result.finalResponse, '检测到响应解析异常,正在自动重试...', 'the existing guard payload remains intact');
  const end = endRecord(opts._loopRunId);
  assert.equal(end.reason, 'unexpected-chat-error');
  assert.equal(end.ok, false);
});

test('chat guard kill switch still rethrows the original exception object', async () => {
  process.env.KHY_TOOL_LOOP_CHAT_GUARD = 'off';
  try {
    const original = new TypeError('legacy rethrow sentinel');
    await assert.rejects(
      toolUseLoop.runToolUseLoop(ACTION, {
        maxIterations: 2,
        sessionId: 'chat-guard-off',
        requestId: 'chat-guard-off',
        chat: async () => { throw original; },
      }),
      (error) => error === original
    );
  } finally {
    delete process.env.KHY_TOOL_LOOP_CHAT_GUARD;
  }
});
