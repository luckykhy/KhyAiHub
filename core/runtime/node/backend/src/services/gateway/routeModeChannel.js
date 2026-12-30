'use strict';

/**
 * routeModeChannel — 请求级 routeMode 的 requestId 键控 side-channel（备选设计 B）。
 *
 * 为什么存在：daemon → chat() → aiMessageBuilder 的 `gw.generate(prompt, {…})` 是白名单
 * 装配，options.routeMode 自定义键到不了 generate()（aiChatCore.js:357 批注「该文件属他批
 * 禁改」；2026-11-28 维护者裁决不授权 aiChatCore.js:1675 与 aiMessageBuilder.js:708 两处
 * 加键——裁决理由：aiChatCore 工作树另有在飞批次，两文件属打包授权）。requestId 是白名单里
 * **已有**的键（aiMessageBuilder.js:708），故以它为键侧载：daemon 三站（WS / SSE / 非流式
 * fallback）chat 调用前 set、finally clear；generate 读取点先看 options.routeMode（主案
 * 形态——日后禁令解除、白名单加键即自动生效，本通道靠 || 短路退居兜底），未命中才 peek。
 *
 * 为什么读是**非破坏**的（peek 而非 take）：同一 requestId 下 chat() 会连跑**多趟** generate
 * （strict 失败重试 aiChatCore.js:3514、自动续写 :3978——KHY_EMPTY_AUTO_CONTINUE 默认开），
 * daemon 一次 run() 包全部趟；破坏性读取会让第二趟起查不到键、静默回退 env 档，同一轮样本
 * 档位不一致，升 S3 后重试/续写趟会真的丢用户所选档。键的生命周期唯一属主是 run() 的
 * finally clear（requestId 每轮唯一，无重放面），读取方不需要（也不得）替它删。
 *
 * 容量护栏：正常路径 set/clear 成对（clear 挂 finally 必达），仍兜底上限，防任何遗漏
 * clear 的路径把 Map 撑爆；溢出丢最旧（最早入场的请求多半早已离开 generate）。
 *
 * 契约：纯内存、零 IO、绝不抛；falsy requestId 一律 no-op（无键可挂，宁缺勿错，
 * 该请求回 env 档名）。
 */

const _MAX = 512;
const _map = new Map();

function set(requestId, src) {
  try {
    const key = String(requestId || '').trim();
    if (!key) return;
    const { routeModeOf } = require('./routeModeOf');
    const mode = routeModeOf(src && src.routeMode);
    if (!mode) return;
    if (_map.size >= _MAX) {
      _map.delete(_map.keys().next().value);
    }
    _map.set(key, mode);
  } catch {
    /* 侧载失败 → 该请求回 env 档名，绝不影响聊天主链 */
  }
}

// 非破坏读：只取不删。键的删除唯一属主是 clear（daemon run() 的 finally 必达）——
// 同一 requestId 的多趟 generate 都要能读到同一档名。
function peek(requestId) {
  try {
    const key = String(requestId || '').trim();
    if (!key) return undefined;
    return _map.get(key);
  } catch {
    return undefined;
  }
}

function clear(requestId) {
  try {
    const key = String(requestId || '').trim();
    if (!key) return;
    _map.delete(key);
  } catch {
    /* no-op */
  }
}

// daemon 共用的成对壳：fn 调用前 set、settled（成功/失败）后 clear——clear 必达，防泄漏与
// 跨轮串档；fn 同步抛错同样走 finally，键不滞留。对调用方等价于直接 await fn()。
async function run(requestId, src, fn) {
  set(requestId, src);
  try {
    return await fn();
  } finally {
    clear(requestId);
  }
}

module.exports = { set, peek, clear, run };
