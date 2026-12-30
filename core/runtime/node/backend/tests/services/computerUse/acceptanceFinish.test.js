'use strict';

/**
 * acceptanceFinish.test.js — 桌面闭环：finish 走统一验收（T-V4）。
 *
 * 锁：
 *   1. 不传 acceptance → 旧语义（finished=true，无 acceptance 键）；
 *   2. observe（默认档）→ 记录验收结论但绝不阻断；
 *   3. enforce + blockers → finished=false / success=false / stoppedReason=acceptance_failed，
 *      历史里的 finish 条目也如实标失败。
 */

const { ComputerUseAgent } = require('../../../src/services/domain/desktop/computerUse/computerUseAgent.js');

function fakeController() {
  return {
    capabilities: () => ({ summary: { canSee: true, canActuate: true } }),
    observe: async () => ({ success: true, path: 'fake-a.png', elements: [], clickable: [], recognized: null }),
    screenshot: async () => ({ success: true, path: 'fake-b.png' }),
  };
}

function finishGateway() {
  return { generate: jest.fn(async () => ({ content: '{"action":"finish","summary":"做完了"}' })) };
}

const failingVerifier = { verify: async () => ({ passed: false, evidence: 'element missing' }) };
const okVerifier = { verify: async () => ({ passed: true, evidence: 'ok' }) };

describe('computerUseAgent — finish 验收接线（T-V4）', () => {
  test('不传 acceptance：旧语义不变', async () => {
    const agent = new ComputerUseAgent({ gateway: finishGateway(), controller: fakeController() });
    const result = await agent.run('看个页面', {});
    expect(result.finished).toBe(true);
    expect(result.success).toBe(true);
    expect(result.acceptance).toBeUndefined();
  });

  test('observe 档：记录验收结论但不阻断', async () => {
    const agent = new ComputerUseAgent({ gateway: finishGateway(), controller: fakeController() });
    const result = await agent.run('看个页面', {
      acceptance: {
        taskId: 'vn-1',
        mode: 'observe',
        checkpoints: [{ id: 'C1', type: 'ui_element', params: {} }],
        verifier: failingVerifier,
      },
    });
    expect(result.finished).toBe(true);
    expect(result.success).toBe(true);
    expect(result.acceptance.verdict).toBe('observed_fail');
    expect(result.acceptance.blockers).toEqual([]);
  });

  test('enforce 档 + blockers：finish 被翻成失败', async () => {
    const agent = new ComputerUseAgent({ gateway: finishGateway(), controller: fakeController() });
    const result = await agent.run('看个页面', {
      acceptance: {
        taskId: 'vn-1',
        mode: 'enforce',
        checkpoints: [{ id: 'C1', type: 'ui_element', params: {} }],
        verifier: failingVerifier,
      },
    });
    expect(result.finished).toBe(false);
    expect(result.success).toBe(false);
    expect(result.stoppedReason).toBe('acceptance_failed');
    expect(result.acceptance.blockers.length).toBe(1);
    const finishEntry = result.history.find((h) => h.action === 'finish');
    expect(finishEntry.success).toBe(false);
    expect(finishEntry.error).toContain('element missing');
  });

  test('enforce 档 + 全过：正常完成并带验收结论', async () => {
    const agent = new ComputerUseAgent({ gateway: finishGateway(), controller: fakeController() });
    const result = await agent.run('看个页面', {
      acceptance: {
        mode: 'enforce',
        checkpoints: [{ id: 'C1', type: 'ui_element', params: {} }],
        verifier: okVerifier,
        expectedEffect: { changed: true },
        after: { changed: true },
      },
    });
    expect(result.finished).toBe(true);
    expect(result.acceptance.verdict).toBe('pass');
    expect(result.acceptance.blockers).toEqual([]);
  });
});
