'use strict';

/**
 * records/entityLog.js — 通用实体事件追加器。
 *
 * 给「已有 JSON 数组/文档快照，但需要逐条事件真源」的写入器用：
 * 调用方算好稳定 id 与字段，本模块只负责套信封、追加 JSONL、失败即抛给调用方
 * 的 try/catch 吞掉（旁路永不阻断主路径）。
 *
 * 目标实体见 docs/10_规范/registry/RECORD-CONTRACTS.json。
 */

const crypto = require('crypto');

const { createRecord } = require('./envelope');
const { appendJsonl } = require('./jsonl');

const DEFAULT_GATE = 'KHY_RECORD_CAPTURE_DUALWRITE';
const OFF_WORDS = new Set(['0', 'false', 'off', 'no', 'disable', 'disabled']);

/**
 * 旁路总开关，默认关；仅显式 0/false/off/no/disable/disabled 关闭。
 *
 * @param {string} [name]
 * @param {object} [env]
 * @returns {boolean}
 */
function isDualWriteEnabled(name = DEFAULT_GATE, env = process.env) {
  const v = env && env[name];
  if (v === undefined || v === null) {
    return false;
  }
  return !OFF_WORDS.has(String(v).trim().toLowerCase());
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * 稳定短 id：prefix + 内容散列前 24 位。
 *
 * @param {string} prefix
 * @param {string} seed
 * @returns {string}
 */
function hashId(prefix, seed) {
  return `${prefix}_${sha256(seed).slice(0, 24)}`;
}

/**
 * 追加一条实体记录。
 *
 * @param {object} input
 * @param {string} input.entity
 * @param {string} input.filePath
 * @param {string} input.id
 * @param {object} [input.fields]
 * @param {string} [input.ts]
 * @returns {object} 记录
 */
function appendEntityRecord(input) {
  const { entity, filePath, id, fields, ts } = input || {};
  if (typeof entity !== 'string' || entity.trim() === '') {
    throw new TypeError('entityLog: entity must be a non-empty string');
  }
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('entityLog: filePath must be a non-empty string');
  }
  if (typeof id !== 'string' || id.trim() === '') {
    throw new TypeError('entityLog: id must be a non-empty string');
  }
  const record = createRecord(entity, { id, ...(fields || {}) }, { ts });
  appendJsonl(filePath, record);
  return record;
}

module.exports = {
  DEFAULT_GATE,
  OFF_WORDS,
  isDualWriteEnabled,
  sha256,
  hashId,
  appendEntityRecord,
};
