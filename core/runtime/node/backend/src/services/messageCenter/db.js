'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let _db = null;
let _available = true;
let _shutdownHooked = false;

function _dbPath() {
  const override = String(process.env.KHY_MESSAGE_CENTER_DB || '').trim();
  if (override) return override;
  try {
    const { getProjectDataPath } = require('../../utils/dataHome');
    return getProjectDataPath('message-center.db');
  } catch {
    const dir = path.join(os.homedir(), '.khy', 'T0-authoritative', 'state');
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'message-center.db');
  }
}

function getDb() {
  if (_db) return _db;
  if (!_available) return null;
  try {
    const Database = require('../../config/sqlite-adapter');
    const file = _dbPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    _db = new Database(file);
    _db.pragma('journal_mode = WAL');
    _db.pragma('synchronous = NORMAL');
    _db.pragma('busy_timeout = 5000');
    _db.pragma('wal_autocheckpoint = 256');
    _db.pragma('foreign_keys = ON');
    _hookShutdown();
    return _db;
  } catch {
    _available = false;
    _db = null;
    return null;
  }
}

function shutdown() {
  try {
    if (_db) {
      try { _db.pragma('optimize'); } catch { /* best effort */ }
      _db.close();
    }
  } catch {
    /* already closed */
  } finally {
    _db = null;
  }
}

function _hookShutdown() {
  if (_shutdownHooked) return;
  _shutdownHooked = true;
  try { process.on('exit', shutdown); } catch { /* host without exit hooks */ }
}

function isAvailable() {
  return getDb() !== null;
}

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
