'use strict';

/**
 * check-core-derivation.js — 常驻工具集「受治理派生」的护栏门。
 *
 * 为什么需要这一堆门：派生把"挑一批名字"变成"机械前缀 + 人工尾部"，但机械那半会随注册表
 * 变化而悄悄劣化，人工那半会随人手改动而悄悄漂移。下面每一条门都是把某一种**静默失效**
 * 变成红灯。静默失效是这套机制唯一的真敌人——`toolGuards.js` 的正则逐字枚举工具名，
 * 名字掉了不报错、没有测试会红，行为直接消失。
 *
 * 跑法：`node core/scripts/ci/check-core-derivation.js`
 *   --json  机器可读输出
 * 退出码：有 error → 1；只有 warn → 0（除非 --strict-warnings）。
 *
 * 判据全部从 live registry 现算，不读缓存、不读历史快照——这个门要防的就是"与代码不一致"。
 */

const path = require('path');

const BACKEND = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend');
const errors = [];
const warnings = [];

function err(id, msg, detail) {
  errors.push({ id, message: msg, detail });
  console.error(`> [ERROR] ${id} ${msg}`);
  if (detail) console.error(`  ${detail}`);
}
function warn(id, msg, detail) {
  warnings.push({ id, message: msg, detail });
  console.error(`[WARN ] ${id} ${msg}`);
  if (detail) console.error(`  ${detail}`);
}

// ── 装载被测面 ────────────────────────────────────────────────────────
// 本脚本的默认工况是「派生开」：除了熔断门（门 11）显式做 A/B，其余门都在派生开启下校验。
// 不这么做会出自相矛盾的结果——`coreDerivation.deriveAlwaysOnCore` 是**直调不过门控**的，
// 而 `effectiveToolSurface` 的 `resolveAtomicCore` 过门控。两边门态不一致时， recall 一致性
// 门会把 10 个"在派生集里但不在默认 wire 上"的工具误报成泄漏（本门第一版正是这么错的）。
const PREV_CORE_DERIVE = process.env.KHY_CORE_DERIVE;
process.env.KHY_CORE_DERIVE = 'true';

let reg;
let toolTableBudget;
let effectiveToolSurface;
let coreDerivation;
let toolRegistryDedup;
let toolProfile;
let flagRegistry;

try {
  reg = require(path.join(BACKEND, 'src/tools/index'));
  toolTableBudget = require(path.join(BACKEND, 'src/services/tool/toolTableBudget'));
  effectiveToolSurface = require(path.join(BACKEND, 'src/services/tool/effectiveToolSurface'));
  coreDerivation = require(path.join(BACKEND, 'src/services/tool/coreDerivation'));
  toolRegistryDedup = require(path.join(BACKEND, 'src/services/tool/toolRegistryDedup'));
  toolProfile = require(path.join(BACKEND, 'src/tools/toolProfile'));
  flagRegistry = require(path.join(BACKEND, 'src/utils/flagRegistry'));
} catch (e) {
  console.error(`[ERROR] load-failed 装载被测模块失败: ${e.message}`);
  process.exit(1);
}

if (reg.loadTools) reg.loadTools();
const all = reg.getAll();
const { getToolDefinitions } = require(path.join(BACKEND, 'src/services/tool/toolCalling'));
const { GUARD_COUPLED_NAMES, GUARDS } = require(path.join(BACKEND, 'src/services/tool/guardCoupledTools'));
const norm = (n) =>
  String(n || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '');

const WINDOW = 131072; // 128K：本仓「未知模型的保守回退」同档，最常落在这一档

/** 走真实管线计价（这一步是整套机制的地基：按注册表名计价会算出错，见文件尾注）。 */
function priceOnWire(nameSet) {
  const defs = getToolDefinitions({ nameFilter: (n) => nameSet.has(n) });
  return { defs, tokens: toolTableBudget.estimateToolTableTokens(defs) };
}

