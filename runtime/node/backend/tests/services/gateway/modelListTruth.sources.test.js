'use strict';

/**
 * modelListTruth.sources.test.js — 来源分级的完整性守卫。
 *
 * 为什么需要它：UNTRUSTED_SOURCES 漏一个标记，上游权威覆盖律就对该来源**静默失效**——
 * 不报错、不警告，只是静态目录里的猜测模型继续被当事实展示，选中即 model_not_found。
 * 这类缺陷没有任何现有测试能发现（每个适配器各自的测试都只测自己的列表形状）。
 *
 * 本套件两件事：
 *   ① 锁死 [DESIGN-ARCH-198] Phase 3a 补入的 'baseline' / 'injected'（防回归）；
 *   ② **把 src/ 下全部 discoverySource 字面量枚举出来，显式报出仍未分级的**——
 *      不是断言它们必须分级（那需要逐个行为裁决），而是不许有人以为「已经全覆盖」。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const truth = require('../../../src/services/gateway/modelListTruth');

const SRC = path.join(__dirname, '..', '..', '..', 'src');

/** 扫 src/ 下所有 `discoverySource: 'xxx'` 字面量（含注释里的，宁可多报）。 */
function collectDiscoverySourceLiterals() {
  const found = new Map(); // literal → [file:line]
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        walk(p);
      } else if (/\.(?:js|cjs|mjs)$/.test(e.name)) {
        const lines = fs.readFileSync(p, 'utf8').split('\n');
        lines.forEach((line, i) => {
          const m = line.match(/discoverySource:\s*['"]([a-z0-9+_-]+)['"]/i);
          if (m) {
            const lit = m[1];
            if (!found.has(lit)) found.set(lit, []);
            found.get(lit).push(`${path.relative(SRC, p).replace(/\\/g, '/')}:${i + 1}`);
          }
        });
      }
    }
  };
  walk(SRC);
  return found;
}

test('Phase 3a：baseline 与 injected 必须已分级为未经证实', () => {
  // 这两个是 kiroAdapter(11+9 条) 与 traeAdapter(5 条) 静态目录打的标记。
  // 漏掉 ⇒ 上游权威覆盖律对它们静默失效 ⇒ T-029 幽灵模型继续漏。
  assert.strictEqual(truth.isUntrustedSource('baseline'), true, 'baseline 必须分级');
  assert.strictEqual(truth.isUntrustedSource('injected'), true, 'injected 必须分级');
  assert.ok(truth.UNTRUSTED_SOURCES.has('baseline'));
  assert.ok(truth.UNTRUSTED_SOURCES.has('injected'));
});

test('上游权威标记保持权威（不能被这次补标误伤）', () => {
  assert.strictEqual(truth.isAuthoritativeSource('remote'), true);
  assert.strictEqual(truth.isAuthoritativeSource('remote+local'), true);
  assert.strictEqual(truth.isUntrustedSource('remote'), false);
});

test('原有分级不回归：builtin/local/hint/static 仍未经证实', () => {
  for (const s of ['builtin', 'local', 'hint', 'static', 'preset', 'guess', 'fallback']) {
    assert.strictEqual(truth.isUntrustedSource(s), true, s + ' 仍应未经证实');
  }
});

test('补标后：baseline/injected 记录在上游有权威时被剔除', () => {
  const models = [
    { id: 'real-upstream-model', discoverySource: 'remote' },
    { id: 'ghost-from-baseline', discoverySource: 'baseline' },
    { id: 'ghost-from-injected', discoverySource: 'injected' },
  ];
  const r = truth.filterByUpstreamAuthority(models, { adapterKey: 'kiro' });
  assert.strictEqual(r.authoritative, true);
  assert.strictEqual(r.dropped, 2, '两个静态猜测应被上游权威覆盖律剔除');
  assert.deepStrictEqual(
    r.models.map((m) => m.id),
    ['real-upstream-model']
  );
});

test('无上游权威时：baseline/injected 不被滥杀，只标 unverified', () => {
  const models = [
    { id: 'ghost-from-baseline', discoverySource: 'baseline' },
    { id: 'ghost-from-injected', discoverySource: 'injected' },
  ];
  const r = truth.filterByUpstreamAuthority(models, { adapterKey: 'kiro' });
  assert.strictEqual(r.dropped, 0, '不知道就承认不知道:不滥杀');
  assert.strictEqual(r.unverifiedCount, 2, '但必须显式标注');
  assert.strictEqual(r.models.every((m) => m.unverified === true), true);
});

test('完整性诊断：src/ 下所有 discoverySource 字面量的分级现状', () => {
  const found = collectDiscoverySourceLiterals();
  const untrusted = [];
  const authoritative = [];
  const unclassified = [];
  for (const [lit, sites] of found) {
    if (truth.isUntrustedSource(lit)) untrusted.push([lit, sites]);
    else if (truth.isAuthoritativeSource(lit)) authoritative.push([lit, sites]);
    else unclassified.push([lit, sites]);
  }
  // 不断言「无未分级」——那需要逐个行为裁决。但要把现状打出来，
  // 并且确保本次补的两个确实从「未分级」里消失了。
  assert.ok(!unclassified.some(([l]) => l === 'baseline'), 'baseline 不该再是未分级');
  assert.ok(!unclassified.some(([l]) => l === 'injected'), 'injected 不该再是未分级');

  const line = (arr) => arr.map(([l, s]) => `${l}(${s.length} 处)`).join(', ') || '（无）';
  console.log(`\n  discoverySource 分级现状（src/ 全扫 ${found.size} 种字面量）`);
  console.log(`    未经证实 : ${line(untrusted)}`);
  console.log(`    上游权威 : ${line(authoritative)}`);
  console.log(`    **仍未分级**: ${line(unclassified)}`);
  if (unclassified.length) {
    console.log('    ↑ 这些来源既不被上游权威覆盖律裁剪、也不被打标；');
    console.log('      迁库前需要逐个裁决（见 [DESIGN-ARCH-228] 裁决清单）。');
  }
});
