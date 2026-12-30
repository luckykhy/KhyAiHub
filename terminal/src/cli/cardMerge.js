'use strict';

/**
 * cardMerge.js — 「实体卡片 + 渐进式披露」输出系统的**合并策略**叶子。
 *
 * 谁要：两个既有循环的**可选**注入点消费本文件——
 *   ① `cli/tui/ink-components/ProcessGroup.js` 的 `groupTimeline(timeline, mergePolicy)`
 *      （transcript 时间线 → 渲染段；注入点是可选第二参，不传时走该文件里的既有内联实现）
 *   ② `services/domain/catalog/toolUseLoop/toolExecutionGroups.js` 的
 *      `projectToolExecution(input)` 的 `input.mergeRuns` / `input.mergePolicy`
 *      （扁平 steps → 相邻聚合 runs；注入点是 input bag 上的可选字段）
 * 两处都遵守同一条契约，但要把机制与证据分开说（2026-11-23 订正，对抗验收指出原
 * JSDoc 的宣称强于证据）：
 *
 *   **零破坏的机制**（这才是真正的保证）：两个注入点都是**可选的**——`groupTimeline`
 *   的第二参 `mergePolicy` 与 `projectToolExecution` 的 `input.mergeRuns`。调用方不传时，
 *   宿主函数**根本不 consult 本叶子**，走它自己那份未改动的内联实现。v1 无任何调用方
 *   传参（三个既有 `groupTimeline` 调用点都只传 1 参，已逐个 grep 确认），故本分支默认
 *   不可达。⇒ 零破坏靠的是「不可达」，不是「等价」。
 *
 *   **等价性的证据边界**（不要宣称比这更强）：本叶子的缺省策略是内联实现的**重新实现**，
 *   不是同一份代码。二者在「今日实际出现的 timeline 形状」上逐元素相等，由同目录
 *   cardMerge.test.js 的黄金判据钉住；但这不是代码共享，故不能推出「任意输入都相等」。
 *   已知分歧：`{kind:'tool'|'text'}` 形条目今日不出现在 timeline 里，缺省策略会把它并成
 *   一组而内联实现不认——这类输入若将来出现，必须先补进黄金判据再谈等价。
 *
 * 传了策略才走本叶子，且差异只发生在预期之处（类族细分 / 失败计数 / 加性元数据字段）。
 *
 * 分层（D1）：本文件落 `src/cli/` 根，**不 require 任何 `cli/tui/**`**
 * （避免 `cli/handlers/**` 反向依赖 `cli/tui/**` 的分层倒置；先例
 * `src/cli/modelChoiceGrouping.js`）。D1 → D2 合法，故 family 判据直接取
 * `services/domain/catalog/toolUseLoop/toolExecutionGroups.js` 的 `classifyToolFamily`
 * —— [DESIGN-ARCH-155] R6 禁新增第 5 张工具名表，这里**只做映射不做第四份词表**。
 *
 * 契约（照 toolExecutionGroups.js 的同款纪律）：
 *   - 纯叶子：零 IO（不碰文件系统 / 网络 / 子进程 / 标准流 / 时钟 / 随机数）。
 *   - 确定性：同一份输入 ⇒ 同一份输出；无缓存、无 env 读取。
 *   - **绝不抛**：任何输入异常都退化成「能渲染的最短合法结构」。两个注入点各自还有
 *     一层 try/catch 兜底，本叶子抛错也会让他们逐字节回落到内联实现。
 *
 * 合并判据（v1 已裁决）：
 *   - 同类 = 同 `kind`（kind 冻结 7 种，次序即渲染序）。
 *   - `tool` / `skill` / `mcp` 再按 `family`（classifyToolFamily）细分；
 *     `error` / `note` / `task` 只按 kind 合（失败要单独成组才看得见）。
 *   - `reasoning` 同类合并时 `durationMs` **求和**——只有思考时长可求和，
 *     工具耗时绝不求和（§3 R7 成文禁令；工具耗时在 totals 里只有 p50）。
 *   - 打断合并：任何 text / agent 散文条目。**失败项不打断**，而是计入分组的
 *     `failed` 并在折叠态仍可见（`ProcessGroup.js` 的 `isStepVisibleWhenFolded`
 *     已实现这一点，本叶子不重写它，只把 `failed` 计数喂上去）。
 *
 * ⚠ 零破坏：缺省策略（不传 policy）下 `kinds` 只有 `['tool','reasoning','text']`，
 * 正是今日 `groupTimeline` 实际处理的三种；其余条目照旧被丢弃。于是注册表缺失 /
 * 损坏 / 校验不过时，tool/reasoning/note/task 的渲染路径**根本不查注册表**，
 * 逐字节回到今日行为。**不得**把缺省策略改成「手写 defaults 简化子集」式的假回退。
 */

