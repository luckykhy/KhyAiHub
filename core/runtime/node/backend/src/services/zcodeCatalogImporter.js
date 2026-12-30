/**
 * zcodeCatalogImporter — import ZCode's built-in provider catalog
 * (zcode-builtin.json) into Khy-OS custom providers (T-026).
 *
 * Source layout (ZCode desktop): config.providerConfigRules.templateRules[] are
 * 34 API-key-class providers that map 1:1 onto registerCustomProvider inputs;
 * providerRules[] are zhipu-account subscription plans — no exportable API key,
 * they stay ZCode-internal and are only counted in the output.
 *
 * Layering: mapZcodeCatalog() / buildRegistrationInput() are pure — zero IO,
 * file reading and registration are injected by the caller. Import runs ONLY
 * from the explicit `khy gateway import-zcode-catalog` command; nothing here is
 * wired into any startup path, so a missing/mismatched ZCode install can never
 * break Khy-OS boot.
 *
 * Merge semantics (idempotent): an already-registered poolKey gets its model
 * list unioned and its defaultModel/keys left untouched (registration input
 * carries the EXISTING defaultModel and no key); a new poolKey registers
 * keyless (catalog-visible, user adds the key later) via the registrar's
 * allowKeyless hook.
 */
'use strict';

const os = require('node:os');
const path = require('node:path');

// Default catalog location of the ZCode desktop install this feature mirrors.
// Machine-specific by design: env KHY_ZCODE_BUILTIN_CONFIG or --file overrides it.
const DEFAULT_ZCODE_BUILTIN_CONFIG =
  'D:\\Portable\\ZCode\\resources\\config\\provider\\zcode-builtin.json'; // khy-allow-abs-path: 用户明示的 ZCode 桌面端清单默认路径，env KHY_ZCODE_BUILTIN_CONFIG 或 --file 可整体覆盖

// 用户自己在 ZCode 桌面端**配好**的 provider（带 apiKey / baseUrl / 模型目录）。
// 与 zcode-builtin.json 的区别：那个是「ZCode 支持哪些家」的静态目录（无 key，注册后
// 仍要用户补 key）；这个是「这台机器上真正能用的那几家」。位置随 homedir 走，不写死盘符。
const DEFAULT_ZCODE_USER_CONFIG = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');

// ZCode wire type → Khy-OS pool service (GATEWAY_API_POOL_SERVICE_MAP value).
// openai-responses endpoints only speak the Responses wire; we still register
// them as 'openai' (the only wire the custom-pool caller speaks today) and mark
// the result responsesWire:true so the output can flag them as unverified.
const API_TYPE_SERVICE_MAP = Object.freeze({
  'anthropic-messages': 'anthropic',
  'openai-chat-completions': 'openai',
  'openai-responses': 'openai',
});

// access.type values that mean "account subscription, no standalone API key".
// providerRules[] entries all carry zhipu-account; a templateRule carrying it
// would be schema drift, skipped the same way.
const ACCOUNT_ACCESS_TYPES = new Set(['zhipu-account']);

function resolveZcodeConfigPath(filePath, env = process.env) {
  const fromFlag = String(filePath || '').trim();
  if (fromFlag) {
    return fromFlag;
  }
  const fromEnv = String(env.KHY_ZCODE_BUILTIN_CONFIG || '').trim();
  if (fromEnv) {
    return fromEnv;
  }
  return DEFAULT_ZCODE_BUILTIN_CONFIG;
}

function _displayName(rule) {
  const names = rule.templateNameMap || {};
  return String(names['zh-CN'] || names['en-US'] || rule.templateId || '').trim();
}

function _modelIds(config) {
  const ids = Array.isArray(config && config.builtinModelIds) ? config.builtinModelIds : [];
  return ids.map((m) => String(m || '').trim()).filter(Boolean);
}

/**
 * Map one templateRule to a registration-shaped spec.
 * @returns {{ok:true, provider:object}|{ok:false, reason:string}}
 */