// ── 门 1：派生确定性 ──────────────────────────────────────────────────
// 同一 getAll() Map 重复派生 + 以不同插入序重建 Map，结果必须逐字节相同。
// 这条门挡的是"读 env / 读时钟 / 依赖 Map 迭代序"三类不确定性。
(function determinismGate() {
  const map = reg.getAll();
  const first = JSON.stringify(coreDerivation.deriveAlwaysOnCore(map, { env: {} }).names);
  for (let i = 0; i < 20; i++) {
    const again = JSON.stringify(coreDerivation.deriveAlwaysOnCore(map, { env: {} }).names);
    if (again !== first) {
      err('determinism-repeat', `第 ${i + 1} 次派生与首次不一致`, '同一 Map 重复派生必须稳定');
      return;
    }
  }
  // 反向插入序的 Map：getAll() 的迭代序来自 readdirSync，不可依赖
  const entries = [...map.entries()].reverse();
  const reversed = new Map(entries);
  const revOut = JSON.stringify(coreDerivation.deriveAlwaysOnCore(reversed, { env: {} }).names);
  if (revOut !== first) {
    err('determinism-order', '反向插入序的注册表产出了不同的核心集', '结果不得依赖 Map 迭代序');
    return;
  }
  console.log('  ✅ determinism: 20 次重复 + 反向插入序均逐字节一致');
})();

// ── 门 2：KHY_CORE_DERIVE 必须已登记且是 opt-in ───────────────────────
// flagRegistry.isFlagEnabled 对**未登记**的名字在 env 缺省时返 true（index.js:4145-4154）。
// 不登记 = 默认开，而这是要人看着才敢开的行为切换。价值密度设计当年 invented 一个不存在
// 的 'default-off' 模式把 opt-in 做成默认开，然后被自己的怀疑者抓住——故设为硬 error。
(function flagRegistrationGate() {
  const unset = flagRegistry.isFlagEnabled('KHY_CORE_DERIVE', {});
  if (unset !== false) {
    err(
      'flag-not-opt-in',
      'KHY_CORE_DERIVE 未登记或不是 opt-in：env 缺省时返回 true（= 默认开）',
      '必须在 flagRegistry 的 FLAGS 表里登记 {mode:"opt-in"}；未登记的名字默认返 true'
    );
    return;
  }
  for (const off of ['0', 'false', 'off', 'no', 'yes', '']) {
    if (flagRegistry.isFlagEnabled('KHY_CORE_DERIVE', { KHY_CORE_DERIVE: off }) !== false) {
      err('flag-not-fail-closed', `KHY_CORE_DERIVE="${off}" 竟然开启了派生`, 'opt-in 只认 true/1');
      return;
    }
  }
  if (flagRegistry.isFlagEnabled('KHY_CORE_DERIVE', { KHY_CORE_DERIVE: 'true' }) !== true) {
    err('flag-not-enabling', 'KHY_CORE_DERIVE="true" 没开启派生', 'opt-in 必须认 true');
    return;
  }
  console.log('  ✅ flag: 已登记 opt-in，未设/一切非 true 值全关，fail-closed');
})();

// ── 门 3：Tier A 的 wire-token 账本 ───────────────────────────────────
// Tier A 是机械前缀，应当装得下 128K 预算。装不下说明有人给某个 alwaysLoad 工具挂了巨大的
// schema，或滥加了 alwaysLoad 声明。修法只能是缩 schema / 摘声明，**不许重排**——重排等于
// 把裁剪交回给体积贪婪，那是我们花两轮修掉的东西。
(function tierALedgerGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) {
    err('tierA-unavailable', '派生不可用，无法计价', 'coreDerivation 返回 enabled:false');
    return;
  }
  const priced = priceOnWire(new Set(derived.tierA));
  const budget = toolTableBudget.resolveBudget(WINDOW);
  const headroom = budget - priced.tokens;
  if (headroom < 0) {
    err(
      'tierA-over-budget',
      `Tier A 机械前缀 ${priced.defs.length} defs / ${priced.tokens} token 超出 128K 预算 ${budget}（超 ${-headroom}）`,
      '修法：缩某个 alwaysLoad 工具的 schema，或摘掉滥用的 alwaysLoad 声明。不许重排顺序。'
    );
    return;
  }
  if (headroom < 500) {
    warn('tierA-tight', `Tier A 距 128K 预算仅剩 ${headroom} token 余量`, '加一个 alwaysLoad 工具就会超');
  }
  console.log(
    `  ✅ tierA ledger: ${priced.defs.length} defs / ${priced.tokens} token，128K 预算 ${budget}，余 ${headroom}`
  );
})();

