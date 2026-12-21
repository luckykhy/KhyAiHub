'use strict';

/**
 * taskCompletionVerifier.js — 任务完成验证器（杜绝「模型自宣完成」）。
 *
 * 契约：任务声明了可执行验收条件（tests / expectedArtifacts / criteria / diffNonEmpty）
 * 时，必须真实执行校验；只有全部必选校验通过才允许 completed。无验收条件 → partial
 * （没有完成定义就没有完成判定），不返回布尔 success。
 *
 * 失败后最多重验 N_REVERIFY=2 次；仍失败 → partial，并给出未通过项清单。
 *
 * 所有 I/O 可经 ctx 注入（spawnSync / fs 探针），纯逻辑可单测。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TASK_STATUS = Object.freeze({
  COMPLETED: 'completed',
  PARTIAL: 'partial',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

const TASK_STATUS_VALUES = Object.freeze(Object.values(TASK_STATUS));
const N_REVERIFY = 2;
const DEFAULT_CMD_TIMEOUT_MS = 120000;

function _str(v) {
  return String(v == null ? '' : v).trim();
}

function _defaultSpawn(cmd, opts) {
  return spawnSync(cmd, {
    shell: true,
    cwd: opts.cwd,
    timeout: opts.timeoutMs,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function _defaultExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function _defaultStat(p) {
  try {
    const s = fs.statSync(p);
    return { exists: true, isFile: s.isFile(), size: s.size };
  } catch {
    return { exists: false, isFile: false, size: 0 };
  }
}

function _resolvePath(repoRoot, p) {
  const raw = _str(p);
  if (!raw) {
    return '';
  }
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot || process.cwd(), raw);
}

/**
 * 把 task 的各种写法归一成可执行校验清单。
 * 返回 [{ id, kind:'cmd'|'file'|'diff', desc, required, ... }]
 */
function normalizeChecks(task) {
  const t = task && typeof task === 'object' ? task : {};
  const acceptance = t.acceptance && typeof t.acceptance === 'object' ? t.acceptance : {};
  const out = [];
  const push = (c, fallbackId) => {
    if (!c) {
      return;
    }
    const id = _str(c.id) || fallbackId;
    out.push(Object.assign({ required: true }, c, { id }));
  };

  const tests = [
    ...(Array.isArray(t.tests) ? t.tests : []),
    ...(Array.isArray(acceptance.tests) ? acceptance.tests : []),
  ];
  tests.forEach((raw, i) => {
    if (typeof raw === 'string' && raw.trim()) {
      push({ kind: 'cmd', cmd: raw.trim(), expectExit: 0, desc: raw.trim() }, `test-${i + 1}`);
    } else if (raw && typeof raw === 'object') {
      const cmd = _str(raw.cmd || raw.command);
      if (cmd) {
        push(
          {
            kind: 'cmd',
            cmd,
            cwd: _str(raw.cwd),
            expectExit: Number.isInteger(raw.expectExit) ? raw.expectExit : 0,
            timeoutMs: Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : undefined,
            desc: _str(raw.desc || raw.name) || cmd,
            required: raw.required !== false,
          },
          `test-${i + 1}`
        );
      }
    }
  });

  const artifacts = [
    ...(Array.isArray(t.expectedArtifacts) ? t.expectedArtifacts : []),
    ...(Array.isArray(t.artifacts) ? t.artifacts : []),
    ...(Array.isArray(acceptance.artifacts) ? acceptance.artifacts : []),
    ...(Array.isArray(t.expectedOutputs) ? t.expectedOutputs : []),
  ];
  artifacts.forEach((raw, i) => {
    if (typeof raw === 'string' && raw.trim()) {
      push({ kind: 'file', path: raw.trim(), nonEmpty: true, minBytes: 1, desc: raw.trim() }, `artifact-${i + 1}`);
    } else if (raw && typeof raw === 'object') {
      const p = _str(raw.path || raw.file);
      if (p) {
        push(
          {
            kind: 'file',
            path: p,
            nonEmpty: raw.nonEmpty !== false,
            minBytes: Number(raw.minBytes) > 0 ? Number(raw.minBytes) : (raw.nonEmpty === false ? 0 : 1),
            desc: _str(raw.desc) || p,
            required: raw.required !== false,
          },
          `artifact-${i + 1}`
        );
      }
    }
  });

  if (t.diffNonEmpty === true || acceptance.diffNonEmpty === true) {
    push({ kind: 'diff', desc: '工作区 diff 非空' }, 'diff');
  }

  const criteria = Array.isArray(t.criteria) ? t.criteria : [];
  criteria.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const check = raw.check && typeof raw.check === 'object' ? raw.check : {};
    const kind = check.kind || (raw.path ? 'file' : raw.cmd ? 'cmd' : '');
    if (kind === 'cmd' && _str(check.cmd || check.command || raw.cmd)) {
      push(
        {
          kind: 'cmd',
          cmd: _str(check.cmd || check.command || raw.cmd),
          cwd: _str(check.cwd || raw.cwd),
          expectExit: Number.isInteger(check.expectExit) ? check.expectExit : 0,
          desc: _str(raw.desc || raw.id) || _str(check.cmd || raw.cmd),
          required: raw.required !== false,
        },
        `criterion-${i + 1}`
      );
    } else if (kind === 'file' || kind === 'artifact') {
      const p = _str(check.path || raw.path);
      if (p) {
        push(
          {
            kind: 'file',
            path: p,
            nonEmpty: true,
            minBytes: 1,
            desc: _str(raw.desc || raw.id) || p,
            required: raw.required !== false,
          },
          `criterion-${i + 1}`
        );
      }
    }
  });

  return out;
}

