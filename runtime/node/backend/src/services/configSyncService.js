'use strict';

/**
 * configSyncService.js — 四端配置同步服务(后端即同步中心)。
 *
 * 设计原则:
 *   - 后端数据库 = 配置真相源 (server of truth)
 *   - 本地文件 = 离线兜底 (backend 不可用时读本地)
 *   - API Key 等敏感字段 = AES-256-GCM 加密存储
 *   - 冲突解决 = last-write-wins (updated_at 大的胜出)
 *   - 无后端时 = 各端独立工作, 不报错
 *
 * 同步流程:
 *   1. 任一端写配置 → PUT /api/config-sync/:key → 加密落库
 *   2. 其他端轮询/SSE → 收到变更通知 → GET /api/config-sync/:key → 解密使用
 *   3. 后端挂了 → 自动降级读 ~/.khyquant/config.json
 *
 * 门控: KHY_CONFIG_SYNC (默认开; 0/false/off/no 关 → 纯本地模式)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ── 加密配置 ──────────────────────────────────────────────────────
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 32;

// 根密钥 env（operator 显式配置）。未设置时回退到「主机名派生」的旧密钥并打一次
// warning——旧密钥的边界是诚实的：拿到数据库文件且知道主机名的人就能解出明文。
// 2026-11 之前写入的密文全是这把旧密钥加密的（v1 信封，无版本前缀），解密必须继续
// 读得通；新写入一律使用 v2 信封（带版本前缀 + 主密钥派生）。
const SECRET_ENV = 'KHY_CONFIG_SYNC_SECRET';
// 轮换过渡期：逗号分隔的退役根密钥，解密按主密钥之后的顺序尝试。
const SECRET_PREVIOUS_ENV = 'KHY_CONFIG_SYNC_SECRET_PREVIOUS';
// 拒绝回退开关：备份会离开本机的部署里，主机名派生密钥等于没有密钥。
const SECRET_STRICT_ENV = 'KHY_REQUIRE_CONFIG_SYNC_SECRET';

const V2_PREFIX = 'v2:';
const V2_FIELD_COUNT = 4; // v2:<iv>:<authTag>:<ct>
const V1_FIELD_COUNT = 3; // iv:authTag:ct（旧信封）
const V2_PBKDF2_ITERATIONS = 100000;

let _fallbackWarned = false;
// 密钥派生按「根密钥 + userId」缓存：PBKDF2 十万次不适合每次读配置都跑。
const _keyCache = new Map();

function _isStrict(env) {
  const v = String((env && env[SECRET_STRICT_ENV]) || '')
    .trim()
    .toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** 旧密钥的材料（与 2026-11 之前 _deriveKey 的 salt 完全相同）。 */
function _legacySecret() {
  return `khy-config-sync:${os.hostname()}`;
}

/**
 * 解析根密钥环：主密钥在前，退役密钥按 env 书写顺序跟在后面。
 * @param {object} [env=process.env] 注入以便测试
 * @returns {{primary: string, secrets: string[], fromEnv: boolean}}
 */
function resolveSecrets(env = process.env) {
  const primary = String((env && env[SECRET_ENV]) || '').trim();
  if (primary) {
    const previous = String((env && env[SECRET_PREVIOUS_ENV]) || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && s !== primary);
    return { primary, secrets: [primary, ...previous], fromEnv: true };
  }
  if (_isStrict(env)) {
    throw new Error(
      `${SECRET_STRICT_ENV} 已开启，但 ${SECRET_ENV} 未设置：拒绝回退到主机名派生密钥`
        + '（持有数据库副本且知道主机名者即可解密）。请显式配置该 env，或关闭严格模式以接受降级。'
    );
  }
  if (!_fallbackWarned) {
    _fallbackWarned = true;
    try {
      console.warn(
        `配置同步加密使用主机名派生密钥（${SECRET_ENV} 未设置）：`
          + `备份离开本机时请显式配置该 env，并置 ${SECRET_STRICT_ENV}=1 强制要求。`
      );
    } catch {
      /* warning 不能反过来影响功能 */
    }
  }
  const fallback = _legacySecret();
  return { primary: fallback, secrets: [fallback], fromEnv: false };
}

