'use strict';

/**
 * model-registry/seed-sources.js — 从**既有硬编码源**在读时刻取值，reshape 成 DB 行。
 *
 * 核心原则：**不转抄**。每个 reader 都 require 对应的 legacy 模块、读它导出的常量，
 * 所以「seed == legacy」是由构造保证的，再由 seed.test.js 逐条断言。
 * 转抄一份看起来省事，但那是本次迁移要消灭的「改一处处处漏」的复刻。
 *
 * reshape 是显式的且有意的（legacy 形状 ≠ DB 形状），逐条注释理由：
 *   · MODEL_RETIREMENT 的 `{ name, dates: { firstParty, … } }` → 扁平列。
 *     DB 列契约（schema.js COLUMN_CONTRACTS）规定四供应商档是平列，嵌套只能靠
 *     attrs JSON，而 check-change-safety 审不出 JSON 内的数据形状变化。
 *   · MODEL_CAPABILITIES 的 `context` 字段**刻意丢弃**：它由 model_context_window
 *     回填（单一真源），落这里就是第二份窗口数据。
 *   · FREE_MODEL_CHANNELS 的 `key`/`name`/`poolKey`/`freeModels` → 渠道行 + listing 行
 *     （一对多拆两表），`console` 落到 console_url 列（原样保留，不丢数据）。
 *   · MODEL_CONTEXT_PREFIXES 的 `[[prefix, window], …]` → priority = 数组下标。
 *     **顺序即优先级**，禁止排序/去重后重排。
 *
 * 契约：零 env 读取之外无副作用、绝不抛（读不到某源 → 该源返空数组并在 result.skipped 记账，
 * 不静默少播种）。
 */

const REPO_BACKEND = require('path').join(
  __dirname,
  '..',
  '..',
  'core', 'runtime',
  'node',
  'backend',
  'src'
);

/** require 一个 legacy 模块；失败 → null（调用方记账）。 */
function _load(rel) {
  try {
    return require(require('path').join(REPO_BACKEND, rel));
  } catch {
    return null;
  }
}

/** 渠道级：freeModelChannels.FREE_MODEL_CHANNELS → model_free_channel 行。 */
function readFreeChannels() {
  const mod = _load('services/freeModelChannels');
  const list = mod && Array.isArray(mod.FREE_MODEL_CHANNELS) ? mod.FREE_MODEL_CHANNELS : [];
  const channels = [];
  const listings = [];
  list.forEach((c, i) => {
    if (!c || !c.key) return;
    channels.push({
      channelKey: String(c.key),
      displayName: String(c.name || ''),
      provider: String(c.poolKey || ''),
      note: String(c.note || ''),
      configureHint: String(c.configureHint || ''),
      consoleUrl: String(c.console || ''),
      ordinal: i,
    });
    const models = Array.isArray(c.freeModels) ? c.freeModels : [];
    models.forEach((m, j) => {
      if (!m) return;
      listings.push({ channelKey: String(c.key), modelId: String(m), highlight: '', ordinal: j });
    });
  });
  return { channels, listings };
}

/** 池默认模型：apiAdapter 的**静态**表（不含 env 合并后的结果）。 */
function readPoolDefaults() {
  const mod = _load('services/gateway/adapters/apiAdapter');
  const raw = mod && mod.DEFAULT_POOL_DEFAULT_MODEL_MAP;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (k && v) rows.push({ scope: 'pool_default', bindingKey: String(k), modelId: String(v) });
    }
  }
  return rows;
}

/** 连通性探测模型：providerConnectivitySpec._TEST_MODEL。 */
function readConnectivityProbeModels() {
  const mod = _load('services/gateway/providerConnectivitySpec');
  const raw = mod && mod._TEST_MODEL;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (k && v) rows.push({ scope: 'connectivity_probe', bindingKey: String(k), modelId: String(v) });
    }
  }
  return rows;
}