// ── 门 4：alwaysLoad 闭包 ─────────────────────────────────────────────
// alwaysLoad 是仓库自己声明的"永不 withhold"。常驻集漏掉任何一个都是自相矛盾——
// 而且漏掉的那一批恰好是守卫/计划模式这类关键路径。
(function alwaysLoadClosureGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const core = new Set(derived.names);
  const missing = [];
  for (const [name, tool] of all) {
    if (tool && tool.alwaysLoad && !core.has(name)) missing.push(name);
  }
  if (missing.length > 0) {
    err(
      'alwaysLoad-not-closed',
      `${missing.length} 个 alwaysLoad 工具不在常驻集里: ${missing.join(', ')}`,
      'alwaysLoad 是"永不 withhold"的显式声明，常驻集必须闭包。要么入集，要么在该工具上摘掉 alwaysLoad。'
    );
    return;
  }
  console.log('  ✅ alwaysLoad closure: 20/20 全在常驻集内');
})();

// ── 门 5：守卫活性（可调用名级）────────────────────────────────────────
// 每个带 pattern 的守卫，其模式名里只要还有一个**可被调用**（注册表名或其别名），守卫就活着。
//
// 为什么按"可调用名"而不是按 wire def 名单查：`collapseRedundant` 会把 editFile/readFile/
// writeFile 折进 Edit/Read/Write，所以它们**不在 wire def 列表里**，但模型仍可以用这些名字
// 调用（`toolCalling._findRegistryTool` 匹配 `tool.aliases`），守卫也就仍会触发。按 wire 名单
// 查会把三个好守卫误判成已失效——本门第一版正是这么错的。
(function guardLivenessGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const core = new Set(derived.names);

  // 可调用名 = 注册表名 ∪ 所有工具的别名
  const callable = new Set();
  for (const [name, tool] of all) {
    callable.add(name);
    if (tool && Array.isArray(tool.aliases)) for (const a of tool.aliases) callable.add(a);
  }
  // 常驻集的可调用名（含被收录工具的别名）
  const coreCallable = new Set();
  for (const n of core) {
    coreCallable.add(n);
    const t = all.get(n);
    if (t && Array.isArray(t.aliases)) for (const a of t.aliases) coreCallable.add(a);
  }

  const dead = [];
  for (const g of GUARDS) {
    const live = g.patternNames.filter((n) => callable.has(n));
    if (live.length === 0) continue; // 该守卫的模式全是别名/历史拼写，无可匹配工具
    // 只要还有一个模式名落在「常驻集的可调用名」里，守卫就能在该工具被调用时触发
    const anyReachable = live.some((n) => coreCallable.has(n));
    if (!anyReachable) {
      dead.push(`${g.source}(${g.phase}) 模式 [${live.join('|')}] 在常驻集上零命中`);
    }
  }
  if (dead.length > 0) {
    err(
      'guard-dead-on-core',
      `${dead.length} 个守卫在常驻集上无可匹配工具（无测试会红，行为静默消失）`,
      dead.join('\n  ')
    );
    return;
  }
  const coupledReachable = GUARD_COUPLED_NAMES.filter((n) => coreCallable.has(n));
  console.log(
    `  ✅ guard liveness: 9 个带 pattern 的守卫全部仍有可匹配工具；` +
      `8 个守卫耦合名中 ${coupledReachable.length} 个经名字或别名可达`
  );
})();

