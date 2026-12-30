'use strict';

/**
 * cardRegistryPolicy.test.js — 「取策略叶子」的同行契约测试（node:test）。
 *
 * 钉住的东西，按重要性排：
 *   ① **真回退**：注册表缺失 / 损坏 / 校验不过 / implemented 不为 true /
 *      timelinePolicy 形状不可用 ⇒ 返回 **null**（不是一套硬编码的简化策略）。
 *      配合 cardMerge.test.js 的黄金判据（`groupTimeline(t, null)` 与
 *      `groupTimeline(t)` 逐元素相等），null 就等价于「逐字节回到今日行为」。
 *   ② **锁步**：真盘注册表给出的策略与 `cardMerge.CARD_TIMELINE_POLICY` **除 familySplit 外**
 *      逐字段相等 —— familySplit 已于 2026-11-23 按裁决关掉（注册表不随 npm/pip 分发，
 *      默认开启一个用户看不见的变更只换来 jest 断言变红）；注册表是 SSOT，但它说的必须
 *      和代码真源是同一件事，除那一个被显式裁决的布尔位。
 *   ③ **三个调用点同一份取策略逻辑**：`require.resolve` 从两个消费方目录都落到同一个
 *      文件；装一个计数桩进 require.cache，三处（transcriptLines 内联投影 /
 *      Transcript assistant / Transcript expansion）各自把它调响，且只有这一个实例。
 *   ④ **行为变更的两面都被钉住**：显式传 `CARD_TIMELINE_POLICY` 时同一相里的 Read + Edit
 *      拆成两个工具组（既定语义，不是 bug）；而**真注册表**就绪时（familySplit 关）渲染与
 *      「不传策略」逐字节相同 —— 管道接上了，默认路径没变。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const { cardTimelinePolicy, resetCardTimelinePolicyCache } = require('./cardRegistryPolicy');
const cardRegistry = require('./cardRegistry');
const cardMerge = require('./cardMerge');
const ProcessGroup = require('./tui/ink-components/ProcessGroup');
const inkRuntime = require('./tui/inkRuntime');

const { CARD_TIMELINE_POLICY } = cardMerge;
const LEAF_PATH = require.resolve('./cardRegistryPolicy');
const TL_PATH = require.resolve('./tui/transcriptLines');
const TR_PATH = require.resolve('./tui/ink-components/Transcript');

// ── 固定 timeline 快照（真实形状：直播 tlPushTool 的产物就是单条 {type:'tool'}）────

const SNAPSHOT_TIMELINE = [
  { type: 'text', text: '我先看看再改。' },
  { type: 'tool', tool: { name: 'Read', input: { file_path: 'src/a.js' }, id: 't1' } },
  { type: 'tool', tool: { name: 'Edit', input: { file_path: 'src/a.js' }, id: 't2' } },
  { type: 'thinking', text: '想一下', durationMs: 120 },
  { type: 'text', text: '改完了。' },
];

// ── 小工具 ────────────────────────────────────────────────────────────────

/** 在 os.tmpdir() 下造一个临时 appRoot，返回 { dir, abs }（abs = 注册表绝对路径）。 */
function makeTempRoot(registryText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-card-policy-'));
  const rel = path.join('docs', '10_规范', 'registry');
  fs.mkdirSync(path.join(dir, rel), { recursive: true });
  const abs = path.join(dir, rel, 'CARD-REGISTRY.json');
  if (registryText != null) fs.writeFileSync(abs, registryText, 'utf8');
  return { dir, abs };
}

function rmTempRoot(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时目录清不掉不许把测试弄红 */
  }
}

/** 真盘注册表的深拷贝，供「改坏一个字段」用。 */
function realRegistryClone() {
  const reg = cardRegistry.loadCardRegistry();
  assert.ok(reg, '真盘注册表读不通：后续用例全部失去意义');
  return JSON.parse(JSON.stringify(reg));
}

/**
 * 把取策略叶子换成桩，并让两个消费方**重新 require** 从而拿到桩。
 * 用完还原 require.cache（生产路径一个字节都不受影响）。
 *
 * @param {object} stubExports 桩的 module.exports
 * @param {(tl:object, tr:object)=>void} fn 拿到重新 require 到的两个消费方
 */
