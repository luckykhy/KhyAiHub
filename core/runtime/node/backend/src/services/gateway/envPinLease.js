'use strict';

/**
 * envPinLease.js — env 钉选租约的纯记录器(T-003)。
 *
 * 背景:KHY_ENV_PIN_LEASE「env 钉选通道连续 N 次(默认 2,10 分钟窗口内视为连续)
 * 不可用 → 自动解钉写回 .env(adapter=auto, strict=false)并披露」曾对 TUI 用户是死代码:
 * aiChatCore 每请求把 env 钉选快照进 options.preferredAdapter,而 _maybeRelax 的豁免判据
 * 是「options 传了 preferredAdapter」——env 钉选被一并豁免,租约永不触发,坏钉选永不自愈。
 * 修复见 aiGatewayGenerateMethod 的 _callerExplicitPin 判据(收窄为「调用方显式指定」)。
 *
 * 本叶子只负责「计数到期 → 决定写回」的纯逻辑:状态袋由调用方持有(this._envPinLeaseState),
 * IO(写 .env / 播报)由调用方注入,这里不碰 fs、不碰 process.env。
 *
 * 契约:确定性、不 mutate 入参(除 state 袋子——那是它的账本)、绝不抛。
 *
 * @param {object} params
 * @param {object} params.state         租约状态袋 { key, count, at }
 * @param {string} params.adapter       本轮不可用的钉选通道 key
 * @param {number} [params.limit]       连续不可用次数上限(默认 2)
 * @param {number} [params.windowMs]    「连续」窗口(默认 10 分钟)
 * @param {number} [params.now]         当前时间戳(默认 Date.now(),测试可注入)
 * @returns {{ expired: boolean, count: number, limit: number }}
 *   expired=true 时调用方应执行写回(writeEnvPatch auto+strict=false)并披露;
 *   expired=false 时 count/limit 供「已计 n/N 次」进度播报。
 */
function recordEnvPinUnavailable({
  state,
  adapter,
  limit = 2,
  windowMs = 10 * 60 * 1000,
  now = Date.now(),
}) {
  const bag = state && typeof state === 'object' ? state : { key: '', count: 0, at: 0 };
  const safeLimit = Math.max(1, parseInt(limit, 10) || 2);
  const key = String(adapter || '');
  if (bag.key !== key || now - Number(bag.at || 0) > windowMs) {
    bag.key = key;
    bag.count = 0;
  }
  bag.count += 1;
  bag.at = now;
  if (bag.count >= safeLimit) {
    // 到期:账本清零,同一轮后续调用不会二次写回。
    bag.key = '';
    bag.count = 0;
    bag.at = 0;
    return { expired: true, count: safeLimit, limit: safeLimit };
  }
  return { expired: false, count: bag.count, limit: safeLimit };
}

module.exports = { recordEnvPinUnavailable };
