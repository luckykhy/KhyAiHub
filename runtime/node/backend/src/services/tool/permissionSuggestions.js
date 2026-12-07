'use strict';
// Permission suggestions — the "always allow this command/domain" options shown
// next to an approval prompt. The output deliberately uses Claude's
// `updatedPermissions` shape, so a host can echo the chosen suggestion back in
// its control response and `_applyUpdatedPermissions` will persist it.
//
// Fail-closed: a compound shell command is never generalized (patternMatcher
// returns null), and destructive tools get no suggestions at all.

const { extractCommandPrefix } = require('../../permissions/patternMatcher');

const DESTINATION = 'session';

function _update(toolName, contents) {
  const list = Array.isArray(contents) ? contents : [contents];
  const rules = list
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((ruleContent) => ({ toolName, ruleContent: ruleContent.trim() }));
  if (rules.length === 0) {
    rules.push({ toolName });
  }
  return { type: 'addRules', rules, behavior: 'allow', destination: DESTINATION };
}

/** `mcp__server__tool` → `server`; anything else → ''. */
function parseMcpServerName(toolName) {
  const parts = String(toolName || '').split('__');
  if (parts.length >= 3 && parts[0] === 'mcp' && parts[1]) {
    return parts[1];
  }
  return '';
}

/**
 * @param {{toolName:string, params?:object, behavior?:{isDestructive?:boolean,risk?:string}, suppress?:boolean}} input
 * @returns {Array<object>} zero or more `{type:'addRules', rules, behavior, destination}` updates
 */
function buildPermissionSuggestions(input) {
  const opts = input || {};
  const toolName = String(opts.toolName || '').trim();
  if (!toolName || opts.suppress === true) {
    return [];
  }
  const behavior = opts.behavior || {};
  if (behavior.isDestructive === true || behavior.risk === 'critical') {
    return [];
  }

  // MCP tools are already server-scoped by name; suggest the whole tool.
  if (parseMcpServerName(toolName)) {
    return [_update(toolName)];
  }

  const params = opts.params && typeof opts.params === 'object' ? opts.params : {};
  const command =
    typeof params.command === 'string'
      ? params.command
      : typeof params.cmd === 'string'
        ? params.cmd
        : '';
  if (command) {
    const prefix = extractCommandPrefix(command);
    if (!prefix) {
      return [];
    }
    // Exact command plus its argument variants: `npm test` and `npm test *`.
    return [_update(toolName, [prefix, prefix + ' *'])];
  }

  const target =
    typeof params.file_path === 'string'
      ? params.file_path
      : typeof params.path === 'string'
        ? params.path
        : '';
  if (target) {
    return [_update(toolName, target)];
  }

  return [_update(toolName)];
}

module.exports = { buildPermissionSuggestions, parseMcpServerName };
