'use strict';

/**
 * P1: A PrePrompt hook that returns { blocked: true } must route through the
 * graceful hook-stop exit (:2010) — flagged hookStopped:true — instead of the
 * bare `break` that used to fall through to the max-iterations fallback
 * (:10411) and mislabel the stop as "reached max execution steps".
 *
 * Two shapes are pinned:
 *   1. block on iteration 1 (no tool has run yet) — exercises the loop-top
 *      hoist of `toolResults` (:2013 reads it before tool-exec would declare
 *      it; TDZ otherwise) and the `|| _hookStopReason` fallback that keeps
 *      finalResponse non-empty.
 *   2. block on iteration 2 (a tool ran on iteration 1) — stoppedText takes the
 *      prior model reply, so finalResponse is that reply, not the reason.
 */

function mockHookSystem(triggerImpl) {
  jest.doMock('../../src/services/domain/extensions/hooks/hookSystem.js', () => ({
    isInitialized: () => true,
    init: () => {},
    registry: { count: 1 },
    trigger: triggerImpl,
  }));
}

function mockToolCalling() {
  jest.doMock('../../src/services/toolCalling', () => ({
    setPreflightContext: jest.fn(),
    executeTool: jest.fn(async () => ({ success: true, output: 'ran' })),
  }));
}

const toolBlock = (id) => ({ name: 'shell_command', input: { command: `echo ${id}` }, id });

describe('toolUseLoop PrePrompt block graceful stop (P1 :2363)', () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('block on iteration 1 (no tool yet): hookStopped, no model turn, reason as finalResponse', async () => {
    mockToolCalling();
    mockHookSystem(async (event) =>
      event === 'PrePrompt' ? { blocked: true, reason: 'policy block' } : { blocked: false, context: {} }
    );

    const toolUseLoop = require('../../src/services/toolUseLoop');
    const chat = jest.fn(async () => ({ reply: 'should never run', provider: 'mock' }));

    const result = await toolUseLoop.runToolUseLoop('do something', {
      chat,
      chatOpts: { cwd: process.cwd() },
      maxIterations: 12,
      sessionId: 'ppb-s1',
      requestId: 'ppb-r1',
    });

    expect(result.hookStopped).toBe(true);
    expect(result.maxIterationsReached).toBeUndefined();
    expect(result.truncated).toBeUndefined();
    expect(chat).not.toHaveBeenCalled();
    // No prior reply / tool results => :2013 falls through to _hookStopReason.
    expect(String(result.finalResponse || '')).toContain('policy block');
  }, 30000);

  test('block on iteration 2 (a tool ran): hookStopped, one model turn, prior reply as finalResponse', async () => {
    mockToolCalling();
    mockHookSystem(async (event, payload) =>
      event === 'PrePrompt' && payload && payload.iteration >= 2
        ? { blocked: true, reason: 'policy block' }
        : { blocked: false, context: {} }
    );

    const toolUseLoop = require('../../src/services/toolUseLoop');
    let turn = 0;
    const chat = jest.fn(async () => {
      turn++;
      if (turn === 1) {
        return { reply: 'working', stopReason: 'tool_use', provider: 'mock', toolUseBlocks: [toolBlock('t1')] };
      }
      return { reply: 'should never run', provider: 'mock' };
    });

    const result = await toolUseLoop.runToolUseLoop('do something', {
      chat,
      chatOpts: { cwd: process.cwd() },
      maxIterations: 12,
      sessionId: 'ppb-s2',
      requestId: 'ppb-r2',
    });

    expect(result.hookStopped).toBe(true);
    expect(result.maxIterationsReached).toBeUndefined();
    expect(turn).toBe(1);
    // Prior reply short-circuits stoppedText, so the reason is NOT surfaced here.
    expect(String(result.finalResponse || '')).toContain('working');
  }, 30000);
});
