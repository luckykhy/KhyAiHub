'use strict';

/**
 * Tests for contextMicrocompact.js (T-039) and its contextCompressor wiring,
 * plus the T-040 effective-window threshold math and the T-041 error-result
 * truncation budget.
 *
 * Contract under test:
 *  - Leaf purity: grouping / oldest-first / keep-recent-N / placeholder keeps
 *    role + tool IDs / whitelist / error & media retention by default /
 *    below_min_savings / dual triggers (token pressure + idle) / idempotency;
 *  - Orchestration: when microcompact savings clear the floor, compress()
 *    returns its result and the model-summary call is never made (mock对拍);
 *    below the floor it falls through to the full chain;
 *  - Byte fallback: every gate off (KHY_CONTEXT_MICROCOMPACT /
 *    KHY_COMPACT_EFFECTIVE_WINDOW / KHY_COMPACT_KEEP_ERROR_RESULTS) restores
 *    today's behavior exactly;
 *  - T-040 math: window − output-reserve(≤21K) − buffer(13K), env-overridable,
 *    70% ratio as the no-window-info degenerate path;
 *  - T-041: error results (isError/is_error/exitCode≠0/error) are no longer
 *    flat-clipped at 5000 chars.
 *
 * The compressor keeps anti-jitter state in module-level lets — reset per test.
 * KHY_COMPACT_AUDIT/NOTICE are silenced so tests neither write audit rows nor
 * depend on a renderer.
 */

const mc = require('../../src/services/contextMicrocompact');
const cc = require('../../src/services/contextCompressor');

const est = (text) => Math.ceil((text || '').length / 4);
const PLACEHOLDER = mc.MICROCOMPACT_PLACEHOLDER;

function toolResultMsg(i, bodyLen) {
  return {
    role: 'tool',
    tool_call_id: `call_${i}`,
    content: 'x'.repeat(bodyLen),
  };
}

function toolCallMsg(i) {
  return {
    role: 'assistant',
    content: `calling tool round ${i}`,
    tool_calls: [{ id: `call_${i}`, type: 'function', function: { name: 'readFile', arguments: '{}' } }],
  };
}

/** 6 tool-call rounds (each: assistant call + role:'tool' result) interleaved with plain text turns. */
function sixRoundConversation(resultLen = 1200) {
  const msgs = [{ role: 'system', content: 'You are a bot.' }];
  for (let i = 1; i <= 6; i++) {
    msgs.push(toolCallMsg(i));
    msgs.push(toolResultMsg(i, resultLen));
    msgs.push({ role: 'assistant', content: `round ${i} done, some narration follows. `.padEnd(80, '.') });
    msgs.push({ role: 'user', content: `继续第 ${i} 步，基于上面结果推进。` + 'y'.repeat(200) });
  }
  return msgs;
}

beforeEach(() => {
  cc.resetAntiJitter();
  process.env.KHY_COMPACT_AUDIT = '0';
  process.env.KHY_COMPACT_NOTICE = '0';
});

afterEach(() => {
  delete process.env.KHY_COMPACT_AUDIT;
  delete process.env.KHY_COMPACT_NOTICE;
  delete process.env.KHY_CONTEXT_MICROCOMPACT;
  delete process.env.KHY_COMPACT_EFFECTIVE_WINDOW;
  delete process.env.KHY_COMPACT_KEEP_ERROR_RESULTS;
  delete process.env.KHY_COMPACT_OUTPUT_RESERVE;
  delete process.env.KHY_COMPACT_BUFFER_TOKENS;
  delete process.env.KHY_MICROCOMPACT_KEEP_GROUPS;
  delete process.env.KHY_MICROCOMPACT_MIN_SAVINGS;
  delete process.env.KHY_MICROCOMPACT_CLEAR_ERRORS;
});

// ── Leaf: grouping ──────────────────────────────────────────────────────

