'use strict';

/**
 * endpointWireStore — 「这条端点实际认哪条线」的学到值存储。
 *
 * 背景(2026-12-08):wireSwapPlan 让一次 400 换线重试能救回请求，但下次同端点还会
 * 先撞同一个 400。把成功用过的线记下来，下次直接以它开局，省掉一次失败往返。
 *
 * 落点: <dataHome>/gateway/endpoint_wires.json(与 route_latency.json 同目录)。
 * 键: host + pathPrefix(去掉查询串)，不存 key、不存完整 URL 的凭据片段。
 * 值: { wire, ts }。TTL 7 天(端点换实现就会失效，过期即重新学)。
 *
 * 契约:本文件做 fs IO，不是纯叶子。读/写全 best-effort，绝不抛(网关热路径不能被
 * 磁盘拖垮)；原子写 temp→rename；不含任何凭据。
 */

const fs = require('node:fs');
const path = require('node:path');

const { getDataDir } = require('../../utils/dataHome');

const FILE = 'endpoint_wires.json';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

let _cache = null; // { key: {wire, ts} }

function _file() {
  return path.join(getDataDir('gateway'), FILE);
}

/** host + 规范化路径前缀(末段若是版本/资源路径则保留，便于区分 /v1 与 /anthropic)。 */
function endpointKey(endpoint) {
  try {
    const raw = String(endpoint || '').trim();
    if (!raw) {
      return '';
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    const u = new URL(withScheme);
    const host = u.host.toLowerCase();
    const pathname = String(u.pathname || '')
      .replace(/\/+$/, '')
      .toLowerCase();
    return `${host}${pathname}`;
  } catch {
    return '';
  }
}

function _load() {
  if (_cache) {
    return _cache;
  }
  try {
    const doc = JSON.parse(fs.readFileSync(_file(), 'utf-8'));
    _cache = doc && typeof doc === 'object' && doc.wires && typeof doc.wires === 'object'
      ? { wires: doc.wires }
      : { wires: {} };
  } catch {
    _cache = { wires: {} };
  }
  return _cache;
}

function _persist() {
  try {
    const file = _file();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(_load(), null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    /* best effort */
  }
}

/**
 * 读某端点学到的线。
 * @returns {{wire:string, ts:number, ageMs:number}|null}
 */
function getWire(endpoint, now = Date.now()) {
  try {
    const key = endpointKey(endpoint);
    if (!key) {
      return null;
    }
    const entry = _load().wires[key];
    if (!entry || typeof entry !== 'object') {
      return null;
    }
    const ts = Number(entry.ts);
    const wire = String(entry.wire || '').trim().toLowerCase();
    if (!wire || !Number.isFinite(ts)) {
      return null;
    }
    const ageMs = Math.max(0, now - ts);
    if (ageMs > TTL_MS) {
      return null;
    }
    return { wire, ts, ageMs };
  } catch {
    return null;
  }
}

/** 记一条学到值(覆盖旧值)。never-throw。 */
function recordWire(endpoint, wire, now = Date.now()) {
  try {
    const key = endpointKey(endpoint);
    const w = String(wire || '')
      .trim()
      .toLowerCase();
    if (!key || !w) {
      return false;
    }
    const state = _load();
    state.wires[key] = { wire: w, ts: now };
    _persist();
    return true;
  } catch {
    return false;
  }
}

/** 测试/运维钩子。 */
function _reset() {
  _cache = { wires: {} };
  try {
    fs.rmSync(_file(), { force: true });
  } catch {
    /* ignore */
  }
}

module.exports = {
  FILE,
  TTL_MS,
  endpointKey,
  getWire,
  recordWire,
  _reset,
};
