'use strict';

/**
 * artifacts.js — Agent-generated page artifacts (magpie parity).
 *
 * In-memory store: create/get/list, comments, downloads metadata.
 * Rendering/serving is the caller's job; this module owns the data model.
 */

function createArtifactStore() {
  const items = new Map();
  let seq = 0;

  function create(input) {
    const id = (input && input.id) || ('art-' + (++seq) + '-' + Math.random().toString(36).slice(2, 6));
    const rec = {
      id,
      title: (input && input.title) || 'Untitled',
      kind: (input && input.kind) || 'page',
      html: (input && input.html) || '',
      source: (input && input.source) || null,
      comments: [],
      createdAt: Date.now(),
    };
    items.set(id, rec);
    return rec;
  }

  function get(id) { return items.get(id) || null; }
  function list() { return Array.from(items.values()); }

  function addComment(id, text) {
    const rec = items.get(id);
    if (!rec) return null;
    const c = { text: String(text || ''), ts: Date.now() };
    rec.comments.push(c);
    return c;
  }

  function remove(id) { return items.delete(id); }

  return { create, get, list, addComment, remove };
}

module.exports = { createArtifactStore };