describe('contextMicrocompact 分组', () => {
  test('assistant tool_calls 轮次与其结果归组；紧邻结果按邻接归组', () => {
    const msgs = [
      { role: 'user', content: 'task' },
      toolCallMsg(1),
      toolResultMsg(1, 400),
      { role: 'assistant', content: 'narration' },
      toolCallMsg(2),
      toolResultMsg(2, 400),
    ];
    const { groups, orphanGroupCount, resultEntryCount } = mc.groupToolResults(msgs);
    expect(groups).toHaveLength(2);
    expect(orphanGroupCount).toBe(0);
    expect(resultEntryCount).toBe(2);
    expect(groups[0].startIndex).toBe(1);
    expect(groups[0].callIds.has('call_1')).toBe(true);
    expect(groups[1].startIndex).toBe(4);
  });

  test('孤儿结果自成组，且断链后不再赖给更早的调用轮次', () => {
    const msgs = [
      toolCallMsg(1),
      toolResultMsg(1, 400),
      { role: 'assistant', content: 'text-only narration breaks the chain' },
      { role: 'tool', tool_call_id: 'call_unknown', content: 'orphan result' },
    ];
    const { groups, orphanGroupCount } = mc.groupToolResults(msgs);
    expect(groups).toHaveLength(2);
    expect(orphanGroupCount).toBe(1);
    expect(groups[1].orphan).toBe(true);
  });

  test('KHY 嵌入式文本：[Tool execution results] 条目解析出 Tool 头与 tool_use_id', () => {
    const msgs = [
      toolCallMsg(1),
      {
        role: 'user',
        content:
          '[Tool execution results]\n\nTool: readFile [tool_use_id=call_1]\nResult: ' +
          'a'.repeat(300) +
          '\n\nTool: grep [tool_use_id=call_1b]\nResult: ' +
          'b'.repeat(300) +
          '\n',
      },
    ];
    const { groups } = mc.groupToolResults(msgs);
    expect(groups).toHaveLength(1);
    const entries = groups[0].results;
    expect(entries).toHaveLength(2);
    expect(entries[0].name).toBe('readFile');
    expect(entries[0].callId).toBe('call_1');
    expect(entries[0].kind).toBe('entry');
    // 紧邻归组：结果消息紧跟调用消息（id 配对优先，但这里邻接同样成立）
    expect(groups[0].messageIndices).toEqual([0, 1]);
  });

  test('Anthropic 形态：tool_use 块 + tool_result 块配对归组，名字经 idToName 兜底', () => {
    const msgs = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'out ' + 'c'.repeat(400) }],
      },
    ];
    const { groups } = mc.groupToolResults(msgs);
    expect(groups).toHaveLength(1);
    expect(groups[0].results[0].name).toBe('Bash');
    expect(groups[0].results[0].kind).toBe('block');
  });
});

// ── Leaf: 清除语义 ──────────────────────────────────────────────────────

