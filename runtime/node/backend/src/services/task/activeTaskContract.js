/**
 * activeTaskContract.js — 进行中任务的契约（进程内，2026-12-03）。
 *
 * 「执行过程中及时纠正目标偏差」需要一个**当前任务的契约**给 tool loop 读：
 * 任务边界（scope_guard）、待拍板项、已否决的假设。契约在 `khy hq task set <ID>
 * doing|review` 时由 hq 写入（同进程 REPL 路径），进入 done/todo 时清除。
 *
 * 能力边界（如实）：契约是**进程内**的——`khy hq` 由 Bash 工具在子进程执行时
 * 写不到这里，那种场景下 tool loop 拿不到契约（返回 null，守卫静默降级）。
 * 进程内 hq 命令（REPL 里直接敲的 `khy hq …`）与 agent 循环同源，是主路径。
 *
 * 门控 KHY_GOAL_DRIFT_GUARD（默认开，仅 0/false/off/no 关闭）：关 → get() 恒 null，
 * tool loop 的偏差提示整体回退。
 */

'use strict';

const OFF = new Set(['0', 'false', 'off', 'no']);

let _contract = null;

function enabled(env = process.env) {
  const v = env.KHY_GOAL_DRIFT_GUARD;
  return !(v !== undefined && OFF.has(String(v).trim().toLowerCase()));
}

function _decisions(list, status) {
  return (Array.isArray(list) ? list : [])
    .filter((d) => d && typeof d === 'object' && d.status === status)
    .map((d) => ({ id: String(d.id || ''), question: String(d.question || '') }));
}

/**
 * 登记/更新进行中任务的契约。传 null 等价 clear()。
 * @param {{taskId: string, scopeGuard?: string[], openDecisions?: object[]}} contract
 * @returns {object|null} 归一后的契约
 */
function set(contract) {
  if (!contract || typeof contract !== 'object' || !contract.taskId) {
    _contract = null;
    return null;
  }
  const decisions = Array.isArray(contract.openDecisions) ? contract.openDecisions : [];
  _contract = {
    taskId: String(contract.taskId),
    scopeGuard: (Array.isArray(contract.scopeGuard) ? contract.scopeGuard : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
    pendingDecisions: _decisions(decisions, 'pending'),
    rejectedDecisions: _decisions(decisions, 'rejected'),
  };
  return _contract;
}

/** 当前任务契约；门控关或无契约时返回 null。 */
function get(env = process.env) {
  if (!enabled(env)) {
    return null;
  }
  return _contract;
}

function clear() {
  _contract = null;
}

module.exports = { enabled, set, get, clear };
