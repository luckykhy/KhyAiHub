/**
 * goalDriftSignals.js — 目标偏差信号（纯叶子，2026-12-03）。
 *
 * 用户的诉求：「执行过程中产生目标偏差希望 khyaihub 会及时纠正」。上一个机制
 * （open_decisions）只在 done 那一刀拦截；本叶子提供**执行中**的偏差判据，
 * 让 tool loop 在模型准备收尾时能推它一次纠正（而不是等到最后才发现跑偏）。
 *
 * 判据（机械可判、零误报优先）：
 *   - scope_outside      写/改工具落在任务声明的 scope_guard 之外（越界改动）；
 *   - pending_decisions  任务仍有未确认的拍板项（AI 默认假设尚未变成人的意图）；
 *   - rejected_decisions 已被人否决的假设仍挂在任务上（实现可能依赖了它）。
 *
 * 零 IO、确定性、绝不抛。提示文本遵守 RUNTIME-002（动作 + 目标 + 进度）。
 */

'use strict';

const WRITE_TOOL_RE = /^(write_file|editFile|FileEdit|FileWrite|file_write|writeFile|edit_file)$/i;
const SEG = '[A-Za-z0-9_.-]+';
const PATH_TOKEN_RE = new RegExp(`(${SEG}(?:\\/${SEG})+)`, 'g');

function _normPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/** 从 scope_guard 条目里抽出仓内相对路径前缀（与 hqStore.scopeGuardPrefixes 同口径）。 */
function scopePrefixes(scopeGuard) {
  const out = new Set();
  for (const raw of Array.isArray(scopeGuard) ? scopeGuard : []) {
    const entry = String(raw || '').trim();
    if (!entry) {
      continue;
    }
    const tokens = entry.match(PATH_TOKEN_RE) || [];
    for (const t of tokens) {
      if (!/^[A-Za-z]:/.test(t)) {
        out.add(_normPath(t));
      }
    }
  }
  return [...out];
}

function _relToCwd(path, cwd) {
  const p = _normPath(path);
  const base = _normPath(cwd).replace(/\/+$/, '');
  if (base && p.startsWith(`${base}/`)) {
    return p.slice(base.length + 1);
  }
  return p;
}

function _insidePrefix(rel, prefixes) {
  return prefixes.some((pre) => rel === pre || rel.startsWith(`${pre}/`));
}

/**
 * @param {object} input
 * @param {{taskId?: string, scopeGuard?: string[], pendingDecisions?: object[],
 *          rejectedDecisions?: object[]}|null} input.contract
 * @param {Array<{tool?: string, params?: object}>} input.entries 工具调用日志
 * @param {string} [input.cwd] 路径归一基准
 * @returns {{kind: string, detail: string}[]}
 */
function assessDrift({ contract, entries, cwd } = {}) {
  const findings = [];
  if (!contract || typeof contract !== 'object') {
    return findings;
  }

  const prefixes = scopePrefixes(contract.scopeGuard);
  if (prefixes.length) {
    const outside = new Set();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const tool = String((entry && entry.tool) || '');
      if (!WRITE_TOOL_RE.test(tool)) {
        continue;
      }
      const params = (entry && entry.params) || {};
      const rawPath = params.path || params.file_path || params.filePath || '';
      if (!rawPath) {
        continue;
      }
      const rel = _relToCwd(rawPath, cwd);
      if (!_insidePrefix(rel, prefixes)) {
        outside.add(rel);
      }
    }
    for (const rel of outside) {
      findings.push({
        kind: 'scope_outside',
        detail: `${contract.taskId || '当前任务'} 声明的边界外改动：${rel}`,
      });
    }
  }

  const pending = Array.isArray(contract.pendingDecisions) ? contract.pendingDecisions : [];
  if (pending.length) {
    findings.push({
      kind: 'pending_decisions',
      detail: `${pending.length} 个拍板项未确认（${pending.map((d) => (d && d.id) || '?').join(', ')}）`,
    });
  }

  const rejected = Array.isArray(contract.rejectedDecisions) ? contract.rejectedDecisions : [];
  if (rejected.length) {
    findings.push({
      kind: 'rejected_decisions',
      detail: `${rejected.length} 个假设已被否决（${rejected.map((d) => (d && d.id) || '?').join(', ')}），实现不得依赖它们`,
    });
  }

  return findings;
}

/**
 * 把偏差信号编译成一次性的纠正提示；无信号 → null。
 * 只对「可以立刻行动」的两类给提示：越界（回退或扩界）与待拍板（交人裁决）。
 *
 * @param {{kind: string, detail: string}[]} findings
 * @returns {string|null}
 */
function buildDriftNudge(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (!list.length) {
    return null;
  }
  const actionable = list.filter((f) => f.kind === 'scope_outside' || f.kind === 'pending_decisions');
  if (!actionable.length) {
    return null;
  }
  const lines = [
    '[目标偏差检查 —— 执行中及时纠正]',
    ...actionable.map((f) => `- ${f.detail}`),
    '处理方式（二选一，不要沉默继续）：',
    '  1) 越界改动：回退到声明的边界内；若确需扩界，先运行 `khy hq task note <T-ID> --scope "<新边界>"` 显式扩界；',
    '  2) 未确认的拍板项：在结论里明确标注「以下按 AI 默认假设推进，待你确认」，并给出 `khy hq task note <T-ID> --decision-confirm <D-N> --by <签名人>` 的裁决入口。',
    '禁止把未确认的默认假设当成已完成；先把偏差摆到人面前，再继续或收尾。',
  ];
  return lines.join('\n');
}

module.exports = {
  WRITE_TOOL_RE,
  scopePrefixes,
  assessDrift,
  buildDriftNudge,
};
