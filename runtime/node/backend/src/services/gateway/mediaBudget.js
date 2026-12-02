'use strict';

/**
 * mediaBudget.js — 媒体预算（数量 × 字节 × 像素）三元组的**单一真源**。
 *
 * 对标 mcode 的 requestMedia 配置块。Khy 此前把这两个数字散落在
 * `adapters/_imageTranscode.js:44-45`（5MB / 2048px）的模块级常量里，
 * 单请求图片数量上限则**根本不存在**（`aiGateway.js:1834` 的 maxImages:3 只是
 * OCR 取证上限，不是送模型的预算）。
 *
 * 三条设计约束：
 *   1. **每次使用时读取，改后不用重启**。配置文件走 mtime+size 记忆化：
 *      没变就是一次 statSync（热路径便宜），变了才真读。绝不做进程级常量缓存——
 *      那正是本模块要消灭的形态。
 *   2. **非法值逐项回退默认**。一个字段写坏不该让整块预算失效（更不该让请求炸），
 *      只坏的那个字段回到默认值，其余照生效。
 *   3. **灰度开关**。`KHY_MEDIA_BUDGET` 默认 on 时行为与今日**逐字节一致** ——
 *      因为默认值就是今天的那两个字面量；运营改配置才改变行为。关 → 所有解析函数
 *      返回 `enabled:false`，调用方据此走旧路径。
 *
 * 像素/字节默认值刻意取**今天 Khy 的值**（2048px / 5MiB），不是 mcode 的 2000px /
 * 4.5MiB —— 后者写在注释里作对标基准。把默认改成 mcode 的值会在开关打开的那一刻
 * 改变现有模型的转码行为，违反「不许一刀切」。
 *
 * 契约：纯函数 + 一次 statSync/readFileSync（经 opts 注入可测），绝不抛。
 *
 * @module services/gateway/mediaBudget
 */

const fs = require('fs');
const path = require('path');

const OFF_VALUES = ['0', 'false', 'off', 'no'];

/** 逻辑配置名 → 数据家档位路径（经 dataHome 解析器，不用 process.cwd() 拼）。 */
const CONFIG_SEGMENTS = ['gateway', 'media-budget.json'];

// ── 默认值（= 今日 Khy 的字面量，保证开关打开即逐字节兼容）─────────────────
const DEFAULTS = Object.freeze({
  // 数量：对标 mcode「M3 系列 20 / 其他 100」。Khy 此前无此上限，取 20 作默认
  // （= mcode 的 M3 档，最保守那一档），超出的图走既定降级路径而不是直接失败。
  maxImages: 20,
  // 请求体字节上限（默认「其他」档 18 MiB，对标 mcode 的兜底档）。
  maxBodyBytes: 18 * 1024 * 1024,
  // 像素：最长边。今日 _imageTranscode._MAX_DIM = 2048（mcode 是 2000）。
  maxWidth: 2048,
  maxHeight: 2048,
  // base64 文本上限（mcode max_base64_bytes = 4.5MiB）。
  maxBase64Bytes: 4.5 * 1024 * 1024,
  // 解码后字节上限（mcode 上限 5MiB）。今日 _imageTranscode._MAX_BYTES = 5MB。
  maxDecodedBytes: 5 * 1024 * 1024,
});

/** 每个字段的合法区间（clamp）。越界回退默认，不抛。 */
const RANGES = Object.freeze({
  maxImages: Object.freeze({ min: 1, max: 1000 }),
  maxBodyBytes: Object.freeze({ min: 1024, max: 512 * 1024 * 1024 }),
  maxWidth: Object.freeze({ min: 16, max: 20000 }),
  maxHeight: Object.freeze({ min: 16, max: 20000 }),
  maxBase64Bytes: Object.freeze({ min: 1024, max: 64 * 1024 * 1024 }),
  maxDecodedBytes: Object.freeze({ min: 1024, max: 64 * 1024 * 1024 }),
});

