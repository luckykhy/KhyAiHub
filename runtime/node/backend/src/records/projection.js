'use strict';

/**
 * records/projection.js — 派生投影（T2“删了能重建”）。
 *
 * [DESIGN-ARCH-247] §5.1 原则 3/4：索引永远是投影，不是真源。
 * [DESIGN-ARCH-247] §5.3：`memory-index.db` 与 `record-index.db` 落在 T2，
 * 可整库删除后从 JSONL 重建。
 *
 * 双形态：
 *   - `.json`：Node < 22.5 或 `node:sqlite` 不可用时的可读降级形态；
 *   - `.db`：Node 22.5+ 的 SQLite 形态（表结构见下），写入仍是 tmp+rename，
 *     删除即重建，不承载任何独有事实。
 */

const fs = require('fs');
const path = require('path');

const { latestFacts, readAllMemoryFacts } = require('./memoryFact');
const { readJsonlSync } = require('./jsonl');

const MEMORY_INDEX_SCHEMA = 1;
const RECORD_INDEX_SCHEMA = 1;
const RECORD_INDEX_MAX_FILE_BYTES = 512 * 1024 * 1024;

function _sqlite() {
  try {
    // Node 22.5+ / 24.x；20.x 抛 ERR_UNKNOWN_BUILTIN_MODULE。
    return require('node:sqlite');
  } catch {
    return null;
  }
}

function sqliteAvailable() {
  return _sqlite() !== null;
}

/**
 * 从 memory_fact 记录重建记忆索引。
 *
 * @param {string} memoryDir
 * @returns {{version:number, source:string, generated_from:string, entries:Array<object>}}
 */
function buildMemoryIndex(memoryDir) {
  const { facts } = latestFacts(memoryDir);
  const entries = [];
  for (const fact of facts.values()) {
    entries.push({
      id: fact.id,
      name: fact.name,
      type: fact.type,
      description: fact.description || '',
      tier: fact.tier || null,
      updated: fact.updated || null,
      content_hash: fact.content_hash,
      legacy_filename: fact.legacy_filename || null,
    });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type < b.type ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return {
    version: 1,
    source: 'memory_fact',
    generated_from: path.join(memoryDir, 'facts'),
    entries,
  };
}

function _atomicRename(tmp, outFile) {
  fs.renameSync(tmp, outFile);
}

function _writeMemoryIndexJson(memoryDir, outFile) {
  const doc = buildMemoryIndex(memoryDir);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  _atomicRename(tmp, outFile);
  return { outFile, count: doc.entries.length, format: 'json' };
}

function _writeMemoryIndexDb(memoryDir, outFile) {
  const sqlite = _sqlite();
  if (!sqlite) {
    const error = new Error('projection: node:sqlite is unavailable');
    error.code = 'SQLITE_UNAVAILABLE';
    throw error;
  }
  const doc = buildMemoryIndex(memoryDir);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}-${Date.now()}`;
  const db = new sqlite.DatabaseSync(tmp);
  try {
    db.exec('PRAGMA journal_mode = OFF');
    db.exec('PRAGMA synchronous = OFF');
    db.exec(`
      CREATE TABLE memory_entries (
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        description TEXT NOT NULL,
        tier TEXT,
        updated TEXT,
        content_hash TEXT,
        legacy_filename TEXT,
        PRIMARY KEY (type, name)
      )
    `);
    db.exec(`
      CREATE TABLE memory_index_meta (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `);
    const insert = db.prepare(`
      INSERT INTO memory_entries
        (id, name, type, description, tier, updated, content_hash, legacy_filename)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN');
    try {
      for (const entry of doc.entries) {
        insert.run(
          entry.id,
          entry.name,
          entry.type,
          entry.description,
          entry.tier,
          entry.updated,
          entry.content_hash,
          entry.legacy_filename
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const meta = db.prepare('INSERT INTO memory_index_meta (key, value) VALUES (?, ?)');
    meta.run('schema_version', String(MEMORY_INDEX_SCHEMA));
    meta.run('source', doc.source);
    meta.run('generated_from', doc.generated_from);
    db.exec(`PRAGMA user_version = ${MEMORY_INDEX_SCHEMA}`);
  } finally {
    db.close();
  }
  _atomicRename(tmp, outFile);
  return { outFile, count: doc.entries.length, format: 'sqlite' };
}

/**
 * 原子写记忆索引。
 *
 * @param {object} input
 * @param {string} input.memoryDir
 * @param {string} input.outFile
 * @param {'auto'|'json'|'sqlite'} [input.format] auto = 按扩展名（.db → sqlite）
 * @returns {{outFile:string, count:number, format:string}}
 */
function writeMemoryIndex(input) {
  const { memoryDir, outFile, format = 'auto' } = input || {};
  if (typeof outFile !== 'string' || outFile.trim() === '') {
    throw new TypeError('projection: outFile must be a non-empty string');
  }
  let selected = format;
  if (selected === 'auto') {
    selected = outFile.toLowerCase().endsWith('.db') ? 'sqlite' : 'json';
  }
  if (selected === 'sqlite') {
    return _writeMemoryIndexDb(memoryDir, outFile);
  }
  return _writeMemoryIndexJson(memoryDir, outFile);
}

function _walkJsonl(rootDir) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(absolute);
    }
  };
  walk(rootDir);
  return files.sort();
}

