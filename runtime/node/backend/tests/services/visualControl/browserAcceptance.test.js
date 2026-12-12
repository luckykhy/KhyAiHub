'use strict';

/**
 * browserAcceptance.test.js — 浏览器验收（T-V8）：snapshot + semantic 走统一验收器。
 *
 * 锁：
 *   1. 浏览器快照（url + 元素清单）经 extraChecks 进入统一裁决；
 *   2. semantic 检查点经注入验证器（截图外发面属于已审批执行线）；
 *   3. observe 不阻断 / enforce 出 blockers。
 */

const test = require('node:test');
const assert = require('node:assert');

const { verifyVisualTask } = require('../../../src/services/domain/visualControl/acceptance');

function snapshotChecks(snapshot, expectedUrlPart) {
  return [
    {
      id: 'url',
      passed: String(snapshot.url || '').includes(expectedUrlPart),
      evidence: `url=${snapshot.url}`,
    },
    {
      id: 'elements',
      passed: Array.isArray(snapshot.elements) && snapshot.elements.length > 0,
      evidence: `elements=${(snapshot.elements || []).length}`,
    },
  ];
}

test('浏览器快照：observe 档记录但不阻断', async () => {
  const snapshot = { url: 'https://example.com/login', elements: [{ role: 'button', name: '登录' }] };
  const r = await verifyVisualTask({
    taskId: 'br-1',
    mode: 'observe',
    extraChecks: [
      ...snapshotChecks(snapshot, 'example.com'),
      { id: 'title', passed: false, evidence: '标题不含预期词' },
    ],
  });
  assert.strictEqual(r.verdict, 'observed_fail');
  assert.deepStrictEqual(r.blockers, []);
  assert.strictEqual(r.checks.length, 3);
});

test('浏览器快照 + semantic：enforce 全过 → pass', async () => {
  const snapshot = { url: 'https://example.com/done', elements: [{ role: 'heading', name: '完成' }] };
  const r = await verifyVisualTask({
    taskId: 'br-2',
    mode: 'enforce',
    extraChecks: snapshotChecks(snapshot, 'example.com'),
    checkpoints: [{ id: 'S1', type: 'semantic', params: { description: '页面显示「完成」' } }],
    semanticVerifier: async () => ({ passed: true, evidence: '截图显示完成字样' }),
  });
  assert.strictEqual(r.verdict, 'pass');
  assert.strictEqual(r.checks.length, 3);
});

test('浏览器验收：url 不符 → enforce 出 blocker', async () => {
  const snapshot = { url: 'https://other.example/x', elements: [] };
  const r = await verifyVisualTask({
    taskId: 'br-3',
    mode: 'enforce',
    extraChecks: snapshotChecks(snapshot, 'example.com/login'),
  });
  assert.strictEqual(r.verdict, 'fail');
  assert.strictEqual(r.blockers.length, 1);
  assert.ok(r.blockers[0].includes('br-3'));
});
