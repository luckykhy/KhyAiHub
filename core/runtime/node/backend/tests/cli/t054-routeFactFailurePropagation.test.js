'use strict';
/**
 * t054-routeFactFailurePropagation.test.js — T-054「三值分裂」收尾（批33）线头①：
 * 失败轮 routeFact 传播补断的行为锁。
 *
 * 病灶（批32 遗留）：replSession 已在回合末按 aiResult.routeFact 发射「实际应答」
 * Supplement（buildActualResponseSupplement：失败轮必补、值与信封同源），但
 *   - aiChatCore.chat() 的两处失败 return（信封分支 / 旧散文分支）
 *   - toolUseLoopCore 的终局错误 return
 * 都不挂 routeFact → 经典 REPL 失败回合的 aiResult/loopResult 拿不到事实源 →
 * 补充沉默（成功轮带、失败轮反不带，恰在最需要「嘴上说 X 实际打在 Y」的时刻闭嘴）。
 *
 * 本文件钉三件事（治 T-054 线头①）：
 *   ① aiChatCore 两处失败 return 都带 routeFact（源码形状锁，锚点=各 return 的
 *      判别字段 failureCode / errorType，钉的是修复本身）；
 *   ② toolUseLoopCore 终局错误 return 透传 aiResult.routeFact（E2E：驱动真实
 *      runToolUseLoop，chat 桩忠实复刻 aiChatCore 失败返回形状）→ 失败轮补充
 *      必播，且值与失败信封 cause.adapter 同源；
 *   ③ 成功轮行为不变（两条回归护栏：aiChatCore 成功 return / loop 自然收尾）。
 *
 * 为什么 aiChatCore 用形状锁而非 chat() E2E：本环境 jest 下工具注册表有 ESM
 * 加载失败（tests/aiCli.feedback.stability.test.js 同因红—— DiskAnalyzeTool 等
 * 「Cannot use import statement outside a module」），chat() E2E 的绿/红由环境
 * 决定而非由被测行为决定。loop E2E（本文件②）已覆盖「失败 result 带 routeFact →
 * 终局 return 透传 → 补充必播+同源」的完整行为链；aiChatCore 两处 return 的
 * 修复面由①的形状锁钉死（锚点精确到 return 的判别字段，不是全文 grep）。
 *
 * 方法学（与 tests/services/toolUseLoop.failureEnvelopeWiring.test.js 同款）：
 *   驱动真实 runToolUseLoop，chat 桩复刻真实返回形状；routeFact 一律用真实叶子
 *   routeFact.buildRouteFact 构造（finishResult 的同一调用形态），不手写假字段。
 */

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');

const BE = path.resolve(__dirname, '../..');

// replSession 加载安全垫（与 tests/cli/t054-selectionNoticeDual.test.js 同款：
// 真 aiGateway 在加载期会 new 出 19 个适配器；本文件只消费纯函数，不需要真网关）。
jest.mock('../../src/services/gateway/aiGateway', () => ({
  syncModelSwitch: jest.fn(),
  refreshAdapters: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn(() => ({ adapters: [] })),
  health: jest.fn(() => ({ adapters: [] })),
}));

const { buildActualResponseSupplement } = require('../../../../../../terminal/src/cli/replSession');
const loopCore = require('../../src/services/tool/toolUseLoop.js');
const routeFactMod = require('../../src/services/gateway/routeFact');
const envelopeMod = require('../../src/services/gateway/cliFailureEnvelope');

// ── 夹具：T-054/T-056 事故形态（钉 step-5-preview，实际打在 opencode-zen 池）───
// routeFact 由真实叶子 buildRouteFact 现场构造（finishResult 的同一调用形态），
// 与 t054-selectionNoticeDual.test.js 同一夹具——「同一个对象」不是手写假字段。
function t056FailedResult() {
  const result = {
    success: false,
    errorType: 'rate_limit',
    preferredAdapter: 'api',
    actualAdapter: 'opencode-zen',
    content: '请求超限: free usage limit exceeded',
    attempts: [
      {
        provider: 'opencode-zen',
        adapterKey: 'opencode-zen',
        success: false,
        error: 'free usage limit exceeded',
        statusCode: 429,
        errorType: 'rate_limit',
      },
    ],
  };
  result.routeFact = routeFactMod.buildRouteFact(result, {
    env: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
  });
  return result;
}

function t056OkResult() {
  const result = {
    success: true,
    content: 'ok',
    adapter: 'api',
    actualAdapter: 'api',
    model: 'step-5-preview',
  };
  result.routeFact = routeFactMod.buildRouteFact(result, {
    env: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
  });
  return result;
}