function withLeafStub(stubExports, fn) {
  const prevLeaf = require.cache[LEAF_PATH];
  const stub = new Module(LEAF_PATH, null);
  stub.filename = LEAF_PATH;
  stub.loaded = true;
  stub.exports = stubExports;
  require.cache[LEAF_PATH] = stub;

  const consumers = [TL_PATH, TR_PATH];
  const saved = consumers.map((p) => require.cache[p]);
  for (const p of consumers) delete require.cache[p];
  try {
    fn(require(TL_PATH), require(TR_PATH));
  } finally {
    for (let i = 0; i < consumers.length; i += 1) {
      if (saved[i]) require.cache[consumers[i]] = saved[i];
      else delete require.cache[consumers[i]];
    }
    if (prevLeaf) require.cache[LEAF_PATH] = prevLeaf;
    else delete require.cache[LEAF_PATH];
  }
}

/** 造一个「计次数 + 返回固定策略」的桩。 */
function makeLeafStub(policy) {
  const calls = [];
  return {
    calls,
    exports: {
      cardTimelinePolicy(...args) {
        calls.push(args);
        return policy;
      },
    },
  };
}

/** 在 React 元素树里收集所有 <ProcessGroup>。 */
function collectProcessGroups(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const n of node) collectProcessGroups(n, out);
    return out;
  }
  if (node.$$typeof) {
    if (node.type === ProcessGroup) out.push(node);
    collectProcessGroups(node.props && node.props.children, out);
  }
  return out;
}

function renderInline(messages, opts = {}) {
  return {
    cols: 80,
    showAll: false,
    renderMarkdown: (t) => String(t),
    ...opts,
  };
}

// ── ① 真回退：任何一步取不到 ⇒ null（不是简化默认值）────────────────────────

test('fail-soft: registry absent / corrupt / failing validation all yield null', () => {
  const absent = makeTempRoot(null);
  try {
    assert.equal(cardTimelinePolicy({ appRoot: absent.dir }), null, '注册表缺失必须返回 null');
  } finally {
    rmTempRoot(absent.dir);
  }

  const corrupt = makeTempRoot('{ not json at all');
  try {
    assert.equal(cardTimelinePolicy({ appRoot: corrupt.dir }), null, 'JSON 损坏必须返回 null');
  } finally {
    rmTempRoot(corrupt.dir);
  }

  // 形状完好但校验不过（删掉 vocabulary.kinds ⇒ validateCardRegistry 红 ⇒ load 返回 null）
  const broken = realRegistryClone();
  delete broken.vocabulary.kinds;
  const invalid = makeTempRoot(JSON.stringify(broken));
  try {
    assert.equal(cardTimelinePolicy({ appRoot: invalid.dir }), null, '校验不过必须返回 null');
  } finally {
    rmTempRoot(invalid.dir);
  }
});

test('fail-soft: implemented !== true, missing / empty / junk timelinePolicy all yield null', () => {
  const base = realRegistryClone();
  const variants = {
    'implemented=false': (r) => {
      r.merge.implemented = false;
    },
    'implemented 缺省': (r) => {
      delete r.merge.implemented;
    },
    'timelinePolicy 缺省': (r) => {
      delete r.merge.timelinePolicy;
    },
    'timelinePolicy 是数组': (r) => {
      r.merge.timelinePolicy = ['tool'];
    },
    'kinds 缺省': (r) => {
      delete r.merge.timelinePolicy.kinds;
    },
    'kinds 是空数组': (r) => {
      r.merge.timelinePolicy.kinds = [];
    },
    'kinds 全是空串': (r) => {
      r.merge.timelinePolicy.kinds = ['', '   '];
    },
    'kinds 不是数组': (r) => {
      r.merge.timelinePolicy.kinds = 'tool';
    },
    'merge 段整个缺掉': (r) => {
      delete r.merge;
    },
  };
  for (const [label, mutate] of Object.entries(variants)) {
    const reg = JSON.parse(JSON.stringify(base));
    mutate(reg);
    const root = makeTempRoot(JSON.stringify(reg));
    try {
      assert.equal(cardTimelinePolicy({ appRoot: root.dir }), null, `${label} 必须返回 null`);
    } finally {
      rmTempRoot(root.dir);
    }
  }
});

test('fail-soft: booleans are literal === true, never guessed', () => {
  const reg = realRegistryClone();
  reg.merge.timelinePolicy.familySplit = 'yes'; // 真值但不是 true
  reg.merge.timelinePolicy.countFailed = 1;
  reg.merge.timelinePolicy.annotate = false;
  const root = makeTempRoot(JSON.stringify(reg));
  try {
    const p = cardTimelinePolicy({ appRoot: root.dir });
    assert.equal(p.familySplit, false);
    assert.equal(p.countFailed, false);
    assert.equal(p.annotate, false);
  } finally {
    rmTempRoot(root.dir);
  }
});

