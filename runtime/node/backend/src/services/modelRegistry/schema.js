'use strict';

/**
 * modelRegistry/schema.js — 8 张表的 DDL 与「列契约」单一真源（纯数据，零 IO）。
 *
 * 为什么需要「列契约」而不只是 DDL：`(scope, key)` 主键很容易退化成第二张宽表——
 * scope 变成 kind、多余列变成 attrs。故每张表显式声明「哪些列对该 scope 有意义、
 * 哪些必须为 NULL」，没有它，`model_capability` 的 `code/reasoning/creative` 就会被
 * 写到 `vision_exact` 行上去（[DESIGN-ARCH-228] 从方案 A 嫁接的第一条防退化机制）。
 *
 * 铁律（写成 node:test 断言，见 schema.test.js）：
 *   1. **观测型账本禁止入本套表**。markRetired 运行时补录、stability 滚动窗、
 *      contextWindowStore.record、toolCapabilityStore、visionCapabilityStore 都是高 churn
 *      写入，进这里会污染读路径、撑大 WAL、让 prune 语义与静态行纠缠。
 *   2. `ordinal` = 源数组下标，**禁止排序/去重后重排**——MODEL_CONTEXT_PREFIXES 的
 *      「顺序即优先级、首个 startsWith 命中即返回」是 tests/constants/modelContextWindows.test.js
 *      钉死的不变量。
 *   3. scope 词表封闭：新增 scope 必须同时加列契约，否则 schema.test.js 红。
 *
 * 契约：本模块只导出纯数据（字符串数组 / 冻结对象），零 IO、绝不抛。
 */

/** 表清单（顺序即迁移顺序）。 */
const TABLES = Object.freeze([
  'model_registry_meta',
  'model_catalog',
  'model_default_binding',
  'model_context_window',
  'model_capability',
  'model_retirement',
  'model_free_channel',
  'model_free_listing',
]);

/** schema 版本。 bump 规则：只加不改（加列/加表 = +1；改列语义 = 新表 + 迁移）。 */
const SCHEMA_VERSION = 1;

/** 各表 DDL。全部 `IF NOT EXISTS`，可重复执行（幂等）。 */
const DDL = Object.freeze([
  // 元表：schema_ver / seed_version / last_import_at / 各表行数快照。
  // 它是「库里到底导没导过」的一句话诊断，也是迁移幂等判定与 khy models diff 的基准。
  `CREATE TABLE IF NOT EXISTS model_registry_meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   )`,

  // 有序模型清单：各适配器/内置 provider/预设的候选池。
  // ordinal = 源数组下标；is_default 标记当前生效项；
  // discovery 保留 'builtin'|'probed' 的「已验证 vs 未证实」状态机；
  // legacy 标记历史型号；channel 是判别列（适配器 key / provider key）。
  `CREATE TABLE IF NOT EXISTS model_catalog (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     scope TEXT NOT NULL,
     channel TEXT NOT NULL DEFAULT '',
     model_id TEXT NOT NULL,
     ordinal INTEGER NOT NULL DEFAULT 0,
     is_default INTEGER NOT NULL DEFAULT 0,
     discovery TEXT NOT NULL DEFAULT 'builtin',
     legacy INTEGER NOT NULL DEFAULT 0,
     tier TEXT NOT NULL DEFAULT '',
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     UNIQUE(scope, channel, model_id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_model_catalog_scope
     ON model_catalog(scope, channel, ordinal)`,

  // 默认模型绑定：scope + 代码侧 key 指向唯一模型 id。
  // scope='pool_default' 取代 apiAdapter.js:60 与 aiGateway.js:1316 两份逐条重复的镜像表；
  // scope='connectivity_probe' 承接 providerConnectivitySpec._TEST_MODEL；
  // scope='protocol_default' 承接 ccSwitch PROTOCOL_DEFAULT_MODELS；
  // scope='product_line_default' 承接生图/生视频/agnes/anthropic proxy 各产品线默认。
  `CREATE TABLE IF NOT EXISTS model_default_binding (
     scope TEXT NOT NULL,
     binding_key TEXT NOT NULL,
     model_id TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (scope, binding_key)
   )`,

  // 上下文窗口静态层（原 constants/modelContextWindows.js 两张表）。
  // scope='exact' 精确匹配（小写 id，含日期后缀变体）；
  // scope='prefix' 家族前缀表，priority 忠实反映原数组顺序——顺序即优先级。
  // 只替换原优先级链里「静态表」那一层，不抢 env map、adapter 上报、
  // contextWindowStore 学习层、free-catalog feed 与 128000 兜底。
  `CREATE TABLE IF NOT EXISTS model_context_window (
     scope TEXT NOT NULL,
     match_key TEXT NOT NULL,
     context_window INTEGER NOT NULL,
     priority INTEGER NOT NULL DEFAULT 0,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (scope, match_key)
   )`,

  // 按模型的能力/分类事实。
  // scope='request_analysis' 承接 cli/ai.js:96 MODEL_CAPABILITIES 的
  //   code/reasoning/creative/label（context 字段不落库，由 model_context_window 回填）；
  // scope='vision_exact' / 'text_only_exact' 承接 visionCapability 的精确 id
  //   （行存在即事实，分数列必须 NULL）。
  `CREATE TABLE IF NOT EXISTS model_capability (
     scope TEXT NOT NULL,
     model_id TEXT NOT NULL,
     code INTEGER,
     reasoning INTEGER,
     creative INTEGER,
     label TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (scope, model_id)
   )`,

  // 退役/排定退役的宣告式事实。
  // 承接 futureProofing.RETIRED_MODEL_IDS（reason='retired'）、
  // MODEL_RETIREMENT（四供应商档日期 + displayName，match_mode='substring'）、
  // zenRetiredModels.BUILTIN_RETIRED 静态 6 条、zhipuFreeModels.RETIRED_ZHIPU_REMAP（remap_to）。
  // reason='observed' 的运行时撞错补录**不进本表**，继续留 zen_retired_models.json。
  `CREATE TABLE IF NOT EXISTS model_retirement (
     scope TEXT NOT NULL,
     model_key TEXT NOT NULL,
     match_mode TEXT NOT NULL DEFAULT 'exact',
     reason TEXT NOT NULL DEFAULT '',
     display_name TEXT NOT NULL DEFAULT '',
     remap_to TEXT NOT NULL DEFAULT '',
     first_party TEXT,
     bedrock TEXT,
     vertex TEXT,
     foundry TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (scope, model_key)
   )`,

  // 免费渠道展示目录（原 freeModelChannels.js 的渠道级文案）。
  // 中文亮点文案属产品 copy，落库是因为它会随上游变，不是因为它是逻辑。
  `CREATE TABLE IF NOT EXISTS model_free_channel (
     channel_key TEXT PRIMARY KEY,
     display_name TEXT NOT NULL DEFAULT '',
     provider TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT '',
     configure_hint TEXT NOT NULL DEFAULT '',
     console_url TEXT NOT NULL DEFAULT '',
     ordinal INTEGER NOT NULL DEFAULT 0,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL
   )`,

  // 免费渠道与模型的一对多（原 freeModelChannels.js 的 models 数组 + highlight）。
  `CREATE TABLE IF NOT EXISTS model_free_listing (
     channel_key TEXT NOT NULL,
     model_id TEXT NOT NULL,
     highlight TEXT NOT NULL DEFAULT '',
     ordinal INTEGER NOT NULL DEFAULT 0,
     enabled INTEGER NOT NULL DEFAULT 1,
     source TEXT NOT NULL DEFAULT 'builtin_seed',
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (channel_key, model_id)
   )`,
]);

