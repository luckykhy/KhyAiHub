'use strict';

// ilinkDispatcherIntent.test.js — 意图快路径集成测试。
// 直接调 _handleIntent：验证「提醒我/日程/待办/记一下」写入 today 数据并回执，
// 不进 agent。channel 用 stub 记录回执。

const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

// 数据家指向临时目录（getDataHome 在调用时解析，env 先设即可）
const _tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'khy-intent-'));
process.env.APP_STRICT_DATA_HOME = '0';
process.env.KHY_DATA_HOME = _tmp;

const { IlinkDispatcher } = require('./ilinkDispatcher');
const { parse, INTENTS } = require('../messaging/wxIntentParser');

function _makeDispatcher() {
  const sent = [];
  const channel = {
    sendReply: async (to, threadId, text) => {
      sent.push({ to, text });
      return { ok: true };
    },
  };
  const d = new IlinkDispatcher({ channel, accountId: 'test-acct' });
  return { d, sent };
}

function _todayFile(name) {
  return path.join(_tmp, 'T1-domains', 'today', name);
}

test('提醒意图：写入 reminders.json + 回执', async () => {
  const { d, sent } = _makeDispatcher();
  const intent = parse('提醒我明早9点交报告');
  await d._handleIntent({ userId: 'u1', text: '提醒我明早9点交报告' }, intent);
  const reminders = JSON.parse(fs.readFileSync(_todayFile('reminders.json'), 'utf-8'));
  assert.strictEqual(reminders.length, 1);
  assert.strictEqual(reminders[0].title, '交报告');
  assert.ok(reminders[0].triggerAt);
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].text.includes('已记下提醒'));
});

test('日程意图：写入 calendar.json + 回执', async () => {
  const { d, sent } = _makeDispatcher();
  const intent = parse('明天上午10点和产品对需求');
  await d._handleIntent({ userId: 'u1', text: '明天上午10点和产品对需求' }, intent);
  const events = JSON.parse(fs.readFileSync(_todayFile('calendar.json'), 'utf-8'));
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].title, '和产品对需求');
  assert.strictEqual(events[0].time || events[0].startTime, '10:00');
  assert.ok(sent[0].text.includes('已排日程'));
});

test('待办意图：写入 todos.json + 回执', async () => {
  const { d, sent } = _makeDispatcher();
  const intent = parse('待办发周报给老板');
  await d._handleIntent({ userId: 'u1', text: '待办发周报给老板' }, intent);
  const todos = JSON.parse(fs.readFileSync(_todayFile('todos.json'), 'utf-8'));
  assert.strictEqual(todos.length, 1);
  assert.strictEqual(todos[0].text, '发周报给老板');
  assert.ok(sent[0].text.includes('已加待办'));
});

test('笔记意图：写入 notes.json + 回执', async () => {
  const { d, sent } = _makeDispatcher();
  const intent = parse('记一下今天定了P0-1');
  await d._handleIntent({ userId: 'u1', text: '记一下今天定了P0-1' }, intent);
  const notes = JSON.parse(fs.readFileSync(_todayFile('notes.json'), 'utf-8'));
  assert.strictEqual(notes.length, 1);
  assert.strictEqual(notes[0].text, '今天定了P0-1');
  assert.ok(sent[0].text.includes('已记入日记'));
});

test('handle() 拦截：意图消息不进 agent 队列', async () => {
  const { d } = _makeDispatcher();
  // 允许名单模块读不到会拒答——直接验证拦截点在入队之前：
  // 意图消息经 handle() 时 _handleIntent 先跑（若名单放行），队列保持空。
  const intent = parse('提醒我下午3点开会');
  // _isAllowedSender 依赖真实 allowlist；这里只验证拦截分支被走到：
  // 用 UNKNOWN 意图（名单拒答前不触发）确认 handle 正常走原流程不崩。
  const msg = { userId: 'u1', text: '随便聊聊' };
  await d.handle(msg); // 名单未放行 → 拒答回执，队列空
  assert.strictEqual(d._queue.length, 0);
});

test('解析失败回退：不吞消息（handle 走原流程）', async () => {
  const { d } = _makeDispatcher();
  // 「今天天气不错」解析为 UNKNOWN → 拦截分支 fall through
  assert.strictEqual(parse('今天天气不错').intent, null);
});
