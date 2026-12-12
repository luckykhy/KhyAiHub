'use strict';

/**
 * terminalStructure.js — 终端唯一文法（单一真源，无回退分支）。
 *
 * 2026-12-07 定稿：默认 Ink TUI 与无 Ink 时的逐行适配器共用这一套，取长补短：
 *   - 取 Ink 的结构：一个工具一行、连续工具逐条可见、块间一空行、无圆角卡片。
 *   - 取逐行渲染的密度与稳健：中文动词 + 目标 + 结果量 + 真实耗时（toolDisplayLine
 *     的既有词表），不依赖 Ink 的备屏/帧高。
 *
 * 唯一工具形态（Ink 实时 / Ink 已提交 / 逐行适配器 三处逐字段相同）：
 *   ⏺ 读取 src/x.js · 340 行 · 0.2s      ← 运行中=黄，完成=绿，错误=红（字形上色）
 *   ✗ 执行 false — EXIT_1 failed         ← 错误也是同一行，原因接在破折号后
 *
 * 没有第二条 `⎿` 肘线，也没有旧渲染回退开关。
 * 逐行适配器运行中只让 spinner 显示 `动词 目标`，完成时向转录写唯一一行。
 */

const _SHELL_FAMILY = new Set(['bash', 'shell', 'shellcommand', 'command', 'terminal', 'pty']);

function _statusOf(result) {
  if (result == null) {
    return 'running';
  }
  if (result && (result.isError || result.is_error || result.error || result.success === false)) {
    return 'error';
  }
  if (result && result.severity === 'notice') {
    return 'notice';
  }
  return 'ok';
}

/**
 * 生成统一工具行。纯函数：不打印、不读 stdout。
 *
 * @param {string} name 工具名
 * @param {object|string} input 入参
 * @param {object|null} result 结果；null = 运行中
 * @param {number} [durationMs] 真实耗时；0/缺省 = 不显示
 * @param {{env?:object,cwd?:string}} [opts]
 * @returns {{status:string,header:string,elbow:string,verb:string,target:string,quantity:string,durationText:string}}
 */
function describeTool(name, input, result, durationMs, opts = {}) {
  const env = opts.env || process.env;
  const cwd = opts.cwd != null ? opts.cwd : process.cwd();
  const line = require('./toolDisplayLine');
  const verb = line.toolVerb(name);
  const target = line.toolTarget(name, input, { env, cwd });
  const status = _statusOf(result);

  let quantity = '';
  let full = '';
  if (result != null) {
    try {
      const parts = line.summarizeToolResultParts(name, result, input || {});
      full = (parts && parts.full) || '';
      quantity = line.resultSegment(parts, target) || '';
    } catch {
      /* 摘要失败不吞掉整行：退化为「字形 + 动词 + 目标」 */
    }
  }

  const durationText = Number(durationMs) > 0 ? line.formatToolDuration(durationMs) : '';
  // 唯一形态：一个工具恰好一行。成功把「结果量 · 耗时」放在同一行；错误把
  // 原因放在同一行并以 ✗ 起首。没有第二行 `⎿`。
  const glyph = status === 'error' ? '✗' : '⏺';
  let header = [glyph, verb, target].filter(Boolean).join(' ');
  let elbow = '';
  if (status === 'error') {
    const err = result && (result.error || result.message);
    const text = typeof err === 'string' && err.trim() ? err.trim() : '失败';
    header += ` — ${String(text).split('\n')[0]}`;
  } else {
    if (quantity) {
      header += ` · ${quantity}`;
    }
    if (durationText) {
      header += ` · ${durationText}`;
    }
    if (!quantity && !durationText && full) {
      const norm = String(name || '')
        .toLowerCase()
        .replace(/[\s_-]/g, '');
      if (!_SHELL_FAMILY.has(norm)) {
        header += ` · ${String(full).split('\n')[0]}`;
      }
    }
  }

  return { status, header, elbow, verb, target, quantity, durationText };
}

// ── 经典 REPL 打印器（与 Ink 完全同一行形态）──────────────────────────────
//
// 运行中不向转录写行：spinner 的标签就是 `动词 目标`（见 replSession），
// 工具完成时只打印唯一的一行完成态。并行工具因此也不会出现两条 bullet。

function _chalk() {
  return require('chalk').default || require('chalk');
}

function _paint(header, status) {
  const chalk = _chalk();
  const glyph = header.charAt(0);
  const painted =
    status === 'error'
      ? chalk.red(glyph)
      : status === 'ok'
        ? chalk.green(glyph)
        : chalk.yellow(glyph);
  return painted + header.slice(glyph.length);
}

function printResult(name, input, result, detail = '', durationMs = 0) {
  const d = describeTool(name, input, result, durationMs);
  if (d.status !== 'error' && !d.quantity && !d.durationText && detail) {
    d.header += ` · ${String(detail).split('\n')[0]}`;
  }
  console.log(`  ${_paint(d.header, d.status)}`);
  return true;
}

module.exports = {
  describeTool,
  printResult,
};
