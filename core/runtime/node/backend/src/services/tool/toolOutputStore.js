'use strict';

/**
 * toolOutputStore — 会话级「工具产物」落盘真源。
 *
 * 解决的问题（对标 mcode / Claude Code 的 reports/tool-outputs/）：
 *   压缩与大输出截断过去把图片降级成 `[image: mime]`、把超长输出截掉尾部，
 *   两种都让信息**不可回读** —— 模型于是开始描述自己看不到的像素，用户也发现
 *   「压缩前看到过的图，压缩后就没了」。本模块给这两类产物一个**带路径的家**：
 *   正文里只留一行「含路径的说明」，模型用 Read 工具按路径取回原文。
 *
 * 三条设计约束：
 *   1. **路径只经 dataHome 解析器取址**（CLAUDE.md B8）：禁止 process.cwd() 拼路径、
 *      禁止在仓库根或任何子目录造 .khy/.khyos/.khy-runtime 影子树。
 *   2. **落盘失败绝不抛**：本模块所有写路径 best-effort，失败返回 null，
 *      调用方据此回退到原有行为 —— 压缩/工具结果热路径不能因为磁盘问题炸掉。
 *   3. **同会话可检索**：每个会话目录下维护 index.jsonl，按会话列出产物。
 *
 * 目录形状（均在数据家内，非仓库内）：
 *   <dataHome>/T1-domains/telemetry/reports/tool-outputs/<sessionId>/
 *     ├─ image-<tool>-<ts>-<rand>.bin     压缩期落盘的图片（原始字节）
 *     ├─ output-<tool>-<ts>-<rand>.txt    超长工具输出（全文）
 *     └─ index.jsonl                      每行一条产物记录，供 listToolOutputs 读
 *
 * `sessionId` 缺失/非法时落到 `_unsessioned` 桶：**「降级后一定带可读路径」这条
 * 不变量不依赖调用方是否串好了 sessionId** —— 否则没传 sessionId 的路径会静默
 * 退回无路径占位符，那正是本模块要消灭的形态。
 *
 * @module services/tool/toolOutputStore
 */

const fs = require('fs');
const path = require('path');

const { getDataDir } = require('../../utils/dataHome');

/** sessionId 缺失/非法时的桶名。刻意可读：目录列表里一眼看出「这批没有会话上下文」。 */
const UNSESSIONED_BUCKET = '_unsessioned';
/** 每会话的产物索引（JSONL，一行一条）。 */
const INDEX_FILE = 'index.jsonl';
/** 目录名安全化后的最大长度（防止超长 sessionId 撞上 Windows MAX_PATH）。 */
const MAX_SESSION_SEGMENT = 120;
/** listToolOutputs 最多回多少条（防呆：读整个历史目录把调用方撑爆）。 */
const MAX_LIST_ENTRIES = 200;

/**
 * 把任意 sessionId 压成安全的单段目录名。
 * 空 / 非字符串 / 全是非法字符 → `_unsessioned`。
 * @param {*} sessionId
 * @returns {string}
 */
function normalizeSessionId(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!raw) {
    return UNSESSIONED_BUCKET;
  }
  // 只保留目录名安全字符；前导点去掉（Windows 下 `.`/`..` 是特殊段）。
  const safe = raw
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, MAX_SESSION_SEGMENT);
  return safe || UNSESSIONED_BUCKET;
}

/**
 * 会话级工具产物目录（不存在则创建）。
 * @param {string} [sessionId]
 * @returns {string} 绝对路径
 */
function getToolOutputDir(sessionId) {
  return getDataDir('reports', 'tool-outputs', normalizeSessionId(sessionId));
}

/**
 * 会话级**快照**目录（pre-edit 文件快照，/rewind 的数据源）。
 *
 * 真源在 fileHistoryService（它持有 HISTORY_BASE_DIR）；这里只做委托，**不复制路径知识** ——
 * 第二份路径拷贝正是本仓反复付过学费的那种漂移。`undefined`/空 sessionId 的语义也跟随
 * 它：用当前会话（与 tool-outputs 的 `_unsessioned` 桶刻意不同，因为快照 store 有
 * 「当前会话」这个概念，而产物目录没有）。
 *
 * @param {string} [sessionId] - 省略时取 fileHistoryService 的当前会话
 * @returns {string|null} 绝对路径；解析器不可用时返回 null（调用方据此省略该行）
 */
function getSessionSnapshotDir(sessionId) {
  const raw = typeof sessionId === 'string' && sessionId.trim() ? sessionId : '';
  try {
    const fh = require('../fileHistoryService');
    if (fh && typeof fh.getSessionDir === 'function') {
      return fh.getSessionDir(raw);
    }
  } catch {
    /* fileHistoryService unavailable → no path to report */
  }
  return null;
}

/** 生成产物文件名：<kind>-<tool>-<ts>-<rand><ext>。 */
function _buildFileName(kind, toolName, ext) {
  const safeTool =
    String(toolName || 'tool')
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 60) || 'tool';
  const rand = Math.random().toString(36).slice(2, 8);
  return `${kind}-${safeTool}-${Date.now()}-${rand}${ext}`;
}

/** 追加一条索引记录。失败静默 —— 索引是检索便利，不是正确性前提。 */
function _appendIndexEntry(dir, entry) {
  try {
    fs.appendFileSync(path.join(dir, INDEX_FILE), `${JSON.stringify(entry)}\n`, 'utf-8');
  } catch {
    /* index is best-effort */
  }
}

