'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  TASK_STATUS,
  N_REVERIFY,
  normalizeChecks,
  verifyCompletion,
  formatUnverifiedList,
  CompletionVerificationGate,
} = require('./taskCompletionVerifier');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-verify-'));
}

test('verifyCompletion: 全部校验通过 => completed', async () => {
  const dir = tmpDir();
  const out = path.join(dir, 'calc.js');
  fs.writeFileSync(out, 'console.log(42);\n', 'utf8');
  const task = {
    goal: 'create calc.js',
    tests: [{ cmd: 'node -e "process.exit(0)"', desc: 'tests pass' }],
    expectedArtifacts: [out],
  };
  const res = await verifyCompletion(task, { repoRoot: dir });
  assert.equal(res.status, TASK_STATUS.COMPLETED);
  assert.equal(res.verified, true);
  assert.equal(res.failed.length, 0);
  assert.equal(res.passed, 2);
});

test('verifyCompletion: 产物缺失 + 测试失败 => failed 且未通过项清单完整', async () => {
  const dir = tmpDir();
  const task = {
    tests: ['node -e "process.exit(1)"'],
    expectedArtifacts: [path.join(dir, 'missing.txt')],
  };
  const res = await verifyCompletion(task, { repoRoot: dir });
  assert.equal(res.status, TASK_STATUS.FAILED);
  assert.equal(res.verified, false);
  assert.equal(res.failed.length, 2);
  const text = formatUnverifiedList(res.failed);
  assert.match(text, /未通过项清单/);
  assert.match(text, /missing\.txt/);
});

test('verifyCompletion: 部分通过但仍有必选失败 => partial', async () => {
  const dir = tmpDir();
  const okFile = path.join(dir, 'ok.txt');
  fs.writeFileSync(okFile, 'data', 'utf8');
  const task = {
    expectedArtifacts: [okFile],
    tests: ['node -e "process.exit(2)"'],
  };
  // 一个必选失败、一个必选通过 → 不是全失败，但未全部通过
  const res = await verifyCompletion(task, { repoRoot: dir });
  assert.equal(res.verified, false);
  assert.notEqual(res.status, TASK_STATUS.COMPLETED);
  assert.ok(res.failed.length >= 1);
});

test('verifyCompletion: 未声明验收条件不能自宣完成 => partial', async () => {
  const res = await verifyCompletion({ goal: '随便做点事' }, {});
  assert.equal(res.status, TASK_STATUS.PARTIAL);
  assert.equal(res.verified, false);
  assert.equal(res.failed[0].id, 'acceptance');
});

test('verifyCompletion: diff 非空校验走注入探针', async () => {
  const pass = await verifyCompletion({ diffNonEmpty: true }, { diffNonEmpty: () => true });
  assert.equal(pass.status, TASK_STATUS.COMPLETED);
  const fail = await verifyCompletion({ diffNonEmpty: true }, { diffNonEmpty: () => false });
  assert.equal(fail.status, TASK_STATUS.FAILED);
  assert.match(fail.failed[0].reason, /diff/);
});

test('CompletionVerificationGate: 最多重验 N_REVERIFY=2 次并生成清单消息', async () => {
  const gate = new CompletionVerificationGate(
    { tests: ['node -e "process.exit(1)"'] },
    { repoRoot: tmpDir() }
  );
  assert.equal(gate.maxReverify, N_REVERIFY);
  const first = await gate.verify();
  assert.equal(first.status, TASK_STATUS.FAILED);
  assert.equal(gate.consumeReverify(), true);
  assert.equal(gate.consumeReverify(), true);
  assert.equal(gate.consumeReverify(), false);
  assert.equal(gate.reverifyCount, 2);
  const msg = gate.buildReverifyMessage(first);
  assert.match(msg, /未通过项清单/);
  assert.match(msg, /完成验证未通过/);
});

test('normalizeChecks 支持 acceptance 嵌套结构', () => {
  const checks = normalizeChecks({
    acceptance: { tests: ['npm test'], artifacts: [{ path: 'dist/a.js', minBytes: 10 }] },
  });
  assert.equal(checks.length, 2);
  assert.equal(checks[0].kind, 'cmd');
  assert.equal(checks[1].minBytes, 10);
});
