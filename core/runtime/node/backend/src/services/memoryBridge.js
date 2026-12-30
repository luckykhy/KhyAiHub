'use strict';

/**
 * memoryBridge.js — Bridge between ToolSpec protocol and existing memory systems.
 *
 * Integrates the new ToolSpec protocol with Khy OS's existing memory
 * infrastructure (memoryKairos, memoryEngine, memoryCompressor, etc.)
 *
 * Architecture:
 *   - MemoryBridge: unified interface for memory operations
 *   - MemoryTool: ToolSpec-compatible memory tools
 *   - MemoryRecall: intelligent memory retrieval
 *
 * Key capabilities:
 *   1. ToolSpec-compatible memory read/write tools
 *   2. Automatic memory triggering from tool results
 *   3. Session priming with relevant memories
 *   4. Background memory consolidation
 *   5. Memory-aware context injection
 *
 * @module memoryBridge
 */

const fs = require('fs');
const path = require('path');

const { ToolSpec, ToolResult, ToolCategory, RiskLevel } = require('./toolSpec');
const { getMemoryDataDir, resolveDataPath } = require('../utils/dataHome');

// ── Memory Types ─────────────────────────────────────────────────────────

const MemoryType = Object.freeze({
  USER: 'user',           // User profile, preferences
  FEEDBACK: 'feedback',   // Corrections, guidance
  PROJECT: 'project',     // Ongoing work, decisions
  REFERENCE: 'reference', // External resources
  SESSION: 'session',     // Session-scoped ephemeral
});

// ── Memory Root ───────────────────────────────────────────────────────────

// Pure resolution — no mkdir. Used for reads, probes and for composing file
// paths, so "does the directory exist" stays a real question. appHome
// injection (DI / test isolation) wins over the resolver.
//
// The old `path.join(appHome || '', 'memory')` degraded to a cwd-RELATIVE path
// whenever appHome was missing — and the only production caller
// (systemIntegration) passes none — which made this module create a `memory/`
// shadow directory at the repo root.
function _memoryDir(appHome) {
  if (appHome) {
    return path.join(appHome, 'memory');
  }
  return resolveDataPath('memory');
}

