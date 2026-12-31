/**
 * chatStopState.wiring.test.js — 「停止」与「回合中发送」两条交互契约的接线断言。
 *
 * 为什么值得单独一个文件：全仓**没有任何测试 import AIChat.vue** 或断言它的 script 段
 * （2026-11-27 实测），这正是 steps 被静默丢了好久而没人红、以及下面这些停止态缺陷
 * 能长期存在的原因。接线契约放在可测的地方，坏掉就会红。
 *
 * 本文件只做源码文本级断言（与 useProjects.wiring.test.js 同范式），不 import 组件：
 * AIChat.vue 是 5600+ 行的 SFC，import 它需要 stub 一堆浏览器全局，收益不抵成本。
 *
 * 三条契约：
 *   1. 按停止后不得整轮重发（最狠的那条：ESC 曾导致答案被擦掉 + 同一问题重问一遍）；
 *   2. 停止态独立于 loading，且 spinner/orb/输入框都不再显示「正在生成」；
 *   3. 回合进行中发送必须给人看得见的反馈，不许静默丢弃。
 */
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SRC = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'views', 'AIChat.vue'),
  'utf8'
);
// 发送按钮的 spinner 熄火写在子组件里，父组件只传 stopping。
const INPUT_BAR = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'views', 'components', 'ChatInputBar.vue'),
  'utf8'
);
// 状态球的 stopping 档在 AgentStatePanel 的 ORB_LABELS 里。
const STATE_PANEL = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'views', 'AgentStatePanel.vue'),
  'utf8'
);

// 只取非注释行：AIChat.vue 的注释里大量引用它自己的旧代码形态（作为「曾是这样」的说明），
// 直接对全文做负向断言会被自己的注释误伤。
const SRC_CODE = SRC.split('\n')
  .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
  .join('\n');

// 取某个函数体（从 `function name(` 起，到下一个顶层 `function ` 之前的最后一个 `}`）。
// 近似但对本文件的断言足够：所有目标函数都是顶层 function 声明。
function fnBody(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `AIChat.vue 里找不到 function ${name}`);
  const next = SRC.indexOf('\nfunction ', start + 10);
  return next < 0 ? SRC.slice(start) : SRC.slice(start, next);
}

test('按停止后不得走 wsClosed 的「整轮重发」分支', () => {
  // runAssistantTurn 里：wsClosed 分支会擦掉已生成内容并重新 sendMessageByStream。
  // 必须在它之前有一道 manualAbortRequested 闸，且该闸要早于 sendMessageByStream 的调用。
  const body = fnBody('runAssistantTurn');
  const wsClosedAt = body.indexOf('transportResult?.wsClosed');
  // 重发调用要取 wsClosed **之后**的那一次：catch(wsErr) 分支里也有一次同形状调用，
  // 用 indexOf 会先命中它，从而误判「重发在 wsClosed 之前」。
  const resendAt = body.indexOf('await sendMessageByStream(text, assistantMessage, attachmentIds)', wsClosedAt);
  assert.ok(wsClosedAt >= 0, 'wsClosed 分支应仍在（真断线时仍需回退 SSE）');
  assert.ok(resendAt > wsClosedAt, 'wsClosed 分支内应仍有一次重发（真断线时才走）');

  // 闸必须出现在 wsClosed 之前，并且带 return（否则拦了也继续往下走）。
  const guardAt = body.indexOf('if (manualAbortRequested) {', body.indexOf('transportResult?.cancelled'));
  assert.ok(guardAt >= 0 && guardAt < wsClosedAt,
    'wsClosed 分支之前必须有一道 manualAbortRequested 闸——否则 ESC 触发的兜底关socket 会被判成网络故障，导致答案被擦掉并整轮重发');
  const between = body.slice(guardAt, wsClosedAt);
  assert.match(between, /return;/, '该闸必须 return，不能只是记一笔');
});

test('WS 建连失败分支也不得在按停止后擦内容 + 重发', () => {
  const body = fnBody('runAssistantTurn');
  const catchAt = body.indexOf('} catch (wsErr) {');
  assert.ok(catchAt >= 0, 'catch (wsErr) 分支应仍在');
  const wipeAt = body.indexOf("assistantMessage.content = '';", catchAt);
  assert.ok(wipeAt > catchAt, '擦内容调用应仍在该 catch 内');
  const guardAt = body.indexOf('if (manualAbortRequested) {', catchAt);
  assert.ok(guardAt > catchAt && guardAt < wipeAt,
    'catch (wsErr) 里必须在擦内容之前判 manualAbortRequested');
});

test('sendMessageByStream 在 attempt 0 也检查 manualAbortRequested', () => {
  const body = fnBody('sendMessageByStream');
  const loopAt = body.indexOf('for (let attempt = 0');
  assert.ok(loopAt >= 0, 'attempt 循环应仍在');
  const guardAt = body.indexOf('if (manualAbortRequested) throw', loopAt);
  assert.ok(guardAt > loopAt, 'attempt 0 就必须设防，否则被 stop 后调进来仍会整轮重发');
  // 退避必须可中断： race 之后既有的那道检查才可能立刻生效。
  assert.match(body.slice(loopAt, guardAt), /Promise\.race/,
    '退避 sleep 必须可被 manualAbortRequested 打断');
});

