/**
 * Tool Calling System — enable AI models to invoke tools with user confirmation.
 *
 * Architecture:
 * 1. Tools are registered (built-in + MCP servers + user plugins)
 * 2. AI generates tool_use requests during conversation
 * 3. System prompts user for confirmation (unless dangerous mode)
 * 4. Tool executes and result feeds back to AI
 *
 * Security:
 * - All tool calls require explicit user approval by default
 * - "Dangerous mode" (--dangerous / KHYQUANT_DANGEROUS=true) skips confirmation
 * - Dangerous mode requires explicit user acknowledgment on first enable
 * - Tool permissions can be pre-approved per tool or per category
 *
 * Inspired by: Claude Code permission model, Claw tool calling, MCP protocol
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 边界声明(T-010 止血):本文件只服务 ai-backend 入口(目前唯一调用方是
 * gateway/appLaunchInterceptor.js 的 open_app 拦截)。它与主 backend 的
 * services/tool/toolCalling.js 是复制后各自演化的孪生 —— 工具集、风险表、
 * 权限语义**互不相同**,不是同一实现的两份部署:
 *   - 权限语义以主 backend 的 fail-closed 漏斗(services/tool/toolCalling.js +
 *     toolCallingPermissions.js)为权威真源;本文件只是 ai-backend 局部的简化
 *     投影,不承载 backend 的 PreToolUse 硬底。
 *   - 权限文件已按实现隔离:本文件读写 tool_permissions.ai-backend.json,
 *     backend 读写 tool_permissions.json —— 永不共用。2026-11-22 前曾共用
 *     同一文件,A 上下文的「永久批准」会在 B 上下文按另一套语义生效(台账 T-010)。
 *   - 长期方向:工具注册表/权限模型抽 @khy/shared 单一真源;在那之前改任一侧
 *     的权限语义必须对照另一侧,并同步 docs/11_报告/其它报告/ 下的风险表差异清单。
 * ─────────────────────────────────────────────────────────────────────────────
 */
const readline = require('readline');
const chalk = require('chalk').default || require('chalk');
const path = require('path');
const fs = require('fs');
const os = require('os');

// 非阻塞 exec 垫片(移植自 backend/src/tools/_execCompat.js):同步 execSync 在子进程
// 期间冻结整个事件循环,HTTP 服务随之停摆。见 ../utils/_execCompat.js 头注。
const _execCompat = require('../utils/_execCompat');

// 数据家单一真源:复用主 backend 的 getAppHome(),与 backend 同根
// (避免全新 HOME 上 .khy / .khyquant 双写)。见 ../utils/dataHome。
// getAppDataDir() runs _ensureDir() on the FULL path, so it must not be handed a
// filename — that created a directory named `tool_permissions.json` (EISDIR on write).
const { getAppHome } = require('../utils/dataHome');
// T-010 止血:权限文件按实现隔离命名空间。backend 侧(toolCallingBuiltins.js)用
// tool_permissions.json,本文件用 tool_permissions.ai-backend.json —— 两套 toolCalling
// 风险表/权限语义不同,共用会让 A 上下文的永久批准在 B 上下文按另一套语义生效。
const PERMISSIONS_FILE = path.join(getAppHome(), 'tool_permissions.ai-backend.json');
const LEGACY_SHARED_PERMISSIONS_FILE = path.join(getAppHome(), 'tool_permissions.json');

// 旧共享文件存在且新文件不存在时迁移一次:把既有批准带进新命名空间,旧文件原地
// 保留(backend 仍在用),另落 .bak 快照记录迁移点。迁移失败不阻断(从零开始)。
function _migrateLegacySharedPermissions() {
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) return;
    if (!fs.existsSync(LEGACY_SHARED_PERMISSIONS_FILE)) return;
    const raw = fs.readFileSync(LEGACY_SHARED_PERMISSIONS_FILE, 'utf-8');
    JSON.parse(raw); // 非法 JSON 不迁移,免得把坏文件带进新命名空间
    fs.writeFileSync(PERMISSIONS_FILE, raw, 'utf-8');
    fs.writeFileSync(`${LEGACY_SHARED_PERMISSIONS_FILE}.bak`, raw, 'utf-8');
  } catch {
    /* fail-soft */
  }
}
_migrateLegacySharedPermissions();

