'use strict';

// controlEcho.test.cjs — 桌面端「人在环」决定的人话回显契约。
//
// 用户报障：审批卡 / 提问卡选完之后没有任何回显。根因是 `App.tsx` 的
// `resolveControl` 原先只做出队 + fire-and-forget IPC，`messageSlice` 全文件没有一个
// control/permission/question action；卡片是消息流上方的临时 overlay，出队即卸载。
// 同时 AskUserQuestion 的工具卡结果被后端占位符永久钉在 'Question queued for user'。
//
// 本文件钉住修复后的契约：
//   (a) 判词口径与 TUI 既有基线一致（useQueryBridge.buildDecisionRecord +
//       permissionNotice.decisionVerdict）——同一件事两个前端不说两种话；
//   (b) 审批三选一各自出各自的判词，未知 behavior **如实回显不假装批准**；
//   (c) 提问把 answers 拍成「Q → A」多行；取消走取消判词；拿不到 answers 也不假装答了；
//   (d) 纯叶子：零 IO、零 require、绝不抛——坏输入一律降级成一句如实的「已记录」；
//   (e) 接线真实存在：App.tsx 的 resolveControl 必须调 buildControlEcho 并把
//       lines 写进 updateToolExecution（源码级断言，本仓无 jsdom）。
//
// 风格照 toolExecutionTurn.test.cjs：用仓里的 typescript 转译求值，接线用源码级断言。
// runner 纪律：node:test；绝不用裸 describe/test/expect（会被 node --test 扫走）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const echoPath = join(projectRoot, 'src', 'renderer', 'utils', 'controlEcho.ts');
const appPath = join(projectRoot, 'src', 'renderer', 'App.tsx');

