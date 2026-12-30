'use strict';

/**
 * 统一会话管理：改名标记与续写保留。
 *
 * 钉住两件事：
 *   1. renameSession 写入 metadata.titleSource='user'；
 *   2. 任一端后续续写（_persistLiveSession）不得用自动标题覆盖用户改过的标题，
 *      且既存 metadata（source/adapter 等跨端管理标记）必须合并保留而不是抹掉。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-title-preserve-'));
const home = path.join(tmp, '.khy');
fs.mkdirSync(home, { recursive: true });
process.env.KHY_PROJECT_DATA_HOME = home;
process.env.KHY_DATA_HOME = home;
process.env.KHY_DISABLE_SESSION_PERSIST = '0';
process.env.KHY_SESSION_TRIVIAL_SKIP = '0';

const sp = require('../../src/services/sessionPersistence');
const aiSession = require('../../../../../../terminal/src/cli/aiSession');
const chatState = require('../../../../../../terminal/src/cli/aiChatState');
const localState = require('../../src/services/aiLocalState');

test.after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const drain = () => new Promise((r) => setImmediate(() => setImmediate(r)));

const FOUR_MSGS = [
  { role: 'user', content: '请帮我排查一个登录接口问题' },
  { role: 'assistant', content: '好的，先看日志。' },
  { role: 'user', content: '日志里返回了 500' },
  { role: 'assistant', content: '已定位。' },
];

test('renameSession 标记用户标题；后续续写保留标题并合并 metadata', async () => {
  const id = 'title-lock-case';
  sp.persistSession(id, {
    title: '原始标题',
    model: 'm1',
    messages: [{ role: 'user', content: '请帮我排查一个登录接口问题' }],
    metadata: { cwd: process.cwd(), source: { type: 'manual' } },
  });
  assert.equal(sp.renameSession(id, '我改的标题'), true);
  assert.equal(sp.loadSessionMeta(id).metadata.titleSource, 'user');

  aiSession.setAiSessionDeps({ _getModelInfo: () => ({ model: 'm2', adapter: 'API 云端服务' }) });
  localState.liveSessionId = id;
  chatState.messages = FOUR_MSGS;
  assert.equal(aiSession._persistLiveSession(), 'persisted');
  await drain();

  const after = sp.restoreSession(id);
  assert.equal(after.title, '我改的标题', '用户手动标题不得被自动标题覆盖');
  const meta = sp.loadSessionMeta(id).metadata;
  assert.equal(meta.titleSource, 'user', 'titleSource 必须随 metadata 合并保留');
  assert.deepEqual(meta.source, { type: 'manual' }, '既有 source 标记不得被续写抹掉');
  assert.equal(meta.adapter, 'API 云端服务', 'adapter 跟随最新一轮');
});

test('未手动改名时仍按首条用户消息生成标题', async () => {
  const id = 'auto-title-case';
  sp.persistSession(id, {
    title: '',
    model: 'm1',
    messages: [],
    metadata: { cwd: process.cwd() },
  });
  aiSession.setAiSessionDeps({ _getModelInfo: () => ({ model: 'm1', adapter: 'API 云端服务' }) });
  localState.liveSessionId = id;
  chatState.messages = FOUR_MSGS;
  assert.equal(aiSession._persistLiveSession(), 'persisted');
  await drain();
  const after = sp.restoreSession(id);
  assert.ok(after && after.title && after.title.length > 0, '未手动改名时必须生成非空标题');
  assert.notEqual(sp.loadSessionMeta(id).metadata.titleSource, 'user');
});
