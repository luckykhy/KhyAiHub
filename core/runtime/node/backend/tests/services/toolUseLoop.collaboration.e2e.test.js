'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-collab-e2e-'));
const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-collab-work-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = TMP_HOME;
process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
process.env.KHY_AUTO_WEBSEARCH_MODE = 'off';
process.env.KHY_PROMPT_STRUCTURING = '0';
process.env.KHY_TASK_CLOSURE = '0';
process.env.KHY_VERIFY_GATE = 'off';
process.env.KHY_VERIFY_NONEDIT = 'off';
process.env.KHY_DELIVERABLE_CLOSURE = 'off';
process.env.KHY_DELIVERY_GATE = 'off';
process.env.KHY_SYSCALL_GATEWAY = 'off';
process.env.KHY_EXEC_APPROVAL = 'off';

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const toolUseLoop = require(path.join(BACKEND_ROOT, 'src/services/toolUseLoop'));
const permissions = require(path.join(BACKEND_ROOT, 'src/services/tool/toolCallingPermissions'));
const { ApprovalBroker } = require(path.join(BACKEND_ROOT, 'src/services/tool/loop/approvalBroker'));

function toolBlock(name, input, id) {
  return { type: 'tool_use', name, input, id };
}

test('E2E: confirm 模式两个真实写入合并为一次批次审批，批准后原轮执行', async () => {
  const a = path.join(WORKSPACE, 'a.txt');
  const b = path.join(WORKSPACE, 'b.txt');
  const broker = new ApprovalBroker({ codec: null });
  const collaboration = {
    enabled: true,
    mode: 'confirm',
    stage: 'enforce',
    cwd: WORKSPACE,
    workspaceRoot: WORKSPACE,
    taskId: 'task-e2e',
    runId: 'run-e2e',
    turnId: 'turn-e2e',
    userId: 'u-e2e',
    sessionId: 's-e2e',
    broker,
  };
  const requests = [];
  let turn = 0;
  const chat = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        reply: '我会创建两个文件。',
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [
          toolBlock('writeFile', { path: a, content: 'A' }, 'c1'),
          toolBlock('writeFile', { path: b, content: 'B' }, 'c2'),
        ],
      };
    }
    return {
      reply: '已完成：a.txt 与 b.txt 均已创建并写入内容。' +
        '本次任务首先解析了用户要求创建的两个文件及其对应内容，然后通过统一的人机协作批次审批请求将两个写入动作一起展示给用户。' +
        '用户在批次中明确允许本次操作后，执行面再次校验了工具名、目标路径、参数指纹、任务标识与策略版本，确认授权没有越界后逐个执行写入。' +
        '第一个文件 a.txt 已写入字母 A，第二个文件 b.txt 已写入字母 B，两个文件都位于本次任务指定的工作区内，没有修改其它路径。' +
        '随后循环读取了工具执行结果，确认两个写入均返回成功，没有拒绝、超时、变参或跨会话授权问题。' +
        '本任务没有安装依赖、没有删除文件、没有访问外网、没有提交或推送代码，因此不需要触发任何红线审批。' +
        '最终交付状态为全部完成，用户可以通过打开这两个文件核对内容。' +
        Array(12).fill('以上结论均来自本轮真实工具执行结果与批次审批记录，没有未完成步骤或待确认事项。').join(''),
      stopReason: 'end_turn',
      provider: 'mock',
    };
  };

  const opts = {
    chat,
    chatOpts: { cwd: WORKSPACE },
    maxIterations: 4,
    sessionId: 's-e2e',
    requestId: 'r-e2e',
    collaboration,
    approvalBroker: broker,
    collaborationTraceContext: { collaboration, cwd: WORKSPACE, workspaceRoot: WORKSPACE, runId: 'run-e2e', turnId: 'turn-e2e', taskId: 'task-e2e', userId: 'u-e2e' },
    onControlRequest: async (request) => {
      requests.push(request);
      if (request.request.input.kind === 'batch') {
        return {
          behavior: 'allow',
          scope: 'once',
          itemDecisions: request.request.input.items.map((item) => ({ itemId: item.itemId, decision: 'allow', scope: 'once' })),
        };
      }
      return { behavior: 'allow', scope: 'once' };
    },
  };

  const result = await permissions.runWithSessionMode('default', () => toolUseLoop.runToolUseLoop('请创建 a.txt 和 b.txt，分别写入 A 和 B。', opts));
  assert.equal(requests.length, 1, '两个写入应合并为一次批次审批');
  assert.equal(requests[0].request.input.kind, 'batch');
  assert.equal(fs.readFileSync(a, 'utf8'), 'A');
  assert.equal(fs.readFileSync(b, 'utf8'), 'B');
  const writes = result.toolCallLog.filter((entry) => entry.tool === 'writeFile');
  assert.equal(writes.length, 2);
  assert.ok(writes.every((entry) => entry.result && entry.result.success));
  assert.ok(!result.maxIterationsReached);
  broker.close();
}, 120000);

test('E2E: fullAccess 普通写入自动，git commit 仍必须 typed 确认', async () => {
  const file = path.join(WORKSPACE, 'auto.txt');
  const broker = new ApprovalBroker({ codec: null });
  const collaboration = {
    enabled: true,
    mode: 'fullAccess',
    stage: 'enforce',
    cwd: WORKSPACE,
    workspaceRoot: WORKSPACE,
    taskId: 'task-e2e-2',
    runId: 'run-e2e-2',
    turnId: 'turn-e2e-2',
    userId: 'u-e2e',
    sessionId: 's-e2e',
    broker,
  };
  const requests = [];
  let turn = 0;
  const chat = async () => {
    turn += 1;
    if (turn === 1) return { reply: '先写文件。', stopReason: 'tool_use', provider: 'mock', toolUseBlocks: [toolBlock('writeFile', { path: file, content: 'ok' }, 'w1')] };
    if (turn === 2) return { reply: '再提交。', stopReason: 'tool_use', provider: 'mock', toolUseBlocks: [toolBlock('shell_command', { command: 'git commit -m "e2e"' }, 's1')] };
    return { reply: '已完成文件写入；提交未执行，因为未提供确认。', stopReason: 'end_turn', provider: 'mock' };
  };
  const result = await permissions.runWithSessionMode('bypass', () => toolUseLoop.runToolUseLoop('写 auto.txt，然后提交。', {
    chat,
    chatOpts: { cwd: WORKSPACE },
    maxIterations: 10,
    sessionId: 's-e2e',
    requestId: 'r-e2e-2',
    collaboration,
    approvalBroker: broker,
    collaborationTraceContext: { collaboration, cwd: WORKSPACE, workspaceRoot: WORKSPACE, runId: 'run-e2e-2', turnId: 'turn-e2e-2', taskId: 'task-e2e-2', userId: 'u-e2e' },
    onControlRequest: async (request) => {
      requests.push(request);
      return { behavior: 'allow', scope: 'once', typed: 'YES' };
    },
  }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'ok');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].request.input.kind, 'approval');
  assert.equal(requests[0].request.input.requireTyped, true);
  assert.ok(result.toolCallLog.some((entry) => entry.tool === 'shell_command'));
  broker.close();
}, 120000);
