'use strict';

/**
 * answerVerifier.intercept.test.js — T-021 复核拦截化(硬确定性失败 → 警告块前置)。
 *
 * 锁定:
 *  ① 门控 KHY_VERIFY_INTERCEPT 默认开;仅显式 0/false/off/no 关(关 → 无警告块,
 *     但末尾注记照旧产出,供两缝逐字节回退今日 APPEND 行为);
 *  ② 硬档三系各产 ⚠ 警告块:数学散文代入不成立(带确定性正确解)/ groundTruth 算式
 *     等式矛盾 / deterministicFacts 单位换算矛盾;factualClaimChecker DEFINITE 档
 *     点名具体声称(该叶 findings 由接缝传入,软档 finding 不进);
 *  ③ 软信号(confidenceSpotCheck 存疑类、非 definite 的 factual finding)不升级;
 *  ④ verifyAnswer 返回 intercept 字段({block,tiers}|null);块渠道(khy-check)证伪
 *     不升级为拦截(只散文通道硬档化);
 *  ⑤ 拦截只产警告块、不改写正文(纠正值仅确定性可解时给;解不出明说「勿信」);
 *  ⑥ 单位换算档护栏:正确换算不报 / 非终止小数不碰 / 代码块不扫 / data 量纲
 *     (KB=1000 vs KiB=1024 活约定)不收 / 主门与真值源门关 → 不跑。
 */

const test = require('node:test');
const assert = require('node:assert');

const av = require('../src/services/answerVerifier');

const ON = {}; // 全部门控默认开
const OFF = { KHY_VERIFY_INTERCEPT: '0' };
const OFF_WORD = { KHY_VERIFY_INTERCEPT: 'off' };

// ── ① 门控 ───────────────────────────────────────────────────────────────────

test('KHY_VERIFY_INTERCEPT 默认开:硬失败产出警告块', () => {
  const b = av.buildInterceptWarning({
    arithmetic: [{ expr: '6*7', stated: '41', exact: '42' }],
    env: ON,
  });
  assert.ok(typeof b === 'string' && b.startsWith('⚠'), '默认开必须产出 ⚠ 警告块');
});

test('KHY_VERIFY_INTERCEPT 仅显式 0/false/off/no 关(关 → 无警告块)', () => {
  const hard = { arithmetic: [{ expr: '6*7', stated: '41', exact: '42' }] };
  for (const v of ['0', 'false', 'off', 'no', 'OFF', 'False']) {
    assert.strictEqual(
      av.buildInterceptWarning({ ...hard, env: { KHY_VERIFY_INTERCEPT: v } }),
      null,
      `v=${v}`
    );
  }
  for (const v of ['1', 'true', 'on', 'yes', '']) {
    assert.ok(av.buildInterceptWarning({ ...hard, env: { KHY_VERIFY_INTERCEPT: v } }), `v=${v}`);
  }
});

test('门控关 → 末尾注记仍照旧产出(审计痕迹不随拦截门消失)', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: OFF });
  assert.strictEqual(v.intercept, null, '拦截门关 → 无 intercept 字段值');
  assert.ok(v.note && v.note.includes(av.VERIFY_MARKER), '末尾注记必须保留');
  assert.match(v.note, /不满足该方程/);
});

test('门控关 → 单位换算档同样不跑(无今日行为之外的新检查)', () => {
  assert.deepStrictEqual(av.verifyUnitConversionClaims('5 千米 = 500 米。', OFF), []);
  assert.strictEqual(
    av.buildInterceptWarning({ answer: '5 千米 = 500 米。', env: OFF_WORD }),
    null
  );
});

// ── ② 硬档三系 ────────────────────────────────────────────────────────────────

test('数学散文档:代入不成立 → 警告块点名方程+代入值+确定性正确解', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: ON });
  assert.ok(v.intercept, '硬失败必须有 intercept');
  assert.ok(v.intercept.block.startsWith('⚠'));
  assert.match(v.intercept.block, /2x-3=7/);
  assert.match(v.intercept.block, /左边 = 1、右边 = 7/);
  assert.match(v.intercept.block, /唯一解是 x=5/, '可解时必须给出正确解');
  assert.deepStrictEqual(v.intercept.tiers, ['math-prose']);
  // 末尾注记仍保留(审计痕迹),且拦截块不含注记锚(单锚不双开)。
  assert.ok(v.note.includes(av.VERIFY_MARKER));
  assert.ok(!v.intercept.block.includes(av.VERIFY_MARKER));
});

