'use strict';

/**
 * kiroAdapter.coverage.test.js — locks the kiroAdapter surfaces the pre-existing
 * suites (tokenPaths / proxyModels / autoLogin / refreshFallback /
 * staleProfileArn / tokenLifecycle) do not reach:
 *
 *   1. `_shouldWarmToken` — the pure proactive-warming gate, every branch;
 *   2. `detect` / `detectAsync` — KIRO_PROXY_URL fast path, disk-token path,
 *      proxy health probe (ok / error / unreachable → local fallback);
 *   3. `listModels` — proxy /v1/models mapping, ListAvailableModels pagination,
 *      region-from-ARN endpoint selection (incl. the CN .com.cn suffix),
 *      403 omit-profileArn retry, baseline fallback, Claude injection + dedupe;
 *   4. `getStatus` / `manualRefresh` / `forceRefresh` / `_flushPendingPersist`.
 *
 * Fully offline through the shared `_kiroGenHarness` loader: os.homedir() is a
 * throwaway mkdtemp dir, `_proxyTunnel.requestJson` is a jest.fn whose
 * implementation each test rewrites (zero real network, zero real credentials).
 * KIRO_JITTER=false pins the anti-fingerprint sleep off so the suite is fast and
 * deterministic. Who changes the endpoint derivation, the model-mapping shape,
 * or the warming gate goes red first — those decide which AWS host Kiro talks to.
 */
const fs = require('fs');
const path = require('path');
const { loadKiroAdapter } = require('../../../gateway/_kiroGenHarness');

const TOKEN_FILE = 'kiro-auth-token.json';
// Deterministic + fast: no anti-fingerprint timing jitter, and no Claude-model
// injection (the default is ON) so exact-shape assertions are possible. Tests
// that care about injection opt back in explicitly.
const BASE_ENV = { KIRO_JITTER: 'false', KIRO_INJECT_CLAUDE_MODELS: '0' };

/** Write a kiro-auth-token.json into the pinned throwaway home. */
function writeTokenFile(tempHome, token) {
  const dir = path.join(tempHome, '.aws', 'sso', 'cache');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, TOKEN_FILE), JSON.stringify(token, null, 2), 'utf8');
}

/**
 * Write Kiro's profile.json into EVERY candidate root for the current platform
 * (the adapter scans several), so the fixture lands wherever it is read.
 */
function writeKiroProfile(tempHome, arn) {
  const roots = [
    // win32: %APPDATA% and the os.homedir() fallback
    path.join(tempHome, 'Roaming'),
    path.join(tempHome, 'AppData', 'Roaming'),
    path.join(tempHome, 'Local'),
    // darwin
    path.join(tempHome, 'Library', 'Application Support'),
    // linux
    path.join(tempHome, '.config'),
  ];
  for (const root of roots) {
    const p = path.join(root, 'Kiro', 'User', 'globalStorage', 'kiro.kiroagent', 'profile.json');
    try {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify({ arn }, null, 2), 'utf8');
    } catch {
      /* best effort */
    }
  }
}