/** 协议默认模型：ccSwitch PROTOCOL_DEFAULT_MODELS。 */
function readProtocolDefaults() {
  const mod = _load('services/domain/config/ccSwitch/constants');
  const raw = mod && mod.PROTOCOL_DEFAULT_MODELS;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (k && v) rows.push({ scope: 'protocol_default', bindingKey: String(k), modelId: String(v) });
    }
  }
  return rows;
}

/** Zen 免费目录：customProviderRegistrar.BUILTIN_ZEN。 */
function readZenCatalog() {
  const mod = _load('services/customProviderRegistrar');
  const zen = mod && mod.BUILTIN_ZEN;
  if (!zen || !Array.isArray(zen.models)) return [];
  const def = String(zen.defaultModel || '');
  return zen.models
    .filter((m) => !!m)
    .map((m, i) => ({
      scope: 'zen_free',
      channel: 'opencode-zen',
      modelId: String(m),
      ordinal: i,
      isDefault: String(m) === def,
      tier: 'free',
    }));
}

/** 上下文窗口 exact 表：constants/modelContextWindows.MODEL_CONTEXT_WINDOWS。 */
function readContextWindowExact() {
  const mod = _load('constants/modelContextWindows');
  const raw = mod && mod.MODEL_CONTEXT_WINDOWS;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0) {
        rows.push({ scope: 'exact', matchKey: String(k).toLowerCase(), contextWindow: n, priority: 0 });
      }
    }
  }
  return rows;
}

/**
 * 上下文窗口 prefix 表：MODEL_CONTEXT_PREFIXES。
 * priority = 数组下标——**顺序即优先级，首个 startsWith 命中即返回**，
 * 该不变量由 tests/constants/modelContextWindows.test.js 钉死。
 */
function readContextWindowPrefixes() {
  const mod = _load('constants/modelContextWindows');
  const raw = mod && mod.MODEL_CONTEXT_PREFIXES;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r) => Array.isArray(r) && r[0] && Number(r[1]) > 0)
    .map((r, i) => ({
      scope: 'prefix',
      matchKey: String(r[0]),
      contextWindow: Number(r[1]),
      priority: i,
    }));
}

/**
 * 能力表：cli/ai.MODEL_CAPABILITIES。
 * `context` 字段**刻意不落库**——由 model_context_window 回填（单一真源）。
 */
function readCapabilityAnalysis() {
  const mod = _load('cli/ai');
  const raw = mod && mod.MODEL_CAPABILITIES;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [id, v] of Object.entries(raw)) {
      if (!id || !v || typeof v !== 'object') continue;
      rows.push({
        scope: 'request_analysis',
        modelId: String(id),
        code: v.code == null ? null : Number(v.code),
        reasoning: v.reasoning == null ? null : Number(v.reasoning),
        creative: v.creative == null ? null : Number(v.creative),
        label: v.label == null ? null : String(v.label),
      });
    }
  }
  return rows;
}

/** 已退役 id：futureProofing.RETIRED_MODEL_IDS（exact 匹配）。 */
function readRetiredIds() {
  const mod = _load('services/futureProofing');
  const set = mod && mod.RETIRED_MODEL_IDS;
  const rows = [];
  if (set && typeof set[Symbol.iterator] === 'function') {
    for (const id of set) {
      if (id) rows.push({ scope: 'retired', modelKey: String(id), matchMode: 'exact', reason: 'retired' });
    }
  }
  return rows;
}

/**
 * 排定退役：futureProofing.MODEL_RETIREMENT。
 * legacy 形状 `{ <key>: { name, dates: { firstParty, bedrock, vertex, foundry } } }`，
 * 且键是 **id 子串**（消费侧 lower.includes(key)）→ matchMode='substring'。
 * 四供应商档日期拆成平列（列契约要求；null = 未排）。
 */
