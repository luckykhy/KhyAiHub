'use strict';

/**
 * Regression: the MCP vision call site must bind to the module that actually exports
 * `callTool`. It previously required `src/cli/handlers/mcp`, whose export surface is
 * only `handleMcp`, so every `analyze_image` call threw
 * `TypeError: mcp.callTool is not a function` and the inner catch repackaged that as
 * an upstream "识图失败" line — a permanently dead feature dressed as a model error.
 *
 * Honest scope: this locks the *binding*, which is the defect. End-to-end recognition
 * additionally needs a connected MCP server (see `_resolveClient` →
 * `MCP server "…" not found` when nothing connected it); that receipt is out of reach
 * on a box without gateway credentials and is recorded as unclosed in
 * [DESIGN-LAY-008] §12.6.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, 'aiGatewayGenerateMethod.js');
const VISION_FN = '_callMcpVisionTool';

test(`${VISION_FN} does not require the CLI mcp handler`, () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.ok(!src.includes("require('../../../../../../../terminal/src/cli/handlers/mcp')"),
    'vision path must not bind to a CLI handler (export surface is handleMcp only)');
  assert.ok(!src.includes('require("../../../../../../../terminal/src/cli/handlers/mcp")'),
    'vision path must not bind to a CLI handler (double-quote form)');
});

test('the bound target really provides callTool(serverName, toolName, args)', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  const m = src.match(new RegExp(`require\\('(\\.\\./[^']*mcp[^']*)'\\)`));
  assert.ok(m, 'expected a relative require of an mcp module near the vision call site');
  const target = path.join(__dirname, m[1] + '.js');
  const targetDir = path.join(__dirname, m[1], 'index.js');
  assert.ok(fs.existsSync(target) || fs.existsSync(targetDir),
    `resolved require target must exist on disk: ${m[1]}`);

  const mcp = require(path.join(__dirname, m[1]));
  assert.equal(typeof mcp.callTool, 'function', 'callTool must be a function');
  assert.ok(mcp.callTool.length <= 3 && mcp.callTool.length >= 2,
    'callTool must accept (serverName, toolName, args?) like the call site passes');
});

// ── auto 现场定档 + 请求级 routeMode 的 generate 级冒烟 ──────────────────────────
// 方言沿用 tests/gateway/routeJoinE2E.test.js：真 generate() + 记录型适配器 + 观测账本
// 重定向到临时文件（绝不写真账本）。数据家先于 require 钉住（批43 契约，同该文件头注）。
const { describe, test: nodeTest, before, after } = require('node:test');
const os = require('node:os');
const h = require('../../../tests/gateway/_ocrGatewayHarness');
const gw = require('./aiGateway');

const TMP_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-smoke-data-'));
process.env.KHY_DATA_HOME = TMP_DATA_DIR;
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA_DIR, 'project');

const LEDGER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tier-smoke-ledger-'));
const LEDGER = path.join(LEDGER_DIR, 'auto-route.jsonl');
fs.writeFileSync(LEDGER, '', 'utf8');

const env = h.envSandbox([
  'KHY_AUTO_MODEL_OBSERVE_FILE',
  'KHY_AUTO_MODEL_OBSERVE',
  'KHY_AUTO_MODEL_HEALTH_AWARE',
  'KHY_ROUTING_MODES',
  'KHY_ROUTING_MODES_JSON',
  'KHY_ROUTING_MODES_FILE',
  'KHY_ROUTE_DEMAND',
  'KHY_ROUTE_APPLY',
  'KHY_ROUTE_APPLY_STAGE',
  'GATEWAY_ROUTING_MODE',
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_MODEL',
  'KHY_MODEL_TIER_MAP',
  'KHY_CAPABILITY_TIER',
  'KHY_TOOL_CAP_PROBE',
]);

let rec;

function install() {
  rec = h.makeRecordingAdapter({ content: '现场定档已作答' });
  h.wireSingle(rec, { key: 'pool', activeModel: 'zzz-sonnet-4' });
  // zzz-sonnet-4 → STRONG_RE → T1（落经济档 band T2–T1 内）；zzz-mini → WEAK_RE → T3（带外）。
  gw.listModels = async () => [{ model: 'zzz-sonnet-4' }, { model: 'zzz-mini' }];
}

function readSelectRows() {
  return fs
    .readFileSync(LEDGER, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.ev === 'select');
}

function statusTexts(chunks) {
  return chunks.filter((c) => c && c.type === 'status').map((c) => c.text);
}

describe('auto 现场定档 + 请求级 routeMode（真 generate()）', () => {
  before(() => {
    env.save();
    env.set({
      KHY_AUTO_MODEL_OBSERVE_FILE: LEDGER,
      KHY_AUTO_MODEL_OBSERVE: '1',
      KHY_AUTO_MODEL_HEALTH_AWARE: '1',
      // P0 路由票据：测试里关掉落盘，避免把 TIER-SMOKE 样本写进真实数据家。
      KHY_ROUTE_DECISION_OBSERVE: '0',
      KHY_ROUTING_MODES: '1',
      GATEWAY_ROUTING_MODE: 'auto',
      GATEWAY_PREFERRED_ADAPTER: 'auto',
      KHY_TOOL_CAP_PROBE: 'off',
    });
    install();
  });

  after(() => env.restore());

  nodeTest('琐碎请求：auto 现场定档到经济档，样本与状态行都记现场档', async () => {
    const chunks = [];
    await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
      adapter: 'auto',
      model: 'auto',
      sessionId: 'TIER-SMOKE',
      onChunk: (c) => chunks.push(c),
    });

    const selects = readSelectRows();
    assert.ok(selects.length >= 1, '观测账本应有 select 行');
    const s = selects[selects.length - 1];
    assert.equal(s.mode, 'economy', `select 行必须记现场档（非 auto）：${JSON.stringify(s).slice(0, 200)}`);
    assert.equal(s.demand && s.demand.tier, 'T3');
    assert.equal(s.strongTarget, 0.1, 'strongTarget 必须随现场档（经济 0.1），不是 auto 的 null');
    assert.equal(s.demand && s.demand.reasons && s.demand.reasons[0], 'demand=0→T3→economy',
      '现场定档理由必须前置进样本 demand.reasons');
  });

  nodeTest('琐碎请求的观测状态行文案逐字节（现场档 label + 定带 + winner）', async () => {
    const chunks = [];
    await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
      adapter: 'auto',
      model: 'auto',
      sessionId: 'TIER-SMOKE',
      onChunk: (c) => chunks.push(c),
    });
    const observeLine = statusTexts(chunks).find((t) => t.startsWith('路由(按档名'));
    assert.ok(observeLine, `应有一条模式轴观测状态行，实际 status=${JSON.stringify(statusTexts(chunks))}`);
    assert.equal(
      observeLine,
      '路由(按档名 经济 定带 T2–T1，本阶段只观测未改道): pool/zzz-sonnet-4 (T1)｜成本项未参与(价表可用 0/2)'
    );
  });

  nodeTest('请求级 routeMode=extreme：want 覆盖 env 档名，pickTier 让位（used≠auto）', async () => {
    const chunks = [];
    await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
      adapter: 'auto',
      model: 'auto',
      sessionId: 'TIER-SMOKE',
      routeMode: ' EXTREME ',
      onChunk: (c) => chunks.push(c),
    });
    const selects = readSelectRows();
    const s = selects[selects.length - 1];
    assert.equal(s.mode, 'extreme', '请求级 routeMode 必须覆盖 env 档名（归一后对卡命中）');
    assert.equal(s.strongTarget, 1.0);
  });

  nodeTest('请求级 routeMode 拼错：不静默剥值，走 unrecognized 点名并按默认档+现场定档', async () => {
    const chunks = [];
    await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
      adapter: 'auto',
      model: 'auto',
      sessionId: 'TIER-SMOKE',
      routeMode: 'bogus-mode',
      onChunk: (c) => chunks.push(c),
    });
    assert.ok(
      statusTexts(chunks).includes(
        '路由档名未识别: "bogus-mode"｜不降档，按默认档 auto 跑（可用档名: auto/extreme/perf/economy）'
      ),
      `unrecognized 点名行必须逐字节出现，实际 status=${JSON.stringify(statusTexts(chunks))}`
    );
    const s = readSelectRows().slice(-1)[0];
    assert.equal(s.mode, 'economy', '未识别档按默认档 auto 走，auto 仍参与现场定档');
  });

  nodeTest('KHY_ROUTE_DEMAND 显式关：现场定档整体缺席，样本回 auto 全域带', async () => {
    env.set({ KHY_ROUTE_DEMAND: '0' });
    try {
      await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
        adapter: 'auto',
        model: 'auto',
        sessionId: 'TIER-SMOKE',
      });
      const s = readSelectRows().slice(-1)[0];
      assert.equal(s.mode, 'auto', '总闸关 → 保持 auto 全域带');
      assert.equal(s.strongTarget, null);
    } finally {
      env.set({ KHY_ROUTE_DEMAND: undefined });
    }
  });

  nodeTest('备选设计 B 闭合：requestId 键控 side-channel 的档名能到达 want', async () => {
    // daemon 段（set 于 chat 调用前 / clear 于 finally）由 routeModeChannel.test.js 逐条
    // 断言；这里证明 generate 读取点真的按 options.requestId 查通道——两段合起来端到端闭合。
    const routeModeChannel = require('./routeModeChannel');
    const requestId = 'a'.repeat(32);
    routeModeChannel.set(requestId, { routeMode: ' Extreme ' });
    try {
      await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
        adapter: 'auto',
        model: 'auto',
        sessionId: 'TIER-SMOKE',
        requestId,
      });
      const s = readSelectRows().slice(-1)[0];
      assert.equal(s.mode, 'extreme', 'generate 必须经 requestId 查到 side-channel 的档名');
      assert.equal(routeModeChannel.peek(requestId), 'extreme', 'peek 非破坏读：键留给 run() 的 finally clear（同一 requestId 多趟 generate 共用）');
    } finally {
      routeModeChannel.clear(requestId);
    }
  });

  nodeTest('复审回归钉：同一 requestId 多趟 generate（chat 重试/续写形态）档位必须一致', async () => {
    // chat() 在 strict 失败重试（aiChatCore.js:3514）与自动续写（:3978，KHY_EMPTY_AUTO_CONTINUE
    // 默认开）下用同一 chatOpts.requestId 连跑多趟 generate，daemon 一次 run() 包全部趟——
    // 破坏性 take 会让第二趟起查不到键、静默回退 env 默认档，同一轮样本档位不一致；
    // KHY_ROUTE_APPLY 升 S3 后重试/续写趟会真的丢用户所选档。
    const routeModeChannel = require('./routeModeChannel');
    const requestId = 'c'.repeat(32);
    routeModeChannel.set(requestId, { routeMode: ' extreme ' });
    try {
      await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
        adapter: 'auto',
        model: 'auto',
        sessionId: 'TIER-SMOKE',
        requestId,
      });
      await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
        adapter: 'auto',
        model: 'auto',
        sessionId: 'TIER-SMOKE',
        requestId,
      });
      const rows = readSelectRows().slice(-2);
      assert.equal(rows[0].mode, 'extreme', 'pass1 档位');
      assert.equal(rows[1].mode, 'extreme', `pass2 必须与 pass1 同档，实际 ${rows[1].mode}`);
    } finally {
      routeModeChannel.clear(requestId);
    }
  });

  nodeTest('复审回归钉：干净 env + side-channel 显式选档，观测状态行不得被门控关死', async () => {
    // 档位下拉（唯一走 side-channel 的入口）在默认 env 下的唯一可见出口是观测状态行；
    // 门控 explicitlyExpressed 只认 options.routeMode——若 take 出的档名不并回 options，
    // 这条行永远发不出。选 economy（band T2–T1 含池内 zzz-sonnet-4）：extreme 的 T0–T0
    // 带会清空本池，winner=null 时无论门控开不开都无行，钉不住这个缺口。
    env.set({ GATEWAY_ROUTING_MODE: undefined, KHY_ROUTE_DEMAND: undefined });
    const routeModeChannel = require('./routeModeChannel');
    const requestId = 'b'.repeat(32);
    routeModeChannel.set(requestId, { routeMode: ' economy ' });
    try {
      const chunks = [];
      await gw.generate(`你好 ${process.pid}-${Date.now()}`, {
        adapter: 'auto',
        model: 'auto',
        sessionId: 'TIER-SMOKE',
        requestId,
        onChunk: (c) => chunks.push(c),
      });
      const observeLine = statusTexts(chunks).find((t) => t.startsWith('路由(按档名'));
      assert.ok(
        observeLine,
        `干净 env 下侧载显式选档仍必须发观测状态行，实际 status=${JSON.stringify(statusTexts(chunks))}`
      );
      assert.ok(
        observeLine.startsWith('路由(按档名 经济 定带 T2–T1，本阶段只观测未改道): pool/zzz-sonnet-4 (T1)'),
        observeLine
      );
    } finally {
      routeModeChannel.clear(requestId);
      env.set({ GATEWAY_ROUTING_MODE: 'auto' });
    }
  });
});

