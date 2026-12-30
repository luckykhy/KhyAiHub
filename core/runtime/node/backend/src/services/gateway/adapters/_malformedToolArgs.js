'use strict';

/**
 * _malformedToolArgs — 弱模型把超长工具参数流到一半截断/产出非法 JSON 时的共享诊断面。
 *
 * 旧行为（2026-12-08 tinsel-alpha 工作流死循环实录）：解析失败被静默吞成
 * `input: {}` 照常下发 tool_use → 客户端只能报一句不透明的 "Invalid tool
 * parameters" → 模型看不到原因 → 原样重发同一个超长调用 → 死循环。
 *
 * 本叶子把「解析彻底失败」变成**可纠正的诊断文本**（哪个工具/为什么/怎么改），
 * 调用方据此**不下发残缺 tool_use**，改发文本 —— 模型下一轮即可自我纠正。
 * safeJsonParse 修复出的非空部分对象不在本叶管辖内（保持既有行为）。
 *
 * 门：KHY_TOOL_ARGS_DIAGNOSIS（默认开；0/off/false/no → 逐字节回退旧的吞 {} 行为）。
 */

const ENV_NAME = 'KHY_TOOL_ARGS_DIAGNOSIS';

function isMalformedToolArgsDiagnosisEnabled(env) {
  const raw = String((env || process.env)[ENV_NAME] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(raw);
}

/**
 * 构造面向模型的纠正诊断（规则 2.2 模板：问题：原因，修复建议）。
 * @param {string} name 工具名
 * @param {string|undefined} rawArguments 原始参数串
 * @param {Error|null} parseError JSON.parse 抛出的错误
 */
function diagnoseMalformedToolArgs(name, rawArguments, parseError) {
  const length = typeof rawArguments === 'string' ? rawArguments.length : 0;
  const reason = String((parseError && parseError.message) || 'unknown').slice(0, 200);
  return (
    `工具调用被拒收：${name || '(未知名)'} 的参数不是合法 JSON` +
    `（解析失败：${reason}；原始长度 ${length} 字符）。` +
    '最常见原因是参数过大被输出截断。' +
    '修正方法：把一次性入参拆小（分步调用、只传必要字段）或缩短内嵌脚本后重试；不要原样重发同一调用。'
  );
}

/**
 * 判定「解析彻底失败」：parse 失败后修复结果为 null/undefined，或修复结果
 * 是**空对象**（safeJsonParse 的兜底值，无法区分「本来就没参」与「修不好」，
 * 但能走到这里说明 JSON.parse 已失败 —— 空对象必然不是可信参数）。
 * 注意：合法的 `{}` 参数走 JSON.parse 成功路径，不会进入本判定。
 */
function isUnrecoverableMalformedArgs(repaired, parseError) {
  if (parseError === null) return false; // JSON.parse 成功 → 不是畸形
  if (repaired === null || repaired === undefined) return true;
  if (typeof repaired === 'object' && !Array.isArray(repaired)) {
    return Object.keys(repaired).length === 0;
  }
  return false;
}

module.exports = {
  ENV_NAME,
  isMalformedToolArgsDiagnosisEnabled,
  diagnoseMalformedToolArgs,
  isUnrecoverableMalformedArgs,
};
