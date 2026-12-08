'use strict';

const crypto = require('crypto');
const express = require('express');

const { OAuthAuthorizationCode } = require('../models');
const { authMiddleware, requireScope, normalizeOAuthScope } = require('../middleware/auth');
const authSessionService = require('../services/authSessionService');
const stepxIdentityService = require('../services/stepxIdentityService');
const { getMembership } = require('../services/membershipService');
const { OAUTH_SHELL } = require('../constants/serviceDefaults');
const apiResponse = require('../utils/apiResponse');

const router = express.Router();

const CLIENT_ID = String(process.env.KHY_OAUTH_CLIENT_ID || 'khyaihub-shell');
const ALLOWED_ORIGINS = OAUTH_SHELL.ORIGINS;
const REDIRECT_PATH = String(process.env.KHY_OAUTH_SHELL_REDIRECT_PATH || '/auth/callback');
const CODE_TTL_MS = 60 * 1000;

function hash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function validateRedirectUri(value) {
  try {
    const url = new URL(String(value || ''));
    if (!ALLOWED_ORIGINS.includes(url.origin)) return null;
    if (url.pathname !== REDIRECT_PATH) return null;
    if (url.username || url.password || url.hash) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function validatePkceChallenge(value) {
  const challenge = String(value || '');
  return /^[A-Za-z0-9_-]{43,128}$/.test(challenge) ? challenge : '';
}

function serializeForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderAuthorizePage(params) {
  const payload = serializeForScript(params);
  const isError = Boolean(params.error);
  const statusText = isError ? '授权参数无效，请返回应用重试' : '正在确认登录状态…';
  const script = isError ? '' : `<script>(function(){var p=${payload};var el=document.getElementById('status');var token='';try{token=localStorage.getItem('token')||''}catch(e){}if(!token){location.replace('/login?redirect='+encodeURIComponent(location.href));return}fetch('/api/oauth/authorize/complete',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},body:JSON.stringify(p)}).then(function(r){return r.json().then(function(b){return{ok:r.ok,body:b}})}).then(function(x){if(!x.ok||!x.body||!x.body.success){el.textContent=(x.body&&x.body.message)||'授权失败，请返回应用重试';return}location.replace(x.body.data.redirectUri)}).catch(function(){el.textContent='网络异常，请返回应用重试'})})()</script>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Khyaihub 授权登录</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,sans-serif}.card{width:min(92vw,430px);padding:26px;border:1px solid #334155;border-radius:16px;background:#111827;line-height:1.6}h1{font-size:20px;margin:0 0 10px}p{color:#94a3b8;margin:0}</style></head><body><main class="card"><h1>Khyaihub 授权登录</h1><p id="status">${statusText}</p></main>${script}</body></html>`;
}

function buildAuthorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    userinfo_endpoint: `${origin}/api/oauth/userinfo`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['openid', 'profile', 'email'],
  };
}

router.get('/.well-known/oauth-authorization-server', (req, res) => {
  const origin = `${req.protocol}://${req.get('host')}`;
  res.json(buildAuthorizationServerMetadata(origin));
});

router.get('/authorize', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const clientId = String(req.query.client_id || '');
  const redirectUri = validateRedirectUri(req.query.redirect_uri);
  const responseType = String(req.query.response_type || '');
  const codeChallenge = validatePkceChallenge(req.query.code_challenge);
  const codeChallengeMethod = String(req.query.code_challenge_method || 'S256');
  const scope = normalizeOAuthScope(req.query.scope, 'openid profile');
  const state = String(req.query.state || '').slice(0, 256);

  if (clientId !== CLIENT_ID || !redirectUri || responseType !== 'code' || !codeChallenge || codeChallengeMethod !== 'S256' || !scope.ok) {
    return res.status(400).type('html').send(renderAuthorizePage({ error: 'invalid_request' }));
  }

  return res.type('html').send(renderAuthorizePage({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: responseType,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    scope: scope.scope,
    state,
  }));
});

