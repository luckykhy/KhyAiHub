'use strict';

/**
 * loop/toolOutput.js — tool-result extraction + active-model context-window
 * probe, carved out of toolUseLoopCore.js (T-021 god-file split, pure-leaf slice).
 *
 *   - _extractToolOutput            pull a readable payload out of a heterogeneous
 *                                   tool result object (many field-name dialects)
 *   - _getActiveModelContextWindow  best-effort context-window size from the gateway
 *
 * Pure leaf: reached only via LAZY require re-based for this dir, NO core back-edge
 * (M6 cycles stay 0). The core re-requires + rebinds both names so the existing
 * `setToolUseLoopHelpersDeps({ _extractToolOutput, _getActiveModelContextWindow, … })`
 * injection is unchanged. Bodies byte-identical to the former core functions.
 */

/**
 * Extract meaningful output from a tool result object.
 * Tools return results in many different field names — this function
 * checks known fields first, then falls back to JSON.stringify of all
 * non-meta fields so nothing is silently lost.
 */
function _extractToolOutput(result) {
  if (!result || typeof result !== 'object') {
    return result;
  }

  // Safety net: if content is an MCP-style array [{type:"text", text:...}] that
  // somehow bypassed normalization, extract text instead of returning the raw array.
  if (Array.isArray(result.content) && result.content.length > 0) {
    const first = result.content[0];
    if (
      first &&
      typeof first === 'object' &&
      (first.type === 'text' || first.type === 'image' || first.type === 'resource')
    ) {
      const texts = result.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text);
      if (texts.length > 0) {
        return texts.join('\n');
      }
      // Images/resources only — return placeholder
      return result.content.map((b) => `[${b.type}]`).join(', ');
    }
  }

  // Priority 1: well-known text output fields
  const direct = result.output || result.content || result.result;
  if (direct != null && direct !== '') {
    return _withSuccessWarning(direct, result);
  }

  // Priority 2: common structured data fields
  const structured =
    result.message ||
    result.answer ||
    result.data ||
    result.matches ||
    result.files ||
    result.results ||
    result.locations ||
    result.diagnostics ||
    result.resources ||
    result.skills ||
    result.task ||
    result.hover ||
    result.symbols ||
    result.items ||
    result.edits ||
    result.actions ||
    result.signatures ||
    result.counts ||
    result.entries ||
    result.selected;
  if (structured != null && structured !== '') {
    return _withSuccessWarning(structured, result);
  }

  // Priority 3: fall back to JSON of all non-meta fields
  // (strip success, _internal fields, and error to avoid noise)
  const payload = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === 'success' || k === 'error' || k.startsWith('_')) {
      continue;
    }
    if (v != null && v !== '' && v !== false) {
      payload[k] = v;
    }
  }
  if (Object.keys(payload).length > 0) {
    return _withSuccessWarning(JSON.stringify(payload), result);
  }

  // Success carrying nothing but a warning (partial success) — the warning IS
  // the payload; returning null here renders as a bare "Success".
  return _successWarningText(result) || null;
}

// A successful result may still carry an `error` warning (partial success,
// stderr on a zero-exit command). The failure branch of the message builder
// owns error rendering; on the success branch the field filters above would
// drop it, so re-attach it as a warning line. Skipped when the payload already
// carries the text — normalizeToolResult folds a bare error into `content`
// (Priority 4), which would otherwise be echoed twice.
function _successWarningText(result) {
  if (!result.success) {
    return '';
  }
  const err = result.error;
  if (err == null || err === '' || err === false) {
    return '';
  }
  return typeof err === 'string' ? err : err.message || JSON.stringify(err);
}

function _withSuccessWarning(payload, result) {
  const warning = _successWarningText(result);
  if (!warning) {
    return payload;
  }
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (text.includes(warning)) {
    return payload;
  }
  return `${text}\n[Warning: ${warning}]`;
}

/**
 * Try to get the active model's context window size from the gateway.
 * Returns 0 if unavailable.
 *
 * 修复前它读 `gateway.getActiveAdapterInfo()` / `getModelInfo()` —— 这两个方法在网关里
 * **不存在**，于是本函数恒返回 0，调用方（工具输出裁剪、Auto 模式的压缩预算）全部落到
 * 32768/128000 兜底。活动模型只在 `getActiveAdapter().activeModel` 上（与 footer 同源），
 * 窗口真值在 `getModelContextWindow(model)`（auto 下这是上一轮真正应答的模型）。
 *
 * @param {number} [currentWindow] 调用方已拿到的窗口（>0 时原样返回，供压缩预算合并调用）
 * @returns {number}
 */
function _getActiveModelContextWindow(currentWindow) {
  try {
    const cur = Number(currentWindow);
    if (Number.isFinite(cur) && cur > 0) {
      return cur;
    }
    // serviceRegistry 的导出是 { get, register, … }（没有 serviceRegistry 这个键）；
    // 网关的注册名是 'aiGateway'（不是 'gateway'）—— 两处写错都会让本函数恒返回 0。
    const { get: getService } = require('../../serviceRegistry');
    const gateway = typeof getService === 'function' ? getService('aiGateway') : null;
    if (!gateway) {
      return 0;
    }
    const info = (typeof gateway.getActiveAdapter === 'function' && gateway.getActiveAdapter()) || {};
    // 1) 活动模型 → 网关实测缓存（适配器上报/学习值优先）
    const model = String(info.activeModel || info.model || '').trim();
    if (model && typeof gateway.getModelContextWindow === 'function') {
      const w = Number(gateway.getModelContextWindow(model));
      if (Number.isFinite(w) && w > 0) {
        return w;
      }
    }
    // 2) 状态对象若自带窗口字段，作为第二退路
    const direct = Number(info.contextWindow || info.context_window || info.maxContext || 0);
    return Number.isFinite(direct) && direct > 0 ? direct : 0;
  } catch {
    return 0;
  }
}

module.exports = {
  _extractToolOutput,
  _getActiveModelContextWindow,
};
