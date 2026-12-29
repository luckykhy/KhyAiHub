'use strict';

/**
 * dualBrain/hiddenRoutingAnchor.js — worker 路由锚点（纯函数，零 IO）。
 *
 * 尊重 RokBot 的 KV 缓存经验：路由提示不拼进主对话前缀，只在「派发到 worker」
 * 时以稳定隐藏锚点形式前置注入 worker 的 prompt，主线程消息与历史完全不受影响。
 * 锚点必须是常量（不含任务 id/时间/路径），保证 worker 多次派发共享同一前缀。
 */

const ANCHOR = '<!-- khy:routing-anchor role="worker" mode="background-exec" -->';

function buildWorkerRoutingAnchor() {
  return ANCHOR;
}

function hasWorkerRoutingAnchor(text) {
  const s = String(text == null ? '' : text);
  return s.includes('khy:routing-anchor') && s.includes('role="worker"');
}

/** 只在 worker prompt 最前面注入一次；重复调用幂等。 */
function injectWorkerRoutingAnchor(prompt) {
  const body = String(prompt == null ? '' : prompt);
  if (!body.trim()) {
    return '';
  }
  if (hasWorkerRoutingAnchor(body)) {
    return body;
  }
  return `${ANCHOR}\n${body}`;
}

/** 展示/摘要/时间线投影时剥掉隐藏锚点（锚点只服务于模型路由，不是用户内容）。 */
function stripWorkerRoutingAnchor(text) {
  return String(text == null ? '' : text)
    .replace(/<!--\s*khy:routing-anchor[^>]*-->\s*\n?/g, '')
    .trim();
}

module.exports = {
  ANCHOR,
  buildWorkerRoutingAnchor,
  injectWorkerRoutingAnchor,
  stripWorkerRoutingAnchor,
  hasWorkerRoutingAnchor,
};