function read(p) {
  // 去掉 BOM：部分源文件带 UTF-8 BOM，转译后会成为正文字符
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

function loadCjs(src) {
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

const { buildControlEcho } = loadCjs(read(echoPath));

// ── A. 审批三选一：判词口径对齐 TUI permissionNotice.decisionVerdict ──

const approvalReq = (command = 'rm -rf build') => ({
  tool_name: 'Bash',
  input: { command, _guardReason: '高风险命令' },
});

test('审批 · 允许本次 → 点名工具与目标', () => {
  const e = buildControlEcho(approvalReq(), { behavior: 'allow' });
  assert.equal(e.toolName, 'Bash');
  assert.equal(e.lines.length, 1);
  assert.match(e.lines[0], /^已允许本次执行 Bash（目标：rm -rf build）$/);
  assert.equal(e.summary, e.lines[0]);
});

test('审批 · 始终允许 → 与「允许本次」区分得开，且说明本会话免审', () => {
  const e = buildControlEcho(approvalReq(), { behavior: 'allow-always' });
  assert.match(e.lines[0], /^已始终允许 Bash（本会话内免审）$/);
  // 不得与 allow 判词相同——否则用户分不清自己选了哪个
  const once = buildControlEcho(approvalReq(), { behavior: 'allow' });
  assert.notEqual(e.lines[0], once.lines[0]);
});

test('审批 · 拒绝 → 明确说拒绝，不得含任何「允许」字样', () => {
  const e = buildControlEcho(approvalReq(), { behavior: 'deny' });
  assert.match(e.lines[0], /^已拒绝 Bash$/);
  assert.doesNotMatch(e.lines[0], /允许/);
});

test('审批 · 未知 behavior → 如实回显，不假装批准', () => {
  // TUI decisionVerdict 的同一条纪律：未知值出 `• 决定 <d>` 而不是默认成批准。
  const e = buildControlEcho(approvalReq(), { behavior: 'discuss' });
  assert.match(e.lines[0], /^已记录对 Bash 的决定：discuss$/);
  assert.doesNotMatch(e.lines[0], /允许/);
});

test('审批 · 拿不到 command 时目标退化为 input 的 JSON 摘要，不崩', () => {
  const e = buildControlEcho({ tool_name: 'Bash', input: { path: '/tmp/x' } }, { behavior: 'allow' });
  assert.match(e.lines[0], /^已允许本次执行 Bash（目标：\{"path":"\/tmp\/x"\}）$/);
});

// ── B. 提问：answers 拍成「Q → A」，替掉永久假的排队占位符 ──────────

const canonicalApproval = () => ({
  version: 1,
  subtype: 'can_use_tool',
  kind: 'approval',
  requestId: 'req-canonical',
  correlationId: { turnId: 'turn-1', runId: 'run-1', taskId: 'task-1', callId: 'call-1' },
  subject: {
    tool: 'Bash', target: 'rm -rf build', argsDigest: 'a'.repeat(64), risk: 'high',
    irreversible: true, policyVersion: 'collaboration-v1',
  },
  presentation: { title: '确认执行 Bash', summary: '删除构建目录' },
  actions: [{ id: 'allow-once', label: '允许本次', decision: 'allow', scope: 'once' }],
  items: [], questions: [], requireTyped: true,
});

test('canonical 审批 · 从 subject 取工具与目标，typed YES 不改变判词', () => {
  const e = buildControlEcho(canonicalApproval(), {
    version: 1, requestId: 'req-canonical', decision: 'allow', scope: 'once', typed: 'YES',
  });
  assert.equal(e.toolName, 'Bash');
  assert.match(e.lines[0], /^已允许本次执行 Bash（目标：rm -rf build）$/);
});

test('canonical 审批 · task scope 与 always scope 分别回显', () => {
  const task = buildControlEcho(canonicalApproval(), {
    version: 1, requestId: 'req-canonical', decision: 'allow', scope: 'task', typed: 'YES',
  });
  assert.match(task.summary, /已允许本任务继续执行 Bash/);
  const always = buildControlEcho(canonicalApproval(), {
    version: 1, requestId: 'req-canonical', decision: 'allow', scope: 'always', typed: 'YES',
  });
  assert.match(always.summary, /已始终允许 Bash/);
});

test('canonical v2 审批 · 从 binding 取工具与 ResourceRef 目标', () => {
  const request = {
    ...canonicalApproval(),
    version: 2,
    binding: {
      tool: 'Bash', target: { kind: 'command', command: 'rm -rf build' }, argsDigest: 'a'.repeat(64),
      policyVersion: 'collaboration-v2', risk: 'high', irreversible: true, redlines: [],
    },
    correlationId: { sessionId: 's', turnId: 'turn-1', runId: 'run-1' },
    requestDigest: 'b'.repeat(64),
  };
  const e = buildControlEcho(request, {
    version: 2, requestId: 'req-canonical', decision: 'allow', scope: 'once', typed: 'YES',
  });
  assert.equal(e.toolName, 'Bash');
  assert.match(e.lines[0], /^已允许本次执行 Bash（目标：rm -rf build）$/);
});

test('canonical 澄清 · answers 直接读取，不依赖 legacy updatedInput', () => {
  const base = canonicalApproval();
  const request = {
    ...base, kind: 'clarification',
    subject: { ...base.subject, tool: 'AskUserQuestion', target: 'user-choice' },
    actions: [{ id: 'answer', label: '提交答案', decision: 'answer', scope: 'once' }],
    questions: [{ questionId: 'q1', header: '包管理', question: '用哪个包管理器？', options: [{ id: 'npm', label: 'npm' }], multiSelect: false, allowCustom: true }],
  };
  const e = buildControlEcho(request, {
    version: 1, requestId: 'req-canonical', decision: 'answer', scope: 'once', answers: { q1: 'npm' },
  });
  assert.equal(e.summary, '已回答「AskUserQuestion」的 1 个问题');
  assert.match(e.lines[1], /q1 → npm/);
});

const questionReq = () => ({
  tool_name: 'AskUserQuestion',
  input: {
    questions: [
      { question: '用哪个包管理器？', options: ['npm', 'pnpm'] },
      { question: '要写测试吗？', options: ['是', '否'] },
    ],
  },
});

test('提问 · answers 对象形态 → 每题一行「Q → A」，带计数', () => {
  const e = buildControlEcho(questionReq(), {
    behavior: 'allow',
    updatedInput: { answers: { '用哪个包管理器？': 'pnpm', '要写测试吗？': '是' } },
  });
  assert.equal(e.toolName, 'AskUserQuestion');
  assert.equal(e.summary, '已回答「AskUserQuestion」的 2 个问题');
  assert.deepEqual(e.lines, [
    '你的回答（2 问）：',
    '  用哪个包管理器？ → pnpm',
    '  要写测试吗？ → 是',
  ]);
});

test('提问 · answers 数组形态（TUI buildDecisionRecord 的产出）同样吃得下', () => {
  const e = buildControlEcho(questionReq(), {
    behavior: 'allow',
    updatedInput: {
      answers: [{ question: '用哪个包管理器？', choice: ['npm', 'yarn'] }],
    },
  });
  assert.match(e.lines[1], /^  用哪个包管理器\？ → npm, yarn$/);
});

test('提问 · 多选答案用逗号拼成一个 choice，不出现 [object Object]', () => {
  const e = buildControlEcho(questionReq(), {
    behavior: 'allow',
    updatedInput: { answers: { '用哪个包管理器？': ['npm', 'pnpm', 'yarn'] } },
  });
  assert.match(e.lines[1], /npm, pnpm, yarn/);
  assert.doesNotMatch(e.lines.join('\n'), /object Object/);
});

test('提问 · 取消 → 取消判词，不得写成已回答', () => {
  const e = buildControlEcho(questionReq(), { behavior: 'deny' });
  assert.match(e.summary, /^已取消回答「AskUserQuestion」的提问$/);
  assert.doesNotMatch(e.summary, /已回答/);
});

test('提问 · 取不到 answers → 如实说未取到明细，不假装答了', () => {
  const e = buildControlEcho(questionReq(), { behavior: 'allow', updatedInput: {} });
  assert.match(e.summary, /未取到答案明细/);
  assert.doesNotMatch(e.summary, /已回答「AskUserQuestion」的 \d+ 个问题/);
});

// ── C. 纯叶子纪律：坏输入绝不抛，一律降级 ─────────────────────────

test('纯叶子：null / undefined / 坏形状一律不抛，且给一句如实的判词', () => {
  for (const req of [null, undefined, {}, { tool_name: 42, input: 'nope' }, { input: [] }]) {
    for (const res of [null, undefined, {}, { behavior: 42 }, { updatedInput: 7 }]) {
      const e = buildControlEcho(req, res);
      assert.equal(typeof e.toolName, 'string');
      assert.ok(e.toolName.length > 0, 'toolName 不得为空');
      assert.ok(Array.isArray(e.lines) && e.lines.length >= 1, 'lines 至少一行');
      assert.ok(e.summary.length > 0, 'summary 不得为空');
    }
  }
});

test('纯叶子：确定性——同输入两次输出逐字节相同', () => {
  const a = buildControlEcho(approvalReq('ls -la'), { behavior: 'allow' });
  const b = buildControlEcho(approvalReq('ls -la'), { behavior: 'allow' });
  assert.deepEqual(a, b);
});

test('纯叶子：不碰 Date.now / Math.random（否则桌面端测试与渲染都会不确定）', () => {
  // 先剥注释：契约注释里会提到这两个名字（说明"本叶子刻意不用它们"），
  // 对原文断言会把说明文字当违规——同 toolExecutionTurn.test.cjs 的剥注释理由。
  const src = stripComments(read(echoPath));
  assert.doesNotMatch(src, /Date\.now\(\)/);
  assert.doesNotMatch(src, /Math\.random\(\)/);
  assert.doesNotMatch(src, /\brequire\(/);
});

// ── D. 接线真实存在（源码级断言；本仓无 jsdom，不为此新增依赖）─────

test('接线：accepted/duplicate ack 后才写回显并删除 pending', () => {
  const src = stripComments(read(appPath));

  assert.match(src, /buildControlEcho\(/, '必须构造回显');
  assert.match(
    src,
    /updateToolExecution\(\{[\s\S]{0,200}result:\s*echo\.lines\.join\('\\n'\)/,
    '必须把回显写进 updateToolExecution 的 result，否则用户仍看不到'
  );
  const ackIdx = src.indexOf("ack.status === 'accepted' || ack.status === 'duplicate'");
  assert.ok(ackIdx > -1, '必须等待 accepted/duplicate ack');
  const ackBody = src.slice(ackIdx, src.indexOf('next.delete(event.requestId)', ackIdx));
  assert.match(ackBody, /writeControlEcho\(entry\)/, '回显要在删除 pending 之前发生');
  assert.doesNotMatch(src, /setControlQueue\(\(q\) => q\.slice\(1\)\)/, '不得在提交时立即出队');
});

test('接线：不得按 status 过滤执行记录——AskUserQuestion 到这一步已是 success', () => {
  const src = stripComments(read(appPath));
  // 老写法 `e.status === 'running'` 会让提问卡匹配不上，回归成无回显
  assert.doesNotMatch(
    src,
    /\.find\(\(e\) => e\.name === echo\.toolName && e\.status/,
    '匹配执行记录时不得叠加 status 条件'
  );
});
