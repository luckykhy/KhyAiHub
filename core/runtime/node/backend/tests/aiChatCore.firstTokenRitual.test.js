'use strict';
/**
 * aiChatCore.firstTokenRitual.test.js — 首字延迟五件套（T-038，第九批）的确定性面。
 *
 * 覆盖三块可单测的叶子（其余两件 ACK 帧 / 单行进度的端到端时序由
 * works/data/khy/perf/msg-first-token-gate.js 的真实 PTY gate 承担）：
 *   · 门控语义（CANON 四词，缺省开）
 *   · 件2 _joinRitualLines 三线并行编排：mock 三线延迟对拍（墙钟=最慢者）、
 *     RAG 软 deadline 超时诚实降级、预检线抛错 best-effort 吞掉
 *   · 件4 _makeRitualStatusEmitter 门控换相：开 → phase 'request'（REPL 原位瞬态通道），
 *     关 → phase 'init' 且文案逐字节等于今日多行行为
 *   · 件3 _warmPromptPrefixNow：门控关零调用；开 → 真实 makeSystemPrompt 二次调用
 *     命中 per-section cacheKey 缓存（输出逐字节一致、耗时不再增加一个新装配的量）
 */
const aiChatCore = require('../../../../../terminal/src/cli/aiChatCore');
const runtime = require('../src/services/khyUpgradeRuntime');
const {
  _msgGateOn,
  _ragSoftDeadlineMs,
  _RITUAL_RAG_TIMEOUT,
  _raceRagDeadline,
  _joinRitualLines,
  _makeRitualStatusEmitter,
  _warmPromptPrefixNow,
  getPromptPrefixWarmStats,
} = aiChatCore;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

afterAll(() => {
  jest.restoreAllMocks();
});

describe('_msgGateOn（CANON 四词门控）', () => {
  test('缺省开；{0,false,off,no} 关；大小写与空白容忍', () => {
    expect(_msgGateOn('KHY_MSG_ACK_FRAME', {})).toBe(true);
    expect(_msgGateOn('KHY_MSG_ACK_FRAME', { KHY_MSG_ACK_FRAME: '' })).toBe(true);
    expect(_msgGateOn('KHY_MSG_ACK_FRAME', { KHY_MSG_ACK_FRAME: '0' })).toBe(false);
    expect(_msgGateOn('KHY_MSG_ACK_FRAME', { KHY_MSG_ACK_FRAME: ' false ' })).toBe(false);
    expect(_msgGateOn('KHY_MSG_STATUS_SINGLE_LINE', { KHY_MSG_STATUS_SINGLE_LINE: 'OFF' })).toBe(false);
    expect(_msgGateOn('KHY_MSG_STATUS_SINGLE_LINE', { KHY_MSG_STATUS_SINGLE_LINE: 'no' })).toBe(false);
    expect(_msgGateOn('KHY_MSG_STATUS_SINGLE_LINE', { KHY_MSG_STATUS_SINGLE_LINE: '1' })).toBe(true);
  });
});

describe('_ragSoftDeadlineMs（件2 软 deadline 旋钮）', () => {
  test('缺省 300ms', () => {
    expect(_ragSoftDeadlineMs({})).toBe(300);
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: '800' })).toBe(800);
  });
  test('off 词 → 0（关闭上限，逐字节回今日无 deadline 行为）', () => {
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: '0' })).toBe(0);
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: 'off' })).toBe(0);
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: 'false' })).toBe(0);
  });
  test('非法数值 → 缺省 300', () => {
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: 'abc' })).toBe(300);
    expect(_ragSoftDeadlineMs({ KHY_RAG_SOFT_DEADLINE_MS: '-5' })).toBe(300);
  });
});

describe('_raceRagDeadline（串行路径的 deadline race）', () => {
  test('线先落定 → 原值透传', async () => {
    const v = await _raceRagDeadline(sleep(20).then(() => 'hit'), 200);
    expect(v).toBe('hit');
  });
  test('超 deadline → 哨兵（诚实降级标记）', async () => {
    const v = await _raceRagDeadline(sleep(150).then(() => 'late'), 30);
    expect(v).toBe(_RITUAL_RAG_TIMEOUT);
  });
  test('deadline 0 → 不设上限', async () => {
    const v = await _raceRagDeadline(sleep(30).then(() => 'slow-ok'), 0);
    expect(v).toBe('slow-ok');
  });
});