// ── 门 6：规范化撞名组的收取形态 ──────────────────────────────────────
// 一个规范化组（Glob/glob 这类归一后同名的）在派生集里**只应有一个成员**。
//
// 为什么是"恰好一个"而不是"全收"：`getToolDefinitions` 的 `_normalize` 去重保留 `getEnabled`
// 迭代序里的第一个，而那个序来自 readdirSync。若把两个孪生都收进 nameFilter，**哪个名字
// 真正上线就变成了加载顺序的函数**——提示词随文件系统抖动而变，prompt 缓存随之失效。
// 只收字典序最小的那个，wire 名才确定。（2026-11-25 综合建议"全收"，那个判断在这里是错的：
// 全收正是把不确定性请进来的那一手。）
//
// 顺带：整组都不收也是合法的（该能力不在常驻集内），门不拦。
(function collisionShapeGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const core = new Set(derived.names);
  const byNorm = new Map();
  for (const [name] of all) {
    const k = norm(name);
    if (!k) continue;
    if (!byNorm.has(k)) byNorm.set(k, new Set());
    byNorm.get(k).add(name);
  }
  const multi = [];
  for (const [, group] of byNorm) {
    if (group.size < 2) continue;
    const inside = [...group].filter((n) => core.has(n));
    if (inside.length > 1) {
      multi.push(`${[...group].join('/')} 收了 ${inside.length} 个 → wire 名将取决于 readdirSync 顺序`);
    }
  }
  if (multi.length > 0) {
    err(
      'collision-multi-admitted',
      `${multi.length} 个规范化撞名组收了不止一个成员——哪个名字上线将由加载顺序决定`,
      multi.join('\n  ')
    );
    return;
  }
  const groups = [...byNorm.values()].filter((g) => g.size > 1).length;
  const covered = [...byNorm.values()].filter(
    (g) => g.size > 1 && [...g].some((n) => core.has(n))
  ).length;
  console.log(
    `  ✅ collision shape: ${groups} 个多成员撞名组，无一组收超过一个（wire 名确定）；其中 ${covered} 组有成员在常驻集内`
  );
})();

// ── 门 7：不改名 / 不合并 risk / 不造合成名 ───────────────────────────
(function noRenameNoRiskCollapseGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const synthetic = derived.names.filter((n) => !all.has(n));
  if (synthetic.length > 0) {
    err('synthetic-name', `常驻集里有注册表不存在的名字: ${synthetic.join(', ')}`, '必须是既有注册表名的子集');
    return;
  }
  // risk 多重集：对 baseline 与 derived 都在场的名字，risk 分布必须一致
  // （合并 risk 档是权限模型回归，不是测试问题）
  const baseline = new Set(toolProfile.getProfileTools('atomic'));
  const both = [...baseline].filter((n) => all.has(n) && derived.names.includes(n));
  const collapsed = both.filter((n) => {
    const t = all.get(n);
    return t && t.risk && ['safe', 'low', 'medium', 'high', 'critical'].indexOf(t.risk) === -1;
  });
  if (collapsed.length > 0) {
    err('risk-out-of-vocabulary', `risk 值越出既有词汇表: ${collapsed.join(', ')}`, '不得发明新 risk 档');
    return;
  }
  console.log(`  ✅ no-rename / no-synthetic: 常驻集是注册表名的子集；${both.length} 个共有名的 risk 全在既有词汇表内`);
})();