describe('contextMicrocompact 清除语义', () => {
  test('最老组先清、保留最近 5 组：7 组 → 前 2 组被清', () => {
    const msgs = [{ role: 'user', content: 'task' }];
    for (let i = 1; i <= 7; i++) {
      msgs.push(toolCallMsg(i));
      msgs.push(toolResultMsg(i, 1200));
    }
    const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.changed).toBe(true);
    expect(plan.groupsFound).toBe(7);
    expect(plan.keepRecentGroups).toBe(5);
    expect(plan.clearedCallIds).toEqual(['call_1', 'call_2']);
    const applied = mc.applyMicrocompactPlan(msgs, plan);
    expect(applied).not.toBe(msgs); // 不 mutate 入参
    expect(applied[2].content).toBe(PLACEHOLDER); // 最老组的结果被清
    expect(applied[4].content).toBe(PLACEHOLDER);
    expect(applied[6].content).toBe('x'.repeat(1200)); // 最近 5 组原样
    expect(msgs[2].content).toBe('x'.repeat(1200)); // 原数组未动
  });

  test('占位符替换保角色与工具 ID（role:tool 消息）', () => {
    // 2 组：最老组（call_1）是候选，最近组保留 —— keep 钳位后小会话也清
    const msgs = [toolCallMsg(1), toolResultMsg(1, 1200), toolCallMsg(2), toolResultMsg(2, 1200)];
    const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.changed).toBe(true);
    expect(plan.clearedCallIds).toEqual(['call_1']);
    const applied = mc.applyMicrocompactPlan(msgs, plan);
    expect(applied[1].role).toBe('tool');
    expect(applied[1].tool_call_id).toBe('call_1');
    expect(applied[1].content).toBe(PLACEHOLDER);
    expect(applied[3].content).toBe('x'.repeat(1200)); // 保留组原样
  });

  test('KHY 嵌入式文本逐条目替换：条目头（Tool 名 + tool_use_id）保留，正文换占位符', () => {
    // 2 组：最老组是 KHY 嵌入式消息（内含两个条目），最近组是普通 role:tool 结果
    const msgs = [
      toolCallMsg(1),
      {
        role: 'user',
        content:
          '[Tool execution results]\n\nTool: readFile [tool_use_id=call_1]\nResult: ' +
          'a'.repeat(1200) +
          '\n\nTool: grep [tool_use_id=call_1]\nResult: ' +
          'b'.repeat(1200) +
          '\n',
      },
      toolCallMsg(2),
      toolResultMsg(2, 1200),
    ];
    const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.changed).toBe(true);
    expect(plan.clearedCallIds).toEqual(['call_1', 'call_1']); // 同组两个条目
    const applied = mc.applyMicrocompactPlan(msgs, plan);
    const content = applied[1].content;
    expect(content).toContain('Tool: readFile [tool_use_id=call_1]');
    expect(content).toContain('Tool: grep [tool_use_id=call_1]');
    expect(content).toContain(PLACEHOLDER);
    expect(content).not.toContain('a'.repeat(100));
    expect(content).not.toContain('b'.repeat(100));
    expect(applied[3].content).toBe('x'.repeat(1200)); // 保留组原样
  });

  test('错误结果默认不清（isError / is_error / exitCode≠0 / error 字段），显式开才清', () => {
    // 每个变体配一个「保留组」（最近组的成功结果）作对照：候选是最老组，
    // 若错误保留失效它会被清掉 → changed 变 true，断言随之挂。
    const errVariants = [
      { role: 'tool', tool_call_id: 'call_100', isError: true, content: 'e'.repeat(1200) },
      { role: 'tool', tool_call_id: 'call_101', is_error: true, content: 'e'.repeat(1200) },
      { role: 'tool', tool_call_id: 'call_102', exitCode: 1, content: 'e'.repeat(1200) },
      { role: 'tool', tool_call_id: 'call_103', error: 'boom', content: 'e'.repeat(1200) },
      {
        role: 'user',
        content: '[Tool execution results]\n\nTool: bash [tool_use_id=call_104]\n[ERROR:E_SHOT] boom\nRetryable: no\n',
      },
    ];
    for (const [i, msg] of errVariants.entries()) {
      const msgs = [toolCallMsg(100 + i), msg, toolCallMsg(900 + i), toolResultMsg(900 + i, 1200)];
      const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est, minSavingsTokens: 1 });
      expect(plan.changed).toBe(false);
      expect(plan.reason).toBe('nothing_clearable');
    }
    // KHY 文本条目的错误形态也要默认保留（对照组保留成功结果）
    const entryErrMsgs = [
      toolCallMsg(200),
      {
        role: 'user',
        content:
          '[Tool execution results]\n\nTool: readFile [tool_use_id=call_200]\nResult: ' +
          'a'.repeat(1200) +
          '\n\nTool: bash [tool_use_id=call_200]\nError: file not found\nHint: check path\n',
      },
      toolCallMsg(201),
      toolResultMsg(201, 1200),
    ];
    const plan = mc.computeMicrocompactPlan(entryErrMsgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.changed).toBe(true);
    expect(plan.clearedCallIds).toEqual(['call_200']); // 只清成功条目，错误条目保留
    const applied = mc.applyMicrocompactPlan(entryErrMsgs, plan);
    expect(applied[1].content).toContain('Error: file not found');
    expect(applied[3].content).toBe('x'.repeat(1200)); // 保留组原样
    // clearErrorResults 显式开 → 错误条目也清（同 call_id 的两个条目都进清单）
    const planClear = mc.computeMicrocompactPlan(entryErrMsgs, {
      estimateTokensFn: est,
      minSavingsTokens: 1,
      clearErrorResults: true,
    });
    expect(planClear.changed).toBe(true);
    expect(planClear.clearedCallIds).toEqual(['call_200', 'call_200']);
    const appliedClear = mc.applyMicrocompactPlan(entryErrMsgs, planClear);
    expect(appliedClear[1].content).not.toContain('file not found');
  });

  test('媒体结果不清（base64 data URL 字符串 / image 块）', () => {
    const mediaMsgs = [
      toolCallMsg(1),
      {
        role: 'tool',
        tool_call_id: 'call_1', // id 配对 → 白名单归因通过；被挡的只能是媒体信号
        content: 'screenshot data:image/png;base64,' + 'A'.repeat(300),
      },
    ];
    let plan = mc.computeMicrocompactPlan(mediaMsgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.reason).toBe('nothing_clearable');
    const blockMsgs = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_9', name: 'readFile', input: {} }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_9',
            content: [{ type: 'image', source: { type: 'base64' } }],
          },
        ],
      },
    ];
    plan = mc.computeMicrocompactPlan(blockMsgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    // 块 content 为数组（不透明体）→ 不产生可清条目
    expect(plan.reason).toBe('nothing_clearable');
  });

  test('白名单外工具不清；未知工具名（不可归因）保守保留', () => {
    // 2 组结构：最老组是「白名单外工具结果」，最近组是保留组。
    const unknownTool = [
      toolCallMsg(1),
      { role: 'tool', tool_call_id: 'call_1', name: 'SaveMemory', content: 's'.repeat(1200) },
      toolCallMsg(2),
      toolResultMsg(2, 1200),
    ];
    let plan = mc.computeMicrocompactPlan(unknownTool, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.reason).toBe('nothing_clearable');
    // 孤儿结果（无配对调用 → 无工具名）自成最老组：不可归因 → 保守保留
    const noName = [
      { role: 'tool', tool_call_id: 'orphan_x', content: 's'.repeat(1200) },
      toolCallMsg(2),
      toolResultMsg(2, 1200),
    ];
    plan = mc.computeMicrocompactPlan(noName, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan.reason).toBe('nothing_clearable');
  });

  test('最小节省不足 → 原样返回并报 below_min_savings', () => {
    // 单组 + keep=1 时候选为空是「无可清」而非「省不够」——above 用例已覆盖。
    // 这里用 2 组 keep=1：候选 1 组，正文 200 字符 → 节省 ~50 token < 256 默认底线。
    const msgs = [toolCallMsg(1), toolResultMsg(1, 200), toolCallMsg(2), toolResultMsg(2, 200)];
    const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est });
    expect(plan.changed).toBe(false);
    expect(plan.reason).toBe('below_min_savings');
    expect(plan.savedTokens).toBeLessThan(mc.DEFAULT_MIN_SAVINGS_TOKENS);
    expect(mc.applyMicrocompactPlan(msgs, plan)).toBe(msgs); // 零改动
  });

  test('已清的不重清（幂等）', () => {
    const msgs = sixRoundConversation(1200);
    const plan = mc.computeMicrocompactPlan(msgs, { estimateTokensFn: est, minSavingsTokens: 1 });
    const first = mc.applyMicrocompactPlan(msgs, plan);
    expect(first[2].content).toBe(PLACEHOLDER);
    // 第二轮：被清过的结果不再是候选，剩余可清组都在 keep-5 窗口内 → nothing
    const plan2 = mc.computeMicrocompactPlan(first, { estimateTokensFn: est, minSavingsTokens: 1 });
    expect(plan2.changed).toBe(false);
    expect(plan2.reason).toBe('nothing_clearable');
  });

  test('keepRecentGroups 钳到 ≥1（0 视为 1）：2 组场景全保留不动', () => {
    // keepRecentGroups 的底线语义：0 被钳成 1 —— 「保留最近一组」不可再退。
    // 2 组 + keep=1 → 候选 1 组（可清）；0 → 1 后同样 1 组候选，验证钳位生效。
    const msgs = [toolCallMsg(1), toolResultMsg(1, 1200), toolCallMsg(2), toolResultMsg(2, 1200)];
    const plan = mc.computeMicrocompactPlan(msgs, {
      estimateTokensFn: est,
      minSavingsTokens: 1,
      keepRecentGroups: 0,
    });
    expect(plan.keepRecentGroups).toBe(1);
    expect(plan.changed).toBe(true);
    expect(plan.clearedCallIds).toEqual(['call_1']);
    const applied = mc.applyMicrocompactPlan(msgs, plan);
    expect(applied[1].content).toBe(PLACEHOLDER);
    expect(applied[3].content).toBe('x'.repeat(1200)); // 保留的一组原样
  });
});