// ── 封闭集合：锁步判据的锚点 ───────────────────────────────────────────────
// 改这些集合必须同步 docs/10_规范/registry/CARD-REGISTRY.json 与
// core/scripts/ci/check-card-registry.js，否则守卫的红。这是 satisfies Record<Type, true>
// 的 JS 等价物。

/** kind 冻结 7 种，次序即渲染序（与 CARD-REGISTRY.json 的 kinds 同序）。 */
const CARD_KINDS = Object.freeze(['tool', 'skill', 'mcp', 'error', 'reasoning', 'note', 'task']);

/** 散文类：打断合并、自己成段。它们不是卡片，故不在 7 种 kind 里。 */
const PROSE_KINDS = Object.freeze(['text', 'agent']);

/** 会进「分组段」的 kind：相邻同类合并成一个组（reasoning 单独成段，见下）。 */
const RUN_KINDS = Object.freeze(['tool', 'skill', 'mcp', 'error', 'note', 'task']);

/** 这些 kind 在组内再按 classifyToolFamily 细分类族。 */
const FAMILY_KINDS = Object.freeze(['tool', 'skill', 'mcp']);

/** 缺省策略启用的 kind —— 恰好是今日 groupTimeline 实际处理的三种（黄金判据的锚）。 */
const LEGACY_TIMELINE_KINDS = Object.freeze(['tool', 'reasoning', 'text']);

/**
 * kind 别名折叠（mirror CARD-REGISTRY 的 kindAliases 裁决；本叶子**不读注册表**，
 * 否则注册表一坏就连合并都失效）。approval 不在此表：它是 lifecycle 而不是 kind
 * （approval → 所属 kind + lifecycle:pendingApproval + 加性字段 approval）。
 */
const KIND_ALIASES = Object.freeze({ notice: 'note', gateway: 'note' });

/** legacy timeline 的 type 名 → kind（`{type:'thinking'}` 即 reasoning）。 */
const TYPE_TO_KIND = Object.freeze({ tool: 'tool', thinking: 'reasoning', text: 'text' });

/** 相邻聚合粒度（toolExecutionGroups Pass 2 注入点用）。 */
const RUN_GRANULARITY = Object.freeze(['family', 'block', 'name']);

/**
 * v1 就绪的卡片策略：启用全部 7 种 kind + 两种散文、按类族细分、计失败、加元数据。
 * 调用方不必自己拼 policy（也免得拼错）。**今天没有任何调用方传它** —— 注入点先落地，
 * 面板接线不在 v1 范围内。
 */
const CARD_TIMELINE_POLICY = Object.freeze({
  kinds: Object.freeze([...CARD_KINDS, ...PROSE_KINDS]),
  familySplit: true,
  countFailed: true,
  annotate: true,
});

// ── family 判据（唯一出处：D2 纯叶子） ─────────────────────────────────────

