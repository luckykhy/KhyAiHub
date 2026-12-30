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
process.env.KHY_TASK_CLOSURE = process.env.KHY_TASK_CLOSURE || '1';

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
  // 文件相对 cwd（= core/runtime/node/backend）解析，换目录跑需同步改这三个名字。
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

test('E2E-4: 长道歉不算完成 —— 零工具回合必须被挑战，不能以 ok:true 静默收尾', async () => {
  // 真实任务实测复现（2026-11-30）：模型连写 3 轮、一次工具都没调，最后交一段
  // >=400 字的道歉「这 4 个点我确实没接住…一个文件都没真打开过」。旧行为里
  // concludeNow 的 400 字门槛把它判成完成，短路掉所有完成类 nudge，
  // journal 记 conclude/ok:true 而 totalToolCalls=0、任务原地不动。
  const APOLOGY = [
    '收到，这几个点我确实没接住，需要如实说明。',
    '它们和你最早那几项一样，目前都还停留在"计划里"，我一个文件都没有真正打开过，',
    '之前那几轮看起来有进展，其实只是我在复述计划本身，没有落到任何一次真实的读取动作上。',
    '这是我的问题：我把"准备做"当成了"已经做过"，也没有在每轮结束之后回头核对工具调用记录，',
    '所以留给你的是一份看起来完整、实际在空转的中间态，而不是任何可以核对的结论。',
    '更具体地说，入口文件的导出面、配置文件的默认值、测试文件的覆盖情况这三项，',
    '我都没有取得过第一手证据，之前的表述里有几处甚至是从计划文档里抄过来的描述，',
    '这已经超出了"表述不严谨"的范围，属于没有凭据的陈述，我不应该那样写。',
    '如果你希望继续推进，我会从第一个文件开始逐个真正打开，并把每一次读取的结果如实列出来，',
    '不再用计划替代执行，也不再在没有任何工具记录的情况下声称某一项已经完成。',
    '综上所述，这一轮我没有任何一次成功的工具调用可以出示，三项待办全部停在初始状态，',
    '在此之前我不会把上面任何一条描述当作结论来交付，也不会用措辞把空转包装成推进。',
  ].join('');

  // 保证 >=400 非空白字符（旧门槛）。
  assert.ok(APOLOGY.replace(/\s/g, '').length >= 400, '复现用的道歉必须清掉 400 字门槛');

  const TASK = [
    '请把这个模块按下面三步整改完，每一步都要真的读文件确认：',
    '1. 读入口文件，确认导出面',
    '2. 读配置文件，确认默认值',
    '3. 读测试文件，确认覆盖情况',
    '全部读完之后给一份结论，说明每一步看到了什么。',
  ].join('\n');

  // 隔离：本用例要测的是「长道歉被当成完成」。循环在模型零工具调用时会自行注入
  // 工具调用（auto-web-search :4344 / auto-scaffold :4380 / proactiveCollaboration :4425），
  // 注入的调用在非交互环境会被权限闸门拒掉并走 preflight-all-denied，
  // 把本用例想测的 concludeNow 分支整个盖住。故这里把三条注入全部关掉。
  // 注意：KHY_AUTO_WEBSEARCH_MODE=off **关不掉** auto-web-search——'off' 不在
  // _AUTO_WEB_SEARCH_MODES 里，_resolveAutoWebSearchMode 会把它退回 'auto' 再按
  // 消息内容判成 'general'（toolSets.js:87 / toolUseLoopCore.js:447-449）。
  // 真正的开关是 KHY_AUTO_WEBSEARCH_ON_INFO_TASK。
  const _saved = {};
  for (const k of ['KHY_AUTO_WEBSEARCH_ON_INFO_TASK', 'KHY_AUTO_SCAFFOLD_ON_INTENT', 'KHY_PROACTIVE_COLLAB_MIN_SUBTASKS']) {
    _saved[k] = process.env[k];
  }
  process.env.KHY_AUTO_WEBSEARCH_ON_INFO_TASK = '0';
  process.env.KHY_AUTO_SCAFFOLD_ON_INTENT = '0';
  process.env.KHY_PROACTIVE_COLLAB_MIN_SUBTASKS = '99';
  try {
    await runE2E4();
  } finally {
    for (const k of Object.keys(_saved)) {
      if (_saved[k] === undefined) delete process.env[k];
      else process.env[k] = _saved[k];
    }
  }

  async function runE2E4() {
  let turn = 0;
  const challenges = [];
  const chat = async () => {
    turn++;
    if (turn === 1) {
      // 第一轮：不调任何工具，直接交一段长道歉。
      return { reply: APOLOGY, stopReason: 'end_turn', provider: 'mock' };
    }
    if (turn === 2) {
      // 被挑战之后：真的开始干活。
      return {
        reply: '明白了，我逐项真的读文件。',
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('readFile', { path: 'package.json' })],
      };
    }
    return {
      reply: '任务已全部完成：入口导出面、配置默认值、测试覆盖三项均已逐个读文件确认，结论如下。',
      stopReason: 'end_turn',
      provider: 'mock',
    };
  };

  const opts = {
    ...BASE_OPTS,
    chat,
    sessionId: 'e2e-s4',
    requestId: 'e2e-r4',
    onNoToolCall: (_iter, _reply, info) => {
      if (info && info.earlyEndTurnChallenge) challenges.push(info);
    },
  };
  const result = await toolUseLoop.runToolUseLoop(TASK, opts);

  // ── 核心断言：长道歉不再被当成完成，循环继续把活干完 ──
  // 注意不断言具体是哪条 nudge 开的火（earlyEndTurn / task-closure redrive 都可能），
  // 只断言可观察的结果：循环没有在道歉那一轮收尾，而且真的执行了工具。
  assert.ok(turn >= 2, `道歉轮之后必须继续跑，实际只有 ${turn} 个模型轮`);
  const reads = result.toolCallLog.filter((e) => e.tool === 'readFile');
  assert.ok(reads.length > 0, '被挑战后应真的执行工具');
  assert.ok(
    reads.every((e) => e.result && e.result.success),
    '被挑战后执行的工具应成功'
  );
  // 最终答复是完成结论，不是那段道歉。
  assert.ok(!String(result.finalResponse).includes('没接住'), '最终答复不应是道歉');
  assert.match(String(result.finalResponse), /全部完成|结论如下/);

  const end = readEndRecord(opts._loopRunId);
  assert.ok(end, 'journal 里必须有一条 end 记录');
  assert.equal(end.reason, 'conclude');
  assert.ok(end.totalToolCalls > 0, `收尾时应有工具调用，实际 ${end.totalToolCalls}`);
  }
}, 120000);

