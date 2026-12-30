'use strict';

/**
 * sessionCarryover.js — Cross-agent session carryover packet (magpie parity).
 *
 * Builds a portable packet from a session record so the conversation can
 * continue in another agent: digest, recent turns, tool traces, key files.
 * Pure transformation; the caller decides how to inject it into the next agent.
 */

function summarize(text, maxChars) {
  const s = String(text || '');
  const cap = (typeof maxChars === 'number') ? maxChars : 4000;
  if (s.length <= cap) return s;
  return s.slice(0, cap) + '\n…[truncated ' + (s.length - cap) + ' chars]';
}

function createCarryoverPacket(session) {
  const src = session || {};
  const turns = Array.isArray(src.turns) ? src.turns : [];
  const tools = Array.isArray(src.toolTrace) ? src.toolTrace : (src.tools || []);
  const packet = {
    version: 1,
    fromAgent: src.agentId || src.agent || 'unknown',
    sessionId: src.id || src.sessionId || null,
    title: src.title || '',
    createdAt: src.createdAt || null,
    digest: summarize(src.digest || src.summary || turns.map(t => (t && t.content) || '').join('\n')),
    recentTurns: turns.slice(-10).map(t => ({
      role: (t && t.role) || 'user',
      content: summarize((t && t.content) || '', 2000),
    })),
    toolTrace: tools.slice(-20).map(t => ({
      name: (t && t.name) || '',
      ok: !(t && t.error),
    })),
    keyFiles: Array.from(new Set([
      ...(Array.isArray(src.files) ? src.files : []),
      ...tools.map(t => t && t.filePath).filter(Boolean),
    ])),
  };
  return packet;
}

function renderCarryoverPrompt(packet) {
  const p = packet || {};
  const lines = [
    '## Session carryover from ' + (p.fromAgent || 'another agent'),
    p.title ? 'Title: ' + p.title : null,
    '',
    '### Digest',
    p.digest || '(none)',
    '',
    '### Recent turns',
    ...((p.recentTurns || []).map(t => '- [' + t.role + '] ' + t.content)),
    '',
    '### Key files',
    ...((p.keyFiles || []).map(f => '- ' + f)),
  ].filter(x => x != null);
  return lines.join('\n');
}

module.exports = { createCarryoverPacket, renderCarryoverPrompt, summarize };
