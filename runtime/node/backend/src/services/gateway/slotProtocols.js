'use strict';

/**
 * slotProtocols — per-slot target wire protocol overrides.
 *
 * Claude Code always speaks the Anthropic wire inbound; a slot may target an
 * endpoint that speaks Anthropic Messages, OpenAI Chat Completions, OpenAI
 * Responses (or Gemini). The desktop writes <dataHome>/cc_slot_protocols.json:
 *
 *   { "api:cc_switch_c_ab12:claude-sonnet-5-5": "openai", ... }
 *
 * Keyed by the exact routed model name Claude Code sends, value is the target
 * wire. No credentials live here (the endpoint/key come from the card pool).
 *
 * Pure read with an mtime cache; never throws (any IO/JSON failure = no
 * overrides → callers fall back to the card's own protocol byte-for-byte).
 */

const fs = require('node:fs');
const path = require('node:path');
const { getDataHome } = require('../../utils/dataHome');

const FILE = 'cc_slot_protocols.json';
const VALID = new Set(['anthropic', 'openai', 'openai_chat', 'responses', 'openai_responses', 'gemini']);

// Alias → relayApiAdapter serviceType vocabulary.
const SERVICE_TYPE = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  openai_chat: 'openai',
  responses: 'responses',
  openai_responses: 'responses',
  gemini: 'gemini',
});

let _cache = { mtimeMs: null, map: {} };

function filePath() {
  return path.join(getDataHome(), FILE);
}

function normalizeProtocol(raw) {
  const p = String(raw || '')
    .trim()
    .toLowerCase();
  return VALID.has(p) ? p : '';
}

function loadMap() {
  const file = filePath();
  try {
    const stat = fs.statSync(file);
    if (_cache.mtimeMs === stat.mtimeMs) {
      return _cache.map;
    }
    const doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    const src =
      doc && typeof doc === 'object'
        ? doc.protocols && typeof doc.protocols === 'object'
          ? doc.protocols
          : doc
        : {};
    const map = {};
    for (const [key, value] of Object.entries(src)) {
      if (!key || key.startsWith('_')) continue;
      const proto = normalizeProtocol(value);
      if (proto) map[key] = proto;
    }
    _cache = { mtimeMs: stat.mtimeMs, map };
    return map;
  } catch {
    _cache = { mtimeMs: null, map: {} };
    return _cache.map;
  }
}

/** @returns {string} target protocol for a routed model name, or '' */
function getSlotProtocol(model) {
  const key = String(model || '').trim();
  if (!key) return '';
  return loadMap()[key] || '';
}

/** @returns {string} relayApiAdapter serviceType for a slot protocol, or '' */
function serviceTypeFor(protocol) {
  return SERVICE_TYPE[normalizeProtocol(protocol)] || '';
}

/**
 * 被协议覆盖钉住的池名集合（`api:<pool>:<model>` 里的 `<pool>`）。
 *
 * 模型列表按端点合并池时用得上：覆盖键以路由名为准，把池并进另一组等于换掉路由名，
 * 键就对不上了。列在这里的池一律不参与合并。
 *
 * @returns {Set<string>}
 */
function listOverriddenPools() {
  const out = new Set();
  for (const key of Object.keys(loadMap())) {
    const m = /^api:([^:]+):/.exec(key);
    if (m && m[1]) out.add(m[1]);
  }
  return out;
}

module.exports = {
  getSlotProtocol,
  serviceTypeFor,
  listOverriddenPools,
  FILE,
  VALID,
  __test__: { _reset: () => (_cache = { mtimeMs: null, map: {} }), filePath, loadMap },
};
