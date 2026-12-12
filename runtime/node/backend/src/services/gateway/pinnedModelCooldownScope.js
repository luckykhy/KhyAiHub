'use strict';

/**
 * pinnedModelCooldownScope — 显式钉选请求的跨模型冷却放行。
 *
 * 背景（2026-12-08 deepseek 实录）：relay_api 的冷却按 adapter 键控并持久化
 * 到 Redis；tierflow_pro / gpt-6-luna 的超时会把整条 relay_api 记进冷却，
 * 用户显式钉选的 deepseek 随后被「虚拟跳过」（10-30ms 空 end_turn），即使
 * 上游直连与新进程都正常。模型级健康账本已有，但路由不消费；这里补一个
 * 窄放行：请求是用户显式钉选（userPinnedAdapter + strictPreferred）且造成
 * 冷却的模型串与当前模型不同 → 让当前模型真实尝试，不连坐。
 * 同模型仍尊重冷却（避免硬撞确实坏的模型）；缺模型串/非钉选/门关 → 旧行为。
 *
 * 门：KHY_PINNED_COOLDOWN_SCOPE（默认开；0/off/false/no 回退按通道冷却）。
 */

const ENV_NAME = 'KHY_PINNED_COOLDOWN_SCOPE';

function isEnabled(env) {
  const raw = String((env || process.env)[ENV_NAME] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

function shouldBypassPinnedModelCooldown({ cached, currentModel, options, env } = {}) {
  if (!isEnabled(env)) return false;
  if (!options || options.userPinnedAdapter !== true || options.strictPreferred !== true) {
    return false;
  }
  const failedModel = String((cached && cached.model) || '').trim();
  const current = String(currentModel || '').trim();
  if (!failedModel || !current) return false;
  return failedModel !== current;
}

module.exports = { ENV_NAME, isEnabled, shouldBypassPinnedModelCooldown };
