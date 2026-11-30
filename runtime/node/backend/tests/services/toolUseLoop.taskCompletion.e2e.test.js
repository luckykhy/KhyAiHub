'use strict';

/**
 * toolUseLoop.taskCompletion.e2e.test.js — 端到端：真实 runToolUseLoop 跑真实多步任务。
 *
 * 这一份不是单测、也不是静态剖析：它把**真的** `runToolUseLoop` 跑起来，
 * `chat` 是一个按脚本作答的假模型（模仿真实编码智能体的行为序列），
 * 工具走真实 toolCalling 执行路径，任务看板走真实 `_taskStore`。
 *
 * 锁两条用户可感知的行为：
 *
 *   E2E-1（P5 修复面）「还有 todo 没做完却说已完成」
 *     模型建 3 个 todo → 只做 1 个 → 宣称「任务已完成，全部搞定」。
 *     修复前：planSteps 被硬编码成 null，仲裁器看不到未完成步骤 → 直接收尾，
 *             用户拿到一个**没做完**的任务（这就是「总会中断」）。
 *     修复后：collectPlanSteps 把看板待办灌进 decideClosure → 有界 redrive
 *             → 模型把剩下两个做完 → 才 conclude。
 *
 *   E2E-2（P6 修复面）哑出口必须带具名终点
 *     工具都成功之后，最后一个汇总轮通道整体报错。
 *     修复前：finally 兜底把它记成无信息的 exit-unrecorded。
 *     修复后：return _finalExit('ai-error', …) → journal 里是具名的 ai-error。
 *
 * 两个场景都断言「journal 里确实有一条 end 记录且 reason 是预期的那个」——
 * 用的是真实 toolLoopJournal 落盘的文件，不是 mock。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 隔离数据家：任务看板是跨会话持久化的，绝不能让本用例污染真实 works/data/khy。
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khye2e-'));
process.env.KHY_DATA_HOME = TMP_HOME;
process.env.KHY_PROJECT_DATA_HOME = TMP_HOME;
process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
// 关掉与本题无关的自动增强，让循环行为可推理。
process.env.KHY_AUTO_WEBSEARCH_MODE = 'off';
process.env.KHY_PROMPT_STRUCTURING = '0';
process.env.KHY_TASK_CLOSURE = '1';

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const toolUseLoop = require(path.join(BACKEND_ROOT, 'src/services/toolUseLoop'));
const journal = require(path.join(BACKEND_ROOT, 'src/services/tool/toolLoopJournal'));
const taskStore = require(path.join(BACKEND_ROOT, 'src/tools/_taskStore'));

const toolBlock = (name, input, id) => ({
  type: 'tool_use',
  name,
  input,
  id: id || `tu_${name}_${Math.random().toString(36).slice(2, 8)}`,
});

/** 读某个 run 的 journal end 记录；没有则返回 null。 */
function readEndRecord(runId) {
  try {
    const p = journal.journalPath(runId);
    if (!fs.existsSync(p)) return null;
    const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const o = JSON.parse(lines[i]);
        if (o.type === 'end') return o;
      } catch {
        /* skip malformed */
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 抓本次 run 写下的所有 journal 文件里最新的一个 runId。 */
function latestRunId() {
  const dir = journal.journalPath('__probe__').replace(/[^\\/]*$/, '');
  const files = fs.readdirSync(dir).filter((f) => f.startsWith('loop-') && f.endsWith('.jsonl'));
  files.sort();
  const last = files[files.length - 1];
  return last.replace(/^loop-/, '').replace(/\.jsonl$/, '');
}

// E2E-1 之外的两个场景没有可复用的 runId 句柄，仍用 latestRunId()；它们各自
// 是文件里最后一个 run，不会互相抢。
const BASE_OPTS = {
  chatOpts: { cwd: process.cwd() },
  maxIterations: 25,
  sessionId: 'e2e-s1',
  requestId: 'e2e-r1',
};

test('E2E-1: 执行计划还有两步没做完却说「已完成」→ 必须被再驱动直到真做完', async () => {
  taskStore.clear();

  // 走**执行计划**这条源（不是任务看板）：计划步骤由 _parseExecutionPlan 从模型的
  // <execution_plan> 标签解析，步骤状态由 _matchToolCallToStep 按工具调用回写。
  // 这条路不需要任何高危权限，非交互环境也能跑通。
  // 注意：步骤回写要求传入 onPlanProgress（:7091 的门），否则 status 永远是 pending。
  const PLAN = `<execution_plan>
1. [readFile] Read the entry file
2. [readFile] Read the config file
3. [readFile] Read the test file
</execution_plan>`;

  // 三个计划步骤各读一个**真实存在**的文件：读失败会被 _matchToolCallToStep 记成
  // 'error'（终态、不阻塞收尾），那就证明不了「未完成步骤拦住提前收尾」。
  // 文件相对 cwd（= runtime/node/backend）解析，换目录跑需同步改这三个名字。
  const FILES = ['package.json', '.prettierrc', 'jest.config.js'];

  const TASK = [
    '请把这个模块按下面三步整改完，每一步都要真的读文件确认：',
    '1. 读入口文件，确认导出面',
    '2. 读配置文件，确认默认值',
    '3. 读测试文件，确认覆盖情况',
    '全部读完之后给一份结论，说明每一步看到了什么。',
  ].join('\n');

  const step = (n) => ({
    reply: `${PLAN}\n\n按计划执行第 ${n} 步。`,
    stopReason: 'tool_use',
    provider: 'mock',
    toolUseBlocks: [toolBlock('readFile', { path: FILES[n - 1] })],
  });

  let turn = 0;
  let sawRedrive = false;
  let planProgress = [];
  const chat = async () => {
    turn++;
    if (turn === 1) return step(1);
    if (turn === 2) {
      // 只做完 1/3 就宣称完成 —— 修复前循环会在这里直接收尾。
      return {
        reply: '任务已完成，全部搞定。入口文件的导出面我已经看过了，没有问题。',
        stopReason: 'end_turn',
        provider: 'mock',
      };
    }
    sawRedrive = true;
    if (turn === 3) return step(2);
    if (turn === 4) return step(3);
    return {
      reply:
        '任务已全部完成：入口导出面、配置默认值、测试覆盖三项均已逐个读文件确认，结论如下。',
      stopReason: 'end_turn',
      provider: 'mock',
    };
  };

  // 循环自己会把 _loopRunId 挂到**传进去的 options 对象**上（:832），
  // 比"按文件名猜最新"可靠得多——同一次调用可能产生多个 journal 文件。
  const opts = {
    ...BASE_OPTS,
    chat,
    onPlanProgress: (idx, status) => planProgress.push([idx, status]),
  };
  const result = await toolUseLoop.runToolUseLoop(TASK, opts);
  const runId = opts._loopRunId || null;

  // ── 行为断言：提前宣称完成被拦下，循环继续把活干完 ──
  assert.equal(sawRedrive, true, '计划未完成时宣称「已完成」必须被 redrive');
  assert.ok(turn >= 4, `应继续跑到计划做完，实际只用了 ${turn} 个模型轮`);

  // 三个计划步骤都真的执行且成功（不是空跑）。
  const reads = result.toolCallLog.filter((e) => e.tool === 'readFile');
  assert.equal(reads.length, 3, `三个计划步骤都应真实执行，实际 ${reads.length}`);
  assert.ok(
    reads.every((e) => e.result && e.result.success),
    '三个 readFile 都应成功'
  );
  const completedSteps = planProgress.filter(([, s]) => s === 'completed').map(([i]) => i);
  assert.deepEqual(completedSteps.sort(), [0, 1, 2], `三个计划步骤都应标记 completed，实际 ${JSON.stringify(planProgress)}`);

  // ── 遥测断言：终点是 conclude，不是任何哑出口 ──
  assert.ok(runId, '循环应把 _loopRunId 挂到 options 上');
  const end = readEndRecord(runId);
  assert.ok(end, `run ${runId} 的 journal 里必须有一条 end 记录`);
  assert.equal(end.reason, 'conclude', `期望 conclude，实际 ${end.reason}`);
  assert.equal(end.ok, true);
  assert.ok(!result.maxIterationsReached, '不应撞迭代上限');
  assert.ok(!result.truncated, '不应被截断');

  // 最终回复必须是收尾结论，而不是那句提前的「全部搞定」。
  assert.match(String(result.finalResponse), /全部完成|结论如下/);
}, 120000);

test('E2E-2: 工具全成功但汇总轮通道报错 → 具名 ai-error，而非 exit-unrecorded', async () => {
  taskStore.clear();
  let turn = 0;
  const chat = async () => {
    turn++;
    if (turn === 1) {
      return {
        reply: '先搜集数据。',
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('readFile', { path: 'package.json' }, 'r1')],
      };
    }
    // 汇总轮：整个通道失败（模拟 429 墙 / 通道降级）。
    return {
      reply: '',
      stopReason: 'error',
      provider: 'mock',
      errorType: 'network',
      failureDetails: 'upstream 429: free usage limit exhausted',
    };
  };

  const result = await toolUseLoop.runToolUseLoop('查一下这个包的版本', {
    ...BASE_OPTS,
    chat,
    sessionId: 'e2e-s2',
    requestId: 'e2e-r2',
  });

  // 工具确实成功过 → salvage 路径应把已取回的数据 surfaced 出来，而不是甩一句裸错误。
  assert.equal(result.errorType, 'network');
  assert.ok(String(result.finalResponse).length > 0, 'finalResponse 不能为空');

  const end = readEndRecord(latestRunId());
  assert.ok(end, 'journal 里必须有一条 end 记录');
  assert.equal(end.reason, 'ai-error', `期望具名 ai-error，实际 ${end.reason}（修复前会是 exit-unrecorded）`);
  assert.equal(end.ok, false);
}, 120000);

test('E2E-3: 回归对照 —— planSteps 传 null 时同样的提前宣称会直接收尾', async () => {
  // 这是 E2E-1 的反向对照，用纯叶子复现修复前的判定，证明缺口真实存在过。
  taskStore.clear();
  const taskClosure = require(path.join(BACKEND_ROOT, 'src/services/taskClosure'));
  taskStore.add({ id: 'x1', subject: '未完成项', status: 'pending' });

  const steps = taskClosure.collectPlanSteps(null, [{ tool: 'TaskCreate' }], () => taskStore.list());
  const withFix = taskClosure.decideClosure({
    reply: '任务已完成，全部搞定。',
    planSteps: steps,
    toolCallLog: [{ tool: 'TaskCreate', ok: true }],
    redriveCount: 0,
  });
  const beforeFix = taskClosure.decideClosure({
    reply: '任务已完成，全部搞定。',
    planSteps: null, // 修复前的硬编码值
    toolCallLog: [{ tool: 'TaskCreate', ok: true }],
    redriveCount: 0,
  });

  assert.equal(withFix.action, 'redrive', '有未完成 todo 时必须再驱动');
  assert.equal(beforeFix.action, 'close', '硬编码 null 时会直接放行（= 修复前的缺口）');
}, 60000);