function _genericRows(dataHome) {
  const root = path.join(dataHome, 'T1-domains');
  const rows = [];
  const errors = [];
  for (const file of _walkJsonl(root)) {
    const relative = path.relative(dataHome, file).split(path.sep).join('/');
    const read = readJsonlSync(file, { maxBytes: RECORD_INDEX_MAX_FILE_BYTES });
    for (const error of read.errors) {
      errors.push({ file: relative, line: error.line, message: error.message });
    }
    read.records.forEach((record, index) => {
      const recordId =
        record.id ||
        record.uuid ||
        record.event_id ||
        record.checkpoint_id ||
        record.record_id ||
        `${relative}#${index + 1}`;
      const previewSource =
        record.description ||
        record.summary ||
        record.text ||
        record.note ||
        record.message ||
        JSON.stringify(record);
      rows.push({
        seq: rows.length + 1,
        record_id: String(recordId),
        entity: record.entity || 'record',
        ts: record.ts || record.timestamp || record.at || record.used_at || record.learned_at || null,
        session_id: record.session_id || record.source_session_id || record.sessionId || null,
        task_id: record.task_id || record.taskId || null,
        trace_id: record.trace_id || record.traceId || null,
        path: relative,
        sha256: record.content_hash || record.sha256 || null,
        preview: String(previewSource).slice(0, 200),
        text: [record.entity, record.name, previewSource].filter(Boolean).join(' '),
      });
    });
  }
  return { rows, errors };
}

function _recordRows(memoryDir, options = {}) {
  if (options.dataHome) {
    return _genericRows(options.dataHome);
  }
  const { records, errors } = readAllMemoryFacts(memoryDir);
  const rows = records.map((record, seq) => ({
    seq: seq + 1,
    record_id: record.id,
    entity: record.entity,
    ts: record.ts,
    session_id: record.source_session_id || null,
    task_id: null,
    trace_id: null,
    path: `facts/${record.type}.jsonl`,
    sha256: record.content_hash || null,
    preview: String(record.description || '').slice(0, 200),
    text: [record.type, record.name, record.description].filter(Boolean).join(' '),
  }));
  return { rows, errors };
}

/**
 * 从 memory_fact（或整个 T1-domains 的 JSONL）重建跨实体 record_index。
 * 表：record_index + record_fts（FTS5）。
 *
 * @param {object} input
 * @param {string} input.memoryDir  无 dataHome 时的回退来源
 * @param {string} [input.dataHome] 提供时扫描 <dataHome>/T1-domains 下全部 JSONL
 * @param {string} input.outFile
 * @returns {{outFile:string, count:number, format:string, errors:Array<object>}}
 */
function writeRecordIndex(input) {
  const { memoryDir, dataHome, outFile } = input || {};
  if (typeof outFile !== 'string' || outFile.trim() === '') {
    throw new TypeError('projection: outFile must be a non-empty string');
  }
  const sqlite = _sqlite();
  if (!sqlite) {
    const error = new Error('projection: node:sqlite is unavailable');
    error.code = 'SQLITE_UNAVAILABLE';
    throw error;
  }
  const { rows, errors } = _recordRows(memoryDir, { dataHome });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp-${process.pid}-${Date.now()}`;
  const db = new sqlite.DatabaseSync(tmp);
  try {
    db.exec('PRAGMA journal_mode = OFF');
    db.exec('PRAGMA synchronous = OFF');
    db.exec(`
      CREATE TABLE record_index (
        seq INTEGER PRIMARY KEY,
        record_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        ts TEXT,
        session_id TEXT,
        task_id TEXT,
        trace_id TEXT,
        path TEXT,
        sha256 TEXT,
        preview TEXT
      )
    `);
    db.exec(`
      CREATE INDEX idx_record_index_entity_ts
        ON record_index (entity, ts)
    `);
    db.exec(`
      CREATE VIRTUAL TABLE record_fts USING fts5 (
        record_id,
        entity,
        text,
        content=''
      )
    `);
    const insert = db.prepare(`
      INSERT INTO record_index
        (seq, record_id, entity, ts, session_id, task_id, trace_id, path, sha256, preview)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(
      'INSERT INTO record_fts (rowid, record_id, entity, text) VALUES (?, ?, ?, ?)'
    );
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        insert.run(
          row.seq,
          row.record_id,
          row.entity,
          row.ts,
          row.session_id,
          row.task_id,
          row.trace_id,
          row.path,
          row.sha256,
          row.preview
        );
        insertFts.run(row.seq, row.record_id, row.entity, row.text);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    db.exec(`PRAGMA user_version = ${RECORD_INDEX_SCHEMA}`);
  } finally {
    db.close();
  }
  _atomicRename(tmp, outFile);
  return { outFile, count: rows.length, format: 'sqlite', errors };
}

module.exports = {
  MEMORY_INDEX_SCHEMA,
  RECORD_INDEX_SCHEMA,
  sqliteAvailable,
  buildMemoryIndex,
  writeMemoryIndex,
  writeRecordIndex,
};
