'use strict';

/**
 * check-single-loop-runtime.js — 「单一循环路径」**运行时**验证（只读，可重复执行）。
 *
 * 与 core/scripts/check-single-loop-audit.js 的分工：
 *   - audit  脚本查**静态结构**（源码里还有没有自然循环的痕迹）
 *   - 本脚本查**运行时行为**（模块能否真实加载、统一循环是否仍可用、默认是否开启）
 *
 * 背景：2026-11-24 单循环路径归一迁移（[DESIGN-ARCH-096 附]）把 cli/aiChatCore.js
 * 里的自然语言工具循环整块退役，统一循环 services/tool/toolUseLoopCore.js 的
 * runToolUseLoop 成为**唯一的工具执行所有者**。
 *
 * 配套：
 *   - CI 守卫：core/scripts/ci/check-single-loop-path.js
 *   - 静态审计：core/scripts/check-single-loop-audit.js
 *   - 契约测试：src/cli/aiChatCore.singleLoopPath.test.js
 *
 * 用法：node core/scripts/check-single-loop-runtime.js
 */

const path = require('node:path');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const CLI_ROOT = path.resolve(__dirname, '../../../../../terminal/src/cli');

const results = [];
function check(id, label, fn) {
  try {
    fn();
    results.push({ id, label, ok: true, detail: '' });
  } catch (err) {
    results.push({ id, label, ok: false, detail: err && err.message ? err.message : String(err) });
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

check('load-ai-chat-core', 'aiChatCore 可真实加载', () => {
  const mod = require(path.join(CLI_ROOT, 'aiChatCore.js'));
  assert(typeof mod.chat === 'function', '未导出 chat()');
});

check('load-unified-loop', '统一循环可加载且导出 runToolUseLoop', () => {
  const loop = require(path.join(BACKEND_ROOT, 'src', 'services', 'tool', 'toolUseLoop.js'));
  assert(typeof loop.runToolUseLoop === 'function', '未导出 runToolUseLoop');
});

check('load-agent-tool', 'AgentTool 可加载', () => {
  require(path.join(BACKEND_ROOT, 'src', 'tools', 'AgentTool', 'index.js'));
});

check('unified-loop-default-on', '统一循环默认开启', () => {
  const { isEnabled } = require(path.join(BACKEND_ROOT, 'src', 'services', 'tool', 'toolUseLoop.js'));
  const prev = process.env.KHY_TOOL_LOOP;
  try {
    delete process.env.KHY_TOOL_LOOP;
    assert(isEnabled() === true, 'KHY_TOOL_LOOP 未设时 isEnabled() 应为 true');
    process.env.KHY_TOOL_LOOP = 'false';
    assert(isEnabled() === false, 'KHY_TOOL_LOOP=false 时 isEnabled() 应为 false');
  } finally {
    if (prev === undefined) delete process.env.KHY_TOOL_LOOP;
    else process.env.KHY_TOOL_LOOP = prev;
  }
});

check('no-legacy-loop-entry', 'aiChatCore 不再暴露自然循环入口', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(
    path.join(CLI_ROOT, 'aiChatCore.js'),
    'utf8'
  );
  assert(!src.includes('if (!opts.disableNaturalToolLoop'), '自然循环入口仍存在');
  assert(!src.includes('while (loopCount < TOOL_LOOP_MAX)'), '自然循环 while 仍存在');
});

check('collected-tool-results-hoisted', 'collectedToolResults 在函数级声明', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(
    path.join(CLI_ROOT, 'aiChatCore.js'),
    'utf8'
  );
  assert(
    /const collectedToolResults = \[\];/.test(src),
    'collectedToolResults 缺少函数级声明（块外消费点会抛 ReferenceError）'
  );
});

const w = 66;
process.stdout.write('== 单一循环路径 · 运行时验证 ==\n');
process.stdout.write(`根: ${BACKEND_ROOT}\n`);
process.stdout.write('-'.repeat(w) + '\n');
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  process.stdout.write(`[${(r.ok ? 'PASS' : 'GAP').padEnd(7)}] ${r.label}\n`);
  if (r.detail) process.stdout.write(`          ${r.detail}\n`);
}
process.stdout.write('-'.repeat(w) + '\n');
process.stdout.write(`汇总：${results.length - failed} PASS · ${failed} GAP\n`);
process.exitCode = failed === 0 ? 0 : 1;
