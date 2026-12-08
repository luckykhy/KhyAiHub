'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');

const { User, UserAuthState } = require('../models');
const authSessionService = require('./authSessionService');

// 进程内快路径：命中即拒，省掉文件 IO。真正的跨进程权威是下面的消费标记文件——
// 单靠 Map 在多实例部署下同一断言可在另一实例重放。
const nonceCache = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [nonce, expiresAt] of nonceCache) {
    if (expiresAt <= now) nonceCache.delete(nonce);
  }
}, 60 * 1000).unref();

const NONCE_TTL_MS = 5 * 60 * 1000;
let _nonceDir = null;
function nonceDir() {
  if (_nonceDir) return _nonceDir;
  try {
    // dataHome 在同机 CLI 与桌面端之间共享；多机部署各写各的，重放窗口仍在
    // 各自进程内被 Map 挡住，跨机共享需改指向 DB 唯一键（见迁移真源）。
    const { getDataHome } = require('../utils/dataHome');
    _nonceDir = path.join(getDataHome(), 'stepx-nonces');
    fs.mkdirSync(_nonceDir, { recursive: true });
  } catch {
    _nonceDir = false;
  }
  return _nonceDir;
}

function sweepNonceFiles(dir, now) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs > NONCE_TTL_MS) fs.unlinkSync(file);
      } catch {
        /* 并发清理：文件已被别的进程删掉 */
      }
    }
  } catch {
    /* 目录暂不可读 */
  }
}

let _lastSweep = 0;
// 原子消费：wx 创建成功=首次使用；EEXIST=已消费（重放）。与 proxyStartLock 同款。
// 返回 true=可消费，false=重放。目录不可用时退化为进程内 Map（不 fail-open）。
function claimNonce(nonce, now) {
  if (nonceCache.has(nonce)) return false;
  const dir = nonceDir();
  if (!dir) {
    nonceCache.set(nonce, now + NONCE_TTL_MS);
    return true;
  }
  if (now - _lastSweep > NONCE_TTL_MS) {
    sweepNonceFiles(dir, now);
    _lastSweep = now;
  }
  const key = crypto.createHash('sha256').update(nonce).digest('hex');
  const file = path.join(dir, key);
  try {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, String(now), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    nonceCache.set(nonce, now + NONCE_TTL_MS);
    return true;
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    // 非 EEXIST 的 IO 失败（磁盘满/权限）：退化为进程内 Map，至少不 fail-open。
    nonceCache.set(nonce, now + NONCE_TTL_MS);
    return true;
  }
}

class StepxIdentityError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'StepxIdentityError';
    this.code = code;
    this.status = status;
  }
}

function normalizePhone(value) {
  const raw = String(value || '').replace(/[^\d+]/g, '');
  if (!/^\+?\d{6,15}$/.test(raw)) return '';
  if (raw.startsWith('+')) return raw;
  if (raw.startsWith('00')) return `+${raw.slice(2)}`;
  if (raw.startsWith('86') && raw.length === 13) return `+${raw}`;
  if (raw.startsWith('1') && raw.length === 11) return `+86${raw}`;
  return raw;
}

function phoneLookupValues(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return [];
  const values = new Set([normalized, normalized.replace(/^\+/, '')]);
  if (normalized.startsWith('+86')) values.add(normalized.slice(3));
  return [...values].filter(Boolean);
}

function maskPhone(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  const digits = normalized.replace(/^\+/, '');
  const local = normalized.startsWith('+86') && digits.length === 13 ? digits.slice(2) : digits;
  if (local.length < 7) return `${local.slice(0, 2)}****`;
  return `${local.slice(0, 3)}****${local.slice(-4)}`;
}

function parseInput(input = {}) {
  const assertedPhone = String(input.phone || '').replace(/[^\d+]/g, '');
  const phone = normalizePhone(assertedPhone);
  const subject = String(input.subject || '').trim().slice(0, 160) || null;
  if (!phone) throw new StepxIdentityError('VALIDATION_ERROR', '手机号格式无效', 400);
  return { assertedPhone, phone, subject, assertion: String(input.assertion || '') };
}

function verifyStepxAssertion(assertedPhone, assertion, subject = '') {
  const secret = String(process.env.KHY_STEPX_BIND_SECRET || '');
  if (!secret) return { ok: false, code: 'NOT_CONFIGURED' };
  const parts = String(assertion || '').split('.');
  if (parts.length !== 3) return { ok: false, code: 'INVALID_ASSERTION' };
  const [timestamp, nonce, signature] = parts;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000 || !nonce) {
    return { ok: false, code: 'INVALID_ASSERTION' };
  }
  const normalized = normalizePhone(assertedPhone);
  const local = normalized && normalized.startsWith('+86') ? normalized.slice(3) : normalized.replace(/^\+/, '');
  const phoneCandidates = [...new Set([assertedPhone, normalized, local].filter(Boolean))];
  const actualBuffer = Buffer.from(signature || '', 'hex');
  let signatureMatches = false;
  for (const candidate of phoneCandidates) {
    const payload = subject
      ? `${candidate}.${subject}.${timestamp}.${nonce}`
      : `${candidate}.${timestamp}.${nonce}`;
    const expectedBuffer = Buffer.from(
      crypto.createHmac('sha256', secret).update(payload).digest('hex'),
      'hex'
    );
    if (actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
      signatureMatches = true;
      break;
    }
  }
  if (!signatureMatches) return { ok: false, code: 'INVALID_ASSERTION' };
  if (!claimNonce(nonce, Date.now())) return { ok: false, code: 'REPLAY' };
  return { ok: true };
}