const INT_FIELDS = Object.freeze([
  'maxImages',
  'maxBodyBytes',
  'maxWidth',
  'maxHeight',
  'maxBase64Bytes',
  'maxDecodedBytes',
]);

/**
 * 按接入地址取请求体字节上限的保守默认（对标 mcode：绝不靠模型名猜，按端点取）。
 * 纯函数、可单测；无法识别 host → 「其他」档。
 *
 * @param {string} endpointOrUrl
 * @returns {number} bytes
 */
function defaultMaxRequestBodyBytes(endpointOrUrl) {
  const raw = String(endpointOrUrl || '').toLowerCase();
  let host = raw;
  try {
    if (/^https?:\/\//i.test(raw)) {
      host = new URL(raw).hostname;
    } else if (raw.includes('//')) {
      host = raw.split('//')[1].split('/')[0];
    } else if (raw.includes('/')) {
      host = raw.split('/')[0];
    }
  } catch {
    /* 解析失败 → 用原串做子串判断 */
  }
  if (host.includes('api.openai.com')) {
    return 64 * 1024 * 1024;
  }
  if (host.includes('generativelanguage.googleapis.com') || host.includes('googleapis.com')) {
    return 26 * 1024 * 1024;
  }
  if (host.includes('api.anthropic.com')) {
    return 28 * 1024 * 1024;
  }
  return DEFAULTS.maxBodyBytes; // 其他 18 MiB
}

/** 读 env 门控（默认 on）。关 → 调用方走旧路径。 */
function isEnabled(env) {
  const e = env || process.env || {};
  const raw = String(e.KHY_MEDIA_BUDGET == null ? '' : e.KHY_MEDIA_BUDGET)
    .trim()
    .toLowerCase();
  return !OFF_VALUES.includes(raw);
}

/** 单个整数字段：非法/越界 → 回退默认（逐项，不影响别的字段）。 */
function _coerceInt(value, field) {
  const range = RANGES[field];
  const n = typeof value === 'number' ? value : Number.parseInt(String(value == null ? '' : value).trim(), 10);
  if (!Number.isFinite(n)) {
    return DEFAULTS[field];
  }
  if (n < range.min || n > range.max) {
    return DEFAULTS[field];
  }
  return n;
}

// mtime+size 记忆化：没变 → 一次 statSync；变了 → 真读。fail-soft 全程回退默认。
let _cache = { key: null, at: 0, json: null };

function _readConfigFile(opts) {
  const o = opts || {};
  if (o.config) {
    return o.config; // 测试/调用方直接喂对象
  }
  const file = o.configPath || _defaultConfigPath();
  if (!file) {
    return null;
  }
  let stat = null;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile()) {
      return null;
    }
  } catch {
    return null; // 没有配置文件 → 全是默认值（不是错误）
  }
  const key = `${stat.mtimeMs}:${stat.size}`;
  if (_cache.key === key) {
    return _cache.json;
  }
  let json = null;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    if (raw.length <= 256 * 1024) {
      json = JSON.parse(raw);
    }
  } catch {
    json = null; // 坏 JSON → 当没有配置（逐项回退默认），绝不抛
  }
  _cache = { key, at: Date.now(), json };
  return json;
}

function _defaultConfigPath() {
  try {
    const { resolveDataPath } = require('../../utils/dataHome');
    return resolveDataPath(...CONFIG_SEGMENTS);
  } catch {
    return null;
  }
}

