'use strict';

/**
 * libraryWriter.js — Write a Library item into multiple agent formats (magpie parity).
 *
 * Pure module: format adapters convert a canonical item into agent-specific text.
 * Tracks what it wrote (by an id tag) so removal only deletes own writes.
 */

const FORMATS = {
  claude: (item) => JSON.stringify({ name: item.name, content: item.content }, null, 2),
  codex: (item) => `# ${item.name}\n${item.content}`,
  opencode: (item) => `${item.name}: ${item.content}`,
};

function createLibraryWriter(options) {
  const opts = options || {};
  const formats = (opts.formats && opts.formats.length) ? opts.formats : Object.keys(FORMATS);
  const adapters = opts.adapters || FORMATS;
  const written = new Map(); // entryId -> [{ agent, path, content }]

  function write(item) {
    const id = item && item.id ? item.id : ('lib-' + Math.random().toString(36).slice(2, 8));
    const name = (item && item.name) || id;
    const content = (item && item.content) || '';
    const canonical = { id, name, content };
    const outs = [];
    for (const fmt of formats) {
      const adapter = adapters[fmt];
      if (typeof adapter !== 'function') continue;
      let text;
      try { text = adapter(canonical); } catch { text = null; }
      if (text == null) continue;
      const path = (opts.pathFor ? opts.pathFor(fmt, canonical) : `${fmt}/${id}`);
      outs.push({ agent: fmt, path, content: text, tag: `khy-lib:${id}` });
    }
    written.set(id, outs);
    return { id, written: outs };
  }

  function remove(id) {
    const outs = written.get(id);
    if (!outs) return { removed: [] };
    written.delete(id);
    return { removed: outs.map(o => ({ agent: o.agent, path: o.path })) };
  }

  function listWritten() { return Array.from(written.keys()); }

  return { write, remove, listWritten, written };
}

module.exports = { createLibraryWriter, FORMATS };