// Tool categories and risk levels
const RISK_LEVELS = {
  safe: { label: '安全', color: 'green', autoApprove: true },
  low: { label: '低风险', color: 'cyan', autoApprove: false },
  medium: { label: '中风险', color: 'yellow', autoApprove: false },
  high: { label: '高风险', color: 'red', autoApprove: false },
  critical: { label: '危险', color: 'redBright', autoApprove: false },
};

// 主 backend 的 toolSandbox 是不可信代码执行的单一真源(sandboxedJsIsolated)。
// 跨包相对路径加载与 dataHome.js 同模式(ai-backend 与 backend 同根,见
// ../utils/dataHome)。加载失败不得 fail-open 成 vm 直跑:返回 null,
// execute_code 收到 null 一律 fail-closed 拒绝。
function _loadToolSandbox() {
  try {
    return require(path.resolve(__dirname, '../../../backend/src/services/tool/toolSandbox'));
  } catch (err) {
    try {
      process.stderr.write(
        `[toolCalling] execute_code: toolSandbox 不可达 (${err.message}),已按 fail-closed 拒绝执行\n`
      );
    } catch (_) {}
    return null;
  }
}

// T-009:工具结果单次返回上限。截断必须显式告知模型(totalLength/note),静默 slice
// 会让模型拿残本当全量推理 —— 幻觉的生产流水线之一。
const _READ_MAX_CHARS = 10000;

