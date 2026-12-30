'use strict';

/**
 * apiEnvelope — 万物 API 的【统一成功/异常信封】（[DESIGN-ARCH-249] §12）。
 *
 * 用户要求（2026-12-29）：万物 api 要有成功状态和异常状态；异常状态怎么办？
 * 答案：结构化错误码 + 「什么问题 + 怎么解决」的修复指引（规则 2.2 错误消息具体化），
 * 而不是裸错误串。消费者（脚本/CI/AI）按 code 分支处置，按 hint 自愈或上报。
 *
 * 信封形状（成功与异常同一骨架，只翻 success 与 code）：
 *   成功 { success:true,  code:'OK',      message, data }
 *   异常 { success:false, code:'<CODE>', message, hint, status }
 *
 * 纯函数 + 纯数据：零 IO，可穷尽单测。
 */

// ── 错误码注册表（单一真源）：码 → HTTP status / 消息模板 / 修复指引 ──────────
// 模板里的 {ctx} 由调用方注入上下文（如路径、op 名）。
const ERROR_CODES = {
  INVALID_ARG: {
    status: 400,
    message: '请求参数不合法：{ctx}',
    hint: '按接口文档补齐/修正字段后重试',
  },
  NOT_FOUND: {
    status: 404,
    message: '目标不存在：{ctx}',
    hint: '先确认目标真实存在（GET 查询），再执行写操作',
  },
  GATE_DENIED: {
    status: 403,
    message: '安全闸门拒绝：{ctx}',
    hint: '设置环境变量 KHY_DESKTOP_CONTROL=on（自主）| ask（每会话批准一次）后重试',
  },
  TOO_LARGE: {
    status: 413,
    message: '载荷超限：{ctx}',
    hint: '分片提交，或改用文件工具分段读写',
  },
  UPSTREAM_ERROR: {
    status: 502,
    message: '上游/执行器失败：{ctx}',
    hint: '稍后重试；持续失败时检查执行器依赖（如 UIA 后端/数据家目录）',
  },
  INTERNAL_ERROR: {
    status: 500,
    message: '内部错误：{ctx}',
    hint: '重试一次；仍失败则把 code+message 反馈给维护者',
  },
};

/** 成功信封。@param {object} data 业务数据 @param {string} [message] 人类可读摘要 */
function ok(data = {}, message = '成功') {
  return { success: true, code: 'OK', message, data };
}

/**
 * 异常信封。@param {string} code ERROR_CODES 键 @param {object} [opts]
 * { ctx: 注入消息模板的上下文, hint: 覆盖修复指引, message: 覆盖消息, status }
 */
function fail(code, opts = {}) {
  // 未知码归一为 INTERNAL_ERROR：消费者按 code 分支，拼错的码不应泄漏出注册表。
  const resolved = ERROR_CODES[code] ? code : 'INTERNAL_ERROR';
  const spec = ERROR_CODES[resolved];
  const ctx = opts.ctx == null ? '' : String(opts.ctx);
  const message = opts.message || spec.message.replace('{ctx}', ctx || '（无上下文）');
  return {
    success: false,
    code: resolved,
    message,
    hint: opts.hint || spec.hint,
    status: opts.status || spec.status,
  };
}

/** 便捷：参数缺失/非法 → INVALID_ARG。 */
function invalidArg(ctx) {
  return fail('INVALID_ARG', { ctx });
}

/** 便捷：安全闸门拒绝（门未开/熔断）→ GATE_DENIED。 */
function gateDenied(ctx) {
  return fail('GATE_DENIED', { ctx });
}

module.exports = {
  ERROR_CODES,
  ok,
  fail,
  invalidArg,
  gateDenied,
};
