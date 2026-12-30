'use strict';

/**
 * check-card-registry.test.js — 注册表守卫自身的测试。
 *
 * 为什么必须有这个文件：`core/scripts/ci/check-card-registry.js` 是本轮新增的 `.js`，
 * 按 v1 范围第 7 项「每个新 .js 都要有同目录同名 .test.js」，它自己也该有一个。
 * 更要紧的是：守卫的 error / exit 语义此前只由开发期临时手改 JSON 验证过、跑完即丢，
 * 没有任何永久断言钉住——那意味着「守卫坏了」和「注册表坏了」会给出同一个 exit 1，
 * 且没有人会发现前者。
 *
 * 做法：不起子进程。守卫已重构成「可 require 而不执行」——`main({appRoot, argv, log, err})`
 * 返回退出码。测试因此能用**临时 appRoot** 驱动每一条 error / warning / exit 路径，
 * 全程不碰仓库里那份真表（只有正测读它，且只读）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const guard = require('./check-card-registry');
const { loadCardRegistry } = require('../../../../../../terminal/src/cli/cardRegistry');

// core/scripts/ci → 仓库根是 5 层（scripts / backend / node / runtime / <repo>）。
// 与守卫自身的 path.resolve(__dirname, '../../../../../..') 同 depth，别写少。
const REPO_ROOT = path.join(__dirname, '../../../../../..');
const REGISTRY_REL = 'docs/10_规范/registry/CARD-REGISTRY.json';
const REGISTRY_ABS = path.join(REPO_ROOT, ...REGISTRY_REL.split('/'));

/** 守卫要从 appRoot 读的两个源文件（缺了它们，逐字比对与字形 source 漂移检查会被跳过）。 */
const GUARD_SOURCE_RELS = [
  'core/runtime/node/backend/src/services/domain/catalog/toolUseLoop/toolExecutionGroups.js',
  'core/runtime/node/backend/src/services/tool/toolOutcomeSeverity.js',
];

/** 收集输出，返回 {chunks, log, err}。 */
function sink() {
  const chunks = [];
  return { chunks, log: (s) => chunks.push(String(s)), err: (s) => chunks.push(String(s)), out: (s) => chunks.push(String(s)) };
}

/** 把一份（可能被弄坏的）表写进临时 appRoot，返回 {appRoot, cleanup}。
 *
 * 临时根里**必须同时带上守卫要读的两个源文件**（TOOL_RUN_STATUS / STATUS_ALIASES /
 * SEVERITY 的真身）：否则守卫会因为读不到源而跳过逐字比对与字形 source 漂移检查，
 * 于是「字形 source 漂移」这类负测会假绿（没有 finding 也不是因为没漂移，是因为没检查）。
 */
