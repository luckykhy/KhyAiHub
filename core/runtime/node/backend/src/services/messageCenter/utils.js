'use strict';

const crypto = require('crypto');

const { validation } = require('./errors');

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

function now() {
  return Date.now();
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function stringifyJson(value) {
  return JSON.stringify(value === null || value === undefined ? {} : value);
}

function hashPayload(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value || {})).digest('hex');
}

function clampLimit(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, max);
}

function normalizeOwnerUserId(value) {
  const owner = String(value === null || value === undefined ? '' : value).trim();
  if (!owner) throw validation('缺少可信用户身份');
  return owner;
}

function requireText(value, field, maxLength) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) throw validation(`${field} 不能为空`);
  if (maxLength && text.length > maxLength) throw validation(`${field} 超长`);
  return text;
}

module.exports = {
  newId,
  now,
  parseJson,
  stringifyJson,
  hashPayload,
  clampLimit,
  normalizeOwnerUserId,
  requireText,
};
