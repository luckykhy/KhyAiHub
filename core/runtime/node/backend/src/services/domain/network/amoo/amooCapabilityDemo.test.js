'use strict';

// Co-located unit test for amooCapabilityDemo.js — the clickable demo dataset
// and the self-contained HTML page.
//
// The page must: embed every guide §11 scenario, carry a real plan/contract for
// every catalog capability, never reference external scripts/URLs, and never
// claim real-device execution.

const test = require('node:test').test;
const assert = require('node:assert/strict');

const demo = require('./amooCapabilityDemo');
const catalog = require('./amooCapabilityCatalog');
const scenarios = require('./amooCapabilityScenarios');

test('demo data embeds the whole catalog and every scenario with a real plan', () => {
  const data = demo.buildDemoData();
  assert.ok(data.source.includes('Amoo'));
  assert.equal(data.catalogVersion, '1.0.0');
  assert.equal(data.capabilities.length, catalog.listCapabilities().length);
  assert.equal(data.scenarios.length, scenarios.SCENARIOS.length);
  assert.equal(data.counts.capabilities, data.capabilities.length);
  assert.equal(data.counts.scenarios, data.scenarios.length);

  for (const sc of data.scenarios) {
    assert.equal(sc.demo.capability.capability, sc.capability);
    assert.ok(sc.demo.contract && sc.demo.contract.capability === sc.capability);
    assert.ok(sc.demo.instruction.length > 0, `scenario ${sc.id} has no instruction`);
    assert.ok(sc.demo.channel.length > 0);
    assert.ok(sc.demo.verify.length > 0);
  }
});

test('every capability in the catalog can complete its confirmed delegation demo', () => {
  const data = demo.buildDemoData();
  for (const cap of data.capabilities) {
    assert.ok(cap.demo, `capability ${cap.id} has no demo`);
    assert.equal(cap.demo.confirmed.decision, 'delegate', `capability ${cap.id} confirmed plan is not delegate`);
    assert.ok(cap.demo.instruction.length > 0, `capability ${cap.id} has no instruction`);
    assert.ok(cap.demo.text.length > 0);
  }
});

test('gate semantics are real: ride asks confirm, feishu asks authorize, torch delegates', () => {
  const data = demo.buildDemoData();
  const ride = data.scenarios.find((s) => s.id === 'ride');
  assert.equal(ride.demo.initial.decision, 'confirm');
  assert.equal(ride.demo.initial.code, 'CONFIRM_REQUIRED');
  assert.equal(ride.demo.confirmed.decision, 'delegate');

  const feishu = data.scenarios.find((s) => s.id === 'feishu-msg');
  assert.equal(feishu.demo.initial.decision, 'authorize');
  assert.equal(feishu.demo.initial.code, 'AUTHORIZATION_REQUIRED');
  assert.equal(feishu.demo.authorized.decision, 'confirm');
  assert.equal(feishu.demo.confirmed.decision, 'delegate');

  const torch = data.scenarios.find((s) => s.id === 'torch');
  assert.equal(torch.demo.initial.decision, 'delegate');

  assert.equal(ride.demo.ticket.kind, 'HMAC-SHA256');
  assert.equal(ride.demo.ticket.ttlSeconds, 120);
  assert.equal(torch.demo.ticket, null);
});

test('renderDemoHtml produces a self-contained page without external resources or fake claims', () => {
  const html = demo.renderDemoHtml();
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Amoo 能力清单 · 可点击演示/);
  assert.match(html, /场景速查（指南 §11）/);
  assert.match(html, /全部能力目录/);
  assert.match(html, /id="demo-data"/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.match(html, /未调用手机、未发起真实下单\/支付\/发送/);
  assert.match(html, /高风险动作仅演示确认门/);

  // The embedded JSON must parse cleanly and keep the real catalogue data.
  const m = html.match(/<script id="demo-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(m, 'embedded demo-data script block missing');
  const parsed = JSON.parse(m[1]);
  assert.equal(parsed.counts.capabilities, catalog.listCapabilities().length);
  assert.equal(parsed.counts.scenarios, scenarios.SCENARIOS.length);
});

test('channel/verify hints are honest per layer', () => {
  const capOf = (id) => catalog.getCapability(id);
  assert.match(demo.verifyHint(capOf('doc.docx')), /SHA-256/);
  assert.match(demo.verifyHint(capOf('svc.ride.hail')), /闸门/);
  assert.match(demo.channelLabel(capOf('svc.feishu')), /形态 B/);
  assert.match(demo.channelLabel(capOf('device.system.torch')), /设备腿/);
});