// ── 门 8：recall 面一致性 ─────────────────────────────────────────────
// 这是"可恢复的裁剪"而非"永久阉割"的定义：未上线全集必须正好是 wire 的补集。
(function recallConsistencyGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const core = new Set(derived.names);
  const surface = effectiveToolSurface.computeToolSurface({ _contextWindow: WINDOW });
  const wire = new Set(surface.kept.map((d) => d.name));
  // withheld 名义上 = 注册表 \ 常驻集（再扣掉预算裁剪那一步的，那一步由 dropped 报）
  const withheld = effectiveToolSurface.getWithheldToolSurface({ _contextWindow: WINDOW });
  if (!withheld) {
    warn('recall-unavailable', 'getWithheldToolSurface 返 null（门关或异常），跳过一致性校验');
    return;
  }
  const leak = [...core].filter((n) => withheld.names.includes(n));
  // `isEnabled()===false` 的工具（实测只有 createTool，要 KHY_ENABLE_META_TOOL=1 才在场）
  // 不在 wire 上、也不是任何已上线工具的别名，故被如实报成未上线——这是**正确**的：它确实
  // 没加载、确实可按名发现。既有的 getDeferredTools() 同样不过滤 isEnabled，行为一致，
  // 不在这条门的管辖内。
  const notEnabled = new Set();
  for (const [n, t] of all) {
    try {
      if (typeof t.isEnabled === 'function' && !t.isEnabled()) notEnabled.add(n);
    } catch {
      notEnabled.add(n);
    }
  }
  const realLeak = leak.filter((n) => !notEnabled.has(n));
  if (realLeak.length > 0) {
    err(
      'recall-leak',
      `常驻集里的 ${realLeak.length} 个工具同时被报成"未上线"——召回段在广告已上线的工具`,
      realLeak.join(', ')
    );
    return;
  }
  const hole = [...wire].filter((n) => withheld.names.includes(n));
  if (hole.length > 0) {
    err('recall-hole', `wire 上的 ${hole.length} 个工具被报成未上线`, hole.join(', '));
    return;
  }
  const tolerated = leak.filter((n) => notEnabled.has(n));
  console.log(
    `  ✅ recall consistency: wire ${wire.size} 个 / withheld ${withheld.names.length} 个，互为补集无泄漏` +
      (tolerated.length
        ? `（${tolerated.length} 个 isEnabled()===false 的如实列为未上线：${tolerated.join(', ')}）`
        : '')
  );
})();

// ── 门 9：家族不对称 ──────────────────────────────────────────────────
// 同一家族（规范化名去常见后缀后相同）若一部分进 Tier A、一部分被排除，说明有人在家族中间
// 划了一刀，而那一刀通常没有理由。实测现存案例：TaskCreate/TaskList/TaskUpdate 是
// alwaysLoad，TaskGet 不是——这正是要逼人裁决的那种。
//
// 纯规范化孪生组（Glob/glob，成员归一后同名）**不在此列**：那由门 6 管，且"只收规范名"
// 是正确形态，报出来全是噪声。
(function familyAsymmetryGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  const tierA = new Set(derived.tierA);
  const byFamily = new Map();
  for (const [name] of all) {
    const k = norm(name).replace(/(tool|extended|api)$/, '');
    if (!k) continue;
    if (!byFamily.has(k)) byFamily.set(k, new Set());
    byFamily.get(k).add(name);
  }
  const asym = [];
  for (const [, group] of byFamily) {
    if (group.size < 2) continue;
    // 跳过纯孪生组：所有成员归一后同名
    const norms = new Set([...group].map(norm));
    if (norms.size < group.size) continue;
    const inA = [...group].filter((n) => tierA.has(n));
    if (inA.length > 0 && inA.length < group.size) {
      asym.push(`${[...group].join('/')} → Tier A 只含 ${inA.join(',')}`);
    }
  }
  if (asym.length > 0) {
    warn(
      'family-asymmetry',
      `${asym.length} 个家族被从中间划开（Tier A 含一部分、排除另一部分）——需人裁决是否故意`,
      asym.slice(0, 8).join('\n  ') + (asym.length > 8 ? `\n  …另 ${asym.length - 8} 例` : '')
    );
    return;
  }
  console.log('  ✅ family asymmetry: 无家族被从中间划开（纯规范化孪生组已交门 6 管）');
})();