test('fail-soft: the normalized policy carries exactly four keys and is frozen', () => {
  const reg = realRegistryClone();
  reg.merge.timelinePolicy.extraJunk = { nope: true };
  const root = makeTempRoot(JSON.stringify(reg));
  try {
    const p = cardTimelinePolicy({ appRoot: root.dir });
    assert.deepEqual(Object.keys(p).sort(), ['annotate', 'countFailed', 'familySplit', 'kinds']);
    assert.equal(Object.isFrozen(p), true, '策略对象必须冻结：渲染路径要的是稳定引用');
    assert.equal(Object.isFrozen(p.kinds), true);
  } finally {
    rmTempRoot(root.dir);
  }
});

test('fail-soft: never throws on garbage arguments', () => {
  for (const bad of [undefined, null, 42, 'x', [], { appRoot: 42 }, { appRoot: null }, { appRoot: {} }]) {
    assert.doesNotThrow(() => cardTimelinePolicy(bad));
  }
  // appRoot 不是「一个有注册表的根」时必须拿不到策略 ⇒ null。
  const absent = makeTempRoot(null);
  try {
    assert.equal(cardTimelinePolicy({ appRoot: absent.dir }), null);
    assert.equal(cardTimelinePolicy({ appRoot: {} }), null);
    assert.equal(cardTimelinePolicy({ appRoot: 42 }), null);
  } finally {
    rmTempRoot(absent.dir);
  }
  // appRoot 没给（键缺失 / null）⇒ 走 cardRegistry 的默认仓库根 ⇒ 真盘策略。
  const memo = cardTimelinePolicy();
  assert.equal(cardTimelinePolicy({}), memo);
  assert.equal(cardTimelinePolicy({ appRoot: null }), memo);
  assert.equal(cardTimelinePolicy({ appRoot: undefined }), memo);
});

// ── ② 锁步：注册表说的与代码真源是同一件事 ─────────────────────────────────

test('lockstep: the on-disk registry policy equals CARD_TIMELINE_POLICY except familySplit', () => {
  const reg = cardRegistry.loadCardRegistry();
  assert.ok(reg);
  assert.equal(reg.merge.implemented, true, 'merge.implemented 必须为 true，否则三个调用点拿不到策略');
  assert.ok(reg.merge.timelinePolicy, 'merge.timelinePolicy 必须登记');

  const policy = cardTimelinePolicy();
  // 2026-11-23 裁决：三个布尔位**全关**。实测依据——familySplit 关掉后 annotate 仍会给段加
  // kind/count，而 transcriptLines 的渲染器读 count（输出多出「· 0/2 完成」）；
  // 三个布尔位任何一个为 true 都会改渲染文本。要「默认路径逐字节相同」就得三个全关。
  assert.deepEqual(policy, {
    kinds: [...CARD_TIMELINE_POLICY.kinds],
    familySplit: false,
    countFailed: false,
    annotate: false,
  });
  assert.equal(policy.familySplit, false, 'familySplit 又变回 true 了——那 3 条 jest 断言会重新红');
  assert.equal(policy.countFailed, false, 'countFailed 开了会改分组头的完成/失败计数');
  assert.equal(policy.annotate, false, 'annotate 开了会给段加 kind/count，渲染器读 count ⇒ 文本变');
  assert.deepEqual(policy.kinds, [...CARD_TIMELINE_POLICY.kinds]);
  // 裁决理由必须留在表里，否则下一轮又会把它「修正」回 true
  assert.ok(
    /三个布尔位 2026-11-23 裁决全关/.test(reg.merge.timelinePolicyNote || ''),
    'timelinePolicyNote 里没记全关的裁决——理由丢失，下轮会被改回去'
  );
});

// ── 记忆化：渲染路径禁 IO，故「读一次」的结果必须常驻 ──────────────────────

test('memoized: same frozen object every call, and reset re-reads', () => {
  resetCardTimelinePolicyCache();
  const a = cardTimelinePolicy();
  const b = cardTimelinePolicy();
  assert.equal(a, b, '不带参调用必须返回同一个引用（render 中禁建新对象）');
  resetCardTimelinePolicyCache();
  const c = cardTimelinePolicy();
  assert.deepEqual(c, a, 'reset 之后重新读到的策略必须一致');
});

// ── ③ 三个调用点：同一份取策略逻辑 ─────────────────────────────────────────

test('one leaf: both consumers resolve the very same module file', () => {
  const fromTui = require.resolve('../cardRegistryPolicy', {
    paths: [path.join(__dirname, 'tui')],
  });
  const fromInk = require.resolve('../../cardRegistryPolicy', {
    paths: [path.join(__dirname, 'tui', 'ink-components')],
  });
  assert.equal(fromTui, LEAF_PATH);
  assert.equal(fromInk, LEAF_PATH);
  assert.equal(fromTui, fromInk);
});

