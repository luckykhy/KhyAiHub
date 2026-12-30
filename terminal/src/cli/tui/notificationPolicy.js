'use strict';

/**
 * notificationPolicy — only user-actionable background events belong in the
 * TUI sidebar notification list. Internal process/resource logs ("已统计本
 * 会话进程（pid…）") are denied here and written to a log file instead.
 */

const ACTIONABLE_TYPES = new Set([
  'turn_complete',
  'task_complete',
  'background_task',
  'approval',
  'approval_request',
  'approval_resolved',
  'permission',
  'permission_request',
  'model_switch',
  'backend_switch',
  'gateway-pin',
]);

const INTERNAL_TITLE_RE = /资源|已统计本会话进程|pid\s+\d+|runtime|residency|自检/i;

function isUserActionableNotification(notification) {
  const n = notification && typeof notification === 'object' ? notification : {};
  const type = String(n.type || '').trim().toLowerCase();
  const title = String(n.title || '').trim();
  const detail = String(n.detail || '').trim();
  if (type === 'residency' || type === 'runtime' || type === 'process' || type === 'diagnostic') {
    return false;
  }
  if (INTERNAL_TITLE_RE.test(title) || /已统计本会话进程|超出判据|数据目录|常驻子进程/.test(detail)) {
    return false;
  }
  return ACTIONABLE_TYPES.has(type);
}

module.exports = { isUserActionableNotification, ACTIONABLE_TYPES };