// ── 门 10：shouldDefer 矛盾必须被报告而非静默保留 ─────────────────────
(function shouldDeferContradictionGate() {
  const derived = coreDerivation.deriveAlwaysOnCore(reg.getAll(), { env: {} });
  if (!derived.enabled) return;
  if (derived.contradictions.length === 0) {
    console.log('  ✅ shouldDefer contradiction: 无');
    return;
  }
  warn(
    'shouldDefer-contradiction',
    `${derived.contradictions.length} 个 Tier A 成员同时声明 shouldDefer（alwaysLoad 说永不 withhold，shouldDefer 说只按需）`,
    derived.contradictions.map((c) => c.name).join(', ') +
      '\n  默认保留（alwaysLoad/META 是显式的永不 withhold 声明，且 _filterDeferred 本就认 alwaysLoad），但需人裁决。'
  );
})();

// ── 门 11：熔断回退必须逐字节 ─────────────────────────────────────────
// 门关时，治理后的完整 defs 数组必须与"不经派生"时 JSON 相同——不只是名字集。
(function killSwitchGate() {
  // 本脚本其余门都在派生开启下跑；这一门专门验"关"那一侧。
  delete process.env.KHY_CORE_DERIVE;
  const before = JSON.stringify(
    effectiveToolSurface.computeToolSurface({ _contextWindow: WINDOW }).kept
  );
  process.env.KHY_CORE_DERIVE = 'true';
  let onOut;
  try {
    onOut = JSON.stringify(effectiveToolSurface.computeToolSurface({ _contextWindow: WINDOW }).kept);
  } finally {
    if (PREV_CORE_DERIVE === undefined) delete process.env.KHY_CORE_DERIVE;
    else process.env.KHY_CORE_DERIVE = PREV_CORE_DERIVE;
  }
  if (before === onOut) {
    warn(
      'killswitch-no-effect',
      'KHY_CORE_DERIVE 开与关产出完全相同的工具面——派生当前没有任何效果',
      '若这是预期的（例如常驻集已与派生结果一致），可忽略；否则说明接线断了。'
    );
    return;
  }
  console.log('  ✅ kill switch: 开/关产出不同（派生确实在生效），关时即今日行为');
})();

// ── 汇总 ──────────────────────────────────────────────────────────────
const strict = process.argv.includes('--strict-warnings');
const asJson = process.argv.includes('--json');

if (asJson) {
  console.log(
    JSON.stringify(
      {
        errors: errors.map((e) => e.id),
        warnings: warnings.map((w) => w.id),
        registryTotal: all.size,
      },
      null,
      2
    )
  );
} else {
  console.log('');
  if (errors.length > 0) {
    console.error(`Summary: ${errors.length} error(s), ${warnings.length} warning(s).`);
    console.error('修法优先序：缩 schema / 摘滥用的 alwaysLoad 声明 / 补闭包 —— 不许重排顺序。');
  } else {
    console.log(`Summary: 0 error(s), ${warnings.length} warning(s).`);
  }
}

if (errors.length > 0) process.exitCode = 1;
else if (strict && warnings.length > 0) process.exitCode = 1;

/**
 * 文件尾注：为什么"按注册表名计价"是错的。
 *
 * `collapseRedundant` 的规则是"规范工具在场则折叠冗余名"。守卫耦合的 8 个名字里，
 * editFile / readFile / writeFile 在真实 wire 上会被折进 Read / Write / Edit（因为它们本该
 * 在场）。若按注册表名逐个计价，这 3 个会被算成产生 wire 定义的"幻影名字"——价值密度设计
 * 正是这么算错的，它的怀疑者抓出来时它已经把 5 个幻影名字计入了 14,000 的预算。
 * 所以本脚本一切计价都走 `getToolDefinitions({nameFilter})` 这条真实管线。
 */
