'use strict';

const EDIT_TOOL_RE = /^(write|writefile|write_file|edit|editfile|edit_file|multiedit|applypatch|replace)$/i;
const SHELL_TOOL_RE = /^(shell_command|shellcommand|shellCommand|bash|powershell|cmd|pwsh)$/i;
const TEST_FAILURE_RE = /(?:npm\s+test|node\s+--test|jest|pytest|test[^\n]{0,80}fail|fail[^\n]{0,80}test)/i;

function buildEditAfterFailureNudge({ toolCallLog = [], actionTask = false, alreadyUsed = false } = {}) {
  if (!actionTask || alreadyUsed || !Array.isArray(toolCallLog)) return null;
  const hasEdit = toolCallLog.some((entry) => entry && EDIT_TOOL_RE.test(String(entry.tool || entry.name || '')));
  if (hasEdit) return null;
  const failedTest = toolCallLog.some((entry) => {
    if (!entry || !SHELL_TOOL_RE.test(String(entry.tool || entry.name || ''))) return false;
    const result = entry.result;
    if (!result || result.success !== false) return false;
    return TEST_FAILURE_RE.test(`${result.error || ''}\n${result.output || result.content || ''}`);
  });
  if (!failedTest) return null;
  return '\n\n[SYSTEM: A test command has failed and no file edit has been attempted. Stop rereading the same files. Use the failure output and already-read source to make the smallest Edit or Write now, then rerun the test. If genuinely blocked, name the concrete missing fact.]';
}

module.exports = { buildEditAfterFailureNudge };
