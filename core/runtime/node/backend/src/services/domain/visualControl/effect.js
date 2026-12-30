/**
 * effect.js — expected-effect 判定的纯叶子（T-V2）。
 *
 * `screenshotChanged()` 只回答「屏幕变了没」；expected-effect 回答「变成预期了吗」
 * （DESIGN-MATH-010 G-11：sizeChanged 语义此前被丢弃）。CLI/桌面/手机三条线共用
 * 这一份比较规则：零 IO、确定性、绝不抛。
 *
 * expected 形态：
 *   { changed?: boolean, sizeChanged?: boolean }
 * before/after 形态（screenshotChanged 的返回面，允许部分缺失）：
 *   { changed?: boolean, sizeChanged?: boolean, width?: number, height?: number }
 */

'use strict';

const STATUS = Object.freeze({ PASS: 'pass', FAIL: 'fail', SKIP: 'skip' });

/**
 * @param {{changed?: boolean, sizeChanged?: boolean}|null} expected
 * @param {object|null} before
 * @param {object|null} after
 * @returns {{status: string, evidence: string}}
 */
function evaluateEffect(expected, before, after) {
  const exp = expected && typeof expected === 'object' ? expected : {};
  const hasChanged = typeof exp.changed === 'boolean';
  const hasSize = typeof exp.sizeChanged === 'boolean';
  if (!hasChanged && !hasSize) {
    return { status: STATUS.SKIP, evidence: '未声明 expected-effect（changed/sizeChanged 都没有）' };
  }
  if (!after || typeof after !== 'object') {
    return { status: STATUS.FAIL, evidence: '缺少 after 快照，无法核对 expected-effect' };
  }

  const parts = [];
  if (hasSize) {
    // sizeChanged 优先用显式字段；缺失时用宽高对比兜底（before 可缺）。
    let actual;
    if (typeof after.sizeChanged === 'boolean') {
      actual = after.sizeChanged;
    } else if (before && typeof before.width === 'number' && typeof after.width === 'number') {
      actual = before.width !== after.width
        || (typeof before.height === 'number' && typeof after.height === 'number' && before.height !== after.height);
    }
    if (actual === undefined) {
      return { status: STATUS.FAIL, evidence: 'sizeChanged 不可判定（快照无 sizeChanged 也无宽高）' };
    }
    parts.push(`sizeChanged=${actual}（期望 ${exp.sizeChanged}）`);
    if (actual !== exp.sizeChanged) {
      return { status: STATUS.FAIL, evidence: parts.join('；') };
    }
  }
  if (hasChanged) {
    if (typeof after.changed !== 'boolean') {
      return { status: STATUS.FAIL, evidence: 'changed 不可判定（after 快照缺 changed）' };
    }
    parts.push(`changed=${after.changed}（期望 ${exp.changed}）`);
    if (after.changed !== exp.changed) {
      return { status: STATUS.FAIL, evidence: parts.join('；') };
    }
  }
  return { status: STATUS.PASS, evidence: parts.join('；') };
}

module.exports = { STATUS, evaluateEffect };
