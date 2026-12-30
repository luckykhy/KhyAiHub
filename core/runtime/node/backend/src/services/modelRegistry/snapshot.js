'use strict';

/**
 * modelRegistry/snapshot.js — bundled snapshot 读取（新装 / DB 故障兜底）。
 *
 * 为什么需要它：真源在 DB 里，但「全新数据家 + 库还没播种」和「库打不开」这两种
 * 情况下消费方仍然要能工作。bundle 一份 snapshot 随包分发，作为第 4 优先级。
 *
 * ⚠ snapshot 是**快照不是真源**。它永远不写回 DB，也永远不被 DB 覆盖的逆操作污染——
 * 「导入器把 snapshot 播种进 DB」是单向的（Phase 3a），此后 DB 才是真源。
 *
 * 取址经 utils/dataHome.getAppHome()（B8）：不同 cwd 启动必须读到同一份。
 * 懒加载 + 缓存：本模块在 require 期**零 IO**（冷启动路径上它可能被 require 但不使用），
 * 首次取值才读文件。
 *
 * 契约：绝不抛。读不到 / JSON 坏 → 各取值函数返空（由 resolver 走下一优先级）。
 */

const path = require('path');

/** 相对 app home 的快照路径。 */
const SNAPSHOT_REL = path.join('config', 'models', 'registry.snapshot.json');

let _cache = null;
let _cacheMtimeMs = -1;

function _file() {
  try {
    const { getAppHome } = require('../../utils/dataHome');
    return path.join(getAppHome(), SNAPSHOT_REL);
  } catch {
    return null;
  }
}

function _load() {
  const file = _file();
  if (!file) return {};
  try {
    const fs = require('fs');
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (_cache && _cacheMtimeMs === mtimeMs) return _cache;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    _cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    _cacheMtimeMs = mtimeMs;
    return _cache;
  } catch {
    return {};
  }
}

/** 默认绑定映射（scope → { bindingKey: modelId }）。 */
function defaultBindingMap(scope) {
  const all = _load();
  const scoped = all && all.defaultBinding;
  if (!scoped || typeof scoped !== 'object') return {};
  const m = scoped[String(scope)];
  return m && typeof m === 'object' ? { ...m } : {};
}

/** 上下文窗口 exact 映射。 */
function contextWindowExact() {
  const cw = _load().contextWindow;
  if (!cw || typeof cw !== 'object' || !cw.exact) return {};
  return { ...cw.exact };
}

/** 上下文窗口 prefix 行（按 priority 升序返回）。 */
function contextWindowPrefixes() {
  const cw = _load().contextWindow;
  if (!cw || !Array.isArray(cw.prefix)) return [];
  return cw.prefix
    .filter((r) => r && typeof r === 'object' && r.matchKey)
    .map((r) => ({
      matchKey: String(r.matchKey),
      contextWindow: Number(r.contextWindow) || 0,
      priority: Number(r.priority) || 0,
    }))
    .sort((a, b) => a.priority - b.priority);
}

/** 能力分析表。 */
function capabilityAnalysis() {
  const cap = _load().capability;
  if (!cap || typeof cap !== 'object' || !cap.request_analysis) return {};
  return { ...cap.request_analysis };
}

/** 快照里带的 schema_ver（用于「库比 snapshot 旧」的告警，不做自动覆盖）。 */
function schemaVersion() {
  const v = Number(_load().schemaVersion);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/** 测试缝。 */
function _resetForTest() {
  _cache = null;
  _cacheMtimeMs = -1;
}

module.exports = {
  SNAPSHOT_REL,
  defaultBindingMap,
  contextWindowExact,
  contextWindowPrefixes,
  capabilityAnalysis,
  schemaVersion,
  _resetForTest,
};
