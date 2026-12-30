'use strict';

// Co-located unit test for amooCapabilityPlan.js — the delegation decision.
//
// Order pinned here: refusal → resolve → authorization gate → confirmation gate
// → delegate / fallback(local | manual | unsupported). Pure logic, no phone.

const test = require('node:test').test;
const assert = require('node:assert/strict');

const plan = require('./amooCapabilityPlan');

test('refusals win even when an explicit capability id is supplied', () => {
  const res = plan.planDelegation({ request: '用支付密码帮我付款', capabilityId: 'svc.alipay.deal' });
  assert.equal(res.decision, 'refuse');
  assert.equal(res.code, 'REFUSED');
  assert.equal(res.refusal.id, 'pay_password');
  assert.ok(res.message.length > 0);
});

test('unknown capability ids are reported as CAPABILITY_NOT_FOUND', () => {
  const res = plan.planDelegation({ capabilityId: 'svc.does.not.exist', request: '随便' });
  assert.equal(res.decision, 'unsupported');
  assert.equal(res.code, 'CAPABILITY_NOT_FOUND');
});

test('empty input asks for a request instead of guessing', () => {
  const res = plan.planDelegation({});
  assert.equal(res.decision, 'none');
  assert.equal(res.code, 'EMPTY_REQUEST');
});

test('a pure chat sentence that matches nothing is unsupported, not hallucinated', () => {
  const res = plan.planDelegation({ request: 'zzzzzz 完全无关的内容' });
  assert.equal(res.decision, 'unsupported');
  assert.equal(res.code, 'CAPABILITY_NOT_FOUND');
});

test('side-effecting capability asks for confirmation before delegating', () => {
  const first = plan.planDelegation({ request: '打车去虹桥站' });
  assert.equal(first.decision, 'confirm');
  assert.equal(first.code, 'CONFIRM_REQUIRED');
  assert.equal(first.capability.capability, 'svc.ride.hail');
  assert.equal(first.capability.risk, 'high');
  assert.match(first.preview, /打车/);
  assert.equal(first.instruction, undefined);

  const second = plan.planDelegation({ request: '打车去虹桥站', confirmed: true });
  assert.equal(second.decision, 'delegate');
  assert.equal(second.via, 'amoo');
  assert.ok(second.instruction.includes('打车'));
  assert.ok(second.instruction.includes('确认'));
  assert.deepEqual(second.fallbackChain, ['amoo', 'manual', 'unsupported']);
});

test('access form B/C/D requires authorization first, then confirmation', () => {
  const notReady = plan.planDelegation({ capabilityId: 'svc.feishu', request: '发飞书消息' });
  assert.equal(notReady.decision, 'authorize');
  assert.equal(notReady.code, 'AUTHORIZATION_REQUIRED');
  assert.equal(notReady.requiredForm, 'B');
  assert.ok(notReady.authorizeHint.includes('授权'));

  const readyUnconfirmed = plan.planDelegation({
    capabilityId: 'svc.feishu',
    request: '发飞书消息',
    ready: { B: true },
  });
  assert.equal(readyUnconfirmed.decision, 'confirm');

  const readyConfirmed = plan.planDelegation({
    capabilityId: 'svc.feishu',
    request: '发飞书消息',
    ready: { B: true },
    confirmed: true,
  });
  assert.equal(readyConfirmed.decision, 'delegate');
  assert.equal(readyConfirmed.via, 'amoo');
});

test('form C (installed + logged-in app) is gated the same way', () => {
  const res = plan.planDelegation({ capabilityId: 'svc.wechat.send', request: '给张三发微信' });
  assert.equal(res.decision, 'authorize');
  assert.equal(res.requiredForm, 'C');
  assert.match(res.authorizeHint, /安装并登录/);
});

test('form A low/medium-risk capability delegates without extra gates', () => {
  const res = plan.planDelegation({ capabilityId: 'doc.docx', request: '把这份数据整理成 Word 报告' });
  assert.equal(res.decision, 'delegate');
  assert.equal(res.via, 'amoo');
  assert.equal(res.capability.capability, 'doc.docx');
  assert.ok(res.instruction.includes('Word 文档'));
  assert.deepEqual(res.fallbackChain, ['amoo', 'local', 'unsupported']);
});

test('when Amoo is unavailable the plan walks the documented fallback chain', () => {
  // manual fallback
  const manual = plan.planDelegation({
    request: '打车去虹桥站',
    confirmed: true,
    amooAvailable: false,
  });
  assert.equal(manual.decision, 'manual');
  assert.equal(manual.via, 'manual');
  assert.ok(manual.guide.length > 0);

  // local fallback only when the caller says a local provider actually exists
  const localOff = plan.planDelegation({
    capabilityId: 'device.media.screenshot',
    request: '截屏',
    amooAvailable: false,
    localAvailable: false,
  });
  assert.equal(localOff.decision, 'unsupported');
  assert.equal(localOff.via, 'none');
  assert.match(localOff.message, /不会用模拟方案顶替/);

  const localOn = plan.planDelegation({
    capabilityId: 'device.media.screenshot',
    request: '截屏',
    amooAvailable: false,
    localAvailable: true,
  });
  assert.equal(localOn.decision, 'local');
  assert.equal(localOn.via, 'local');
  assert.ok(localOn.fallbackNote.length > 0);
});

test('manual guidance can also be disabled explicitly', () => {
  const res = plan.planDelegation({
    request: '打车去虹桥站',
    confirmed: true,
    amooAvailable: false,
    manualAvailable: false,
  });
  assert.equal(res.decision, 'unsupported');
});

test('renderPlanText is readable and includes the decision and capability', () => {
  const res = plan.planDelegation({ request: '打车去虹桥站', confirmed: true });
  const text = plan.renderPlanText(res);
  assert.match(text, /打车/);
  assert.match(text, /委托 Amoo/);
  assert.match(text, /发给 Amoo 的指令/);

  const refused = plan.planDelegation({ request: '用支付密码付款' });
  assert.match(plan.renderPlanText(refused), /拒绝/);
});
