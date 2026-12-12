/**
 * replayPlanner.js — WorkflowRecorder 产物的服务级消费者（T-V13）。
 *
 * 桌面录制（workflowRecorder.toWorkflowGraph）此前只有 `khy workflow` 一个
 * CLI 消费者，服务层零人读。本叶子把录制图编译成**可重放的有序步骤**：
 *   - 只接受 DesktopControl 的 toolCall 节点（其余节点跳过并告警，不静默丢）；
 *   - 按 connections 的 start→…→end 顺序排步；连接缺失时按节点 id 数字序兜底；
 *   - 同一步骤的 args 原样保留，调用方负责把敏感参数替换成 opts.params。
 *
 * 零 IO、确定性、绝不抛。
 */

'use strict';

const ALLOWED_TOOL = 'DesktopControl';

function _orderedToolNodes(graph) {
  const nodes = Array.isArray(graph && graph.nodes) ? graph.nodes : [];
  const byId = new Map(nodes.map((n) => [n && n.id, n]));
  const connections = Array.isArray(graph && graph.connections) ? graph.connections : [];

  // start → … 沿 default 端口走链。
  const next = new Map();
  for (const c of connections) {
    if (c && c.port !== 'end' && next.get(c.from) === undefined) {
      next.set(c.from, c.to);
    }
  }
  const ordered = [];
  const seen = new Set();
  let cursor = (nodes.find((n) => n && n.type === 'start') || {}).id;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = byId.get(cursor);
    if (node && node.type === 'toolCall') {
      ordered.push(node);
    }
    cursor = next.get(cursor);
  }

  // 兜底：未连上的 toolCall 按 id 数字序追加（录制图被手工编辑过时常见）。
  const rest = nodes
    .filter((n) => n && n.type === 'toolCall' && !seen.has(n.id))
    .sort((a, b) => {
      const na = Number(String(a.id).replace(/\D/g, '')) || 0;
      const nb = Number(String(b.id).replace(/\D/g, '')) || 0;
      return na - nb;
    });
  return [...ordered, ...rest];
}

/**
 * @param {{nodes?: object[], connections?: object[]}} graph 录制图
 * @param {{params?: Record<string, string>}} [opts] 参数替换表（按 args 中的占位名）
 * @returns {{ok: boolean, steps: Array<{nodeId: string, tool: string, args: object, skipped?: string}>, warnings: string[]}}
 */
function planReplay(graph, opts = {}) {
  const warnings = [];
  const replace = opts && opts.params && typeof opts.params === 'object' ? opts.params : {};
  const steps = [];

  if (!graph || !Array.isArray(graph.nodes) || !graph.nodes.length) {
    return { ok: false, steps: [], warnings: ['录制图为空或形状不对（缺 nodes）'] };
  }

  for (const node of _orderedToolNodes(graph)) {
    const data = (node && node.data) || {};
    const tool = String(data.tool || '');
    if (tool !== ALLOWED_TOOL) {
      steps.push({ nodeId: String(node.id), tool, args: {}, skipped: `不支持的工具节点: ${tool || '(空)'}` });
      warnings.push(`${node.id}: 跳过非 ${ALLOWED_TOOL} 节点（${tool || '空工具'}）`);
      continue;
    }
    const args = { ...(data.args && typeof data.args === 'object' ? data.args : {}) };
    for (const key of Object.keys(args)) {
      if (typeof args[key] === 'string' && Object.prototype.hasOwnProperty.call(replace, args[key])) {
        args[key] = replace[args[key]];
      }
    }
    steps.push({ nodeId: String(node.id), tool, args });
  }

  if (!steps.some((s) => !s.skipped)) {
    return { ok: false, steps, warnings: [...warnings, '没有任何可重放的 DesktopControl 步骤'] };
  }
  return { ok: true, steps, warnings };
}

module.exports = { ALLOWED_TOOL, planReplay };
