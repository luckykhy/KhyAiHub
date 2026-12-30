'use strict';

/**
 * information.js — 统一信息 API（[DESIGN-ARCH-249] §6/§8/§12）。
 *
 * 用户原则：khyaihub 能获取到的信息全部 API 化——文档、按钮与文本位置、时间、记忆……一切；
 * 且每个 API 都有增删改查。读 + 操作（document/memory 全套 CRUD）。
 *
 * 响应契约（§12 统一信封）：成功 { success:true, code:'OK', message, data }；
 * 异常 { success:false, code, message, hint, status }——按 code 处置、按 hint 自愈。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const fs = require('fs');
const path = require('path');

const { ok, fail, invalidArg } = require('../services/apiEnvelope');

router.use(authMiddleware);

const MAX_DOC_BYTES = 2 * 1024 * 1024;

function sendOk(res, data, message) {
  return res.json(ok(data, message));
}

function sendFail(res, envelope) {
  return res.status(envelope.status).json(envelope);
}

// GET /api/information/time — 系统时间。
router.get('/time', (req, res) => {
  try {
    const now = new Date();
    return sendOk(res, {
      now: now.toISOString(),
      epochMs: now.getTime(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
      tzOffsetMinutes: -now.getTimezoneOffset(),
      locale: Intl.DateTimeFormat().resolvedOptions().locale || null,
      uptimeSeconds: Math.round(process.uptime()),
      pid: process.pid,
    }, '系统时间已获取');
  } catch (err) {
    return sendFail(res, fail('INTERNAL_ERROR', { ctx: `time 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/information/document?path= — 文档结构化读取（无 OCR/识图）。
router.get('/document', (req, res) => {
  const rawPath = String(req.query.path || '').trim();
  if (!rawPath) {
    return sendFail(res, invalidArg('需要 path 查询参数（绝对路径）'));
  }
  const abs = path.resolve(rawPath);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return sendFail(res, fail('NOT_FOUND', { ctx: abs, hint: '确认路径真实存在后重试' }));
  }
  if (!stat.isFile()) {
    return sendFail(res, fail('INVALID_ARG', { ctx: `不是文件：${abs}` }));
  }
  if (stat.size > MAX_DOC_BYTES) {
    return sendFail(res, fail('TOO_LARGE', { ctx: `${stat.size} 字节 > 上限 ${MAX_DOC_BYTES}` }));
  }
  let text;
  try {
    text = fs.readFileSync(abs, 'utf-8');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `读取失败：${(err && err.message) || err}` }));
  }

  const headings = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    if (m) {
      headings.push({ level: m[1].length, text: m[2].trim().slice(0, 120) });
    }
  }
  const titleMatch = /^#\s+(.*)$/.exec(lines.find((l) => /^#\s+/.test(l.trim())) || '');
  const wordCount = text.trim() ? text.trim().split(/\s+/).length : 0;

  const data = {
    path: abs,
    title: titleMatch ? titleMatch[1].trim().slice(0, 200) : null,
    headings,
    headingCount: headings.length,
    wordCount,
    sizeBytes: stat.size,
    mtimeIso: stat.mtime.toISOString(),
    isBinary: text.includes('\0'),
  };
  if (req.query.content === 'true') {
    data.content = text;
  }
  return sendOk(res, data, '文档结构已解析');
});

// ── 操作 API（增删改查）────────────────────────────────────────────────────

function resolveAbsPath(rawPath) {
  const raw = String(rawPath == null ? '' : rawPath).trim();
  if (!raw) return null; // path.resolve('') 会回落 cwd——空串必须显式拒绝
  return path.resolve(raw);
}

function writeFileAtomic(abs, text) {
  const tmp = `${abs}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, abs);
}

// POST /api/information/document — 创建/覆盖文档（body: {path, content}）。
router.post('/document', (req, res) => {
  const abs = resolveAbsPath(req.body && req.body.path);
  if (!abs) {
    return sendFail(res, invalidArg('需要 body.path（绝对路径）'));
  }
  const content = req.body && typeof req.body.content === 'string' ? req.body.content : '';
  if (Buffer.byteLength(content, 'utf-8') > MAX_DOC_BYTES) {
    return sendFail(res, fail('TOO_LARGE', { ctx: `内容 ${Buffer.byteLength(content, 'utf-8')} 字节 > 上限 ${MAX_DOC_BYTES}` }));
  }
  try {
    writeFileAtomic(abs, content);
    const stat = fs.statSync(abs);
    return sendOk(res, { action: 'created', path: abs, sizeBytes: stat.size, mtimeIso: stat.mtime.toISOString() }, '文档已创建');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `写入失败：${(err && err.message) || err}` }));
  }
});

// PUT /api/information/document — 更新既有文档（文件须已存在，missing=404）。
router.put('/document', (req, res) => {
  const abs = resolveAbsPath(req.body && req.body.path);
  if (!abs) {
    return sendFail(res, invalidArg('需要 body.path（绝对路径）'));
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return sendFail(res, fail('NOT_FOUND', { ctx: abs }));
  }
  if (!stat.isFile()) {
    return sendFail(res, fail('INVALID_ARG', { ctx: `不是文件：${abs}` }));
  }
  const content = req.body && typeof req.body.content === 'string' ? req.body.content : '';
  if (Buffer.byteLength(content, 'utf-8') > MAX_DOC_BYTES) {
    return sendFail(res, fail('TOO_LARGE', { ctx: `内容 ${Buffer.byteLength(content, 'utf-8')} 字节 > 上限 ${MAX_DOC_BYTES}` }));
  }
  try {
    writeFileAtomic(abs, content);
    const after = fs.statSync(abs);
    return sendOk(res, { action: 'updated', path: abs, sizeBytes: after.size, mtimeIso: after.mtime.toISOString() }, '文档已更新');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `更新失败：${(err && err.message) || err}` }));
  }
});

// DELETE /api/information/document?path=&confirm=true — 删除文档（confirm 门）。
router.delete('/document', (req, res) => {
  const abs = resolveAbsPath(req.query.path);
  if (!abs) {
    return sendFail(res, invalidArg('需要 query.path（绝对路径）'));
  }
  if (req.query.confirm !== 'true') {
    return sendFail(res, fail('INVALID_ARG', { ctx: `删除是不可逆操作；确认时传 confirm=true（目标：${abs}）` }));
  }
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return sendFail(res, fail('NOT_FOUND', { ctx: abs }));
  }
  if (!stat.isFile()) {
    return sendFail(res, fail('INVALID_ARG', { ctx: `不是文件：${abs}` }));
  }
  try {
    fs.unlinkSync(abs);
    return sendOk(res, { action: 'deleted', path: abs }, '文档已删除');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `删除失败：${(err && err.message) || err}` }));
  }
});

// GET /api/information/memory?query=&type=&limit= — 长期记忆检索。
router.get('/memory', async (req, res) => {
  try {
    const { readMemoryFacade } = require('../services/memoryBridge');
    const query = String(req.query.query || '').trim();
    const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 5));
    const result = await readMemoryFacade({ query, limit, type: req.query.type || undefined });
    if (!result || result.success !== true) {
      return sendFail(res, fail('NOT_FOUND', { ctx: (result && result.error) || '记忆读取失败' }));
    }
    return sendOk(res, { mode: query ? 'search' : 'index', ...result }, '记忆已读取');
  } catch (err) {
    return sendFail(res, fail('INTERNAL_ERROR', { ctx: `memory 读取失败：${(err && err.message) || err}` }));
  }
});

// POST /api/information/memory — 写入长期记忆。
router.post('/memory', async (req, res) => {
  const body = (req && req.body) || {};
  try {
    const { writeMemoryFacade } = require('../services/memoryBridge');
    const result = await writeMemoryFacade({
      type: body.type,
      name: body.name,
      content: body.content,
      append: body.append === true,
    });
    if (!result || result.success !== true) {
      return sendFail(res, fail('INVALID_ARG', { ctx: (result && result.error) || '记忆写入失败' }));
    }
    return sendOk(res, { mode: 'write', ...result }, '记忆已写入');
  } catch (err) {
    return sendFail(res, fail('INTERNAL_ERROR', { ctx: `memory 写入失败：${(err && err.message) || err}` }));
  }
});

// PUT /api/information/memory — 更新记忆（覆写）。
router.put('/memory', async (req, res) => {
  const body = (req && req.body) || {};
  try {
    const { writeMemoryFacade } = require('../services/memoryBridge');
    const result = await writeMemoryFacade({ type: body.type, name: body.name, content: body.content, append: false });
    if (!result || result.success !== true) {
      return sendFail(res, fail('INVALID_ARG', { ctx: (result && result.error) || '记忆更新失败' }));
    }
    return sendOk(res, { mode: 'update', ...result }, '记忆已更新');
  } catch (err) {
    return sendFail(res, fail('INTERNAL_ERROR', { ctx: `memory 更新失败：${(err && err.message) || err}` }));
  }
});

// DELETE /api/information/memory?type=&name= — 删除记忆。
router.delete('/memory', async (req, res) => {
  const type = String((req && req.query && req.query.type) || '').trim();
  const name = String((req && req.query && req.query.name) || '').trim();
  if (!type || !name) {
    return sendFail(res, invalidArg('DELETE /memory 需要 query.type 与 query.name'));
  }
  try {
    const { deleteMemoryFacade } = require('../services/memoryBridge');
    const result = await deleteMemoryFacade({ type, name });
    if (!result || result.success !== true) {
      return sendFail(res, fail('NOT_FOUND', { ctx: (result && result.error) || '记忆删除失败' }));
    }
    return sendOk(res, { mode: 'delete', ...result }, '记忆已删除');
  } catch (err) {
    return sendFail(res, fail('INTERNAL_ERROR', { ctx: `memory 删除失败：${(err && err.message) || err}` }));
  }
});

module.exports = router;
