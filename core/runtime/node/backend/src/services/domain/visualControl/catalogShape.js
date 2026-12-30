/**
 * catalogShape.js — 纯叶子：视觉操控能力目录的形状契约（T-V1）。
 *
 * 把三条执行线（桌面 / 浏览器 / 手机）的探测结果映射成统一的只读能力条目。
 * 零 IO、确定性、绝不抛、可单测——探测本身由 catalog.js 编排器负责，本文件
 * 只定义「一条探测结果长什么样」。env 门控：KHY_VISUAL_CATALOG（默认开，
 * 仅 0/false/off/no 关闭；关闭后 shape 返回 disabled 条目，编排器据此整体降级）。
 */

'use strict';

const OFF = new Set(['0', 'false', 'off', 'no']);

/** 线条目允许的字段（契约词表，多字段 = 形状非法，按缺失降级而非报错）。 */
const LINE_FIELDS = new Set([
  'line', 'available', 'mode', 'detail', 'tools', 'reason',
]);

const LINES = Object.freeze(['desktop', 'browser', 'phone']);

function catalogEnabled(env) {
  const v = (env || process.env || {}).KHY_VISUAL_CATALOG;
  return !(v !== undefined && OFF.has(String(v).trim().toLowerCase()));
}

/**
 * 把编排器喂进来的单线探测结果归一成目录条目。
 * 未提供的字段一律降级（available:false + reason），不猜、不补默认值。
 *
 * @param {{line: string, available?: boolean, mode?: string, detail?: string,
 *          tools?: string[], reason?: string}} probe
 * @returns {{line: string, available: boolean, mode: string, detail: string,
 *            tools: string[], reason: string}}
 */
function shapeLine(probe) {
  const src = probe && typeof probe === 'object' ? probe : {};
  const line = LINES.includes(src.line) ? src.line : 'unknown';
  // 只保留词表内的键（调用方多塞的字段不进目录——目录面是契约面）。
  const extras = Object.keys(src).filter((k) => !LINE_FIELDS.has(k));
  return {
    line,
    available: src.available === true,
    mode: typeof src.mode === 'string' && src.mode ? src.mode.slice(0, 24) : 'unknown',
    detail: typeof src.detail === 'string' ? src.detail.slice(0, 200) : '',
    tools: Array.isArray(src.tools) ? src.tools.map(String).slice(0, 16) : [],
    reason: typeof src.reason === 'string' && src.reason
      ? src.reason.slice(0, 200)
      : (extras.length ? `探测结果含契约外字段: ${extras.slice(0, 4).join(',')}` : '探测未提供'),
  };
}

/**
 * 目录整体形状：三行 + 汇总。任何一条探测缺失都降级为 unavailable 条目，
 * 汇总行只数 available。绝不抛。
 *
 * @param {Array<{line: string}>|null} probes 编排器探测结果（可空）
 * @param {{enabled?: boolean}} [opts] 测试注入（默认读 KHY_VISUAL_CATALOG）
 */
function shapeCatalog(probes, opts = {}) {
  const enabled = typeof opts.enabled === 'boolean' ? opts.enabled : catalogEnabled();
  const byLine = new Map();
  for (const p of Array.isArray(probes) ? probes : []) {
    const shaped = shapeLine(p);
    byLine.set(shaped.line, shaped);
  }
  const lines = LINES.map((line) => byLine.get(line) || {
    line,
    available: false,
    mode: 'unknown',
    detail: '',
    tools: [],
    reason: enabled ? '编排器未探测该线' : 'KHY_VISUAL_CATALOG=off，目录整体降级',
  });
  return {
    enabled,
    lines,
    summary: {
      availableCount: lines.filter((l) => l.available).length,
      total: lines.length,
    },
  };
}

module.exports = {
  LINES,
  catalogEnabled,
  shapeLine,
  shapeCatalog,
};