function mapTemplateRule(rule) {
  if (!rule || typeof rule !== 'object') {
    return { ok: false, reason: 'not-an-object' };
  }
  const templateId = String(rule.templateId || '').trim().toLowerCase();
  const config = rule.config || {};
  const accessType = String((config.access || {}).type || '').trim();
  const api = config.api || {};
  const apiType = String(api.type || '').trim();
  const baseUrl = String(api.baseUrl || '').trim().replace(/\/+$/, '');
  const models = _modelIds(config);

  if (!templateId) {
    return { ok: false, reason: 'missing-templateId' };
  }
  if (!/^[a-z0-9][-a-z0-9]*$/.test(templateId)) {
    return { ok: false, reason: `invalid-poolKey:${templateId}` };
  }
  if (ACCOUNT_ACCESS_TYPES.has(accessType)) {
    return { ok: false, reason: 'account-plan' };
  }
  const service = API_TYPE_SERVICE_MAP[apiType];
  if (!service) {
    return { ok: false, reason: `unknown-api-type:${apiType || '(empty)'}` };
  }
  if (!baseUrl) {
    return { ok: false, reason: 'missing-baseUrl' };
  }
  if (models.length === 0) {
    return { ok: false, reason: 'no-models' };
  }

  return {
    ok: true,
    provider: {
      poolKey: templateId,
      displayName: _displayName(rule),
      endpoint: baseUrl,
      service,
      models,
      defaultModel: models[0],
      extraModels: models.slice(1),
      apiKeyManagementUrl: String((config.access || {}).apiKeyManagementUrl || ''),
      ...(apiType === 'openai-responses' ? { responsesWire: true } : {}),
    },
  };
}

/**
 * Pure catalog mapping. `builtinPoolKeys` (Set/array) marks pool keys reserved
 * by Khy-OS built-ins — those entries are reported as skipped, not renamed
 * (inventing a poolKey for the user is not this importer's call).
 *
 * @param {object} raw parsed zcode-builtin.json
 * @param {{builtinPoolKeys?: Set<string>|string[]}} [opts]
 * @returns {{providers:object[], skipped:{templateId:string,reason:string}[],
 *            counts:{templateRules:number,providerRulesSkipped:number,mapped:number,
 *                    skippedBuiltin:number,skippedOther:number}}}
 */
function mapZcodeCatalog(raw, opts = {}) {
  const rulesRoot = raw && raw.config && raw.config.providerConfigRules;
  if (!rulesRoot || !Array.isArray(rulesRoot.templateRules)) {
    throw new Error(
      '清单结构不符合预期：缺少 config.providerConfigRules.templateRules（ZCode 可能改了 schema），导入中止'
    );
  }
  const reserved = opts.builtinPoolKeys instanceof Set
    ? opts.builtinPoolKeys
    : new Set(Array.isArray(opts.builtinPoolKeys) ? opts.builtinPoolKeys : []);

  const providers = [];
  const skipped = [];
  let skippedBuiltin = 0;
  let skippedOther = 0;

  for (const rule of rulesRoot.templateRules) {
    const templateId = String((rule && rule.templateId) || '').trim() || '(unnamed)';
    const mapped = mapTemplateRule(rule);
    if (!mapped.ok) {
      skipped.push({ templateId, reason: mapped.reason });
      skippedOther += 1;
      continue;
    }
    if (reserved.has(mapped.provider.poolKey)) {
      skipped.push({ templateId: mapped.provider.poolKey, reason: 'builtin-collision' });
      skippedBuiltin += 1;
      continue;
    }
    providers.push(mapped.provider);
  }

  return {
    providers,
    skipped,
    counts: {
      templateRules: rulesRoot.templateRules.length,
      providerRulesSkipped: Array.isArray(rulesRoot.providerRules)
        ? rulesRoot.providerRules.length
        : 0,
      mapped: providers.length,
      skippedBuiltin,
      skippedOther,
    },
  };
}

/**
 * Pure merge helper: build registerCustomProvider input from a mapped provider
 * plus the (optional) already-registered entry. Existing entries keep their
 * defaultModel and receive the UNION of both model lists; keys are never
 * carried (pool is only ever appended to, never rewritten, by registration).
 */