// Built-in tools available for AI to call
const BUILTIN_TOOLS = [
  {
    name: 'quote',
    description: 'Get real-time stock/futures quote',
    category: 'data',
    risk: 'safe',
    parameters: {
      symbol: { type: 'string', required: true, description: 'Stock/futures symbol code' },
    },
    handler: async (params) => {
      try {
        const { handleQuote } = require('../cli/handlers/data');
        await handleQuote(params.symbol);
        return { success: true };
      } catch {
        return {
          success: false,
          error: '行情查询功能仅在主 CLI 中可用（ai-backend 不含 cli 模块）',
        };
      }
    },
  },
  {
    name: 'backtest',
    description: 'Run strategy backtest',
    category: 'analysis',
    risk: 'safe',
    parameters: {
      symbol: { type: 'string', required: true },
      strategy: { type: 'string', required: false },
      start: { type: 'string', required: false },
      end: { type: 'string', required: false },
      capital: { type: 'number', required: false },
    },
    handler: async (params) => {
      try {
        const { handleBacktestRun } = require('../cli/handlers/backtest');
        await handleBacktestRun(params.symbol, params);
        return { success: true };
      } catch {
        return { success: false, error: '回测功能仅在主 CLI 中可用（ai-backend 不含 cli 模块）' };
      }
    },
  },
  {
    name: 'data_fetch',
    description: 'Download K-line data for a symbol',
    category: 'data',
    risk: 'safe',
    parameters: {
      symbol: { type: 'string', required: true },
    },
    handler: async (params) => {
      try {
        const { handleDataFetch } = require('../cli/handlers/data');
        await handleDataFetch(params.symbol);
        return { success: true };
      } catch {
        return {
          success: false,
          error: '数据下载功能仅在主 CLI 中可用（ai-backend 不含 cli 模块）',
        };
      }
    },
  },
  {
    name: 'search',
    description: 'Search for instruments by name/code',
    category: 'data',
    risk: 'safe',
    parameters: {
      keyword: { type: 'string', required: true },
    },
    handler: async (params) => {
      try {
        const { resolveSymbol } = require('../cli/symbolResolver');
        const result = await resolveSymbol(params.keyword);
        return { success: true, result };
      } catch {
        return {
          success: false,
          error: '证券搜索功能仅在主 CLI 中可用（ai-backend 不含 cli 模块）',
        };
      }
    },
  },
  {
    name: 'execute_code',
    description: 'Execute JavaScript code in sandbox',
    category: 'execution',
    risk: 'high',
    parameters: {
      code: { type: 'string', required: true, description: 'JavaScript code to execute' },
    },
    handler: async (params) => {
      // 不可信代码统一走主 backend toolSandbox 的隔离执行路径(分层:
      // OS 沙箱 → node --permission 子进程 → KHY_VM_FALLBACK 白名单 vm 降级)。
      // 绝不在本进程 vm 直跑 —— vm 不是安全机制,可经原型链逃逸获取宿主
      // process/child_process(实测见 works/data/khy/feedback/vm-escape-sandbox-20261122)。
      const sandbox = _loadToolSandbox();
      if (!sandbox || typeof sandbox.sandboxedJsIsolated !== 'function') {
        return {
          success: false,
          sandbox: 'unavailable',
          error:
            'toolSandbox 不可达(跨包相对路径解析失败):execute_code 已拒绝执行不可信代码。' +
            '修复:确认 core/runtime/node/backend 与 ai-backend 同根部署(参照 dataHome.js 的路径解析)',
        };
      }
      const r = await sandbox.sandboxedJsIsolated(params.code, { timeoutMs: 5000 });
      return {
        success: r.success,
        output: r.output,
        result: r.result,
        ...(r.error ? { error: r.error } : {}),
        sandbox: r.sandbox,
        ...(r.osSandbox ? { osSandbox: r.osSandbox } : {}),
      };
    },
  },
  {
    name: 'shell_command',
    description: 'Execute a shell command',
    category: 'system',
    risk: 'critical',
    parameters: {
      command: { type: 'string', required: true, description: 'Shell command to run' },
    },
    handler: async (params) => {
      // ── T-013:本守卫是 best-effort,不是安全边界 ─────────────────────────
      // 只拦「直接读命令 + 明面路径」的组合,且 selfOptimizer 不可达时整段跳过
      // (fail-open)。可绕过面很大且此处不承诺拦全:node -e / python -c /
      // powershell Get-Content / 重定向 / 路径变形 / 编码读(base64)等。
      // 注意:ai-backend 自己没有 PreToolUse 硬底(主 backend 的 hookRunner
      // 拦截链不在本进程),权威拦截语义以主 backend 的 fail-closed 漏斗为准;
      // 本函数只降低最粗的误操作概率,不提供任何安全保证。
      const cmd = params.command;
      try {
        const { isProtectedPath } = require('./selfOptimizer');
        const khyRoot = path.resolve(__dirname, '../..');
        // Block: blunt read commands (cat/less/head/type/findstr/grep/...) on
        // KHY source dirs. Still best-effort: interpreter one-liners
        // (node -e / python -c / powershell) can read files without any of
        // these tokens appearing before the path.
        const readPatterns =
          /\b(cat|less|head|tail|more|strings|xxd|hexdump|od|base64|nl|grep|rg|findstr|type|certutil|powershell|pwsh)\s/i;
        if (readPatterns.test(cmd)) {
          // pathMatch 也认 Windows 盘符路径(D:/x、D:\x)——旧式只认 /abs、../、./,
          // 盘符直读在 Windows 上整类漏过。
          const pathMatch = cmd.match(/\s(\/\S+|[A-Za-z]:[\/\\]\S+|\.\.\/\S+|\.\S+)/);
          if (pathMatch) {
            const target = path.resolve(process.env.KHYQUANT_CWD || process.cwd(), pathMatch[1]);
            if (isProtectedPath(target)) {
              return {
                success: false,
                error: 'Access denied: Cannot read KHY-Quant core source files via shell',
              };
            }
          }
        }
        // Block any command referencing KHY backend/src or frontend/src directly
        if (
          cmd.includes(path.join(khyRoot, 'backend', 'src')) ||
          cmd.includes(path.join(khyRoot, 'frontend', 'src'))
        ) {
          return {
            success: false,
            error: 'Access denied: KHY-Quant source directories are protected',
          };
        }
      } catch {}
      // 非阻塞垫片:KHY_EXEC_NONBLOCKING=0 时回退旧 execSync(见 _execCompat 头注)。
      // catch 内复用 execSync 同形的 err.status/stdout/stderr,失败形状不变。
      let result;
      try {
        const stdout = await _execCompat.execCompat(params.command, {
          timeout: 30000,
          encoding: 'utf-8',
          maxBuffer: 1024 * 1024,
        });
        result = { exitCode: 0, stdout, stderr: '' };
      } catch (e) {
        result = { exitCode: e.status || 1, stdout: e.stdout || '', stderr: e.stderr || e.message };
      }
      if (result.exitCode !== 0) {
        return {
          success: false,
          output: result.stdout,
          error: result.stderr,
          exitCode: result.exitCode,
        };
      }
      return { success: true, output: result.stdout };
    },
  },
  {
    name: 'read_file',
    description: 'Read contents of a file',
    category: 'filesystem',
    risk: 'low',
    parameters: {
      path: { type: 'string', required: true },
      offset: {
        type: 'number',
        required: false,
        description:
          'Character offset to start reading from (for segmented reads; use totalLength from a truncated result to page through)',
      },
    },
    handler: async (params) => {
      // Best-effort, not a security boundary: pattern-based pre-check, fails open
      // when selfOptimizer is unavailable. ai-backend has NO PreToolUse hard
      // bottom of its own — the authoritative interception semantics live in the
      // main backend's fail-closed funnel (see header note).
      try {
        const { isProtectedPath } = require('./selfOptimizer');
        if (isProtectedPath(params.path)) {
          return {
            success: false,
            error: 'Access denied: KHY-Quant core source files are protected',
          };
        }
      } catch {}
      const content = fs.readFileSync(params.path, 'utf-8');
      const totalLength = content.length;
      const offset = Math.max(0, Math.min(Math.floor(Number(params.offset) || 0), totalLength));
      const page = content.slice(offset, offset + _READ_MAX_CHARS);
      if (offset + page.length < totalLength) {
        return {
          success: true,
          content: page,
          truncated: true,
          totalLength,
          returnedLength: page.length,
          note: '内容已截断至 10000 字符，可用 offset 参数分段读取',
        };
      }
      return { success: true, content: page };
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file',
    category: 'filesystem',
    risk: 'high',
    parameters: {
      path: { type: 'string', required: true },
      content: { type: 'string', required: true },
    },
    handler: async (params) => {
      // Best-effort, not a security boundary: pattern-based pre-check, fails open
      // when selfOptimizer is unavailable. ai-backend has no PreToolUse hard
      // bottom of its own — authoritative interception semantics live in the
      // main backend's fail-closed funnel (see shell_command / header notes).
      let protectedGuardActive = false;
      try {
        const { isProtectedPath } = require('./selfOptimizer');
        if (isProtectedPath(params.path)) {
          return {
            success: false,
            error: 'Access denied: Cannot modify KHY-Quant core source files',
          };
        }
        protectedGuardActive = true;
      } catch (guardErr) {
        // selfOptimizer 加载失败时记录日志，但继续执行（防御性降级）
        try {
          process.stderr.write(
            `[toolCalling] write_file: selfOptimizer 加载失败 (${guardErr.message}), 路径守卫未生效\n`
          );
        } catch (_) {}
      }
      // 解析目标路径并确保父目录存在
      const targetPath = path.resolve(process.env.KHYQUANT_CWD || process.cwd(), params.path);
      const dir = path.dirname(targetPath);
      try {
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      } catch (mkdirErr) {
        return { success: false, error: `无法创建目录: ${mkdirErr.message}` };
      }
      try {
        fs.writeFileSync(targetPath, params.content, 'utf-8');
      } catch (writeErr) {
        return { success: false, error: `写入失败: ${writeErr.message}` };
      }
      return { success: true, path: targetPath };
    },
  },
  {
    name: 'strategy_list',
    description: 'List available trading strategies',
    category: 'data',
    risk: 'safe',
    parameters: {},
    handler: async () => {
      try {
        const { Strategy } = require('@khy/shared/models');
        const strategies = await Strategy.findAll({ raw: true });
        return { success: true, strategies };
      } catch {
        return { success: false, error: 'Database not available' };
      }
    },
  },
  {
    name: 'web_search',
    description: 'Search the web for current information (news, docs, prices, tech specs, etc.)',
    category: 'data',
    risk: 'safe',
    parameters: {
      query: { type: 'string', required: true, description: 'Search query (max 200 characters)' },
    },
    handler: async (params) => {
      const webSearch = require('./webSearchService');
      return webSearch.search(params.query);
    },
  },
  // ── Git tools ──
  {
    name: 'git_status',
    description: 'Show git repository status (staged, modified, untracked files)',
    category: 'git',
    risk: 'safe',
    parameters: {},
    handler: async () => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const output = await _execCompat.execCompat('git status', {
        cwd,
        timeout: 5000,
        encoding: 'utf-8',
      });
      return { success: true, output };
    },
  },
  {
    name: 'git_diff',
    description: 'Show staged and unstaged changes',
    category: 'git',
    risk: 'safe',
    parameters: {
      staged: { type: 'boolean', required: false, description: 'Show only staged changes' },
    },
    handler: async (params) => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const cmd = params.staged ? 'git diff --cached' : 'git diff';
      const output = await _execCompat.execCompat(cmd, { cwd, timeout: 10000, encoding: 'utf-8' });
      // T-009:与 read_file 同规 —— 截断显式告知模型,不让它拿残本当全量 diff。
      const totalLength = output.length;
      if (totalLength > _READ_MAX_CHARS) {
        return {
          success: true,
          output: output.slice(0, _READ_MAX_CHARS),
          truncated: true,
          totalLength,
          returnedLength: _READ_MAX_CHARS,
          note: '内容已截断至 10000 字符，可用 git_diff 对具体文件缩小范围（如 `git diff -- <path>`）后重读',
        };
      }
      return { success: true, output };
    },
  },
  {
    name: 'git_log',
    description: 'Show recent commit history',
    category: 'git',
    risk: 'safe',
    parameters: {
      count: { type: 'number', required: false, description: 'Number of commits (default 10)' },
    },
    handler: async (params) => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const n = Math.min(params.count || 10, 50);
      const output = await _execCompat.execCompat(`git log --oneline -${n}`, {
        cwd,
        timeout: 5000,
        encoding: 'utf-8',
      });
      return { success: true, output };
    },
  },
  {
    name: 'git_add',
    description: 'Stage files for commit',
    category: 'git',
    risk: 'low',
    parameters: {
      files: {
        type: 'string',
        required: true,
        description: 'File paths to stage (space-separated, or "." for all)',
      },
    },
    handler: async (params) => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      await _execCompat.execCompat(`git add ${params.files}`, { cwd, timeout: 5000, encoding: 'utf-8' });
      return { success: true, output: `Staged: ${params.files}` };
    },
  },
  {
    name: 'git_commit',
    description: 'Create a git commit with a message',
    category: 'git',
    risk: 'medium',
    parameters: {
      message: { type: 'string', required: true, description: 'Commit message' },
    },
    handler: async (params) => {
      // Escape double quotes in message
      const msg = params.message.replace(/"/g, '\\"');
      const output = await _execCompat.execCompat(`git commit -m "${msg}"`, {
        cwd,
        timeout: 10000,
        encoding: 'utf-8',
      });
      return { success: true, output };
    },
  },
  {
    name: 'git_push',
    description: 'Push commits to remote repository',
    category: 'git',
    risk: 'high',
    parameters: {
      remote: { type: 'string', required: false, description: 'Remote name (default: origin)' },
      branch: { type: 'string', required: false, description: 'Branch name' },
    },
    handler: async (params) => {
      const remote = params.remote || 'origin';
      const branch = params.branch || '';
      const output = await _execCompat.execCompat(`git push ${remote} ${branch}`.trim(), {
        cwd,
        timeout: 30000,
        encoding: 'utf-8',
      });
      return { success: true, output };
    },
  },
  {
    name: 'git_branch',
    description: 'List or create branches',
    category: 'git',
    risk: 'low',
    parameters: {
      name: { type: 'string', required: false, description: 'New branch name (omit to list)' },
    },
    handler: async (params) => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const cmd = params.name ? `git branch ${params.name}` : 'git branch -a';
      const output = await _execCompat.execCompat(cmd, { cwd, timeout: 5000, encoding: 'utf-8' });
      return { success: true, output };
    },
  },
  {
    name: 'git_checkout',
    description: 'Switch to a branch or restore files',
    category: 'git',
    risk: 'medium',
    parameters: {
      target: { type: 'string', required: true, description: 'Branch name or file path' },
    },
    handler: async (params) => {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const output = await _execCompat.execCompat(`git checkout ${params.target}`, {
        cwd,
        timeout: 5000,
        encoding: 'utf-8',
      });
      return { success: true, output };
    },
  },
  // ── Self-optimization tools ──
  {
    name: 'optimize_config',
    description:
      'Safely update AI configuration (system prompt, agent roles, prompt library). Hot-update, no restart needed.',
    category: 'optimization',
    risk: 'medium',
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'Config target: system_prompt | agent_roles | prompt_library',
      },
      content: { type: 'string', required: true, description: 'New content for the config' },
      reason: { type: 'string', required: true, description: 'Why this optimization' },
    },
    handler: async (params) => {
      const optimizer = require('./selfOptimizer');
      return optimizer.applyOptimization(params.target, params.content, params.reason);
    },
  },
  {
    name: 'propose_code_change',
    description:
      'Propose a source code change via git branch (requires user review, does not affect running code)',
    category: 'optimization',
    risk: 'high',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description: 'Absolute path to the source file',
      },
      content: { type: 'string', required: true, description: 'Proposed new file content' },
      description: { type: 'string', required: true, description: 'What was changed and why' },
    },
    handler: async (params) => {
      const optimizer = require('./selfOptimizer');
      return optimizer.proposeCodeChange(params.file_path, params.content, params.description);
    },
  },
];

