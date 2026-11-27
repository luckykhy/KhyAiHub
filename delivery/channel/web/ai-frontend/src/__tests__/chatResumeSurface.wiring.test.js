/**
 * chatResumeSurface.wiring.test.js — 「断点续接」在网页侧可见、可点、且不发错命令。
 *
 * 背景（2026-11-27 实测）：用户抱怨「网络异常 / token 不够时一次全部回滚，前面的工作
 * 白费」。但那个机制**已经存在，而且网页聊天就在跑它**：
 *   · `toolUseLoopCore.js:3343-3351` 出错分支 `succeededExecuted > 0` 时走
 *     `_salvageToolResults`——没有任何回滚，文件原样留在磁盘上；
 *   · `continuation.js` 的 `NON_RESUMABLE_ERROR_TYPES` 不含 `network` / `rate_limit`，
 *     所以这两类**可续接**：自动 resume 2 轮，耗尽后给 `continueHint`；
 *   · `aiChatCore.js:2051-2063` 的 `isContinuationCommand("继续")` 重注入原始任务 +
 *     `_buildResumePlanPrompt(lastExecutionPlan.steps)`——注释写的就是这个设计意图；
 *   · 网页走的是同一条代码（aiManagementServer → cli/ai → aiManagementChatHttp）。
 *
 * 真正的缺口只有一个：**SSE 的 done 事件以前只转发 content/model/adapter/usage/structured，
 * 把 `resumable` / `continueHint` 丢了**，于是用户看到一堵散文，不知道可以说「继续」。
 *
 * 本文件钉住这条链路不断。其中「按钮必须发命令词而不是描述句」是最重要的一条——
 * 发错文案会主动毁掉断点锚点（见下）。
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// __tests__ → src → ai-frontend → web → channel → delivery → 仓库根（6 层）。
const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', '..', '..', '..'
);
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const CHAT_HTTP = read('runtime/node/backend/src/services/aiManagementChatHttp.js');
const LOOP_CORE = read('runtime/node/backend/src/services/tool/toolUseLoopCore.js');
const CONTINUATION = read('runtime/node/backend/src/services/domain/query/query/continuation.js');
const AIChat = read('delivery/channel/web/ai-frontend/src/views/AIChat.vue');
const AIChat_CODE = AIChat.split('\n')
  .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
  .join('\n');

test('后端确实产出 resumable / continueHint（前提：机制存在）', () => {
  assert.match(LOOP_CORE, /resumable: _errResumable/, 'toolUseLoopCore 必须产出 resumable');
  assert.match(LOOP_CORE, /continueHint: _errResumable \? _continuation\.CONTINUE_HINT : null/,
    'toolUseLoopCore 必须产出 continueHint');
  // 用户点名的两类失败必须可续接（不在不可续接名单里）。
  assert.match(CONTINUATION, /NON_RESUMABLE_ERROR_TYPES/, '应有不可续接名单');
  for (const t of ['network', 'rate_limit']) {
    assert.ok(!new RegExp(`'${t}'`).test(CONTINUATION.match(/NON_RESUMABLE_ERROR_TYPES[^\n]*\n(?:[^\n]*\n){0,12}/)[0]),
      `${t} 不该在 NON_RESUMABLE_ERROR_TYPES 里——它是可续接的`);
  }
});

test('SSE done 事件必须透传 resumable / continueHint（本轮修的缺口）', () => {
  // 修前只转发 content/model/adapter/usage/structured，这两个字段被丢掉。
  // 实现刻意抽成模块级 resumeFieldsOf()：handleChatStreamHttp 的函数体是
  // check-file-ratchet 盯着的最大块，往里加行会新增一条 HARD FAIL。
  const doneAt = CHAT_HTTP.indexOf("type: 'done'");
  assert.ok(doneAt >= 0, '应有 done 事件');
  const block = CHAT_HTTP.slice(doneAt, doneAt + 500);
  assert.match(block, /\.\.\.resumeFieldsOf\(result\)/, 'done 事件必须展开 resumeFieldsOf(result)');
  assert.match(CHAT_HTTP, /function resumeFieldsOf\(result\) \{/, '应有 resumeFieldsOf 模块级函数');
  const fnAt = CHAT_HTTP.indexOf('function resumeFieldsOf(result)');
  const fn = CHAT_HTTP.slice(fnAt, fnAt + 400);
  assert.match(fn, /result\.resumable/, 'resumeFieldsOf 必须读 result.resumable');
  assert.match(fn, /continueHint: result\.continueHint/, '并带上 continueHint');
});

test('前端 done 处理器必须把续接提示落到消息上', () => {
  // 同样抽成模块级 applyResumeHint()：handleStreamEvent 落在 AIChat.vue 3023–3642
  // 那个由 exportAsHtml 的 HTML 模板串造出来的 618 行幻影函数里，加一行就破 maxFuncLines。
  assert.match(AIChat_CODE, /applyResumeHint\(assistantMessage, payload\)/,
    'done 分支应调 applyResumeHint');
  assert.match(AIChat_CODE, /function applyResumeHint\(assistantMessage, payload\) \{/,
    '应有 applyResumeHint 模块级函数');
  const fnAt = AIChat_CODE.indexOf('function applyResumeHint(assistantMessage, payload)');
  const fn = AIChat_CODE.slice(fnAt, fnAt + 400);
  assert.match(fn, /payload\.resumable/, 'applyResumeHint 必须读 payload.resumable');
  assert.match(fn, /assistantMessage\.resumeHint = String\(/, '并把提示写进消息');
});

test('「继续」按钮必须发命令词，绝不能发描述句（否则毁掉断点锚点）', () => {
  // continuation.js 的正则只认固定词组且 ≤30 字；不匹配的长句会落到 aiChatCore 的
  // `else if (processedMessage.trim().length > 5)`，把 lastSubstantivePrompt 覆写掉。
  const fn = AIChat_CODE.slice(AIChat_CODE.indexOf('async function resumeFromBreakpoint('));
  assert.match(fn, /await sendMessage\('继续'\)/,
    '必须发字面量「继续」——发「从第 N 步继续」这类句子会毁掉 lastSubstantivePrompt 锚点');
  // 模板里的按钮文案也必须是命令词本身。
  assert.match(AIChat, /@click="resumeFromBreakpoint\(msg\)"\s*\n\s*>继续</,
    '按钮文案应是「继续」这个命令词，不是描述句');
});

test('resumeFromBreakpoint 在回合进行中要拒发（与 sendMessage 同一纪律）', () => {
  const fn = AIChat_CODE.slice(AIChat_CODE.indexOf('async function resumeFromBreakpoint('));
  const end = fn.indexOf('async function sendMessage(');
  const body = end < 0 ? fn : fn.slice(0, end);
  assert.match(body, /if \(loading\.value\) \{/, 'loading 中必须拒发');
  assert.match(body, /showWarning\(/, '且要给人一句 warning，不能静默');
});

test('模板要有续接提示的落点且用了 token 化的颜色', () => {
  assert.match(AIChat, /v-if="msg\.resumable"/, '应有 msg.resumable 的门');
  assert.match(AIChat, /chat-resume-note/, '应有续接提示的样式类');
  // W3 禁裸 hex：颜色只能走 var()。
  const styleAt = AIChat.indexOf('.chat-resume-note');
  const style = AIChat.slice(styleAt, styleAt + 400);
  assert.ok(!/color:\s*#[0-9a-fA-F]{3,6}/.test(style), 'CSS 颜色必须走 var()，不许裸 hex');
});
