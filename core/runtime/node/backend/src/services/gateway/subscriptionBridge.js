'use strict';

/**
 * subscriptionBridge.js — Subscription bridge routing details (magpie parity).
 *
 * - Native session header wins over inferred digest for run selection.
 * - letGo: a turn the client gave up on releases its run slot.
 * - Client-placed cache marks are preserved untouched.
 */

function nativeSessionOf(headers, body) {
  const h = headers || {};
  const candidates = [
    h['x-conversation-id'], h['x-session-id'], h['conversation_id'],
    body && body.conversationId, body && body.sessionId,
  ];
  for (const c of candidates) if (c) return { id: String(c), native: true };
  return null;
}

function digestOf(prompt) {
  const s = String(prompt || '').slice(0, 200);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return 'd' + h.toString(16);
}

function preserveCacheMarks(messages) {
  // Deep-copy so downstream translation cannot drop cache_control fields.
  return JSON.parse(JSON.stringify(messages || []));
}

function createBridge() {
  const runs = new Map(); // key -> { reserved: bool }
  function acquire(key) {
    const cur = runs.get(key);
    if (cur && cur.reserved) return null;
    runs.set(key, { reserved: true });
    return key;
  }
  function letGo(key) {
    const cur = runs.get(key);
    if (cur) cur.reserved = false;
  }
  function release(key) { runs.delete(key); }
  function route(headers, body, prompt) {
    const native = nativeSessionOf(headers, body);
    const key = native ? ('native:' + native.id) : ('digest:' + digestOf(prompt));
    return { key, native: !!native };
  }
  return { acquire, letGo, release, route, runs };
}

module.exports = { createBridge, nativeSessionOf, digestOf, preserveCacheMarks };
