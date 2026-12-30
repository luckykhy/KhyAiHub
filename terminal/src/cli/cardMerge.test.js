'use strict';

/**
 * cardMerge.test.js — 合并策略叶子的同行契约测试（node:test）。
 *
 * 钉住的东西，按重要性排：
 *   ① **黄金判据**：不传 policy 时，`cardMerge.groupTimeline` 的输出与今日内联策略
 *      （`tui/ink-components/ProcessGroup.js` 的 `groupTimeline`，同一进程里真调用）
 *      **逐元素相等**；`planStepRuns` 同理对照 `toolExecutionGroups.projectToolExecution`
 *      的 Pass 2 相邻聚合。另附一份**固定输入的字面快照**，防「两边一起漂」。
 *   ② 合并判据：同类合并、tool/skill/mcp 按 family 细分、text/agent 打断、
 *      失败项不打断且计入 `failed`、reasoning 时长求和（且只有思考时长求和）。
 *   ③ 传 policy 与不传 policy 的差异**只在预期之处**：card 段是 default 段的超集，
 *      附加键恰好是 `kind`/`family`/`count`/`failed`，一个不多一个不少。
 *   ④ 绝不抛：垃圾输入（null / 数字 / 嵌套 null / 循环引用 / 原型污染键）全部退化成
 *      最短合法结构。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const cardMerge = require('./cardMerge');
// 今日内联策略的真身（黄金判据的对照端）。只在测试里 require，生产路径不经过这里。
const ProcessGroup = require('./tui/ink-components/ProcessGroup');
const toolExecutionGroups = require('../../../core/runtime/node/backend/src/services/domain/catalog/toolUseLoop/toolExecutionGroups');

const {
  CARD_KINDS,
  PROSE_KINDS,
  CARD_TIMELINE_POLICY,
  normalizeKind,
  entryKind,
  payloadOf,
  isFailedEntry,
  familyOf,
  groupTimeline,
  planStepRuns,
} = cardMerge;

// ── 固定输入快照（字面量，不「看起来一样」） ────────────────────────────────

const SNAPSHOT_INPUT = [
  { type: 'text', text: '先看目录' },
  { type: 'tool', tool: { name: 'Glob' } },
  { type: 'tool', tool: { name: 'Read' } },
  { type: 'thinking', text: '想一下', durationMs: 120 },
  { type: 'thinking', text: '再想一下' },
  { type: 'text', text: '然后改' },
  { type: 'tool', tool: { name: 'Edit', result: { isError: true } } },
  { type: 'text', text: '收尾' },
];

// 手算的今日行为：thinking 在相内合并且**先于** text 输出；text 在相内拼接；
// 一个 thinking/text 条目就结束当前 tools 组（下一条工具另起一组）。
const SNAPSHOT_EXPECTED = [
  { type: 'text', text: '先看目录' },
  { type: 'tools', tools: [{ name: 'Glob' }, { name: 'Read' }] },
  { type: 'thinking', text: '想一下再想一下', durationMs: 120 },
  { type: 'text', text: '然后改' },
  { type: 'tools', tools: [{ name: 'Edit', result: { isError: true } }] },
  { type: 'text', text: '收尾' },
];

// ── ① 黄金判据 ─────────────────────────────────────────────────────────────

test('golden: no policy reproduces today inline groupTimeline element-for-element', () => {
  const cases = [
    [],
    null,
    undefined,
    'not-an-array',
    [{ type: 'text', text: 'a' }],
    [{ type: 'tool', tool: { name: 'Read' } }],
    [{ type: 'tool' }, { type: 'tool', tool: null }, { type: 'divider' }, null, { type: 'text' }],
    [{ type: 'thinking', text: '', durationMs: 500 }, { type: 'thinking', text: 'x', durationMs: 0 }],
    [
      { type: 'thinking', text: 'a', durationMs: '150' },
      { type: 'thinking', text: 'b', durationMs: -5 },
    ],
    [
      { type: 'tool', tool: { name: 'Read' } },
      { type: 'text', text: '' },
      { type: 'tool', tool: { name: 'Read' } },
    ],
    SNAPSHOT_INPUT,
  ];
  // ⚠ 这个数组只收「缺省策略与内联实现真的相等」的输入。`kind` 形条目**不在这里**——
  //    它们今日不出现在 timeline 里，且两条路对它们的处理已经不同（见下面那条
  //    「known divergence」测试）。把它们塞进来会让本测试变红，而那正是原先
  //    「逐元素相等」宣称过强的根源：拿一个漏掉了分歧输入的数组去证明一般命题。
  for (let i = 0; i < cases.length; i += 1) {
    const legacy = ProcessGroup.groupTimeline(cases[i]);
    assert.deepStrictEqual(groupTimeline(cases[i]), legacy, `case #${i}`);
    // 显式传 null / {} 也必须等价（policy 缺省 = 既有内联策略）
    assert.deepStrictEqual(groupTimeline(cases[i], null), legacy, `case #${i} null policy`);
    assert.deepStrictEqual(groupTimeline(cases[i], {}), legacy, `case #${i} empty policy`);
  }
});

// 2026-11-23 对抗验收补：把已知分歧**显式钉住**。
// 作用不是宣称等价，而是让「分歧一旦变化」立刻有测试红——否则将来有人改缺省策略
// 让 kind 形条目也变得相等，不会有任何信号；反之若分歧扩大，也同样看得见。
test('golden: kind-shaped entries diverge — pinned as a known divergence, not as equality', () => {
  const toolKind = [{ kind: 'tool', tool: { name: 'Read' } }];
  assert.deepStrictEqual(groupTimeline(toolKind), [{ type: 'tools', tools: [{ name: 'Read' }] }]);
  assert.deepStrictEqual(ProcessGroup.groupTimeline(toolKind), []);
  const textKind = [{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }];
  assert.notDeepStrictEqual(groupTimeline(textKind), ProcessGroup.groupTimeline(textKind));
});

test('golden: fixed snapshot input pins today behaviour literally', () => {
  assert.deepStrictEqual(groupTimeline(SNAPSHOT_INPUT), SNAPSHOT_EXPECTED);
  assert.deepStrictEqual(ProcessGroup.groupTimeline(SNAPSHOT_INPUT), SNAPSHOT_EXPECTED);
});

test('golden: planStepRuns default equals the inline Pass 2 of projectToolExecution', () => {
  const steps = [
    { id: 'a', name: 'Read', family: 'read', status: 'success' },
    { id: 'b', name: 'Read', family: 'read', status: 'success' },
    { id: 'c', name: 'Edit', family: 'edit', status: 'success' },
    { id: 'd', name: 'Bash', family: 'shell', status: 'error' },
    { id: 'e', name: 'Bash', family: 'shell', status: 'error' },
  ];
  // 对照端 1：既有内联判据的逐字复刻（相邻且 family 相同才合）。
  const inline = [];
  for (const s of steps) {
    const last = inline[inline.length - 1];
    if (last && last.family === s.family) last.members.push(s);
    else inline.push({ family: s.family, members: [s] });
  }
  assert.deepStrictEqual(planStepRuns(steps), inline);

  // 对照端 2：真函数 —— projectToolExecution 不传 groups 时走的就是 Pass 2。
  const projection = toolExecutionGroups.projectToolExecution({ steps });
  assert.deepStrictEqual(
    projection.groups.map((g) => g.stepIds),
    planStepRuns(steps).map((r) => r.members.map((m) => m.id))
  );
  // 缺省时 run 形状就是 { family, members }（不附加 key，正是为了上面这条逐元素相等）。
  for (const run of planStepRuns(steps)) {
    assert.deepStrictEqual(Object.keys(run).sort(), ['family', 'members']);
  }
});

// ── ② 合并判据 ─────────────────────────────────────────────────────────────

test('same kind merges; a failed item does not break the run and is counted', () => {
  const timeline = [
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'tool', tool: { name: 'Read', result: { isError: true } } },
    { type: 'tool', tool: { name: 'Read' } },
  ];
  const out = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  assert.equal(out.length, 1, '同类相邻必须合成一个分组段');
  assert.equal(out[0].type, 'tools');
  assert.equal(out[0].kind, 'tool');
  assert.equal(out[0].count, 3);
  assert.equal(out[0].failed, 1, '失败项计入 failed');
  // 失败项的载荷仍在 members 里（折叠态仍可见由 ProcessGroup.isStepVisibleWhenFolded 负责）。
  assert.equal(out[0].tools.length, 3);
  assert.equal(out[0].tools[1].result.isError, true);
});

test('tool/skill/mcp are subdivided by family', () => {
  const timeline = [
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'tool', tool: { name: 'Edit' } },
    { type: 'tool', tool: { name: 'Read' } },
    { kind: 'skill', card: { name: 'Read' } },
  ];
  const out = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  assert.deepEqual(
    out.map((s) => [s.type, s.kind, s.family]),
    [
      ['tools', 'tool', 'read'],
      ['tools', 'tool', 'edit'],
      ['tools', 'tool', 'read'],
      ['group', 'skill', 'read'],
    ]
  );
  // familySplit 关掉时退化成只按 kind 合（今日口径）。
  const coarse = groupTimeline(timeline, { kinds: ['tool', 'skill'], annotate: true });
  assert.equal(coarse.length, 2);
  assert.equal(coarse[0].count, 3);
});

test('any text/agent prose entry breaks the merge', () => {
  const timeline = [
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'text', text: '解释一句' },
    { type: 'tool', tool: { name: 'Read' } },
    { kind: 'agent', text: '子代理说' },
    { type: 'tool', tool: { name: 'Read' } },
  ];
  const out = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  assert.deepEqual(
    out.map((s) => s.type),
    ['tools', 'text', 'tools', 'text', 'tools']
  );
  // 缺省策略下 agent 不在启用集里 —— 照旧被丢弃（与今日一致）。
  const legacyish = groupTimeline(timeline);
  assert.deepEqual(
    legacyish.map((s) => s.type),
    ['tools', 'text', 'tools', 'tools']
  );
});

test('reasoning duration sums, and only reasoning duration sums', () => {
  const timeline = [
    { type: 'tool', tool: { name: 'Bash', durationMs: 900 } },
    { type: 'thinking', text: 'a', durationMs: 100 },
    { type: 'thinking', text: 'b', durationMs: 250 },
    { type: 'thinking', text: 'c', durationMs: 0 },
    { type: 'thinking', text: 'd', durationMs: -5 },
    { type: 'thinking', text: 'e' },
  ];
  const out = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  const think = out.filter((s) => s.type === 'thinking');
  assert.equal(think.length, 1, '同一相内的 reasoning 合并成一段');
  assert.equal(think[0].text, 'abcde');
  assert.equal(think[0].durationMs, 350, '只累加 >0 的真实思考时长');
  assert.equal(think[0].count, 5);
  // 工具耗时绝不出现在任何汇总字段里（§3 R7 成文禁令）。
  for (const seg of out) {
    if (seg.type !== 'thinking') assert.equal(seg.durationMs, undefined);
  }
  assert.equal(out[0].tools[0].durationMs, 900, '工具载荷原样搬运，不被改写');
});

// ── ③ 差异只在预期之处 ─────────────────────────────────────────────────────

test('card policy is a strict superset of the default output, with exactly the documented keys', () => {
  const timeline = [
    { type: 'text', text: 'x' },
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'thinking', text: 't', durationMs: 40 },
    { type: 'text', text: 'y' },
  ];
  const plain = groupTimeline(timeline);
  const card = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  assert.equal(card.length, plain.length, '同 kind 同 family ⇒ 段数不变');
  const expectedExtra = [
    ['kind'],
    ['count', 'family', 'kind'],
    ['count', 'kind'],
    ['kind'],
  ];
  for (let i = 0; i < plain.length; i += 1) {
    assert.equal(card[i].type, plain[i].type);
    for (const k of Object.keys(plain[i])) {
      assert.deepStrictEqual(card[i][k], plain[i][k], `segment #${i} key ${k} must be unchanged`);
    }
    const extra = Object.keys(card[i])
      .filter((k) => !(k in plain[i]))
      .sort();
    assert.deepStrictEqual(extra, expectedExtra[i].sort(), `segment #${i} extra keys`);
  }
});

test('the only expected divergence with a policy is family subdivision of runs', () => {
  const timeline = [
    { type: 'tool', tool: { name: 'Read' } },
    { type: 'tool', tool: { name: 'Edit' } },
  ];
  assert.equal(groupTimeline(timeline).length, 1, '今日：一相一个 tools 组');
  assert.equal(groupTimeline(timeline, CARD_TIMELINE_POLICY).length, 2, '卡片策略：按 family 拆');
});

// ── kind / 别名 / 判据 ──────────────────────────────────────────────────────

test('kind vocabulary is the frozen seven, in render order', () => {
  assert.deepStrictEqual([...CARD_KINDS], ['tool', 'skill', 'mcp', 'error', 'reasoning', 'note', 'task']);
  assert.deepStrictEqual([...PROSE_KINDS], ['text', 'agent']);
  // prose 与卡片 kind 不相交（散文不是卡片）。
  for (const k of PROSE_KINDS) assert.equal(CARD_KINDS.includes(k), false);
});

test('notice/gateway fold onto note; approval is a lifecycle not a kind', () => {
  assert.equal(normalizeKind('notice'), 'note');
  assert.equal(normalizeKind('gateway'), 'note');
  assert.equal(normalizeKind('tool'), 'tool');
  assert.equal(normalizeKind('mystery'), 'mystery', '未知 kind 原样返回，由调用方决定去留');
  assert.equal(entryKind({ type: 'thinking' }), 'reasoning');
  assert.equal(entryKind({ type: 'tool' }), 'tool');
  assert.equal(entryKind({ kind: 'notice' }), 'note');
  assert.equal(entryKind(null), '');
  assert.equal(entryKind(42), '');
});

test('the family classifier is the live D2 leaf, not a fallback subset', () => {
  // 这条断言守的是 require 路径：路径写错时 fail-soft 会静默关掉 familySplit。
  assert.equal(familyOf({ name: 'Read' }), 'read');
  assert.equal(familyOf({ name: 'Notebook_Edit' }), 'edit');
  assert.equal(familyOf({ name: 'WebSearch' }), 'web');
  assert.equal(familyOf({ name: 'bash' }), 'shell');
  assert.equal(familyOf({ name: 'no_such_tool_xyz' }), 'other');
  assert.equal(familyOf({}), 'other');
  assert.equal(familyOf(null), '');
});

test('failed judgement is wide but consistent with the per-step icons', () => {
  assert.equal(isFailedEntry({ kind: 'error' }), true);
  assert.equal(isFailedEntry({ type: 'tool', tool: { result: { isError: true } } }), true);
  assert.equal(isFailedEntry({ type: 'tool', tool: { result: { success: false } } }), true);
  assert.equal(isFailedEntry({ kind: 'tool', lifecycle: 'error' }), true);
  assert.equal(isFailedEntry({ kind: 'tool', lifecycle: 'cancelled' }), false);
  assert.equal(isFailedEntry({ kind: 'tool', lifecycle: 'pendingApproval' }), false);
  assert.equal(isFailedEntry({ type: 'tool', tool: { result: { ok: true } } }), false);
  assert.equal(isFailedEntry(null), false);
});

// ── planStepRuns 粒度 ──────────────────────────────────────────────────────

test('planStepRuns granularity: family (default) / block / name', () => {
  const steps = [
    { id: 'a', name: 'Read', family: 'read', status: 'success' },
    { id: 'b', name: 'Read', family: 'read', status: 'success' },
    { id: 'c', name: 'Edit', family: 'edit', status: 'success' },
    { id: 'd', name: 'Bash', family: 'shell', status: 'error' },
  ];
  const ids = (runs) => runs.map((r) => r.members.map((m) => m.id));
  assert.deepEqual(ids(planStepRuns(steps)), [['a', 'b'], ['c'], ['d']]);
  assert.deepEqual(ids(planStepRuns(steps, { granularity: 'block' })), [['a', 'b', 'c', 'd']]);
  assert.deepEqual(ids(planStepRuns(steps, { granularity: 'name' })), [['a', 'b'], ['c'], ['d']]);
  assert.deepEqual(ids(planStepRuns(steps, { granularity: 'nonsense' })), [['a', 'b'], ['c'], ['d']]);
  // 显式传策略才附加 key（缺省不附加，见黄金判据）。
  assert.equal(planStepRuns(steps, { granularity: 'block' })[0].key, 'block');
  assert.equal('key' in planStepRuns(steps)[0], false);
});

test('planStepRuns never throws on garbage', () => {
  for (const bad of [null, undefined, 42, 'x', {}, [null], [1], [[]]]) {
    assert.doesNotThrow(() => planStepRuns(bad));
  }
  assert.deepStrictEqual(planStepRuns(null), []);
  assert.deepStrictEqual(planStepRuns([null]).map((r) => r.members), [[null]]);
});

// ── ④ 绝不抛 ──────────────────────────────────────────────────────────────

test('groupTimeline never throws and always returns an array', () => {
  const cyclic = { type: 'tool', tool: { name: 'Read' } };
  cyclic.self = cyclic;
  const junk = [
    null,
    undefined,
    42,
    'x',
    {},
    [null],
    [1],
    [''],
    [{ type: 'tool', tool: 'not-an-object' }],
    [{ type: 'tool', tool: { name: 'Read' } }, cyclic],
    [{ kind: 'tool' }],
    [{ kind: 'skill' }],
    [{ kind: 'note', card: { name: 'n' } }],
    [{ kind: 'task', card: { name: 't' } }],
    [{ kind: 'error', card: { name: 'boom' } }],
    [{ kind: 'mystery', card: { name: '?' } }],
    Object.create(null),
  ];
  for (const bad of junk) {
    for (const policy of [undefined, null, {}, CARD_TIMELINE_POLICY, { kinds: 'nope' }]) {
      const out = groupTimeline(bad, policy);
      assert.ok(Array.isArray(out));
    }
  }
});

test('payloads are carried by reference, never rewritten', () => {
  const tool = { name: 'Read', result: { isError: true } };
  const card = { name: 'pdf', family: 'other' };
  const out = groupTimeline(
    [
      { type: 'tool', tool },
      { kind: 'skill', card },
    ],
    CARD_TIMELINE_POLICY
  );
  assert.equal(out[0].tools[0], tool);
  assert.equal(out[1].items[0], card);
  assert.deepStrictEqual(tool, { name: 'Read', result: { isError: true } });
  assert.deepStrictEqual(card, { name: 'pdf', family: 'other' });
});

test('garbage timeline is not mutated and prose order is preserved', () => {
  const timeline = [
    { type: 'text', text: 'a' },
    { kind: 'agent', text: 'b' },
    { type: 'text', text: 'c' },
  ];
  const frozen = JSON.parse(JSON.stringify(timeline));
  const out = groupTimeline(timeline, CARD_TIMELINE_POLICY);
  assert.deepStrictEqual(timeline, frozen);
  // 同一散文 kind 的相邻条目照旧拼接（text 的行为与今日逐字节一致），不同 kind 各自成段；
  // 二者都在工具组之前输出，段序即出现序。
  assert.deepEqual(
    out.map((s) => [s.type, s.kind, s.text]),
    [
      ['text', 'text', 'ac'],
      ['text', 'agent', 'b'],
    ]
  );
});
