'use strict';

/**
 * displayModelName.js — 模型显示名的单一口径：裸名 + 可选来源。
 *
 * 为什么要拆出来源:桌面上「上下文信息」与「输入框选择器」显示同一个模型,
 * 一边带路由前缀(opencode-zen:xxx)、一边是裸名(xxx),用户以为是不同模型。
 * 光统一成裸名又会丢掉「走的是哪个池」这条诊断信息,所以返回 { name, source }:
 * name 恒为裸名(三处一致),source 是前缀里的池/适配器名(可单独显示)。
 *
 * 复用 capabilityModelKey 的规则常量(COMPOSITE_RE / PREFIXED_RE / looksLikeModelTag),
 * 但不改它的前缀表 —— 那张表服务于能力缓存键,动它会改变另一条语义。本叶子多认
 * opencode-zen 这类免费池名,且保留大小写(缓存键是小写,显示不能跟着变)。
 *
 * 已知前缀才剥:llama3:8b 这类冒号后是量化标签的模型整体保留,不会塌成 8b。
 *
 * 纯叶子:零 IO、确定性、不 mutate、绝不抛。
 *
 * @module cli/displayModelName
 */

const {
  COMPOSITE_RE,
  PREFIXED_RE,
  looksLikeModelTag,
  ADAPTER_PREFIXES,
  PROVIDER_PREFIXES,
} = require('../../../core/runtime/node/backend/src/services/gateway/capabilityModelKey');

// 免费池名不在能力缓存的池表里;少列一个只是保留旧写法,不会误伤路由。
const _DISPLAY_PREFIXES = new Set(['opencode-zen']);

/**
 * 把任意写法的模型 id 拆成 { name, source }。
 * 三段式 api:pool:model 的 source 取中间的 pool(不是 api);
 * 两段式 prefix:model / prefix/model 的 source 取 prefix。
 * @param {string} model
 * @returns {{name: string, source: string}}
 */
function parseDisplayModel(model) {
  const s = typeof model === 'string' ? model.trim() : '';
  if (!s) return { name: '', source: '' };

  const composite = COMPOSITE_RE.exec(s);
  if (composite) {
    const name = composite[2].trim();
    return name ? { name, source: composite[1].trim() } : { name: s, source: '' };
  }

  const prefixed = PREFIXED_RE.exec(s);
  if (prefixed) {
    const head = prefixed[1].toLowerCase();
    const rest = prefixed[2].trim();
    const known = ADAPTER_PREFIXES.includes(head)
      || PROVIDER_PREFIXES.includes(head)
      || _DISPLAY_PREFIXES.has(head);
    if (known && rest && !looksLikeModelTag(rest)) {
      return { name: rest, source: prefixed[1].trim() };
    }
  }

  return { name: s, source: '' };
}

/**
 * 「这一轮走的是哪个通道」的单一口径。
 *
 * 顺序为什么是这样:activeAdapter 是**上一轮成功**的通道,与本次请求无关。钉选模型
 * 在选择器里是裸名(不带池前缀),display.source 因此为空,旧写法直接落到 activeAdapter
 * ——2026-12-14 钉选 commandcode 智能体,上下文却印成「API 云端服务」,用户据此以为在走
 * API,直到委派审批卡弹出来(会话记录:modelSource=API 云端服务,回复体
 * [delegation_denied] 通道: commandcode)。钉选优先,active 只作最后兜底。
 *
 * 'auto' 是路由策略不是通道名,钉选它时不能当来源,否则每轮都自称 auto。
 *
 * 纯叶子:零 IO、确定性、绝不抛。
 *
 * @param {string} model 任意写法的模型 id
 * @param {{preferredAdapter?: string, activeAdapter?: string, provider?: string}} [options]
 * @returns {string} 来源(池/适配器/提供商)标记,取不到 → ''
 */
function resolveModelSource(model, options = {}) {
  const prefix = parseDisplayModel(model).source;
  if (prefix) {
    return prefix;
  }
  const pinned = typeof options.preferredAdapter === 'string' ? options.preferredAdapter.trim() : '';
  if (pinned && pinned.toLowerCase() !== 'auto') {
    return pinned;
  }
  const active = typeof options.activeAdapter === 'string' ? options.activeAdapter.trim() : '';
  if (active) {
    return active;
  }
  return typeof options.provider === 'string' ? options.provider.trim() : '';
}

/**
 * @param {string} model 任意写法的模型 id
 * @returns {string} 裸模型名;空/非串 → ''
 */
function displayModelName(model) {
  return parseDisplayModel(model).name;
}

module.exports = { displayModelName, parseDisplayModel, resolveModelSource };