// ── Leaf: 双触发 ────────────────────────────────────────────────────────

describe('contextMicrocompact 双触发', () => {
  test('token 压力：估算 ≥ 阈值触发；阈值缺席（无窗口信息）恒不触发', () => {
    expect(mc.evaluateTokenPressure({ totalTokens: 3000, thresholdTokens: 3000 }).triggered).toBe(true);
    expect(mc.evaluateTokenPressure({ totalTokens: 3001, thresholdTokens: 3000 }).reason).toBe('token-pressure');
    expect(mc.evaluateTokenPressure({ totalTokens: 2999, thresholdTokens: 3000 }).triggered).toBe(false);
    expect(mc.evaluateTokenPressure({ totalTokens: 3000, thresholdTokens: null }).triggered).toBe(false);
    expect(mc.evaluateTokenPressure({ totalTokens: 3000 }).triggered).toBe(false);
  });

  test('闲时：最后助手完成超过 idleMinutes（默认 60）触发；缺席恒不触发', () => {
    const now = Date.now();
    expect(
      mc.evaluateIdleTrigger({ lastAssistantCompletedAt: now - 61 * 60000, nowMs: now }).triggered
    ).toBe(true);
    expect(
      mc.evaluateIdleTrigger({ lastAssistantCompletedAt: now - 61 * 60000, nowMs: now }).reason
    ).toBe('idle');
    expect(
      mc.evaluateIdleTrigger({ lastAssistantCompletedAt: now - 59 * 60000, nowMs: now }).triggered
    ).toBe(false);
    expect(mc.evaluateIdleTrigger({ nowMs: now }).triggered).toBe(false); // 未接线 → 不触发
    expect(
      mc.evaluateIdleTrigger({ lastAssistantCompletedAt: now - 5 * 60000, nowMs: now, idleMinutes: 5 })
        .triggered
    ).toBe(true);
  });
});