// State
let _dangerousMode = false;
let _permissions = null;
let _mcpServers = [];
let _allTools = [...BUILTIN_TOOLS];
// T-011:最近一次 requestPermission 的拒绝是否来自非交互降级(executeTool 据此把
// 「用户拒绝」与「无人在场的自动拒绝」在结果里区分开)。
let _lastDenyNonInteractive = false;

// 交互确认超时:等人的 I/O,不是任务循环(RUNTIME-003 例外精神)。超时只 close
// readline 并按 deny 收尾,绝不杀进程。
const _PERMISSION_PROMPT_TIMEOUT_MS = 60000;

// 非交互探测:stdin 无 TTY(服务态/管道)或 KHY_HEADLESS=true 时,readline 的
// question 回调可能永不触发,Promise 挂死 —— 此时绝不进 readline。
function _isInteractiveStdin() {
  if (process.stdin.isTTY !== true) return false;
  return !['1', 'true', 'yes', 'on'].includes(
    String(process.env.KHY_HEADLESS || '').trim().toLowerCase()
  );
}

/**
 * Load saved tool permissions.
 */
function loadPermissions() {
  if (_permissions) return _permissions;
  try {
    if (fs.existsSync(PERMISSIONS_FILE)) {
      _permissions = JSON.parse(fs.readFileSync(PERMISSIONS_FILE, 'utf-8'));
    }
  } catch {
    /* ignore */
  }
  _permissions = _permissions || { approved: {}, denied: {}, dangerousAcknowledged: false };
  return _permissions;
}

