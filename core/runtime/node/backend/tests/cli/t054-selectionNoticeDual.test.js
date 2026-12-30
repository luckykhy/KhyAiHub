'use strict';
/**
 * t054-selectionNoticeDual.test.js — T-054「三值分裂」第二部分（收官）行为锁。
 *
 * 覆盖两块新增面（批32，replSession.js + gatewayModelChoices.js）：
 *   块1 回合末「实际应答」补充（replSession.buildActualResponseSupplement）：
 *     - 值与信封同源：同一个 result 对象，notice 的 adapter 与
 *       buildCliFailureEnvelope 的 cause.adapter 逐字一致（禁二次解析的机器判据）；
 *     - 成功轮一致不补 / 不一致补；失败轮必补（T-054 事故形态）；
 *     - 门控 KHY_SELECTION_NOTICE_DUAL 关 → null（两块都逐字节回退今日）。
 *   块2 picker 覆写 .env 的显式告知（gatewayModelChoices）：
 *     - buildEnvOverwriteNotice 文案含 .env 路径 + auto 旁路后果 + 清空补救；
 *     - applyGatewayModelSelection 实际调 persistGatewayPreference（= 实际发生覆写）
 *       时才播；auto 哨兵不播（不旁路 auto）；门控关不播；onNotice 优先路由。
 *
 * 纪律对应（任务书）：实际应答的值必须与信封同源；覆写告知只加播报不改持久化语义；
 * 与批30 的双标注规则对齐（一致时不补）；门控关 → 两块都逐字节回退今日。
 */

const path = require('path');

// ── 块2 需要的 printInfo 侦听：必须在 leaf 首次 require 之前装上 ────────────
// leaf 在模块加载时把 printInfo 解构成本地 const，故 spy 要先于其首次 require。
const formatters = require('../../../../../../terminal/src/cli/formatters');
let _printInfoSpy = null;

jest.mock('../../src/services/gateway/aiGateway', () => ({
  syncModelSwitch: jest.fn(),
  refreshAdapters: jest.fn().mockResolvedValue(undefined),
  getStatus: jest.fn(() => ({ adapters: [] })),
  health: jest.fn(() => ({ adapters: [] })),
}));

const REPL_SESSION = '../../src/cli/replSession';
const LEAF = '../../src/cli/handlers/gatewayModelChoices';
const ROUTE_FACT = '../../src/services/gateway/routeFact';
const ENVELOPE = '../../src/services/gateway/cliFailureEnvelope';
const ENV_FILE = '../../src/services/gatewayEnvFile';

/** 存一下原 env，逐测试后恢复（jest worker 内 env 会跨文件泄漏）。 */
const _savedEnv = { ...process.env };

// printInfo 侦听必须在 leaf 首次 require 之前装好：leaf 在模块加载时把 printInfo
// 解构成本地 const，之后 spy 换的是 formatters 的属性、换不到那个 const 绑定。
// 故在 beforeAll（早于任何测试体内的 require(LEAF)）装；afterEach 只 clear 不 restore，
// 否则本文件后续用例拿到的 leaf 绑定会是已复原的原函数。
beforeAll(() => {
  _printInfoSpy = jest.spyOn(formatters, 'printInfo').mockImplementation(() => {});
});

afterEach(() => {
  // 只恢复本文件动过的键，避免把全局 setup 的其他键也洗掉。
  for (const k of Object.keys(process.env)) {
    if (!(k in _savedEnv)) delete process.env[k];
  }
  for (const k of Object.keys(_savedEnv)) {
    process.env[k] = _savedEnv[k];
  }
  if (_printInfoSpy) _printInfoSpy.mockClear();
});

// ── 夹具：T-054/T-056 事故形态（钉 step-5-preview，实际打在 opencode-zen 池）───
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
  // routeFact 由 finishResult 在同一出口挂载（routeFact.buildRouteFact 的同一调用形态），
  // 这里用真实叶子构造，保证「同一个对象」不是手写假字段。
  result.routeFact = require(ROUTE_FACT).buildRouteFact(result, {
    env: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
  });
  return result;
}

function okResult({ adapter, model, requested }) {
  const result = {
    success: true,
    content: 'ok',
    adapter,
    actualAdapter: adapter,
    model,
  };
  result.routeFact = require(ROUTE_FACT).buildRouteFact(result, { env: requested || {} });
  return result;
}