// Write side: same root as _memoryDir (a probe and a write can never disagree
// about where memory lives), plus the mkdir the write needs.
function _memoryWriteDir(appHome, ...segments) {
  if (appHome) {
    const dir = path.join(appHome, 'memory', ...segments);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return getMemoryDataDir(...segments);
}

// ── Memory Tool Factory ──────────────────────────────────────────────────

/**
 * Create ToolSpec-compatible memory tools.
 * @param {object} options
 * @param {string} [options.appHome] - Override for the memory root; when omitted
 *   the dataHome resolver decides (portable installs land under the project
 *   data home, regular installs under the data home)
 * @param {function} options.llmClient - LLM client for consolidation
 * @returns {ToolSpec[]}
 */
function createMemoryTools(options = {}) {
  const { appHome } = options;
  const memoryDir = _memoryDir(appHome);

  // Ensure memory directory exists
  function ensureMemoryDir() {
    _memoryWriteDir(appHome);
    for (const sub of ['logs', 'user', 'feedback', 'project', 'reference']) {
      _memoryWriteDir(appHome, sub);
    }
  }

  // Get daily log path
  function getDailyLogPath() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    const dir = _memoryWriteDir(appHome, 'logs', String(year), month);
    return path.join(dir, `${year}-${month}-${day}.md`);
  }

  // Read memory index
  function readMemoryIndex() {
    const indexPath = path.join(memoryDir, 'MEMORY.md');
    try {
      if (fs.existsSync(indexPath)) {
        return fs.readFileSync(indexPath, 'utf-8');
      }
    } catch {
      // Ignore read errors
    }
    return '';
  }

  // Append to daily log
  function appendDailyLog(entry) {
    ensureMemoryDir();
    const logPath = getDailyLogPath();
    const timestamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const logEntry = `\n## ${timestamp}\n${entry}\n`;
    fs.appendFileSync(logPath, logEntry, 'utf-8');
  }

  // Find relevant memories
  function findRelevantMemories(query, limit = 5) {
    const results = [];
    const queryLower = query.toLowerCase();

    // Search in each memory type directory
    for (const type of Object.values(MemoryType)) {
      if (type === MemoryType.SESSION) continue;
      const typeDir = path.join(memoryDir, type);
      if (!fs.existsSync(typeDir)) continue;

      try {
        const files = fs.readdirSync(typeDir).filter(f => f.endsWith('.md'));
        for (const file of files) {
          const filePath = path.join(typeDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const contentLower = content.toLowerCase();

          // Simple keyword matching
          const words = queryLower.split(/\s+/);
          let score = 0;
          for (const word of words) {
            if (word.length > 2 && contentLower.includes(word)) {
              score += 1;
            }
          }

          if (score > 0) {
            results.push({
              type,
              file: file.slice(0, -3), // Remove .md
              path: filePath,
              score,
              preview: content.slice(0, 200),
            });
          }
        }
      } catch {
        // Ignore read errors
      }
    }

    // Sort by score and limit
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  // ── Memory Tools ────────────────────────────────────────────────────

  const readMemoryTool = new ToolSpec({
    name: 'read_memory',
    description: 'Read from long-term memory. Search for relevant memories by keyword, read daily logs, or browse memory categories (user/feedback/project/reference).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query to find relevant memories' },
        type: { type: 'string', description: 'Memory type filter: user, feedback, project, reference' },
        limit: { type: 'number', description: 'Max results (default: 5)' },
      },
    },
    execute: async (params) => {
      const query = params.query || '';
      const limit = params.limit || 5;

      if (!query) {
        // Return memory index
        const index = readMemoryIndex();
        return ToolResult.success({
          index: index || '(Memory index is empty)',
          categories: Object.values(MemoryType).filter(t => t !== MemoryType.SESSION),
        });
      }

      const memories = findRelevantMemories(query, limit);
      return ToolResult.success({
        query,
        found: memories.length,
        memories: memories.map(m => ({
          type: m.type,
          name: m.file,
          preview: m.preview,
        })),
      });
    },
    readOnly: true,
    mutatesFiles: false,
    requiresPermission: false,
    parallelSafe: true,
    category: ToolCategory.LOCAL,
    risk: RiskLevel.SAFE,
    aliases: ['recall_memory', 'search_memory'],
    activityDescription: '检索记忆',
  });

  const writeMemoryTool = new ToolSpec({
    name: 'write_memory',
    description: 'Write to long-term memory. Store user preferences, project context, feedback, or reference information for future recall.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: 'Memory type: user, feedback, project, reference',
          enum: ['user', 'feedback', 'project', 'reference'],
        },
        name: { type: 'string', description: 'Memory name/identifier (e.g., "user-preferences", "project-khyos")' },
        content: { type: 'string', description: 'Memory content to store' },
        append: { type: 'boolean', description: 'Append to existing memory instead of overwriting' },
      },
      required: ['type', 'name', 'content'],
    },
    execute: async (params) => {
      const { type, name, content, append } = params;

      if (!Object.values(MemoryType).includes(type)) {
        return ToolResult.error(`Invalid memory type: ${type}. Must be one of: ${Object.values(MemoryType).join(', ')}`);
      }

      ensureMemoryDir();
      const typeDir = _memoryWriteDir(appHome, type);

      const safeName = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
      const filePath = path.join(typeDir, `${safeName}.md`);

      try {
        let finalContent = content;
        if (append && fs.existsSync(filePath)) {
          const existing = fs.readFileSync(filePath, 'utf-8');
          finalContent = `${existing}\n\n${content}`;
        }

        // Atomic write
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, finalContent, 'utf-8');
        fs.renameSync(tmpPath, filePath);

        // Log the write
        appendDailyLog(`[write_memory] ${type}/${name}: ${content.slice(0, 100)}...`);

        return ToolResult.success({
          type,
          name,
          path: filePath,
          action: append ? 'appended' : 'written',
          bytes: finalContent.length,
        });
      } catch (err) {
        return ToolResult.error(`Failed to write memory: ${err.message}`);
      }
    },
    readOnly: false,
    mutatesFiles: true,
    requiresPermission: false,
    parallelSafe: false,
    category: ToolCategory.LOCAL,
    risk: RiskLevel.LOW,
    aliases: ['store_memory', 'remember'],
    activityDescription: '写入记忆',
  });

  const logActivityTool = new ToolSpec({
    name: 'log_activity',
    description: 'Log an activity or event to the daily log. Useful for tracking decisions, milestones, or notable events.',
    inputSchema: {
      type: 'object',
      properties: {
        entry: { type: 'string', description: 'Activity entry to log' },
        tag: { type: 'string', description: 'Optional tag (e.g., "decision", "milestone", "bug")' },
      },
      required: ['entry'],
    },
    execute: async (params) => {
      const { entry, tag } = params;
      const taggedEntry = tag ? `[${tag}] ${entry}` : entry;

      try {
        appendDailyLog(taggedEntry);
        return ToolResult.success({
          logged: true,
          entry: entry.slice(0, 100),
          tag: tag || null,
        });
      } catch (err) {
        return ToolResult.error(`Failed to log activity: ${err.message}`);
      }
    },
    readOnly: false,
    mutatesFiles: true,
    requiresPermission: false,
    parallelSafe: false,
    category: ToolCategory.LOCAL,
    risk: RiskLevel.SAFE,
    aliases: ['log_event', 'daily_log'],
    activityDescription: '记录日志',
  });

  return [readMemoryTool, writeMemoryTool, logActivityTool];
}

