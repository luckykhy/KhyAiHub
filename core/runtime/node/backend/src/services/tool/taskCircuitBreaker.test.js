'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  TaskCircuitBreaker,
  classifyFailureCategory,
  normalizeParamValue,
  formatFuseReport,
} = require('./taskCircuitBreaker');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-breaker-'));
}

test('classifyFailureCategory: 参数 / 权限 / 目标不存在 / 瞬时', () => {
  assert.equal(classifyFailureCategory({ success: false, error: 'EINVAL invalid argument' }), 'parameter');
  assert.equal(classifyFailureCategory({ success: false, statusCode: 403, error: 'permission denied' }), 'permission');
  assert.equal(classifyFailureCategory({ success: false, error: 'ENOENT no such file' }), 'target_missing');
  assert.equal(classifyFailureCategory({ success: false, statusCode: 503, error: 'upstream 503' }), 'transient');
  assert.equal(classifyFailureCategory({ success: false, error: 'ETIMEDOUT socket timeout' }), 'transient');
});

test('normalizeParamValue: 换引号/分隔符/加 -f 视为同一签名', () => {
  const a = normalizeParamValue('ls -f "a/b"');
  const b = normalizeParamValue("ls a\\b");
  assert.equal(a, b);
  const c = normalizeParamValue("'a/b'");
  assert.equal(c, 'a/b');
});

test('瞬时失败允许指数退避重试最多 3 次 (1s,2s,4s)', async () => {
  const delays = [];
  const breaker = new TaskCircuitBreaker({
    taskId: 't-transient',
    budget: {
      maxToolAttempts: 8,
      maxTokens: 100000,
      maxDurationMs: 600000,
      warnRatio: 0.5,
      maxTransientRetries: 3,
      backoffBaseMs: 1000,
      sameFailureThreshold: 2,
      noProgressThreshold: 99,
      halfOpenCooldownMs: 60000,
      maxHalfOpenCooldownMs: 600000,
    },
    sleep: async (ms) => delays.push(ms),
    recordDir: tmpDir(),
  });
  let calls = 0;
  const res = await breaker.execute({ tool: 'readFile', params: { path: 'a.txt' } }, async () => {
    calls += 1;
    if (calls <= 3) {
      return { success: false, statusCode: 503, error: 'upstream 503' };
    }
    return { success: true, content: 'ok' };
  });
  assert.equal(res.success, true);
  assert.equal(calls, 4);
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(breaker.state, 'closed');
});

test('同类失败连续 2 次直接熔断不重试；参数微调不能绕过', async () => {
  const dir = tmpDir();
  const breaker = new TaskCircuitBreaker({
    taskId: 't-same',
    budget: {
      maxToolAttempts: 8,
      maxTokens: 100000,
      maxDurationMs: 600000,
      warnRatio: 0.5,
      maxTransientRetries: 3,
      backoffBaseMs: 1,
      sameFailureThreshold: 2,
      noProgressThreshold: 99,
      halfOpenCooldownMs: 60000,
      maxHalfOpenCooldownMs: 600000,
    },
    recordDir: dir,
  });
  let execCount = 0;
  const first = await breaker.execute({ tool: 'runCommand', params: { command: 'cat "a.txt"' } }, async () => {
    execCount += 1;
    return { success: false, statusCode: 400, errorCode: 'EINVAL', error: 'invalid argument' };
  });
  assert.equal(first._breaker.retry, false);
  assert.equal(breaker.state, 'closed');

  // 参数微调：换引号 + 加 -f
  const second = await breaker.execute(
    { tool: 'runCommand', params: { command: 'cat -f a.txt' } },
    async () => {
      execCount += 1;
      return { success: false, statusCode: 400, errorCode: 'EINVAL', error: 'invalid argument' };
    }
  );
  assert.equal(execCount, 2);
  assert.equal(second._breaker.tripped, true);
  assert.equal(second._breaker.reason, 'same_failure');
  assert.equal(breaker.state, 'open');

  // 熔断后不再执行
  let called = false;
  const third = await breaker.execute({ tool: 'runCommand', params: { command: 'cat a.txt' } }, async () => {
    called = true;
    return { success: true };
  });
  assert.equal(called, false);
  assert.equal(third.circuitOpen, true);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
  assert.equal(record.failureCategory, 'parameter');
  assert.ok(Array.isArray(record.createdFiles));
  assert.ok(record.paths.length >= 1);
  assert.match(formatFuseReport(record), /任务级熔断/);
});

