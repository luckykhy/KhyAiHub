'use strict';
/**
 * Leaf-contract test for aiRequestAnalysis.js (extracted from cli/ai.js).
 *
 * Proves: (1) the leaf exports its context-budget + vision-routing entry points and the DI setter as
 * functions; (2) the host (cli/ai.js) still exposes its public surface (chat / getConversationStats /
 * checkModelCapability) so the extraction kept the module contract intact; (3) setAiRequestAnalysisDeps
 * is a guarded, idempotent, non-throwing DI setter that only wires the injected read-only tables +
 * host accessors; (4) a deterministic no-dep path (_resolveModelContextLimit('') �?128000 default)
 * stays byte-behaviour-identical after relocation.
 *
 * The leaf reads capability tables + gateway accessors that touch IO indirectly, so it does NOT
 * self-declare as a pure zero-IO leaf; the assertions stay on the deterministic surface (export shape,
 * contract identity, setter guard, the empty-hint default) and never drive a live gateway request.
 */
const LEAF = '../../../src/cli/aiRequestAnalysis';
const HOST = '../../../src/cli/ai';
// 网关 mock 形态对齐真实网关:auto 模式的活动模型只在 getActiveAdapter().activeModel
// 上(aiGatewayModelMethods.js:940);getStatus() 条目不带 active 字段(真实网关 18 条目
// union keys 实测)。mock 同时让既有「gateway 未就绪」路径确定性化——getModelContextWindow
// 对未登记 hint 返回 0,既有用例继续落 MODEL_CAPABILITIES 注入表,不再触发真网关的
// fire-and-forget 探测(jest teardown 后的 ReferenceError 噪音源)。
jest.mock('../../../src/services/gateway/aiGateway', () => ({
  getInstance: () => ({
    getModelContextWindow: (m) => (String(m || '').includes('leaf-active-1m') ? 1000000 : 0),
    getActiveAdapter: () => ({ name: 'leaf-active-1m-adapter', activeModel: 'leaf-active-1m' }),
  }),
}));
const ENTRY_POINTS = [
  '_resolveModelContextLimit', '_guessModelHint', '_estimateContextTokens', '_resolveContextBudget',
  '_supportsImageOnAdapter', '_resolveMultimodalAdapterCaps', '_supportsMediaKindsOnAdapter',
  '_isImageActionTask', '_pickMultimodalAdapter', '_pickVisionAdapter', '_applyVisionRouting',
];
// ── _resolveContextBudget:隐式 131072 钳位的回归防�?──────────────────────
//
// 历史 bug(本次修复):
//   const configuredLimit = parseInt(env.KHY_CONTEXT_TOKEN_LIMIT || runtime.CONTEXT_TOKEN_LIMIT || '')
// �?runtime.CONTEXT_TOKEN_LIMIT 本身就是 Number(env.KHY_CONTEXT_TOKEN_LIMIT) || 131072 —�?
// 同一�?env 读了两遍,于是在没配任何东西时 configuredLimit 恒为 131072,随后�?
// Math.min �?*每一�?*真实窗口 >131072 的模型隐式砍�?128k(Agnes 512k、Claude 200k 全中�?�?
// 全仓库没有任何测试断言�?131072,这就是它能出厂的原因�?
//
// 这些用例�?DI 注入静态能力表 + 一个不存在的模型名走「gateway 未就绪」路�?
// 从而完全离线、确定性地锁住窗口解析的四种语义�?
function _withBudgetDeps(fn) {
  const leaf = require(LEAF);
  const savedEnv = {
    KHY_CONTEXT_TOKEN_LIMIT: process.env.KHY_CONTEXT_TOKEN_LIMIT,
    KHY_CONTEXT_LIMIT_NO_IMPLICIT_CLAMP: process.env.KHY_CONTEXT_LIMIT_NO_IMPLICIT_CLAMP,
    KHY_CONTEXT_WINDOW_CEILING: process.env.KHY_CONTEXT_WINDOW_CEILING,
    GATEWAY_PREFERRED_MODEL: process.env.GATEWAY_PREFERRED_MODEL,
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  leaf.setAiRequestAnalysisDeps({
    EFFORT_PRESETS: { medium: { maxTokens: 8192 } },
    MODEL_CAPABILITIES: { 'leaf-test-bigwindow': { context: 512000 }, 'leaf-test-huge': { context: 9000000 } },
    _resolveTaskScale: () => 'medium',
  });
  try {
    return fn((model, extraOpts) => {
      process.env.GATEWAY_PREFERRED_MODEL = model;
      return leaf._resolveContextBudget({ ...(extraOpts || {}) }, { maxTokens: 8192 }, 'hi');
    });
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('Ai Request Analysis Leaf', () => {
  test('leaf exports the request-analysis entry points + DI setter as functions', () => {
      const leaf = require(LEAF);
      for (const n of [...ENTRY_POINTS, 'setAiRequestAnalysisDeps']) {
        expect(typeof leaf[n]).toBe('function', `missing ${n}`);
      }
  });

  test('host cli/ai keeps its public contract after extraction', () => {
      const host = require(HOST);
      expect(typeof host.chat).toBe('function');
      expect(typeof host.getConversationStats).toBe('function');
      expect(typeof host.checkModelCapability).toBe('function');
  });

  test('_resolveModelContextLimit returns the 128000 default for an empty model hint (no deps needed)', () => {
      const { _resolveModelContextLimit } = require(LEAF);
      expect(_resolveModelContextLimit('')).toBe(128000);
      expect(_resolveModelContextLimit(null)).toBe(128000);
      expect(_resolveModelContextLimit(undefined)).toBe(128000);
  });

  test('setAiRequestAnalysisDeps is a guarded, idempotent, non-throwing DI setter', () => {
      const { setAiRequestAnalysisDeps } = require(LEAF);
      expect(() => setAiRequestAnalysisDeps()).not.toThrow();
      expect(() => setAiRequestAnalysisDeps({})).not.toThrow();
      // Non-function / falsy deps are ignored by the typeof / truthy guards.
      expect(() => setAiRequestAnalysisDeps({ _resolveTaskScale: 1, getGateway: null, EFFORT_PRESETS: 0 })).not.toThrow();
      const fake = {
        EFFORT_PRESETS: {}, MODEL_CAPABILITIES: {},
        _resolveTaskScale: () => ({}), getGateway: () => ({}),
      };
      expect(() => setAiRequestAnalysisDeps(fake)).not.toThrow();
      expect(() => setAiRequestAnalysisDeps(fake)).not.toThrow();
  });

  test('_resolveContextBudget:�?env �?采纳模型真实窗口,不再�?131072 隐式钳位', () => {
      _withBudgetDeps((plan) => {
        const r = plan('leaf-test-bigwindow');
        expect(r.contextWindow).toBe(512000, '512k 窗口必须原样通过');
        expect(r.contextBudget).toBe(431104, 'medium 档默�?env 下的预算');
      });
  });

  test('_resolveContextBudget:显式 KHY_CONTEXT_TOKEN_LIMIT 仍然钳位(逃生阀保留)', () => {
      _withBudgetDeps((plan) => {
        process.env.KHY_CONTEXT_TOKEN_LIMIT = '32768';
        expect(plan('leaf-test-bigwindow').contextWindow).toBe(32768);
      });
  });

  test('_resolveContextBudget:�?KHY_CONTEXT_LIMIT_NO_IMPLICIT_CLAMP=0 �?逐字节回退 131072 钳位', () => {
      _withBudgetDeps((plan) => {
        process.env.KHY_CONTEXT_LIMIT_NO_IMPLICIT_CLAMP = '0';
        expect(plan('leaf-test-bigwindow').contextWindow).toBe(131072);
      });
  });

  test('_resolveContextBudget:上游谎报 �?理性天花板钳回(宁可写小不可写大)', () => {
      _withBudgetDeps((plan) => {
        const { MAX_PLAUSIBLE_CONTEXT_WINDOW } = require('../../../src/constants/contextWindowDefaults');
        expect(plan('leaf-test-huge').contextWindow).toBe(MAX_PLAUSIBLE_CONTEXT_WINDOW);
        process.env.KHY_CONTEXT_WINDOW_CEILING = '200000';
        expect(plan('leaf-test-huge').contextWindow).toBe(200000);
      });
  });

  // 客户端滑杆透传的每请求上限(web contextWindowLimit):只降不升,与 configuredLimit
  // 同构 —— 200k 模型被撑到 1M 只会把压缩触发点算晚,运行时 400/413。
  test('_resolveContextBudget: client contextWindowLimit only tightens, real model window stays the hard ceiling', () => {
      _withBudgetDeps((plan) => {
        // 512k 窗口被滑杆收紧到 200k
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 200000 }).contextWindow).toBe(200000);
        // 滑杆拖到超过模型真实窗口 → 模型窗口仍是硬顶(不允许撑大)
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 1048576 }).contextWindow).toBe(512000);
        // 谎报窗口 + 滑杆 1Mi → 仍被理性天花板钳回(滑杆不越过天花板)
        expect(plan('leaf-test-huge', { contextWindowLimit: 1048576 }).contextWindow).toBe(1048576);
        // configuredLimit 与 clientLimit 同时在场 → 取更小者
        process.env.KHY_CONTEXT_TOKEN_LIMIT = '65536';
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 200000 }).contextWindow).toBe(65536);
      });
  });

  test('_resolveContextBudget: absent/invalid contextWindowLimit keeps behavior byte-identical', () => {
      _withBudgetDeps((plan) => {
        expect(plan('leaf-test-bigwindow').contextWindow).toBe(512000);
        expect(plan('leaf-test-bigwindow', {}).contextWindow).toBe(512000);
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: undefined }).contextWindow).toBe(512000);
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 0 }).contextWindow).toBe(512000);
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: -5 }).contextWindow).toBe(512000);
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 'abc' }).contextWindow).toBe(512000);
        // 有限正数向下取整
        expect(plan('leaf-test-bigwindow', { contextWindowLimit: 100000.7 }).contextWindow).toBe(100000);
      });
  });

  // 真 auto(无 opts.preferredModel、无 GATEWAY_PREFERRED_MODEL 钉选)的第三级:hint
  // 必须经 getActiveAdapter().activeModel 解析到活动模型,其真实窗口才是滑杆可抬升的
  // 硬顶。曾用 getStatus().find(s=>s.active) —— 条目无 active 字段,恒死分支,窗口
  // 落 128000 兜底,滑杆拖过 128k 就不再上升。
  test('_resolveContextBudget: true auto lifts the ceiling via getActiveAdapter().activeModel; slider still only tightens', () => {
      _withBudgetDeps(() => {
        const analysis = require(LEAF);
        const lifted = analysis._resolveContextBudget({ contextWindowLimit: 1048576 }, { maxTokens: 8192 }, 'hi');
        expect(lifted.modelHint).toBe('leaf-active-1m');
        expect(lifted.contextWindow).toBe(1000000);
        const tightened = analysis._resolveContextBudget({ contextWindowLimit: 200000 }, { maxTokens: 8192 }, 'hi');
        expect(tightened.contextWindow).toBe(200000);
      });
  });

});

