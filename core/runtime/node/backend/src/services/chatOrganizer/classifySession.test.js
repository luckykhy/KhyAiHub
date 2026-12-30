'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConfig, extractFeatures, classifyFeatures } = require('./classifySession');

const config = normalizeConfig();
const now = Date.now();

function classify(messages, meta = {}) {
  return classifyFeatures(extractFeatures(messages, meta, config, now), {}, config);
}

test('单条「你好」建议移入测试记录（不是删除）', () => {
  const v = classify([{ role: 'user', content: '你好' }], { messageCount: 1, updatedAt: now });
  assert.equal(v.category, 'high_confidence_test');
  assert.equal(v.recommendedAction, 'mark_api_test');
});

test('收藏 / 置顶 / 重要强制保护', () => {
  for (const flag of ['starred', 'pinned', 'important']) {
    const v = classify([{ role: 'user', content: '你好' }], { messageCount: 1, [flag]: true });
    assert.equal(v.category, 'important');
    assert.equal(v.recommendedAction, 'keep');
  }
});

test('含附件按重要任务保护', () => {
  const v = classify(
    [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'x' } }] }],
    { messageCount: 1 },
  );
  assert.equal(v.category, 'important');
  assert.match(v.protectionReason, /附件/);
});

test('阈值在 normalizeConfig 中保持单调', () => {
  const c = normalizeConfig({ thresholds: { highTest: 1, debugMin: 90, uncertainMin: 200 } });
  assert.ok(c.thresholds.highTest >= c.thresholds.debugMin);
  assert.ok(c.thresholds.debugMin >= c.thresholds.uncertainMin);
});