function buildRegistrationInput(mapped, existing) {
  const existingModels = existing && Array.isArray(existing.models)
    ? existing.models.map((m) => (typeof m === 'string' ? m : (m && m.id) || '')).filter(Boolean)
    : [];
  const existingDefault = String((existing && existing.defaultModel) || '').trim();

  const union = [];
  for (const m of [...existingModels, ...mapped.models]) {
    if (m && !union.includes(m)) {
      union.push(m);
    }
  }
  const defaultModel = existingDefault || mapped.defaultModel;
  const extraModels = union.filter((m) => m !== defaultModel);

  return {
    displayName: (existing && existing.name) || mapped.displayName,
    poolKey: mapped.poolKey,
    endpoint: mapped.endpoint,
    keyInput: '',
    allowKeyless: true,
    defaultModel,
    extraModels,
    service: mapped.service,
    ensureInit: true,
  };
}

/**
 * Import flow. Inject `fileReader` / `registrar` / `registry` / `builtinPoolKeys`
 * for tests; production defaults wire the real fs + single-source modules.
 *
 * @param {{filePath?:string, dryRun?:boolean, fileReader?:Function,
 *          registrar?:object, registry?:object, builtinPoolKeys?:Set|string[]}} [options]
 */
function runZcodeCatalogImport(options = {}) {
  const filePath = resolveZcodeConfigPath(options.filePath, options.env || process.env);
  const fileReader = options.fileReader || ((p) => require('fs').readFileSync(p, 'utf8'));
  const registrar = options.registrar || require('./customProviderRegistrar');
  const registry = options.registry || require('./customProviderRegistry');
  const builtinPoolKeys = options.builtinPoolKeys || registry.BUILTIN_POOL_KEYS;

  let raw;
  let text;
  try {
    text = fileReader(filePath);
  } catch (e) {
    throw new Error(
      `无法读取 ZCode 清单文件: ${filePath}（${(e && e.code) || e && e.message || e}）。` +
        '可用 --file <路径> 或环境变量 KHY_ZCODE_BUILTIN_CONFIG 指定 zcode-builtin.json 的位置'
    );
  }
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new Error(`ZCode 清单不是有效 JSON: ${filePath}（${(e && e.message) || e}）`);
  }

  const { providers, skipped, counts } = mapZcodeCatalog(raw, { builtinPoolKeys });

  const results = [];
  if (options.dryRun) {
    for (const p of providers) {
      results.push({ ...p, modelCount: p.models.length, status: 'would-register' });
    }
    return { filePath, dryRun: true, providers: results, skipped, counts, errors: [] };
  }

  const errors = [];
  for (const mapped of providers) {
    try {
      const existing = registry.getProvider(mapped.poolKey);
      const input = buildRegistrationInput(mapped, existing);
      const registered = registrar.registerCustomProvider(input);
      results.push({
        ...mapped,
        modelCount: registered.models.length,
        status: existing ? 'updated' : 'registered',
        defaultModel: registered.defaultModel,
      });
    } catch (e) {
      errors.push({ poolKey: mapped.poolKey, message: String((e && e.message) || e) });
    }
  }

  return {
    filePath,
    dryRun: false,
    providers: results,
    skipped,
    counts: {
      ...counts,
      registeredNew: results.filter((r) => r.status === 'registered').length,
      updatedExisting: results.filter((r) => r.status === 'updated').length,
      failed: errors.length,
    },
    errors,
  };
}

/**
 * 用户自己配好的那几家 provider —— 与 builtin 目录的区别就在**带真 key 与真端点**。
 * 位置随 homedir 走；env KHY_ZCODE_USER_CONFIG 或 --user-file 可整体覆盖。
 */
function resolveZcodeUserConfigPath(filePath, env = process.env) {
  const fromFlag = String(filePath || '').trim();
  if (fromFlag) {
    return fromFlag;
  }
  const fromEnv = String((env && env.KHY_ZCODE_USER_CONFIG) || '').trim();
  if (fromEnv) {
    return fromEnv;
  }
  return DEFAULT_ZCODE_USER_CONFIG;
}

