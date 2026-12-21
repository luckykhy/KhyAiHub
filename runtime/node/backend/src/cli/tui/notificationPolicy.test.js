'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { isUserActionableNotification } = require('./notificationPolicy');

test('actionable notifications pass', () => {
  assert.equal(isUserActionableNotification({ type: 'turn_complete', title: '回合完成' }), true);
  assert.equal(isUserActionableNotification({ type: 'background_task', title: '后台任务完成' }), true);
  assert.equal(isUserActionableNotification({ type: 'gateway-pin', title: '网关通道切换' }), true);
  assert.equal(isUserActionableNotification({ type: 'approval_request', title: '需要授权' }), true);
  assert.equal(isUserActionableNotification({ type: 'model_switch', title: '模型已切换' }), true);
});

test('internal resource/process logs are denied', () => {
  assert.equal(
    isUserActionableNotification({
      type: 'residency',
      title: '资源',
      detail: '已统计本会话进程（pid 13156，运行 12.1s）：内存 210MB，超出判据。',
    }),
    false
  );
  assert.equal(isUserActionableNotification({ type: 'generic', title: '资源' }), false);
  assert.equal(isUserActionableNotification({ type: 'diagnostic', title: 'x' }), false);
});
