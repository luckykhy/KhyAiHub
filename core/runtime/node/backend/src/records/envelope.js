'use strict';

/**
 * records/envelope.js — 统一记录信封（纯叶子：零 IO、确定性、可单测）。
 *
 * [DESIGN-ARCH-247] §5.1 原则 1/2/5/6 的机读落点：最小持久化单元是「记录」而不是
 * 「文件」。每条记录必须自带身份（id）、时间（ts）、schema 版本（schema_version）
 * 与实体名（entity）；文件名与目录只是存储位置，不得作为身份或外键。
 *
 * 本模块只做三件事：
 *   1. createRecord(entity, fields, opts) —— 补齐信封字段并冻结；
 *   2. validateRecord(record, spec)       —— 结构校验，返回 { ok, errors }；
 *   3. mergeLatest(records)               —— 按 append 顺序归并同一 id 的最新态，
 *                                            retract 事件删除该 id。
 *
 * 读写与存储由 jsonl.js 与各 entity writer 负责，保持本叶子零 IO。
 */

const SCHEMA_VERSION = 1;
const MAX_JSONL_LINE_BYTES = 64 * 1024;

const RESERVED_FIELDS = new Set(['entity', 'ts', 'schema_version']);

/**
 * 创建一条记录。
 *
 * @param {string} entity 实体名，如 'memory_fact'
 * @param {object} fields 记录字段；必须含 id
 * @param {object} [opts]
 * @param {string} [opts.ts] ISO 时间戳，缺省取当前时间（测试应显式传入）
 * @param {number} [opts.schemaVersion]
 * @returns {Readonly<object>}
 */
function createRecord(entity, fields, opts = {}) {
  if (typeof entity !== 'string' || entity.trim() === '') {
    throw new TypeError('createRecord: entity must be a non-empty string');
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new TypeError('createRecord: fields must be an object');
  }
  const id = fields.id;
  if (typeof id !== 'string' || id.trim() === '') {
    throw new TypeError('createRecord: fields.id must be a non-empty string');
  }
  for (const key of Object.keys(fields)) {
    if (RESERVED_FIELDS.has(key)) {
      throw new TypeError(`createRecord: fields must not override reserved key "${key}"`);
    }
  }
  const ts = opts.ts || fields.ts || new Date().toISOString();
  if (typeof ts !== 'string' || ts.trim() === '') {
    throw new TypeError('createRecord: ts must be a non-empty ISO string');
  }
  const schemaVersion = opts.schemaVersion == null ? SCHEMA_VERSION : opts.schemaVersion;
  if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new TypeError('createRecord: schemaVersion must be a positive integer');
  }
  const record = {
    entity: entity.trim(),
    id: id.trim(),
    ts,
    schema_version: schemaVersion,
    ...fields,
  };
  return Object.freeze(record);
}

/**
 * 校验记录信封与实体必填字段。
 *
 * @param {object} record
 * @param {object} [spec]
 * @param {string[]} [spec.required] 额外必填字段
 * @param {string} [spec.entity]     期望实体名
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validateRecord(record, spec = {}) {
  const errors = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { ok: false, errors: ['record must be an object'] };
  }
  if (typeof record.entity !== 'string' || record.entity.trim() === '') {
    errors.push('entity must be a non-empty string');
  } else if (spec.entity && record.entity !== spec.entity) {
    errors.push(`entity must be "${spec.entity}" (got "${record.entity}")`);
  }
  if (typeof record.id !== 'string' || record.id.trim() === '') {
    errors.push('id must be a non-empty string');
  }
  if (typeof record.ts !== 'string' || record.ts.trim() === '') {
    errors.push('ts must be a non-empty string');
  }
  if (!Number.isInteger(record.schema_version) || record.schema_version < 1) {
    errors.push('schema_version must be a positive integer');
  }
  for (const field of spec.required || []) {
    if (record[field] === undefined || record[field] === null) {
      errors.push(`missing required field "${field}"`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验失败即抛错，便于写入器在落盘前 fail-closed。
 *
 * @param {object} record
 * @param {object} [spec]
 * @returns {object} record
 */
function assertRecord(record, spec = {}) {
  const result = validateRecord(record, spec);
  if (!result.ok) {
    throw new TypeError(`invalid record: ${result.errors.join('; ')}`);
  }
  return record;
}

/**
 * 按 append 顺序归并同一 id 的最新态。
 *
 * - 非 retract 事件覆盖同 id 的旧值；
 * - retract 事件删除同 id；
 * - 返回 Map（插入顺序即首次出现顺序，删除后重加按新顺序）。
 *
 * @param {Array<object>} records
 * @param {object} [opts]
 * @param {string} [opts.retractOp='retract']
 * @returns {Map<string, object>}
 */
function mergeLatest(records, opts = {}) {
  const retractOp = opts.retractOp || 'retract';
  const byId = new Map();
  for (const record of records || []) {
    if (!record || typeof record.id !== 'string' || record.id === '') {
      continue;
    }
    if (record.op === retractOp) {
      byId.delete(record.id);
    } else {
      byId.set(record.id, record);
    }
  }
  return byId;
}

/**
 * 记录的单行 JSON 序列化；超过 64KB 直接拒绝，避免一行撑爆流式读。
 *
 * @param {object} record
 * @returns {string}
 */
function serializeRecord(record) {
  assertRecord(record);
  const line = JSON.stringify(record);
  const bytes = Buffer.byteLength(line, 'utf8');
  if (bytes > MAX_JSONL_LINE_BYTES) {
    throw new RangeError(
      `record line is ${bytes} bytes; max is ${MAX_JSONL_LINE_BYTES} (entity=${record.entity}, id=${record.id})`
    );
  }
  return line;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_JSONL_LINE_BYTES,
  createRecord,
  validateRecord,
  assertRecord,
  mergeLatest,
  serializeRecord,
};
