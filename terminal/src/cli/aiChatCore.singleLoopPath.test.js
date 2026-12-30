'use strict';

/**
 * aiChatCore.singleLoopPath.test.js — 「单一循环路径」契约测试（node:test）。
 *
 * 背景：Khy OS 历史上存在**三条**工具执行路径并存：
 *   1. 统一循环   services/tool/toolUseLoopCore.js · runToolUseLoop（权威路径）
 *   2. 自然循环   cli/aiChatCore.js 内的内联 while 循环（轮数 4/12/20）
 *   3. 单发直连   走 ai().chat() 且不接任何循环
 *
 * 统一循环内部已同时服务 native tool_use 与 text 协议（靠 options.toolCallProtocol
 * 分流，见 services/domain/catalog/toolUseLoop/protocolContext.js:102），
 * 因此收敛目标只有一条：**除显式降级路径外，不得再有第二个循环实现**。
 *
 * 本测试钉住收敛后的不变量，防止自然循环被复活：
 *   ① aiChatCore 可真实加载并导出 chat()（不是「文本上看起来对」）；
 *   ② 自然循环的入口 if / while / 轮数常量全部不存在；
 *   ③ 退役时遗留的 collectedToolResults 在**函数级**声明（否则块外消费点
 *      `(x || [])` 会因未声明标识符抛 ReferenceError —— `||` 挡得住 undefined 值，
 *      挡不住 ReferenceError）；
 *   ④ 统一循环仍可加载并导出 runToolUseLoop / isEnabled；
 *   ⑤ AgentTool 可加载，且全仓不存在 disableNaturalToolLoop:false 的活跃调用点
 *      （该调用点曾是唯一会点亮自然循环的入口，阶段1 已把它归一到统一循环）。
 *
 * 配套的 CI 守卫：core/scripts/ci/check-single-loop-path.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CLI_DIR = __dirname;
const BACKEND_ROOT = path.resolve(CLI_DIR, '..', '..');

function readSrc(...segments) {
  return fs.readFileSync(path.join(BACKEND_ROOT, ...segments), 'utf8');
}

test('aiChatCore.js 可真实加载并导出 chat()', () => {
  const chatCore = require('./aiChatCore');
  assert.equal(typeof chatCore.chat, 'function');
});

test('自然循环入口 / while / 轮数常量全部不存在', () => {
  const src = readSrc('src', 'cli', 'aiChatCore.js');
  assert.ok(
    !src.includes('if (!opts.disableNaturalToolLoop'),
    '自然循环入口 if 不得复活'
  );
  assert.ok(
    !src.includes('while (loopCount < TOOL_LOOP_MAX)'),
    '自然循环 while 不得复活'
  );
  assert.ok(!src.includes('TOOL_LOOP_MAX_LARGE'), '自然循环轮数常量不得复活');
  assert.ok(!src.includes('TOOL_LOOP_TIMEOUT_LARGE_MS'), '自然循环超时常量不得复活');
});

test('退役遗留的 collectedToolResults 在函数级声明', () => {
  const src = readSrc('src', 'cli', 'aiChatCore.js');
  assert.match(
    src,
    /const collectedToolResults = \[\];/,
    'collectedToolResults 必须有函数级声明（块外两处消费点依赖它不抛 ReferenceError）'
  );
});

test('统一循环仍可加载并导出 runToolUseLoop / isEnabled', () => {
  const loop = require('../../../core/runtime/node/backend/src/services/tool/toolUseLoop');
  assert.equal(typeof loop.runToolUseLoop, 'function');
  assert.equal(typeof loop.isEnabled, 'function');
});

test('统一循环默认开启（KHY_TOOL_LOOP !== false）', () => {
  const { isEnabled } = require('../../../core/runtime/node/backend/src/services/tool/toolUseLoop');
  const prev = process.env.KHY_TOOL_LOOP;
  try {
    delete process.env.KHY_TOOL_LOOP;
    assert.equal(isEnabled(), true, '默认必须走统一循环');
    process.env.KHY_TOOL_LOOP = 'false';
    assert.equal(isEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.KHY_TOOL_LOOP;
    else process.env.KHY_TOOL_LOOP = prev;
  }
});

test('AgentTool 可加载', () => {
  require('../../../core/runtime/node/backend/src/tools/AgentTool/index');
});

test('全仓无 disableNaturalToolLoop:false 的活跃调用点', () => {
  const files = [
    ['src', 'cli', 'replSession.js'],
    ['src', 'cli', 'aiChatCore.js'],
    ['src', 'cli', 'tui', 'hooks', 'useQueryBridge.js'],
    ['src', 'tools', 'AgentTool', 'index.js'],
    ['src', 'tools', 'CreateToolTool', 'index.js'],
    ['src', 'services', 'inertia', 'inertialRunService.js'],
  ];
  const offenders = [];
  for (const segments of files) {
    const abs = path.join(BACKEND_ROOT, ...segments);
    if (!fs.existsSync(abs)) continue;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!/disableNaturalToolLoop\s*:\s*false/.test(line)) return;
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        return;
      }
      offenders.push(`${segments.join('/')}:${i + 1} ${trimmed}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    '不得再有 disableNaturalToolLoop:false 的活跃调用点（它会点亮已退役的自然循环）'
  );
});

test('AgentTool 降级路径走统一循环（不再直连自然循环）', () => {
  const src = readSrc('src', 'tools', 'AgentTool', 'index.js');
  assert.ok(
    src.includes('toolUseLoop.runToolUseLoop'),
    'AgentTool 降级路径必须走统一循环'
  );
});