test('数学散文档:解不出时明说「勿信」,不编造正确解', () => {
  const b = av.buildInterceptWarning({
    math: {
      falsified: [
        { eqText: 'x+1=2（x=9）', lhs: '10', rhs: '2', prose: true, varName: 'x', correct: null },
      ],
    },
    env: ON,
  });
  assert.match(b, /代入不成立/);
  assert.match(b, /勿信/);
  assert.doesNotMatch(b, /唯一解/);
});

test('数学散文档:解正确 → 不拦截(不误报)', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=5。', actions: false, env: ON });
  assert.strictEqual(v.intercept, null);
});

test('块通道(khy-check)证伪不升级为拦截:只散文通道硬档化', () => {
  const answer = ['```khy-check', 'vars: x=2', 'eq: 2*x-3=7', '```'].join('\n');
  const v = av.verifyAnswer({ answer, actions: false, env: ON });
  assert.ok(v.math.falsified.length >= 1, '块通道证伪仍在');
  assert.ok(
    v.math.falsified.every((f) => !f.prose),
    '块通道条目无 prose 标记'
  );
  assert.strictEqual(v.intercept, null, '块通道不拦截(今日行为不变)');
  assert.ok(v.note.includes(av.VERIFY_MARKER), '块通道证伪仍走末尾注记');
});

test('groundTruth 档:正文算式等式 vs 精确真值 → 警告块给纠正值', () => {
  const b = av.buildInterceptWarning({
    arithmetic: [{ expr: '6*7', stated: '41', exact: '42' }],
    env: ON,
  });
  assert.ok(b.startsWith('⚠'));
  assert.match(b, /6\*7 的确定性结果是 42/);
  assert.match(b, /以 42 为准/);
});

test('groundTruth 档:算对的不报', () => {
  const v = av.verifyAnswer({ answer: '6*7 = 42,没问题。', actions: false, env: ON });
  assert.strictEqual(v.intercept, null);
});

test('deterministicFacts 档:单位换算声称与权威真值矛盾 → 警告块给纠正值', () => {
  const b = av.buildInterceptWarning({ answer: '该链路是 5 千米 = 500 米,请按此计算。', env: ON });
  assert.ok(b.startsWith('⚠'));
  assert.match(b, /5 千米 折合 5000 米/);
  assert.match(b, /上文写的是 500 米/);
  assert.match(b, /以 5000 米 为准/);
});

test('deterministicFacts 档:换算正确 → 不报(长度/质量/时间/温度)', () => {
  for (const ok of [
    '5 千米 = 5000 米。',
    '1 英尺 = 0.3048 米。',
    '1 吨 = 1000 千克。',
    '1 小时 = 3600 秒。',
    '100 摄氏度 = 212 华氏度。',
    '0 摄氏度 = 32 华氏度。',
  ]) {
    assert.strictEqual(av.buildInterceptWarning({ answer: ok, env: ON }), null, ok);
  }
});

test('deterministicFacts 档:温度仿射错值被抓(100 摄氏度 ≠ 200 华氏度)', () => {
  const b = av.buildInterceptWarning({ answer: '沸点是 100 摄氏度 = 200 华氏度。', env: ON });
  assert.match(b, /折合 212 华氏度/);
});

test('deterministicFacts 档护栏:非终止小数 / 代码块 / data 量纲 / 千分逗号', () => {
  // 非终止小数(100 华氏度 → 340/9):模型四舍五入合理 → 不碰。
  assert.strictEqual(
    av.buildInterceptWarning({ answer: '100 华氏度 = 37.7 摄氏度,近似。', env: ON }),
    null
  );
  // 代码块里的换算示例不是散文声称。
  assert.strictEqual(
    av.buildInterceptWarning({ answer: '示例:\n```text\n5 千米 = 500 米\n```\n如上。', env: ON }),
    null
  );
  // data 量纲(KB=1000 与 KiB=1024 是活约定争议)→ 刻意不收,零误报纪律。
  assert.strictEqual(
    av.buildInterceptWarning({ answer: '1 KB = 1024 字节,二进制口径。', env: ON }),
    null
  );
  // 千分逗号:写对的不报,写错的照报。
  assert.strictEqual(av.buildInterceptWarning({ answer: '合 5 千米 = 5,000 米。', env: ON }), null);
  assert.match(
    av.buildInterceptWarning({ answer: '合 5 千米 = 500 米。', env: ON }),
    /折合 5000 米/
  );
});

test('deterministicFacts 档:主门 / 真值源门关 → 不跑', () => {
  const bad = { answer: '5 千米 = 500 米。' };
  assert.strictEqual(av.buildInterceptWarning({ ...bad, env: { KHY_ANSWER_VERIFIER: '0' } }), null);
  assert.strictEqual(
    av.buildInterceptWarning({ ...bad, env: { KHY_DETERMINISTIC_FACTS: '0' } }),
    null
  );
});