test('E2E-5: 反向对照 —— 若回复已是终态交付，零工具回合仍可正常收尾', async () => {
  // 防止上面的修复把「无需操作的正当结论」也一起拦掉。
  const TASK = '请确认一下 core/runtime/node/backend/jest.config.js 里的 testPathIgnorePatterns 有没有把 src 排掉。';
  const chat = async () => ({
    reply:
      '已确认：jest.config.js 的 testPathIgnorePatterns 未把 src 目录整体排掉，' +
      'node:test 套件可以照常被发现，无需进一步操作。',
    stopReason: 'end_turn',
    provider: 'mock',
  });

  const opts = { ...BASE_OPTS, chat, sessionId: 'e2e-s5', requestId: 'e2e-r5' };
  const challenges = [];
  opts.onNoToolCall = (_i, _r, info) => {
    if (info && info.earlyEndTurnChallenge) challenges.push(1);
  };
  const result = await toolUseLoop.runToolUseLoop(TASK, opts);

  // 「已确认…无需进一步操作」是终态交付，不该被挑战。
  assert.equal(challenges.length, 0, '终态交付的零工具回合不应被挑战');
  assert.match(String(result.finalResponse), /已确认/);
}, 120000);

test('E2E-6: 零工具的信息检索回合不会以 preflight-all-denied 熔断', async () => {
  // 诚实边界：本用例只锁「这一轮不熔断」这个可观察结果，**不能**单独证明
  // 「自行注入的调用被拒不该熔断」那条守卫——实测（把守卫临时改回 && true 重跑）
  // 本用例两种情况下都通过，因为 auto-web-search 的注入链在本 harness 里没走到
  // preflight（announced/toolCallLog 均为空）。那条守卫的语义由
  // toolUseLoop.silentExits.test.js 做结构断言，行为面留待真实通道回归。
  const TASK = '帮我查一下最新的 Node.js LTS 版本是多少，顺便看看有什么变化。';

  let turn = 0;
  const chat = async () => {
    turn++;
    if (turn === 1) {
      // 不调工具，直接给一段基于自身知识的回答。
      return {
        reply:
          '根据我已有的知识：Node.js 的 LTS 线在 2024-2025 年间主力是 20.x 与 22.x，' +
          '22.x 是较新的 LTS。我不联网，以上可能不是最新值，建议以 nodejs.org 为准。',
        stopReason: 'end_turn',
        provider: 'mock',
      };
    }
    return {
      reply: '联网查询未被批准，以上基于我自身知识的答复即为结论：请以 nodejs.org 的实时页面为准。',
      stopReason: 'end_turn',
      provider: 'mock',
    };
  };

  const opts = { ...BASE_OPTS, chat, sessionId: 'e2e-s6', requestId: 'e2e-r6' };
  const result = await toolUseLoop.runToolUseLoop(TASK, opts);

  const end = readEndRecord(opts._loopRunId);
  assert.ok(end, 'journal 里必须有一条 end 记录');
  assert.notEqual(end.reason, 'preflight-all-denied', '零工具检索回合不该熔断');
  assert.ok(String(result.finalResponse).length > 0, 'finalResponse 不能为空');
}, 180000);

