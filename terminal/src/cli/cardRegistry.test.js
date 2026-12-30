'use strict';

/**
 * Colocated contract test for cardRegistry.js.
 *
 * What is pinned here:
 *   ① the real on-disk registry loads, validates, and locksteps — the SSOT is not
 *      a decorative file, it is the thing consumers actually read;
 *   ② every REQUIRED_PATHS entry is individually enforced (a registry that silently
 *      loses one key must fail validation, not degrade into a second shape);
 *   ③ alias normalization is closed (notice/gateway → note; approval keeps its own
 *      kind and only gains lifecycle:pendingApproval);
 *   ④ the glyph matrix covers every lifecycle×severity combination the vocabulary
 *      declares, and resolves through status aliases;
 *   ⑤ the producer-path criterion actually catches a fabricated path;
 *   ⑥ load failure returns null and never throws (fail-soft is a return value, not
 *      a crash and not a defaults subset);
 *   ⑦ the prompt fragment carries a machine-readable header and tracks the JSON.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const card = require('./cardRegistry');

// ── ① 真盘注册表 ──────────────────────────────────────────────────────────

test('the real CARD-REGISTRY.json loads, validates and locksteps', () => {
  const reg = card.loadCardRegistry();
  assert.ok(reg, 'loadCardRegistry() 返回 null：真盘注册表没读通');
  const v = card.validateCardRegistry(reg);
  assert.deepEqual(v.findings, [], `校验 finding：${JSON.stringify(v.findings)}`);
  assert.equal(v.ok, true);

  const lock = card.checkCardRegistryLockstep(reg, { appRoot: card.resolveAppRoot() });
  assert.equal(lock.ok, true, `锁步 finding：${JSON.stringify(lock.findings)}`);
  assert.deepEqual(lock.findings.filter((f) => f.severity === 'error'), []);
});

test('kinds are the frozen seven, in render order', () => {
  const reg = card.loadCardRegistry();
  const vocab = card.getKindVocab(reg);
  assert.deepEqual(vocab.kinds, ['tool', 'skill', 'mcp', 'error', 'reasoning', 'note', 'task']);
  assert.deepEqual([...card.EXPECTED_KINDS], vocab.kinds);
});

test('lifecycle / severity are the verbatim existing constants', () => {
  const reg = card.loadCardRegistry();
  const vocab = card.getKindVocab(reg);
  assert.deepEqual(vocab.lifecycle, [
    'inputStreaming', 'pendingApproval', 'running', 'success', 'error', 'cancelled',
  ]);
  assert.deepEqual(vocab.severity, ['ok', 'notice', 'error']);
  // statusAliases 与 toolExecutionGroups.js 的 STATUS_ALIASES 同键同值（抽 4 条钉住）。
  assert.equal(vocab.statusAliases.failed, 'error');
  assert.equal(vocab.statusAliases.succeeded, 'success');
  assert.equal(vocab.statusAliases.paused, 'running');
  assert.equal(vocab.statusAliases.inputstreaming, 'inputStreaming');
});

// ── ② 每个必填键缺失都被抓 ────────────────────────────────────────────────

test('every REQUIRED_PATHS entry is individually enforced', () => {
  const reg = card.loadCardRegistry();
  assert.ok(reg);
  for (const dotted of card.REQUIRED_PATHS) {
    const clone = JSON.parse(JSON.stringify(reg));
    const segs = dotted.split('.');
    let cur = clone;
    for (let i = 0; i < segs.length - 1; i += 1) cur = cur[segs[i]];
    delete cur[segs[segs.length - 1]];
    const res = card.validateCardRegistry(clone);
    assert.equal(res.ok, false, `删掉 ${dotted} 后仍然 ok：该键没有被校验`);
    assert.ok(
      res.findings.some((f) => f.path === dotted && f.severity === 'error'),
      `删掉 ${dotted} 后没有对应 finding：${JSON.stringify(res.findings)}`,
    );
  }
});

test('meta.failSoft written as a defaults subset is rejected', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.meta.failSoft = '加载失败 ⇒ 退回 defaults 简化子集';
  const res = card.validateCardRegistry(reg);
  assert.equal(res.ok, false);
  assert.ok(res.findings.some((f) => f.id === 'card-failsoft-forbidden-shape'));
});

test('a non-object registry is rejected, not crashed on', () => {
  for (const bad of [null, undefined, 42, 'x', [], () => {}]) {
    const res = card.validateCardRegistry(bad);
    assert.equal(res.ok, false);
    assert.ok(res.findings.length > 0);
  }
});

// ── ③ 别名归一 ────────────────────────────────────────────────────────────

test('kindAliases normalize notice/gateway → note and keep approval itself', () => {
  const reg = card.loadCardRegistry();
  assert.equal(card.normalizeKind(reg, 'notice'), 'note');
  assert.equal(card.normalizeKind(reg, 'gateway'), 'note');
  assert.equal(card.normalizeKind(reg, 'approval'), 'approval'); // 哨兵 self：原样
  assert.equal(card.normalizeKind(reg, 'tool'), 'tool');
  assert.equal(card.normalizeKind(null, 'notice'), 'notice'); // 无表 ⇒ 原样，不猜
});

test('statusAliases fold onto the six lifecycle states', () => {
  const reg = card.loadCardRegistry();
  assert.equal(card.normalizeLifecycle(reg, 'failed'), 'error');
  assert.equal(card.normalizeLifecycle(reg, 'succeeded'), 'success');
  assert.equal(card.normalizeLifecycle(reg, 'canceled'), 'cancelled');
  assert.equal(card.normalizeLifecycle(reg, 'awaitingapproval'), 'pendingApproval');
  assert.equal(card.normalizeLifecycle(reg, 'paused'), 'running');
  assert.equal(card.normalizeLifecycle(reg, 'running'), 'running');
});

test('an open alias (value outside the closed set) is an error', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.vocabulary.kindAliases.notice = 'banner';
  const res = card.validateCardRegistry(reg);
  assert.equal(res.ok, false);
  assert.ok(res.findings.some((f) => f.id === 'card-alias-open'));

  const reg2 = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg2.vocabulary.statusAliases.failed = 'banner';
  const res2 = card.validateCardRegistry(reg2);
  assert.equal(res2.ok, false);
  assert.ok(res2.findings.some((f) => f.id === 'card-status-alias-open'));
});

test('an alias key that shadows a canonical kind is an error', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.vocabulary.kindAliases.tool = 'note';
  const res = card.validateCardRegistry(reg);
  assert.equal(res.ok, false);
  assert.ok(res.findings.some((f) => f.id === 'card-alias-shadows-kind'));
});

// ── ④ 字形矩阵 ────────────────────────────────────────────────────────────

test('the glyph matrix resolves every declared lifecycle/severity combination', () => {
  const reg = card.loadCardRegistry();
  const vocab = card.getKindVocab(reg);
  const matrix = reg.glyphMatrix;
  assert.ok(matrix && typeof matrix === 'object');
  for (const key of Object.keys(matrix)) {
    if (key.startsWith('$')) continue;
    const [lc, sev] = key.split('|');
    const state = { lifecycle: lc === '*' ? 'success' : lc, severity: sev === '*' ? 'ok' : sev };
    const g = card.getGlyph(reg, state);
    assert.notEqual(g, '', `组合 ${key} 取不到字形`);
    assert.ok(card.ALLOWED_GLYPHS.includes(g), `字形 ${g}（${key}）不在允许全集内`);
  }
});

test('the specific existing glyph combinations hold', () => {
  const reg = card.loadCardRegistry();
  assert.equal(card.getGlyph(reg, { lifecycle: 'success', severity: 'ok' }), '✓');
  assert.equal(card.getGlyph(reg, { lifecycle: 'success', severity: 'notice' }), '•');
  assert.equal(card.getGlyph(reg, { lifecycle: 'error', severity: 'error' }), '✗');
  assert.equal(card.getGlyph(reg, { lifecycle: 'error', severity: 'ok' }), '✗'); // error|*
  assert.equal(card.getGlyph(reg, { lifecycle: 'pendingApproval' }), '⚠');
  assert.equal(card.getGlyph(reg, { lifecycle: 'running' }), '⠋');
  assert.equal(card.getGlyph(reg, { lifecycle: 'inputStreaming' }), '⋯');
  assert.equal(card.getGlyph(reg, { lifecycle: 'cancelled' }), '⋯');
});

test('getGlyph resolves through a status alias and degrades to empty, never throws', () => {
  const reg = card.loadCardRegistry();
  assert.equal(card.getGlyph(reg, { lifecycle: 'succeeded', severity: 'ok' }), '✓');
  assert.equal(card.getGlyph(reg, { lifecycle: 'nonsense' }), '');
  assert.equal(card.getGlyph(reg, {}), '');
  assert.equal(card.getGlyph(null, { lifecycle: 'success' }), '');
  assert.equal(card.getGlyph(undefined), '');
});

test('every glyph carries a file:line source', () => {
  const reg = card.loadCardRegistry();
  const glyphs = reg.vocabulary.glyphs;
  for (const [name, entry] of Object.entries(glyphs)) {
    assert.ok(/^[^:]+:\d+$/.test(String(entry.source)), `${name} 的 source 不是 文件:行`);
  }
});

test('a glyph outside the allowed set is a lockstep error', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.vocabulary.glyphs.rogue = { char: '☠', source: 'src/cli/nowhere.js:1', when: 'test' };
  const lock = card.checkCardRegistryLockstep(reg, { appRoot: card.resolveAppRoot() });
  assert.equal(lock.ok, false);
  assert.ok(lock.findings.some((f) => f.id === 'lockstep-glyph-not-allowed'));
});

// ── ⑤ producer 路径存在性 ─────────────────────────────────────────────────

test('the producer-path criterion catches a fabricated path', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.summaryTemplates[0].producer = 'src/cli/doesNotExistAnywhere.js#describeToolLine';
  const lock = card.checkCardRegistryLockstep(reg, { appRoot: card.resolveAppRoot() });
  assert.equal(lock.ok, false);
  assert.ok(lock.findings.some((f) => f.id === 'lockstep-producer-missing'));
});

test('a renamed producer symbol is caught (warning, not silent)', () => {
  const reg = JSON.parse(JSON.stringify(card.loadCardRegistry()));
  reg.summaryTemplates[0].producer = 'src/cli/toolDisplayLine.js#describeToolLineRenamed';
  const lock = card.checkCardRegistryLockstep(reg, { appRoot: card.resolveAppRoot() });
  assert.ok(lock.findings.some((f) => f.id === 'lockstep-producer-symbol-missing'));
  // 文件还在 ⇒ 只是符号漂移，按 warning 记，不当成路径死亡。
  assert.equal(lock.findings.some((f) => f.id === 'lockstep-producer-missing'), false);
});

test('kinds without an existing producer are registered honestly, not faked', () => {
  const reg = card.loadCardRegistry();
  for (const kind of ['skill', 'mcp', 'error']) {
    const tpl = card.getTemplate(reg, { kind });
    assert.ok(tpl, `${kind} 没有模板条目`);
    assert.equal(tpl.producer, null);
    assert.ok(String(tpl.producerStatus).length > 0);
  }
  const lock = card.checkCardRegistryLockstep(reg, { appRoot: card.resolveAppRoot() });
  assert.equal(lock.ok, true, '据实登记的无生产者不该是 error');
  assert.equal(lock.findings.filter((f) => f.id === 'lockstep-producer-absent').length, 3);
});

test('getTemplate prefers the toolType-specific entry over the generic one', () => {
  const reg = card.loadCardRegistry();
  const group = card.getTemplate(reg, { kind: 'tool', toolType: 'group' });
  assert.equal(group.producer, 'src/cli/toolDisplayLine.js#describeGroupLine');
  const single = card.getTemplate(reg, { kind: 'tool' });
  assert.equal(single.producer, 'src/cli/toolDisplayLine.js#describeToolLine');
  assert.equal(card.getTemplate(reg, { kind: 'nope' }), null);
  assert.equal(card.getTemplate(null, { kind: 'tool' }), null);
});

// ── ⑥ 加载失败 ⇒ null，绝不抛 ─────────────────────────────────────────────

test('loadCardRegistry returns null (never throws) when the file is absent', () => {
  const missing = path.join(os.tmpdir(), 'khy-card-registry-absent-root');
  const reg = card.loadCardRegistry({ appRoot: missing });
  assert.equal(reg, null);
});

test('loadCardRegistry returns null on corrupt JSON and on a failing registry', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-card-registry-'));
  try {
    const rel = path.join('docs', '10_规范', 'registry');
    fs.mkdirSync(path.join(dir, rel), { recursive: true });

    const abs = path.join(dir, rel, 'CARD-REGISTRY.json');
    fs.writeFileSync(abs, '{ not json at all', 'utf8');
    assert.equal(card.loadCardRegistry({ appRoot: dir }), null, '损坏 JSON 必须返回 null');

    // 形状完好但校验不过（缺 kinds）⇒ 同样 null，绝不给出「简化子集」
    const good = card.loadCardRegistry();
    const broken = JSON.parse(JSON.stringify(good));
    delete broken.vocabulary.kinds;
    fs.writeFileSync(abs, `${JSON.stringify(broken, null, 2)}\n`, 'utf8');
    assert.equal(card.loadCardRegistry({ appRoot: dir }), null, '校验不过必须返回 null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('queries degrade to explicit values instead of throwing on garbage input', () => {
  assert.equal(card.getKindVocab(null), null);
  assert.equal(card.getKindVocab({}), null);
  assert.equal(card.buildCardPromptFragment(null), '');
  assert.equal(card.buildCardPromptFragment({}), '');
  const lock = card.checkCardRegistryLockstep(null, {});
  assert.equal(lock.ok, false);
  assert.equal(card.getTemplate(undefined), null);
});

// ── ⑦ 提示词片段 ──────────────────────────────────────────────────────────

test('the prompt fragment carries a machine-readable header and tracks the JSON', () => {
  const reg = card.loadCardRegistry();
  const frag = card.buildCardPromptFragment(reg);
  const first = frag.split('\n', 1)[0];
  assert.equal(first, `<!-- card-registry schemaVersion=${reg.meta.schemaVersion} -->`);

  const bumped = JSON.parse(JSON.stringify(reg));
  bumped.meta.schemaVersion = reg.meta.schemaVersion + 1;
  const frag2 = card.buildCardPromptFragment(bumped);
  assert.notEqual(frag, frag2, 'schemaVersion 变了而片段没变：机读头失效');
  assert.ok(frag2.startsWith(`<!-- card-registry schemaVersion=${bumped.meta.schemaVersion} -->`));

  // 词汇变化也要能看见（渲染序是内容的一部分）。
  const reordered = JSON.parse(JSON.stringify(reg));
  reordered.vocabulary.kinds = [...reg.vocabulary.kinds].reverse();
  assert.notEqual(frag, card.buildCardPromptFragment(reordered));
});
