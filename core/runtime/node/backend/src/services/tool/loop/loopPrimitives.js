'use strict';

/**
 * loopPrimitives.js — 主循环消费的两个小型原语,自 toolUseLoopCore.js 逐字搬运
 * (T-012 第二十八批,god-file 续拆)。
 *
 *   - IterationBudget          有界迭代预算(耗尽后再放行一次 grace 收尾轮)
 *   - _canonicalizeToolCall    工具调用名/参数规整(fn-like 内联参数 → 结构化 params,
 *                             再走 claudeCompat.normalizeToolCall 单源)
 *
 * 两者都只被 runToolUseLoop 体内消费,零闭包依赖:IterationBudget 纯本地状态;
 * _canonicalizeToolCall 只读入 claudeCompat 的 normalizeToolCall(搬运出处同款 require,
 * 模块缓存同一实例,行为逐字节不变)。
 */
const { normalizeToolCall } = require('../../claudeCompat');

/**
 * Thread-safe iteration budget with grace call support.
 * When depleted, allows one final "grace" iteration for the model to summarize.
 */
class IterationBudget {
  constructor(max) {
    this._max = max;
    this._used = 0;
    this._graceUsed = false;
  }
  get remaining() {
    return Math.max(0, this._max - this._used);
  }
  get depleted() {
    return this._used >= this._max;
  }
  get graceAvailable() {
    return this.depleted && !this._graceUsed;
  }
  consume() {
    this._used++;
  }
  useGrace() {
    this._graceUsed = true;
  }
  get used() {
    return this._used;
  }
  get max() {
    return this._max;
  }
}

function _canonicalizeToolCall(call) {
  if (!call || call.legacy) {
    return call;
  }
  try {
    let rawName = String(call.name || '');
    let rawParams = call.params || {};
    const fnLike = rawName.match(/^([A-Za-z_][\w-]*)\s*\(([\s\S]*)\)$/);
    if (fnLike) {
      rawName = fnLike[1];
      const inlineArg = String(fnLike[2] || '').trim();
      if (inlineArg && Object.keys(rawParams).length === 0) {
        if (/^(shell_command|shellCommand|bash|powershell|cmd|pwsh|sh)$/i.test(rawName)) {
          rawParams = { command: inlineArg };
        } else if (/^(open_app|openApp)$/i.test(rawName)) {
          rawParams = { name: inlineArg };
        }
      }
    }
    const normalized = normalizeToolCall(rawName, rawParams);
    if (normalized && normalized.name) {
      return {
        ...call,
        name: normalized.name,
        params: normalized.params || {},
      };
    }
  } catch {
    /* keep original call */
  }
  return call;
}

module.exports = { IterationBudget, _canonicalizeToolCall };