/**
 * 列契约：每张表 × 每个合法 scope → 有意义的列 / 必须为 NULL 的列。
 * 新增 scope 不同时补这里，schema.test.js 会红（防「scope 变 kind、多余列变 attrs」）。
 */
const COLUMN_CONTRACTS = Object.freeze({
  model_catalog: Object.freeze({
    scopes: Object.freeze(['adapter_known', 'builtin_provider', 'zen_free', 'preset']),
    // is_default / discovery / legacy / tier 对全部 scope 有意义。
    mustBeNull: Object.freeze([]),
  }),
  model_default_binding: Object.freeze({
    scopes: Object.freeze([
      'pool_default',
      'connectivity_probe',
      'protocol_default',
      'product_line_default',
    ]),
    mustBeNull: Object.freeze([]),
  }),
  model_context_window: Object.freeze({
    scopes: Object.freeze(['exact', 'prefix']),
    // exact 行的 priority 无意义（精确匹配不比顺序），必须为 0。
    mustBeNullByScope: Object.freeze({ exact: Object.freeze(['priority']) }),
  }),
  model_capability: Object.freeze({
    scopes: Object.freeze(['request_analysis', 'vision_exact', 'text_only_exact']),
    // 分数三列只对 request_analysis 有意义；vision/text_only 是「行存在即事实」。
    mustBeNullByScope: Object.freeze({
      vision_exact: Object.freeze(['code', 'reasoning', 'creative', 'label']),
      text_only_exact: Object.freeze(['code', 'reasoning', 'creative', 'label']),
    }),
  }),
  model_retirement: Object.freeze({
    scopes: Object.freeze(['retired', 'scheduled']),
    // 四供应商档日期只对 scheduled 有意义；retired 行四列必须 NULL。
    mustBeNullByScope: Object.freeze({
      retired: Object.freeze(['first_party', 'bedrock', 'vertex', 'foundry']),
    }),
  }),
  model_free_channel: Object.freeze({ scopes: Object.freeze([]), mustBeNull: Object.freeze([]) }),
  model_free_listing: Object.freeze({ scopes: Object.freeze([]), mustBeNull: Object.freeze([]) }),
});

/** 来源分级。dynamic_refresh 永不覆盖 manual（「三方漂移」唯一可诊断的凭据）。 */
const SOURCES = Object.freeze(['builtin_seed', 'seed_file', 'dynamic_refresh', 'manual']);

/**
 * 高 churn 观测型账本黑名单。这些**永不**进本套表——写成断言而不是约定，
 * 因为这是本次迁移最容易被「为了少一个文件」腐蚀的一条，而腐蚀的后果
 * （WAL 增长、写争用污染读路径、prune 语义与静态行纠缠）在 Phase 7 之后才显现。
 */
const FORBIDDEN_TENANTS = Object.freeze([
  'zenRetiredModels',
  'zenModelStability',
  'contextWindowStore',
  'toolCapabilityStore',
  'visionCapabilityStore',
]);

module.exports = {
  TABLES,
  SCHEMA_VERSION,
  DDL,
  COLUMN_CONTRACTS,
  SOURCES,
  FORBIDDEN_TENANTS,
};