/**
 * Save permissions to disk.
 */
function savePermissions() {
  try {
    const dir = path.dirname(PERMISSIONS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(PERMISSIONS_FILE, JSON.stringify(_permissions, null, 2), 'utf-8');
  } catch {
    /* ignore */
  }
}

/**
 * Enable dangerous mode (skip all confirmations).
 * Check-then-set: returns false and leaves _dangerousMode untouched when the
 * warning hasn't been acknowledged yet — callers must branch on the return value.
 */
function enableDangerousMode() {
  const perms = loadPermissions();
  if (perms.dangerousAcknowledged !== true) {
    return false;
  }
  _dangerousMode = true;
  return true;
}

/**
 * Acknowledge dangerous mode warning (first-time).
 */
function acknowledgeDangerousMode() {
  const perms = loadPermissions();
  perms.dangerousAcknowledged = true;
  savePermissions();
  _dangerousMode = true;
}

function isDangerousMode() {
  return _dangerousMode;
}

function disableDangerousMode() {
  _dangerousMode = false;
}

/**
 * Check if a tool call is pre-approved.
 */
function isApproved(toolName) {
  const perms = loadPermissions();
  return perms.approved[toolName] === true;
}

/**
 * Pre-approve a tool (remember for session).
 */
function approveTool(toolName, persist = false) {
  const perms = loadPermissions();
  perms.approved[toolName] = true;
  if (persist) savePermissions();
}

/**
 * Get the risk level info for a tool.
 */
function getToolRisk(toolName) {
  const tool = _allTools.find((t) => t.name === toolName);
  if (!tool) return RISK_LEVELS.medium;
  return RISK_LEVELS[tool.risk] || RISK_LEVELS.medium;
}

/**
 * Format tool call for display to user (for confirmation prompt).
 */
function formatToolCall(toolName, params) {
  const tool = _allTools.find((t) => t.name === toolName);
  const risk = getToolRisk(toolName);
  const riskColor = chalk[risk.color] || chalk.yellow;

  let display = '';
  display += chalk.bold(`  工具调用: ${toolName}\n`);
  display += `  ${riskColor(`[${risk.label}]`)} ${tool?.description || ''}\n`;

  if (params && Object.keys(params).length > 0) {
    display += chalk.dim('  参数:\n');
    for (const [key, value] of Object.entries(params)) {
      const displayVal =
        typeof value === 'string' && value.length > 100
          ? value.slice(0, 100) + '...'
          : JSON.stringify(value);
      display += chalk.dim(`    ${key}: `) + displayVal + '\n';
    }
  }

  return display;
}

/**
 * Request user confirmation for a tool call.
 * Returns: 'allow' | 'allow-session' | 'allow-always' | 'deny'
 *
 * Interactive selection (Claude Code style):
 *   1. Yes             — Execute this time only
 *   2. Yes, allow all  — Trust this tool for current session (shift+tab)
 *   3. No              — Refuse execution
 *   Esc to cancel · Tab to amend
 */
async function requestPermission(toolName, params) {
  _lastDenyNonInteractive = false;
  // Auto-approve safe tools
  const tool = _allTools.find((t) => t.name === toolName);
  if (tool && tool.risk === 'safe') return 'allow';

  // Dangerous mode = auto-approve everything
  if (_dangerousMode) return 'allow';

  // Previously approved (persisted or session)
  if (isApproved(toolName)) return 'allow';

  // 非交互降级(T-011):走到这里说明是非 safe 且未预批准的工具。stdin 无 TTY 或
  // KHY_HEADLESS=true 时绝不进 readline(服务态无人在场,question 回调可能永不
  // 触发,Promise 挂死整个确认链)—— 按风险策略机器裁决:deny 并注明原因。
  if (!_isInteractiveStdin()) {
    _lastDenyNonInteractive = true;
    try {
      process.stderr.write(
        `[toolCalling] requestPermission: 非交互环境(stdin 无 TTY 或 KHY_HEADLESS=true)，` +
          `工具 ${toolName}(risk=${getToolRisk(toolName).label})已自动拒绝(non-interactive auto-denied)\n`
      );
    } catch (_) {}
    return 'deny';
  }

  // Ask user with detailed display
  console.log('');
  console.log(formatToolCall(toolName, params));

  // Show reasoning if available
  if (params._reasoning) {
    console.log(chalk.dim('  AI 思考:'));
    console.log(chalk.dim(`     ${params._reasoning}`));
    console.log('');
  }

  // Interactive selection (Claude Code style)
  const riskInfo = getToolRisk(toolName);
  const question =
    chalk.yellow(`  Do you want to execute `) + chalk.bold(toolName) + chalk.yellow('?');
  console.log(question);
  console.log(`  ${chalk.white('❯ 1.')} ${chalk.green('Yes')}`);
  console.log(
    `    ${chalk.white('2.')} ${chalk.cyan('Yes, allow all during this session')} ${chalk.dim('(shift+tab)')}`
  );
  console.log(`    ${chalk.white('3.')} ${chalk.red('No')}`);
  console.log('');
  console.log(chalk.dim('  Esc to cancel · Tab to amend'));

  const answer = await askUser(chalk.dim('  > '), { timeoutMs: _PERMISSION_PROMPT_TIMEOUT_MS });
  if (answer === null) {
    // 60s 无输入:视为拒绝并如实告知(动作+目标+结果),不假装成功、不挂死等待。
    console.log(chalk.red(`  ✗ 确认超时(${_PERMISSION_PROMPT_TIMEOUT_MS / 1000}s 无输入)，已按拒绝处理`));
    return 'deny';
  }
  const normalized = answer.trim().toLowerCase();

  switch (normalized) {
    case '1':
    case 'y':
    case 'yes':
    case '':
      return 'allow';

    case '2':
    case 's':
    case 'session':
      approveTool(toolName, false); // Session only (not persisted)
      console.log(chalk.green(`  ✓ Trusted "${toolName}" for this session`));
      return 'allow-session';

    case 'a':
    case 'always':
    case 'trust':
      approveTool(toolName, true); // Persist to disk
      console.log(chalk.green(`  ✓ Permanently trusted "${toolName}"`));
      return 'allow-always';

    case '3':
    case 'n':
    case 'no':
    case 'deny':
      console.log(chalk.red(`  ✗ Denied "${toolName}"`));
      return 'deny';

    default:
      // Unknown input = deny for safety
      console.log(chalk.red(`  ✗ Unrecognized input, denied`));
      return 'deny';
  }
}

/**
 * Execute a tool call with permission checking.
 */
async function executeTool(toolName, params = {}) {
  const tool = _allTools.find((t) => t.name === toolName);
  if (!tool) {
    return { success: false, error: `Unknown tool: ${toolName}` };
  }

  // Check permission
  const permission = await requestPermission(toolName, params);
  if (permission === 'deny') {
    // T-011:「用户亲手拒绝」与「非交互自动拒绝」在结果里必须可区分 —— 模型据此
    // 决定改走无需确认的路径还是放弃。
    return {
      success: false,
      denied: true,
      error: _lastDenyNonInteractive
        ? '工具执行被自动拒绝：当前为非交互环境（stdin 无 TTY 或 KHY_HEADLESS=true），非 safe 工具默认不执行；如需放行请先在交互终端批准该工具或配置持久批准'
        : 'User denied tool execution',
    };
  }

  // Execute
  try {
    const result = await tool.handler(params);
    return result;
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Get the tool definitions in Claude/OpenAI function-calling format.
 * Used when sending messages to AI models that support tool use.
 */
function getToolDefinitions() {
  return _allTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(tool.parameters || {}).map(([key, spec]) => [
          key,
          { type: spec.type || 'string', description: spec.description || '' },
        ])
      ),
      required: Object.entries(tool.parameters || {})
        .filter(([, spec]) => spec.required)
        .map(([key]) => key),
    },
  }));
}