test('E2E-7: KHY_AUTO_WEBSEARCH_MODE=off 真的关掉自动搜索注入', async () => {
  // 修复前 'off' 不在 _AUTO_WEB_SEARCH_MODES 里，被退回 'auto' 再按消息内容判成
  // 'general'，于是照样注入 web_search。真正生效的是这份 intentHeuristics 的副本
  // （toolUseLoopCore:10733/:10734 用自己的本地实现覆盖了导出）。
  const core = require(path.join(BACKEND_ROOT, 'src/services/tool/toolUseLoopCore'));
  const TASK = '帮我查一下最新的 Node.js LTS 版本是多少，顺便看看有什么变化。';
  for (const off of ['off', 'none', 'disabled']) {
    assert.equal(core._resolveAutoWebSearchMode(TASK, off), off, `${off} 应被识别为关闭态`);
    assert.deepEqual(
      core._buildSearchQueryCandidates(TASK, 3, off),
      [],
      `${off} 时不该产出任何搜索候选`
    );
  }
  // 对照：auto 仍然照旧产出候选（没有把功能关死）。
  assert.ok(core._buildSearchQueryCandidates(TASK, 3, 'auto').length > 0, 'auto 仍应产出候选');
}, 60000);

test('E2E-8: 反向对照 —— 模型自己请求的调用被全拒，仍然熔断（守卫是精准的）', async () => {
  // E2E-6 证明了「不熔断」这一侧。这一例锁另一侧：被拒的调用是**模型自己**发的，
  // 不是循环注入的，preflight-all-denied 必须照旧触发——否则守卫就把权限闸门
  // 整个拆了。两个方向都钉住，才说明改动是精准收窄而不是放宽。
  const TASK = '请运行 git status 和 git log --oneline -5，把结果汇总给我。';

  const chat = async () => ({
    reply: '先看仓库状态和最近提交。',
    stopReason: 'tool_use',
    provider: 'mock',
    toolUseBlocks: [
      { type: 'tool_use', name: 'shell_command', input: { command: 'git status' }, id: 'g1' },
      { type: 'tool_use', name: 'shell_command', input: { command: 'git log --oneline -5' }, id: 'g2' },
    ],
  });

  const opts = { ...BASE_OPTS, chat, sessionId: 'e2e-s8', requestId: 'e2e-r8' };
  const result = await toolUseLoop.runToolUseLoop(TASK, opts);

  const end = readEndRecord(opts._loopRunId);
  assert.ok(end, 'journal 里必须有一条 end 记录');
  // 模型自请的两个调用全被拒 → 必须照旧熔断（守卫只排除自注入，不排除模型的请求）。
  assert.equal(
    end.reason,
    'preflight-all-denied',
    `模型自己请求的调用被全拒仍应熔断，实际 ${end.reason}`
  );
  assert.equal(end.ok, false);
  assert.match(String(result.finalResponse), /All tools denied/);
}, 120000);

test('E2E-9: 工具路径看板仍有 pending → 必须 redrive，耗尽后诚实 partial', async () => {
  taskStore.clear();
  let turn = 0;
  let taskId = null;
  let sawClosureRedrive = false;
  const chat = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        reply: '先建立待办。',
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('TaskCreate', { subject: '读取配置文件' })],
      };
    }
    taskId = taskStore.list()[0].id;
    if (turn === 2) {
      return { reply: '任务已完成，全部搞定。', stopReason: 'end_turn', provider: 'mock' };
    }
    if (turn === 3) {
      // Repeated premature conclusion exhausts the bounded redrive budget.
      return { reply: '任务已完成，全部搞定。', stopReason: 'end_turn', provider: 'mock' };
    }
    return { reply: '任务已全部完成，配置文件已读取并确认。', stopReason: 'end_turn', provider: 'mock' };
  };
  const opts = {
    ...BASE_OPTS,
    chat,
    sessionId: 'e2e-s9',
    requestId: 'e2e-r9',
    onNoToolCall: (_i, _r, info) => {
      if (info && info.taskClosureRedrive) sawClosureRedrive = true;
    },
  };
  const result = await toolUseLoop.runToolUseLoop('读取配置文件并总结默认值', opts);
  assert.equal(taskStore.list()[0].status, 'pending');
  assert.equal(sawClosureRedrive, true, '看板 pending 必须触发共享 closure redrive');
  assert.equal(result.taskClosure.action, 'close_partial');
  assert.match(result.finalResponse, /未能完整闭环/);
  assert.equal(readEndRecord(opts._loopRunId).ok, false);
}, 120000);