test('factualClaim 档:DEFINITE findings 点名具体声称;软档不进', () => {
  const b = av.buildInterceptWarning({
    factualDefinite: [
      {
        kind: 'citation',
        status: 'unverified',
        claim: '根据 docs/x.md 的说明',
        target: 'docs/x.md',
        detail: 'd',
        definite: true,
      },
      {
        kind: 'path-claim',
        status: 'mismatched',
        claim: 'src/a.js:1 写道:「foo」',
        target: 'src/a.js:1',
        detail: 'd',
        definite: true,
      },
      { kind: 'citation', status: 'unverified', claim: '软档不该进', target: 'y', detail: 'd' },
      {
        kind: 'confidence-claim',
        status: 'unbacked',
        claim: '自称已验证',
        target: '已验证',
        detail: 'd',
      },
    ],
    env: ON,
  });
  assert.ok(b.startsWith('⚠'));
  assert.match(b, /引用不存在:「根据 docs\/x\.md 的说明」/);
  assert.match(b, /docs\/x\.md 在仓库核对基准内未找到/);
  assert.match(b, /引文与文件不符:「src\/a\.js:1 写道:「foo」」/);
  assert.doesNotMatch(b, /软档不该进/);
  assert.doesNotMatch(b, /自称已验证/);
});

test('只有软信号 → 无警告块(防误报扰民)', () => {
  assert.strictEqual(
    av.buildInterceptWarning({
      factualDefinite: [
        { kind: 'citation', status: 'unverified', claim: 'x', target: 'y', detail: 'd' },
      ],
      math: { falsified: [] },
      arithmetic: [],
      env: ON,
    }),
    null
  );
});

// ── ③ verifyAnswer intercept 字段形态 ─────────────────────────────────────────

test('verifyAnswer: 无硬失败 → intercept 为 null(接缝据此不改动答复)', () => {
  const v = av.verifyAnswer({ answer: '今天天气不错。', actions: false, env: ON });
  assert.strictEqual(v.intercept, null);
});

test('verifyAnswer: 硬失败 → intercept={block,tiers},block 独立于正文', () => {
  const v = av.verifyAnswer({
    answer: '所以 12*12 = 140,另外 5 千米 = 500 米。',
    actions: false,
    env: ON,
  });
  assert.ok(v.intercept && typeof v.intercept.block === 'string');
  assert.ok(Array.isArray(v.intercept.tiers));
  assert.deepStrictEqual(v.intercept.tiers, ['groundTruth', 'deterministicFacts']);
  // 块里只有警告+纠正,不含正文(拦截只前置警告,不改写正文 —— 拼装是接缝的职责)。
  assert.doesNotMatch(v.intercept.block, /今天|另外/);
});

test('verifyAnswer: 畸形输入不抛、intercept 为 null', () => {
  assert.doesNotThrow(() => av.verifyAnswer());
  assert.doesNotThrow(() => av.verifyAnswer({ answer: null, actions: false, env: ON }));
  assert.doesNotThrow(() => av.verifyAnswer({ answer: 123, actions: false, env: ON }));
  assert.strictEqual(av.verifyAnswer({ answer: '', actions: false, env: ON }).intercept, null);
});

test('buildInterceptWarning: 畸形入参不抛、返 null', () => {
  assert.doesNotThrow(() => av.buildInterceptWarning());
  assert.doesNotThrow(() =>
    av.buildInterceptWarning({ math: 'x', arithmetic: 'y', factualDefinite: 'z' })
  );
  assert.doesNotThrow(() => av.buildInterceptWarning({ answer: 42, env: ON }));
});

// ── ④ 警告块文体(与仓库既有 VERIFY_MARKER 注记同族)────────────────────────────

test('警告块格式:一行 ⚠ 起头 + 大白话 + 分条 · 行(不双开注记锚)', () => {
  const b = av.buildInterceptWarning({
    arithmetic: [{ expr: '6*7', stated: '41', exact: '42' }],
    math: {
      falsified: [
        { eqText: '2x-3=7（x=2）', lhs: '1', rhs: '7', prose: true, varName: 'x', correct: '5' },
      ],
    },
    env: ON,
  });
  const lines = b.split('\n');
  assert.ok(lines[0].startsWith('⚠'), '首行必须 ⚠ 起头');
  assert.ok(lines.length >= 3, '首行之后每档一行 · ');
  for (const l of lines.slice(1)) {
    assert.ok(l.startsWith('· '), `分条行必须以「· 」起头: ${l}`);
  }
  assert.ok(!b.includes(av.VERIFY_MARKER), '警告块不重复开注记锚(单锚归末尾注记)');
});
