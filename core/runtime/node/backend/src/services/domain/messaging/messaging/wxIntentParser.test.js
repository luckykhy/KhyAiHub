'use strict';

// wxIntentParser.test.js — 意图解析 smoke（entry-buffer/functional-unit 同目录测试要求）。

const test = require('node:test');
const assert = require('assert');

const { parse, INTENTS } = require('./wxIntentParser');

test('提醒意图：明早9点', () => {
  const r = parse('提醒我明早9点交报告');
  assert.strictEqual(r.intent, INTENTS.REMINDER);
  assert.strictEqual(r.title, '交报告');
  assert.strictEqual(r.time, '09:00');
  assert.ok(r.triggerAt);
});

test('提醒意图：数字时间', () => {
  const r = parse('提醒我明天14:30开会');
  assert.strictEqual(r.intent, INTENTS.REMINDER);
  assert.strictEqual(r.time, '14:30');
});

test('提醒意图：下午3点 → 15:00', () => {
  const r = parse('提醒我今天下午3点定稿方案');
  assert.strictEqual(r.intent, INTENTS.REMINDER);
  assert.strictEqual(r.time, '15:00');
  assert.strictEqual(r.title, '定稿方案');
});

test('日程意图：裸日期开头', () => {
  const r = parse('明天上午10点和产品对需求');
  assert.strictEqual(r.intent, INTENTS.CALENDAR);
  assert.strictEqual(r.title, '和产品对需求');
  assert.strictEqual(r.time, '10:00');
  assert.ok(r.date);
});

test('日程意图：前缀词', () => {
  const r = parse('日程：后天15:00体检');
  assert.strictEqual(r.intent, INTENTS.CALENDAR);
  assert.strictEqual(r.time, '15:00');
});

test('日程意图：裸日期 + 下午3点', () => {
  const r = parse('明天下午3点和老板对预算');
  assert.strictEqual(r.intent, INTENTS.CALENDAR);
  assert.strictEqual(r.time, '15:00');
  assert.strictEqual(r.title, '和老板对预算');
});

test('待办意图', () => {
  const r = parse('待办发周报给老板');
  assert.strictEqual(r.intent, INTENTS.TODO);
  assert.strictEqual(r.text, '发周报给老板');
});

test('笔记意图', () => {
  const r = parse('记一下今天定了P0-1');
  assert.strictEqual(r.intent, INTENTS.NOTE);
  assert.strictEqual(r.text, '今天定了P0-1');
});

test('无法解析返回 UNKNOWN', () => {
  assert.strictEqual(parse('今天天气不错').intent, null);
  assert.strictEqual(parse('').intent, null);
  assert.strictEqual(parse(null).intent, null);
});