router.post('/authorize/complete', authMiddleware, async (req, res) => {
  try {
    const clientId = String(req.body?.client_id || '');
    const redirectUri = validateRedirectUri(req.body?.redirect_uri);
    const codeChallenge = validatePkceChallenge(req.body?.code_challenge);
    const codeChallengeMethod = String(req.body?.code_challenge_method || 'S256');
    const scope = normalizeOAuthScope(req.body?.scope, 'openid profile');
    if (clientId !== CLIENT_ID || !redirectUri || !codeChallenge || codeChallengeMethod !== 'S256' || !scope.ok) {
      return apiResponse.fail(res, 'VALIDATION_ERROR', '授权参数无效', { status: 400 });
    }
    const code = crypto.randomBytes(32).toString('base64url');
    await OAuthAuthorizationCode.create({
      codeHash: hash(code),
      clientId,
      userId: req.user.id,
      redirectUri,
      scope: scope.scope,
      codeChallenge,
      codeChallengeMethod,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (req.body?.state) target.searchParams.set('state', String(req.body.state).slice(0, 256));
    return apiResponse.success(res, { redirectUri: target.toString() });
  } catch (error) {
    console.error('OAuth authorize error:', error);
    return apiResponse.fail(res, 'INTERNAL', '授权失败', { status: 500 });
  }
});

router.post('/token', async (req, res) => {
  try {
    const grantType = String(req.body?.grant_type || '');
    if (grantType === 'authorization_code') {
      const code = String(req.body?.code || '');
      const record = await OAuthAuthorizationCode.findOne({ where: { codeHash: hash(code) } });
      if (!record || record.usedAt || new Date(record.expiresAt).getTime() <= Date.now()) {
        return apiResponse.fail(res, 'INVALID_GRANT', '授权码无效或已过期', { status: 400 });
      }
      if (record.clientId !== CLIENT_ID || String(req.body?.client_id || '') !== CLIENT_ID) {
        return apiResponse.fail(res, 'INVALID_CLIENT', '客户端无效', { status: 401 });
      }
      if (record.redirectUri !== validateRedirectUri(req.body?.redirect_uri)) {
        return apiResponse.fail(res, 'INVALID_GRANT', '回跳地址不匹配', { status: 400 });
      }
      const verifier = String(req.body?.code_verifier || '');
      const derived = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (!verifier || derived !== record.codeChallenge) {
        return apiResponse.fail(res, 'INVALID_GRANT', 'PKCE 校验失败', { status: 400 });
      }
      const consumed = await OAuthAuthorizationCode.update(
        { usedAt: new Date() },
        { where: { id: record.id, usedAt: null } },
      );
      if (!consumed || consumed[0] !== 1) {
        return apiResponse.fail(res, 'INVALID_GRANT', '授权码无效或已过期', { status: 400 });
      }
      const { User } = require('../models');
      const user = await User.findByPk(record.userId);
      if (!user) return apiResponse.fail(res, 'INVALID_GRANT', '用户不存在', { status: 400 });
      const bundle = await authSessionService.issueSessionForUser(user, req, {
        authMethod: 'oauth2',
        scope: normalizeOAuthScope(record.scope).scope,
      });
      return res.json({
        access_token: bundle.accessToken,
        token_type: 'Bearer',
        expires_in: bundle.expiresInSeconds,
        refresh_token: bundle.refreshToken,
        scope: record.scope,
      });
    }

    if (grantType === 'refresh_token') {
      if (String(req.body?.client_id || '') !== CLIENT_ID) {
        return apiResponse.fail(res, 'INVALID_CLIENT', '客户端无效', { status: 401 });
      }
      const result = await authSessionService.refreshSession(String(req.body?.refresh_token || ''), req, { authMethod: 'oauth2' });
      if (!result?.ok) {
        return apiResponse.fail(res, 'INVALID_GRANT', '刷新令牌无效', { status: 400 });
      }
      return res.json({
        access_token: result.accessToken,
        token_type: 'Bearer',
        expires_in: result.expiresInSeconds,
        refresh_token: result.refreshToken,
        scope: result.scope || '',
      });
    }

    return apiResponse.fail(res, 'UNSUPPORTED_GRANT_TYPE', '不支持的授权类型', { status: 400 });
  } catch (error) {
    console.error('OAuth token error:', error);
    return apiResponse.fail(res, 'INTERNAL', '令牌签发失败', { status: 500 });
  }
});

router.post('/revoke', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (String(req.body?.client_id || '') !== CLIENT_ID) {
    return apiResponse.fail(res, 'INVALID_CLIENT', '客户端无效', { status: 401 });
  }
  await authSessionService.revokeSessionToken(String(req.body?.token || ''), 'oauth_revoke');
  return res.json({});
});

router.post('/stepx/login', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { user, bundle, phone } = await stepxIdentityService.loginStepx(req.body || {}, req);
    return res.json({
      access_token: bundle.accessToken,
      token_type: 'Bearer',
      expires_in: bundle.expiresInSeconds,
      refresh_token: bundle.refreshToken,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        membershipTier: user.membershipTier,
      },
      membership: getMembership(user),
      phone: stepxIdentityService.maskPhone(phone),
    });
  } catch (error) {
    if (error instanceof stepxIdentityService.StepxIdentityError) {
      return apiResponse.fail(res, error.code, error.message, { status: error.status });
    }
    console.error('StepX phone login error:', error);
    return apiResponse.fail(res, 'INTERNAL', 'StepX 手机登录失败', { status: 500 });
  }
});

router.post('/stepx/bind', authMiddleware, async (req, res) => {
  try {
    const result = await stepxIdentityService.bindStepx(req.user, req.body || {});
    return apiResponse.success(res, result);
  } catch (error) {
    if (error instanceof stepxIdentityService.StepxIdentityError) {
      return apiResponse.fail(res, error.code, error.message, { status: error.status });
    }
    console.error('Bind StepX phone error:', error);
    return apiResponse.fail(res, 'INTERNAL', '绑定失败', { status: 500 });
  }
});

router.get('/stepx/status', authMiddleware, async (req, res) => {
  try {
    const status = await stepxIdentityService.getStepxStatus(req.user.id);
    return apiResponse.success(res, status);
  } catch (error) {
    console.error('Get StepX bind status error:', error);
    return apiResponse.fail(res, 'INTERNAL', '获取绑定状态失败', { status: 500 });
  }
});

router.get('/userinfo', authMiddleware, requireScope('openid'), (req, res) => {
  const user = typeof req.user.toJSON === 'function' ? req.user.toJSON() : req.user;
  const claims = { sub: String(user.id) };
  if (normalizeOAuthScope(req.auth?.scope).scopes.includes('profile')) {
    claims.name = user.displayName || user.username;
    claims.preferred_username = user.username;
    claims.role = user.role;
    claims.membership_tier = user.membershipTier;
  }
  if (normalizeOAuthScope(req.auth?.scope).scopes.includes('email')) {
    claims.email = user.email;
  }
  return res.json(claims);
});

module.exports = router;
module.exports.buildAuthorizationServerMetadata = buildAuthorizationServerMetadata;
