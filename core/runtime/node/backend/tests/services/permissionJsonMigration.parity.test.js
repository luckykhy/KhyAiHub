'use strict';

/**
 * permissionJsonMigration.parity.test.js — 迁移**前后判定一致性**与**幂等性**的
 * 全量比对（node:test）。
 *
 * 对应判据 C 与 D：
 *   C deny 优先于 allow/ask，且与改动前对同一输入的判定结果**逐条一致**
 *     —— 不靠抽样：对一张 (工具 × 参数) 矩阵跑「旧路径」与「v2 路径」两遍，
 *     统计一致/差异条数，差异逐条说明原因。
 *   D 迁移器幂等：对同一份旧配置连续跑两次，结果一致。
 *
 * 旧路径 = permissionStore 里 `KHY_PERMISSION_JSON` 关时的那段
 * `patternMatcher.matchPatternRule` 循环（逐字节复刻，不 import 被测模块，
 * 这样比对才是「改动前 vs 改动后」而不是「模块 vs 自己」）。
 * v2 路径 = permissionJson.evaluate(迁移得到的 v2 文档)。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const pj = require('../../src/services/domain/security/permissionPolicy/permissionJson');
const { matchPatternRule } = require('../../src/permissions/patternMatcher');

// ── 旧路径：permissionStore.check() 里模式分支的逐字节复刻 ──────────────────
function legacyVerdict(patternRules, toolName, params) {
  let patternAllow = false;
  for (const pRule of patternRules) {
    if (!matchPatternRule(pRule, toolName, params)) {
      continue;
    }
    if (pRule.decision === 'deny') {
      return 'deny';
    }
    if (pRule.decision === 'allow') {
      patternAllow = true;
    }
  }
  return patternAllow ? 'allow' : null;
}

// ── v2 路径 ───────────────────────────────────────────────────────────────
function v2Verdict(patternRules, toolName, params) {
  const doc = pj.emptyDoc();
  for (const r of patternRules) {
    const v2 = pj.fromLegacyPatternRule(r);
    delete v2._inferredKind;
    delete v2._legacyDecision;
    doc[String(r.decision)].push(v2);
  }
  const res = pj.evaluate(doc, { toolName, params });
  return res.decision; // 'deny' | 'ask' | 'allow' | null
}

// ── 旧配置夹具（脱敏；覆盖 command / path / 无 pattern 三种形态）──────────────
const LEGACY_RULES = [
  // shell + 命令前缀 glob
  { toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' },
  { toolName: 'Bash', pattern: 'git push *', decision: 'deny', scope: 'forever' },
  { toolName: 'Bash', pattern: 'npm *', decision: 'allow', scope: 'session' },
  // 文件工具 + 路径 glob
  { toolName: 'read_file', pattern: 'workspace/**', decision: 'allow', scope: 'session' },
  { toolName: 'write_file', pattern: 'secrets/**', decision: 'deny', scope: 'forever' },
  { toolName: 'edit_file', pattern: '**/*.env', decision: 'deny', scope: 'forever' },
  // 无 pattern（只按工具名）
  { toolName: 'gitStatus', pattern: null, decision: 'allow', scope: 'forever' },
];

// ── (工具 × 参数) 矩阵 ─────────────────────────────────────────────────────
const CALLS = [
  ['Bash', { command: 'npm run build' }],
  ['Bash', { command: 'npm run dev' }],
  ['Bash', { command: 'npm install' }],
  ['Bash', { command: 'npm test -- --coverage' }],
  ['Bash', { command: 'git push origin main' }],
  ['Bash', { command: 'git status' }],
  ['Bash', { command: 'ls -la' }],
  ['Bash', { command: 'npm run build && rm -rf /' }], // 复合命令
  ['Bash', { command: 'FOO=1 npm run build' }], // 前导 env 赋值
  ['bash', { command: 'npm run build' }], // 大小写不同（旧路径按字符串精确比 toolName）
  ['read_file', { file_path: 'workspace/src/a.js' }],
  ['read_file', { file_path: 'workspace/deep/nested/b.ts' }],
  ['read_file', { file_path: 'outside/x.js' }],
  ['read_file', { path: 'workspace/c.md' }],
  ['write_file', { file_path: 'secrets/prod.env' }],
  ['write_file', { file_path: 'src/app.js' }],
  ['edit_file', { file_path: 'repo/.env' }],
  ['edit_file', { file_path: 'repo/src/a.js' }],
  ['edit_file', { path: 'deep/nested/.env' }],
  ['gitStatus', {}],
  ['gitStatus', { anything: 1 }],
  ['gitDiff', {}],
  ['unknown_tool', { command: 'npm run build' }],
  ['Bash', {}],
  ['Bash', { cmd: 'npm run build' }], // cmd 别名
];