function baseToken(overrides = {}) {
  return {
    accessToken: 'a'.repeat(232),
    refreshToken: 'r'.repeat(64),
    authMethod: 'IdC',
    provider: 'Internal',
    region: 'us-east-1',
    profileArn: 'arn:aws:codewhisperer:us-east-1:699475941385:profile/ABCDEFGH',
    clientIdHash: 'e909a0580879b06ece1202964fbe9dda95ea4ce3',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

// ── pure warming gate ───────────────────────────────────────────────────────

describe('kiroAdapter _shouldWarmToken (pure gate)', () => {
  const NOW = 1_700_000_000_000;
  // expiresAt inside the 5-minute pre-refresh buffer
  const nearExpiry = { refreshToken: 'r', expiresAt: new Date(NOW + 60_000).toISOString() };
  const farExpiry = { refreshToken: 'r', expiresAt: new Date(NOW + 3_600_000).toISOString() };
  const base = {
    channelActive: true,
    recentlyActive: true,
    refreshing: false,
    backoffUntil: 0,
    now: NOW,
  };

  test('活跃通道 + 临近过期 → true', () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      expect(h.adapter._shouldWarmToken(nearExpiry, base)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('四个上下文否决条件各自独立生效', () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      const a = h.adapter._shouldWarmToken;
      expect(a(nearExpiry, { ...base, channelActive: false })).toBe(false);
      expect(a(nearExpiry, { ...base, recentlyActive: false })).toBe(false);
      expect(a(nearExpiry, { ...base, refreshing: true })).toBe(false);
      expect(a(nearExpiry, { ...base, backoffUntil: NOW + 60_000 })).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('token 侧否决：空 token / 无 refreshToken / 无 expiresAt / 距过期尚远', () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      const a = h.adapter._shouldWarmToken;
      expect(a(null, base)).toBe(false);
      expect(a(undefined, base)).toBe(false);
      expect(a({ expiresAt: nearExpiry.expiresAt }, base)).toBe(false);
      expect(a({ refreshToken: 'r' }, base)).toBe(false);
      expect(a(farExpiry, base)).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('默认参数（缺省 ctx/tok）不抛', () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      expect(h.adapter._shouldWarmToken()).toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

// ── detect / detectAsync / getStatus ────────────────────────────────────────

describe('kiroAdapter detect / detectAsync (offline)', () => {
  test('KIRO_PROXY_URL 已配置 → detect 乐观可用，无需本地 token', () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test/' } });
    try {
      expect(h.adapter.detect()).toBe(true);
      const status = h.adapter.getStatus();
      expect(status.available).toBe(true);
      expect(status.proxyUrl).toBe('https://kiro-proxy.test');
      expect(status.detail).toContain('Proxy: https://kiro-proxy.test');
    } finally {
      h.cleanup();
    }
  });

  test('无 token 无 proxy → detect false，status detail 指向登录', () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      expect(h.adapter.detect()).toBe(false);
      const status = h.adapter.getStatus();
      expect(status.type).toBe('kiro');
      expect(status.available).toBe(false);
      expect(status.detail).toBe('未检测到 Kiro token — 请先登录 Kiro IDE 或设置 KIRO_PROXY_URL');
      expect(status.proxyUrl).toBeNull();
      expect(status.tokenExpiresAt).toBeNull();
      expect(status.tokenNearExpiry).toBeNull();
      expect(status.lastWarmAt).toBeNull();
      expect(typeof status.refreshModels).toBe('function');
    } finally {
      h.cleanup();
    }
  });

  test('磁盘 token 有效 → detect true，status 暴露过期时间与临近标记', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      expect(h.adapter.detect()).toBe(true);
      // no token has been acquired yet → the health hints are null
      expect(h.adapter.getStatus().tokenExpiresAt).toBeNull();
      expect(h.adapter.getStatus().tokenNearExpiry).toBeNull();
      // acquire it (forceRefresh → getAccessToken → assignCachedToken)
      const refreshed = await h.adapter.forceRefresh();
      expect(refreshed.success).toBe(true);
      const status = h.adapter.getStatus();
      expect(status.available).toBe(true);
      expect(status.detail).toContain('Token 有效');
      // harness pins collectProxyCandidates → [] so the "no overseas route" caveat shows
      expect(status.detail).toContain('无代理');
      expect(status.tokenExpiresAt).toBe(refreshed.tokenData.expiresAt);
      // the harness fixture token expires in 4 min — inside the 5-min pre-refresh buffer
      expect(status.tokenNearExpiry).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('磁盘 token 已过期（有 refreshToken）→ detectAsync 仍标可用', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      writeTokenFile(
        h.tempHome,
        baseToken({ expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      );
      await expect(h.adapter.detectAsync()).resolves.toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('磁盘 token 已过期且无 refreshToken → detectAsync false', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      writeTokenFile(
        h.tempHome,
        baseToken({
          refreshToken: null,
          expiresAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        })
      );
      await expect(h.adapter.detectAsync()).resolves.toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: proxy /health 200 且 status!=error → true', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' },
      defaultRequest: { status: 200, data: { status: 'ok' } },
    });
    try {
      await expect(h.adapter.detectAsync()).resolves.toBe(true);
      expect(h.requestJson.mock.calls).toHaveLength(1);
      expect(h.requestJson.mock.calls[0][0]).toBe('https://kiro-proxy.test/health');
      expect(h.requestJson.mock.calls[0][1].timeout).toBe(8000);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: proxy /health 200 但 status=error → false（不信乐观 detect）', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' },
      defaultRequest: { status: 200, data: { status: 'error' } },
    });
    try {
      await expect(h.adapter.detectAsync()).resolves.toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: proxy 不可达（抛错）→ 回落到磁盘 token', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' },
      kiroToken: true,
    });
    try {
      h.requestJson.mockImplementation(async () => {
        throw new Error('ECONNREFUSED');
      });
      await expect(h.adapter.detectAsync()).resolves.toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('detectAsync: proxy 不可达且无磁盘 token → false', async () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' } });
    try {
      h.requestJson.mockImplementation(async () => {
        throw new Error('ECONNREFUSED');
      });
      await expect(h.adapter.detectAsync()).resolves.toBe(false);
    } finally {
      h.cleanup();
    }
  });
});

// ── listModels ──────────────────────────────────────────────────────────────

describe('kiroAdapter listModels (offline)', () => {
  test('proxy /v1/models: data[] 映射为 discoverySource=proxy 且默认项被标出', async () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' } });
    try {
      h.requestJson.mockImplementation(async (url) => {
        expect(url).toBe('https://kiro-proxy.test/v1/models');
        return {
          status: 200,
          data: {
            data: [
              { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', description: 'fast' },
              { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', is_default: true },
            ],
          },
        };
      });
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'claude-sonnet-4-5')).toMatchObject({
        name: 'Claude Sonnet 4.5',
        provider: 'kiro',
        description: 'fast',
        isDefault: false,
        discoverySource: 'proxy',
      });
      expect(models.find((m) => m.id === 'claude-opus-4-8')).toMatchObject({
        name: 'Claude Opus 4.8',
        isDefault: true,
        discoverySource: 'proxy',
      });
    } finally {
      h.cleanup();
    }
  });

  test('proxy 返回 models[]（非 data[]）时同样映射', async () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' } });
    try {
      h.requestJson.mockImplementation(async () => ({
        status: 200,
        data: { models: [{ id: 'x1', name: 'X One', is_default: true }] },
      }));
      const models = await h.adapter.listModels();
      expect(models.find((m) => m.id === 'x1')).toMatchObject({
        name: 'X One',
        isDefault: true,
        discoverySource: 'proxy',
      });
    } finally {
      h.cleanup();
    }
  });

  test('proxy 非 200 → 转 ListAvailableModels，成功则标 discoverySource=proxy', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' },
      kiroToken: true,
    });
    try {
      const seen = [];
      h.requestJson.mockImplementation(async (url) => {
        seen.push(url);
        if (url.endsWith('/v1/models')) return { status: 503, data: null };
        if (url.includes('/ListAvailableModels')) {
          return { status: 200, data: { models: [{ modelId: 'm1', modelName: 'Model One' }] } };
        }
        return { status: 500, data: {} };
      });
      const models = await h.adapter.listModels();
      expect(seen[0]).toBe('https://kiro-proxy.test/v1/models');
      expect(seen[1]).toContain('https://q.us-east-1.amazonaws.com/ListAvailableModels');
      expect(models).toEqual([
        {
          id: 'm1',
          name: 'Model One',
          provider: 'kiro',
          description: '',
          isDefault: false,
          discoverySource: 'proxy',
        },
      ]);
    } finally {
      h.cleanup();
    }
  });

  test('proxy 列表为空 → 继续走 ListAvailableModels（不误判为成功）', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' },
      kiroToken: true,
    });
    try {
      const seen = [];
      h.requestJson.mockImplementation(async (url) => {
        seen.push(url);
        if (url.endsWith('/v1/models')) return { status: 200, data: { data: [] } };
        return { status: 200, data: { models: [{ modelId: 'm2', modelName: 'Two' }] } };
      });
      const models = await h.adapter.listModels();
      expect(seen).toHaveLength(2);
      expect(models[0].id).toBe('m2');
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: nextToken 分页被循环取尽，defaultModel 只取首个', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      let call = 0;
      h.requestJson.mockImplementation(async (url) => {
        expect(url).toContain('/ListAvailableModels');
        call += 1;
        if (call === 1) {
          expect(url).not.toContain('nextToken=');
          return {
            status: 200,
            data: {
              models: [{ modelId: 'page-a', modelName: 'A' }],
              defaultModel: { modelId: 'page-a' },
              nextToken: 'TOKEN-2',
            },
          };
        }
        expect(url).toContain('nextToken=TOKEN-2');
        return { status: 200, data: { models: [{ modelId: 'page-b', modelName: 'B' }], nextToken: '' } };
      });
      const models = await h.adapter.listModels();
      expect(call).toBe(2);
      expect(models.map((m) => m.id)).toEqual(['page-a', 'page-b']);
      expect(models.map((m) => m.isDefault)).toEqual([true, false]);
      expect(models.every((m) => m.discoverySource === 'remote')).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: profileArn 的区域决定端点（eu-west-1）', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      writeTokenFile(h.tempHome, baseToken({ profileArn: 'arn:aws:codewhisperer:eu-west-1:1:profile/Z' }));
      h.requestJson.mockImplementation(async (url) => {
        expect(url.startsWith('https://q.eu-west-1.amazonaws.com/ListAvailableModels')).toBe(true);
        expect(url).toContain('profileArn=arn%3Aaws%3Acodewhisperer%3Aeu-west-1%3A1%3Aprofile%2FZ');
        expect(url).toContain('origin=AI_EDITOR');
        return { status: 200, data: { models: [{ modelId: 'eu1', modelName: 'EU' }] } };
      });
      const models = await h.adapter.listModels();
      expect(models[0].id).toBe('eu1');
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: cn-north-1 ARN 走 .amazonaws.com.cn 端点', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      writeTokenFile(h.tempHome, baseToken({ profileArn: 'arn:aws:codewhisperer:cn-north-1:1:profile/C' }));
      h.requestJson.mockImplementation(async (url) => {
        expect(url.startsWith('https://q.cn-north-1.amazonaws.com.cn/ListAvailableModels')).toBe(true);
        return { status: 200, data: { models: [{ modelId: 'cn1', modelName: 'CN' }] } };
      });
      const models = await h.adapter.listModels();
      expect(models[0].id).toBe('cn1');
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: 无 profileArn → 回落 DEFAULT_REGION 且不带 profileArn 参数', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      writeTokenFile(h.tempHome, baseToken({ profileArn: null }));
      h.requestJson.mockImplementation(async (url) => {
        expect(url.startsWith('https://q.us-east-1.amazonaws.com/ListAvailableModels')).toBe(true);
        expect(url).not.toContain('profileArn');
        return { status: 200, data: { models: [{ modelId: 'd1', modelName: 'D' }] } };
      });
      const models = await h.adapter.listModels();
      expect(models[0].id).toBe('d1');
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: 403 + profileArn 来自 profile.json 缓存 → 去掉 profileArn 重试', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      writeKiroProfile(h.tempHome, 'arn:aws:codewhisperer:us-east-1:1:profile/STALE');
      writeTokenFile(h.tempHome, baseToken({ profileArn: null }));

      const seen = [];
      h.requestJson.mockImplementation(async (url) => {
        seen.push(url);
        if (url.includes('profileArn=')) {
          return { status: 403, data: { message: 'AccessDeniedException' } };
        }
        return { status: 200, data: { models: [{ modelId: 'noarn', modelName: 'NoArn' }] } };
      });
      const models = await h.adapter.listModels();
      expect(seen).toHaveLength(2);
      expect(seen[0]).toContain('profileArn=');
      expect(seen[1]).not.toContain('profileArn=');
      expect(models[0].id).toBe('noarn');
    } finally {
      h.cleanup();
    }
  });

  test('ListAvailableModels: 401 非 403 → 不重试，回落基线模型并标注需代理', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      h.requestJson.mockImplementation(async () => ({ status: 401, data: {} }));
      const models = await h.adapter.listModels();
      expect(models.length).toBeGreaterThan(0);
      expect(models.every((m) => m.discoverySource === 'baseline')).toBe(true);
      expect(models.every((m) => m._reachable === false)).toBe(true);
      expect(models.filter((m) => m.isDefault)).toHaveLength(1);
      expect(models[0].provider).toBe('kiro');
      expect(models[0].description).toContain('需代理/VPN');
    } finally {
      h.cleanup();
    }
  });

  test('远端模型 + KIRO_INJECT_CLAUDE_MODELS=1 → 注入基线 Claude 并按归一化 id 去重', async () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_INJECT_CLAUDE_MODELS: '1' }, kiroToken: true });
    try {
      h.requestJson.mockImplementation(async () => ({
        status: 200,
        data: {
          models: [
            { modelId: 'claude-sonnet-4.6', modelName: 'Sonnet 4.6' },
            // dot variant of the same model — must be deduped away
            { modelId: 'claude.sonnet.4.6', modelName: 'Sonnet 4.6 dup' },
          ],
        },
      }));
      const models = await h.adapter.listModels();
      const ids = models.map((m) => m.id);
      // the dot/dash duplicate is dropped; the dash spelling (first seen) survives
      expect(ids).toContain('claude-sonnet-4.6');
      expect(ids).not.toContain('claude.sonnet.4.6');
      // the injected baseline Claude models are appended (injection explicitly on)
      expect(ids).toContain('claude-opus-4-8');
      expect(models.find((m) => m.id === 'claude-opus-4-8').discoverySource).toBe('injected');
      expect(models.find((m) => m.id === 'claude-opus-4-8').description).toContain('Injected');
      const keys = ids.map((id) => id.toLowerCase().replace(/[.-]/g, ''));
      expect(new Set(keys).size).toBe(keys.length);
    } finally {
      h.cleanup();
    }
  });

  test('远端模型 + KIRO_INJECT_CLAUDE_MODELS=0 → 不注入', async () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_INJECT_CLAUDE_MODELS: '0' },
      kiroToken: true,
    });
    try {
      h.requestJson.mockImplementation(async () => ({
        status: 200,
        data: { models: [{ modelId: 'only-one', modelName: 'Only' }] },
      }));
      const models = await h.adapter.listModels();
      expect(models.map((m) => m.id)).toEqual(['only-one']);
    } finally {
      h.cleanup();
    }
  });

  test('listModels 结果被缓存：第二次调用不再打 HTTP', async () => {
    const h = loadKiroAdapter({ env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test' } });
    try {
      h.requestJson.mockImplementation(async () => ({
        status: 200,
        data: { data: [{ id: 'cached-1', name: 'Cached' }] },
      }));
      const first = await h.adapter.listModels();
      const callsAfterFirst = h.requestJson.mock.calls.length;
      const second = await h.adapter.listModels();
      expect(second).toBe(first);
      expect(h.requestJson.mock.calls.length).toBe(callsAfterFirst);
    } finally {
      h.cleanup();
    }
  });

  test('无 token 且 Kiro 未安装 → listModels 抛「请先登录」', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      await expect(h.adapter.listModels()).rejects.toThrow(
        'No Kiro token found. Please login in Kiro IDE first.'
      );
    } finally {
      h.cleanup();
    }
  });
});