test('进展信号：连续 3 次调用无新文件/无新错误信息/无状态变化 => 熔断', async () => {
  const breaker = new TaskCircuitBreaker({
    taskId: 't-progress',
    budget: {
      maxToolAttempts: 8,
      maxTokens: 100000,
      maxDurationMs: 600000,
      warnRatio: 0.5,
      maxTransientRetries: 3,
      backoffBaseMs: 1,
      sameFailureThreshold: 99,
      noProgressThreshold: 3,
      halfOpenCooldownMs: 60000,
      maxHalfOpenCooldownMs: 600000,
    },
    recordDir: tmpDir(),
  });
  const payload = { tool: 'readFile', params: { path: 'same.txt' } };
  // 第 1 次写入输出基线算进展；随后 3 次相同输出无进展触发熔断
  for (let i = 0; i < 3; i++) {
    await breaker.execute(payload, async () => ({ success: true, output: 'same-output' }));
  }
  assert.equal(breaker.state, 'closed');
  const tripped = await breaker.execute(payload, async () => ({ success: true, output: 'same-output' }));
  assert.equal(tripped._breaker.tripped, true);
  assert.equal(tripped._breaker.reason, 'no_progress');
  assert.equal(breaker.state, 'open');
});

test('预算：过半告警，超限中断', async () => {
  const warns = [];
  const breaker = new TaskCircuitBreaker({
    taskId: 't-budget',
    budget: {
      maxToolAttempts: 8,
      maxTokens: 1000,
      maxDurationMs: 600000,
      warnRatio: 0.5,
      maxTransientRetries: 3,
      backoffBaseMs: 1,
      sameFailureThreshold: 2,
      noProgressThreshold: 99,
      halfOpenCooldownMs: 60000,
      maxHalfOpenCooldownMs: 600000,
    },
    recordDir: tmpDir(),
  });
  const g1 = breaker.beforeCall({ tool: 'Read', tokens: 600 });
  assert.equal(g1.blocked, false);
  assert.match(g1.warning, /50%|60%/);
  warns.push(g1.warning);
  const g2 = breaker.beforeCall({ tool: 'Read', tokens: 500 });
  assert.equal(g2.blocked, true);
  assert.equal(g2.reason, 'budget_exhausted');
  assert.equal(breaker.state, 'open');
  assert.equal(breaker.getStatus().failureCategory, 'parameter');
});

test('半开恢复：冷却 60s 放行一次试探；失败冷却翻倍', async () => {
  let now = 10_000;
  const breaker = new TaskCircuitBreaker({
    taskId: 't-halfopen',
    budget: {
      maxToolAttempts: 8,
      maxTokens: 100000,
      maxDurationMs: 600000,
      warnRatio: 0.5,
      maxTransientRetries: 3,
      backoffBaseMs: 1,
      sameFailureThreshold: 2,
      noProgressThreshold: 99,
      halfOpenCooldownMs: 60000,
      maxHalfOpenCooldownMs: 600000,
    },
    now: () => now,
    recordDir: tmpDir(),
  });
  breaker.trip('same_failure', { tool: 'x' });
  assert.equal(breaker.state, 'open');
  now += 59_000;
  assert.equal(breaker.beforeCall({ tool: 'x' }).blocked, true);
  now += 1_000;
  const probe = breaker.beforeCall({ tool: 'x' });
  assert.equal(probe.blocked, false);
  assert.equal(probe.probe, true);
  // 试探失败 → 冷却翻倍到 120000
  breaker.afterCall({ tool: 'x', params: { path: 'a' } }, { success: false, statusCode: 403, error: 'permission denied' });
  assert.equal(breaker.state, 'open');
  assert.equal(breaker.cooldownMs, 120000);
  now += 60_000;
  assert.equal(breaker.beforeCall({ tool: 'x' }).blocked, true);
  now += 60_000;
  assert.equal(breaker.beforeCall({ tool: 'x' }).blocked, false);
});