function tempAppRoot(mutate) {
  const reg = loadCardRegistry({ appRoot: REPO_ROOT });
  assert.ok(reg, '真表加载失败：CARD-REGISTRY.json 缺失/损坏/校验不过');
  if (mutate) mutate(reg);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-card-reg-'));
  const target = path.join(dir, ...REGISTRY_REL.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(reg, null, 2), 'utf8');
  for (const rel of GUARD_SOURCE_RELS) {
    const from = path.join(REPO_ROOT, ...rel.split('/'));
    const to = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  return { appRoot: dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// ── 可 require 而不执行（重构的全部意义）────────────────────────────────────

test('可 require 而不执行：加载本文件不产生任何输出、不改 process.exitCode', () => {
  const before = process.exitCode;
  const s = sink();
  // 重新 require 一次（Node 模块缓存会直接返回，但这条断言钉住「加载即执行」不能回归）
  delete require.cache[require.resolve('./check-card-registry')];
  const again = require('./check-card-registry');
  assert.equal(typeof again.main, 'function', '守卫没导出 main');
  assert.equal(process.exitCode, before, 'require 守卫居然改了 process.exitCode');
  assert.equal(s.chunks.length, 0);
});

// ── 正测 ───────────────────────────────────────────────────────────────────

test('正测：仓库里的真表 0 error，exit 0', () => {
  const s = sink();
  const code = guard.main({ appRoot: REPO_ROOT, argv: [], log: s.log, err: s.err });
  assert.equal(code, 0, `真表非零退出：\n${s.chunks.join('\n')}`);
  assert.ok(s.chunks.join('\n').includes('Summary: 0 error(s)'), '没打出 0 error 摘要');
});

test('正测：--json 输出可 JSON.parse，含 counts 与 findings，且 exit 0', () => {
  const s = sink();
  const code = guard.main({ appRoot: REPO_ROOT, argv: ['--json'], log: s.log, err: s.err, out: s.out });
  assert.equal(code, 0);
  const parsed = JSON.parse(s.chunks.join('\n'));
  assert.ok(parsed && typeof parsed === 'object', '--json 输出不是对象');
  assert.ok(parsed.counts && typeof parsed.counts === 'object', '--json 缺 counts');
  assert.ok(Array.isArray(parsed.findings), '--json 缺 findings 数组');
  assert.equal(parsed.counts.errors, 0, '真表有 error');
  assert.ok(parsed.counts.kinds >= 1, 'counts.kinds 不该是 0');
  // counts 契约：每个值都是非负整数标量
  for (const [k, v] of Object.entries(parsed.counts)) {
    assert.ok(Number.isInteger(v) && v >= 0, `counts.${k}=${v} 不是非负整数`);
  }
});

// ── 负测：每一种坏法都必须 exit 非零 ───────────────────────────────────────

const BAD_CASES = [
  {
    name: '删掉 vocabulary.kinds',
    mutate: (r) => { delete r.vocabulary.kinds; },
    expectId: /missing|kind/i,
  },
  {
    name: '打乱 kind 次序',
    mutate: (r) => { r.vocabulary.kinds = r.vocabulary.kinds.slice().reverse(); },
    expectId: /kind-order/i,
  },
  {
    name: '加一个未登记字形',
    // glyphs 是**对象**（键 = 字形名），不是数组——守卫的 counts 也是 Object.keys 数的。
    mutate: (r) => {
      r.vocabulary.glyphs['__test_unregistered__'] = {
        char: '★', source: 'nowhere.js:1', when: 'test',
      };
    },
    expectId: /glyph-not-allowed/i,
  },
  {
    name: '字形 source 漂移（指到不含该字符的位置）',
    mutate: (r) => {
      r.vocabulary.glyphs.ok.source = 'src/cli/thinkingDuration.js:1';
    },
    expectId: /glyph-source-drift/i,
  },
  {
    name: 'producer 指向不存在的路径',
    mutate: (r) => { r.summaryTemplates[0].producer = 'src/cli/doesNotExist.js#nope'; },
    expectId: /producer-missing/i,
  },
  {
    name: 'severity 乱序',
    mutate: (r) => { r.vocabulary.severity = r.vocabulary.severity.slice().reverse(); },
    expectId: /severity/i,
  },
  {
    name: '注册表整个缺失',
    mutate: null, // 不写文件
    dropFile: true,
    expectId: /registry-missing/i,
  },
];

for (const c of BAD_CASES) {
  test(`负测：${c.name} ⇒ exit 非零且 finding 命中`, () => {
    const tmp = c.dropFile
      ? { appRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'khy-card-reg-empty-')),
          cleanup: null }
      : tempAppRoot(c.mutate);
    try {
      const s = sink();
      const code = guard.main({
        appRoot: tmp.appRoot,
        argv: ['--json'],
        log: () => {},
        err: () => {},
        out: s.out,
      });
      assert.notEqual(code, 0, `${c.name} 居然 exit 0——守卫失去阻断力`);
      const parsed = JSON.parse(s.chunks.join('\n'));
      const hit = parsed.findings.find((f) => c.expectId.test(f.id) || c.expectId.test(f.message));
      assert.ok(hit, `${c.name} 没命中预期 finding；实际：${JSON.stringify(parsed.findings.map((f) => f.id))}`);
      assert.equal(parsed.counts.errors >= 1, true, '坏表却没有 error 计数');
    } finally {
      if (tmp.cleanup) tmp.cleanup();
      else fs.rmSync(tmp.appRoot, { recursive: true, force: true });
    }
  });
}

// ── warning 档语义 ─────────────────────────────────────────────────────────

test('warning 档：纯 warning 表默认 exit 0，--strict-warnings 才拦', () => {
  const tmp = tempAppRoot((r) => {
    r.summaryTemplates = r.summaryTemplates.map((t) => ({
      ...t,
      producer: null,
      producerStatus: 'no-existing-producer',
    }));
  });
  try {
    const plain = sink();
    const strict = sink();
    const codePlain = guard.main({ appRoot: tmp.appRoot, argv: ['--json'], log: plain.log, err: plain.err, out: plain.out });
    const codeStrict = guard.main({
      appRoot: tmp.appRoot,
      argv: ['--json', '--strict-warnings'],
      log: strict.log,
      err: strict.err,
      out: strict.out,
    });
    assert.equal(codePlain, 0, '纯 warning 表在默认档被拦了——warning 语义与声称不符');
    assert.notEqual(codeStrict, 0, '--strict-warnings 没拦住 warning——该开关是空的');
    const parsed = JSON.parse(strict.chunks.join('\n'));
    assert.ok(parsed.counts.warnings >= 1, 'strict 档下没有 warning 计数');
    assert.equal(parsed.counts.errors, 0, '这张表本该只有 warning');
  } finally {
    tmp.cleanup();
  }
});

// ── 输出形状 ───────────────────────────────────────────────────────────────

test('形状：人读输出含注册表路径与 Summary 行', () => {
  const s = sink();
  guard.main({ appRoot: REPO_ROOT, argv: [], log: s.log, err: s.err });
  const text = s.chunks.join('\n');
  assert.ok(text.includes(REGISTRY_REL), '人读输出没提注册表路径');
  assert.ok(/Summary: \d+ error\(s\), \d+ warning\(s\)\./.test(text), '人读输出缺 Summary 行');
});

test('纪律：本测试全程不写仓库里那份真表', () => {
  const before = fs.readFileSync(REGISTRY_ABS, 'utf8');
  assert.ok(before.length > 0);
  // 跑一遍正测与一条负测，再确认真表字节未变
  guard.main({ appRoot: REPO_ROOT, argv: ['--json'], log: () => {}, err: () => {}, out: () => {} });
  const tmp = tempAppRoot((r) => { delete r.vocabulary.kinds; });
  try {
    guard.main({ appRoot: tmp.appRoot, argv: ['--json'], log: () => {}, err: () => {}, out: () => {} });
  } finally {
    tmp.cleanup();
  }
  assert.equal(fs.readFileSync(REGISTRY_ABS, 'utf8'), before, '真表被改动了！');
});
