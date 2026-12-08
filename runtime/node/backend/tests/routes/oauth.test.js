'use strict';

const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const vm = require('vm');

process.env.JWT_SECRET = 'oauth-route-test-secret';

jest.mock('../../src/models', () => ({
  User: { findByPk: jest.fn() },
  ApiKey: { findOne: jest.fn() },
  sequelize: { getQueryInterface: jest.fn() },
  AuthSession: {
    create: jest.fn(), findByPk: jest.fn(), findOne: jest.fn(), update: jest.fn(),
  },
  OAuthAuthorizationCode: {
    create: jest.fn(), findOne: jest.fn(), update: jest.fn(),
  },
}));

jest.mock('../../src/services/stepxIdentityService', () => ({
  loginStepx: jest.fn(), bindStepx: jest.fn(), getStepxStatus: jest.fn(),
}));
jest.mock('../../src/services/membershipService', () => ({ getMembership: jest.fn() }));

const { User, AuthSession, OAuthAuthorizationCode } = require('../../src/models');
const authSessionService = require('../../src/services/authSessionService');
const oauthRouter = require('../../src/routes/oauth');

const redirectUri = 'http://localhost:5173/auth/callback';
const verifier = 'v'.repeat(43);
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
let app;
let sessions;
let codes;

function session(values = {}) {
  const row = {
    id: 'sess_test',
    userId: 1,
    tokenVersion: 1,
    status: 'active',
    scope: '',
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    update: jest.fn(async function update(patch) { Object.assign(this, patch); return this; }),
    ...values,
  };
  return row;
}

function bearer(row, scope = row.scope) {
  return jwt.sign({ userId: row.userId, sessionId: row.id, tokenVersion: row.tokenVersion, tokenType: 'access', scope }, process.env.JWT_SECRET);
}

