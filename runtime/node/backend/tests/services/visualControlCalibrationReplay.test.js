'use strict';

/**
 * visualControlCalibrationReplay.test.js — 阈值标定（T-V12）与经验回放（T-V13）。
 *
 * 锁：
 *   1. calibrate：<200 样本拒绝回填；两类样本足量时给出阈值/AUC/PR 读数；
 *   2. planReplay：按连接顺序编译 DesktopControl 步骤；非白名单工具跳过并告警；
 *      参数替换表生效；空图拒绝。
 */

const test = require('node:test');
const assert = require('node:assert');

const { calibrate, MIN_SAMPLES } = require('../../src/services/domain/visualControl/calibration');
const { planReplay } = require('../../src/services/domain/visualControl/replayPlanner');

test('calibrate：样本不足拒绝回填', () => {
  const r = calibrate([{ score: 1, label: 1 }]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.reason.includes(`${MIN_SAMPLES}`));
});

test('calibrate：两类足量样本 → 阈值/AUC/PR', () => {
  const samples = [];
  for (let i = 0; i < 300; i += 1) {
    const pos = i % 2 === 0;
    const jitter = ((i * 37) % 100) / 100; // 确定性伪随机
    samples.push({ score: (pos ? 5 : 1) + jitter, label: pos ? 1 : 0 });
  }
  const r = calibrate(samples);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(r.threshold > 1 && r.threshold < 6.1);
  assert.ok(r.auc > 0.9, `auc=${r.auc}`);
  assert.ok(r.precision > 0.9 && r.recall > 0.9);
  assert.strictEqual(r.count, 300);
});

test('planReplay：按连接顺序编译 + 非白名单跳过 + 参数替换', () => {
  const graph = {
    nodes: [
      { id: 'n_0', type: 'start', data: {} },
      { id: 'n_1', type: 'toolCall', data: { tool: 'DesktopControl', args: { op: 'screenshot' }, outputVar: 'step_1' } },
      { id: 'n_2', type: 'toolCall', data: { tool: 'DesktopControl', args: { op: 'click', target: '<TARGET>' } } },
      { id: 'n_3', type: 'toolCall', data: { tool: 'WebBrowser', args: { action: 'goto' } } },
      { id: 'n_end', type: 'end', data: {} },
    ],
    connections: [
      { from: 'n_0', to: 'n_1', port: 'default' },
      { from: 'n_1', to: 'n_2', port: 'default' },
      { from: 'n_2', to: 'n_3', port: 'default' },
      { from: 'n_3', to: 'n_end', port: 'default' },
    ],
  };
  const r = planReplay(graph, { params: { '<TARGET>': '登录按钮' } });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.steps.length, 3);
  assert.strictEqual(r.steps[0].args.op, 'screenshot');
  assert.strictEqual(r.steps[1].args.target, '登录按钮', '参数替换表生效');
  assert.ok(r.steps[2].skipped, 'WebBrowser 节点被跳过并留痕');
  assert.ok(r.warnings.length >= 1);
});

test('planReplay：未连上的 toolCall 按 id 数字序兜底；空图拒绝', () => {
  const graph = {
    nodes: [
      { id: 'n_0', type: 'start', data: {} },
      { id: 'n_2', type: 'toolCall', data: { tool: 'DesktopControl', args: { op: 'move' } } },
      { id: 'n_10', type: 'toolCall', data: { tool: 'DesktopControl', args: { op: 'click' } } },
    ],
    connections: [],
  };
  const r = planReplay(graph);
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.steps.map((s) => s.nodeId), ['n_2', 'n_10']);

  const empty = planReplay({ nodes: [] });
  assert.strictEqual(empty.ok, false);
});
