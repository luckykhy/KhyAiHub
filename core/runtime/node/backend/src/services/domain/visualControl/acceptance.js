/**
 * acceptance.js — 统一验收器（T-V2）：三条视觉执行线共用的验收面。
 *
 * 只由**已审批执行线**调用（ComputerUse risk=critical / PhoneGuiAgent risk=high /
 * guiEval Web API）——VisualControlTool 不暴露验收动作（见该工具 isReadOnly 的注释）。
 *
 * 组成：
 *   - checkpoint 判定复用 guiEval/CheckpointVerifier（7 类；semantic 走注入的多模态验证器）；
 *   - expected-effect 判定走 effect.js（补 G-11 的 sizeChanged 语义）；
 *   - 闸门 KHY_VISUAL_ACCEPTANCE = off | observe（默认）| enforce，S1 观察者起步：
 *     observe 只记录不阻断，enforce 是人的决定；回退 = observe/unset。
 *
 * 绝不抛：任何单条检查失败都降级为该条 fail，不影响其余条目。
 */

'use strict';

const { evaluateEffect, STATUS } = require('./effect');

const MODES = Object.freeze(['off', 'observe', 'enforce']);

function currentMode(env) {
  const raw = String((env || process.env || {}).KHY_VISUAL_ACCEPTANCE || '')
    .trim()
    .toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'no') {
    return 'off';
  }
  if (raw === 'enforce' || raw === '1' || raw === 'true' || raw === 'on' || raw === 'strict') {
    return 'enforce';
  }
  return 'observe';
}

function _verifierFrom(opts) {
  if (opts && opts.verifier) {
    return opts.verifier;
  }
  const { CheckpointVerifier } = require('../eval/guiEval/checkpointVerifier');
  return new CheckpointVerifier({ semanticVerifier: opts && opts.semanticVerifier });
}

/**
 * @param {object} opts
 * @param {string} [opts.taskId]
 * @param {Array<object>} [opts.checkpoints] guiEval checkpoint 形状
 * @param {object} [opts.runData] 截图/产物/轨迹（传给 CheckpointVerifier）
 * @param {{changed?: boolean, sizeChanged?: boolean}} [opts.expectedEffect]
 * @param {object} [opts.before] / [opts.after] 前后快照
 * @param {Function} [opts.verifier] 测试注入 { verify(cp, runData) }
 * @param {Function} [opts.semanticVerifier] 多模态验证器注入
 * @param {string} [opts.mode] 测试注入闸门档位
 * @returns {Promise<{verdict: string, mode: string, checks: object[], blockers: string[], warnings: string[]}>}
 */
async function verifyVisualTask(opts = {}) {
  const mode = MODES.includes(opts.mode) ? opts.mode : currentMode();
  const taskId = opts.taskId ? String(opts.taskId) : '';
  const checks = [];
  const blockers = [];
  const warnings = [];

  if (mode === 'off') {
    return {
      verdict: 'off',
      mode,
      checks,
      blockers,
      warnings: [`${taskId || '视觉任务'}: KHY_VISUAL_ACCEPTANCE=off，本次不验收（回退档）`],
    };
  }

  // ① checkpoint 判定
  const checkpoints = Array.isArray(opts.checkpoints) ? opts.checkpoints : [];
  let verifier = null;
  if (checkpoints.length) {
    try {
      verifier = _verifierFrom(opts);
    } catch (err) {
      warnings.push(`验收器不可用: ${(err && err.message) || err}`);
    }
  }
  for (const cp of checkpoints) {
    if (!verifier) {
      checks.push({ id: cp && cp.id, type: cp && cp.type, passed: false, unverified: true, evidence: '验收器不可用' });
      continue;
    }
    try {
      const r = await verifier.verify(cp, opts.runData || {});
      checks.push({
        id: cp && cp.id,
        type: cp && cp.type,
        passed: !!(r && r.passed),
        unverified: !!(r && r.unverified),
        evidence: String((r && r.evidence) || '').slice(0, 300),
      });
    } catch (err) {
      checks.push({
        id: cp && cp.id,
        type: cp && cp.type,
        passed: false,
        unverified: true,
        evidence: `检查异常: ${(err && err.message) || err}`,
      });
    }
  }

  // ② scripted assertions（调用方已算好的布尔检查，用于黄金路径等无固定 selector 的场景）
  for (const c of Array.isArray(opts.extraChecks) ? opts.extraChecks : []) {
    if (!c || typeof c !== 'object') {
      continue;
    }
    checks.push({
      id: c.id || 'assert',
      type: c.type || 'assert',
      passed: c.passed === true,
      unverified: c.unverified === true,
      evidence: String(c.evidence || '').slice(0, 300),
    });
  }

  // ③ expected-effect
  let effect = null;
  if (opts.expectedEffect) {
    effect = evaluateEffect(opts.expectedEffect, opts.before || null, opts.after || null);
    checks.push({ id: 'expected-effect', type: 'effect', passed: effect.status === STATUS.PASS, evidence: effect.evidence });
  }

  // ③ 裁决
  const failed = checks.filter((c) => !c.passed);
  const unverified = checks.filter((c) => c.unverified);
  let verdict;
  if (!checks.length) {
    verdict = 'skip';
    warnings.push(`${taskId || '视觉任务'}: 没有可验收的检查点与 expected-effect`);
  } else if (failed.length === 0) {
    verdict = 'pass';
  } else if (unverified.length === failed.length) {
    verdict = 'pending_review';
  } else {
    verdict = 'fail';
  }

  if (mode === 'enforce') {
    if (verdict === 'fail' || verdict === 'pending_review') {
      blockers.push(
        `${taskId || '视觉任务'}: 验收未通过（${verdict}）—— ` +
          checks.filter((c) => !c.passed).map((c) => `${c.id || c.type}:${c.evidence}`).join('；').slice(0, 500)
      );
    }
  } else {
    // observe：只记录不阻断（S1）。
    if (verdict !== 'pass') {
      warnings.push(`${taskId || '视觉任务'}: 观察档将判 ${verdict}（不阻断；enforce 才拦）`);
    }
    return { verdict: verdict === 'pass' ? 'pass' : `observed_${verdict}`, mode, checks, blockers: [], warnings };
  }

  return { verdict, mode, checks, blockers, warnings };
}

module.exports = { MODES, currentMode, verifyVisualTask };
