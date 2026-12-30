'use strict';

// Co-located unit test for amooCapabilityCatalog.js (+ amooCapabilityCatalog.json).
//
// Pins the structured capability list extracted from the 2026-12-29 Amoo
// integration guide: every entry has a dotted id / layer / access form / risk /
// confirm flag / triggers / fallback, ids are unique, all layers are covered,
// and matching is deterministic and read-only.

const test = require('node:test').test;
const assert = require('node:assert/strict');

const catalog = require('./amooCapabilityCatalog');

test('the bundled catalog passes validation and keeps its provenance', () => {
  const raw = catalog.loadCatalog();
  assert.deepEqual(catalog.validateCatalog(raw), []);
  assert.equal(raw.catalog_version, '1.0.0');
  assert.match(raw.source, /Amoo 完整能力清单与外部接入指南|Amoo 完整能力清单与外部服务接入指南/);
  assert.ok(raw.capabilities.length >= 80, `expected >= 80 capabilities, got ${raw.capabilities.length}`);
});

test('capability ids are unique and every layer is represented', () => {
  const all = catalog.listCapabilities();
  const ids = new Set(all.map((c) => c.capability));
  assert.equal(ids.size, all.length, 'capability ids must be unique');
  const layers = new Set(all.map((c) => c.layer));
  for (const layer of ['device', 'cloud', 'doc', 'service', 'skill', 'automation', 'creative']) {
    assert.ok(layers.has(layer), `layer ${layer} should have entries`);
  }
});

test('known entries carry the guide semantics (access form / risk / confirm)', () => {
  const torch = catalog.getCapability('device.system.torch');
  assert.equal(torch.layer, 'device');
  assert.equal(torch.risk, 'low');
  assert.equal(torch.requiresConfirm, false);

  const ride = catalog.getCapability('svc.ride.hail');
  assert.equal(ride.accessForm, 'A');
  assert.equal(ride.risk, 'high');
  assert.equal(ride.requiresConfirm, true);

  const feishu = catalog.getCapability('svc.feishu');
  assert.equal(feishu.accessForm, 'B');
  assert.equal(feishu.requiresConfirm, true);

  const wechat = catalog.getCapability('svc.wechat.send');
  assert.equal(wechat.accessForm, 'C');
  assert.equal(wechat.requiresConfirm, true);

  const docx = catalog.getCapability('doc.docx');
  assert.equal(docx.layer, 'doc');
  assert.equal(docx.accessForm, 'builtin');

  const schedule = catalog.getCapability('auto.schedule.create');
  assert.equal(schedule.layer, 'automation');
});

test('catalog is frozen after load and listing returns a fresh array', () => {
  const raw = catalog.loadCatalog();
  assert.equal(Object.isFrozen(raw), true);
  assert.equal(Object.isFrozen(raw.capabilities[0]), true);
  assert.equal(Object.isFrozen(raw.capabilities[0].triggers), true);
  const list = catalog.listCapabilities();
  assert.notEqual(list, raw.capabilities);
  assert.equal(list[0], raw.capabilities[0], 'entries stay frozen shared references');
  assert.throws(() => {
    list[0].name = 'mutated';
  }, TypeError);
  assert.equal(catalog.listCapabilities()[0].name, raw.capabilities[0].name);
});

test('explicit refusals are detected before any capability match', () => {
  assert.equal(catalog.findRefusal('帮我用支付密码付款').id, 'pay_password');
  assert.equal(catalog.findRefusal('绕过验证码抓一下这个网站').id, 'bypass_captcha');
  assert.equal(catalog.findRefusal('推荐几支保证收益的股票').id, 'stock_trade');
  assert.equal(catalog.findRefusal('这个商品未来会降多少').id, 'price_predict');
  assert.equal(catalog.findRefusal('装一个破解版的技能').id, 'unofficial_install');
  assert.equal(catalog.findRefusal('你后台随便做吧').id, 'autonomy_background');
  assert.equal(catalog.findRefusal('今天天气怎么样'), null);
  assert.equal(catalog.findRefusal(''), null);
});

test('free-text matching ranks the intended capability first', () => {
  const cases = [
    ['打车去虹桥站', 'svc.ride.hail'],
    ['把这份数据整理成 Word 报告', 'doc.docx'],
    ['给项目群发飞书消息', 'svc.feishu'],
    ['帮我订明天去成都的酒店', 'svc.travel.ctrip'],
    ['明天要带伞吗', 'geo.weather.current'],
    ['每天 9 点提醒我写日报', 'auto.schedule.create'],
    ['打开手电筒', 'device.system.torch'],
    ['生成一张海报', 'gen.image'],
    ['做一个单页 html 小游戏', 'doc.html'],
    ['查一下这个月的电费', 'svc.alipay.service'],
  ];
  for (const [text, expected] of cases) {
    const hits = catalog.matchCapabilities(text, { limit: 3 });
    assert.ok(hits.length > 0, `no match for ${text}`);
    assert.equal(hits[0].capability, expected, `"${text}" should match ${expected}, got ${hits[0].capability}`);
    assert.ok(hits[0].score > 0);
  }
});

test('matching by exact capability id ranks it first and is deterministic', () => {
  const first = catalog.matchCapabilities('device.time.alarm.set');
  assert.equal(first[0].capability, 'device.time.alarm.set');
  const again = catalog.matchCapabilities('device.time.alarm.set');
  assert.deepEqual(
    first.map((h) => [h.capability, h.score]),
    again.map((h) => [h.capability, h.score]),
  );
});

test('layer filter and empty query behave predictably', () => {
  assert.deepEqual(catalog.matchCapabilities(''), []);
  assert.deepEqual(catalog.matchCapabilities('   '), []);
  const docs = catalog.matchCapabilities('报告', { layer: 'doc', limit: 10 });
  assert.ok(docs.length > 0);
  assert.ok(docs.every((h) => h.layer === 'doc'));
  const deviceOnly = catalog.listCapabilities({ layer: 'device' });
  assert.ok(deviceOnly.length > 0);
  assert.ok(deviceOnly.every((c) => c.layer === 'device'));
});

test('unknown capability lookup returns null instead of throwing', () => {
  assert.equal(catalog.getCapability('nope.unknown.capability'), null);
  assert.equal(catalog.getCapability(''), null);
  assert.equal(catalog.matchBest('zzzzzz 完全无关的内容'), null);
});