test('停止态 stopping 独立于 loading，且由用户意图置位', () => {
  assert.match(SRC, /const stopping = ref\(false\);/, '应声明独立的 stopping ref');
  const stop = fnBody('stopGeneration');
  // 用户意图先置位，再去 abort / 发 stop 帧 / 起兜底定时器。
  const flagAt = stop.indexOf('stopping.value = true');
  assert.ok(flagAt >= 0, 'stopGeneration 必须置 stopping');
  for (const later of ['currentStreamAbortController.abort()', 'ws.send(JSON.stringify({ type: \'stop\' }))', '_cleanupWsTurn(']) {
    const at = stop.indexOf(later);
    if (at < 0) continue;
    assert.ok(flagAt < at, `stopping 置位必须早于 ${later}`);
  }
  // 兜底定时器必须有句柄并被 clearTimeout，否则健康的持久 socket 会在 2.5s 后被误关。
  assert.match(SRC, /clearTimeout\(_wsStopFallbackTimer\)/, '兜底定时器必须可取消');
});

test('setOrbState 在已停止时不许把 orb 覆写回 thinking/speaking', () => {
  const body = fnBody('setOrbState');
  assert.match(body, /if \(stopping\.value\) return;/,
    '没有这道闸，入站事件会把 orb 从 stopping 覆写回 speaking/thinking，用户以为没停掉');
});

test('finally 的收尾只加不减', () => {
  const body = fnBody('runAssistantTurn');
  const finallyAt = body.lastIndexOf('} finally {');
  assert.ok(finallyAt >= 0, 'finally 应仍在');
  const fin = body.slice(finallyAt);
  for (const must of [
    'loading.value = false',
    'stopping.value = false',
    '_stopWaitClock()',
    'orbState.value = \'idle\'',
    'settleOrphanSteps(',
    'persistActive()',
  ]) {
    assert.ok(fin.includes(must), `finally 必须仍包含 ${must}——提前停机不许省掉收尾`);
  }
});

test('spinner / 等待条 / 输入框都不再把停止态显示成「正在生成」', () => {
  // 等待条：stopping 时不再显示「等待回复 · 已等待 Ns」。
  assert.match(SRC, /v-if="loading && !stopping"/, '等待条必须在 stopping 时让位');
  assert.match(SRC, /v-else-if="stopping"/, '应有一条独立的 stopping 行');
  assert.match(SRC, /正在停止/, 'stopping 行要有明确文案');
  // 发送按钮的 spinner 熄火，但停止按钮仍可见（这一轮还没真结束）。
  assert.match(INPUT_BAR, /:loading="loading && !stopping"/,
    '发送按钮 spinner 必须在 stopping 时熄灭（写在 ChatInputBar.vue）');
  assert.match(INPUT_BAR, /stopping: \{ type: Boolean/, 'ChatInputBar 应声明 stopping prop');
  // orb 有 stopping 标签。
  assert.match(STATE_PANEL, /stopping: \(s\) =>/, 'AgentStatePanel 的 ORB_LABELS 应有 stopping 档');
});

test('Esc 在输入框聚焦时也能停止（旧代码只认非 INPUT/TEXTAREA）', () => {
  const body = fnBody('handleGlobalKeyDown');
  assert.match(body, /e\.key === 'Escape'/, '应处理 Escape');
  const escAt = body.indexOf("e.key === 'Escape'");
  assert.ok(body.slice(escAt).includes('stopGeneration()'), 'Escape 必须调到 stopGeneration');
  // 不能把 Escape 塞进 F2 那个「仅非 INPUT/TEXTAREA」的门里。
  const f2At = body.indexOf("e.key === 'F2'");
  assert.ok(escAt > f2At, 'Escape 分支应与 F2 分支平级，不被 INPUT/TEXTAREA 门槛挡掉');
});

test('停止结论与完成结论分档，执行过程标签不把所有状态染成同一色', () => {
  // 用户按停止是「已停止」而不是绿色的「完成」——两者在 thinking-panel 里必须一眼分开。
  assert.ok(!/addThinkingLog\('done', '已按用户请求停止生成'\)/.test(SRC_CODE));
  assert.ok((SRC_CODE.match(/addThinkingLog\('cancelled', '已按用户请求停止生成'\)/g) || []).length >= 4);
  const tagType = fnBody('thinkingTagType');
  const typeText = fnBody('thinkingTypeText');
  assert.match(tagType, /type === 'cancelled'.*return 'warning'/);
  assert.match(typeText, /type === 'cancelled'.*return '已停止'/);
  assert.match(typeText, /type === 'unknown'.*return '未返回'/);
  assert.match(typeText, /type === 'thinking'.*return '思考'/);
  assert.match(typeText, /type === 'status'.*return '状态'/);
});

test('回合进行中发送必须给可见反馈，不许静默丢弃', () => {
  const body = fnBody('sendMessage');
  assert.ok(!/\(!text && !attachmentIds\.length\) \|\| loading\.value\) return/.test(SRC_CODE),
    '空内容与「回合进行中」不许再塞进同一个静默 return');
  assert.match(body, /showWarning\('上一轮回复还在生成中/, 'loading 时必须给一句 warning');
  // clear() 仍在该守卫之后（保持「拒发则不清输入」的既有行为）。
  const guardAt = body.indexOf('上一轮回复还在生成中');
  const clearAt = body.indexOf('chatInputBarRef.value?.clear()');
  assert.ok(guardAt < clearAt, '守卫应仍在 clear() 之前，用户输入不被吞');
});