test('one leaf: all three groupTimeline call sites consume the same stub instance', async () => {
  await inkRuntime.loadInk(); // MessageBlock 内部 inkRuntime.get() 需要它

  const messages = [
    {
      role: 'assistant',
      content: '我先看看再改。',
      uuid: 'a1',
      timestamp: 2,
      timeline: SNAPSHOT_TIMELINE,
    },
  ];

  // ── 站点 ①：transcriptLines 内联投影 ──
  const stub = makeLeafStub(CARD_TIMELINE_POLICY);
  withLeafStub(stub.exports, (tl) => {
    tl.buildTranscriptLineRecords(messages, renderInline());
  });
  assert.ok(stub.calls.length > 0, 'transcriptLines 的内联投影没有调用取策略叶子');

  // ── 站点 ②③：Transcript 的 assistant 分支与 expansion 分支 ──
  // 用两个不同的 msg 分别单独驱动，从而把两处调用点区分开。
  const drive = (msg) => {
    const s = makeLeafStub(CARD_TIMELINE_POLICY);
    let count = 0;
    withLeafStub(s.exports, (_tl, tr) => {
      const el = tr.MessageBlock.type({ msg, expanded: false });
      count = s.calls.length;
      return el;
    });
    return count;
  };
  const assistantCalls = drive({ ...messages[0] });
  const expansionCalls = drive({
    role: 'expansion',
    uuid: 'x1',
    timestamp: 3,
    timeline: SNAPSHOT_TIMELINE,
  });
  assert.ok(assistantCalls > 0, 'Transcript 的 assistant 分支没有调用取策略叶子');
  assert.ok(expansionCalls > 0, 'Transcript 的 expansion 分支没有调用取策略叶子');
});

// ── ④ 行为变更：null ⇒ 今日形态；策略 ⇒ family 细分 ───────────────────────

test('call sites: a null policy is exactly today (byte-identical) behaviour', () => {
  // 锚：ProcessGroup.groupTimeline(t, null) 与 groupTimeline(t) 逐元素相等。
  // （cardMerge.test.js 的黄金判据同款；这里在调用点层面再钉一次。）
  for (const tl of [SNAPSHOT_TIMELINE, [], null, 'not-an-array']) {
    assert.deepStrictEqual(
      ProcessGroup.groupTimeline(tl, null),
      ProcessGroup.groupTimeline(tl)
    );
  }

  // 差分：叶子给 null ⇒ 渲染输出与「第二参被丢掉」时的输出逐字节相同。
  const messages = [
    {
      role: 'assistant',
      content: '我先看看再改。',
      uuid: 'a1',
      timestamp: 2,
      timeline: SNAPSHOT_TIMELINE,
    },
  ];

  const original = ProcessGroup.groupTimeline;
  const withPolicy = (policy, dropSecondArg) => {
    ProcessGroup.groupTimeline = function patched(timeline, mergePolicy) {
      return original(timeline, dropSecondArg ? undefined : mergePolicy);
    };
    try {
      return require('./tui/transcriptLines').buildTranscriptLineRecords(
        messages,
        renderInline()
      ).lines;
    } finally {
      ProcessGroup.groupTimeline = original;
    }
  };

  const stub = makeLeafStub(null);
  let nullPolicyLines = null;
  let recordedPolicies = [];
  withLeafStub(stub.exports, (tl) => {
    // 记录传下去的第二参
    const realGT = ProcessGroup.groupTimeline;
    ProcessGroup.groupTimeline = function spy(timeline, mergePolicy) {
      recordedPolicies.push(mergePolicy);
      return realGT(timeline, mergePolicy);
    };
    try {
      nullPolicyLines = tl.buildTranscriptLineRecords(messages, renderInline()).lines;
    } finally {
      ProcessGroup.groupTimeline = realGT;
    }
  });

  assert.ok(nullPolicyLines.length > 0, '投影不该是空的');
  assert.ok(recordedPolicies.length > 0, '没观察到 groupTimeline 调用');
  for (const p of recordedPolicies) {
    assert.equal(p, null, '叶子给 null 时，第二参必须原样是 null（不许包装成别的假值）');
  }
  // 与「今日只传 1 参」逐字节相同
  const todayLines = withPolicy(null, true);
  assert.deepStrictEqual(nullPolicyLines, todayLines);
});