function readScheduledRetirements() {
  const mod = _load('services/futureProofing');
  const raw = mod && mod.MODEL_RETIREMENT;
  const rows = [];
  if (raw && typeof raw === 'object') {
    for (const [key, v] of Object.entries(raw)) {
      if (!key || !v || typeof v !== 'object') continue;
      const dates = v.dates && typeof v.dates === 'object' ? v.dates : {};
      rows.push({
        scope: 'scheduled',
        modelKey: String(key),
        matchMode: 'substring',
        reason: 'scheduled',
        displayName: String(v.name || ''),
        firstParty: dates.firstParty == null ? null : String(dates.firstParty),
        bedrock: dates.bedrock == null ? null : String(dates.bedrock),
        vertex: dates.vertex == null ? null : String(dates.vertex),
        foundry: dates.foundry == null ? null : String(dates.foundry),
      });
    }
  }
  return rows;
}

/**
 * 汇总全部源的读取结果。`skipped` 记录读不到源——不静默少播种。
 * @returns {{defaultBindings:Array, connectivityProbe:Array, protocolDefaults:Array,
 *   zenCatalog:Array, contextWindowExact:Array, contextWindowPrefixes:Array,
 *   capabilityAnalysis:Array, retired:Array, scheduled:Array,
 *   freeChannels:Array, freeListings:Array, skipped:Array}}
 */
function readAll() {
  const free = readFreeChannels();
  const result = {
    defaultBindings: readPoolDefaults(),
    connectivityProbe: readConnectivityProbeModels(),
    protocolDefaults: readProtocolDefaults(),
    zenCatalog: readZenCatalog(),
    contextWindowExact: readContextWindowExact(),
    contextWindowPrefixes: readContextWindowPrefixes(),
    capabilityAnalysis: readCapabilityAnalysis(),
    retired: readRetiredIds(),
    scheduled: readScheduledRetirements(),
    freeChannels: free.channels,
    freeListings: free.listings,
    skipped: [],
  };
  // 源读不到 ⇒ 记账。空数组本身可能是「源真的是空的」，用 skipped 区分二者。
  const probes = [
    ['freeModelChannels', result.freeChannels],
    ['apiAdapter.DEFAULT_POOL_DEFAULT_MODEL_MAP', result.defaultBindings],
    ['providerConnectivitySpec._TEST_MODEL', result.connectivityProbe],
    ['ccSwitch.PROTOCOL_DEFAULT_MODELS', result.protocolDefaults],
    ['customProviderRegistrar.BUILTIN_ZEN', result.zenCatalog],
    ['modelContextWindows.MODEL_CONTEXT_WINDOWS', result.contextWindowExact],
    ['modelContextWindows.MODEL_CONTEXT_PREFIXES', result.contextWindowPrefixes],
    ['ai.MODEL_CAPABILITIES', result.capabilityAnalysis],
    ['futureProofing.RETIRED_MODEL_IDS', result.retired],
    ['futureProofing.MODEL_RETIREMENT', result.scheduled],
  ];
  for (const [name, rows] of probes) {
    const mod = _load(
      name.startsWith('apiAdapter')
        ? 'services/gateway/adapters/apiAdapter'
        : name.startsWith('providerConnectivitySpec')
          ? 'services/gateway/providerConnectivitySpec'
          : name.startsWith('ccSwitch')
            ? 'services/domain/config/ccSwitch/constants'
            : name.startsWith('customProviderRegistrar')
              ? 'services/customProviderRegistrar'
              : name.startsWith('modelContextWindows')
                ? 'constants/modelContextWindows'
                : name.startsWith('ai.')
                  ? 'cli/ai'
                  : name.startsWith('futureProofing')
                    ? 'services/futureProofing'
                    : 'services/freeModelChannels'
    );
    if (!mod) result.skipped.push(name);
    else if (rows.length === 0) result.skipped.push(`${name} (模块在但读出 0 条)`);
  }
  return result;
}

module.exports = { readAll };
