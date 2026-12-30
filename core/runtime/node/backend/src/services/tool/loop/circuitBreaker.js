'use strict';

/**
 * circuitBreaker.js — 循环检测器硬兜底(CIRCUIT BREAKER)两个分支的判定与文案
 * (T-012 第二步,自 toolUseLoopCore.js 的 `if (_circuitBroken)` 块逐字搬运)。
 *
 *   - _buildCircuitBreakerBailResult  再触发且已 arm 过 → 放弃重试的收尾返回形状
 *     (拿 lastResult 的净文本凑 40 字符当结论,否则给固定致歉;恒带「循环保护」黄字横幅)
 *   - _buildCircuitBreakerArmText     首次触发 → 追加进下一轮 message 的 [SYSTEM] 终止指令
 *     (强制 tools-free 收尾轮的口令;文案逐字节同旧)
 *
 * 纯叶子:零 IO、确定性、绝不抛。状态翻转(_circuitBrokenHandled/_circuitBroken/
 * _forceNoToolsNext)、message 追加、conversationMessages 推入与 continue 控制流
 * 留在接线处(toolUseLoopCore.js 调用点)——它们是闭包状态与循环控制,不属于纯函数。
 */

const chalk = require('chalk').default || require('chalk');
// strip 双兄弟在 toolUseLoopHelpers(搬运出处;helpers 不回依赖 loop/,无环)。
const { _stripToolCalls, _stripExecutionPlan } = require('../toolUseLoopHelpers');

/**
 * 二次触发且 tools-free 收尾轮已 arm 过 → 以 salvage 口径收尾,不再邀请模型重试。
 * @param {object} p
 * @param {object} [p.lastResult] 最近一次 chat 结果(取 reply / provider)
 * @param {Array} [p.toolCallLog] 本轮工具调用台账(原样进返回形状)
 * @param {number} [p.iteration] 当前迭代数
 * @returns {{finalResponse:string, toolCallLog:Array, iterations:number, provider:*, stopped:true, loopDetected:true}}
 */
function _buildCircuitBreakerBailResult({ lastResult, toolCallLog, iteration }) {
  const collected = _stripToolCalls(_stripExecutionPlan(lastResult?.reply || ''));
  const hasContent = collected.replace(/\s/g, '').length >= 40;
  return {
    finalResponse:
      (hasContent ? collected : '抱歉，我反复尝试但没有取得进展，无法完成这个请求。') +
      `\n\n${chalk.yellow('⚠ 已多次触发循环保护，停止重试。建议把问题拆小或换一种问法。')}`,
    toolCallLog,
    iterations: iteration,
    provider: lastResult?.provider,
    stopped: true,
    loopDetected: true,
  };
}

/**
 * 首次触发 → 追加进下一轮 message 的 [SYSTEM] 终止指令。
 * @returns {string}
 */
function _buildCircuitBreakerArmText() {
  return (
    '\n\n[SYSTEM: 循环保护已触发——你已多次调用工具但没有进展。' +
    '本轮禁止再调用任何工具。请只根据上方已经获取到的信息，直接用自然语言' +
    '给出最终答案；如果信息确实不足以完成，就如实、简洁地说明无法完成及原因。' +
    '不要复述计划、不要说“让我使用工具”之类的话。]'
  );
}

module.exports = { _buildCircuitBreakerBailResult, _buildCircuitBreakerArmText };
