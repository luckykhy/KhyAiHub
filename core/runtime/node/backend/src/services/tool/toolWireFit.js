'use strict';

/**
 * toolWireFit.js — 工具表「线材适配」纯叶子：把工具名/数量/schema 压进 provider 的限制内。
 *
 * 为什么存在（2026-12-07 ZCode 侧实证）：
 *   `mcp__<server>__<tool>` 这层前缀很容易把名字撑过 64 字符（本机 android-emulator 最长 71）。
 *   MCP 规范允许 128，OpenAI 只允许 64；网关对超长名**整包** 400，且错误常被上游包成
 *   provider_error，用户看到的只是一句无信息的失败。同一请求去掉工具即 200、把名字截到
 *   64 也即 200——问题不在模型，在发出的工具表。
 *
 * 三条限制一次处理：名字长度（改名 + 可逆映射）、工具数量、单个 schema 体积。
 * 改名用确定性哈希后缀：同一输入永远得到同一名字，prompt 缓存不会因为改名而整段失效。
 *
 * 回解：`resolveWireName()` 把模型返回的线材名映射回注册名。分发侧
 * （toolCalling / mcp.callMCPTool）必须先过这一步，否则改名后的调用会变成「未知工具」。
 *
 * 门控：`KHY_TOOL_WIRE_FIT=off` 关闭（逐字节回退今日行为）；
 *       `KHY_TOOL_NAME_MAX_CHARS` 覆盖名字上限（numeric，默认 64）。
 */

const crypto = require('node:crypto');
const { priorityOf } = require('./toolTableBudget');

