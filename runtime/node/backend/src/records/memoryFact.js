'use strict';

/**
 * records/memoryFact.js — memory_fact 实体的 canonical writer / reader。
 *
 * 目标（[DESIGN-ARCH-247] §5.2）：
 *   - 一条事实版本事件 = 一行 JSONL（create / update / retract）；
 *   - 记录 id 由调用方提供的稳定记忆键（memoryKey(type,name)）派生，
 *     同一 (type,name) 无论经哪个写者都落到同一 id；
 *   - md 文件仍由 memdir 写，JSONL 是旁路真源；md 只作为人读导出。
 *
 * 本模块不解析 markdown、不读 memdir 的缓存，只接收已解析好的字段。
 */

const crypto = require('crypto');
const path = require('path');

const { createRecord, mergeLatest } = require('./envelope');
const { appendJsonl, readJsonlSync } = require('./jsonl');

const ENTITY = 'memory_fact';
const OPS = new Set(['create', 'update', 'retract']);
const TYPE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * 稳定事实 id。key 必须是 memorySlug.memoryKey(type, name) 的结果（或等价键）。
 *
 * 说明：设计 §9 Q1 的「ULID vs content_hash」尚待人裁；这里先采用
 * 「type+规范化名」的确定性 id：编辑正文不改变身份，换名才产生新事实。
 *
 * @param {string} key
 * @returns {string}
 */
function factId(key) {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new TypeError('memoryFact.factId: key must be a non-empty string');
  }
  return 'mf_' + sha256(key).slice(0, 24);
}

function contentHash(description, body) {
  return 'sha256:' + sha256(String(description || '') + '\n' + String(body || ''));
}

function assertType(type) {
  if (typeof type !== 'string' || !TYPE_PATTERN.test(type)) {
    throw new TypeError(
      'memoryFact: type must match /^[a-z][a-z0-9_-]{0,31}$/ (got ' + JSON.stringify(type) + ')'
    );
  }
}

function factsDir(memoryDir) {
  if (typeof memoryDir !== 'string' || memoryDir.trim() === '') {
    throw new TypeError('memoryFact: memoryDir must be a non-empty string');
  }
  return path.join(memoryDir, 'facts');
}

function factsFilePath(memoryDir, type) {
  assertType(type);
  return path.join(factsDir(memoryDir), type + '.jsonl');
}

/**
 * 追加一条记忆事实版本事件。
 *
 * @param {object} input
 * @param {string} input.memoryDir
 * @param {string} input.key         memoryKey(type,name)
 * @param {'create'|'update'|'retract'} [input.op]
 * @param {string} input.type
 * @param {string} input.name
 * @param {string} [input.description]
 * @param {string} [input.body]
 * @param {string} [input.tier]
 * @param {string} [input.updated]
 * @param {string} [input.filename]  md 导出文件名（legacy 元数据，不是身份）
 * @param {string} [input.sourceSessionId]
 * @param {string} [input.writer]
 * @param {string} [input.ts]
 * @returns {object} 已写入的记录
 */
function appendMemoryFact(input) {
  const {
    memoryDir,
    key,
    op = 'update',
    type,
    name,
    description = '',
    body = '',
    tier,
    updated,
    filename,
    sourceSessionId,
    writer = 'unknown',
    ts,
  } = input || {};

  assertType(type);
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError('memoryFact: name must be a non-empty string');
  }
  if (!OPS.has(op)) {
    throw new TypeError('memoryFact: op must be one of ' + Array.from(OPS).join(', '));
  }

  const record = createRecord(
    ENTITY,
    {
      id: factId(key),
      op,
      key,
      type,
      name,
      description: String(description || ''),
      body: String(body || ''),
      content_hash: contentHash(description, body),
      ...(tier ? { tier } : {}),
      ...(updated ? { updated } : {}),
      ...(filename ? { legacy_filename: filename } : {}),
      ...(sourceSessionId ? { source_session_id: sourceSessionId } : {}),
      writer,
    },
    { ts }
  );

  appendJsonl(factsFilePath(memoryDir, type), record);
  return record;
}

/**
 * 读取单类事实的全部版本事件。
 *
 * @param {object} input
 * @param {string} input.memoryDir
 * @param {string} input.type
 * @returns {{ records: object[], errors: Array<{line: number, message: string}> }}
 */
function readMemoryFacts(input) {
  const { memoryDir, type } = input || {};
  return readJsonlSync(factsFilePath(memoryDir, type));
}

/**
 * 读取 facts/ 下所有类型的版本事件。
 *
 * @param {string} memoryDir
 * @returns {{ records: object[], errors: Array<{file: string, line: number, message: string}> }}
 */
function readAllMemoryFacts(memoryDir) {
  const dir = factsDir(memoryDir);
  const records = [];
  const errors = [];
  let entries;
  try {
    entries = require('fs').readdirSync(dir, { withFileTypes: true });
  } catch {
    return { records, errors };
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    try {
      const result = readJsonlSync(filePath);
      records.push(...result.records);
      for (const err of result.errors) {
        errors.push({ file: entry.name, line: err.line, message: err.message });
      }
    } catch (err) {
      errors.push({ file: entry.name, line: 0, message: err && err.message ? err.message : String(err) });
    }
  }
  return { records, errors };
}

/**
 * 归并出每个 id 的最新事实态。
 *
 * @param {string} memoryDir
 * @returns {{ facts: Map<string, object>, errors: Array<object> }}
 */
function latestFacts(memoryDir) {
  const { records, errors } = readAllMemoryFacts(memoryDir);
  return { facts: mergeLatest(records), errors };
}

/**
 * 按 md 导出文件名查最新事实；读取开关打开时供 memdir.readMemory 使用。
 *
 * @param {object} input
 * @param {string} input.memoryDir
 * @param {string} input.filename
 * @returns {object|null}
 */
function findFactByFilename(input) {
  const { memoryDir, filename } = input || {};
  if (typeof filename !== 'string' || filename === '') {
    return null;
  }
  const { facts } = latestFacts(memoryDir);
  let found = null;
  for (const fact of facts.values()) {
    if (fact.legacy_filename === filename) {
      found = fact;
    }
  }
  return found;
}

module.exports = {
  ENTITY,
  OPS,
  factId,
  contentHash,
  factsDir,
  factsFilePath,
  appendMemoryFact,
  readMemoryFacts,
  readAllMemoryFacts,
  latestFacts,
  findFactByFilename,
};
