'use strict';

// Co-located unit test for amooCapabilityScenarios.js (+ the guide §11 table).
//
// Pins the exact utterances from 《Amoo 完整能力清单与外部服务接入指南》§11:
// every utterance must resolve (top-1) to the capability the scenario declares,
// so a clickable demo can never silently demonstrate the wrong capability.

const test = require('node:test').test;
const assert = require('node:assert/strict');

const scenarios = require('./amooCapabilityScenarios');
const catalog = require('./amooCapabilityCatalog');

test('scenario list is frozen, ids are unique, and every capability exists', () => {
  assert.ok(scenarios.SCENARIOS.length >= 19, 'the guide §11 table has 17 rows / 19 utterances');
  const ids = new Set();
  for (const sc of scenarios.SCENARIOS) {
    assert.ok(sc.id && typeof sc.id === 'string');
    assert.equal(ids.has(sc.id), false, `duplicate scenario id: ${sc.id}`);
    ids.add(sc.id);
    assert.ok(sc.text && sc.text.trim(), `scenario ${sc.id} has no utterance`);
    assert.ok(sc.group && sc.title, `scenario ${sc.id} missing group/title`);
    const cap = catalog.getCapability(sc.capability);
    assert.ok(cap, `scenario ${sc.id} points to unknown capability ${sc.capability}`);
  }
});

test('every guide §11 utterance matches its declared capability as top-1', () => {
  for (const sc of scenarios.SCENARIOS) {
    const hits = catalog.matchCapabilities(sc.text, { limit: 3 });
    assert.ok(hits.length > 0, `no match for 「${sc.text}」`);
    assert.equal(
      hits[0].capability,
      sc.capability,
      `「${sc.text}」 matched ${hits[0].capability}, expected ${sc.capability}`,
    );
  }
});

test('all guide §11 quick-reference rows are represented', () => {
  const texts = new Set(scenarios.SCENARIOS.map((s) => s.text));
  const required = [
    '打开手电筒',
    '明天 7 点叫我',
    '给张伟发短信说晚到十分钟',
    '找去年在海边的照片',
    '明天要带伞吗',
    '导航去公司',
    '打车去虹桥站',
    '下周五去成都，帮我看看机票和酒店',
    '这两款耳机哪个划算',
    '查一下这个月电费',
    '附近有什么好喝的奶茶券',
    '在项目群发条通知',
    '订明天下午的会议室',
    '看一下这只票今天的资金流向',
    '把这份数据整理成报告，出 Word',
    '把这个 PDF 拆成两半',
    '把上个月的旅行照片剪成 vlog',
    '每天 9 点给我今日要闻',
    '技能市场里搜一下某某平台解析',
  ];
  for (const text of required) {
    assert.ok(texts.has(text), `missing guide §11 utterance: ${text}`);
  }
});

test('listScenarios and getScenario return copies, not the frozen source entries', () => {
  const list = scenarios.listScenarios();
  assert.notEqual(list, scenarios.SCENARIOS);
  assert.notEqual(list[0], scenarios.SCENARIOS[0]);
  const copy = scenarios.getScenario('ride');
  assert.equal(copy.text, '打车去虹桥站');
  copy.text = 'mutated';
  assert.equal(scenarios.getScenario('ride').text, '打车去虹桥站');
  assert.equal(scenarios.getScenario('nope'), null);
});