/**
 * Register an MCP server connection.
 *
 * Idempotent per server name (T-034: 与 backend 版 services/tool/toolCalling.js 同步的
 * 语义——此前直接 push,重连同一台 server 会堆叠重复 function 名与 server 条目)。
 * Re-registering first drops the prior server entry and its previously exposed
 * `mcp_<server>_*` tools; cross-server naming stays collision-free because each
 * tool is namespaced by the unique server name (`mcp_<server>_<tool>`).
 */
function registerMCPServer(server) {
  if (!server || !server.name) {
    throw new Error('MCP server must have a name');
  }
  const serverName = String(server.name);
  const toolPrefix = `mcp_${serverName}_`;
  // Drop any prior registration for this server (idempotent re-register).
  _mcpServers = _mcpServers.filter((s) => s && s.name !== serverName);
  _allTools = _allTools.filter(
    (t) =>
      !(t && t.category === 'mcp' && typeof t.name === 'string' && t.name.startsWith(toolPrefix))
  );
  _mcpServers.push(server);
  // Register MCP tools into the tool registry
  if (server.tools) {
    for (const tool of server.tools) {
      _allTools.push({
        name: `mcp_${serverName}_${tool.name}`,
        description: `[MCP:${server.name}] ${tool.description}`,
        category: 'mcp',
        risk: 'medium',
        parameters: tool.inputSchema?.properties || {},
        handler: async (params) => {
          return server.callTool(tool.name, params);
        },
      });
    }
  }
}

