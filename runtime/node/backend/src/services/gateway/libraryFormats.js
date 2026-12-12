'use strict';

/**
 * libraryFormats.js — Concrete per-agent Library formats (magpie library parity).
 *
 * Each adapter renders a canonical Library item { name, content, kind }
 * into the agent's real file shape and landing path.
 */

const ADAPTERS = {
  claude: {
    path: (item) => `.claude/${item.kind || 'commands'}/${item.name}.md`,
    render: (item) => `---\ndescription: ${item.name}\n---\n${item.content || ''}`,
  },
  codex: {
    path: (item) => `.codex/prompts/${item.name}.md`,
    render: (item) => `# ${item.name}\n\n${item.content || ''}`,
  },
  opencode: {
    path: (item) => `.opencode/command/${item.name}.md`,
    render: (item) => `---\ndescription: ${item.name}\nagent: build\n---\n${item.content || ''}`,
  },
};

function renderFor(agent, item) {
  const a = ADAPTERS[agent];
  if (!a) throw new Error('unknown agent format: ' + agent);
  return { path: a.path(item), content: a.render(item) };
}

function renderAll(item, agents) {
  const list = agents && agents.length ? agents : Object.keys(ADAPTERS);
  return list.map(agent => ({ agent, ...renderFor(agent, item) }));
}

module.exports = { ADAPTERS, renderFor, renderAll };