/** poolKey 只允许 /^[a-z0-9][-a-z0-9]*$/（registrar 的硬约束），不合规就整条跳过。 */
function _sanitizePoolKey(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z0-9][-a-z0-9]*$/.test(s) ? s : '';
}

/** 模型目录：personalModelIds 是用户勾选的，modelOrder 是界面排序，取并集保序。 */
function _userModelIds(config) {
  const out = [];
  for (const key of ['personalModelIds', 'modelOrder']) {
    const arr = Array.isArray(config && config[key]) ? config[key] : [];
    for (const m of arr) {
      const s = String(m || '').trim();
      if (s && !out.includes(s)) {
        out.push(s);
      }
    }
  }
  return out;
}

/**
 * Map one of ZCode's own configured providers to a registration spec.
 *
 * 与 mapTemplateRule 的差别：这些条目带 `access.apiKey`，注册进去即可调用，
 * 不需要用户再补一次 key —— 这正是「ZCode 里配置的模型 khy 也能用」的含义。
 *
 * @returns {{ok:true, provider:object}|{ok:false, reason:string}}
 */
function mapUserProviderRule(rule) {
  if (!rule || typeof rule !== 'object') {
    return { ok: false, reason: 'not-an-object' };
  }
  const config = rule.config || {};
  const access = config.access || {};
  const api = config.api || {};
  const poolKey = _sanitizePoolKey(rule.providerId);
  const accessType = String(access.type || '').trim();
  const apiType = String(api.type || '').trim();
  const baseUrl = String(api.baseUrl || '').trim().replace(/\/+$/, '');
  const models = _userModelIds(config);

  if (!poolKey) {
    return { ok: false, reason: `invalid-poolKey:${rule.providerId || '(empty)'}` };
  }
  if (ACCOUNT_ACCESS_TYPES.has(accessType)) {
    return { ok: false, reason: 'account-plan' };
  }
  if (accessType && accessType !== 'api-key') {
    return { ok: false, reason: `unknown-access-type:${accessType}` };
  }
  // 没写 api 块的条目（如 stepfun-step-plan）端点由 ZCode 自己的模板接管，
  // 本机没有模板目录就推不出来 —— 不猜，直接跳过并如实说明原因。
  if (!apiType && !baseUrl) {
    return { ok: false, reason: 'no-api-block' };
  }
  const service = API_TYPE_SERVICE_MAP[apiType];
  if (!service) {
    return { ok: false, reason: `unknown-api-type:${apiType || '(empty)'}` };
  }
  if (!baseUrl) {
    return { ok: false, reason: 'missing-baseUrl' };
  }
  if (models.length === 0) {
    return { ok: false, reason: 'no-models' };
  }

  return {
    ok: true,
    provider: {
      poolKey,
      displayName: String(rule.providerName || rule.providerId || poolKey).trim(),
      endpoint: baseUrl,
      service,
      models,
      defaultModel: models[0],
      extraModels: models.slice(1),
      apiKey: String(access.apiKey || '').trim(),
      ...(apiType === 'openai-responses' ? { responsesWire: true } : {}),
    },
  };
}

/**
 * Pure mapping of `providerConfigRules.providerRules`.
 * 与 mapZcodeCatalog 同样把「内置名冲突」单独计数：Khy-OS 已有同名通道时改名会
 * 让路由对不上，跳过才是安全的。
 */