describe('T-054 收尾①：aiChatCore 失败 return 补挂 routeFact（源码形状锁）', () => {
  const src = fs.readFileSync(path.join(BE, 'src/cli/aiChatCore.js'), 'utf8');

  test('信封分支失败 return：锚点 failureCode: _env0.code 之后的 return 体带 routeFact', () => {
    const anchor = src.indexOf('failureCode: _env0.code');
    expect(anchor).toBeGreaterThan(-1);
    const body = src.slice(anchor, anchor + 500);
    expect(body).toMatch(/routeFact:\s*result\.routeFact\s*\|\|\s*null/);
  });

  test('旧散文分支失败 return：锚点 errorType: _gwErrType, 之后的 return 体带 routeFact', () => {
    // 信封分支的同名字段是 _gwErrType0（带 0 后缀）——用带逗号的精确锚点区分两处 return，
    // 防止锁错到信封分支上（那会让本锁对旧散文分支恒真，修不出红）。
    const anchor = src.indexOf('errorType: _gwErrType,');
    expect(anchor).toBeGreaterThan(-1);
    const body = src.slice(anchor, anchor + 500);
    expect(body).toMatch(/routeFact:\s*result\.routeFact\s*\|\|\s*null/);
    expect(body).not.toContain('failureCode'); // 确认锚定的是旧散文 return，不是信封 return
  });

  test('成功 return 的 routeFact 不变（回归护栏：effort, routeFact: result.routeFact || null）', () => {
    expect(src).toMatch(/routeFact:\s*result\.routeFact\s*\|\|\s*null/);
    // 两条失败 return + 一条成功 return，共三处同款挂载（修复只增不减）。
    const hits = src.match(/routeFact:\s*result\.routeFact\s*\|\|\s*null/g) || [];
    expect(hits.length).toBe(3);
  });
});

describe('T-054 收尾①：toolUseLoopCore 终局错误 return 补挂 routeFact（E2E）', () => {
  /**
   * 忠实复刻 aiChatCore.chat() 修复后的失败返回形状（含 routeFact）。
   * 桩复刻真实形状，否则测的是假产品（同 failureEnvelopeWiring 的方法论）。
   */
  function makeFailingChat(fact, errorType = 'auth') {
    return async () => ({
      reply: '⚠ 本次请求未能完成，AI 服务没有返回回答。\n\n失败信息: 请求超限',
      commands: [],
      errorType,
      failureDetails: '真实失败原因:\n- opencode-zen [rate_limit]: free usage limit exceeded',
      resumable: true,
      continueHint: '输入「继续」即可从断点续写未完成的内容。',
      routeFact: fact,
    });
  }

  test('失败轮：终局错误 return 透传 routeFact（同一对象）→ 回合末补充必播且与信封同源', async () => {
    const failed = t056FailedResult();
    const result = await loopCore.runToolUseLoop('今天有些什么新闻？', {
      chat: makeFailingChat(failed.routeFact, 'rate_limit'),
      maxIterations: 1,
      // 关掉瞬态/空回复重试预算：要的是终局失败 return（W1 测试同款旋钮）。
      maxTransientRecoveries: 0,
      maxEmptyRecoveries: 0,
    });

    expect(result.stopped).toBe(true);
    expect(result.errorType).toBe('rate_limit');
    // 透传不解析：loop 返回的就是 aiResult 带过来的那个事实对象（同一引用）。
    expect(result.routeFact).toBe(failed.routeFact);

    // replSession 消费口形状（loopResult.routeFact → aiResult.routeFact →
    // buildActualResponseSupplement）：失败轮必补（失败即歧义，不靠比对消音）。
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).not.toBeNull();
    expect(sup).toEqual({ adapter: 'opencode-zen', model: 'step-5-preview' });

    // 值与信封同源：补充点名的通道 === 失败信封首屏点名的主因通道。
    const envelope = envelopeMod.buildCliFailureEnvelope({ result: failed, env: {} });
    expect(envelope.enabled).toBe(true);
    expect(envelope.ok).toBe(false);
    expect(sup.adapter).toBe(envelope.cause.adapter);
  });

  test('失败轮（attempted 与 requested 同名）：仍必播——失败即歧义，不比对消音', async () => {
    const resultSame = {
      success: false,
      errorType: 'auth',
      preferredAdapter: 'api',
      actualAdapter: 'api',
      attempts: [
        { provider: 'api', adapterKey: 'api', success: false, error: '401', statusCode: 401, errorType: 'auth' },
      ],
    };
    resultSame.routeFact = routeFactMod.buildRouteFact(resultSame, {
      env: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
    });
    const result = await loopCore.runToolUseLoop('查一下密钥是否有效', {
      chat: makeFailingChat(resultSame.routeFact, 'auth'),
      maxIterations: 1,
      maxTransientRecoveries: 0,
      maxEmptyRecoveries: 0,
    });
    expect(result.routeFact).toBe(resultSame.routeFact);
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).toEqual({ adapter: 'api', model: 'step-5-preview' });
  });

  test('成功轮：自然收尾 return 的 routeFact 不变（回归护栏：一致轮不补）', async () => {
    const ok = t056OkResult();
    const result = await loopCore.runToolUseLoop('讲个笑话', {
      chat: async () => ({
        reply: '好的，这是一个笑话。',
        provider: 'api',
        routeFact: ok.routeFact,
      }),
      maxIterations: 1,
      maxTransientRecoveries: 0,
      maxEmptyRecoveries: 0,
    });
    expect(result.routeFact).toBe(ok.routeFact);
    expect(result.errorType).toBeFalsy();
    // 成功且与初始选择逐字一致 → 不补（降噪音规则不受本次修复影响）。
    expect(buildActualResponseSupplement(result.routeFact, {})).toBeNull();
  });
});