function _cacheTag(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

// v2 密钥：salt 只含 userId（不含 hostname），否则同一账号在另一台设备上解不开
// 同步过去的密文。根密钥负责跨机强度，userId 只做域分离。
function _deriveKey(userId, secret) {
  const cacheKey = `${_cacheTag(secret)}:${userId}`;
  const hit = _keyCache.get(cacheKey);
  if (hit) return hit;
  const salt = crypto.createHash('sha256').update(`khy-config-sync-v2-${userId}`).digest();
  const key = crypto.pbkdf2Sync(secret, salt, V2_PBKDF2_ITERATIONS, 32, 'sha256');
  _keyCache.set(cacheKey, key);
  return key;
}

// 旧密钥派生：逐字保留 2026-11 之前的算法，否则历史密文永远读不回来。
function _deriveLegacyKey(userId) {
  const salt = crypto.createHash('sha256').update(`khy-config-sync-${userId}-${os.hostname()}`).digest();
  return crypto.pbkdf2Sync(salt, salt, 10000, 32, 'sha256');
}

/** 开包，失败（含 tag 校验失败）返回 null，不抛。 */
function _open(key, parts) {
  try {
    const iv = Buffer.from(parts[0], 'base64');
    const authTag = Buffer.from(parts[1], 'base64');
    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) return null;
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return decipher.update(parts[2], 'base64', 'utf8') + decipher.final('utf8');
  } catch {
    return null;
  }
}

