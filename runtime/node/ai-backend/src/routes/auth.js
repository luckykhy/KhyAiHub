/**
 * Minimal auth route for AI Management Backend.
 * Shares the same User model and JWT_SECRET as the trading system,
 * so credentials are interchangeable.
 *
 * ARCH-074: /login 现在接受 username / email / alias 三种 login key（统一 resolveLoginKey）；
 * /register 接受可选 aliases 数组并校验跨账号唯一性。
 */
const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { Sequelize, Op } = require('sequelize');
const { User } = require('@khy/shared/models');
const { authenticateToken } = require('../middleware/auth');
const { resolveLoginKey, normalizeAliases, findAliasConflicts } = require('../services/loginKeyResolver');

// SECURITY: production refuses a secret shorter than the backend's own threshold
// (shared/src/config/env.js requires >= 32 chars). Checking only for presence let
// a 25-char value through — exactly the length of the compose default, which is
// brute-forceable.
//
// Outside production we no longer fall back to a constant buried in source. That
// constant was publicly known, so any LAN client could forge a token whenever a
// deployment ran without NODE_ENV=production and without JWT_SECRET (the default
// for a direct `node server.js`). Instead we generate an ephemeral per-process
// secret and warn: tokens then are not interchangeable with other services and
// do not survive a restart, which is the safe failure mode.
const crypto = require('crypto');

const MIN_SECRET_LEN = 32;
const configuredSecret = String(process.env.JWT_SECRET || '').trim();

if (process.env.NODE_ENV === 'production') {
  if (configuredSecret.length < MIN_SECRET_LEN) {
    throw new Error(
      `JWT_SECRET must be set to at least ${MIN_SECRET_LEN} characters in production (got ${configuredSecret.length}); generate one with: openssl rand -hex 32`
    );
  }
} else if (configuredSecret.length < MIN_SECRET_LEN) {
  process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
  console.warn(
    '[auth] JWT_SECRET is missing or shorter than ' +
      MIN_SECRET_LEN +
      ' chars; generated an ephemeral per-process secret. Tokens will not survive a restart or be shared with other services. Set a stable JWT_SECRET (>= ' +
      MIN_SECRET_LEN +
      ' chars) to fix this.'
  );
}

const JWT_SECRET = process.env.JWT_SECRET;