test('E2E-10: echo + 未完成看板 → 不执行回声里的工具、不加模型轮、partial + ok:false', async () => {
  taskStore.clear();
  const answer = '任务已完成，全部搞定。配置文件已经逐项读取并确认，最终结论如下。';
  let turn = 0;
  const chat = async (_message, chatOptions = {}) => {
    turn += 1;
    if (turn === 1) {
      if (typeof chatOptions.onChunk === 'function') chatOptions.onChunk({ type: 'text', text: answer });
      return {
        reply: answer,
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('TaskCreate', { subject: '尚未读取配置文件' })],
      };
    }
    return {
      reply: answer,
      stopReason: 'tool_use',
      provider: 'mock',
      // Must be discarded by echo finalization, never dispatched.
      toolUseBlocks: [toolBlock('readFile', { path: 'jest.config.js' }, 'echo-must-not-run')],
    };
  };
  const opts = {
    ...BASE_OPTS,
    chat,
    chatOpts: { ...BASE_OPTS.chatOpts, onChunk: () => {} },
    sessionId: 'e2e-s10',
    requestId: 'e2e-r10',
  };
  const result = await toolUseLoop.runToolUseLoop('读取配置文件并总结默认值', opts);
  assert.equal(turn, 2, 'echo 不得触发额外模型轮');
  assert.equal(result.toolCallLog.filter((e) => e.tool === 'readFile').length, 0);
  assert.equal(result.taskClosure.action, 'close_partial');
  assert.match(result.finalResponse, /未能完整闭环/);
  assert.match(result.finalResponse, /尚未读取配置文件/);
  const end = readEndRecord(opts._loopRunId);
  assert.equal(end.ok, false, 'partial 自然收尾必须记 ok:false');
}, 120000);

test('E2E-11: echo + 真完成 → 正常 close，verifier 仍走自然收尾', async () => {
  taskStore.clear();
  const answer = '任务已全部完成，配置文件内容已经逐项读取并确认，无需进一步操作，结论如下。';
  let turn = 0;
  const chat = async (_message, chatOptions = {}) => {
    turn += 1;
    if (turn === 1) {
      if (typeof chatOptions.onChunk === 'function') chatOptions.onChunk({ type: 'text', text: answer });
      return {
        reply: answer,
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('readFile', { path: 'package.json' })],
      };
    }
    return { reply: answer, stopReason: 'end_turn', provider: 'mock' };
  };
  const opts = {
    ...BASE_OPTS,
    chat,
    chatOpts: { ...BASE_OPTS.chatOpts, onChunk: () => {} },
    sessionId: 'e2e-s11',
    requestId: 'e2e-r11',
  };
  const result = await toolUseLoop.runToolUseLoop('读取配置文件并总结默认值', opts);
  assert.equal(turn, 2);
  assert.equal(result.taskClosure.action, 'close');
  assert.doesNotMatch(result.finalResponse, /未能完整闭环/);
  assert.equal(readEndRecord(opts._loopRunId).ok, true);
}, 120000);

test('E2E-12: 普通信息工具回答不会被新增 completion gate 误卡', async () => {
  taskStore.clear();
  let turn = 0;
  const chat = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        reply: '读取配置文件。',
        stopReason: 'tool_use',
        provider: 'mock',
        toolUseBlocks: [toolBlock('readFile', { path: 'package.json' })],
      };
    }
    return {
      reply: '已确认：package.json 中存在测试脚本，无需进一步操作。',
      stopReason: 'end_turn',
      provider: 'mock',
    };
  };
  const opts = { ...BASE_OPTS, chat, sessionId: 'e2e-s12', requestId: 'e2e-r12' };
  const result = await toolUseLoop.runToolUseLoop('请确认 package.json 里有没有测试脚本', opts);
  assert.equal(turn, 2);
  assert.equal(result.taskClosure.action, 'close');
  assert.equal(readEndRecord(opts._loopRunId).ok, true);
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