async function runAuthorizeScript(html, { token = 'shell-token', ok = true, body } = {}) {
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  const status = { textContent: '' };
  const calls = [];
  const location = { href: 'https://shell.example/auth/callback', replace(value) { this.href = value; } };
  vm.runInNewContext(script, {
    document: { getElementById: () => status },
    localStorage: { getItem: () => token },
    location,
    fetch: async (...args) => {
      calls.push(args);
      return { ok, json: async () => body || { success: true, data: { redirectUri: 'https://shell.example/auth/callback?code=abc' } } };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  return { status, calls, location };
}

beforeEach(() => {
  jest.clearAllMocks();
  sessions = new Map();
  codes = new Map();
  User.findByPk.mockResolvedValue({ id: 1, username: 'alice', displayName: 'Alice', email: 'alice@example.com', role: 'user', membershipTier: 'normal', status: 'active' });
  AuthSession.create.mockImplementation(async (values) => {
    const row = session(values);
    sessions.set(row.id, row);
    return row;
  });
  AuthSession.findByPk.mockImplementation(async (id) => sessions.get(id) || null);
  AuthSession.findOne.mockImplementation(async ({ where }) => [...sessions.values()].find((row) => row.refreshTokenHash === where.refreshTokenHash) || null);
  AuthSession.update.mockResolvedValue([0]);
  OAuthAuthorizationCode.create.mockImplementation(async (values) => {
    const row = {
      id: codes.size + 1,
      usedAt: null,
      update: jest.fn(async function update(patch) {
        Object.assign(this, patch);
        await new Promise((resolve) => setImmediate(resolve));
        return this;
      }),
      ...values,
    };
    codes.set(row.codeHash, row);
    return row;
  });
  OAuthAuthorizationCode.findOne.mockImplementation(async ({ where }) => codes.get(where.codeHash) || null);
  OAuthAuthorizationCode.update.mockImplementation(async (patch, { where }) => {
    const row = [...codes.values()].find((item) => item.id === where.id);
    if (!row || row.usedAt) return [0];
    await row.update(patch);
    return [1];
  });
  app = express();
  app.use(express.json());
  app.use('/api/oauth', oauthRouter);
});

describe('OAuth scope and revoke', () => {
  test('a session without scope cannot read userinfo', async () => {
    const row = session();
    sessions.set(row.id, row);

    const response = await request(app)
      .get('/api/oauth/userinfo')
      .set('Authorization', `Bearer ${bearer(row)}`);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('INSUFFICIENT_SCOPE');
  });

  test('profile and email claims follow granted scopes', async () => {
    const row = session({ scope: 'openid profile' });
    sessions.set(row.id, row);

    const response = await request(app)
      .get('/api/oauth/userinfo')
      .set('Authorization', `Bearer ${bearer(row)}`);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ sub: '1', preferred_username: 'alice' });
    expect(response.body).not.toHaveProperty('email');
  });

  test('revoke invalidates both the refresh token and access session', async () => {
    const bundle = await authSessionService.issueSessionForUser(
      { id: 1 }, { headers: {} }, { authMethod: 'oauth2', scope: 'openid profile' }
    );

    const revoked = await request(app)
      .post('/api/oauth/revoke')
      .send({ client_id: 'khyaihub-shell', token: bundle.refreshToken });
    expect(revoked.status).toBe(200);

    const refresh = await authSessionService.refreshSession(bundle.refreshToken, { headers: {} });
    expect(refresh.ok).toBe(false);
    expect(refresh.code).toBe('refresh_revoked');

    const access = await authSessionService.authenticateAccessToken(bundle.accessToken);
    expect(access.ok).toBe(false);
    expect(access.code).toBe('session_revoked');
  });

  test('PKCE, redirect_uri and state survive the authorization-code exchange', async () => {
    const login = session();
    sessions.set(login.id, login);
    const completed = await request(app)
      .post('/api/oauth/authorize/complete')
      .set('Authorization', `Bearer ${bearer(login)}`)
      .send({
        client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid profile', state: 'state-123',
      });
    expect(completed.status).toBe(200);
    const target = new URL(completed.body.data.redirectUri);
    expect(target.searchParams.get('state')).toBe('state-123');
    const code = target.searchParams.get('code');
    expect(code).toBeTruthy();

    const wrongPkce = await request(app).post('/api/oauth/token').send({
      grant_type: 'authorization_code', client_id: 'khyaihub-shell', code,
      redirect_uri: redirectUri, code_verifier: 'x'.repeat(43),
    });
    expect(wrongPkce.status).toBe(400);

    const exchanged = await request(app).post('/api/oauth/token').send({
      grant_type: 'authorization_code', client_id: 'khyaihub-shell', code,
      redirect_uri: redirectUri, code_verifier: verifier,
    });
    expect(exchanged.status).toBe(200);
    expect(exchanged.body.scope).toBe('openid profile');
    expect(exchanged.body.access_token).toBeTruthy();
  });

  test('one authorization code succeeds only once under concurrent replay', async () => {
    const login = session();
    sessions.set(login.id, login);
    const completed = await request(app)
      .post('/api/oauth/authorize/complete')
      .set('Authorization', `Bearer ${bearer(login)}`)
      .send({
        client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid profile', state: 'state-replay',
      });
    const code = new URL(completed.body.data.redirectUri).searchParams.get('code');
    let releaseReads;
    const readBarrier = new Promise((resolve) => { releaseReads = resolve; });
    let reads = 0;
    OAuthAuthorizationCode.findOne.mockImplementation(async () => {
      reads += 1;
      if (reads === 3) releaseReads();
      await readBarrier;
      return codes.get(require('crypto').createHash('sha256').update(code).digest('hex'));
    });
    const exchange = () => request(app).post('/api/oauth/token').send({
      grant_type: 'authorization_code', client_id: 'khyaihub-shell', code,
      redirect_uri: redirectUri, code_verifier: verifier,
    });

    const responses = await Promise.all([exchange(), exchange(), exchange()]);
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 400)).toHaveLength(2);
    expect(responses.filter((response) => response.status === 400)
      .every((response) => response.body.error.code === 'INVALID_GRANT')).toBe(true);
  });

  test('browser authorization script parses hostile data without breaking out of its JSON literal', async () => {
    const state = '</script><script>globalThis.pwned=true</script>&\u2028';
    const response = await request(app).get('/api/oauth/authorize').query({
      client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid profile', state,
    });
    expect(response.status).toBe(200);
    const scripts = [...response.text.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(() => new vm.Script(scripts[0][1])).not.toThrow();
    expect(response.text).not.toContain('<script>globalThis.pwned=true</script>');
  });

  test('browser authorization script completes the exchange and follows the validated redirect', async () => {
    const state = 'state-with-&-and-</script>';
    const response = await request(app).get('/api/oauth/authorize').query({
      client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid profile', state,
    });
    const result = await runAuthorizeScript(response.text);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0][0]).toBe('/api/oauth/authorize/complete');
    expect(result.calls[0][1].headers.Authorization).toBe('Bearer shell-token');
    expect(JSON.parse(result.calls[0][1].body).state).toBe(state);
    expect(result.location.href).toBe('https://shell.example/auth/callback?code=abc');
  });

  test('browser authorization script sends unauthenticated users to login without exchanging a code', async () => {
    const response = await request(app).get('/api/oauth/authorize').query({
      client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid profile', state: 'state-anon',
    });
    const result = await runAuthorizeScript(response.text, { token: '' });
    expect(result.calls).toHaveLength(0);
    expect(result.location.href).toContain('/login?redirect=');
  });

  test('browser authorization error page renders without an executable script', async () => {
    const response = await request(app).get('/api/oauth/authorize').query({ client_id: 'unknown' });
    expect(response.status).toBe(400);
    expect(response.text).toContain('授权参数无效，请返回应用重试');
    expect(response.text).not.toContain('<script>');
  });

  test('unsupported scope is rejected instead of silently stored', async () => {
    const response = await request(app).get('/api/oauth/authorize').query({
      client_id: 'khyaihub-shell', redirect_uri: redirectUri, response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'openid admin',
    });
    expect(response.status).toBe(400);
  });

  test('discovery declares revoke and only supported scopes', async () => {
    const response = await request(app).get('/api/oauth/.well-known/oauth-authorization-server');
    expect(response.status).toBe(200);
    expect(response.body.revocation_endpoint).toContain('/api/oauth/revoke');
    expect(response.body.scopes_supported).toEqual(['openid', 'profile', 'email']);
    expect(response.body.grant_types_supported).not.toContain('urn:ietf:params:oauth:grant-type:device_code');
    expect(response.body).toEqual(oauthRouter.buildAuthorizationServerMetadata(response.body.issuer));
  });
});