function encrypt(plaintext, userId) {
  if (!plaintext) return '';
  const key = _deriveKey(userId, resolveSecrets().primary);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(String(plaintext), 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();
  return `${V2_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted}`;
}

/**
 * 解密并告知信封版本。`legacy: true` 表示这条密文是旧密钥写的，调用方可以
 * 顺手用 encrypt() 重新落库（迁移），下次读取即走 v2。
 * @returns {{value: string, legacy: boolean}}
 */
function decryptWithMeta(ciphertext, userId) {
  const raw = String(ciphertext ?? '');
  if (!raw) return { value: '', legacy: false };

  if (raw.startsWith(V2_PREFIX)) {
    const parts = raw.split(':');
    if (parts.length !== V2_FIELD_COUNT) return { value: '', legacy: false };
    const [iv, authTag, ct] = parts.slice(1);
    for (const secret of resolveSecrets().secrets) {
      const value = _open(_deriveKey(userId, secret), [iv, authTag, ct]);
      if (value !== null) return { value, legacy: false };
    }
    return { value: '', legacy: false };
  }

  const parts = raw.split(':');
  if (parts.length !== V1_FIELD_COUNT) return { value: '', legacy: false };
  const value = _open(_deriveLegacyKey(userId), parts);
  return value === null ? { value: '', legacy: false } : { value, legacy: true };
}

function decrypt(ciphertext, userId) {
  return decryptWithMeta(ciphertext, userId).value;
}

/** 旧信封读出来的值立刻按 v2 重写该行；失败留给下次读取重试。 */
async function _migrateLegacyRow(row, userId, plaintext) {
  if (!plaintext || typeof row.update !== 'function') return;
  try {
    await row.update({ settingValue: encrypt(plaintext, userId) });
  } catch {
    /* 迁移是尽力而为 */
  }
}

// ── 敏感 key 判断 / 配置命名空间：纯数据见 configSyncKeys 叶 ────────
const { SENSITIVE_KEYS, KEY_NAMESPACE } = require('./configSyncKeys');

function isSensitiveKey(key) {
  const lower = String(key).toLowerCase();
  for (const sk of SENSITIVE_KEYS) {
    if (lower.includes(sk.toLowerCase())) return true;
  }
  return false;
}

// ── 本地文件兜底 ──────────────────────────────────────────────────
const LOCAL_CONFIG_PATH = (() => {
  try {
    const { getDataHome } = require('../utils/dataHome');
    return path.join(getDataHome(), 'config.json');
  } catch {
    return path.join(os.homedir(), '.khyquant', 'config.json');
  }
})();

function _readLocalConfig() {
  try {
    if (!fs.existsSync(LOCAL_CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(LOCAL_CONFIG_PATH, 'utf8') || '{}');
  } catch {
    return {};
  }
}

function _writeLocalConfig(config) {
  try {
    const dir = path.dirname(LOCAL_CONFIG_PATH);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LOCAL_CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// ── 数据库访问 ──────────────────────────────────────────────────────
let _sequelize = null;
let _UserSetting = null;

function _getModel() {
  if (_UserSetting) return _UserSetting;
  try {
    const db = require('../config/database');
    _sequelize = db.sequelize || db;
    // 动态定义模型(避免 migration 时序问题)
    _UserSetting = _sequelize.define(
      'UserSetting',
      {
        id: { type: require('sequelize').DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
        userId: { type: require('sequelize').DataTypes.INTEGER, allowNull: false, field: 'user_id' },
        settingKey: { type: require('sequelize').DataTypes.STRING(255), allowNull: false, field: 'setting_key' },
        settingValue: { type: require('sequelize').DataTypes.TEXT, field: 'setting_value' },
        isEncrypted: { type: require('sequelize').DataTypes.BOOLEAN, defaultValue: false, field: 'is_encrypted' },
        deviceId: { type: require('sequelize').DataTypes.STRING(128), field: 'device_id' },
      },
      {
        tableName: 'user_settings',
        timestamps: true,
        underscored: true,
      }
    );
  } catch {
    _UserSetting = null;
  }
  return _UserSetting;
}

// ── 核心 CRUD ───────────────────────────────────────────────────────

/**
 * 获取用户配置项。
 * @param {number} userId
 * @param {string} key
 * @returns {Promise<{ value: any, updatedAt: string, fromCloud: boolean }>}
 */
async function getSetting(userId, key) {
  // 1. 尝试从数据库读
  try {
    const Model = _getModel();
    if (Model) {
      const row = await Model.findOne({ where: { userId, settingKey: key } });
      if (row) {
        let value = row.settingValue;
        if (row.isEncrypted && value) {
          const opened = decryptWithMeta(value, userId);
          value = opened.value;
          if (opened.legacy) {
            await _migrateLegacyRow(row, userId, value);
          }
        }
        try {
          value = JSON.parse(value);
        } catch {
          // 非 JSON 字符串, 原样返回
        }
        return { value, updatedAt: row.updatedAt, fromCloud: true };
      }
    }
  } catch {
    // 数据库不可用, 降级本地
  }

  // 2. 降级读本地文件
  const local = _readLocalConfig();
  if (key in local) {
    return { value: local[key], updatedAt: null, fromCloud: false };
  }

  return { value: null, updatedAt: null, fromCloud: false };
}

/**
 * 设置用户配置项。
 * @param {number} userId
 * @param {string} key
 * @param {any} value
 * @param {object} [opts]
 * @param {string} [opts.deviceId] - 设备标识
 * @returns {Promise<{ ok: boolean, fromCloud: boolean }>}
 */
async function setSetting(userId, key, value, opts = {}) {
  const sensitive = isSensitiveKey(key);
  let storedValue = typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');

  // 敏感字段加密
  if (sensitive && storedValue) {
    storedValue = encrypt(storedValue, userId);
  }

  // 1. 尝试写数据库
  let wroteToCloud = false;
  try {
    const Model = _getModel();
    if (Model) {
      const [row, created] = await Model.findOrCreate({
        where: { userId, settingKey: key },
        defaults: {
          userId,
          settingKey: key,
          settingValue: storedValue,
          isEncrypted: sensitive,
          deviceId: opts.deviceId || null,
        },
      });
      if (!created) {
        await row.update({
          settingValue: storedValue,
          isEncrypted: sensitive,
          deviceId: opts.deviceId || row.deviceId,
        });
      }
      wroteToCloud = true;
    }
  } catch {
    // 数据库不可用
  }

  // 2. 同时写本地文件(兜底 + 离线可用)
  const local = _readLocalConfig();
  local[key] = value;
  _writeLocalConfig(local);

  return { ok: true, fromCloud: wroteToCloud };
}

/**
 * 批量获取用户所有配置。
 * @param {number} userId
 * @returns {Promise<Record<string, any>>}
 */
async function getAllSettings(userId) {
  const result = {};

  // 1. 从数据库读
  try {
    const Model = _getModel();
    if (Model) {
      const rows = await Model.findAll({ where: { userId } });
      for (const row of rows) {
        let value = row.settingValue;
        if (row.isEncrypted && value) {
          const opened = decryptWithMeta(value, userId);
          value = opened.value;
          if (opened.legacy) {
            await _migrateLegacyRow(row, userId, value);
          }
        }
        try {
          value = JSON.parse(value);
        } catch {
          // 非 JSON, 原样
        }
        result[row.settingKey] = { value, updatedAt: row.updatedAt };
      }
    }
  } catch {
    // 降级本地
  }

  // 2. 本地文件补充(数据库没有的 key)
  const local = _readLocalConfig();
  for (const [key, value] of Object.entries(local)) {
    if (!(key in result)) {
      result[key] = { value, updatedAt: null };
    }
  }

  return result;
}

/**
 * 批量同步配置(用于设备间拉取)。
 * @param {number} userId
 * @param {Record<string, any>} settings - 客户端当前配置
 * @param {string} [deviceId] - 设备标识
 * @returns {Promise<{ upserted: number, conflicts: string[] }>}
 */
async function syncSettings(userId, settings, deviceId) {
  let upserted = 0;
  const conflicts = [];

  for (const [key, value] of Object.entries(settings)) {
    const existing = await getSetting(userId, key);

    // 冲突检测: 服务端有更新且与客户端不同
    if (existing.fromCloud && existing.value !== undefined && existing.value !== value) {
      // last-write-wins: 简单比较, 客户端传的值覆盖
      conflicts.push(key);
    }

    await setSetting(userId, key, value, { deviceId });
    upserted++;
  }

  return { upserted, conflicts };
}

/**
 * 删除配置项。
 * @param {number} userId
 * @param {string} key
 */
async function deleteSetting(userId, key) {
  try {
    const Model = _getModel();
    if (Model) {
      await Model.destroy({ where: { userId, settingKey: key } });
    }
  } catch {
    // ignore
  }

  // 同时删本地
  const local = _readLocalConfig();
  delete local[key];
  _writeLocalConfig(local);
}

// ── 门控 ───────────────────────────────────────────────────────────
function isEnabled(env = process.env) {
  const flag = String((env && env.KHY_CONFIG_SYNC) || '')
    .trim()
    .toLowerCase();
  return flag !== '0' && flag !== 'false' && flag !== 'off' && flag !== 'no';
}

// ── 变更通知(SSE 用) ───────────────────────────────────────────────
const _listeners = new Map(); // userId -> Set<res>

function addListener(userId, res) {
  if (!_listeners.has(userId)) {
    _listeners.set(userId, new Set());
  }
  _listeners.get(userId).add(res);
}

function removeListener(userId, res) {
  const set = _listeners.get(userId);
  if (set) {
    set.delete(res);
    if (set.size === 0) _listeners.delete(userId);
  }
}

/**
 * 广播配置变更给同一用户的所有连接。
 * @param {number} userId
 * @param {string} key
 * @param {any} value
 */
function notifyChange(userId, key, value) {
  const set = _listeners.get(userId);
  if (!set) return;
  const event = JSON.stringify({ type: 'config_change', key, value, ts: Date.now() });
  for (const res of set) {
    try {
      res.write(`data: ${event}\n\n`);
    } catch {
      set.delete(res);
    }
  }
}

module.exports = {
  // CRUD
  getSetting,
  setSetting,
  getAllSettings,
  syncSettings,
  deleteSetting,
  // 工具
  isSensitiveKey,
  isEnabled,
  encrypt,
  decrypt,
  decryptWithMeta,
  resolveSecrets,
  SECRET_ENV,
  SECRET_PREVIOUS_ENV,
  SECRET_STRICT_ENV,
  KEY_NAMESPACE,
  LOCAL_CONFIG_PATH,
  // 实时通知
  addListener,
  removeListener,
  notifyChange,
};