describe('T-054 块1：回合末「实际应答」补充（replSession）', () => {
  const { buildActualResponseSupplement } = require(REPL_SESSION);

  test('值与信封同源：同一个 result 对象，notice.adapter 与失败信封 cause.adapter 逐字一致', () => {
    const result = t056FailedResult();
    const envelope = require(ENVELOPE).buildCliFailureEnvelope({ result, env: {} });
    expect(envelope.enabled).toBe(true);
    expect(envelope.ok).toBe(false);
    const sup = buildActualResponseSupplement(result.routeFact, {});
    // 逐字比对：信封首屏点名的主因通道 === 补充行点名的实际应答通道
    expect(sup).not.toBeNull();
    expect(sup.adapter).toBe(envelope.cause.adapter);
    expect(sup.adapter).toBe('opencode-zen');
    // 模型也取自 routeFact 对同一 result 的派生（r.model || requestedModel），不另起解析
    expect(sup.model).toBe(result.routeFact.attempted.model);
  });

  test('成功轮：实际 (adapter,model) 与初始选择逐字一致 → 不补（降噪音，对齐批30 规则）', () => {
    const result = okResult({
      adapter: 'api',
      model: 'step-5-preview',
      requested: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
    });
    expect(buildActualResponseSupplement(result.routeFact, {})).toBeNull();
  });

  test('成功轮：仅 model 不一致也补（双标注要能看出「说的」与「跑的」差在哪）', () => {
    const result = okResult({
      adapter: 'api',
      model: 'minimax-m3.1-flash-free',
      requested: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
    });
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).toEqual({ adapter: 'api', model: 'minimax-m3.1-flash-free' });
  });

  test('成功轮：auto 自选（无钉选）落到了具体通道 → 补（三场景回归之 auto 自选）', () => {
    const result = okResult({
      adapter: 'opencode-zen',
      model: 'minimax-m3.1-flash-free',
      requested: {},
    });
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).toEqual({ adapter: 'opencode-zen', model: 'minimax-m3.1-flash-free' });
  });

  test('失败轮必补：即使 attempted 与 requested 同名也补（用户要看到实际打在哪个池）', () => {
    const result = t056FailedResult();
    // 同名字段（模型走 requestedModel 回退）也不能成为不补的理由
    expect(result.routeFact.requested.adapter).toBe('api');
    expect(result.routeFact.attempted.adapter).toBe('opencode-zen');
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).not.toBeNull();
    expect(sup.adapter).toBe('opencode-zen');
  });

  test('失败轮必补：attempted 与 requested 完全相同时仍补（失败即歧义，不靠比对消音）', () => {
    const result = {
      success: false,
      errorType: 'auth',
      preferredAdapter: 'api',
      actualAdapter: 'api',
      attempts: [
        {
          provider: 'api',
          adapterKey: 'api',
          success: false,
          error: '401',
          statusCode: 401,
          errorType: 'auth',
        },
      ],
    };
    result.routeFact = require(ROUTE_FACT).buildRouteFact(result, {
      env: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
    });
    const sup = buildActualResponseSupplement(result.routeFact, {});
    expect(sup).toEqual({ adapter: 'api', model: 'step-5-preview' });
  });

  test('无事实源不说话：fact 缺失 / 无实际 adapter / 畸形输入 → null（绝不猜）', () => {
    expect(buildActualResponseSupplement(null, {})).toBeNull();
    expect(buildActualResponseSupplement(undefined, {})).toBeNull();
    expect(buildActualResponseSupplement('nonsense', {})).toBeNull();
    expect(buildActualResponseSupplement(42, {})).toBeNull();
    expect(
      buildActualResponseSupplement(
        { outcome: 'ok', served: { adapter: '', model: '' }, requested: {} },
        {}
      )
    ).toBeNull();
    expect(buildActualResponseSupplement({}, {})).toBeNull();
  });

  test('门控 KHY_SELECTION_NOTICE_DUAL 关（0/false/off/no）→ null，两块都逐字节回退今日', () => {
    const result = t056FailedResult();
    for (const off of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
      expect(
        buildActualResponseSupplement(result.routeFact, { KHY_SELECTION_NOTICE_DUAL: off })
      ).toBeNull();
    }
    // 大小写/空白不敏感（CANON 归一）
    expect(
      buildActualResponseSupplement(result.routeFact, { KHY_SELECTION_NOTICE_DUAL: '  off  ' })
    ).toBeNull();
  });

  test('门控缺省 → 开；显式开（true/1/on）→ 开', () => {
    const result = t056FailedResult();
    expect(buildActualResponseSupplement(result.routeFact, {})).not.toBeNull();
    for (const on of ['true', '1', 'on', 'yes']) {
      expect(
        buildActualResponseSupplement(result.routeFact, { KHY_SELECTION_NOTICE_DUAL: on })
      ).not.toBeNull();
    }
  });

  test('成功一致 + 门控关：双重不补条件各自独立成立', () => {
    const same = okResult({
      adapter: 'api',
      model: 'step-5-preview',
      requested: { GATEWAY_PREFERRED_ADAPTER: 'api', GATEWAY_PREFERRED_MODEL: 'step-5-preview' },
    });
    expect(
      buildActualResponseSupplement(same.routeFact, { KHY_SELECTION_NOTICE_DUAL: '0' })
    ).toBeNull();
  });
});

