'use strict';

/**
 * scopePlanBlock.js — render a ContextScope plan into the `[System Context
 * Scope]` block that reaches the model.
 *
 * Why this module exists: the block used to be rendered inline in
 * `agenticHarnessService._buildLoopInput`, so every other loop entry (notably
 * the TUI, which calls `runToolUseLoop` directly) silently dropped the plan —
 * "computed, then thrown away". The renderer is pure; `buildScopePlanBlock`
 * adds the gate + planner call and is fail-soft.
 *
 * Contract:
 *   - Pure rendering: same plan → same bytes, no IO.
 *   - Gate `KHY_CONTEXT_SCOPE` (default on; `0/false/off/no` disables) —
 *     disabled → `''` so callers can byte-for-byte fall back.
 *   - Never throws; a planner failure degrades to `''`.
 *
 * @module services/domain/session/contextScope/scopePlanBlock
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

/**
 * @param {object} [env]
 * @returns {boolean}
 */
function isEnabled(env) {
  const raw = String((env || process.env || {}).KHY_CONTEXT_SCOPE ?? '')
    .trim()
    .toLowerCase();
  return raw === '' || !_FALSY.has(raw);
}

/**
 * Render a ScopePlan into the deterministic `[System Context Scope]` block.
 * Returns `''` when the plan has nothing actionable.
 *
 * @param {object|null} scopePlan
 * @returns {string}
 */
function renderScopePlanBlock(scopePlan) {
  try {
    if (!scopePlan || !scopePlan.readPlan) {
      return '';
    }
    const files = Array.isArray(scopePlan.readPlan.files) ? scopePlan.readPlan.files : [];
    const greps =
      scopePlan.searchPlan && Array.isArray(scopePlan.searchPlan.grepPatterns)
        ? scopePlan.searchPlan.grepPatterns
        : [];
    if (files.length === 0 && greps.length === 0) {
      return '';
    }
    const lines = ['[System Context Scope]'];
    if (files.length > 0) {
      lines.push('建议优先读取（这是够用的清单，不是候选清单）:');
      files.forEach((file, idx) => {
        const reasons =
          Array.isArray(file.reasons) && file.reasons.length > 0
            ? ` — ${file.reasons.join('; ')}`
            : '';
        lines.push(`${idx + 1}. ${file.path}${reasons}`);
      });
    }
    if (greps.length > 0) {
      lines.push(`建议搜索: ${greps.join(', ')}`);
    }
    lines.push(
      `停止原因: ${scopePlan.readPlan.stopReason}; 置信度: ${scopePlan.readPlan.confidence}`
    );
    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * Plan + render for a task. Gate off / planner failure → `''`.
 *
 * @param {object} input
 * @param {string} input.task
 * @param {string} [input.cwd]
 * @param {string[]} [input.recentFiles]
 * @param {object} [input.budget]
 * @returns {Promise<string>}
 */
async function buildScopePlanBlock(input = {}) {
  if (!isEnabled(process.env)) {
    return '';
  }
  const task = String(input.task || '').trim();
  if (!task) {
    return '';
  }
  try {
    // eslint-disable-next-line global-require
    const { planScope } = require('./index');
    const plan = await planScope({
      task,
      cwd: input.cwd || process.cwd(),
      recentFiles: Array.isArray(input.recentFiles) ? input.recentFiles : [],
      budget: input.budget || {},
    });
    return renderScopePlanBlock(plan);
  } catch {
    return '';
  }
}

module.exports = { isEnabled, renderScopePlanBlock, buildScopePlanBlock };
