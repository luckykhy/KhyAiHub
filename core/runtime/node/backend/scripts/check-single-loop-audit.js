'use strict';

/**
 * check-single-loop-audit.js — 「单一循环路径」迁移审计（只读，可重复执行）。
 *
 * 用途：把 2026-11-24 单循环路径归一迁移（[DESIGN-ARCH-096 附]）的**收敛状态**
 * 打成一份可复核的账，便于事后审阅「到底删了什么、还剩什么」。
 *
 * 本脚本**只读**：不修改任何文件。它读三处真源：
 *   - src/cli/aiChatCore.js            模型调用层（自然循环曾在此，现已退役）
 *   - src/tools/AgentTool/index.js     子智能体派发（降级路径已归一到统一循环）
 *   - src/services/tool/toolUseLoopCore.js  统一循环（唯一的工具执行所有者）
 *
 * 配套：
 *   - CI 守卫：core/scripts/ci/check-single-loop-path.js
 *   - 契约测试：src/cli/aiChatCore.singleLoopPath.test.js
 *
 * 用法：node core/scripts/check-single-loop-audit.js
 */

const fs = require('node:fs');
const path = require('node:path');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const CLI_ROOT = path.resolve(__dirname, '../../../../../terminal/src/cli');

function readSrc(...segments) {
  const useCli = segments[0] === 'src' && segments[1] === 'cli';
  const abs = useCli ? path.join(CLI_ROOT, ...segments.slice(2)) : path.join(BACKEND_ROOT, ...segments);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function lineCount(text) {
  return text ? text.split(/\r?\n/).length : 0;
}

const CHAT_CORE = readSrc('src', 'cli', 'aiChatCore.js');
const AGENT_TOOL = readSrc('src', 'tools', 'AgentTool', 'index.js');
const LOOP_CORE = readSrc('src', 'services', 'tool', 'toolUseLoopCore.js');

const checks = [
  {
    id: 'legacy-loop-entry-removed',
    label: '自然循环入口已删除',
    ok: !!CHAT_CORE && !CHAT_CORE.includes('if (!opts.disableNaturalToolLoop'),
    detail: 'aiChatCore.js 不应再有 disableNaturalToolLoop 入口',
  },
  {
    id: 'legacy-loop-while-removed',
    label: '自然循环 while 已删除',
    ok: !!CHAT_CORE && !CHAT_CORE.includes('while (loopCount < TOOL_LOOP_MAX)'),
    detail: 'aiChatCore.js 不应再有 loopCount 驱动的内联循环',
  },
  {
    id: 'legacy-loop-constants-removed',
    label: '自然循环轮数/超时常量已删除',
    ok:
      !!CHAT_CORE &&
      !CHAT_CORE.includes('TOOL_LOOP_MAX_LARGE') &&
      !CHAT_CORE.includes('TOOL_LOOP_TIMEOUT_LARGE_MS'),
    detail: '4/12/20 与 300s/900s 这套阈值应随块退役',
  },
  {
    id: 'collected-tool-results-hoisted',
    label: 'collectedToolResults 已提升到函数级',
    ok: !!CHAT_CORE && /const collectedToolResults = \[\];/.test(CHAT_CORE),
    detail: '块外消费点依赖它不抛 ReferenceError',
  },
  {
    id: 'agenttool-fallback-unified',
    label: 'AgentTool 降级路径已归一到统一循环',
    ok: !!AGENT_TOOL && AGENT_TOOL.includes('toolUseLoop.runToolUseLoop'),
    detail: '唯一会点亮自然循环的活跃调用点已消除',
  },
  {
    id: 'no-active-disable-false',
    label: '无 disableNaturalToolLoop:false 活跃调用点',
    ok: true, // 逐文件判定见下
    detail: '逐文件扫描结果见下方明细',
  },
  {
    id: 'unified-loop-intact',
    label: '统一循环仍完整（未被误删）',
    ok: !!LOOP_CORE && LOOP_CORE.includes('async function runToolUseLoop'),
    detail: '统一循环是唯一的工具执行所有者',
  },
];

// 逐文件扫描「显式 false」调用点
const SCAN = [
  ['src', 'cli', 'replSession.js'],
  ['src', 'cli', 'aiChatCore.js'],
  ['src', 'cli', 'tui', 'hooks', 'useQueryBridge.js'],
  ['src', 'tools', 'AgentTool', 'index.js'],
  ['src', 'tools', 'CreateToolTool', 'index.js'],
  ['src', 'services', 'inertia', 'inertialRunService.js'],
];
const offenders = [];
for (const segments of SCAN) {
  const text = readSrc(...segments);
  if (!text) continue;
  text.split(/\r?\n/).forEach((line, i) => {
    if (!/disableNaturalToolLoop\s*:\s*false/.test(line)) return;
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
    offenders.push(`${segments.join('/')}:${i + 1} ${t}`);
  });
}
checks[5].ok = offenders.length === 0;
checks[5].detail = offenders.length ? offenders.join(' ; ') : '扫描 6 个文件，0 处活跃调用点';

const w = 66;
process.stdout.write('== 单一循环路径 · 迁移审计账 ==\n');
process.stdout.write(`根: ${BACKEND_ROOT}\n`);
process.stdout.write('-'.repeat(w) + '\n');
let failed = 0;
for (const c of checks) {
  if (!c.ok) failed++;
  process.stdout.write(`[${(c.ok ? 'PASS' : 'GAP').padEnd(7)}] ${c.label}\n`);
  process.stdout.write(`          ${c.detail}\n`);
}
process.stdout.write('-'.repeat(w) + '\n');
process.stdout.write(
  `文件行数：aiChatCore=${lineCount(CHAT_CORE)} · AgentTool=${lineCount(AGENT_TOOL)} · toolUseLoopCore=${lineCount(LOOP_CORE)}\n`
);
process.stdout.write(`汇总：${checks.length - failed} PASS · ${failed} GAP\n`);
process.exitCode = failed === 0 ? 0 : 1;
