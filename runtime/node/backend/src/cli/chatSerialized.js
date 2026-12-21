'use strict';

/**
 * chatSerialized — 单进程内 chat() 的串行化与按会话重定作用域。
 *
 * 背景（2026-12-15 实测）：`aiChatCore` 的 `_chatState.messages` 与
 * `aiSession` 的 `_localState.liveSessionId` 都是**进程级单槽**。两个不同
 * session 的 chat 并发执行时，后一个会覆盖前一个的历史/作用域。探针实证：
 * 同时问「只回复 A」与「只回复 B」，两个请求都回复了 "B"。
 *
 * 修法（最小、可回退）：把 chat() 在进程内串行化，并在真正执行本轮前按
 * `opts.sessionId` 重新应用会话作用域——宿主的 scopeSession 发生在入队之前，
 * 并发时会互相覆盖，所以必须在执行点再做一次。仅当当前 liveSessionId 与
 * 请求 id 不同时才重定作用域，避免工具循环的后续轮把内存历史从磁盘重载掉。
 *
 * 门控：KHY_CHAT_SERIALIZE=0/false/off/no 关闭（回退到旧并发行为，便于
 * 性能对比或已知不并发的调用方）。
 *
 * @module cli/chatSerialized
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

function _isEnabled(env) {
  const raw = (env || process.env).KHY_CHAT_SERIALIZE;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  return !_FALSY.has(String(raw).trim().toLowerCase());
}

/**
 * @param {Function} chatImpl 原始 chat(userMessage, opts)
 * @param {{getSession?: Function, env?: object}} [deps] 测试注入
 * @returns {Function} 串行化后的 chat
 */
function createChatSerialized(chatImpl, deps = {}) {
  const env = deps.env || process.env;
  const getSession = deps.getSession || (() => require('./aiSession'));
  let chain = Promise.resolve();

  function chatSerialized(userMessage, opts = {}) {
    if (!_isEnabled(env)) {
      return chatImpl(userMessage, opts);
    }
    const run = chain.then(async () => {
      const sid = opts && typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
      if (sid) {
        try {
          const session = getSession();
          const current =
            session && typeof session.getLiveSessionId === 'function'
              ? String(session.getLiveSessionId() || '')
              : '';
          if (current !== sid && typeof session.scopeSession === 'function') {
            const scoped = session.scopeSession(sid, { reload: true });
            if (scoped && scoped.ok === false) {
              return {
                reply: `恢复会话上下文失败: ${scoped.error || 'unknown error'}`,
                errorType: 'session_scope_failed',
                stopReason: 'error',
                provider: 'none',
                adapter: 'none',
              };
            }
          }
        } catch {
          /* aiSession 不可用 → 沿用当前作用域（fail-soft） */
        }
      }
      return chatImpl(userMessage, opts);
    });
    // 失败也必须放行后续请求：调用方仍拿到 rejection。
    chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  return chatSerialized;
}

module.exports = { createChatSerialized, _isEnabled };
