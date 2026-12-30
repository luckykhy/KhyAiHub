const { BaseTool } = require('../_baseTool');
const { sandboxedJsIsolated } = require('../../services/tool/toolSandbox');

class REPLTool extends BaseTool {
  static toolName = 'REPL';
  static category = 'execution';
  static risk = 'medium';
  static aliases = ['repl', 'eval', 'node_repl'];
  static searchHint = 'evaluate javascript node repl execute code';
  static shouldDefer = true;
  // Evaluation output is bounded like other command-runner tools (30K chars).
  static maxResultSizeChars = 20000;

  isConcurrencySafe() {
    return false;
  }

  prompt() {
    return `Execute JavaScript code in an isolated Node.js child process.
Useful for quick calculations, data transformations, and testing snippets.
Each execution runs in a fresh permission-restricted subprocess (no filesystem,
process or worker access); on Linux/macOS it is additionally wrapped in an
OS-level sandbox (bwrap/Seatbelt) with no network by default.
On platforms without an OS sandbox (e.g. Windows) the subprocess is used on its
own; the tool never runs untrusted code in-process — if isolation cannot be
established the execution is refused (sandbox: "refused").
Each execution gets a fresh process.`;
  }

  get inputSchema() {
    return {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'JavaScript code to execute' },
        timeout: {
          type: 'number',
          description: 'Execution timeout in ms (default 10000)',
          default: 10000,
        },
      },
      required: ['code'],
    };
  }

  async execute(params) {
    const timeout = Math.min(params.timeout || 10000, 60000);
    const r = await sandboxedJsIsolated(params.code, { timeoutMs: timeout });
    return {
      success: r.success,
      result: r.result !== undefined && r.result !== null ? String(r.result) : undefined,
      stdout: r.output || undefined,
      ...(r.error ? { error: r.error } : {}),
      sandbox: r.sandbox,
      ...(r.osSandbox ? { osSandbox: r.osSandbox } : {}),
    };
  }

  getActivityDescription() {
    return '执行 REPL 代码';
  }
}

module.exports = REPLTool;