function _runOneCheck(check, ctx) {
  const base = {
    id: check.id,
    kind: check.kind,
    desc: check.desc || '',
    required: check.required !== false,
  };
  const repoRoot = ctx.repoRoot || process.cwd();
  if (check.kind === 'file') {
    const abs = _resolvePath(repoRoot, check.path);
    const stat = (ctx.stat || _defaultStat)(abs);
    const exists = ctx.exists ? ctx.exists(abs) : stat.exists;
    if (!exists) {
      return Object.assign(base, { state: 'fail', reason: `产物不存在: ${check.path}` });
    }
    if (check.nonEmpty && stat.size < check.minBytes) {
      return Object.assign(base, { state: 'fail', reason: `产物为空或过小: ${check.path} (${stat.size} bytes)` });
    }
    return Object.assign(base, { state: 'pass', evidence: `exists ${stat.size} bytes` });
  }
  if (check.kind === 'cmd') {
    const cwd = check.cwd ? _resolvePath(repoRoot, check.cwd) : repoRoot;
    const timeoutMs = check.timeoutMs || ctx.timeoutMs || DEFAULT_CMD_TIMEOUT_MS;
    let r;
    try {
      r = (ctx.spawn || _defaultSpawn)(check.cmd, { cwd, timeoutMs });
    } catch (e) {
      return Object.assign(base, { state: 'fail', reason: `执行异常: ${e.message}` });
    }
    const exit = typeof r.status === 'number' ? r.status : null;
    const expect = Number.isInteger(check.expectExit) ? check.expectExit : 0;
    if (exit === expect) {
      return Object.assign(base, { state: 'pass', evidence: `exit=${exit}` });
    }
    const tail = _str(r.stderr || r.stdout).slice(-300);
    return Object.assign(base, {
      state: 'fail',
      reason: `命令退出码 ${exit === null ? 'null' : exit}，期望 ${expect}${tail ? `: ${tail}` : ''}`,
    });
  }
  if (check.kind === 'diff') {
    if (typeof ctx.diffNonEmpty === 'function') {
      const ok = !!ctx.diffNonEmpty();
      return Object.assign(base, {
        state: ok ? 'pass' : 'fail',
        reason: ok ? '' : '工作区 diff 为空',
      });
    }
    const r = (ctx.spawn || _defaultSpawn)('git diff --stat', { cwd: repoRoot, timeoutMs: 15000 });
    const out = _str(r.stdout);
    const ok = r.status === 0 && out.length > 0;
    return Object.assign(base, { state: ok ? 'pass' : 'fail', reason: ok ? '' : '工作区 diff 为空' });
  }
  return Object.assign(base, { state: 'fail', reason: `未知校验类型: ${check.kind}` });
}