/** provider → 线材限制。nameMax 与 OpenAI function name 契约一致（1–64）。 */
const PROVIDER_LIMITS = Object.freeze({
  openai: { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
  'openai-compatible': { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
  'openai-responses': { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
  anthropic: { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
  gemini: { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
  default: { nameMax: 64, descMax: 4096, maxTools: 256, schemaBytesMax: 16384 },
});

/** 改名后名字 → 注册名。进程级、确定性；有上限，避免长会话无限增长。 */
const WIRE_TO_CANONICAL = new Map();
const WIRE_MAP_MAX = 5000;

const _STRIP_KEYS = new Set(['$schema', '$id', '$comment', '$anchor', '$dynamicAnchor']);
const _HARD_STRIP_KEYS = new Set(['examples', 'default']);

function _flagRegistry() {
  try {
    return require('../../utils/flagRegistry');
  } catch {
    return null;
  }
}

function _fitEnabled(env) {
  const reg = _flagRegistry();
  if (reg && typeof reg.isFlagEnabled === 'function') {
    try {
      return reg.isFlagEnabled('KHY_TOOL_WIRE_FIT', env || process.env);
    } catch {
      return true;
    }
  }
  return true;
}

function _nameMaxOverride(env) {
  const reg = _flagRegistry();
  if (reg && typeof reg.resolveNumeric === 'function') {
    try {
      const n = reg.resolveNumeric('KHY_TOOL_NAME_MAX_CHARS', env || process.env);
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* fallthrough */
    }
  }
  return 0;
}

function limitsFor(apiFormat, env) {
  const base = PROVIDER_LIMITS[apiFormat] || PROVIDER_LIMITS.default;
  const override = _nameMaxOverride(env);
  if (!override || override === base.nameMax) return base;
  return { ...base, nameMax: override };
}

function _nameOf(def) {
  if (!def || typeof def !== 'object') return '';
  return String(def.name || (def.function && def.function.name) || '');
}

function _renameDef(def, wireName) {
  const copy = { ...def };
  if (copy.function && typeof copy.function === 'object') {
    copy.function = { ...copy.function, name: wireName };
  } else {
    copy.name = wireName;
  }
  return copy;
}

function _hashOf(name) {
  return crypto.createHash('sha1').update(String(name)).digest('hex');
}

/**
 * 截断到 max，尾部带哈希。attempt 加长哈希以解开同批撞名（仍然确定性）。
 * max 过小时退化成纯哈希前缀（仍满足长度契约）。
 */
function shortName(name, max, attempt = 0) {
  const hashLen = Math.min(16, 8 + attempt * 2);
  const hex = _hashOf(name).slice(0, hashLen);
  const headLen = max - hashLen - 1;
  if (headLen < 1) return hex.slice(0, max);
  return `${String(name).slice(0, headLen)}_${hex}`;
}

function _remember(wireName, canonicalName) {
  if (WIRE_TO_CANONICAL.size >= WIRE_MAP_MAX) {
    const oldest = WIRE_TO_CANONICAL.keys().next().value;
    WIRE_TO_CANONICAL.delete(oldest);
  }
  WIRE_TO_CANONICAL.set(wireName, canonicalName);
}

/** 线材名 → 注册名；未改名过的名字返回 null。 */
function resolveWireName(name) {
  return WIRE_TO_CANONICAL.get(String(name == null ? '' : name)) || null;
}

/** 分发侧入口：能回解就回解，否则原样返回。 */
function applyWireNameMap(name) {
  const mapped = resolveWireName(name);
  return mapped || name;
}

function _resolveRef(node, root, depth) {
  if (!node || typeof node !== 'object' || depth <= 0) return null;
  const ref = node.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#')) return null;
  const parts = ref.replace(/^#\//, '').split('/');
  let cur = root;
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return null;
    cur = cur[p];
  }
  return cur && typeof cur === 'object' ? cur : null;
}

function _slimNode(node, ctx, depth) {
  if (Array.isArray(node)) return node.map((v) => _slimNode(v, ctx, depth));
  if (!node || typeof node !== 'object') return node;

  if (node.$ref && depth < 3) {
    const target = _resolveRef(node, ctx.root, 3 - depth);
    if (target) {
      const merged = { ...target, ...node };
      delete merged.$ref;
      return _slimNode(merged, ctx, depth + 1);
    }
  }

  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (_STRIP_KEYS.has(k)) continue;
    if (ctx.hard && _HARD_STRIP_KEYS.has(k)) continue;
    if (k === 'description' && typeof v === 'string' && v.length > ctx.descMax) {
      out[k] = `${v.slice(0, ctx.descMax - 1)}…`;
      continue;
    }
    out[k] = _slimNode(v, ctx, depth);
  }
  return out;
}

function _schemaOf(def) {
  if (!def || typeof def !== 'object') return null;
  if (def.function && def.function.parameters) return def.function.parameters;
  return def.parameters || def.input_schema || null;
}

function _withSchema(def, schema) {
  const copy = { ...def };
  if (copy.function && typeof copy.function === 'object') {
    copy.function = { ...copy.function, parameters: schema };
  } else if (copy.parameters) {
    copy.parameters = schema;
  } else if (copy.input_schema) {
    copy.input_schema = schema;
  } else {
    copy.parameters = schema;
  }
  return copy;
}

function _byteLen(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

/**
 * 适配一份工具表。
 *
 * @param {Array<object>} defs 工具定义（khy 形态 `{name,description,parameters}` 或 OpenAI 形态）
 * @param {object} [opts]
 * @param {string} [opts.apiFormat] provider 协议（openai / anthropic / gemini …）
 * @param {boolean} [opts.hard] 加固档：更狠的 schema 瘦身与数量上限（400 重试用）
 * @param {object} [opts.env]
 * @param {(name:string)=>boolean} [opts.isCore] 数量裁剪时的核心集判定
 * @returns {{defs:Array<object>, dropped:Array<object>, renamed:Array<{from:string,to:string}>, stats:object}}
 */
function fitToolDefs(defs, opts = {}) {
  const env = opts.env || process.env;
  const empty = { defs, dropped: [], renamed: [], stats: { fitted: false } };
  if (!Array.isArray(defs) || defs.length === 0) return empty;
  if (!_fitEnabled(env)) return empty;

  const apiFormat = opts.apiFormat || 'default';
  const limits = limitsFor(apiFormat, env);
  const hard = opts.hard === true;
  const nameMax = hard ? Math.min(48, limits.nameMax) : limits.nameMax;
  const maxTools = hard ? Math.min(64, limits.maxTools) : limits.maxTools;
  const descMax = hard ? 1024 : limits.descMax;

  const renamed = [];
  const used = new Set();
  for (const def of defs) {
    const n = _nameOf(def);
    if (n && n.length <= nameMax) used.add(n);
  }

  let out = defs.map((def) => {
    const canonical = _nameOf(def);
    if (!canonical || canonical.length <= nameMax) return def;
    let attempt = 0;
    let wire = shortName(canonical, nameMax, attempt);
    while (used.has(wire) && attempt < 8) {
      attempt += 1;
      wire = shortName(canonical, nameMax, attempt);
    }
    used.add(wire);
    _remember(wire, canonical);
    renamed.push({ from: canonical, to: wire });
    return _renameDef(def, wire);
  });

  // schema 瘦身（$schema/$id/$comment 属元数据，正常档也删）
  let slimmed = 0;
  out = out.map((def) => {
    const schema = _schemaOf(def);
    if (!schema || typeof schema !== 'object') return def;
    let next = _slimNode(schema, { root: schema, descMax, hard }, 0);
    if (_byteLen(next) > limits.schemaBytesMax) {
      next = _slimNode(next, { root: next, descMax: 256, hard: true }, 0);
    }
    if (JSON.stringify(next) === JSON.stringify(schema)) return def;
    slimmed += 1;
    return _withSchema(def, next);
  });

  // 单条 schema 仍超限 → 宁可丢弃并记账（静默截断会让模型按残缺 schema 传参）
  const droppedBySize = [];
  out = out.filter((def) => {
    const schema = _schemaOf(def);
    if (schema && _byteLen(schema) > limits.schemaBytesMax) {
      droppedBySize.push(def);
      return false;
    }
    return true;
  });

  // 数量上限：按既有优先级（核心=0 → 元工具=1 → 其余=2）保留，其余并入 dropped
  let droppedByCount = [];
  if (out.length > maxTools) {
    const isCore = typeof opts.isCore === 'function' ? opts.isCore : () => false;
    const indexed = out.map((def, i) => ({ def, i, p: priorityOf(def, isCore) }));
    indexed.sort((a, b) => (a.p !== b.p ? a.p - b.p : a.i - b.i));
    const keepIdx = new Set(indexed.slice(0, maxTools).map((x) => x.i));
    droppedByCount = out.filter((_, i) => !keepIdx.has(i));
    out = out.filter((_, i) => keepIdx.has(i));
  }

  return {
    defs: out,
    dropped: [...droppedBySize, ...droppedByCount],
    renamed,
    stats: {
      fitted: renamed.length > 0 || slimmed > 0 || droppedBySize.length > 0 || droppedByCount.length > 0,
      count: defs.length,
      kept: out.length,
      renamed: renamed.length,
      slimmed,
      droppedBySize: droppedBySize.length,
      droppedByCount: droppedByCount.length,
      nameMax,
      maxTools,
      hard,
    },
  };
}

/** 测试用：清空进程级映射。 */
function _resetWireNameMapForTest() {
  WIRE_TO_CANONICAL.clear();
}

module.exports = {
  PROVIDER_LIMITS,
  limitsFor,
  shortName,
  fitToolDefs,
  resolveWireName,
  applyWireNameMap,
  _resetWireNameMapForTest,
};
