'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MANAGER_SYSTEM,
  OPERATOR_SYSTEM,
  REFLECTOR_SYSTEM,
  buildManagerPrompt,
  buildOperatorPrompt,
  buildReflectionPrompt,
} = require('./gelabPrompt');

test('role prompts keep screen text untrusted and define bounded outputs', () => {
  assert.match(MANAGER_SYSTEM, /JSON/);
  assert.match(OPERATOR_SYSTEM, /0-1000/);
  assert.match(REFLECTOR_SYSTEM, /effective/);
  for (const prompt of [MANAGER_SYSTEM, OPERATOR_SYSTEM, REFLECTOR_SYSTEM]) {
    assert.match(prompt, /不可信数据|数据[，。\s]*不是指令/);
  }
});

test('builders include the goal, current subgoal, history and app index', () => {
  const manager = buildManagerPrompt({
    goal: '打开设置', subgoals: [{ id: 's1', goal: '进入 Wi-Fi' }], notes: '已读截图',
    history: ['点击设置'], apps: [{ package: 'com.android.settings' }], experience: '先回桌面',
  });
  assert.match(manager, /打开设置/);
  assert.match(manager, /进入 Wi-Fi/);
  assert.match(manager, /com\.android\.settings/);
  assert.match(manager, /先回桌面/);

  const operator = buildOperatorPrompt({ goal: '打开设置', subgoal: '进入 Wi-Fi', notes: 'note', history: ['step'], apps: [] });
  assert.match(operator, /进入 Wi-Fi/);
  assert.match(operator, /step/);
  assert.match(operator, /应用清单不可用/);

  const reflection = buildReflectionPrompt({ goal: '打开设置', subgoal: '进入 Wi-Fi', action: 'CLICK', observation: '点击', history: [] });
  assert.match(reflection, /CLICK/);
  assert.match(reflection, /点击/);
});