// ── Memory Bridge Class ──────────────────────────────────────────────────

/**
 * Bridge between ToolSpec protocol and memory systems.
 */
class MemoryBridge {
  /**
   * @param {object} options
   * @param {string} [options.appHome] - Override for the memory root
   * @param {object} options.registry - ToolRegistry instance
   */
  constructor(options = {}) {
    this._appHome = options.appHome;
    this._registry = options.registry;
    this._tools = createMemoryTools(options);

    if (this._registry) {
      for (const tool of this._tools) {
        this._registry.register(tool);
      }
    }
  }

  /**
   * Get memory tools.
   * @returns {ToolSpec[]}
   */
  getTools() {
    return this._tools;
  }

  /**
   * Get memory system status.
   * @returns {object}
   */
  getStatus() {
    const memoryDir = _memoryDir(this._appHome);
    const exists = fs.existsSync(memoryDir);

    return {
      memoryDir,
      exists,
      tools: this._tools.map(t => t.name),
    };
  }
}

// ── Module Exports ────────────────────────────────────────────────────────

/**
 * 只读门面（[DESIGN-ARCH-249] §9 信息 API）：复用 read_memory 工具的实现，
 * 不复制检索逻辑——单一真源在 createMemoryTools 闭包内。
 * @param {object} [opts] { query, type, limit }
 * @returns {Promise<object>} 规范化 { success, ... } 结果
 */
async function readMemoryFacade(opts = {}) {
  const { query = '', type, limit = 5 } = opts;
  const tools = createMemoryTools({});
  const readTool = tools.find((t) => t.name === 'read_memory');
  if (!readTool || typeof readTool.execute !== 'function') {
    return { success: false, error: 'read_memory 工具不可用' };
  }
  const params = { query: String(query || ''), limit };
  if (type) params.type = String(type);
  const result = await readTool.execute(params);
  // ToolResult：.content 为数据、.isError 为失败标志（getter）。
  if (result && result.isError === false && result.content) {
    return { success: true, ...(typeof result.content === 'object' ? result.content : { value: result.content }) };
  }
  return { success: false, error: (result && result.content) ? String(result.content) : 'read_memory 执行失败' };
}

/**
 * 写门面（[DESIGN-ARCH-249] §7 操作 API）：复用 write_memory 工具的实现，
 * 与 readMemoryFacade 对称——单一真源不搬家。
 * @param {object} [opts] { type, name, content, append }
 * @returns {Promise<object>} 规范化 { success, ... } 结果
 */
async function writeMemoryFacade(opts = {}) {
  const { type, name, content, append } = opts;
  if (!type || !name || content == null) {
    return { success: false, error: 'write_memory 需要 type / name / content' };
  }
  const tools = createMemoryTools({});
  const writeTool = tools.find((t) => t.name === 'write_memory');
  if (!writeTool || typeof writeTool.execute !== 'function') {
    return { success: false, error: 'write_memory 工具不可用' };
  }
  const result = await writeTool.execute({ type, name, content, append: !!append });
  if (result && result.isError === false && result.content) {
    const data = typeof result.content === 'object' ? result.content : { value: result.content };
    return { success: true, ...data };
  }
  return { success: false, error: (result && result.content) ? String(result.content) : 'write_memory 执行失败' };
}

/**
 * 删门面（[DESIGN-ARCH-249] §8）：按 type/name 定位记忆 md 文件并删除。
 * 与 read/write 对称；文件名规则与 write_memory 一致（sanitize + 截断 100）。
 */
function deleteMemoryFacade(opts = {}) {
  const { type, name } = opts;
  if (!type || !name) {
    return Promise.resolve({ success: false, error: 'delete_memory 需要 type / name' });
  }
  if (!Object.values(MemoryType).includes(type) || type === MemoryType.SESSION) {
    return Promise.resolve({ success: false, error: `非法记忆类型：${type}` });
  }
  const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  // appHome 传 null → _memoryWriteDir 回落数据家根（与 write_memory 同一落点）。
  const filePath = path.join(_memoryWriteDir(null, type), `${safeName}.md`);
  try {
    if (!fs.existsSync(filePath)) {
      return Promise.resolve({ success: false, error: `记忆不存在：${type}/${safeName}` });
    }
    fs.unlinkSync(filePath);
    return Promise.resolve({ success: true, action: 'deleted', type, name: safeName, path: filePath });
  } catch (err) {
    return Promise.resolve({ success: false, error: `删除失败：${(err && err.message) || err}` });
  }
}

module.exports = {
  MemoryBridge,
  MemoryType,
  createMemoryTools,
  readMemoryFacade,
  writeMemoryFacade,
  deleteMemoryFacade,
};
