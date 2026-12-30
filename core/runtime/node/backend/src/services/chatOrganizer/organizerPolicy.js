'use strict';

/**
 * organizerPolicy.js — 智能整理的**服务端保护策略**（纯函数，单一真源）。
 *
 * 任务书 §六 / §八：
 *   · 收藏 / 置顶 / 标记重要 → 禁止归档、禁止标记测试、禁止永久删除；
 *   · 永久删除只允许已归档或已显式标记 API 测试的会话；
 *   · 普通聊天任何时候都不能被批量删除。
 *
 * 前端禁用复选框只是体验；这里是**最后一道闸**，主进程每次应用操作前都会调用。
 * 单独成模块是为了让保护规则能被 node:test 直接钉住（不需要 Electron）。
 */

/** @param {object} [metadata] 会话快照的 metadata */
function sessionProtection(metadata) {
  const md = metadata && typeof metadata === 'object' ? metadata : {};
  if (md.starred === true) return '会话已收藏，受保护';
  if (md.pinned === true) return '会话已置顶，受保护';
  if (md.important === true) return '会话被标记为重要，受保护';
  return '';
}

function isApiTestSession(metadata) {
  const md = metadata && typeof metadata === 'object' ? metadata : {};
  return md.sessionType === 'api_test';
}

function isArchivedSession(metadata) {
  const md = metadata && typeof metadata === 'object' ? metadata : {};
  return md.archived === true;
}

/**
 * 能否归档。
 * @returns {{ok: boolean, reason?: string}}
 */
function canArchive(metadata) {
  const protection = sessionProtection(metadata);
  if (protection) return { ok: false, reason: protection };
  if (isApiTestSession(metadata)) return { ok: false, reason: '已是 API 测试会话' };
  if (isArchivedSession(metadata)) return { ok: false, reason: '已归档：请先恢复再操作' };
  return { ok: true };
}

/**
 * 能否标记为 API 测试。
 * @returns {{ok: boolean, reason?: string}}
 */
function canMarkApiTest(metadata) {
  const protection = sessionProtection(metadata);
  if (protection) return { ok: false, reason: protection };
  if (isApiTestSession(metadata)) return { ok: false, reason: '已标记为 API 测试' };
  if (isArchivedSession(metadata)) return { ok: false, reason: '已归档：请先恢复再标记' };
  return { ok: true };
}

/**
 * 能否永久删除。**fail-closed**：只有已归档或已标记 API 测试的会话才允许。
 * @returns {{ok: boolean, reason?: string}}
 */
function canPermanentlyDelete(metadata) {
  const protection = sessionProtection(metadata);
  if (protection) return { ok: false, reason: protection };
  if (!isArchivedSession(metadata) && !isApiTestSession(metadata)) {
    return { ok: false, reason: '仅可删除已归档或已标记测试的会话（普通聊天受保护）' };
  }
  return { ok: true };
}

module.exports = {
  sessionProtection,
  isApiTestSession,
  isArchivedSession,
  canArchive,
  canMarkApiTest,
  canPermanentlyDelete,
};