function assertVerified(input) {
  const parsed = parseInput(input);
  const verified = verifyStepxAssertion(parsed.assertedPhone, parsed.assertion, parsed.subject || '');
  if (!verified.ok) {
    const status = verified.code === 'NOT_CONFIGURED' ? 503 : 401;
    throw new StepxIdentityError(verified.code, 'StepX 登录凭证校验失败', status);
  }
  return parsed;
}

async function findStepxIdentity(phone, subject) {
  const byPhone = await UserAuthState.findOne({
    where: { stepxPhone: { [Op.in]: phoneLookupValues(phone) } },
  });
  const bySubject = subject
    ? await UserAuthState.findOne({ where: { stepxSubject: subject } })
    : null;
  if (byPhone && bySubject && Number(byPhone.userId) !== Number(bySubject.userId)) {
    throw new StepxIdentityError('STEPX_IDENTITY_CONFLICT', '手机号与 StepX 身份已绑定不同账户', 409);
  }
  return byPhone || bySubject;
}

function isAdminPhone(phone) {
  const adminPhones = new Set(
    String(process.env.KHY_STEPX_ADMIN_PHONES || '')
      .split(',')
      .map(normalizePhone)
      .filter(Boolean)
  );
  return adminPhones.has(normalizePhone(phone));
}

async function findOrCreateUser(phone) {
  const phoneHash = crypto.createHash('sha256').update(phone).digest('hex').slice(0, 20);
  const username = `stepx_${phoneHash}`;
  const email = `${username}@stepx.local`;
  let user = await User.findOne({ where: { [Op.or]: [{ username }, { email }] } });
  if (!user) {
    try {
      user = await User.create({
        username,
        email,
        password: crypto.randomBytes(32).toString('hex'),
        role: isAdminPhone(phone) ? 'admin' : 'user',
        membershipTier: 'normal',
        status: 'active',
      });
    } catch (error) {
      // 并发首次登录：两个请求都 findOne 未命中，只有一个 create 成功。
      // 输家按唯一约束回查拿赢家建好的账号，而不是把竞态抛成 500。
      if (error?.name !== 'SequelizeUniqueConstraintError' && error?.name !== 'UniqueConstraintError') {
        throw error;
      }
      user = await User.findOne({ where: { [Op.or]: [{ username }, { email }] } });
      if (!user) throw error;
    }
  }
  if (user.status !== 'active') {
    throw new StepxIdentityError('ACCOUNT_DISABLED', '账户已被禁用', 403);
  }
  return user;
}

async function saveIdentity(userId, phone, subject) {
  const [state] = await UserAuthState.findOrCreate({
    where: { userId },
    defaults: { userId },
  });
  const localPhone = phone.startsWith('+86') ? phone.slice(3) : phone.replace(/^\+/, '');
  await state.update({
    stepxPhone: phone,
    stepxSubject: subject || `stepx:${localPhone}`,
    stepxBoundAt: new Date(),
  });
  return state;
}

async function loginStepx(input, req, options = {}) {
  const { phone, subject } = assertVerified(input);
  const identity = await findStepxIdentity(phone, subject);
  let user = identity ? await User.findByPk(identity.userId) : null;
  if (identity && !user) {
    throw new StepxIdentityError('IDENTITY_NOT_FOUND', '登录身份不存在，请联系管理员', 409);
  }
  if (!user) user = await findOrCreateUser(phone);
  if (user.status !== 'active') {
    throw new StepxIdentityError('ACCOUNT_DISABLED', '账户已被禁用', 403);
  }
  await saveIdentity(user.id, phone, subject);
  await user.update({ lastLoginAt: new Date() });
  const bundle = await authSessionService.issueSessionForUser(user, req, {
    authMethod: options.authMethod || 'stepx_phone',
  });
  return { user, bundle, phone };
}

async function bindStepx(user, input) {
  const { phone, subject } = assertVerified(input);
  const identity = await findStepxIdentity(phone, subject);
  if (identity && Number(identity.userId) !== Number(user.id)) {
    throw new StepxIdentityError('STEPX_IDENTITY_ALREADY_BOUND', '该手机号或 StepX 身份已绑定其他账户', 409);
  }
  await saveIdentity(user.id, phone, subject);
  return { bound: true, phone: maskPhone(phone) };
}

async function getStepxStatus(userId) {
  const state = await UserAuthState.findByPk(userId);
  return {
    bound: !!state?.stepxPhone,
    phone: maskPhone(state?.stepxPhone),
    boundAt: state?.stepxBoundAt || null,
  };
}

module.exports = {
  StepxIdentityError,
  normalizePhone,
  phoneLookupValues,
  maskPhone,
  verifyStepxAssertion,
  findStepxIdentity,
  findOrCreateUser,
  loginStepx,
  bindStepx,
  getStepxStatus,
};
