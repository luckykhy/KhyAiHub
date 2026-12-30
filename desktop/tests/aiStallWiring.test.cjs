'use strict';

// 静默看门狗的**接线契约**（源码级，不启 Electron）。
//
// 为什么要这一层：aiStallWatchdog.ts 自己的单测只能证明「计时与阶段判定」对，
// 证明不了 main 有没有把它接在正确的位置上。历史教训（P1 模型列表 / 请求生命周期）
// 反复是同一类问题：叶子写对了，接线漏一处就整条机制静默失效。
// 这里钉住五条顺序/存在性不变量，改 main 时一旦破坏立即红：
//   1) 起手：hostProcess.send(ai.generate) 之后才 arm（本地解析耗时不算上游头上）；
//   2) 终局：ai.result 分支里先 disarm 再 settle（反序会迟到 abort 一个已结束的请求）；
//   3) 到点：onStall 先判在途再 abort（墙钟/关窗/host 退出可能已先结算）；
//   4) 活动：chunk / toolCall / toolResult / turn 四类喂 touch，sessionState 走 hold/resume；
//   5) 批量收口：host 退出 / 关窗 / 用户停止三处都 retainOnly 对账；
//   6) 提示阈值与看门狗默认预算同源（UI 说 120s，叶子默认就必须是 120s）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const mainSrc = readFileSync(join(root, 'src', 'main', 'index.ts'), 'utf8');
const watchdogSrc = readFileSync(join(root, 'src', 'main', 'aiStallWatchdog.ts'), 'utf8');
const composerSrc = readFileSync(
  join(root, 'src', 'renderer', 'components', 'composer', 'Composer.tsx'),
  'utf8',
);

function indexOfOrFail(haystack, needle, label) {
  const at = haystack.indexOf(needle);
  assert.notEqual(at, -1, `源码里找不到 ${label}：${needle}`);
  return at;
}

test('W1 起手：arm 在 ai.generate 下发之后，并带上钉选通道', () => {
  const send = indexOfOrFail(mainSrc, "hostProcess.send({ type: 'ai.generate', id, prompt, options })", 'ai.generate 下发');
  const arm = indexOfOrFail(mainSrc, 'aiStallWatchdog.arm(id', 'arm 调用');
  assert.ok(arm > send, 'arm 必须晚于下发：工作区/设置解析耗时不该算首 token 预算');
  assert.ok(arm - send < 700, 'arm 应紧跟下发（同一段流程内）');
  const armCall = mainSrc.slice(arm, arm + 320);
  assert.match(armCall, /pinnedAdapter/, 'arm 必须登记钉选通道，否则到点文案说不出「钉选不级联」');
  assert.match(armCall, /options\.userPinnedAdapter === true/, '只有用户显式钉选才登记（env pin 仍可级联）');
});

test('W2 终局：ai.result 分支先 disarm 再 settle', () => {
  const resultBranch = indexOfOrFail(mainSrc, "if (m.type === 'ai.result') {", 'ai.result 分支');
  const tail = mainSrc.slice(resultBranch, resultBranch + 600);
  const disarm = tail.indexOf('aiStallWatchdog.disarm(m.id)');
  const settle = tail.indexOf('aiRequests.settle(m.id, m as AiRequestSettlement)');
  assert.ok(disarm !== -1, 'ai.result 分支必须 disarm 看门狗');
  assert.ok(settle !== -1, 'ai.result 分支必须结算请求');
  assert.ok(disarm < settle, '必须 disarm 在 settle 之前，否则迟到计时器会再 abort 一次');
});

test('W3 到点：onStall 先判在途再 abort，且 abort 早于 settle', () => {
  const onStall = indexOfOrFail(mainSrc, 'onStall: (fire) => {', 'onStall 回调');
  const body = mainSrc.slice(onStall, onStall + 1200);
  const guard = body.indexOf('if (!aiRequests.has(fire.id)) return');
  const abort = body.indexOf('abortHostAiRequest(fire.id)');
  const settle = body.indexOf('aiRequests.settle(fire.id');
  assert.ok(guard !== -1, 'onStall 必须守在途闸（墙钟可能已先结算）');
  assert.ok(abort !== -1 && settle !== -1, 'onStall 必须 abort + settle');
  assert.ok(guard < abort, '在途判定必须早于 abort');
  assert.ok(abort < settle, 'abort 早于 settle：先断上游再解锁界面');
});