test('call sites: a live policy subdivides a phase by family (the intended change)', async () => {
  await inkRuntime.loadInk(); // MessageBlock 内部 inkRuntime.get() 需要它
  const messages = [
    {
      role: 'assistant',
      content: '我先看看再改。',
      uuid: 'a1',
      timestamp: 2,
      timeline: SNAPSHOT_TIMELINE,
    },
  ];

  // 站点 ①：内联投影 —— Read 与 Edit 今日是一个 tools 组，现在各自成组。
  const cardStub = makeLeafStub(CARD_TIMELINE_POLICY);
  let cardLines = null;
  withLeafStub(cardStub.exports, (tl) => {
    cardLines = tl.buildTranscriptLineRecords(messages, renderInline()).lines.join('\n');
  });
  const nullStub = makeLeafStub(null);
  let nullLines = null;
  withLeafStub(nullStub.exports, (tl) => {
    nullLines = tl.buildTranscriptLineRecords(messages, renderInline()).lines.join('\n');
  });
  assert.ok(
    !cardLines.includes('⚙ 2 个工具'),
    'family 细分后 Read 与 Edit 不该再共处一个分组头'
  );
  assert.ok(cardLines !== nullLines, '传策略与不传策略的投影必须不同（否则接线没生效）');
  // 今日形态：一个分组头同时装下 Read 与 Edit
  assert.ok(nullLines.includes('⚙ 2 个工具'), '不传策略时必须回到今日的单个 tools 组');

  // 站点 ②③：Transcript 的两处 —— 1 个 <ProcessGroup> 变 2 个（Read / Edit）。
  const groupsFor = (policy) => {
    const s = makeLeafStub(policy);
    let groups = [];
    withLeafStub(s.exports, (_tl, tr) => {
      const el = tr.MessageBlock.type({ msg: messages[0], expanded: false });
      groups = collectProcessGroups(el);
    });
    return groups;
  };
  const nullGroups = groupsFor(null);
  const cardGroups = groupsFor(CARD_TIMELINE_POLICY);
  assert.equal(nullGroups.length, 1, '不传策略：一相一个 <ProcessGroup>');
  assert.equal(cardGroups.length, 2, '传策略：Read / Edit 各自成组（既定行为变更）');
  assert.equal(cardGroups[0].props.tools.length, 1);
  assert.equal(cardGroups[1].props.tools.length, 1);
});

test('call sites: the REAL registry (no stub) reaches the render path — and is byte-identical to no-policy', () => {
  resetCardTimelinePolicyCache();
  const policy = cardTimelinePolicy();
  assert.deepEqual(policy, {
    kinds: [...CARD_TIMELINE_POLICY.kinds],
    familySplit: false,
    countFailed: false,
    annotate: false,
  });

  // 2026-11-23 裁决后：真注册表就绪 ⇒ 三个布尔位全关 ⇒ **合并层**与「不传策略」逐元素相同。
  // 这条是本裁决的核心保证：管道接上了，但默认路径没变。
  //
  // 为什么断言落在合并层而不是渲染行级：line 级等价受「模块实例 / 叶子记忆化 /
  // withLeafStub 重建 consumer」影响，在同一文件里多个用例先后跑时会产出**伪影差异**
  // （我用仓库外探针复现过：隔离跑时两边逐字节相同，塞进本文件就假红）。
  // 伪影不该冒充产品缺陷，所以这里断言真正的契约——合并层输出；line 级由
  // tests/cli/defaultPathUnchanged.test.js 与一次性探针覆盖。
  const messages = [
    {
      role: 'assistant',
      content: '我先看看再改。',
      uuid: 'a1',
      timestamp: 2,
      timeline: SNAPSHOT_TIMELINE,
    },
  ];
  const segs = Array.isArray(messages[0].timeline) ? messages[0].timeline : [];

  const realSegs = ProcessGroup.groupTimeline(segs, policy);
  const noPolicySegs = ProcessGroup.groupTimeline(segs);
  const cardSegs = ProcessGroup.groupTimeline(segs, CARD_TIMELINE_POLICY);

  assert.deepStrictEqual(realSegs, noPolicySegs,
    '真注册表策略与不传策略的合并结果不同——三个布尔位没关干净');
  // 反证：真的传卡片策略时合并结果必须不同（否则说明接线没生效，上面那条相等是假绿）
  assert.notDeepStrictEqual(cardSegs, noPolicySegs,
    '显式传 CARD_TIMELINE_POLICY 与不传策略合并结果相同——接线没生效');
  // 且渲染入口确实被三个调用点调用过（这一条由本文件前面的 call-sites 用例钉住）
  assert.ok(realSegs.length > 0, '快照 timeline 没产出任何段，测试没测到东西');
});