let _classifyToolFamily = null;
try {
  const teg = require('../../../core/runtime/node/backend/src/services/domain/catalog/toolUseLoop/toolExecutionGroups');
  _classifyToolFamily =
    teg && typeof teg.classifyToolFamily === 'function' ? teg.classifyToolFamily : null;
} catch {
  // fail-soft：取不到分类器 ⇒ familySplit 静默失效（退化成只按 kind 合并，不猜族）。
  _classifyToolFamily = null;
}

// ── 内部小工具（全部纯函数） ───────────────────────────────────────────────

function _str(raw) {
  return raw == null ? '' : String(raw);
}

function _obj(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function _canonKind(raw) {
  const k = _str(raw).trim();
  if (!k) return '';
  return normalizeKind(TYPE_TO_KIND[k] || k);
}

// ── API ────────────────────────────────────────────────────────────────────

/**
 * normalizeKind — 任意 kind 原值 → 归一后的 kind。
 *
 * 7 种冻结 kind 原样返回；notice / gateway 折叠成 note（加性字段 severity /
 * channel:'gateway' 由生产方负责，本叶子只合并）；其余原样返回（未知 kind 由调用方
 * 决定去留 —— 缺省策略下它们被丢弃，与今日行为一致）。
 *
 * @param {*} raw
 * @returns {string}
 */
function normalizeKind(raw) {
  const k = _str(raw).trim();
  if (!k) return '';
  if (CARD_KINDS.includes(k)) return k;
  const hit = KIND_ALIASES[k];
  return hit || k;
}

/**
 * entryKind — 时间线条目的 kind。`kind` 优先，缺则回落 legacy 的 `type`。
 * @param {*} entry
 * @returns {string} 空串表示「这不是可合并条目」
 */
function entryKind(entry) {
  const bag = _obj(entry);
  if (!bag) return '';
  return _canonKind(bag.kind != null ? bag.kind : bag.type);
}

/**
 * payloadOf — 条目携带的卡片 / 工具载荷。
 *
 * legacy 形状是 `{type:'tool', tool}`；卡片形状是 `{kind:'skill', card}`；
 * 自描述卡片（`{kind:'skill', name:'…'}`，没有嵌套载荷）自己就是载荷。
 * @param {*} entry
 * @returns {object|null}
 */
function payloadOf(entry) {
  const bag = _obj(entry);
  if (!bag) return null;
  if (bag.tool) return bag.tool;
  if (bag.card) return bag.card;
  if (bag.kind != null && (bag.name || bag.title || bag.summary)) return bag;
  return null;
}

/**
 * isFailedEntry — 这一条算不算「失败项」。
 *
 * 判据（宽进而一致）：显式 `failed:true`、kind 为 error、lifecycle/status 落到
 * 六态里的 'error'、或工具结果带 isError/is_error/error/success===false
 * （与 ProcessGroup 的 isToolError 同口径，计数才和逐条图标对得上）。
 * 失败项**不打断**合并，只计入分组的 `failed`。
 *
 * @param {*} entry
 * @param {*} [payload]
 * @returns {boolean}
 */
function isFailedEntry(entry, payload) {
  const bag = _obj(entry) || {};
  const pay = _obj(payload) || payloadOf(entry) || {};
  if (bag.failed === true || pay.failed === true) return true;
  if (normalizeKind(bag.kind) === 'error') return true;
  const state = _str(
    bag.lifecycle != null ? bag.lifecycle : bag.status != null ? bag.status : pay.status
  );
  if (state === 'error') return true;
  const result = bag.result != null ? bag.result : pay.result;
  const r = _obj(result);
  return !!(r && (r.isError || r.is_error || r.error || r.success === false));
}

/**
 * familyOf — 载荷的 ToolFamily（只取有出处的那个分类器）。
 *
 * 返回 '' = 「不细分」：分类器不可得、或没有可分类的载荷（null / 非对象）。调用方据此
 * 把合并键退化成纯 kind，而不是猜一个族。
 * @param {*} payload
 * @returns {string}
 */
function familyOf(payload) {
  if (!_classifyToolFamily) return '';
  const pay = _obj(payload);
  // 没有载荷就没有可分类的身份 ⇒ 不细分（返回 ''，由调用方把合并键退化成纯 kind）。
  if (!pay) return '';
  try {
    return _str(_classifyToolFamily(pay.name || pay.toolName || pay.tool));
  } catch {
    return '';
  }
}

function _resolveTimelinePolicy(policy) {
  const p = _obj(policy);
  const listed = p && Array.isArray(p.kinds) ? p.kinds.map(_canonKind).filter(Boolean) : [];
  const kinds = listed.length ? [...new Set(listed)] : [...LEGACY_TIMELINE_KINDS];
  return {
    kindSet: new Set(kinds),
    familySplit: !!(p && p.familySplit === true),
    countFailed: !!(p && p.countFailed === true),
    annotate: !!(p && p.annotate === true),
  };
}

function _resolveRunPolicy(policy) {
  const p = _obj(policy);
  const explicit = !!p;
  const g = p && RUN_GRANULARITY.includes(p.granularity) ? p.granularity : 'family';
  if (g === 'block') return { explicit, granularity: g, keyOf: () => 'block' };
  if (g === 'name') return { explicit, granularity: g, keyOf: (s) => `name:${_str(s.name)}` };
  // 'family'（缺省）= 今日 toolExecutionGroups Pass 2 的内联判据：相邻且 family 相同才合。
  return { explicit, granularity: g, keyOf: (s) => `family:${_str(s.family)}` };
}

/**
 * groupTimeline — 时间线 → 渲染段（卡片合并策略的唯一入口）。
 *
 * 与 `ProcessGroup.groupTimeline` 同名同职责，但合并判据由 policy 裁决。**不传 policy
 * 时输出与该函数逐元素相等**（黄金判据），因为缺省策略只启用今日实际处理的三种 kind、
 * 不细分类族、不加任何附加字段。
 *
 * 段形状（缺省策略下与今日逐字节相同）：
 *   { type:'thinking', text, durationMs? }    reasoning 合并段（时长可求和）
 *   { type:'text', text }                     散文合并段（text / agent 各自成段）
 *   { type:'tools', tools:[…] }               kind 'tool' 的分组段
 * policy 开启 `annotate` 后才在段上附加 `kind` / `family` / `count` / `failed`
 * （加性字段，既有渲染器忽略未知字段）；非 tool 的 run kind 走
 *   { type:'group', kind, items:[…], count, failed? }
 *
 * @param {Array<object>} timeline
 * @param {object} [policy] 缺省 = 今日内联策略
 * @returns {Array<object>}
 */
function groupTimeline(timeline, policy) {
  const out = [];
  if (!Array.isArray(timeline)) {
    return out;
  }
  const p = _resolveTimelinePolicy(policy);
  let think = '';
  let thinkCount = 0;
  let thinkMs = 0; // 只累加**思考**时长（工具耗时绝不求和）
  const prose = new Map();
  let run = null;
  const closeRun = () => {
    if (!run) return;
    if (p.annotate) {
      const items = run.kind === 'tool' ? run.seg.tools : run.seg.items;
      run.seg.kind = run.kind;
      run.seg.count = items.length;
      if (run.failed > 0) run.seg.failed = run.failed;
      if (run.family) run.seg.family = run.family;
    }
    run = null;
  };
  const flushPhase = () => {
    if (think) {
      const seg = { type: 'thinking', text: think };
      if (thinkMs > 0) seg.durationMs = thinkMs;
      if (p.annotate) {
        seg.kind = 'reasoning';
        seg.count = thinkCount;
      }
      out.push(seg);
      think = '';
      thinkCount = 0;
      thinkMs = 0;
    }
    for (const k of PROSE_KINDS) {
      const t = prose.get(k);
      if (!t) continue;
      const seg = { type: 'text', text: t };
      if (p.annotate) seg.kind = k;
      out.push(seg);
    }
    prose.clear();
  };
  for (const e of timeline) {
    const kind = entryKind(e);
    const payload = payloadOf(e);
    if (RUN_KINDS.includes(kind) && p.kindSet.has(kind) && payload) {
      // 一个工具条目先收束当前文字/思考相，再延展或新开一个分组。
      flushPhase();
      const family = p.familySplit && FAMILY_KINDS.includes(kind) ? familyOf(payload) : '';
      const key = family ? `${kind}:${family}` : kind;
      if (!run || run.key !== key) {
        closeRun();
        const seg =
          kind === 'tool' ? { type: 'tools', tools: [] } : { type: 'group', kind, items: [] };
        run = { key, kind, family, seg, failed: 0 };
        out.push(seg);
      }
      if (kind === 'tool') run.seg.tools.push(payload);
      else run.seg.items.push(payload);
      if (p.countFailed && isFailedEntry(e, payload)) run.failed += 1;
      continue;
    }
    // 非 run 条目（散文 / 思考 / 空 / 未启用 / 未知）一律打断当前分组。
    closeRun();
    if (kind === 'reasoning' && p.kindSet.has(kind) && e && e.text) {
      think += e.text;
      thinkCount += 1;
      if (Number(e.durationMs) > 0) thinkMs += Number(e.durationMs); // 只累加真实时长
    } else if (PROSE_KINDS.includes(kind) && p.kindSet.has(kind) && e && e.text) {
      prose.set(kind, (prose.get(kind) || '') + e.text);
    }
    // 空 / 未启用 / 未知条目照旧丢弃（与今日 groupTimeline 一致）
  }
  closeRun();
  flushPhase();
  return out;
}

/**
 * planStepRuns — 扁平 steps → 相邻聚合 runs（toolExecutionGroups Pass 2 的注入点）。
 *
 * **不传 policy 时与该文件里既有的内联 Pass 2 逐元素相等**：run 形状就是
 * `{ family, members }`，判据就是「相邻且 family 相同」。显式传策略时才附加 `key`
 * 便于调用方观测（缺省时不附加，正是为了那条黄金判据）。
 *
 * 粒度（`policy.granularity`）：
 *   'family'（缺省）相邻且同 family 才合 —— 今日内联判据；
 *   'block'          相邻即合，不分类族 —— 与 ProcessGroup 的 tools 组同口径；
 *   'name'           相邻且同名才合（比 family 更细）。
 *
 * 绝不抛：steps 不是数组、单项不是对象都退化成最短合法结构。
 *
 * @param {Array<object>} steps 已解码的 ToolStep（本叶子不重新解码，交给 buildToolGroup）
 * @param {object} [policy]
 * @returns {Array<{family:string, members:object[]}>}
 */
function planStepRuns(steps, policy) {
  const list = Array.isArray(steps) ? steps : [];
  const p = _resolveRunPolicy(policy);
  const runs = [];
  const keys = [];
  for (const s of list) {
    const bag = _obj(s) || {};
    const key = p.keyOf(bag);
    const top = runs.length - 1;
    if (runs.length && keys[top] === key) {
      runs[top].members.push(s);
      continue;
    }
    const run = { family: _str(bag.family), members: [s] };
    if (p.explicit) run.key = key;
    runs.push(run);
    keys.push(key);
  }
  return runs;
}

module.exports = {
  CARD_KINDS,
  PROSE_KINDS,
  RUN_KINDS,
  FAMILY_KINDS,
  LEGACY_TIMELINE_KINDS,
  KIND_ALIASES,
  TYPE_TO_KIND,
  RUN_GRANULARITY,
  CARD_TIMELINE_POLICY,
  normalizeKind,
  entryKind,
  payloadOf,
  isFailedEntry,
  familyOf,
  groupTimeline,
  planStepRuns,
};