test('W4 活动：三类真实交付喂 touch，sessionState 走 hold/resume，ai.turn 刻意不算', () => {
  const block = mainSrc.slice(
    indexOfOrFail(mainSrc, '静默看门狗吃同一批事件', '活动接线注释'),
  );
  const tail = block.slice(0, 900);
  assert.match(tail, /m\.state === 'requires_action'\)\s*aiStallWatchdog\.hold/, 'requires_action 必须停表');
  assert.match(tail, /m\.state === 'running'\)\s*aiStallWatchdog\.resume/, 'running 必须复表');
  for (const type of ['ai.chunk', 'ai.toolCall', 'ai.toolResult']) {
    assert.ok(tail.includes(`m.type === '${type}'`), `${type} 必须参与活动判定`);
  }
  assert.ok(
    !/m\.type === 'ai\.turn'[\s\S]{0,120}aiStallWatchdog\.touch/.test(tail),
    'ai.turn 不能喂 touch：turn 起手就发一帧，会把首 token 预算换成流空闲预算',
  );
  const touchAt = tail.indexOf('aiStallWatchdog.touch(m.id)');
  assert.ok(touchAt !== -1, '真实交付事件必须触发 touch');
  // touch 必须落在「三类事件」的判断里，而不是 sessionState 分支里
  const branchIf = tail.lastIndexOf('} else if (', touchAt);
  assert.ok(branchIf !== -1, 'touch 必须在 else-if 的活动分支内');
});

test('W5 批量收口：host 退出 / 关窗 / 用户停止三处都 retainOnly 对账', () => {
  const retainCount = mainSrc.split('aiStallWatchdog.retainOnly((id) => aiRequests.has(id))').length - 1;
  assert.ok(retainCount >= 3, `三处收口都要对账，实测只有 ${retainCount} 处`);
  // 每一处都必须排在对应结算之后
  for (const anchor of [
    'aiRequests.failAll({',
    "aiRequests.abortWindow(win, abortHostAiRequest, {",
    'aiRequests.abortWindow(senderWin, abortHostAiRequest, {',
  ]) {
    const at = indexOfOrFail(mainSrc, anchor, anchor);
    const after = mainSrc.slice(at, at + 600);
    assert.ok(after.includes('aiStallWatchdog.retainOnly('), `${anchor} 之后必须对账看门狗`);
  }
});

test('W6 UI 提示阈值与看门狗默认预算同源（120s / 180s）', () => {
  assert.match(watchdogSrc, /STALL_DEFAULT_FIRST_TOKEN_MS = 120_000/, '首 token 默认预算被改了吗？');
  assert.match(watchdogSrc, /STALL_DEFAULT_IDLE_MS = 180_000/, '流空闲默认预算被改了吗？');
  assert.ok(
    composerSrc.includes('上游 120s 内无任何响应将自动中止并提示重试'),
    '在途条必须告诉用户到期时间，且数字与 STALL_DEFAULT_FIRST_TOKEN_MS 一致',
  );
});

test('W7 看门狗默认开，且提供关停与两个阈值 env', () => {
  assert.match(watchdogSrc, /STALL_WATCHDOG_ENV = 'KHY_DESKTOP_STALL_WATCHDOG'/);
  assert.match(watchdogSrc, /STALL_FIRST_TOKEN_ENV = 'KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS'/);
  assert.match(watchdogSrc, /STALL_IDLE_ENV = 'KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS'/);
  assert.match(watchdogSrc, /this\.enabled = !isOff\(env\[STALL_WATCHDOG_ENV\]\)/, '缺省必须是「开」');
});