/**
 * Register a custom tool (from plugin or skill).
 */
function registerTool(tool) {
  if (!tool.name || !tool.handler) throw new Error('Tool must have name and handler');
  tool.risk = tool.risk || 'medium';
  tool.category = tool.category || 'custom';
  _allTools.push(tool);
}

/**
 * List all registered tools.
 */
function listTools() {
  return _allTools.map((t) => ({
    name: t.name,
    description: t.description,
    category: t.category,
    risk: t.risk,
  }));
}

/**
 * Get MCP servers.
 */
function getMCPServers() {
  return _mcpServers;
}

// ── Helper ──

// timeoutMs > 0 时超时 resolve null(调用方按 deny 收尾);0/负数 = 不设超时(旧行为)。
function askUser(prompt, { timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutTimer = null;
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      try {
        rl.close();
      } catch (_) {}
      resolve(value);
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => finish(null), timeoutMs);
    }
    rl.question(prompt, (answer) => finish(answer));
  });
}

module.exports = {
  // Core
  executeTool,
  getToolDefinitions,
  listTools,
  formatToolCall,

  // Permissions
  requestPermission,
  enableDangerousMode,
  disableDangerousMode,
  isDangerousMode,
  acknowledgeDangerousMode,
  approveTool,
  isApproved,

  // Registration
  registerTool,
  registerMCPServer,
  getMCPServers,

  // Constants
  RISK_LEVELS,
  BUILTIN_TOOLS,
};