// ── T-040: effective window 阈值数学 ────────────────────────────────────

describe('T-040 effective window 阈值数学', () => {
  test('窗口 − 输出预留(cap 21K) − 缓冲(13K)', () => {
    expect(cc.computeEffectiveWindowTokens(131072)).toBe(131072 - 21000 - 13000);
    expect(cc.computeOutputReserveTokens()).toBe(21000);
    expect(cc.computeOutputReserveTokens(4000)).toBe(4000); // min(maxOutputTokens, 21000)
    expect(cc.computeOutputReserveTokens(99999)).toBe(21000); // cap
    expect(cc.computeBufferTokens()).toBe(13000);
  });

  test('env 覆盖：KHY_COMPACT_OUTPUT_RESERVE / KHY_COMPACT_BUFFER_TOKENS', () => {
    process.env.KHY_COMPACT_OUTPUT_RESERVE = '5000';
    process.env.KHY_COMPACT_BUFFER_TOKENS = '2000';
    expect(cc.computeEffectiveWindowTokens(64000)).toBe(64000 - 5000 - 2000);
    // 非法 env → 默认
    process.env.KHY_COMPACT_OUTPUT_RESERVE = 'abc';
    process.env.KHY_COMPACT_BUFFER_TOKENS = '-5';
    expect(cc.computeEffectiveWindowTokens(131072)).toBe(131072 - 21000 - 13000);
  });

  test('编排阈值取 70% 线与 effective window 的较早者；128K 窗口下比例线仍占先（行为不变）', () => {
    // 131072: min(91750.4, 97072) → 比例线 → 与今日逐字节同值
    expect(cc.resolveCompactTriggerTokens(131072)).toBeCloseTo(131072 * 0.7, 6);
    // 64000: effective(30000) < 比例线(44800) → 公式前移
    expect(cc.resolveCompactTriggerTokens(64000)).toBe(30000);
  });

  test('退化路径：窗口非法 / 公式退化（预留+缓冲 ≥ 窗口）→ null → 70% 比例', () => {
    expect(cc.resolveCompactTriggerTokens(undefined)).toBeNull();
    expect(cc.resolveCompactTriggerTokens(0)).toBeNull();
    expect(cc.resolveCompactTriggerTokens(20000)).toBeNull(); // 20000 − 34000 ≤ 0
    expect(cc.resolveCompactTriggerTokens(131072, 999999)).toBe(131072 * 0.7); // reserve 被 cap 在 21000，仍有效
  });

  test('门关（KHY_COMPACT_EFFECTIVE_WINDOW=0）→ null → 70% 比例路径', () => {
    process.env.KHY_COMPACT_EFFECTIVE_WINDOW = '0';
    expect(cc.resolveCompactTriggerTokens(64000)).toBeNull();
    expect(cc.computeEffectiveWindowTokens(64000)).toBe(30000); // 纯公式仍可独立使用
  });

  test('compress 行为面：64K 窗口下阈值从 70% 前移到 effective window', async () => {
    // 纯文本对话（无工具结果 → 微压缩无可清，不影响本用例），总量 40000 tokens：
    // effective window 阈值 = 64000 − 21000 − 13000 = 30000 → 压缩发生；
    // 门关后退化 70% 线 = 44800 → 40000 < 44800 → 跳过。
    const filler = 'z'.repeat(40000);
    const msgs = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: filler },
      { role: 'assistant', content: filler },
      { role: 'user', content: filler },
      { role: 'assistant', content: filler },
    ];
    // 4×10000 tokens 的 filler + 1 个 system 消息；总量必须落在
    // [30000(effective window), 44800(70% 线)) 区间内才考察得到阈值差
    const total = msgs.reduce((s, m) => s + est(m.content), 0);
    expect(total).toBeGreaterThanOrEqual(30000);
    expect(total).toBeLessThan(44800);
    const callModel = jest.fn(async () => ({ reply: '这是一段足够长的 AI 摘要输出，用于通过最小摘要长度门槛的校验。' }));
    const opts = {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 64000,
      // 刻意不用 force：force 会旁路 70% 比例门，使门关分支也压缩，考察不了阈值差
    };
    // 隔离微压缩档：本用例只考察摘要链路的占用阈值本身
    process.env.KHY_CONTEXT_MICROCOMPACT = '0';
    // 门开：effective window = 30000 < 40000 → 压缩发生
    const on = await cc.compress(msgs, { ...opts });
    expect(on.summaryGenerated).toBe(true);
    expect(callModel).toHaveBeenCalledTimes(1);
    // 门关：70% 线 = 44800 > 40000 → 跳过
    process.env.KHY_COMPACT_EFFECTIVE_WINDOW = '0';
    cc.resetAntiJitter();
    const off = await cc.compress(msgs, { ...opts });
    expect(off.summaryGenerated).toBe(false);
    expect(callModel).toHaveBeenCalledTimes(1); // 没有新调用
  });
});

