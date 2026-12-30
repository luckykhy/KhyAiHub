'use strict';

/**
 * amooCapabilityCatalog.js — pure leaf: the structured Amoo capability list.
 *
 * WHY this exists: the phone-side Amoo integration in this repo is channel-shaped
 * (adb / AgentBus / 8899 OpenAI facade / `khy amoo` bridge). It knew how to talk
 * to Amoo, but it had no machine-readable answer to "what can Amoo do, which
 * access form does it need, what does it refuse, and what does khy-os fall back
 * to when Amoo is unavailable". The capability list in the 2026-12-29 integration
 * guide (chapters 3–8, 17) is that answer; this file is its pure-data projection.
 *
 * Contract (same discipline as amooToolContract.json):
 *   - zero IO at require time — the JSON is read lazily on first call and frozen;
 *   - deterministic: the same query returns the same ranking on every platform;
 *   - read-only: it never invokes anything and never touches a device.
 *
 * Capability ids follow the dotted convention from the guide §12.3. They are
 * host-side coordinates (catalog / routing / contract), NOT a wire field Amoo
 * understands — see amooCapabilityPlan.js for the human-readable instruction.
 *
 * @module services/domain/network/amoo/amooCapabilityCatalog
 */

const fs = require('node:fs');
const path = require('node:path');

const CATALOG_PATH = path.join(__dirname, 'amooCapabilityCatalog.json');
const RISKS = Object.freeze(['low', 'medium', 'high']);
const ACCESS_FORMS = Object.freeze(['builtin', 'A', 'B', 'C', 'D']);
const FALLBACK_MODES = Object.freeze(['local', 'manual', 'none']);
const MIN_MATCH_SCORE = 4;

