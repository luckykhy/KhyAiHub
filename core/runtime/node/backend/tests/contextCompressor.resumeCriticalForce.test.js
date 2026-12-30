'use strict';

/**
 * Tests for T-043 resume-critical force (gate KHY_COMPACT_RESUME_CRITICAL_FORCE).
 *
 * Contract under test:
 *  - markSessionResumed + usage at/over the trigger line → the first compress RUNS
 *    with force semantics instead of deferring: the anti-bounce skip would send the
 *    full over-line history upstream on the first request after a resume, which is
 *    exactly the overflow failure T-043 closes;
 *  - resumed but below the line → byte-identical to today: skip once, same notice;
 *  - gate off (KHY_COMPACT_RESUME_CRITICAL_FORCE=0) → byte-identical to today even
 *    at/over the line (skip with the same notice, no extra token estimation);
 *  - the resume flag stays one-shot in all paths;
 *  - the critical force also propagates into the incremental-update path.
 *
 * callModelFn is stubbed (no network). Anti-jitter state is module-level, reset per
 * test via resetAntiJitter. Notices are captured through the injected logger (the
 * compaction UI port is unregistered under jest → logger fallback).
 */

const cc = require('../src/services/contextCompressor');

function estimate(text) {
  // Crude but deterministic: ~4 chars/token.
  return Math.ceil(String(text || '').length / 4);
}

function makeMessages(n, pad = 40) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg ${i}: `.padEnd(pad, 'x') + ` 决策记录 ${i}，文件 /tmp/f${i}.js`,
    });
  }
  return out;
}

// 70% line = 1400 tokens; the T-040 formula degenerates at this window
// (2000 − 21000 − 13000 < 0 → resolveCompactTriggerTokens returns null → legacy line).
const BUDGET = 2000;

function compressOpts(overrides = {}) {
  return {
    estimateTokensFn: estimate,
    callModelFn: async () => ({
      reply: '这是 AI 摘要：包含全部关键决策与待办，长度足够作为有效摘要返回值。',
    }),
    contextWindowTokens: BUDGET,
    ...overrides,
  };
}

function makeLogger() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

function noticeTexts(logger) {
  return logger.info.mock.calls.map((c) => String(c[0]));
}

function resumedSkipText(n) {
  return `[上下文压缩] 跳过压缩，会话刚恢复（${n} 条消息），本会话第 1 次压缩顺延到下一轮`;
}

beforeEach(() => {
  cc.resetAntiJitter();
});

describe('T-043 恢复后临界强压（KHY_COMPACT_RESUME_CRITICAL_FORCE）', () => {
  test('恢复 + 超线（70% 退化线）→ 首次压缩不被顺延，真实压缩并如实通知', async () => {
    cc.markSessionResumed();
    const big = makeMessages(200); // ≈3000 tokens ≥ 1400
    const logger = makeLogger();
    const r = await cc.compress(big, compressOpts({ logger }));
    expect(r.summaryGenerated).toBe(true);
    expect(r.compressed.length).toBeLessThan(big.length);
    expect(r.compressed[0].content).toContain('<compressed_context>');
    expect(noticeTexts(logger).some((t) => t.includes('恢复后临界强压'))).toBe(true);
    // 顺延文案必须缺席：临界路径不再是「跳过」。
    expect(noticeTexts(logger).some((t) => t.includes('顺延到下一轮'))).toBe(false);
  });

  test('恢复 + 未达线 → 维持今日顺延跳过（通知逐字节一致）', async () => {
    cc.markSessionResumed();
    const small = makeMessages(8); // ≈120 tokens ≪ 1400
    const logger = makeLogger();
    const r = await cc.compress(small, compressOpts({ logger }));
    expect(r.summaryGenerated).toBe(false);
    expect(r.compressed).toBe(small);
    expect(noticeTexts(logger)).toContain(resumedSkipText(small.length));
    expect(noticeTexts(logger).some((t) => t.includes('恢复后临界强压'))).toBe(false);
  });

  test('门控关 + 超线 → 逐字节回退今日顺延跳过', async () => {
    const prev = process.env.KHY_COMPACT_RESUME_CRITICAL_FORCE;
    process.env.KHY_COMPACT_RESUME_CRITICAL_FORCE = '0';
    try {
      cc.markSessionResumed();
      const big = makeMessages(200);
      const logger = makeLogger();
      const r = await cc.compress(big, compressOpts({ logger }));
      expect(r.summaryGenerated).toBe(false);
      expect(r.compressed).toBe(big);
      expect(noticeTexts(logger)).toContain(resumedSkipText(big.length));
      expect(noticeTexts(logger).some((t) => t.includes('恢复后临界强压'))).toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.KHY_COMPACT_RESUME_CRITICAL_FORCE;
      } else {
        process.env.KHY_COMPACT_RESUME_CRITICAL_FORCE = prev;
      }
    }
  });

  test('恢复标志一次性：临界强压只触发一次，不再重复', async () => {
    cc.markSessionResumed();
    const big = makeMessages(200);
    const logger = makeLogger();
    const first = await cc.compress(big, compressOpts({ logger }));
    expect(first.summaryGenerated).toBe(true);
    expect(
      noticeTexts(logger).filter((t) => t.includes('恢复后临界强压')).length
    ).toBe(1);
  });

  test('T-040 min 线生效：effective 线先于 70% 线时按 effective 判临界', async () => {
    const prevBuf = process.env.KHY_COMPACT_BUFFER_TOKENS;
    process.env.KHY_COMPACT_BUFFER_TOKENS = '100';
    try {
      cc.markSessionResumed();
      // window 50000 / maxOutput 20000 → reserve 20000, buffer 100 → effective 29900
      // 严格早于 70% 线 35000 → 临界判定走 effective 线。
      const big = makeMessages(600, 200); // ≈31500 tokens ≥ 29900（但 < 35000）
      const r = await cc.compress(
        big,
        compressOpts({ contextWindowTokens: 50000, maxOutputTokens: 20000 })
      );
      expect(r.summaryGenerated).toBe(true);
      expect(r.compressed.length).toBeLessThan(big.length);
    } finally {
      if (prevBuf === undefined) {
        delete process.env.KHY_COMPACT_BUFFER_TOKENS;
      } else {
        process.env.KHY_COMPACT_BUFFER_TOKENS = prevBuf;
      }
    }
  });

  test('恢复 + 超线 + 已有摘要 → force 透传增量路径，增量更新照常执行', async () => {
    cc.markSessionResumed();
    const tail = makeMessages(200);
    const messages = [
      { role: 'user', content: '[Compressed context summary]\n既有摘要内容，记录了早期决策。' },
      ...tail,
    ];
    const r = await cc.compress(messages, compressOpts());
    expect(r.summaryGenerated).toBe(true);
    expect(r.compressed.length).toBeLessThan(messages.length);
  });
});
