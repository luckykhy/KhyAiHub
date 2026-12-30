'use strict';

/**
 * traeAdapter.coverage.test.js — locks the traeAdapter surfaces the pre-existing
 * suites (generateChannels / strictAvailability) do not reach:
 *
 *   1. `listModels` — no-token builtin+injected fallback, OpenAI-compatible
 *      /v1/models discovery (parseApiModels → buildModelList merge + source
 *      tagging), HTML/non-JSON endpoint rejection, AUTH short-circuit;
 *   2. `detect` / `detectAsync` / `getStatus` — the five-level status ladder
 *      (missing / installed / pending / verified), SDK block, endpoint probe
 *      status, official-credential plaintext promotion;
 *   3. `getRelayProfile` — no-token / expired-token throws, endpoint
 *      normalisation (toRelayEndpointBase), relay profile shape;
 *   4. `refreshCredential` — nothing-to-refresh contract;
 *   5. Nirvana session-cookie accounts (isCookieExpired / buildTraeHeaders via
 *      getStatus().hasCookie).
 *
 * Fully offline through the shared `_traeGenHarness` loader: os.homedir() is a
 * throwaway mkdtemp dir, ideDetector / traeOfficialArtifacts / accountPool /
 * _proxyTunnel are all jest mocks — zero real network, zero real credentials.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadTraeAdapter, JWT_TOKEN, PLAIN_TOKEN } = require('../../../gateway/_traeGenHarness');

const FUTURE = () => new Date(Date.now() + 7200 * 1000).toISOString();
const PAST = () => new Date(Date.now() - 7200 * 1000).toISOString();

function jsonResponse(body) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    raw: JSON.stringify(body),
    data: body,
  };
}

function htmlResponse() {
  return {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    raw: '<html><body>not json</body></html>',
    data: {},
  };
}

/** Route only the OpenAI-compatible /models call; everything else 404s as HTML. */
function routeModelsOnly(modelsBody) {
  return [{ match: /\/v1\/models(?:\?|$)/, response: jsonResponse(modelsBody) }];
}

// ── listModels ──────────────────────────────────────────────────────────────

