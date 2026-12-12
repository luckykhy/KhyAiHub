/**
 * taskJournal.js — 视觉任务身份日志（T-V5 / T-V9）。
 *
 * 手机视觉任务此前只活在进程内 Map（`runnersByTask`），重启即失忆；桌面/浏览器
 * 任务则散在 graph 文件与 guiEval 两张表里。本模块给三条执行线一份**可查询、
 * 可跨重启存活、按 owner 隔离**的任务日志：
 *
 *   dataHome/visualControl/tasks/<sha256(ownerKey)[0..24]>/<taskId>.json
 *
 * owner 摘要目录 = 隔离边界（与 gelabMemoryStore 同方案）：不同 user/session
 * 落不同目录，读取时只列自己的目录——「找不到任务」在跨 owner 访问时仍然是
 * 「找不到」，不泄露存在性。
 *
 * 落盘语义：每次写入整文件覆盖（原子写 tmp→rename），fail-soft——日志永远
 * 不该让执行线失败。不复制任务字段值以外的业务状态（避免 LAYOUT-008 影子副本：
 * 这里只记事件与状态，不复制任务标题/判据等内容）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDataDir } = require('../../../utils/dataHome');

function ownerDigest(ownerKey) {
  return crypto.createHash('sha256').update(String(ownerKey || 'anonymous')).digest('hex').slice(0, 24);
}

function safeTaskId(taskId) {
  return String(taskId || 'task').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128);
}

function ownerDir(ownerKey, opts = {}) {
  const resolveDir = typeof opts.getDataDir === 'function' ? opts.getDataDir : getDataDir;
  return path.join(resolveDir('visualControl', 'tasks'), ownerDigest(ownerKey));
}

function taskFile(ownerKey, taskId, opts = {}) {
  return path.join(ownerDir(ownerKey, opts), `${safeTaskId(taskId)}.json`);
}

function _writeAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 写入/合并一条任务日志。已存在则合并（保留 createdAt，更新 status/updatedAt）。
 * @returns {{ok: boolean, error?: string}}
 */
function recordTask(ownerKey, entry = {}, opts = {}) {
  try {
    const taskId = entry.taskId || entry.id;
    if (!taskId) {
      return { ok: false, error: 'taskId 必填' };
    }
    const file = taskFile(ownerKey, taskId, opts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* 首次写入或损坏文件：从空对象重建 */
    }
    const now = new Date().toISOString();
    const next = {
      taskId: String(taskId),
      line: entry.line || prev.line || 'unknown',
      status: entry.status || prev.status || 'unknown',
      goalHash: entry.goal ? crypto.createHash('sha256').update(String(entry.goal)).digest('hex').slice(0, 16) : (prev.goalHash || ''),
      serial: entry.serial || prev.serial || '',
      model: entry.model || prev.model || '',
      lastEvent: entry.lastEvent || prev.lastEvent || '',
      createdAt: prev.createdAt || now,
      updatedAt: now,
    };
    _writeAtomic(file, next);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

/**
 * 读一条任务日志。只在自己的 owner 目录下找——别人的任务在这里就是不存在。
 * @returns {object|null}
 */
function getTask(ownerKey, taskId, opts = {}) {
  try {
    const file = taskFile(ownerKey, taskId, opts);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * 列本 owner 的全部任务日志（按 updatedAt 倒序）。
 * @returns {{tasks: object[], note?: string}}
 */
function listForOwner(ownerKey, opts = {}) {
  try {
    const dir = ownerDir(ownerKey, opts);
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      return { tasks: [] };
    }
    const tasks = [];
    for (const name of names) {
      try {
        tasks.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
      } catch {
        /* 单文件损坏只丢该条 */
      }
    }
    tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { tasks };
  } catch (err) {
    return { tasks: [], note: `任务日志不可读: ${(err && err.message) || err}` };
  }
}

/**
 * 把一条任务镜像进 guiEval 的 GuiEvalRun（T-V9）。DB 不可用/未注入时返回 fail，
 * 调用方据此只保留 JSONL 任务日志（fail-soft 到 JSONL）。
 *
 * @param {object} runStore guiEval/taskStore 面（需有 createRun）
 * @param {object} entry { taskId, status, verdict, userId, createdAt, updatedAt }
 * @returns {Promise<{ok: boolean, id?: string, error?: string}>}
 */
async function mirrorGuiEvalRun(runStore, entry = {}) {
  if (!runStore || typeof runStore.createRun !== 'function') {
    return { ok: false, error: 'guiEval runStore 未注入' };
  }
  try {
    const run = await runStore.createRun({
      task_id: entry.guiEvalTaskId || entry.taskId || null,
      status: entry.status || 'unknown',
      verdict: entry.verdict || null,
      user_id: entry.userId || null,
      started_at: entry.createdAt || null,
      finished_at: entry.updatedAt || new Date().toISOString(),
    });
    return { ok: true, id: run && run.id };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

module.exports = {
  ownerDigest,
  recordTask,
  getTask,
  listForOwner,
  mirrorGuiEvalRun,
};