// ── CW SDK client construction ──────────────────────────────────────────────

describe('kiroAdapter createSDKClient (offline, fake CW SDK)', () => {
  const TOKEN = {
    accessToken: 'a'.repeat(232),
    refreshToken: 'r'.repeat(64),
    authMethod: 'IdC',
    provider: 'Internal',
    region: 'us-east-1',
    profileArn: 'arn:aws:codewhisperer:us-east-1:699475941385:profile/ABCDEFGH',
    expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  };

  test('构造参数来自 token：region/endpoint/bearer/UA，并注册两条必需 middleware', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, cwWorking: true });
    try {
      const client = await h.adapter.createSDKClient({ ...TOKEN });
      expect(h.cwRecord.ctorOpts).toHaveLength(1);
      expect(h.cwRecord.ctorOpts[0]).toMatchObject({
        region: 'us-east-1',
        endpoint: 'https://q.us-east-1.amazonaws.com',
        token: { token: TOKEN.accessToken },
      });
      expect(typeof h.cwRecord.ctorOpts[0].customUserAgent).toBe('string');
      expect(h.cwRecord.ctorOpts[0].customUserAgent.length).toBeGreaterThan(0);
      // optout + agent-mode + redirect-for-internal (this token is provider=Internal)
      expect(h.cwRecord.middleware).toHaveLength(3);
      expect(client.middlewareStack).toBeTruthy();
    } finally {
      h.cleanup();
    }
  });

  test('profileArn 的区域决定 endpoint（cn-north-1 → .amazonaws.com.cn）', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, cwWorking: true });
    try {
      await h.adapter.createSDKClient({
        ...TOKEN,
        profileArn: 'arn:aws:codewhisperer:cn-north-1:1:profile/C',
      });
      expect(h.cwRecord.ctorOpts[0].region).toBe('cn-north-1');
      expect(h.cwRecord.ctorOpts[0].endpoint).toBe('https://q.cn-north-1.amazonaws.com.cn');
    } finally {
      h.cleanup();
    }
  });

  test('authMethod=external_idp → 追加 TokenType middleware；非 Internal provider → 不追加 redirect', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, cwWorking: true });
    try {
      await h.adapter.createSDKClient({ ...TOKEN, authMethod: 'external_idp', provider: 'External' });
      expect(h.cwRecord.middleware).toHaveLength(3);
    } finally {
      h.cleanup();
    }
    const h2 = loadKiroAdapter({ env: BASE_ENV, cwWorking: true });
    try {
      await h2.adapter.createSDKClient({ ...TOKEN, provider: 'External' });
      expect(h2.cwRecord.middleware).toHaveLength(2);
    } finally {
      h2.cleanup();
    }
  });

  test('换 token 才重建（上一条已覆盖同 token 复用）', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, cwWorking: true });
    try {
      const first = await h.adapter.createSDKClient({ ...TOKEN });
      const second = await h.adapter.createSDKClient({ ...TOKEN });
      expect(second).toBe(first);
      expect(h.cwRecord.ctorOpts).toHaveLength(1);

      const third = await h.adapter.createSDKClient({ ...TOKEN, accessToken: 'b'.repeat(232) });
      expect(third).not.toBe(first);
      expect(h.cwRecord.ctorOpts).toHaveLength(2);
      expect(h.cwRecord.ctorOpts[1].token).toEqual({ token: 'b'.repeat(232) });
    } finally {
      h.cleanup();
    }
  });
});