function mapUserProviders(raw, opts = {}) {
  const rulesRoot = raw && raw.config && raw.config.providerConfigRules;
  if (!rulesRoot || !Array.isArray(rulesRoot.providerRules)) {
    throw new Error(
      'ZCode 用户配置结构不符合预期：缺少 config.providerConfigRules.providerRules（ZCode 可能改了 schema），导入中止'
    );
  }
  const reserved = opts.builtinPoolKeys instanceof Set
    ? opts.builtinPoolKeys
    : new Set(Array.isArray(opts.builtinPoolKeys) ? opts.builtinPoolKeys : []);

  const providers = [];
  const skipped = [];
  for (const rule of rulesRoot.providerRules) {
    const name = String((rule && rule.providerId) || '').trim() || '(unnamed)';
    const mapped = mapUserProviderRule(rule);
    if (!mapped.ok) {
      skipped.push({ templateId: name, reason: mapped.reason });
      continue;
    }
    if (reserved.has(mapped.provider.poolKey)) {
      skipped.push({ templateId: mapped.provider.poolKey, reason: 'builtin-collision' });
      continue;
    }
    providers.push(mapped.provider);
  }

  return {
    providers,
    skipped,
    counts: {
      providerRules: rulesRoot.providerRules.length,
      mapped: providers.length,
      withKey: providers.filter((p) => p.apiKey).length,
      skipped: skipped.length,
    },
  };
}

/** buildRegistrationInput + 把用户 key 交给 registrar（绝不进命令行、绝不回显）。 */
function buildUserRegistrationInput(mapped, existing) {
  const input = buildRegistrationInput(mapped, existing);
  input.keyInput = mapped.apiKey || '';
  input.allowKeyless = true;
  return input;
}

/**
 * Import the user's own ZCode providers. Same contract as runZcodeCatalogImport:
 * explicit command only, idempotent merge, injected deps for tests.
 *
 * @param {{filePath?:string, dryRun?:boolean, env?:object, fileReader?:Function,
 *          registrar?:object, registry?:object, builtinPoolKeys?:Set|string[]}} [options]
 */
function runZcodeUserImport(options = {}) {
  const env = options.env || process.env;
  const filePath = resolveZcodeUserConfigPath(options.filePath, env);
  const fileReader = options.fileReader || ((p) => require('fs').readFileSync(p, 'utf8'));
  const registrar = options.registrar || require('./customProviderRegistrar');
  const registry = options.registry || require('./customProviderRegistry');
  const builtinPoolKeys = options.builtinPoolKeys || registry.BUILTIN_POOL_KEYS;

  let raw;
  try {
    raw = JSON.parse(fileReader(filePath));
  } catch (e) {
    throw new Error(
      `无法读取 ZCode 用户配置: ${filePath}（${(e && e.code) || (e && e.message) || e}）。` +
        '可用 --user-file <路径> 或环境变量 KHY_ZCODE_USER_CONFIG 指定 provider_config.json 的位置'
    );
  }

  const { providers, skipped, counts } = mapUserProviders(raw, { builtinPoolKeys });

  if (options.dryRun) {
    return {
      filePath,
      dryRun: true,
      providers: providers.map((p) => ({ ...p, modelCount: p.models.length, status: 'would-register' })),
      skipped,
      counts,
      errors: [],
    };
  }

  const results = [];
  const errors = [];
  for (const mapped of providers) {
    try {
      const existing = registry.getProvider(mapped.poolKey);
      const registered = registrar.registerCustomProvider(buildUserRegistrationInput(mapped, existing));
      results.push({
        ...mapped,
        apiKey: mapped.apiKey ? '(已写入密钥池)' : '',
        modelCount: registered.models.length,
        status: existing ? 'updated' : 'registered',
        defaultModel: registered.defaultModel,
      });
    } catch (e) {
      errors.push({ poolKey: mapped.poolKey, message: String((e && e.message) || e) });
    }
  }

  return {
    filePath,
    dryRun: false,
    providers: results,
    skipped,
    counts: {
      ...counts,
      registeredNew: results.filter((r) => r.status === 'registered').length,
      updatedExisting: results.filter((r) => r.status === 'updated').length,
      failed: errors.length,
    },
    errors,
  };
}

module.exports = {
  DEFAULT_ZCODE_BUILTIN_CONFIG,
  DEFAULT_ZCODE_USER_CONFIG,
  resolveZcodeConfigPath,
  resolveZcodeUserConfigPath,
  mapTemplateRule,
  mapZcodeCatalog,
  mapUserProviderRule,
  mapUserProviders,
  buildRegistrationInput,
  buildUserRegistrationInput,
  runZcodeCatalogImport,
  runZcodeUserImport,
  API_TYPE_SERVICE_MAP,
};
