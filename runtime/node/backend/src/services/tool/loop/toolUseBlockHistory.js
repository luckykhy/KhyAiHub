'use strict';

const { normalizeToolCall } = require('../../claudeCompat');

function canonicalName(name) {
  return normalizeToolCall(name || '', {}).name;
}

function displayName(name) {
  try {
    const registry = require('../../../tools/index');
    const all = registry.getAll();
    const key = canonicalName(name);
    let fallback = null;
    for (const tool of all.values()) {
      const names = [tool.name, ...(Array.isArray(tool.aliases) ? tool.aliases : [])];
      if (!names.some((candidate) => canonicalName(candidate) === key)) continue;
      if (tool.alwaysLoad) return tool.name;
      if (!fallback || canonicalName(tool.name) === key) fallback = tool;
    }
    if (fallback) return fallback.name;
  } catch {
    // Registry lookup is additive; fall back to the resolved call name.
  }
  return name;
}

/**
 * Text-protocol adapters can execute parsed XML/JSON calls while their native
 * toolUseBlocks carry empty input placeholders. Echoing those placeholders into
 * the next model request erases the arguments from history and makes weak models
 * repeat the same reads. Recover the authoritative params from the resolved calls.
 */
function enrichToolUseBlocksFromCalls(aiResult, toolCalls) {
  if (!aiResult || !Array.isArray(aiResult.toolUseBlocks) || !Array.isArray(toolCalls)) {
    return aiResult;
  }
  if (toolCalls.length === 0) return aiResult;

  const hasPlaceholder = aiResult.toolUseBlocks.some((block) => {
    if (!block || typeof block !== 'object') return false;
    const key = canonicalName(block.name || block.tool || '');
    const inputKeys =
      block.input && typeof block.input === 'object' ? Object.keys(block.input).length : 0;
    return key === 'toolcall' || inputKeys === 0;
  });
  if (!hasPlaceholder) return aiResult;

  // The text parser is authoritative in this degraded path. Rebuild the native
  // history blocks from its resolved calls instead of echoing adapter placeholders
  // such as {name:'tool_call', input:{}} that the model never actually requested.
  aiResult.toolUseBlocks = toolCalls.map((call, index) => {
    const prior = aiResult.toolUseBlocks[index];
    return {
      type: 'tool_use',
      id: (call && call._toolUseId) || (prior && prior.id) || `loop_recovered_${index}`,
      name: displayName(call && call.name),
      input: (call && call.params) || {},
    };
  });
  return aiResult;
}

module.exports = { enrichToolUseBlocksFromCalls };
