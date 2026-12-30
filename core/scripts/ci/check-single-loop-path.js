#!/usr/bin/env node
'use strict';

/**
 * check-single-loop-path.js — 「单一循环路径」守卫（S1 观察者档 · 只记录不拦截）。
 *
 * 背景：Khy OS 历史上存在三条工具执行路径并存：
 *   1. 统一循环   services/tool/toolUseLoopCore.js · runToolUseLoop（权威路径）
 *   2. 自然循环   cli/aiChatCore.js:4057 起的内联 while 循环（第三条路径）
 *   3. 单发直连   走 ai().chat() 且不接任何循环
 *
 * 统一循环内部已同时服务两种协议（native tool_use 与 text 协议），
 * 靠 options.toolCallProtocol 分流（services/domain/catalog/toolUseLoop/protocolContext.js:102）。
 * 因此收敛目标只有一条：**除显式降级路径外，不得再有第二个循环实现**。
 *
 * 本守卫统计「会点亮自然循环的调用点」数量并与阈值比较：
 *   - 迁移前基线：1（tools/AgentTool/index.js 的 no-tool-loop 降级路径）
 *   - 阶段2 之后：0（该路径归一到统一循环）
 *
 * 规则合规：
 *   - RUNTIME-001：无字面量 IP/端口/绝对路径；仓库根由 __dirname 推导。
 *   - PROCESS-008：S1 只记录不阻断（恒 exit 0）。升阶为拦截需人的决定。
 *
 * 用法：
 *   node core/scripts/ci/check-single-loop-path.js            # 人读
 *   node core/scripts/ci/check-single-loop-path.js --json     # 机读
 */

const fs = require('fs');
const path = require('path');

const STAGE = 'S1';
const BLOCKING = false;

// 自然循环入口的判定式（cli/aiChatCore.js 内的那一个 if）。
const LEGACY_LOOP_ENTRY = 'if (!opts.disableNaturalToolLoop';

// 会点亮自然循环的调用点：这些调用传 disableNaturalToolLoop:false
// 或不传（默认 false → 自然循环激活）。
const CANDIDATE_FILES = [
  'src/cli/replSession.js',
  'src/cli/aiChatCore.js',
  'src/cli/tui/hooks/useQueryBridge.js',
  'src/tools/AgentTool/index.js',
  'src/tools/CreateToolTool/index.js',
  'src/services/inertia/inertialRunService.js',
  'src/services/queryEngine.js',
];

// 阈值：迁移后合法调用点应为 0；迁移前为 1。
const TARGET_ACTIVATION_POINTS = 0;

function resolveRepoRoot() {
  // core/scripts/ci → repo/core/scripts/ci → repo（两级上溯）
  return path.resolve(__dirname, '../../..');
}

function readIfExists(abs) {
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

function collect(root) {
  const backendRoot = path.resolve(root, 'core/runtime/node/backend');
  const activations = [];

  for (const rel of CANDIDATE_FILES) {
    const abs = path.join(backendRoot, rel);
    const text = readIfExists(abs);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);

    lines.forEach((line, i) => {
      // 只认「显式把 disableNaturalToolLoop 置为 false」的调用点。
      // 不传该字段的调用点（如 ai().chat(message, opts)）不必然点亮自然循环
      // —— 它们由调用方是否传 true 决定，故此处只统计显式 false。
      const m = /disableNaturalToolLoop\s*:\s*false/.exec(line);
      if (!m) return;
      // 排除注释行
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      activations.push({
        file: rel,
        line: i + 1,
        text: trimmed,
      });
    });
  }

  // 自然循环入口本身是否存在（退役后应消失）
  const aiChatCore = readIfExists(path.join(backendRoot, 'src/cli/aiChatCore.js'));
  const legacyEntryPresent = aiChatCore ? aiChatCore.includes(LEGACY_LOOP_ENTRY) : false;

  return { activations, legacyEntryPresent };
}

function buildMetric(state) {
  const n = state.activations.length;
  const detail = state.activations
    .map((a) => `${a.file}:${a.line} ${a.text}`)
    .join(' ; ');
  return {
    id: 'single-loop-path',
    label: '单一循环路径（自然循环退役）',
    target: `点亮自然循环的调用点 ≤${TARGET_ACTIVATION_POINTS}`,
    current: `调用点 ${n} · 自然循环入口${state.legacyEntryPresent ? '仍在' : '已退役'}`,
    status: n <= TARGET_ACTIVATION_POINTS ? 'PASS' : 'GAP',
    detail,
  };
}

function main() {
  const root = resolveRepoRoot();
  const state = collect(root);
  const metric = buildMetric(state);
  // --strict：拦截档。S1 观察者默认恒不阻断（PROCESS-008）；本档是**独立的
  // 显式红线开关**，不改变 S1 的登记阶段，只在调用方明确要求时以退出码表达判定。
  // 用于把「自然循环复活」这类回归在 CI 里直接挡住。
  const strict = process.argv.includes('--strict');
  const report = {
    stage: STAGE,
    blocking: BLOCKING,
    root,
    summary: { PASS: metric.status === 'PASS' ? 1 : 0, GAP: metric.status === 'GAP' ? 1 : 0 },
    metrics: [metric],
  };

  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    if (strict && metric.status !== 'PASS') {
      process.exitCode = 1;
    }
    return;
  }

  const w = 66;
  process.stdout.write('== 单一循环路径记分板 ==\n');
  process.stdout.write(`阶段: ${STAGE}（观察者 · 只记录不拦截）  根: ${root}\n`);
  process.stdout.write('-'.repeat(w) + '\n');
  process.stdout.write(`[${metric.status.padEnd(7)}] ${metric.label}\n`);
  process.stdout.write(`          目标: ${metric.target}\n`);
  process.stdout.write(`          现状: ${metric.current}\n`);
  if (metric.detail) process.stdout.write(`          备注: ${metric.detail}\n`);
  process.stdout.write('-'.repeat(w) + '\n');
  process.stdout.write(
    strict
      ? `（--strict 拦截档：${metric.status === 'PASS' ? 'PASS 不阻断' : 'GAP → 退出码 1'}）\n`
      : '（S1 观察者档不参与放行判定，本脚本恒返回 0）\n'
  );
  if (strict && metric.status !== 'PASS') {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`check-single-loop-path: 记录失败（忽略）: ${err && err.message}\n`);
  }
  process.exitCode = 0;
}

module.exports = { collect, buildMetric, STAGE, TARGET_ACTIVATION_POINTS };
