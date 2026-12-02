'use strict';

/**
 * turnState.js — 工具循环的「一次性待发载荷」状态袋(T-012 第一步)。
 *
 * toolUseLoopCore.js 的 runToolUseLoop 曾用六个函数级 `_pending*` 局部变量承载
 * 「下一次 chat() 才消费、消费即清」的载荷(结构化 tool_result blocks / assistant
 * tool_use+thinking 回显 / followUp 语义 / 断线重连提示 / LSP 诊断累加器),
 * 外加三个块级 hint。它们分散在 10900 行函数体的声明区、循环顶部、调用装配处、
 * 工具结果回灌处等七八个位置,「谁写、谁清、清没清」要跨数百行对照——这正是
 * 2026-09-28「同一个表格重复输出多次」事故的土壤(见 oneshotToolBlocks 测试头注:
 * 载荷曾写在每次迭代都 spread 的 effectiveChatOpts 上,无人清空)。
 *
 * 本类把这些标志收拢成一个显式生命周期袋:
 *   - beginChatCall()  取出本次载荷并立即清空(装配 _callOpts 用)
 *   - clearOneShot()   只清四个 chat 载荷(与旧 3122-3125 行逐字节等价)
 *   - takeInertiaReconnectHint() / takeLspDiagnostics()  pull-clear 语义
 * 行为保真:字段名/初值/清空时机与旧局部变量一一对应,零语义变化。
 * 长期方向是把 runToolUseLoop 的轮次状态进一步收进本类;本步只搬「一次性标志」。
 */
class LoopTurnState {
  constructor() {
    // 断线惯性:上一轮检测到惯性回合并完成已下达工具 → 待下一次 chat() 前注入的重连提示。
    this.inertiaReconnectHint = '';
    // 一次性结构化载荷:只搭紧随其工具批次的那一次 chat()。
    this.structuredBlocks = null;
    this.assistantToolUseBlocks = null;
    this.assistantThinkingBlocks = null;
    // 'tool_result' vs 'instruction':告诉 aiChatCore 无块跟进轮是工具输出还是纯指令。
    this.followUpKind = null;
    // LSP 诊断累加器:工具执行期间收集,冲刷进下一轮 currentMessage。
    this.lspDiagnostics = [];
    // 三个执行中提示(course 纠偏 / fpf / reflect):每轮工具结果块内声明-消费。
    this.courseHint = null;
    this.fpfHint = null;
    this.reflectHint = null;
  }

  /** 每轮重置三个 hint(对应旧块级 `let _pendingXHint = null;` 三行)。 */
  resetRoundHints() {
    this.courseHint = null;
    this.fpfHint = null;
    this.reflectHint = null;
  }

  /** pull-clear:取出重连提示并清空(旧 2847-2850 行语义)。 */
  takeInertiaReconnectHint() {
    const hint = this.inertiaReconnectHint;
    this.inertiaReconnectHint = '';
    return hint;
  }

  /**
   * 取出本次 chat() 的结构化载荷键值对,并立即清空四个一次性字段
   * (旧 3099-3125 行:装配 _callOpts 后紧接四行清空)。
   * 返回对象供调用方 spread 进 _callOpts —— 顺序在 ...effectiveChatOpts 之后。
   */
  beginChatCall() {
    const payload = {
      _structuredToolResultBlocks: this.structuredBlocks,
      _assistantToolUseBlocks: this.assistantToolUseBlocks,
      _assistantThinkingBlocks: this.assistantThinkingBlocks,
      _followUpTextKind: this.followUpKind || 'instruction',
    };
    this.clearOneShot();
    return payload;
  }

  /** 只清四个 chat 载荷(与旧 3122-3125 行逐字节等价)。 */
  clearOneShot() {
    this.structuredBlocks = null;
    this.assistantToolUseBlocks = null;
    this.assistantThinkingBlocks = null;
    this.followUpKind = null;
  }

  /** 收集一条 LSP 诊断(旧 `_pendingLspDiagnostics.push(...)`)。 */
  pushLspDiagnostics(diagnostics) {
    if (diagnostics) {
      this.lspDiagnostics.push(diagnostics);
    }
  }

  /** pull-clear:无诊断返 null,否则返回 join 后的文本并清空累加器。 */
  takeLspDiagnostics() {
    if (this.lspDiagnostics.length === 0) {
      return null;
    }
    const text = this.lspDiagnostics.join('\n');
    this.lspDiagnostics = [];
    return text;
  }
}

module.exports = { LoopTurnState };