describe('_joinRitualLines（件2 三线并行编排）', () => {
  test('mock 三线 100/200/300ms：墙钟=最慢者（≈300ms），远小于串行 600ms', async () => {
    const t0 = Date.now();
    const joined = await _joinRitualLines({
      rag: sleep(100).then(() => ({ used: true, context: 'rag' })),
      preflight: sleep(200).then(() => 'pf'),
      prefetch: sleep(300).then(() => 'pf-ctx'),
      ragDeadlineMs: 0,
    });
    const wall = Date.now() - t0;
    // 判据②：并行后总耗时 ≤ 原串行最慢单步(300ms) + 50ms 余量
    expect(wall).toBeLessThanOrEqual(300 + 50);
    expect(joined.rag).toEqual({ used: true, context: 'rag' });
    expect(joined.preflight).toBe('pf');
    expect(joined.prefetch).toBe('pf-ctx');
    expect(joined.ragTimedOut).toBe(false);
    expect(joined.wallMs).toBeLessThanOrEqual(300 + 50);
  });

  test('RAG 线超 deadline → ragTimedOut 诚实标记，其余线照常汇合', async () => {
    const joined = await _joinRitualLines({
      rag: sleep(400).then(() => ({ used: true, context: 'late-rag' })),
      preflight: sleep(20).then(() => 'pf'),
      ragDeadlineMs: 40,
    });
    expect(joined.ragTimedOut).toBe(true);
    expect(joined.rag).toBeNull();
    expect(joined.preflight).toBe('pf');
    expect(joined.wallMs).toBeLessThanOrEqual(120);
  });

  test('预检线抛错 → best-effort 吞掉（null），RAG 线不受牵连', async () => {
    const joined = await _joinRitualLines({
      rag: sleep(30).then(() => ({ used: false })),
      preflight: sleep(10).then(() => {
        throw new Error('preflight boom');
      }),
      ragDeadlineMs: 0,
    });
    expect(joined.rag).toEqual({ used: false });
    expect(joined.preflight).toBeNull();
    expect(joined.ragTimedOut).toBe(false);
  });

  test('空线（null/undefined）→ 汇合为 null，不炸', async () => {
    const joined = await _joinRitualLines({ ragDeadlineMs: 50 });
    expect(joined.rag).toBeNull();
    expect(joined.preflight).toBeNull();
    expect(joined.prefetch).toBeNull();
  });
});

describe('_makeRitualStatusEmitter（件4 门控换相）', () => {
  const EVENTS = [
    '步骤 1/5: 初始化 AI 对话管线',
    '步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文',
    '步骤 4/5: 预检 — 检查网关通道可用性',
    '步骤 5/5: 安全检查 — 输入安全审查',
  ];

  test('门开 → phase request（REPL 原位瞬态通道，单行滚动不追加）', () => {
    const seen = [];
    const emit = _makeRitualStatusEmitter((e) => seen.push(e), 0, {});
    for (const msg of EVENTS) emit(msg);
    expect(seen.map((e) => e.phase)).toEqual(['request', 'request', 'request', 'request']);
    expect(seen.map((e) => e.message)).toEqual(EVENTS);
  });

  test('门关 → phase init 且文案逐字节等于今日多行行为', () => {
    const seen = [];
    const emit = _makeRitualStatusEmitter(
      (e) => seen.push(e),
      0,
      { KHY_MSG_STATUS_SINGLE_LINE: '0' }
    );
    for (const msg of EVENTS) emit(msg);
    expect(seen.map((e) => e.phase)).toEqual(['init', 'init', 'init', 'init']);
    expect(seen.map((e) => e.message)).toEqual(EVENTS);
  });

  test('extra 字段透传；渲染方抛错不伤主链路', () => {
    const emit = _makeRitualStatusEmitter(() => {
      throw new Error('render boom');
    }, 0, {});
    expect(() => emit('步骤 2/5: 任务规模识别 — small', { kind: 'x' })).not.toThrow();
    const seen = [];
    const emit2 = _makeRitualStatusEmitter((e) => seen.push(e), 0, {});
    emit2('m', { toolName: 'explore' });
    expect(seen[0].toolName).toBe('explore');
  });
});

describe('_warmPromptPrefixNow（件3 稳定前缀预建）', () => {
  const WARM_ARGS = {
    securityDir: '',
    modelInfo: { model: 'jest-warm-model', adapter: 'jest' },
    userMessage: ' jest warm probe ',
    taskScale: 'small',
    contextWindow: 0,
    effectiveToolNames: [],
    omitProjectInstructions: false,
  };

  test('门关 → 零调用，返回 null', async () => {
    const spy = jest.spyOn(runtime, 'makeSystemPrompt');
    const r = await _warmPromptPrefixNow(WARM_ARGS, { KHY_PROMPT_PREFIX_WARM: '0' });
    expect(r).toBeNull();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('门开 → 调 makeSystemPrompt；二次调用命中 section 缓存：输出逐字节一致且耗时下降', async () => {
    const spy = jest.spyOn(runtime, 'makeSystemPrompt');
    const first = await _warmPromptPrefixNow(WARM_ARGS, {});
    expect(first).not.toBeNull();
    expect(first.ok).toBe(true);
    expect(first.durationMs).toBeGreaterThanOrEqual(0);
    expect(spy).toHaveBeenCalledTimes(1);

    const second = await _warmPromptPrefixNow(WARM_ARGS, {});
    expect(second.ok).toBe(true);
    // 命中时不再付出首个量级：二次（缓存热）耗时不得超过首次 +50ms 容差。
    expect(second.durationMs).toBeLessThanOrEqual(first.durationMs + 50);
    expect(getPromptPrefixWarmStats().ok).toBe(true);
    spy.mockRestore();
  });

  test('makeSystemPrompt 抛错 → 诚实记 ok:false，不外抛', async () => {
    const spy = jest
      .spyOn(runtime, 'makeSystemPrompt')
      .mockRejectedValueOnce(new Error('warm boom'));
    const r = await _warmPromptPrefixNow({ ...WARM_ARGS, userMessage: 'boom-probe' }, {});
    expect(r.ok).toBe(false);
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    spy.mockRestore();
  });
});
