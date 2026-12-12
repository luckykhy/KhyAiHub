'use strict';

/**
 * records/jsonl.js — append-only JSONL 的读写底座（IO 薄壳）。
 *
 * 契约来自 [DESIGN-ARCH-247] §5.1 原则 2：
 *   - 一行一条记录；写只追加，不改写、不回填整文件；
 *   - 读取逐行解析，坏行只记录不中断，保留行号便于定位；
 *   - 单行上限由 envelope.serializeRecord 统一守住（64KB）。
 *
 * 本模块不决定记录语义，也不做业务校验。
 */

const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');

const { serializeRecord } = require('./envelope');

const DEFAULT_MAX_READ_BYTES = 32 * 1024 * 1024;

/**
 * 追加一行记录；目录不存在时创建。
 *
 * @param {string} filePath
 * @param {object} record
 * @returns {{ filePath: string, bytes: number }}
 */
function appendJsonl(filePath, record) {
  const line = serializeRecord(record);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line + '\n', 'utf8');
  return { filePath, bytes: Buffer.byteLength(line, 'utf8') + 1 };
}

/**
 * 同步流式读取 JSONL；坏行进入 errors，不抛给调用方。
 *
 * 按 1 MiB 块读取，用 StringDecoder 处理跨块的多字节 UTF-8；不把整文件
 * 读进内存。maxBytes 是安全上限（默认 32 MiB），超限才拒绝。
 *
 * @param {string} filePath
 * @param {object} [opts]
 * @param {number} [opts.maxBytes]
 * @returns {{ records: object[], errors: Array<{line: number, message: string}> }}
 */
function readJsonlSync(filePath, opts = {}) {
  const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : DEFAULT_MAX_READ_BYTES;
  if (!fs.existsSync(filePath)) {
    return { records: [], errors: [] };
  }
  const stat = fs.statSync(filePath);
  if (stat.size > maxBytes) {
    throw new RangeError(
      `JSONL file is ${stat.size} bytes; max is ${maxBytes} (${filePath})`
    );
  }

  const records = [];
  const errors = [];
  const decoder = new StringDecoder('utf8');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let carry = '';
  let lineNo = 0;

  const consume = (line) => {
    lineNo += 1;
    if (line.trim() === '') return;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('line is not a JSON object');
      }
      records.push(parsed);
    } catch (err) {
      errors.push({ line: lineNo, message: err && err.message ? err.message : String(err) });
    }
  };

  const fd = fs.openSync(filePath, 'r');
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      carry += decoder.write(chunk.subarray(0, bytesRead));
      let newline = carry.indexOf('\n');
      while (newline >= 0) {
        consume(carry.slice(0, newline));
        carry = carry.slice(newline + 1);
        newline = carry.indexOf('\n');
      }
    }
    carry += decoder.end();
    if (carry !== '') consume(carry);
  } finally {
    fs.closeSync(fd);
  }
  return { records, errors };
}

module.exports = {
  DEFAULT_MAX_READ_BYTES,
  appendJsonl,
  readJsonlSync,
};