// ── T-041: 错误结果不再被 5000 一刀切 ───────────────────────────────────

describe('T-041 slimForCompression 错误结果保留', () => {
  test('isError 结果 8000 字符不再被截断（原额度 5000）', () => {
    const { slimmed, freedChars } = cc.slimForCompression([
      { role: 'tool', content: 'x'.repeat(8000), isError: true },
    ]);
    expect(slimmed[0].content).toBe('x'.repeat(8000));
    expect(freedChars).toBe(0);
  });

  test('is_error / exitCode≠0 / error 字段同样豁免', () => {
    for (const flag of [{ is_error: true }, { exitCode: 2 }, { error: 'stack overflow' }]) {
      const { slimmed } = cc.slimForCompression([
        { role: 'tool', content: 'x'.repeat(8000), ...flag },
      ]);
      expect(slimmed[0].content).toBe('x'.repeat(8000));
    }
  });

  test('成功结果维持 5000 截断（行为不变）', () => {
    const { slimmed, freedChars } = cc.slimForCompression([
      { role: 'tool', content: 'x'.repeat(8000) },
    ]);
    expect(slimmed[0].content).toContain('... (truncated from 8000 chars for compression)');
    expect(slimmed[0].content.startsWith('x'.repeat(5000))).toBe(true);
    expect(freedChars).toBeGreaterThan(0);
  });

  test('错误结果超 20K 扩展额度后仍截断（截断标注说明扩展预算）', () => {
    const { slimmed } = cc.slimForCompression([
      { role: 'tool', content: 'y'.repeat(25000), isError: true },
    ]);
    expect(slimmed[0].content.startsWith('y'.repeat(cc.ERROR_TOOL_RESULT_CHARS))).toBe(true);
    expect(slimmed[0].content).toContain('error result kept at extended budget');
  });

  test('门关（KHY_COMPACT_KEEP_ERROR_RESULTS=0）→ 恢复 5000 一刀切（逐字节回退）', () => {
    process.env.KHY_COMPACT_KEEP_ERROR_RESULTS = '0';
    const { slimmed } = cc.slimForCompression([
      { role: 'tool', content: 'x'.repeat(8000), isError: true },
    ]);
    expect(slimmed[0].content.startsWith('x'.repeat(5000))).toBe(true);
    expect(slimmed[0].content).toBe(
      cc.slimForCompression([{ role: 'tool', content: 'x'.repeat(8000) }]).slimmed[0].content
    );
  });
});

