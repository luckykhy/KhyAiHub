'use strict';

/**
 * mcpRouter.js — Single MCP entry routing to-backend servers (magpie parity).
 *
 * Agents mount one MCP server (khy); the router dispatches tool calls to the
 * backend server that owns the tool name. Pure registry + dispatch.
 */

function createMcpRouter() {
  const servers = new Map(); // name -> { tools: Map(tool -> fn) }
  const toolOwner = new Map(); // tool -> server name

  function register(serverName, tools) {
    const tmap = new Map();
    for (const [tool, fn] of Object.entries(tools || {})) {
      if (toolOwner.has(tool)) throw new Error('tool name conflict: ' + tool + ' already owned by ' + toolOwner.get(tool));
      tmap.set(tool, fn);
      toolOwner.set(tool, serverName);
    }
    servers.set(serverName, { tools: tmap });
    return api;
  }

  function unregister(serverName) {
    const rec = servers.get(serverName);
    if (!rec) return;
    for (const tool of rec.tools.keys()) toolOwner.delete(tool);
    servers.delete(serverName);
  }

  function listTools() {
    return Array.from(toolOwner.entries()).map(([tool, server]) => ({ tool, server })).sort((a, b) => a.tool.localeCompare(b.tool));
  }

  function listServers() { return Array.from(servers.keys()); }

  async function callTool(name, args) {
    const owner = toolOwner.get(name);
    if (!owner) throw new Error('unknown tool: ' + name);
    const fn = servers.get(owner).tools.get(name);
    return await fn(args);
  }

  const api = { register, unregister, listTools, listServers, callTool };
  return api;
}

module.exports = { createMcpRouter };