describe('T-054 块2：picker 覆写 .env 显式告知（gatewayModelChoices）', () => {
  test('文案：含 .env 路径、通道·模型、auto 旁路后果与清空补救', () => {
    const { buildEnvOverwriteNotice } = require(LEAF);
    const text = buildEnvOverwriteNotice({
      adapter: 'api',
      model: 'step-5-preview',
      envPath: 'D:\\repo\\services\\backend\\.env',
    });
    expect(text).toContain('已将默认通道/模型写入 .env');
    expect(text).toContain('D:\\repo\\services\\backend\\.env');
    expect(text).toContain('api · step-5-preview');
    expect(text).toContain('auto 每轮自选将被旁路');
    expect(text).toContain('清空 GATEWAY_PREFERRED_ADAPTER');
    // 无模型（adapter 级默认模型）也要说人话
    const noModel = buildEnvOverwriteNotice({ adapter: 'relay', model: '', envPath: '' });
    expect(noModel).toContain('relay · 默认模型');
    expect(noModel).toContain('auto 每轮自选将被旁路');
    // 路径缺失不阻断告知（只省路径段）
    expect(buildEnvOverwriteNotice({ adapter: 'api', model: 'm', envPath: '' })).not.toContain(
      '（）'
    );
    // 无 adapter / 畸形输入 → 空串（调用方据此闭嘴）
    expect(buildEnvOverwriteNotice({ adapter: '', model: 'm', envPath: 'p' })).toBe('');
    expect(buildEnvOverwriteNotice(null)).toBe('');
    expect(buildEnvOverwriteNotice('x')).toBe('');
  });

  test('applyGatewayModelSelection：实际调 persist（= 实际发生覆写）时才播一次，文案同源', async () => {
    const leaf = require(LEAF);
    const notices = [];
    let persistCalls = 0;
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: (sel) => {
        persistCalls += 1;
        expect(sel).toEqual({ adapter: 'api', model: 'step-5-preview' });
      },
      getTokenInfoForSelection: () => ({ source: 'env', detail: 'GATEWAY_PREFERRED_MODEL' }),
      withTimeout: async () => undefined,
    });

    const { tokenInfo } = await leaf.applyGatewayModelSelection(
      { adapter: 'api', model: 'step-5-preview' },
      { onNotice: (t) => notices.push(t) }
    );
    expect(persistCalls).toBe(1);
    expect(tokenInfo).toEqual({ source: 'env', detail: 'GATEWAY_PREFERRED_MODEL' });
    expect(notices).toHaveLength(1);
    // 文案里的 .env 路径与写手用的同一个解析（gatewayEnvFile.resolveEnvPaths）
    const { canonicalPath } = require(ENV_FILE).resolveEnvPaths();
    expect(notices[0]).toContain(canonicalPath);
    expect(notices[0]).toContain('api · step-5-preview');
    expect(notices[0]).toContain('auto 每轮自选将被旁路');
    expect(notices[0]).toContain('清空 GATEWAY_PREFERRED_ADAPTER');
  });

  test('门控关 → 一条都不播（逐字节回退今日：persist 照写，只不加播报）', async () => {
    process.env.KHY_SELECTION_NOTICE_DUAL = '0';
    const leaf = require(LEAF);
    const notices = [];
    let persistCalls = 0;
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: () => {
        persistCalls += 1;
      },
      getTokenInfoForSelection: () => ({ source: 'env', detail: 'd' }),
      withTimeout: async () => undefined,
    });
    await leaf.applyGatewayModelSelection(
      { adapter: 'api', model: 'step-5-preview' },
      {
        onNotice: (t) => notices.push(t),
      }
    );
    expect(persistCalls).toBe(1); // 持久化语义不变
    expect(notices).toHaveLength(0); // 播报回退
  });

  test('auto 哨兵选择不播（写 ADAPTER=auto 不旁路 auto，本条告知不成立）', async () => {
    const leaf = require(LEAF);
    const notices = [];
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: () => {},
      getTokenInfoForSelection: () => ({ source: 'auto', detail: 'sentinel' }),
      withTimeout: async () => undefined,
    });
    await leaf.applyGatewayModelSelection(
      { adapter: 'auto', model: 'auto' },
      {
        onNotice: (t) => notices.push(t),
      }
    );
    expect(notices).toHaveLength(0);
    // mode 轴形态（{adapter:'auto', model:'auto', mode:'quality'}）同样不播
    await leaf.applyGatewayModelSelection(
      { adapter: 'auto', model: 'auto', mode: 'quality' },
      {
        onNotice: (t) => notices.push(t),
      }
    );
    expect(notices).toHaveLength(0);
  });

  test('经典 CLI 面：无 onNotice 时走 printInfo（beforeAll 已装侦听，leaf 绑定即为 spy）', async () => {
    const leaf = require(LEAF);
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: () => {},
      getTokenInfoForSelection: () => ({ source: 'env', detail: 'd' }),
      withTimeout: async () => undefined,
    });
    await leaf.applyGatewayModelSelection({ adapter: 'api', model: 'step-5-preview' });
    expect(_printInfoSpy).toHaveBeenCalledTimes(1);
    expect(String(_printInfoSpy.mock.calls[0][0])).toContain('已将默认通道/模型写入 .env');
  });

  test('Ink TUI 接管终端时闭嘴（KHY_INK_TUI_ACTIVE=1 且无 onNotice → 不打印、不抛）', async () => {
    process.env.KHY_INK_TUI_ACTIVE = '1';
    const leaf = require(LEAF);
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: () => {},
      getTokenInfoForSelection: () => ({ source: 'env', detail: 'd' }),
      withTimeout: async () => undefined,
    });
    await expect(
      leaf.applyGatewayModelSelection({ adapter: 'api', model: 'step-5-preview' })
    ).resolves.toBeTruthy();
    expect(_printInfoSpy).not.toHaveBeenCalled();
    // 仍可用 onNotice 显式路由（TUI 通知区的未来接线位）
    const notices = [];
    await leaf.applyGatewayModelSelection(
      { adapter: 'api', model: 'step-5-preview' },
      {
        onNotice: (t) => notices.push(t),
      }
    );
    expect(notices).toHaveLength(1);
  });

  test('播报绝不影响持久化语义：apply 返回值形状与 lastVerified 镜像行为不变', async () => {
    const os = require('os');
    const fs = require('fs');
    const tmp = path.join(os.tmpdir(), `khy-t054-lastverified-${process.pid}.json`);
    process.env.KHY_LAST_VERIFIED_MODEL_FILE = tmp;
    const store = require('../../src/services/gateway/lastVerifiedModelStore');
    store._resetCache();
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    const leaf = require(LEAF);
    leaf.setGatewayModelChoicesDeps({
      persistGatewayPreference: () => {},
      getTokenInfoForSelection: () => ({ source: 'env', detail: 'd' }),
      withTimeout: async () => undefined,
    });
    const out = await leaf.applyGatewayModelSelection(
      { adapter: 'api', model: 'step-5-preview' },
      { onNotice: () => {} }
    );
    expect(Object.keys(out)).toEqual(['tokenInfo']); // 返回形状未变
    expect(store.readLastVerifiedModel()).toEqual({
      adapter: 'api',
      model: 'step-5-preview',
      timestamp: expect.any(Number),
    });
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  });
});