// ── 编排：compress() 前置微压缩 ─────────────────────────────────────────

describe('compress 微压缩编排（T-039）', () => {
  test('微压缩达标 → 不发生模型摘要调用（mock 对拍），结果带 usedMicrocompact 与 boundary', async () => {
    const msgs = sixRoundConversation(1200);
    // 窗口 36000 → effective window = 2000；对话 ~2.4K tokens ≥ 2000 → token 压力触发
    const callModel = jest.fn(async () => ({ reply: '不应被调用的摘要' }));
    const r = await cc.compress(msgs, {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 36000,
    });
    expect(callModel).not.toHaveBeenCalled(); // 省一次模型往返
    expect(r.usedMicrocompact).toBe(true);
    expect(r.summaryGenerated).toBe(true); // 调用方契约：结果可应用
    expect(r.freedTokens).toBeGreaterThan(0);
    expect(r.microcompact.strategy).toBe('microcompact');
    expect(r.microcompact.trigger).toBe('token-pressure');
    expect(r.microcompact.clearedCallIds).toEqual(['call_1']);
    expect(r.microcompact.groupsCleared).toBe(1);
    expect(r.microcompact.keptRecentGroups).toBe(5);
    // 消息条数不变、最老结果被清、其余原样（每轮 4 条：call/result/narration/user）
    expect(r.compressed).toHaveLength(msgs.length);
    expect(r.compressed[2].content).toBe(PLACEHOLDER);
    expect(r.compressed[2].tool_call_id).toBe('call_1');
    expect(r.compressed[6].content).toBe('x'.repeat(1200)); // 第 2 轮结果在 keep 窗口内
    expect(msgs[2].content).toBe('x'.repeat(1200)); // 入参未 mutate
  });

  test('微压缩不达标（below_min_savings）→ 落回模型摘要轮', async () => {
    const msgs = sixRoundConversation(400); // 每结果 ~100 tokens，微压缩总节省 < 256
    // 追加纯文本轮把总占用抬过全量链路的 effective-window 阈值（2000 tokens），
    // 否则落回后会被 below-threshold 门跳过、观察不到「落回摘要轮」本身。
    for (let i = 0; i < 4; i++) {
      msgs.push({ role: 'user', content: 'f'.repeat(1000) });
      msgs.push({ role: 'assistant', content: 'g'.repeat(1000) });
    }
    const callModel = jest.fn(async () => ({
      reply: '这是落回全量链路后生成的摘要，长度足够通过最小摘要校验门槛。',
    }));
    const r = await cc.compress(msgs, {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 36000,
    });
    expect(callModel).toHaveBeenCalled();
    expect(r.usedMicrocompact).toBeUndefined();
    expect(r.summaryGenerated).toBe(true);
    // 消息未被微压缩动过（占位符不存在）
    expect(r.compressed.some((m) => typeof m.content === 'string' && m.content.includes(PLACEHOLDER))).toBe(false);
  });

  test('闲时触发：低占用但最后助手完成超 60 分钟 → 微压缩仍运行、无模型调用', async () => {
    const msgs = sixRoundConversation(1200);
    const callModel = jest.fn(async () => ({ reply: '不应被调用的摘要' }));
    const r = await cc.compress(msgs, {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 500000, // effective window 远高于占用 → 无 token 压力
      lastAssistantCompletedAt: Date.now() - 61 * 60000,
    });
    expect(callModel).not.toHaveBeenCalled();
    expect(r.usedMicrocompact).toBe(true);
    expect(r.microcompact.trigger).toBe('idle');
  });

  test('门关（KHY_CONTEXT_MICROCOMPACT=0）→ 逐字节回退今日行为（直接走模型摘要）', async () => {
    const msgs = sixRoundConversation(1200);
    process.env.KHY_CONTEXT_MICROCOMPACT = '0';
    const callModel = jest.fn(async () => ({ reply: '全量链路的 AI 摘要，长度足够通过最小摘要校验门槛。' }));
    const r = await cc.compress(msgs, {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 36000,
    });
    expect(callModel).toHaveBeenCalledTimes(1);
    expect(r.usedMicrocompact).toBeUndefined();
    expect(r.microcompact).toBeUndefined();
    expect(r.compressed.some((m) => typeof m.content === 'string' && m.content.includes(PLACEHOLDER))).toBe(false);
    expect(r.compressed[0].content).toContain('<compressed_context>');
  });

  test('force（/compact）也先试微压缩：达标即省下模型摘要', async () => {
    const msgs = sixRoundConversation(1200);
    const callModel = jest.fn(async () => ({ reply: '不应被调用的摘要' }));
    const r = await cc.compress(msgs, {
      estimateTokensFn: est,
      callModelFn: callModel,
      contextWindowTokens: 36000,
      force: true,
    });
    expect(callModel).not.toHaveBeenCalled();
    expect(r.usedMicrocompact).toBe(true);
    expect(r.microcompact.trigger).toBe('manual');
  });
});