/**
 * 把一段内容落盘到会话产物目录，返回可写进正文的路径信息。
 *
 * `content` 可以是字符串（按 utf-8 写）或 Buffer（原样写 —— 图片走这条路，
 * base64 解码后的字节必须逐字节保真，不能过一次 utf-8 编解码）。
 *
 * @param {object} args
 * @param {string} [args.sessionId]
 * @param {string} [args.toolName] - 产生产物的工具名（只进文件名与索引）
 * @param {string|Buffer} args.content - 要落盘的全文/原图
 * @param {'output'|'image'} [args.kind='output'] - 产物类型（决定扩展名与索引 kind）
 * @returns {{ filePath: string, fileName: string, dir: string, bytes: number }|null}
 *         落盘失败返回 null（调用方回退原有行为）
 */
function persistToolOutput({ sessionId, toolName = 'tool', content, kind = 'output' }) {
  // 空内容不落盘：造一个 0 字节文件只会让「Read 那个路径」拿到更少的 Information。
  if (Buffer.isBuffer(content)) {
    if (content.length === 0) {
      return null;
    }
  } else if (typeof content !== 'string' || content.length === 0) {
    return null;
  }
  const isBuffer = Buffer.isBuffer(content);
  let dir;
  try {
    dir = getToolOutputDir(sessionId);
  } catch {
    return null;
  }
  const isImage = kind === 'image';
  const fileName = _buildFileName(isImage ? 'image' : 'output', toolName, isImage ? '.bin' : '.txt');
  const filePath = path.join(dir, fileName);
  const bytes = isBuffer ? content.length : Buffer.byteLength(content, 'utf-8');
  try {
    fs.writeFileSync(filePath, content);
  } catch {
    return null;
  }
  _appendIndexEntry(dir, {
    file: fileName,
    kind: isImage ? 'image' : 'output',
    toolName: String(toolName || 'tool'),
    bytes,
    sessionId: normalizeSessionId(sessionId),
    at: Date.now(),
  });
  return { filePath, fileName, dir, bytes };
}

/**
 * 列出某会话已落盘的产物（倒序，最新在前）。
 * 读 index.jsonl；索引缺失/损坏时回退到目录枚举（不抛）。
 *
 * @param {string} [sessionId]
 * @returns {Array<{ file: string, path: string, kind: string, bytes: number }>}
 */
function listToolOutputs(sessionId) {
  let dir;
  try {
    dir = getToolOutputDir(sessionId);
  } catch {
    return [];
  }
  const out = [];
  const seen = new Set();
  try {
    const raw = fs.readFileSync(path.join(dir, INDEX_FILE), 'utf-8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0 && out.length < MAX_LIST_ENTRIES; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // 半行（并发追加被截断）→ 跳过，不让坏行污染整个列表
      }
      if (!entry || typeof entry.file !== 'string' || seen.has(entry.file)) continue;
      seen.add(entry.file);
      out.push({
        file: entry.file,
        path: path.join(dir, entry.file),
        kind: entry.kind === 'image' ? 'image' : 'output',
        bytes: Number.isFinite(entry.bytes) ? entry.bytes : 0,
      });
    }
  } catch {
    /* no/corrupt index → fall back to a directory listing below */
  }
  if (out.length > 0) {
    return out;
  }
  try {
    const names = fs.readdirSync(dir).filter((n) => n !== INDEX_FILE).sort().reverse();
    for (const name of names.slice(0, MAX_LIST_ENTRIES)) {
      out.push({
        file: name,
        path: path.join(dir, name),
        kind: name.startsWith('image-') ? 'image' : 'output',
        bytes: 0,
      });
    }
  } catch {
    /* dir unreadable → empty list */
  }
  return out;
}

/**
 * 生成「会话资产目录说明」块，追加在压缩摘要末尾。
 *
 * 目的：摘要模型可能把某张图的路径漏掉，但只要目录说明在，模型仍然知道**去哪找**。
 * 这是「不为塞下图片把整段对话压成摘要」的配套件 —— 两行目录说明换来的 token
 * 远小于重新贴一张图。
 *
 * @param {object} args
 * @param {string} [args.sessionId]
 * @param {Array<{mime?: string, path: string}>} [args.images] - 本轮被搬走的图片
 * @returns {string} 可直接拼接进摘要的文本块（无内容时返回 ''）
 */
function describeSessionAssets({ sessionId, images = [] } = {}) {
  const lines = [
    '[Session artifact directories — content too large to keep inline was moved here. ' +
      'Read any of these paths back with the Read tool to recover the original.]',
  ];
  const snapshotDir = getSessionSnapshotDir(sessionId);
  if (snapshotDir) {
    lines.push(`- snapshots/ (pre-edit file snapshots, source for /rewind): ${snapshotDir}`);
  }
  const outputDir = getToolOutputDir(sessionId);
  lines.push(`- reports/tool-outputs/ (persisted tool outputs and images): ${outputDir}`);

  const moved = Array.isArray(images)
    ? images.filter((img) => img && typeof img.path === 'string' && img.path)
    : [];
  if (moved.length > 0) {
    lines.push(
      '[Images moved out of the folded history this round — read the path to see the image; ' +
        'do not describe pixels you have not read back:]'
    );
    for (const img of moved) {
      lines.push(`- ${img.mime || 'image'} → ${img.path}`);
    }
  }

  return `\n\n${lines.join('\n')}`;
}

module.exports = {
  UNSESSIONED_BUCKET,
  INDEX_FILE,
  normalizeSessionId,
  getToolOutputDir,
  getSessionSnapshotDir,
  persistToolOutput,
  listToolOutputs,
  describeSessionAssets,
};