describe('traeAdapter listModels (offline harness)', () => {
  test('无 token → 内置表 8 条 + 注入表 5 条，available=false，描述指向登录', async () => {
    const h = loadTraeAdapter({ installed: true });
    try {
      const models = await h.adapter.listModels();
      expect(models.map((m) => m.id)).toEqual([
        'gpt-5.4-beta',
        'gpt-5.2',
        'minimax-m2.7',
        'kimi-k2.5',
        'deepseek-v3.2',
        'gemini-3.1-pro-preview',
        'gemini-3-flash-preview',
        'gemini-2.5-flash',
        'doubao-1.5-pro',
        'doubao-1.5-thinking',
        'deepseek-r1',
        'claude-3.5-sonnet',
        'gpt-4o',
      ]);
      expect(models.every((m) => m.provider === 'trae')).toBe(true);
      expect(models.find((m) => m.id === 'gpt-5.4-beta')).toMatchObject({
        name: 'GPT-5.4 Beta',
        isDefault: true,
        discoverySource: 'builtin',
        description: 'No Trae token — login in Trae IDE to use this model.',
      });
      // Trae-IDE-only models are injected on top of the builtin table
      expect(models.find((m) => m.id === 'doubao-1.5-thinking')).toMatchObject({
        discoverySource: 'injected',
        isDefault: false,
      });
      expect(h.adapter.getStatus().available).toBe(false);
      expect(h.httpSeam.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test('有 token 且 /v1/models 可用 → API 模型标记 remote，内置标记 builtin，注入去重', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push(
        ...routeModelsOnly({
          data: [
            { id: 'gpt-5.2', name: 'GPT-5.2', is_default: true },
            { id: 'doubao-1.5-pro' },
            { id: 'kimi-k2.5' },
          ],
        })
      );
      const models = await h.adapter.listModels();

      expect(models.find((m) => m.id === 'gpt-5.2')).toMatchObject({
        name: 'GPT-5.2',
        isDefault: true,
        discoverySource: 'remote',
        provider: 'trae',
        description: '',
      });
      // the builtin default loses isDefault once the API names a different default
      expect(models.find((m) => m.id === 'gpt-5.4-beta')).toMatchObject({
        isDefault: false,
        discoverySource: 'builtin',
      });
      // API-supplied model that is also in the injected list is NOT duplicated
      expect(models.filter((m) => m.id === 'doubao-1.5-pro')).toHaveLength(1);
      expect(models.find((m) => m.id === 'doubao-1.5-pro').discoverySource).toBe('remote');
      expect(models.find((m) => m.id === 'doubao-1.5-thinking').discoverySource).toBe('injected');

      // exactly one default in the merged list
      expect(models.filter((m) => m.isDefault)).toHaveLength(1);
      // the OpenAI-compatible endpoint really was probed
      expect(h.httpSeam.calls.some((u) => u.includes('/v1/models'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('/v1/models 返回 HTML → 端点记 fail，回落到内置表（不抛）', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push({ match: /\/v1\/models(?:\?|$)/, response: htmlResponse() });
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'gpt-5.4-beta').discoverySource).toBe('builtin');
      // the HTML endpoint is now cached as failed, so getStatus reports it
      const status = h.adapter.getStatus();
      const relayEp = status.endpoints.find((e) => e.endpoint === 'https://relay.example.dev/v1');
      expect(relayEp).toBeDefined();
      expect(relayEp.status).toBe('fail');
      expect(status.officialModels.error).toContain('HTML');
    } finally {
      h.cleanup();
    }
  });

  test('/v1/models 401 → AUTH 短路，listModels 返回 [] 且 available=false', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push({
        match: /\/v1\/models(?:\?|$)/,
        response: { status: 401, headers: { 'content-type': 'application/json' }, raw: '{}', data: {} },
      });
      const models = await h.adapter.listModels();
      expect(models).toEqual([]);
      const status = h.adapter.getStatus();
      expect(status.officialModels.error).toContain('Trae auth failed (401)');
      expect(status.officialModels.mode).toBe('http');
      // mergedCount falls back to the known-table size when the API produced nothing
      expect(status.officialModels.mergedCount).toBe(8);
    } finally {
      h.cleanup();
    }
  });

  test('/v1/models 500 → 端点 fail，非 AUTH 不短路，回落内置表', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push({
        match: /\/v1\/models(?:\?|$)/,
        response: { status: 500, headers: { 'content-type': 'application/json' }, raw: '{}', data: {} },
      });
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'gpt-5.4-beta')).toBeDefined();
      expect(h.adapter.getStatus().officialModels.error).toContain('HTTP 500');
    } finally {
      h.cleanup();
    }
  });

  test('/v1/models 返回空模型数组 → 回落内置表', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push(...routeModelsOnly({ data: [] }));
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'gpt-5.4-beta').discoverySource).toBe('builtin');
      expect(h.adapter.getStatus().officialModels.error).toContain('empty model list');
    } finally {
      h.cleanup();
    }
  });

  test('token 已过期 → 完全不探 API，只出内置表', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true, expiresAt: PAST() });
    try {
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'gpt-5.4-beta')).toBeDefined();
      expect(h.httpSeam.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test('TRAE_API_ENDPOINTS 提供第二个候选端点 → 首个 fail 后级联到第二个', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      process.env.TRAE_API_ENDPOINTS = 'https://relay.example.dev/v1, https://second.example/v1';
      h.httpSeam.routes.push({ match: /relay\.example\.dev\/v1\/models/, response: htmlResponse() });
      h.httpSeam.routes.push({
        match: /second\.example\/v1\/models/,
        response: jsonResponse({ data: [{ id: 'gpt-5.2', is_default: true }] }),
      });
      const models = await h.adapter.listModels();
      expect(h.httpSeam.calls.some((u) => u.startsWith('https://relay.example.dev/v1/models'))).toBe(
        true
      );
      expect(h.httpSeam.calls.some((u) => u.startsWith('https://second.example/v1/models'))).toBe(true);
      expect(models.find((m) => m.id === 'gpt-5.2').discoverySource).toBe('remote');
    } finally {
      delete process.env.TRAE_API_ENDPOINTS;
      h.cleanup();
    }
  });

  test('listModels 命中缓存：第二次不再发 HTTP', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push(...routeModelsOnly({ data: [{ id: 'gpt-5.2', is_default: true }] }));
      const first = await h.adapter.listModels();
      const callsAfterFirst = h.httpSeam.calls.length;
      const second = await h.adapter.listModels();
      expect(second).toEqual(first);
      expect(h.httpSeam.calls.length).toBe(callsAfterFirst);
    } finally {
      h.cleanup();
    }
  });
});

// ── detect / getStatus ladder ───────────────────────────────────────────────