const generateToken = (userId) => {
  return jwt.sign({ userId }, JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

// GET /api/auth/default-admin — lightweight, unauthenticated.
// Exposes ONLY the default admin username (NEVER the password) so the login
// page can prefill it. The password lives in .khy/credentials/default-admin.json.
router.get('/default-admin', async (req, res) => {
  try {
    const admin = await User.findOne({
      where: { role: 'admin', status: 'active' },
      order: [['id', 'ASC']],
      attributes: ['username'],
    });
    if (!admin) {
      return res.status(404).json({ success: false, message: '尚未初始化默认管理员' });
    }
    return res.json({ success: true, data: { username: admin.username } });
  } catch (err) {
    console.error('Default admin lookup error:', err.message);
    return res.status(500).json({ success: false, message: '无法获取默认管理员信息' });
  }
});

// ── 登录/注册限流 ─────────────────────────────────────────────────────────
// 服务绑 0.0.0.0 且 /register 开放，无节流的 /login 就是一个在线密码猜测口。
// 进程内按 IP 计数即可，不引入新依赖；重启清零属可接受的降级。
const THROTTLE_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_FAILS = 10
const REGISTER_MAX_ATTEMPTS = 20
const loginFailures = new Map() // ip -> { count, resetAt }
const registerAttempts = new Map()

function clientIp(req) {
  return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown')
}

function throttleExceeded(bucket, ip, max) {
  const rec = bucket.get(ip)
  return Boolean(rec && rec.resetAt > Date.now() && rec.count >= max)
}

function throttleHit(bucket, ip) {
  const now = Date.now()
  const rec = bucket.get(ip)
  if (!rec || rec.resetAt <= now) {
    bucket.set(ip, { count: 1, resetAt: now + THROTTLE_WINDOW_MS })
  } else {
    rec.count += 1
  }
  if (bucket.size > 10000) {
    for (const [key, value] of bucket) {
      if (value.resetAt <= now) bucket.delete(key)
    }
  }
}

function throttleClear(bucket, ip) {
  bucket.delete(ip)
}

// POST /api/auth/login
// ARCH-074: username 字段现在统一为「login key」——可以是 username / email / alias。
// 解析顺序由 services/loginKeyResolver.resolveLoginKey 决定。提示：/default-admin 的枚举风险由登录限流兜住。
// ⚠ 本路由与 `runtime/node/backend/src/routes/auth.js` 的 /login 是两个不同实现，
//    且**刻意保持现状，不要盲目「对齐」**：
//      · 信封形状不同：本文件不用 apiResponse，发的是顶层 {success,message,hint}；
//        而 web 后端发的是 Khy 信封 {success:false, error:{code,message,…}}。
//        改成其中任何一种都会破坏该形状的现有消费方。
//      · 浏览器到不了这里：dev 代理（delivery/channel/web/ai-frontend/vite.config.js 的
//        DAEMON_ONLY_NAMESPACES 不含 /api/auth）把 /api/auth 交给 web 后端 3000，
//        所以网页登录页看到的失败文案来自 web 后端那份，不是这份。
//      · 「账号不存在 / 密码错误」的区分只落在 web 后端那份（code: AUTH_USER_NOT_FOUND）。
//        将来若把 /api/auth 挪进 DAEMON_ONLY_NAMESPACES，必须同时给这里补上同一套 code，
//        否则网页端的真话会静默退化成同一句。
router.post('/login', async (req, res) => {
  const ip = clientIp(req)
  if (throttleExceeded(loginFailures, ip, LOGIN_MAX_FAILS)) {
    return res.status(429).json({ success: false, message: '登录尝试过于频繁，请 15 分钟后再试' })
  }
  try {
    const { username, password } = req.body;

    if (!username || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'Username and password are required' });
    }

    const { user, matchedBy, error } = await resolveLoginKey(username);
    if (error) {
      console.warn(`[auth/login] resolveLoginKey error: ${error}`);
    }
    if (!user) {
      throttleHit(loginFailures, ip)
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (String(user.status || '').toLowerCase() !== 'active') {
      throttleHit(loginFailures, ip)
      return res.status(403).json({ success: false, message: 'Account is not active' });
    }

    // Straight bcrypt comparison — the legacy admin123 compatibility shim
    // (which rewrote passwords to a weak hardcoded literal) was removed with
    // the dynamic-credential seeding scheme.
    const valid = await user.comparePassword(password);
    if (!valid) {
      throttleHit(loginFailures, ip)
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials',
        hint: '默认管理员初始密码保存在数据目录的凭证文件中',
      });
    }

    throttleClear(loginFailures, ip)
    await user.update({ lastLoginAt: new Date() });

    const token = generateToken(user.id);
    const userData = user.toJSON();
    delete userData.password;

    return res.json({
      success: true,
      data: { token, user: userData, matchedBy },
    });
  } catch (err) {
    console.error('Auth error:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/auth/register
// ARCH-074: 接受可选 aliases: string[]。校验跨账号唯一性。
router.post('/register', async (req, res) => {
  const ip = clientIp(req)
  if (throttleExceeded(registerAttempts, ip, REGISTER_MAX_ATTEMPTS)) {
    return res.status(429).json({ success: false, message: '注册尝试过于频繁，请 15 分钟后再试' })
  }
  throttleHit(registerAttempts, ip)
  try {
    const { username, email, password, aliases } = req.body;

    if (!username || !password) {
      return res
        .status(400)
        .json({ success: false, message: 'Username and password are required' });
    }
    // Use same password policy as main backend
    const PASSWORD_MIN_LENGTH = 6;
    if (password.length < PASSWORD_MIN_LENGTH) {
      return res.status(400).json({ 
        success: false, 
        message: `密码长度至少${PASSWORD_MIN_LENGTH}个字符` 
      });
    }

    // 规范化 alias（去重 / 字符集 / 长度）
    const { aliases: normalizedAliases, errors: aliasErrors } = normalizeAliases(aliases || []);
    if (aliasErrors.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'alias 校验失败',
        details: aliasErrors,
      });
    }
    // alias 不允许与自身 username / email 重复
    const lowerUsername = String(username).toLowerCase();
    const lowerEmail = String(email || '').toLowerCase();
    const selfConflict = normalizedAliases.find(
      (a) => a.toLowerCase() === lowerUsername || (email && a.toLowerCase() === lowerEmail)
    );
    if (selfConflict) {
      return res.status(400).json({
        success: false,
        message: `alias "${selfConflict}" 与 username/email 重复`,
      });
    }
    // 跨账号唯一性
    const { conflicts } = await findAliasConflicts(normalizedAliases, { User });
    if (conflicts.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'alias 已被其他账号占用',
        conflicts,
      });
    }
    // username 唯一性（DB 层 unique + 防御性 pre-check）
    const existing = await User.findOne({
      where: {
        [Op.or]: [{ username }, email ? { email } : { id: -1 }],
      },
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'Username or email already taken',
      });
    }

    const user = await User.create({
      username,
      email: email || `${username}@local.invalid`,
      password,
      aliases: normalizedAliases,
    });
    const token = generateToken(user.id);
    const userData = user.toJSON();
    delete userData.password;
    return res.json({ success: true, data: { token, user: userData } });
  } catch (err) {
    console.error('Register error:', err.message);
    if (err.name === 'SequelizeUniqueConstraintError') {
      return res.status(409).json({ success: false, message: 'Username or email already taken' });
    }
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const userData = req.user?.toJSON ? req.user.toJSON() : req.user;
    res.json({ success: true, data: { user: userData || null } });
  } catch (err) {
    console.error('Auth profile error:', err.message);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

module.exports = router;