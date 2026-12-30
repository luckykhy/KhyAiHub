'use strict';

/**
 * check-skill-metadata.test.js — 技能元数据纪律执行器的反例矩阵。
 *
 * 覆盖四类断言：
 *   ① 应放行：合规 SKILL.md + 合规 catalog、判定面外的文件、折叠标量的实测行为；
 *   ② 应拦截：逐个删必填字段（reverse check）、枚举越界、数组字段写成标量、
 *      frontmatter 整段缺失、catalog 结构四类缺陷；
 *   ③ **阶段派生**：同一改动集在 S1 与 S3 下的 error 数**必须不同** —— 这条是
 *      「severity 写死在判定处」这个静默失真的唯一机械防线；
 *   ④ **反恒真**：同一份 fixture 只注入一处违规，结论必须翻转（规矩见
 *      `core/scripts/tests/check-delivery-baseline.test.js:5-11`）。
 *
 * 另外钉一件容易漂移的事：脚本里的必填/枚举表与
 * `core/runtime/node/backend/src/skills/schemas/catalog-metadata.v1.schema.json`
 * 必须逐项一致 —— ajv 不在 CI 保证范围内，schema 与脚本是两份实现，不比对就会分叉。
 *
 * 全部离线：只调纯函数 `evaluate()`，不读盘、不 spawn（唯一例外是第 ⑤ 组读 schema 文件）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const mod = require('../ci/check-skill-metadata.js');
const {
  STAGE,
  SCENARIOS,
  REQUIRED_FIELDS,
  ENUMS,
  ARRAY_FIELDS,
  CATALOG_REQUIRED,
  CATALOG_ALLOWED_KEYS,
  CATALOG_ENTRY_REQUIRED,
  CATALOG_ENTRY_ALLOWED_KEYS,
  CATALOG_ENUMS,
  isJudged,
  severityFor,
  evaluate,
  evaluateFile,
  summarize,
} = mod;

const SCHEMA_REL = path.join(
  'runtime',
  'node',
  'backend',
  'src',
  'skills',
  'schemas',
  'catalog-metadata.v1.schema.json'
);

// ── ① 应放行 ────────────────────────────────────────────────────────────────

test('合规 SKILL.md + 合规 catalog：0 finding（应放行）', () => {
  assert.equal(evaluate(SCENARIOS.compliant).length, 0);
});

test('判定面外的文件完全不进入判定', () => {
  assert.equal(evaluate(SCENARIOS['out-of-surface']).length, 0);
  assert.ok(!isJudged('core/runtime/node/backend/src/skills/schemas/catalog-metadata.v1.schema.json'));
  assert.ok(!isJudged('core/runtime/node/backend/src/skills/evals/skill-eval-baseline.json'));
  assert.ok(!isJudged('core/runtime/node/backend/src/data/cliAnythingRegistry/skills/x/SKILL.md'));
  assert.ok(!isJudged('works/data/khy/skills/x/SKILL.md'));
  assert.ok(isJudged('core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md'));
  assert.ok(isJudged('core/runtime/node/backend/src/skills/demo/catalog-metadata.v1.json'));
  // 反斜杠（Windows 手工传参）与 ./ 前缀都要归一
  assert.ok(isJudged('.\\runtime\\node\\backend\\src\\skills\\a\\b\\SKILL.md'));
});

test('description 用 >- 折叠标量时不报「缺 description」（实测行为，勿按直觉改）', () => {
  const findings = evaluate(SCENARIOS['folded-scalar-literal']);
  assert.equal(findings.length, 0);
  // 共用解析器把 >- 当普通标量，得到字面量 ">-" 而非空串 —— 这就是扩判定面到
  // cliAnythingRegistry 会产生「内容假阳性」而非「缺失假阳性」的原因。
  const entry = SCENARIOS['folded-scalar-literal'][0];
  const meta = require('../../runtime/node/backend/src/skills/skillLoader.js')
    .parseSkillContent(entry.content, entry.path).meta;
  assert.equal(meta.description, '>-');
});

// ── ② 应拦截 ────────────────────────────────────────────────────────────────

test('缺 risk_level 与 status：逐条指名文件与字段', () => {
  const findings = evaluate(SCENARIOS['missing-required']);
  assert.equal(findings.length, 2);
  for (const f of findings) {
    assert.equal(f.criterion, 'skill-frontmatter-missing-field');
    assert.equal(f.file, 'core/runtime/node/backend/src/skills/quant/quant-analysis/SKILL.md');
  }
  const fields = findings.map((f) => f.message.match(/字段 (\S+)$/)[1]).sort();
  assert.deepEqual(fields, ['risk_level', 'status']);
});

test('删掉任一必填字段都会被抓到，且 finding 指名该字段（反向验证，防恒真）', () => {
  const base = SCENARIOS.compliant[0].content;
  for (const field of REQUIRED_FIELDS) {
    const stripped = base
      .split('\n')
      .filter((line) => !line.startsWith(`${field}:`))
      .join('\n');
    assert.ok(stripped.length < base.length, `${field} 应当在样例里存在，否则这条用例是空的`);
    const findings = evaluate([{ path: SCENARIOS.compliant[0].path, content: stripped }]);
    assert.equal(findings.length, 1, `删 ${field} 后应恰好 1 条 finding`);
    assert.equal(findings[0].criterion, 'skill-frontmatter-missing-field');
    assert.ok(
      findings[0].message.includes(`字段 ${field}`),
      `finding 必须指名缺失的字段名，实得：${findings[0].message}`
    );
  }
});

test('枚举越界：risk_level=critical 被判出', () => {
  const findings = evaluate(SCENARIOS['bad-enum']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].criterion, 'skill-frontmatter-bad-enum');
  assert.match(findings[0].message, /risk_level="critical"/);
  assert.match(findings[0].message, /low \/ medium \/ high/);
});

test('tags 写成标量（而非数组）被判出', () => {
  const findings = evaluate(SCENARIOS['scalar-array-field']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].criterion, 'skill-frontmatter-bad-type');
  assert.match(findings[0].message, /tags 应为数组/);
});

test('frontmatter 整段缺失只报一条（不撑成 8 条同源 finding）', () => {
  const findings = evaluate(SCENARIOS['absent-frontmatter']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].criterion, 'skill-frontmatter-absent');
  assert.equal(findings[0].line, 1);
});

test('catalog 结构缺陷：版本号 / 条目缺字段 / 枚举越界 / 未登记字段各一条', () => {
  const findings = evaluate(SCENARIOS['catalog-broken']);
  const criteria = findings.map((f) => f.criterion);
  assert.ok(criteria.every((c) => c === 'skill-catalog-malformed'), `实得 ${criteria.join(',')}`);
  assert.ok(findings.length >= 4, `四类缺陷都应报出，实得 ${findings.length} 条`);
  const text = findings.map((f) => f.message).join('\n');
  assert.match(text, /catalogVersion 必须为 "1"/);
  assert.match(text, /skills\[0\] 缺必填字段 path/);
  assert.match(text, /skills\[0\]\.riskLevel="extreme"/);
  assert.match(text, /含未登记字段 bogus/);
  assert.match(text, /含未登记字段 extra/);
});

test('catalog 不是合法 JSON：单独一条 invalid-json', () => {
  const findings = evaluate(SCENARIOS['catalog-invalid-json']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].criterion, 'skill-catalog-invalid-json');
});

// ── ③ 阶段派生：**本文件最关键的断言** ───────────────────────────────────────

test('S1 与 S3 的 error 数必须不同（severity 不得写死）', () => {
  const entries = [
    SCENARIOS['missing-required'][0],
    SCENARIOS['catalog-broken'][0],
    SCENARIOS['absent-frontmatter'][0],
  ];

  const s1 = summarize(evaluate(entries, { stage: 'S1' }));
  const s3 = summarize(evaluate(entries, { stage: 'S3' }));

  assert.equal(s1.errors, 0, 'S1 观察期不得派生 error（否则一上线就阻断，违反 PP-3）');
  assert.ok(s3.errors > 0, 'S3 必须派生 error（否则升阶后仍然不拦截，而所有守卫全绿）');
  assert.notEqual(s1.errors, s3.errors);
  // 阶段只改强度，不改判定
  assert.equal(s1.total, s3.total);
  assert.equal(s1.warnings, s3.total);

  for (const criterion of [
    'skill-frontmatter-absent',
    'skill-frontmatter-missing-field',
    'skill-frontmatter-bad-enum',
    'skill-frontmatter-bad-type',
    'skill-catalog-malformed',
    'skill-catalog-invalid-json',
  ]) {
    assert.equal(severityFor(criterion, 'S1'), 'warning');
    assert.equal(severityFor(criterion, 'S2'), 'warning');
    assert.equal(severityFor(criterion, 'S3'), 'error');
  }
});

test('执行器的 STAGE 常量与登记表一致（当前 S1）', () => {
  assert.equal(STAGE, 'S1');
});

// ── ④ 反恒真：同一 fixture 注入一处违规，结论必须翻转 ────────────────────────

test('反恒真：合规 fixture 0 finding，注入一处缺失即翻正', () => {
  const clean = evaluate(SCENARIOS.compliant);
  assert.equal(clean.length, 0);

  const dirty = evaluate(SCENARIOS['missing-required']);
  assert.ok(dirty.length > 0, '同一结构只少两个字段，结论必须翻转 —— 否则上面的 0 是恒真');
});

test('反恒真：合规 catalog 0 finding，改坏 catalogVersion 即翻正', () => {
  const good = SCENARIOS.compliant[1];
  assert.equal(evaluate([good]).length, 0);
  const broken = {
    path: good.path,
    content: good.content.replace('"catalogVersion": "1"', '"catalogVersion": "2"'),
  };
  assert.ok(evaluate([broken]).length > 0);
});

// ── ⑤ schema 与脚本的必填/枚举表必须一致（ajv 不在 CI，两份实现靠这个钉住）────

test('catalog schema 的 required / enum / 键集合与脚本逐项一致', () => {
  const schema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', SCHEMA_REL), 'utf8'));

  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.deepEqual(schema.required.slice().sort(), CATALOG_REQUIRED.slice().sort());
  assert.deepEqual(
    Object.keys(schema.properties).slice().sort(),
    CATALOG_ALLOWED_KEYS.slice().sort()
  );
  assert.deepEqual(
    Object.keys(schema.properties.skills.items.properties).slice().sort(),
    CATALOG_ENTRY_ALLOWED_KEYS.slice().sort()
  );
  assert.deepEqual(
    schema.properties.skills.items.required.slice().sort(),
    CATALOG_ENTRY_REQUIRED.slice().sort()
  );
  assert.deepEqual(schema.properties.catalogVersion.enum, [mod.CATALOG_VERSION]);
  for (const [key, allowed] of Object.entries(CATALOG_ENUMS)) {
    assert.deepEqual(schema.properties.skills.items.properties[key].enum, allowed, `${key} 枚举漂移`);
  }
});

test('frontmatter 必填集覆盖运行时 validateSkill 的六项', () => {
  for (const key of ['name', 'version', 'description', 'layer', 'tags', 'platforms']) {
    assert.ok(REQUIRED_FIELDS.includes(key), `必填集漏了 validateSkill 判据 ${key}`);
  }
  assert.ok(REQUIRED_FIELDS.includes('risk_level'));
  assert.ok(REQUIRED_FIELDS.includes('status'));
  // 只查必填字段的枚举，不替可选字段发明约束
  for (const key of Object.keys(ENUMS)) {
    assert.ok(REQUIRED_FIELDS.includes(key), `ENUMS 里的 ${key} 不在必填集内`);
  }
  for (const key of ARRAY_FIELDS) {
    assert.ok(REQUIRED_FIELDS.includes(key), `ARRAY_FIELDS 里的 ${key} 不在必填集内`);
  }
});

// ── 纯函数与场景完备性 ──────────────────────────────────────────────────────

test('evaluateFile 是纯函数：同样输入必得同样输出', () => {
  const entry = SCENARIOS['missing-required'][0];
  assert.equal(JSON.stringify(evaluateFile(entry)), JSON.stringify(evaluateFile(entry)));
});

test('判定面外的文件在 evaluateFile 层就返回空', () => {
  assert.deepEqual(evaluateFile({ path: 'README.md', content: 'risk_level: low\n' }), []);
});

test('全部离线场景都能跑出结果且不抛', () => {
  for (const name of Object.keys(SCENARIOS)) {
    assert.doesNotThrow(() => evaluate(SCENARIOS[name]), `场景 ${name} 抛异常`);
  }
});

test('每个场景都有 fixture，且 compliant 场景零 finding（防往 SCENARIOS 里塞空数组）', () => {
  for (const [name, entries] of Object.entries(SCENARIOS)) {
    assert.ok(Array.isArray(entries) && entries.length > 0, `场景 ${name} 是空的`);
  }
  assert.equal(evaluate(SCENARIOS.compliant).length, 0);
});