describe('traeAdapter detect / getStatus (offline harness)', () => {
  test('什么都没装 → detect false，statusLevel=missing', () => {
    const h = loadTraeAdapter({});
    try {
      expect(h.adapter.detect()).toBe(false);
      const status = h.adapter.getStatus();
      expect(status).toMatchObject({
        name: 'Trae IDE',
        type: 'trae',
        available: false,
        statusLevel: 'missing',
        detail: '未检测到 Trae 安装',
        installDetected: false,
        officialArtifactsDetected: false,
        credentialMode: 'none',
        sessionVerified: false,
        tokenPath: '',
        tokenSource: '',
        hasCookie: false,
        cookiesExpireAt: null,
        endpoints: [],
      });
      // the harness always resolves an official credential (default: nothing found)
      expect(status.officialArtifacts).toMatchObject({
        detected: false,
        sources: [],
        credentialMode: 'none',
        regionHint: null,
        authBlobAnalysis: null,
      });
      expect(status.sdk.mode).toBe('auto');
      expect(typeof status.sdk.available).toBe('boolean');
      expect(status.officialModels.hit).toBe(false);
      expect(typeof status.refreshModels).toBe('function');
    } finally {
      h.cleanup();
    }
  });

  test('装了 IDE 但没登录 → statusLevel=installed', () => {
    const h = loadTraeAdapter({ installed: true });
    try {
      expect(h.adapter.detect()).toBe(false);
      const status = h.adapter.getStatus();
      expect(status.statusLevel).toBe('installed');
      expect(status.detail).toBe('Trae 已安装，未检测到登录态 — 请先登录 Trae IDE');
      // installDetected comes from the disk scan (TRAE_STORAGE_PATHS), which the
      // harness does not populate on every platform — the ladder's own verdict is
      // what matters here.
      expect(typeof status.installDetected).toBe('boolean');
      expect(status.available).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('storage.json 里的原生登录 token → available=true，statusLevel=pending', () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      expect(h.adapter.detect()).toBe(true);
      const status = h.adapter.getStatus();
      expect(status.available).toBe(true);
      expect(status.statusLevel).toBe('pending');
      expect(status.detail).toContain('Token 检测到，待验证');
      expect(status.tokenSource).toBe('Trae');
      expect(status.tokenPath).toContain('storage.json');
      expect(status.sessionVerified).toBe(false);
      // the token endpoint surfaces as an untested probe candidate
      expect(status.endpoints).toEqual([
        { endpoint: 'https://relay.example.dev/v1', status: 'untested' },
      ]);
    } finally {
      h.cleanup();
    }
  });

  test('TRAE_SDK_MODE=off → getStatus().sdk.mode=off；force → force', () => {
    const h1 = loadTraeAdapter({});
    try {
      process.env.TRAE_SDK_MODE = 'off';
      expect(h1.adapter.getStatus().sdk.mode).toBe('off');
    } finally {
      delete process.env.TRAE_SDK_MODE;
      h1.cleanup();
    }
    const h2 = loadTraeAdapter({});
    try {
      process.env.TRAE_SDK_MODE = 'force';
      expect(h2.adapter.getStatus().sdk.mode).toBe('force');
    } finally {
      delete process.env.TRAE_SDK_MODE;
      h2.cleanup();
    }
  });

  test('TRAE_API_ENDPOINTS 的 env 候选不经原生主机过滤（token/official 提示才过滤）', () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      process.env.TRAE_API_ENDPOINTS = 'https://api-us-east.trae.ai, https://relay.example.dev/v1';
      const endpoints = h.adapter.getStatus().endpoints.map((e) => e.endpoint);
      expect(endpoints).toEqual(['https://api-us-east.trae.ai/v1', 'https://relay.example.dev/v1']);
    } finally {
      delete process.env.TRAE_API_ENDPOINTS;
      h.cleanup();
    }
  });

  test('detectAsync: 官方明文凭据 → available=true、credentialMode=plaintext、tokenSource=official-trae', async () => {
    const h = loadTraeAdapter({
      installed: false,
      officialCredential: {
        officialArtifactsDetected: true,
        credentialMode: 'plaintext',
        sourcePaths: ['C:\\fake\\Trae\\state.vscdb'],
        token: 'officialPlainToken' + '9'.repeat(24),
        refreshToken: null,
        endpoint: 'https://api-cn.trae.ai/v1',
        endpointHints: ['https://relay.example.dev/v1'],
        regionHint: 'cn',
        authBlobAnalysis: { schemeHint: 'dpapi' },
        bridgeStale: false,
      },
    });
    try {
      await expect(h.adapter.detectAsync(true)).resolves.toBe(true);
      const status = h.adapter.getStatus();
      expect(status.available).toBe(true);
      expect(status.credentialMode).toBe('plaintext');
      expect(status.tokenSource).toBe('official-trae');
      expect(status.tokenPath).toBe('C:\\fake\\Trae\\state.vscdb');
      expect(status.statusLevel).toBe('pending');
      expect(status.officialArtifacts).toMatchObject({
        detected: true,
        credentialMode: 'plaintext',
        regionHint: 'cn',
      });
      expect(status.officialArtifacts.authBlobAnalysis.schemeHint).toBe('dpapi');
      // region cn → the native CN endpoint is offered for the CW channel
      expect(status.endpoints.map((e) => e.endpoint)).toEqual(['https://relay.example.dev/v1']);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: 官方 session 验证成功 → statusLevel=verified', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.official.verifyTraeOfficialSession.mockResolvedValue({
        sessionVerified: true,
        verifiedEndpoint: 'https://relay.example.dev/v1',
      });
      await h.adapter.detectAsync(true);
      const status = h.adapter.getStatus();
      expect(status.sessionVerified).toBe(true);
      expect(status.statusLevel).toBe('verified');
      expect(status.detail).toContain('Token 有效，已验证');
      expect(status.endpoints).toEqual([
        { endpoint: 'https://relay.example.dev/v1', status: 'ok' },
      ]);
      expect(status.officialModels.hit).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: 探活成功（/models 返回 JSON）→ sessionVerified=true', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      h.httpSeam.routes.push(...routeModelsOnly({ data: [{ id: 'gpt-5.2' }] }));
      await h.adapter.detectAsync(true);
      expect(h.adapter.getStatus().sessionVerified).toBe(true);
      expect(h.adapter.getStatus().statusLevel).toBe('verified');
    } finally {
      h.cleanup();
    }
  });
});