// ── lifecycle: manualRefresh / forceRefresh / flushPendingPersist ───────────

describe('kiroAdapter lifecycle controls (offline)', () => {
  test('manualRefresh: 清空缓存后 detect 重新探测（磁盘 token 仍在 → 可用）', () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      expect(h.adapter.detect()).toBe(true);
      h.adapter.manualRefresh();
      expect(h.adapter.detect()).toBe(true);
      expect(h.adapter.getStatus().available).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('manualRefresh: 磁盘 token 被删掉后不再报可用', () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      expect(h.adapter.detect()).toBe(true);
      h.adapter.manualRefresh();
      fs.rmSync(path.join(h.tempHome, '.aws', 'sso', 'cache', TOKEN_FILE), { force: true });
      expect(h.adapter.detect(true)).toBe(false);
      expect(h.adapter.getStatus().detail).toContain('未检测到 Kiro token');
    } finally {
      h.cleanup();
    }
  });

  test('forceRefresh: 无任何凭证 → { success:false, error } 且不抛', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      const res = await h.adapter.forceRefresh();
      expect(res.success).toBe(false);
      expect(res.error).toBe('No Kiro token found. Please login in Kiro IDE first.');
      expect(res.tokenData).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test('forceRefresh: 有效磁盘 token → { success:true, tokenData }', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      const res = await h.adapter.forceRefresh();
      expect(res.success).toBe(true);
      expect(res.tokenData.accessToken).toBe('a'.repeat(232));
      expect(res.tokenData.profileArn).toBe(
        'arn:aws:codewhisperer:us-east-1:699475941385:profile/ABCDEFGH'
      );
    } finally {
      h.cleanup();
    }
  });

  test('_flushPendingPersist: 无待持久化记录 → false', async () => {
    const h = loadKiroAdapter({ env: BASE_ENV });
    try {
      await expect(h.adapter._flushPendingPersist()).resolves.toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test('setChannelActive: 幂等，重复设同值不破坏 status 契约', () => {
    const h = loadKiroAdapter({ env: BASE_ENV, kiroToken: true });
    try {
      h.adapter.setChannelActive(false);
      h.adapter.setChannelActive(false);
      h.adapter.setChannelActive(true);
      expect(h.adapter.getStatus().available).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('getStatus: proxyUrl 带尾斜杠时被归一化', () => {
    const h = loadKiroAdapter({
      env: { ...BASE_ENV, KIRO_PROXY_URL: 'https://kiro-proxy.test///' },
    });
    try {
      expect(h.adapter.getStatus().proxyUrl).toBe('https://kiro-proxy.test');
    } finally {
      h.cleanup();
    }
  });
});
