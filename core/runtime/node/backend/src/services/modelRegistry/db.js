'use strict';

/**
 * modelRegistry/db.js — 连接管理（取址 / WAL / fail-soft / shutdown）。
 *
 * 形状逐字照抄 src/services/sessionSearchIndex.js 已跑通的那套：
 *   · 取址用 `getProjectDataPath` 而非 `getProjectDataDir`——后者会把末级当**目录**
 *     建出来，全新数据家里 sessions.db 会先被建成目录、SQLite 随后报
 *     「unable to open database file」，init() 静默把整个索引关掉且没有任何报错可循；
 *   · WAL + synchronous=NORMAL + 收紧的 wal_autocheckpoint，防 WAL 无界增长；
 *   · 驱动不可用 → fail-soft（`_available=false`），绝不抛给调用方；
 *   · shutdown hook：checkpoint + close。
 *
 * 与 sessionSearchIndex 的差异只有两处，都是有意的：
 *   · 路径键用 Phase 0 登记进 DATA_PATHS 的 `model-registry.db`（T0 档），
 *     与 backupAssetPlan.SQLITE_ASSETS 的 rel 同源；
 *   · 单例带 env 覆盖（KHY_MODEL_REGISTRY_DB），供测试指向临时库——B8 要求取址经
 *     解析器，但测试需要一个不碰真库的入口，故用 env 而不改解析器契约。
 *
 * 契约：绝不抛。任何失败都表现为 `isAvailable() === false` 或 `getDb() === null`。
 */

const fs = require('fs');
const path = require('path');

let _db = null;
let _available = true;
let _shutdownHooked = false;

/** 库文件路径。env 覆盖仅用于测试；生产一律走解析器（B8）。 */
function _dbPath() {
  try {
    const override = String(process.env.KHY_MODEL_REGISTRY_DB || '').trim();
    if (override) {
      return override;
    }
    // getProjectDataPath（不是 getProjectDataDir）：后者把末级当目录建出来。
    const { getProjectDataPath } = require('../../utils/dataHome');
    return getProjectDataPath('model-registry.db');
  } catch {
    // 解析器不可用 → 数据家根兜底（与 sessionSearchIndex 同款最后手段）。
    try {
      const os = require('os');
      const dir = path.join(os.homedir(), '.khy');
      fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, 'T0-authoritative', 'state', 'model-registry.db');
    } catch {
      return null;
    }
  }
}

/** 取驱动。双驱动适配器：node:sqlite 优先，better-sqlite3 兜底。 */
function _loadDriver() {
  try {
    return require('../../config/sqlite-adapter');
  } catch {
    return null;
  }
}

/**
 * 打开（必要时建表）并返回 handle；不可用 → null。幂等。
 * 不在 require 期做任何 IO——冷启动路径上这个模块可能被 require 但不使用。
 */
function getDb() {
  if (_db) {
    return _db;
  }
  if (!_available) {
    return null;
  }
  const Database = _loadDriver();
  const file = _dbPath();
  if (!Database || !file) {
    _available = false;
    return null;
  }
  try {
    _db = new Database(file);
    _db.pragma('journal_mode = WAL');
    _db.pragma('synchronous = NORMAL');
    _db.pragma('busy_timeout = 5000');
    // 收紧自动 checkpoint 阈值（页），防 WAL 无界增长。
    _db.pragma('wal_autocheckpoint = 256');
    _hookShutdown();
    return _db;
  } catch {
    _available = false;
    _db = null;
    return null;
  }
}

/** 进程退出前 checkpoint + close。幂等；失败静默。 */
function shutdown() {
  try {
    if (_db) {
      try {
        _db.pragma('optimize');
      } catch {
        /* optimize 失败不影响 close */
      }
      _db.close();
    }
  } catch {
    /* 已经在关的路上了 */
  } finally {
    _db = null;
  }
}

function _hookShutdown() {
  if (_shutdownHooked) {
    return;
  }
  _shutdownHooked = true;
  try {
    process.on('exit', shutdown);
  } catch {
    /* 某些宿主不允许挂 exit hook —— 不挂就不挂，读路径不受影响 */
  }
}

/** 是否可用（驱动在且库打得开）。 */
function isAvailable() {
  return getDb() !== null;
}

/** 测试与人工复位用：关库并清单例（不动磁盘文件）。 */
function _resetForTest() {
  shutdown();
  _available = true;
  _shutdownHooked = false;
}

module.exports = {
  getDb,
  shutdown,
  isAvailable,
  _dbPath,
  _resetForTest,
};