// ── getRelayProfile ─────────────────────────────────────────────────────────

describe('traeAdapter getRelayProfile (offline harness)', () => {
  test('无 token → 抛「Trae token not found」', async () => {
    const h = loadTraeAdapter({ installed: true });
    try {
      await expect(h.adapter.getRelayProfile()).rejects.toThrow(
        'Trae token not found. Please login in Trae IDE first.'
      );
    } finally {
      h.cleanup();
    }
  });

  test('过期 token 在 allowExpired:false 下就被淘汰 → 同样抛「token not found」', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true, expiresAt: PAST() });
    try {
      await expect(h.adapter.getRelayProfile()).rejects.toThrow(
        'Trae token not found. Please login in Trae IDE first.'
      );
    } finally {
      h.cleanup();
    }
  });

  test('有 token → 完整 relay profile，端点经 toRelayEndpointBase 归一', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      const profile = await h.adapter.getRelayProfile();
      expect(profile.id).toBe('trae-auto');
      expect(profile.name).toBe('Trae Auto');
      expect(profile.endpoint).toBe('https://relay.example.dev/v1');
      expect(profile.key).toBe(JWT_TOKEN);
      expect(profile.models).toContain('gpt-5.4-beta');
      expect(profile.defaultModel).toBe('gpt-5.4-beta');
      expect(profile.modelMap['gpt-5.4-beta']).toBe('gpt-5.4-beta');
      expect(profile.source).toBe('Trae');
      expect(profile.path).toContain('storage.json');
      expect(profile.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    } finally {
      h.cleanup();
    }
  });

  test('options.endpoint 覆盖 token 端点（/chat/completions 尾巴被剥掉）', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      const profile = await h.adapter.getRelayProfile({
        id: 'my-relay',
        name: 'My Relay',
        endpoint: 'https://custom.example/v1/chat/completions',
        defaultModel: 'gpt-5.2',
      });
      expect(profile.id).toBe('my-relay');
      expect(profile.name).toBe('My Relay');
      expect(profile.endpoint).toBe('https://custom.example/v1');
      expect(profile.defaultModel).toBe('gpt-5.2');
      expect(profile.key).toBe(JWT_TOKEN);
    } finally {
      h.cleanup();
    }
  });

  test('空白 id/name/key 回落默认值；显式 key 被尊重', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      const profile = await h.adapter.getRelayProfile({ id: '   ', name: '', key: 'sk-override' });
      expect(profile.id).toBe('trae-auto');
      expect(profile.name).toBe('Trae Auto');
      expect(profile.key).toBe('sk-override');
    } finally {
      h.cleanup();
    }
  });
});

