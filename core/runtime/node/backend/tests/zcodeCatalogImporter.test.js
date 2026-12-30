'use strict';

/**
 * Tests for zcodeCatalogImporter (T-026). The mapping helpers are pure — tests
 * feed fixture catalogs and inject fileReader / registrar / registry fakes, so
 * no real fs, pool or .env is touched. The registrar allowKeyless hook is tested
 * against the real registrar module with the same in-memory stubs used by
 * customProviderRegistrar.test.js.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const importer = require('../src/services/zcodeCatalogImporter');

// ── fixture: a miniature zcode-builtin.json exercising every mapping branch ──

function fixtureCatalog() {
  const rule = (templateId, apiType, baseUrl, modelIds, extra = {}) => ({
    templateId,
    templateNameMap: { 'zh-CN': `${templateId}-中文名`, 'en-US': `${templateId}-en` },
    config: {
      access: { type: extra.accessType || 'api-key', apiKeyManagementUrl: 'https://example.com/keys' },
      api: { type: apiType, baseUrl },
      builtinModelIds: modelIds,
      ...(extra.config || {}),
    },
  });
  return {
    schemaVersion: 1,
    revision: 'fixture',
    config: {
      providerConfigRules: {
        templateRules: [
          rule('zai-standard-api', 'openai-chat-completions', 'https://api.z.ai/api/paas/v4/', [
            'GLM-5.3',
            'GLM-5.3-Flash',
          ]),
          rule('moonshot-kimi', 'anthropic-messages', 'https://api.moonshot.cn/anthropic', [
            'kimi-k3',
            'kimi-latest',
          ]),
          rule('xai', 'openai-responses', 'https://api.x.ai/v1', ['grok-4']),
          rule('openai', 'openai-responses', 'https://api.openai.com/v1', ['gpt-5']), // builtin collision
          rule('ghost-plan', 'anthropic-messages', 'https://ghost.example/api', ['m1'], {
            accessType: 'zhipu-account',
          }),
          rule('no-models', 'openai-chat-completions', 'https://nomodel.example/v1', []),
        ],
        providerRules: [
          { providerId: 'account:zai-individual-coding-plan', providerName: 'Z.AI Individual Coding Plan' },
          { providerId: 'account:zai-team-coding-plan', providerName: 'Z.AI Team Coding Plan' },
          { providerId: 'account:bigmodel-individual', providerName: 'BigModel Individual' },
          { providerId: 'account:bigmodel-team', providerName: 'BigModel Team' },
          { providerId: 'account:minimax-plan', providerName: 'MiniMax Plan' },
        ],
      },
    },
  };
}

const FIXTURE_BUILTIN_KEYS = new Set(['openai', 'anthropic', 'deepseek', 'qwen']);

function makeRegistry(existing = []) {
  const store = existing.map((e) => ({ ...e }));
  return {
    BUILTIN_POOL_KEYS: FIXTURE_BUILTIN_KEYS,
    getProvider: (k) => store.find((p) => p.poolKey === k) || null,
    saveProvider: (cfg) => {
      const idx = store.findIndex((p) => p.poolKey === cfg.poolKey);
      if (idx >= 0) store[idx] = cfg;
      else store.push(cfg);
      return cfg;
    },
    _store: store,
  };
}

function makeRegistrar() {
  const calls = [];
  return {
    calls,
    registerCustomProvider: (input) => {
      calls.push(input);
      const models = [input.defaultModel, ...(input.extraModels || [])];
      return {
        poolKey: input.poolKey,
        displayName: input.displayName,
        endpoint: input.endpoint,
        defaultModel: input.defaultModel,
        models,
        keyCount: 0,
        service: input.service,
      };
    },
  };
}

// ── mapZcodeCatalog (pure mapping) ───────────────────────────────────────────

describe('mapZcodeCatalog', () => {
  const mapped = importer.mapZcodeCatalog(fixtureCatalog(), { builtinPoolKeys: FIXTURE_BUILTIN_KEYS });

  test('maps the three api.type classes onto pool services', () => {
    const byKey = Object.fromEntries(mapped.providers.map((p) => [p.poolKey, p]));
    expect(byKey['zai-standard-api'].service).toBe('openai');
    expect(byKey['moonshot-kimi'].service).toBe('anthropic');
    expect(byKey.xai.service).toBe('openai');
    expect(byKey.xai.responsesWire).toBe(true);
    expect(byKey['zai-standard-api'].responsesWire).toBeUndefined();
    expect(byKey['moonshot-kimi'].responsesWire).toBeUndefined();
  });

  test('field mapping: zh-CN name, trailing slash stripped, first model is default', () => {
    const zai = mapped.providers.find((p) => p.poolKey === 'zai-standard-api');
    expect(zai.displayName).toBe('zai-standard-api-中文名');
    expect(zai.endpoint).toBe('https://api.z.ai/api/paas/v4');
    expect(zai.defaultModel).toBe('GLM-5.3');
    expect(zai.extraModels).toEqual(['GLM-5.3-Flash']);
    expect(zai.models).toEqual(['GLM-5.3', 'GLM-5.3-Flash']);
  });

  test('account-plan providerRules are only counted, never mapped', () => {
    expect(mapped.counts.providerRulesSkipped).toBe(5);
    const poolKeys = mapped.providers.map((p) => p.poolKey);
    for (const p of mapped.providers) {
      expect(p.poolKey).not.toMatch(/^account:/);
    }
    expect(poolKeys).toHaveLength(3);
  });

  test('builtin-collision poolKeys are skipped with a reason, not renamed', () => {
    expect(mapped.counts.skippedBuiltin).toBe(1);
    expect(mapped.skipped).toContainEqual({ templateId: 'openai', reason: 'builtin-collision' });
    expect(mapped.providers.map((p) => p.poolKey)).not.toContain('openai');
  });

  test('schema-drift templateRules (account access, no models) are skipped with reasons', () => {
    expect(mapped.counts.skippedOther).toBe(2);
    expect(mapped.skipped).toContainEqual({ templateId: 'ghost-plan', reason: 'account-plan' });
    expect(mapped.skipped).toContainEqual({ templateId: 'no-models', reason: 'no-models' });
  });

  test('counting adds up: mapped + skippedBuiltin + skippedOther == templateRules', () => {
    expect(mapped.counts.templateRules).toBe(6);
    expect(
      mapped.counts.mapped + mapped.counts.skippedBuiltin + mapped.counts.skippedOther
    ).toBe(mapped.counts.templateRules);
  });

  test('missing templateRules throws a descriptive schema error', () => {
    expect(() =>
      importer.mapZcodeCatalog({ config: {} }, { builtinPoolKeys: FIXTURE_BUILTIN_KEYS })
    ).toThrow(/providerConfigRules\.templateRules/);
  });
});

// ── buildRegistrationInput (pure merge) ──────────────────────────────────────

describe('buildRegistrationInput', () => {
  const mapped = importer.mapZcodeCatalog(fixtureCatalog(), { builtinPoolKeys: FIXTURE_BUILTIN_KEYS });
  const zai = mapped.providers.find((p) => p.poolKey === 'zai-standard-api');
  const kimi = mapped.providers.find((p) => p.poolKey === 'moonshot-kimi');

  test('new provider: catalog first model becomes default, keyless input', () => {
    const input = importer.buildRegistrationInput(zai, null);
    expect(input.defaultModel).toBe('GLM-5.3');
    expect(input.extraModels).toEqual(['GLM-5.3-Flash']);
    expect(input.keyInput).toBe('');
    expect(input.allowKeyless).toBe(true);
    expect(input.service).toBe('openai');
    expect(input.endpoint).toBe('https://api.z.ai/api/paas/v4');
  });

  test('existing provider: defaultModel untouched, models are the union', () => {
    const existing = {
      name: '自定义 Z.ai',
      poolKey: 'zai-standard-api',
      defaultModel: 'GLM-4.6',
      models: ['GLM-4.6', 'GLM-4.5', 'my-custom-model'],
    };
    const input = importer.buildRegistrationInput(zai, existing);
    expect(input.defaultModel).toBe('GLM-4.6'); // catalog default NOT applied
    expect(input.displayName).toBe('自定义 Z.ai'); // existing name wins
    // existing models first (order stable), catalog extras appended, deduped
    expect(input.extraModels).toEqual([
      'GLM-4.5',
      'my-custom-model',
      'GLM-5.3',
      'GLM-5.3-Flash',
    ]);
    expect(input.keyInput).toBe(''); // keys never rewritten
  });

  test('existing models with object entries ({id}) are unioned by id', () => {
    const existing = {
      poolKey: 'moonshot-kimi',
      defaultModel: 'kimi-k3',
      models: [{ id: 'kimi-k3', contextWindow: 256000 }, 'kimi-latest'],
    };
    const input = importer.buildRegistrationInput(kimi, existing);
    expect(input.defaultModel).toBe('kimi-k3');
    expect(input.extraModels).toEqual(['kimi-latest']);
  });
});

// ── runZcodeCatalogImport (IO flow, everything injected) ─────────────────────

describe('runZcodeCatalogImport', () => {
  const catalogText = JSON.stringify(fixtureCatalog());

  test('dry-run lists providers without calling the registrar', () => {
    const registrar = makeRegistrar();
    const summary = importer.runZcodeCatalogImport({
      fileReader: () => catalogText,
      registrar,
      registry: makeRegistry(),
      builtinPoolKeys: FIXTURE_BUILTIN_KEYS,
      dryRun: true,
    });
    expect(registrar.calls).toHaveLength(0); // not persisted
    expect(summary.dryRun).toBe(true);
    expect(summary.providers).toHaveLength(3);
    expect(summary.providers.every((p) => p.status === 'would-register')).toBe(true);
    expect(summary.providers.find((p) => p.poolKey === 'xai').modelCount).toBe(1);
  });

  test('real run registers every mapped provider keyless', () => {
    const registrar = makeRegistrar();
    const registry = makeRegistry();
    const summary = importer.runZcodeCatalogImport({
      fileReader: () => catalogText,
      registrar,
      registry,
      builtinPoolKeys: FIXTURE_BUILTIN_KEYS,
    });
    expect(summary.errors).toEqual([]);
    expect(summary.counts.registeredNew).toBe(3);
    expect(summary.counts.updatedExisting).toBe(0);
    expect(registrar.calls.map((c) => c.poolKey)).toEqual([
      'zai-standard-api',
      'moonshot-kimi',
      'xai',
    ]);
    expect(registrar.calls.every((c) => c.allowKeyless === true)).toBe(true);
  });

  test('merge: existing poolKey gets union input, defaultModel preserved, counted as updated', () => {
    const registrar = makeRegistrar();
    const registry = makeRegistry([
      {
        name: '自定义 Z.ai',
        poolKey: 'zai-standard-api',
        endpoint: 'https://api.z.ai/api/paas/v4',
        defaultModel: 'GLM-4.6',
        models: ['GLM-4.6', 'my-custom-model'],
      },
    ]);
    const summary = importer.runZcodeCatalogImport({
      fileReader: () => catalogText,
      registrar,
      registry,
      builtinPoolKeys: FIXTURE_BUILTIN_KEYS,
    });
    expect(summary.counts.updatedExisting).toBe(1);
    expect(summary.counts.registeredNew).toBe(2);
    const zaiCall = registrar.calls.find((c) => c.poolKey === 'zai-standard-api');
    expect(zaiCall.defaultModel).toBe('GLM-4.6');
    expect(zaiCall.extraModels).toContain('GLM-5.3');
    expect(zaiCall.extraModels).toContain('my-custom-model');
    expect(zaiCall.keyInput).toBe('');
  });

  test('idempotent: importing twice produces identical registration inputs', () => {
    const run = (registry) =>
      importer.runZcodeCatalogImport({
        fileReader: () => catalogText,
        registrar: makeRegistrar(),
        registry,
        builtinPoolKeys: FIXTURE_BUILTIN_KEYS,
      });

    const first = run(makeRegistry());
    const storeAfterFirst = first.providers.map((p) => ({
      poolKey: p.poolKey,
      defaultModel: p.defaultModel,
      modelCount: p.modelCount,
      status: p.status,
    }));

    // second run over the state produced by the first: same poolKeys, same
    // defaultModels, and every provider now reports 'updated' (no new entry).
    const second = run(makeRegistry([
      ...first.providers.map((p) => ({
        name: p.displayName,
        poolKey: p.poolKey,
        endpoint: p.endpoint,
        defaultModel: p.defaultModel,
        models: p.models,
      })),
    ]));
    expect(second.counts.registeredNew).toBe(0);
    expect(second.counts.updatedExisting).toBe(3);
    expect(
      second.providers.map((p) => ({
        poolKey: p.poolKey,
        defaultModel: p.defaultModel,
        modelCount: p.modelCount,
      }))
    ).toEqual(storeAfterFirst.map(({ status, ...rest }) => rest));
  });

  test('one failing provider does not block the rest (fail-soft per entry)', () => {
    const calls = [];
    const registrar = {
      registerCustomProvider: (input) => {
        calls.push(input.poolKey);
        if (input.poolKey === 'moonshot-kimi') {
          throw new Error('boom');
        }
        return { poolKey: input.poolKey, defaultModel: input.defaultModel, models: input.defaultModel ? [input.defaultModel] : [] };
      },
    };
    const summary = importer.runZcodeCatalogImport({
      fileReader: () => catalogText,
      registrar,
      registry: makeRegistry(),
      builtinPoolKeys: FIXTURE_BUILTIN_KEYS,
    });
    expect(calls).toHaveLength(3); // all attempted
    expect(summary.errors).toEqual([{ poolKey: 'moonshot-kimi', message: 'boom' }]);
    expect(summary.counts.failed).toBe(1);
    expect(summary.counts.registeredNew).toBe(2);
  });

  test('missing file raises a descriptive error pointing at --file / env override', () => {
    const registrar = makeRegistrar();
    expect(() =>
      importer.runZcodeCatalogImport({
        fileReader: () => {
          const e = new Error('ENOENT');
          e.code = 'ENOENT';
          throw e;
        },
        registrar,
        registry: makeRegistry(),
        filePath: 'X:\\missing\\zcode-builtin.json',
      })
    ).toThrow(/KHY_ZCODE_BUILTIN_CONFIG/);
    expect(registrar.calls).toHaveLength(0);
  });

  test('invalid JSON raises a descriptive error, nothing registered', () => {
    expect(() =>
      importer.runZcodeCatalogImport({
        fileReader: () => '{not json',
        registrar: makeRegistrar(),
        registry: makeRegistry(),
      })
    ).toThrow(/不是有效 JSON/);
  });

  test('file path precedence: --file > env > default constant', () => {
    expect(importer.resolveZcodeConfigPath('A:\\flag.json', { KHY_ZCODE_BUILTIN_CONFIG: 'B:\\env.json' })).toBe('A:\\flag.json');
    expect(importer.resolveZcodeConfigPath('', { KHY_ZCODE_BUILTIN_CONFIG: 'B:\\env.json' })).toBe('B:\\env.json');
    expect(importer.resolveZcodeConfigPath('', {})).toBe(importer.DEFAULT_ZCODE_BUILTIN_CONFIG);
    expect(importer.DEFAULT_ZCODE_BUILTIN_CONFIG).toMatch(/zcode-builtin\.json$/);
  });
});

// ── wiring: schema + handler export ──────────────────────────────────────────

describe('import-zcode-catalog wiring', () => {
  test('commandSchema lists the subcommand under gateway', () => {
    const schema = require('../src/constants/commandSchema');
    expect(schema.getRouterSubCommands().gateway).toContain('import-zcode-catalog');
  });

  test('gateway handler module exports the import handler', () => {
    const gw = require('../../../../../terminal/src/cli/handlers/gateway');
    expect(typeof gw.handleGatewayImportZcodeCatalog).toBe('function');
  });
});

// ── registrar allowKeyless hook (real registrar, stubbed state) ──────────────

const poolKeys = [];
let savedProvider = null;

jest.mock('../src/services/apiKeyPool', () => ({
  init: jest.fn(),
  addKey: jest.fn((poolKey, entry) => {
    const id = `k${poolKeys.length + 1}`;
    poolKeys.push({ poolKey, entry, id });
    return id;
  }),
  getPoolStatus: jest.fn((poolKey) => poolKeys
    .filter((e) => e.poolKey === poolKey)
    .map((e) => ({ keyId: e.id }))),
}));

jest.mock('../src/services/customProviderRegistry', () => {
  const BUILTIN = new Set(['deepseek', 'qwen', 'openai', 'anthropic', 'relay']);
  let store = [];
  return {
    BUILTIN_POOL_KEYS: BUILTIN,
    isBuiltinPoolKey: (k) => BUILTIN.has(k),
    saveProvider: jest.fn((cfg) => { savedProvider = cfg; store = store.filter((p) => p.poolKey !== cfg.poolKey).concat(cfg); return cfg; }),
    getProvider: (k) => store.find((p) => p.poolKey === k) || null,
  };
});

const ENV_KEYS = [
  'GATEWAY_API_POOL_SERVICE_MAP',
  'GATEWAY_API_POOL_DEFAULT_MODEL_MAP',
  'PROXY_MODEL_ROUTE_MAP',
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
];

let tmpEnvPath;

describe('registerCustomProvider allowKeyless hook', () => {
  let registrar;

  beforeEach(() => {
    poolKeys.length = 0;
    savedProvider = null;
    for (const k of ENV_KEYS) delete process.env[k];
    tmpEnvPath = path.join(os.tmpdir(), `khy-zcode-importer-test-${process.pid}-${Date.now()}.env`);
    process.env.KHY_ENV_FILE = tmpEnvPath;
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    jest.resetModules();
    registrar = require('../src/services/customProviderRegistrar');
  });

  afterEach(() => {
    try { if (tmpEnvPath && fs.existsSync(tmpEnvPath)) fs.unlinkSync(tmpEnvPath); } catch { /* ignore */ }
    for (const k of ENV_KEYS) delete process.env[k];
  });

  test('allowKeyless registers a catalog-visible provider with zero pool keys', () => {
    const res = registrar.registerCustomProvider({
      displayName: 'Z.ai API',
      poolKey: 'zai-standard-api',
      endpoint: 'https://api.z.ai/api/paas/v4',
      keyInput: '',
      allowKeyless: true,
      defaultModel: 'GLM-5.3',
      extraModels: ['GLM-5.3-Flash'],
      service: 'openai',
    });

    expect(res.keyCount).toBe(0);
    expect(res.firstKey).toBeUndefined();
    expect(poolKeys).toHaveLength(0); // pool untouched
    expect(savedProvider).toMatchObject({
      name: 'Z.ai API',
      poolKey: 'zai-standard-api',
      defaultModel: 'GLM-5.3',
    });
    // env routing still written so the provider is selectable once a key arrives
    expect(JSON.parse(process.env.GATEWAY_API_POOL_SERVICE_MAP)).toMatchObject({ 'zai-standard-api': 'openai' });
    expect(JSON.parse(process.env.PROXY_MODEL_ROUTE_MAP)['GLM-5.3']).toEqual({
      target: 'api:zai-standard-api:GLM-5.3',
      strict: true,
    });
  });

  test('zero keys without allowKeyless still throws (existing callers unchanged)', () => {
    expect(() =>
      registrar.registerCustomProvider({
        displayName: 'X', poolKey: 'good', endpoint: 'https://x/v1',
        keyInput: '', defaultModel: 'm',
      })
    ).toThrow(/API Key/);
  });
});