let loaded = null;
let indexCache = null;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function normalizeText(value) {
  return String(value === null || value === undefined ? '' : value)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate a catalog object. Returns a list of human-readable problems (empty = valid).
 * Exported so the co-located test can pin the data file, not just the loader.
 * @param {object} catalog
 * @returns {string[]}
 */
function validateCatalog(catalog) {
  const problems = [];
  if (!isPlainObject(catalog)) {
    return ['catalog 必须是对象'];
  }
  if (typeof catalog.catalog_version !== 'string' || !catalog.catalog_version.trim()) {
    problems.push('缺少 catalog_version');
  }
  if (!Array.isArray(catalog.capabilities) || catalog.capabilities.length === 0) {
    problems.push('capabilities 必须是非空数组');
    return problems;
  }
  if (catalog.refusals !== undefined && !Array.isArray(catalog.refusals)) {
    problems.push('refusals 必须是数组');
  }
  const seen = new Set();
  catalog.capabilities.forEach((entry, i) => {
    const at = `capabilities[${i}]`;
    if (!isPlainObject(entry)) {
      problems.push(`${at} 必须是对象`);
      return;
    }
    if (typeof entry.capability !== 'string' || !/^[a-z][a-z0-9_.]*$/.test(entry.capability)) {
      problems.push(`${at}.capability 必须是点分小写标识`);
    } else if (seen.has(entry.capability)) {
      problems.push(`${at}.capability 重复：${entry.capability}`);
    } else {
      seen.add(entry.capability);
    }
    if (typeof entry.name !== 'string' || !entry.name.trim()) {
      problems.push(`${at}.name 不能为空`);
    }
    if (typeof entry.description !== 'string' || !entry.description.trim()) {
      problems.push(`${at}.description 不能为空`);
    }
    if (!RISKS.includes(entry.risk)) {
      problems.push(`${at}.risk 必须是 ${RISKS.join('/')}`);
    }
    if (!ACCESS_FORMS.includes(entry.accessForm)) {
      problems.push(`${at}.accessForm 必须是 ${ACCESS_FORMS.join('/')}`);
    }
    if (typeof entry.requiresConfirm !== 'boolean') {
      problems.push(`${at}.requiresConfirm 必须是布尔值`);
    }
    if (!Array.isArray(entry.triggers) || entry.triggers.length === 0
        || entry.triggers.some((t) => typeof t !== 'string' || !t.trim())) {
      problems.push(`${at}.triggers 必须是非空字符串数组`);
    }
    if (entry.constraints !== undefined
        && (!Array.isArray(entry.constraints)
            || entry.constraints.some((c) => typeof c !== 'string' || !c.trim()))) {
      problems.push(`${at}.constraints 必须是字符串数组`);
    }
    if (!isPlainObject(entry.fallback) || !FALLBACK_MODES.includes(entry.fallback.mode)) {
      problems.push(`${at}.fallback.mode 必须是 ${FALLBACK_MODES.join('/')}`);
    }
  });
  return problems;
}

/**
 * Lazy-load + freeze the catalog. Throws only when the bundled data file itself
 * is invalid (a programming error caught by the co-located test).
 * @returns {object}
 */
function loadCatalog() {
  if (loaded) return loaded;
  const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const problems = validateCatalog(raw);
  if (problems.length > 0) {
    throw new Error(`amooCapabilityCatalog 校验失败：${problems.slice(0, 5).join('；')}`);
  }
  loaded = deepFreeze(raw);
  return loaded;
}

function _index() {
  if (indexCache) return indexCache;
  const byId = new Map();
  for (const entry of loadCatalog().capabilities) byId.set(entry.capability, entry);
  const byName = new Map();
  for (const entry of loadCatalog().capabilities) {
    if (!byName.has(entry.name)) byName.set(entry.name, entry);
  }
  indexCache = { byId, byName };
  return indexCache;
}

/** @returns {{catalog_version:string, source:string, capabilities:object[], refusals:object[]}} */
function getCatalog() {
  return loadCatalog();
}

function listCapabilities(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const layer = typeof opts.layer === 'string' ? opts.layer.trim().toLowerCase() : '';
  const list = loadCatalog().capabilities;
  return layer ? list.filter((entry) => entry.layer === layer) : list.slice();
}

function getCapability(capabilityId, options = {}) {
  const id = typeof capabilityId === 'string' ? capabilityId.trim() : '';
  if (!id) return null;
  const opts = isPlainObject(options) ? options : {};
  if (opts.byName === true) {
    return _index().byName.get(id) || null;
  }
  return _index().byId.get(id) || null;
}

function getRefusal(id) {
  const key = typeof id === 'string' ? id.trim() : '';
  if (!key) return null;
  return (loadCatalog().refusals || []).find((r) => r.id === key) || null;
}

/**
 * Find the first refusal whose trigger appears in the request text.
 * Refusals are the guide's "明确不支持" / red lines (payment password, captcha
 * bypass, stock trading, non-official installs, autonomous background action).
 * @param {string} text
 * @returns {object|null}
 */
function findRefusal(text) {
  const n = normalizeText(text);
  if (!n) return null;
  let best = null;
  for (const refusal of loadCatalog().refusals || []) {
    for (const trigger of refusal.triggers || []) {
      const t = normalizeText(trigger);
      if (!t || !n.includes(t)) continue;
      if (!best || t.length > best.length) best = { refusal, trigger, length: t.length };
    }
  }
  return best ? { ...best.refusal, matchedTrigger: best.trigger } : null;
}

function _scoreEntry(entry, n) {
  let score = 0;
  const matched = [];
  const idLower = entry.capability.toLowerCase();
  if (n.includes(idLower)) {
    score += 100;
    matched.push(entry.capability);
  }
  const nameLower = normalizeText(entry.name);
  if (nameLower.length >= 2 && n.includes(nameLower)) {
    score += 12;
    matched.push(entry.name);
  }
  for (const trigger of entry.triggers) {
    const t = normalizeText(trigger);
    if (!t || !n.includes(t)) continue;
    score += Math.min(10, Math.max(3, t.length * 2));
    matched.push(trigger);
  }
  return { score, matched };
}

/**
 * Rank capabilities for a free-text request.
 * Deterministic order: score desc, then catalog order (stable). No fuzzy
 * distance, no randomness — a capability is returned only when a trigger, the
 * name, or the capability id literally appears in the text.
 *
 * @param {string} text
 * @param {{limit?:number, layer?:string, minScore?:number}} [options]
 * @returns {Array<object>} copies of the catalog entries with {score, matched}
 */
function matchCapabilities(text, options = {}) {
  const n = normalizeText(text);
  if (!n) return [];
  const opts = isPlainObject(options) ? options : {};
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 5;
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : MIN_MATCH_SCORE;
  const layer = typeof opts.layer === 'string' ? opts.layer.trim().toLowerCase() : '';
  const results = [];
  const entries = loadCatalog().capabilities;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (layer && entry.layer !== layer) continue;
    const { score, matched } = _scoreEntry(entry, n);
    if (score < minScore) continue;
    results.push({ entry, score, matched, order: i });
  }
  results.sort((a, b) => (b.score - a.score) || (a.order - b.order));
  return results.slice(0, limit).map(({ entry, score, matched }) => ({
    ...entry,
    score,
    matched,
  }));
}

/**
 * Convenience: best match only.
 * @param {string} text
 * @param {object} [options]
 * @returns {object|null}
 */
function matchBest(text, options = {}) {
  const hits = matchCapabilities(text, { ...(isPlainObject(options) ? options : {}), limit: 1 });
  return hits.length > 0 ? hits[0] : null;
}

function _resetForTests() {
  loaded = null;
  indexCache = null;
}

module.exports = {
  CATALOG_PATH,
  RISKS,
  ACCESS_FORMS,
  FALLBACK_MODES,
  MIN_MATCH_SCORE,
  validateCatalog,
  loadCatalog,
  getCatalog,
  listCapabilities,
  getCapability,
  getRefusal,
  findRefusal,
  matchCapabilities,
  matchBest,
  _resetForTests,
};