// ── refreshCredential ───────────────────────────────────────────────────────

describe('traeAdapter refreshCredential (offline harness)', () => {
  test('无 token → null（不抛）', async () => {
    const h = loadTraeAdapter({ installed: true });
    try {
      await expect(h.adapter.refreshCredential()).resolves.toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test('有 token 但无 refreshToken → null', async () => {
    const h = loadTraeAdapter({ token: JWT_TOKEN, installed: true });
    try {
      await h.adapter.detectAsync(true);
      await expect(h.adapter.refreshCredential()).resolves.toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

// ── Nirvana session cookies ─────────────────────────────────────────────────

describe('traeAdapter Nirvana cache accounts (offline harness)', () => {
  test('未过期的 session_cookies → hasCookie=true，tokenSource=nirvana-cache', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-trae-nirvana-'));
    const cachePath = path.join(dir, 'trae_local_cache.json');
    const cookiesExpireAt = FUTURE();
    process.env.NIRVANA_TRAE_CACHE = cachePath;
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        'user@example.com': {
          email: 'user@example.com',
          access_token: 'nirvanaToken' + '7'.repeat(24),
          session_cookies: 'session=abc; csrf=def',
          cookies_expire_at: cookiesExpireAt,
          token_expire_at: FUTURE(),
          api_base: 'https://relay.example.dev/v1',
          trae_user_id: 'u-1',
          region: 'cn',
        },
      }),
      'utf8'
    );
    const h = loadTraeAdapter({ installed: true });
    try {
      const status = h.adapter.getStatus();
      expect(status.hasCookie).toBe(true);
      expect(status.cookiesExpireAt).toBe(cookiesExpireAt);
      expect(status.tokenSource).toBe('nirvana-cache');
      expect(status.credentialMode).toBe('cookie');
    } finally {
      h.cleanup();
      delete process.env.NIRVANA_TRAE_CACHE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cookie 已过期 → 整条账号被忽略（hasCookie=false，无 token）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-trae-nirvana-'));
    const cachePath = path.join(dir, 'trae_local_cache.json');
    process.env.NIRVANA_TRAE_CACHE = cachePath;
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        'user@example.com': {
          email: 'user@example.com',
          access_token: 'nirvanaToken' + '7'.repeat(24),
          session_cookies: 'session=abc',
          cookies_expire_at: PAST(),
        },
      }),
      'utf8'
    );
    const h = loadTraeAdapter({ installed: true });
    try {
      const status = h.adapter.getStatus();
      expect(status.hasCookie).toBe(false);
      expect(status.cookiesExpireAt).toBeNull();
      expect(status.tokenSource).toBe('');
    } finally {
      h.cleanup();
      delete process.env.NIRVANA_TRAE_CACHE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cache 文件损坏 → 不抛，退回「无 token」', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-trae-nirvana-'));
    const cachePath = path.join(dir, 'trae_local_cache.json');
    process.env.NIRVANA_TRAE_CACHE = cachePath;
    fs.writeFileSync(cachePath, '{ not json', 'utf8');
    const h = loadTraeAdapter({ installed: true });
    try {
      const status = h.adapter.getStatus();
      expect(status.statusLevel).toBe('installed');
      expect(status.hasCookie).toBe(false);
    } finally {
      h.cleanup();
      delete process.env.NIRVANA_TRAE_CACHE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── generate failure fast-paths (no channel reached) ────────────────────────

describe('traeAdapter generate early failures (offline harness)', () => {
  test('无 token → buildFailure，零 HTTP', async () => {
    const h = loadTraeAdapter({ installed: true });
    try {
      const res = await h.adapter.generate('hi', { model: 'gpt-4o' });
      expect(res.success).toBe(false);
      expect(res.error).toBe('Trae token not found');
      expect(res.adapter).toBe('trae');
      expect(res.attempts).toEqual([{ provider: 'Trae', success: false, error: 'No token' }]);
      expect(h.httpSeam.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });

  test('token 过期且无 refreshToken → 报 token expired，不进入任何通道', async () => {
    const h = loadTraeAdapter({ token: PLAIN_TOKEN, installed: true, expiresAt: PAST() });
    try {
      const res = await h.adapter.generate('hi', { model: 'gpt-4o' });
      expect(res.success).toBe(false);
      expect(res.errorType).toBe('auth');
      expect(res.error).toContain('Trae token expired, refresh failed');
      expect(h.httpSeam.calls).toHaveLength(0);
    } finally {
      h.cleanup();
    }
  });
});