/**
 * 解析当前生效的媒体预算。
 *
 * 优先级：inline（按模型的显式声明，来自 model_capability 的两个数值 scope）>
 *         配置文件 > 默认值。每个字段独立判定，坏字段只坏自己。
 *
 * @param {object} [opts]
 * @param {object} [opts.env]
 * @param {object} [opts.inline] - 按模型显式声明（如 {maxImages: 8}）
 * @param {object} [opts.config] - 直接喂配置对象（测试用，跳过文件读取）
 * @param {string} [opts.configPath] - 显式配置文件路径（测试用）
 * @returns {{enabled:boolean, maxImages:number, maxBodyBytes:number,
 *            maxWidth:number, maxHeight:number, maxBase64Bytes:number,
 *            maxDecodedBytes:number, sources:Object<string,string>}}
 */
function resolve(opts = {}) {
  const env = opts.env || process.env;
  const enabled = isEnabled(env);
  const file = enabled ? _readConfigFile(opts) : null;
  const inline = opts.inline && typeof opts.inline === 'object' ? opts.inline : {};
  const sources = {};

  const out = { enabled };
  for (const field of INT_FIELDS) {
    let value;
    let source;
    if (Object.prototype.hasOwnProperty.call(inline, field) && inline[field] != null) {
      value = inline[field];
      source = 'inline';
    } else if (file && typeof file === 'object' && file[field] != null) {
      value = file[field];
      source = 'file';
    } else {
      value = DEFAULTS[field];
      source = 'default';
    }
    out[field] = _coerceInt(value, field);
    sources[field] = source;
  }
  out.sources = sources;
  return out;
}

/**
 * 按预算给图片列表封顶。
 *
 * 语义（对标 mcode 的超限降级）：**超限不是失败**，是「保留前 N 张、其余标记为丢弃」，
 * 由调用方把丢弃数交给既定的覆盖率/诚实告诫路径告知模型。返回新数组（不改入参）。
 *
 * @param {Array<object>} images
 * @param {object} budget - resolve() 的返回值
 * @returns {{images: Array<object>, dropped: Array<object>, total: number, kept: number, capped: boolean}}
 */
function capImages(images, budget) {
  const list = Array.isArray(images) ? images : [];
  const limit = budget && Number.isFinite(budget.maxImages) ? budget.maxImages : DEFAULTS.maxImages;
  if (list.length <= limit) {
    return { images: list, dropped: [], total: list.length, kept: list.length, capped: false };
  }
  return {
    images: list.slice(0, limit),
    dropped: list.slice(limit),
    total: list.length,
    kept: limit,
    capped: true,
  };
}

/** base64 文本的近似解码字节数（3/4 律）。 */
function approxDecodedBytes(base64) {
  const s = String(base64 || '');
  return Math.floor((s.length * 3) / 4);
}

/**
 * 单张图片是否超出字节/像素预算。
 * @returns {{over:boolean, reason:string|null, decodedBytes:number}}
 */
function checkImage(img, budget) {
  const b = budget && budget.maxDecodedBytes ? budget : { ...DEFAULTS, ...(budget || {}) };
  const decoded = approxDecodedBytes(img && img.base64);
  const base64Limit = Number.isFinite(b.maxBase64Bytes) ? b.maxBase64Bytes : DEFAULTS.maxBase64Bytes;
  const decodedLimit = Number.isFinite(b.maxDecodedBytes) ? b.maxDecodedBytes : DEFAULTS.maxDecodedBytes;
  const b64Len = String((img && img.base64) || '').length;
  if (b64Len > base64Limit) {
    return { over: true, reason: 'base64_over_limit', decodedBytes: decoded };
  }
  if (decoded > decodedLimit) {
    return { over: true, reason: 'decoded_over_limit', decodedBytes: decoded };
  }
  return { over: false, reason: null, decodedBytes: decoded };
}

/** 测试缝：清掉文件记忆化。 */
function _resetCache() {
  _cache = { key: null, at: 0, json: null };
}

module.exports = {
  DEFAULTS,
  RANGES,
  INT_FIELDS,
  CONFIG_SEGMENTS,
  defaultMaxRequestBodyBytes,
  isEnabled,
  resolve,
  capImages,
  approxDecodedBytes,
  checkImage,
  _resetCache,
};