/**
 * 执行完成校验。
 * @param {object} task { goal, acceptance, tests, expectedArtifacts, criteria, diffNonEmpty }
 * @param {object} [ctx] { repoRoot, spawn, exists, stat, diffNonEmpty, timeoutMs }
 * @returns {Promise<{status:string, verified:boolean, checks:object[], failed:object[], passed:number, total:number, reason:string}>}
 */
async function verifyCompletion(task, ctx = {}) {
  const checks = normalizeChecks(task);
  if (checks.length === 0) {
    const reason = 'no_verifiable_acceptance: 任务未声明可执行验收条件 (tests / expectedArtifacts / criteria)';
    return {
      status: TASK_STATUS.PARTIAL,
      verified: false,
      checks: [],
      failed: [{ id: 'acceptance', desc: '验收条件', reason }],
      passed: 0,
      total: 0,
      reason,
    };
  }
  const results = checks.map((c) => _runOneCheck(c, ctx));
  const required = results.filter((r) => r.required);
  const failed = required.filter((r) => r.state === 'fail');
  const passed = results.filter((r) => r.state === 'pass').length;
  let status;
  if (failed.length > 0) {
    status = failed.length === required.length ? TASK_STATUS.FAILED : TASK_STATUS.PARTIAL;
  } else if (required.every((r) => r.state === 'pass')) {
    status = TASK_STATUS.COMPLETED;
  } else {
    status = TASK_STATUS.PARTIAL;
  }
  return {
    status,
    verified: status === TASK_STATUS.COMPLETED,
    checks: results,
    failed: failed.map((r) => ({ id: r.id, desc: r.desc, reason: r.reason })),
    passed,
    total: results.length,
    reason: failed.length ? `未通过 ${failed.length} 项校验` : '全部校验通过',
  };
}

function formatUnverifiedList(failed) {
  const list = Array.isArray(failed) ? failed : [];
  if (!list.length) {
    return '未通过项: 无';
  }
  return ['未通过项清单:', ...list.map((f, i) => `  ${i + 1}. [${f.id}] ${f.desc || ''} — ${f.reason || '未验证'}`)].join('\n');
}

/**
 * 循环内验证门：失败可要求回到循环重验，最多 maxReverify 次。
 */
class CompletionVerificationGate {
  constructor(task, ctx = {}, opts = {}) {
    this.task = task || {};
    this.ctx = ctx;
    this.maxReverify = Number.isInteger(opts.maxReverify) ? opts.maxReverify : N_REVERIFY;
    this.reverifyCount = 0;
    this.last = null;
  }

  async verify() {
    this.last = await verifyCompletion(this.task, this.ctx);
    return this.last;
  }

  canReverify() {
    return this.reverifyCount < this.maxReverify;
  }

  consumeReverify() {
    if (!this.canReverify()) {
      return false;
    }
    this.reverifyCount += 1;
    return true;
  }

  buildReverifyMessage(result) {
    const failed = result && Array.isArray(result.failed) ? result.failed : [];
    return `[完成验证未通过，请修复后重新完成] 共 ${failed.length} 项未通过：\n${formatUnverifiedList(failed)}\n修复后继续调用工具完成并给出最终结果。`;
  }
}

module.exports = {
  TASK_STATUS,
  TASK_STATUS_VALUES,
  N_REVERIFY,
  normalizeChecks,
  verifyCompletion,
  formatUnverifiedList,
  CompletionVerificationGate,
};
