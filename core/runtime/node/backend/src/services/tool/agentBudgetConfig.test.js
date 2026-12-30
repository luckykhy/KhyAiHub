'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DEFAULTS, normalizeBudget, loadAgentBudget, configPath } = require('./agentBudgetConfig');

test('normalizeBudget: 缺省与非法值回落默认', () => {
  assert.deepEqual(normalizeBudget(null), Object.assign({}, DEFAULTS));
  const b = normalizeBudget({ maxToolAttempts: 3, warnRatio: 2, maxTokens: -1 });
  assert.equal(b.maxToolAttempts, 3);
  assert.equal(b.warnRatio, 0.99);
  assert.equal(b.maxTokens, DEFAULTS.maxTokens);
});

test('loadAgentBudget: 读取 config.json 的 agent.budget 节', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-budget-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ agent: { budget: { maxToolAttempts: 5, noProgressThreshold: 4, halfOpenCooldownMs: 30000 } } })
  );
  const b = loadAgentBudget({ dataHome: dir });
  assert.equal(b.maxToolAttempts, 5);
  assert.equal(b.noProgressThreshold, 4);
  assert.equal(b.halfOpenCooldownMs, 30000);
  assert.equal(configPath(dir), path.join(dir, 'config.json'));
  // 文件缺失 → 默认
  const none = loadAgentBudget({ dataHome: path.join(dir, 'missing') });
  assert.equal(none.maxToolAttempts, DEFAULTS.maxToolAttempts);
});
