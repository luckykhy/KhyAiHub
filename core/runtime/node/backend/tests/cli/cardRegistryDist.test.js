'use strict';

/**
 * cardRegistryDist.test.js — 分发副本（让注册表随 npm 包走）的测试。
 *
 * 守的三件事：
 *   ① **副本存在且与 SSOT 逐字节相同**（否则 npm 包带上的是过期注册表）；
 *   ② **安装形态读得到**：把 appRoot 指到一个没有 docs/ 的目录（= `npm i -g` 后的
 *      `node_modules/khy-os-backend/`），`loadCardRegistry` 必须仍返回非 null，
 *      且 `__source === 'dist'`——这正是本轮要解决的那个问题；
 *   ③ **SSOT 优先**：源码检出里两份同时在时，改 SSOT 必须立刻生效（不等重跑生成器）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BE = 'D:/Portable/1-code/Khyaihub/core/runtime/node/backend/';
const cardRegistry = require(BE + 'src/cli/cardRegistry');
const gen = require(BE + 'core/scripts/ci/gen-card-registry-dist');

const SSOT = 'D:/Portable/1-code/Khyaihub/docs/10_规范/registry/CARD-REGISTRY.json';
const DIST = BE + 'src/cli/card-registry.json';

test('副本存在，且与 SSOT 逐字节相同', () => {
  assert.ok(fs.existsSync(DIST), `分发副本不存在：${DIST}`);
  const a = fs.readFileSync(SSOT, 'utf8');
  const b = fs.readFileSync(DIST, 'utf8');
  assert.equal(b, a, '副本与 SSOT 不同步——npm 包会带上过期注册表');
  // 字节规则：LF、无 BOM、末尾单换行
  assert.ok(!/\r\n/.test(b), '副本含 CRLF');
  assert.notEqual(b.charCodeAt(0), 0xfeff, '副本带 BOM');
  assert.ok(b.endsWith('\n') && !b.endsWith('\n\n'), '副本末尾不是单个换行');
});

test('生成器幂等：连跑两次输出同一份字节', () => {
  const before = fs.readFileSync(DIST, 'utf8');
  gen.main({ argv: [] });
  const after = fs.readFileSync(DIST, 'utf8');
  assert.equal(after, before, '生成器不幂等——每次跑都变，逐字节锁步失去意义');
});

test('生成器 --check：同步时 exit 0', () => {
  assert.equal(gen.main({ argv: ['--check'] }), 0);
});

test('安装形态：不传 appRoot 且 SSOT 不在时读到副本（__source=dist）', () => {
  // 造一个「安装根」：只有 node_modules 那样的空目录，没有 docs/。
  // 不传 appRoot 才会去看副本——显式传 appRoot 的语义是「只认你给我那个根」。
  const fakeInstall = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-install-root-'));
  const savedDist = fs.readFileSync(DIST);
  const tmpDist = `${DIST}.hidden`;
  try {
    assert.ok(!fs.existsSync(path.join(fakeInstall, 'docs')),
      '测试搭建错了：假安装根不该有 docs/');
    // 把 SSOT 藏起来（临时改名），只剩副本在 —— 这才是「安装形态」。
    const ssotTmp = `${SSOT}.hidden`;
    fs.renameSync(SSOT, ssotTmp);
    let reg;
    try {
      reg = cardRegistry.loadCardRegistry({ appRoot: fakeInstall });
    } finally {
      fs.renameSync(ssotTmp, SSOT);
    }
    // 显式 appRoot ⇒ 只认 SSOT，而 SSOT 被藏了 ⇒ null。这是预期（见下一条）。
    assert.equal(reg, null, '显式 appRoot 时只认 SSOT；SSOT 不在就该 null');
    // 真正验安装形态：不传 appRoot。
    fs.renameSync(SSOT, ssotTmp);
    try {
      reg = cardRegistry.loadCardRegistry();
    } finally {
      fs.renameSync(ssotTmp, SSOT);
    }
    assert.ok(reg, '不传 appRoot 且 SSOT 不在时读不到副本——分发副本没起作用');
    assert.equal(reg.__source, 'dist', '读到的不是分发副本');
    assert.ok(Array.isArray(reg.vocabulary.kinds) && reg.vocabulary.kinds.length > 0);
    assert.equal(reg.merge.implemented, true);
  } finally {
    if (fs.existsSync(tmpDist)) fs.renameSync(tmpDist, DIST);
    fs.writeFileSync(DIST, savedDist);
    fs.rmSync(fakeInstall, { recursive: true, force: true });
  }
});

test('SSOT 优先：不传 appRoot 时候选顺序是 ssot → dist', () => {
  // 显式传 appRoot 时只认 SSOT（否则源码检出里「注册表缺失」造不出来，
  // fail-soft 路径不可达也不可测）——所以这里必须**不传**。
  const cands = cardRegistry.cardRegistryCandidates();
  assert.equal(cands.length, 2, '不传 appRoot 时该有两个候选');
  assert.equal(cands[0].kind, 'ssot');
  assert.equal(cands[1].kind, 'dist');
  assert.ok(cands[0].abs.includes('docs'), '第一个候选不该是副本');
  assert.ok(cands[1].abs.includes('src'), '第二个候选该是副本');
});

test('显式 appRoot ⇒ 只认 SSOT（保住 fail-soft 路径的可测性）', () => {
  const cands = cardRegistry.cardRegistryCandidates('D:/Portable/3-tmp/somewhere');
  assert.equal(cands.length, 1, '显式 appRoot 时只该有 SSOT 一个候选');
  assert.equal(cands[0].kind, 'ssot');
});

test('零破坏：两个位置都读不到 ⇒ null（不是简化默认值）', () => {
  // 临时把 dist 也挪走，才能造出「两份都没有」——用完立刻还原。
  const tmp = path.join(os.tmpdir(), 'card-registry.json.bak');
  const saved = fs.readFileSync(DIST);
  try {
    fs.renameSync(DIST, tmp);
    const reg = cardRegistry.loadCardRegistry({ appRoot: 'D:/Portable/3-tmp/no-registry-at-all' });
    assert.equal(reg, null, '两份都没有时该返回 null，而不是一个手写默认值');
  } finally {
    fs.renameSync(tmp, DIST);
    assert.equal(fs.readFileSync(DIST, 'utf8'), saved.toString('utf8'), '还原后副本变了');
  }
});

test('npm 包确实带得上：src/ 在 backend/package.json 的 files 里', () => {
  const pkg = JSON.parse(fs.readFileSync(BE + 'package.json', 'utf8'));
  assert.ok(Array.isArray(pkg.files), 'backend/package.json 没有 files 数组');
  assert.ok(pkg.files.includes('src/'), 'files 里没有 src/ —— 副本不会随包走');
  // 且副本路径不被任何排除规则命中
  const rel = 'src/cli/card-registry.json';
  for (const neg of pkg.files.filter((f) => f.startsWith('!'))) {
    assert.ok(!rel.match(new RegExp('^' + neg.slice(1).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$')),
      `副本被排除规则命中：${neg}`);
  }
});