test('C：迁移前后判定逐条一致（全量矩阵，不抽样）', () => {
  const identical = [];
  const different = [];
  for (const [toolName, params] of CALLS) {
    const before = legacyVerdict(LEGACY_RULES, toolName, params);
    const after = v2Verdict(LEGACY_RULES, toolName, params);
    const rec = { toolName, params, before, after };
    if (before === after) {
      identical.push(rec);
    } else {
      different.push(rec);
    }
  }

  // 逐条打印，便于人工核对（也是「差异逐条说明原因」的载体）
  for (const d of different) {
    console.log(
      `  DIFF ${d.toolName} ${JSON.stringify(d.params)} — legacy=${d.before} v2=${d.after}`
    );
  }

  assert.equal(
    different.length,
    0,
    `有 ${different.length}/${CALLS.length} 条判定不一致（见上方 DIFF 行）`
  );
  assert.equal(identical.length, CALLS.length);
});

test('C：deny 优先于 allow（旧路径与 v2 路径都必须如此）', () => {
  // 'npm run build' 同时命中 allow『npm run *』与 allow『npm *』；'git push' 命中 deny。
  assert.equal(legacyVerdict(LEGACY_RULES, 'Bash', { command: 'git push origin x' }), 'deny');
  assert.equal(v2Verdict(LEGACY_RULES, 'Bash', { command: 'git push origin x' }), 'deny');
  // allow 与 deny 同时命中时 deny 赢
  const both = [
    { toolName: 'Bash', pattern: 'npm *', decision: 'allow', scope: 'session' },
    { toolName: 'Bash', pattern: 'npm run *', decision: 'deny', scope: 'session' },
  ];
  assert.equal(legacyVerdict(both, 'Bash', { command: 'npm run build' }), 'deny');
  assert.equal(v2Verdict(both, 'Bash', { command: 'npm run build' }), 'deny');
});

test('C：迁移产出的 v2 文档本身合法（validatePermissionJson 全绿）', () => {
  const { doc } = pj.migrateLegacy({ storePatternRules: LEGACY_RULES });
  const v = pj.validatePermissionJson(doc);
  assert.equal(v.ok, true, v.errors.join(' | '));
  assert.deepStrictEqual(v.stats, { allow: 4, ask: 0, deny: 3 });
});

test('D：迁移器幂等 —— 同一份旧配置连跑两次结果一致', () => {
  const input = { storePatternRules: LEGACY_RULES };
  const first = pj.migrateLegacy(input);
  const second = pj.migrateLegacy(first.doc);
  assert.equal(JSON.stringify(first.doc), JSON.stringify(second.doc), '第二次必须是第一次的固定点');
  assert.equal(second.migrated, 0, '第二次不该再迁移任何一条');
  assert.equal(second.idempotent, true);
});

test('D：迁移器不碰输入（纯函数，无副作用）', () => {
  const input = { storePatternRules: LEGACY_RULES };
  const snapshot = JSON.stringify(input);
  pj.migrateLegacy(input);
  assert.equal(JSON.stringify(input), snapshot, '迁移器不得 mutate 输入');
});

test('D：policy 白名单迁移后判定与「白名单内放行」口径一致', () => {
  const { doc } = pj.migrateLegacy({
    policy: { filesystem: { readWhitelist: ['docs/**'], writeWhitelist: ['src/**'] } },
  });
  // read 动作 + docs 下 → allow
  assert.equal(
    pj.evaluate(doc, { toolName: 'read_file', params: { file_path: 'docs/a.md' } }).decision,
    'allow'
  );
  // 同一路径但 write 动作 → 不命中（actions 限定 read）
  assert.equal(
    pj.evaluate(doc, { toolName: 'write_file', params: { file_path: 'docs/a.md' } }).decision,
    null
  );
  // write 动作 + src 下 → allow
  assert.equal(
    pj.evaluate(doc, { toolName: 'write_file', params: { file_path: 'src/a.js' } }).decision,
    'allow'
  );
});

test('D：多种来源合并迁移（storePatternRules + rules + policy）', () => {
  const { doc, migrated } = pj.migrateLegacy({
    storePatternRules: [{ toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' }],
    rules: [{ toolName: 'write_file', pattern: 'secrets/**', decision: 'deny', scope: 'persistent' }],
    policy: { filesystem: { readWhitelist: ['docs/**'] }, network: { urlWhitelist: ['*.github.com'] } },
  });
  assert.equal(migrated, 3);
  assert.equal(doc.allow.length, 2);
  assert.equal(doc.deny.length, 1);
  const v = pj.validatePermissionJson(doc);
  assert.equal(v.ok, true, v.errors.join(' | '));
});

test('空配置迁移得到空三段（不制造规则）', () => {
  const { doc, migrated } = pj.migrateLegacy({});
  assert.equal(migrated, 0);
  assert.deepStrictEqual(doc, pj.emptyDoc());
});
