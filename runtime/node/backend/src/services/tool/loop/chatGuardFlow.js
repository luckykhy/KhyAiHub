'use strict';

/**
 * chatGuardFlow.js — chat() 意外异常处理块的编排(T-012 第二步,自 toolUseLoopCore.js
 * 的 `catch (chatErr)` 块逐字搬运)。
 *
 * 防御纵深(门 KHY_TOOL_LOOP_CHAT_GUARD,默认开):网关契约是 generate() 返回
 * success:false 而非抛;但真正*意外*的异常(适配器 bug/解析崩溃/非预期 TypeError)
 * 会从 `await chat(...)` 穿透到调用方,杀掉整个多日无人值守 run。这里把它归一成
 * 「诚实的本轮结束」:本轮优雅收尾、会话继续下一步,而不是一次意外抛出中断连续几天的运行。
 *
 * 与 circuitBreaker.js 的纯函数不同,本块含真实 IO(parse-error 的一次 chat 重试、
 * 流式 awaitAll、FSM fire)——按 abortCascade 的搬运先例以**依赖注入**成编排函数:
 * 所有外层状态(chat/currentMessage/_callOpts/_streamingExec/_loopFsm/_parseErrorRetried)
 * 走参数,不回读外层闭包;返回裁决对象,接线处按 action 落地。
 *
 * 裁决形状:
 *   { action:'rethrow' }              门关 → 接线处重抛(逐字节回退到「异常穿透」旧行为)
 *   { action:'return', result }       诚实结束本轮(resumable,unexpectedChatError:true)
 *   { action:'continue', aiResult }   重试成功 → 接线处赋回 aiResult,继续正常流程
 *
 * 与旧代码的两处时序注记(观测等价,均有据):
 *   - _parseErrorRetried 置位经返回值带回、由接线处赋回;旧代码在重试前翻转——
 *     两者之间没有任何代码读取该标志(全文件仅此 catch 读它),等价。
 *   - 重试成功路径的 _forceNoToolsNext=false 不在块内执行:旧代码在该分支与 catch
 *     之后的公共路径各置一次(双重赋值),接线处 catch 之后的公共赋值已覆盖,终态相同。
 */

const { _loopBreadcrumb } = require('./diagnostics');

/**
 * 「诚实的本轮结束」返回形状(旧 return 字面量逐字段搬运;原 catch 内两处重复,收敛于此)。
 * @param {object} honest buildUnexpectedChatErrorResult 的产物
 * @param {object} p { toolCallLog, iteration }
 */
function _buildUnexpectedChatErrorReturn(honest, { toolCallLog, iteration }) {
  return {
    finalResponse: honest.finalResponse,
    toolCallLog,
    iterations: iteration,
    provider: 'none',
    tokenUsage: null,
    errorType: honest.errorType,
    error_code: honest.errorCode,
    resumable: true,
    continueHint: honest.continueHint,
    unexpectedChatError: true,
  };
}

/**
 * 处理一次 chat() 意外抛出,产出接线处可执行的裁决。
 * @param {object} p
 * @param {*} p.chatErr catch 到的异常(原样,供接线处 rethrow 用同一对象)
 * @param {number} p.iteration
 * @param {Function} p.chat 模型调用函数(parse-error 重试复用)
 * @param {string} p.currentMessage 本轮 message
 * @param {object} p.callOpts 本轮 _callOpts(重试时 spread 追加 _parseErrorRetry)
 * @param {object|null} p.streamingExec 流式预执行器(重试成功后 awaitAll)
 * @param {object|null} p.loopFsm FSM(retry 成功后 fire 'ai_replied')
 * @param {Array} p.toolCallLog
 * @param {boolean} p.parseErrorRetried 本轮是否已重试过 parse error
 * @returns {Promise<{action:'rethrow'}|{action:'return',result:object,parseErrorRetried?:boolean}|{action:'continue',aiResult:object,parseErrorRetried:boolean,touchedActivity:boolean}>}
 */
async function _handleUnexpectedChatError(p) {
  const {
    chatErr,
    iteration,
    chat,
    currentMessage,
    callOpts,
    streamingExec,
    loopFsm,
    toolCallLog,
    parseErrorRetried,
  } = p;
  const _chatGuard = require('../../chatErrorGuard');
  if (!_chatGuard.isEnabled(process.env)) {
    return { action: 'rethrow' };
  }
  try {
    _loopBreadcrumb('chat-unexpected-error', {
      iteration,
      message: _chatGuard._messageOf(chatErr),
    });
  } catch {
    /* breadcrumb best-effort */
  }
  const _honest = _chatGuard.buildUnexpectedChatErrorResult(chatErr, { iteration });
  // Self-heal: parse errors are transient — retry once before giving up
  if (_honest.retryable && !parseErrorRetried) {
    try {
      _loopBreadcrumb('chat-parse-error-retry', {
        iteration,
        message: _honest.message,
      });
    } catch {
      /* breadcrumb best-effort */
    }
    // Retry the chat call once
    try {
      const _aiResult = await chat(currentMessage, {
        ...callOpts,
        _parseErrorRetry: true,
      });
      // Retry succeeded — continue normal flow
      if (streamingExec) {
        try {
          await streamingExec.awaitAll();
        } catch {
          /* non-critical */
        }
      }
      if (loopFsm) {
        loopFsm.fire('ai_replied', { iteration, errorType: undefined });
      }
      return { action: 'continue', aiResult: _aiResult, parseErrorRetried: true, touchedActivity: true };
    } catch (retryErr) {
      // Retry also failed — return the original error result
      const _retryHonest = _chatGuard.buildUnexpectedChatErrorResult(retryErr, { iteration });
      return {
        action: 'return',
        result: _buildUnexpectedChatErrorReturn(_retryHonest, { toolCallLog, iteration }),
        parseErrorRetried: true,
      };
    }
  }
  return {
    action: 'return',
    result: _buildUnexpectedChatErrorReturn(_honest, { toolCallLog, iteration }),
  };
}

module.exports = { _handleUnexpectedChatError, _buildUnexpectedChatErrorReturn };
