'use strict';

/**
 * gateway-visual-check.js — Human visual verification for the magpie-parity modules.
 *
 * Run:  node core/scripts/demo/gateway-visual-check.js
 * Read-only, no network, no writes. Prints before/after for each capability so a
 * human can confirm behavior in the terminal without building the desktop app.
 */

const path = require('path');
const GW = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend', 'src', 'services', 'gateway');

const line = (c = '─') => console.log(c.repeat(72));
const head = (n, t) => { line('═'); console.log(` ${n}  ${t}`); line('═'); };
const show = (label, v) => console.log(`  ${label}:`, typeof v === 'string' ? v : JSON.stringify(v));

function main() {
  // 1. Privacy masking — the most visual: secret in, placeholder out, restore.
  head('1', '隐私脱敏 privacyMasking');
  const pm = require(path.join(GW, 'privacyMasking'));
  const masker = pm.createMasker();
  const raw = 'key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ contact foo@bar.com card 4111111111111111';
  const masked = masker.mask(raw);
  show('原文', raw);
  show('脱敏后', masked.text);
  show('还原', masker.unmask(masked.text));

  // 2. Routing groups + affinity.
  head('2', '路由组 + 对话亲和 routingGroups');
  const rg = require(path.join(GW, 'routingGroups'));
  const group = rg.createRoutingGroup({
    mode: 'order', affinityTtlMs: 60000,
    members: [
      { id: 'a', provider: 'claude', model: 'claude-opus', quotaLeft: 1 },
      { id: 'b', provider: 'openai', model: 'gpt-4o', quotaLeft: 1 },
    ],
  });
  const aff = new Map();
  const r1 = rg.pickMember(group, { conversationId: 'c1', now: 1000 }, aff);
  const r2 = rg.pickMember(group, { conversationId: 'c1', now: 2000 }, aff);
  show('首次选', r1.member.id + ' (affinity=' + r1.affinity + ')');
  show('同会话再选', r2.member.id + ' (affinity=' + r2.affinity + ')');

  // 3. Intent routing.
  head('3', '意图路由 intentRouting');
  const ir = require(path.join(GW, 'intentRouting'));
  const router = ir.createIntentRouter({
    rules: [{ test: /test|spec/i, label: 'test' }],
    mapping: { test: 'strong-model', code: 'code-model', chat: 'cheap-model' },
    defaultTarget: 'cheap-model',
  });
  for (const q of ['write unit tests for auth', 'refactor this function', 'hello']) {
    const r = router.route(q);
    console.log(`  "${q}"  ->  ${r.label} => ${r.target}`);
  }

  // 4. Account pool failover.
  head('4', '订阅池故障转移 accountPool');
  const ap = require(path.join(GW, 'accountPool'));
  const pool = ap.createAccountPool({ accounts: [
    { id: 'acc-1', provider: 'claude', quotaLeft: 1 },
    { id: 'acc-2', provider: 'claude', quotaLeft: 1 },
  ]});
  const first = pool.acquire('claude');
  const next = pool.failover('claude', first.id);
  show('首个账号', first.id);
  show('额度耗尽后切换', next && next.id);

  // 5. Usage / quota / OTLP.
  head('5', '用量配额 usageQuota');
  const uq = require(path.join(GW, 'usageQuota'));
  const tracker = uq.createUsageTracker();
  tracker.setQuota('acc-1', { limit: 100, windowMs: 3600000, resetAt: Date.now() + 3600000 });
  tracker.recordUsage({ accountId: 'acc-1', provider: 'claude', model: 'opus', tokens: 30, cost: 0.5 });
  show('配额检查', tracker.checkQuota('acc-1'));
  show('OTLP 指标名', tracker.toOtlpMetrics().resourceMetrics[0].scopeMetrics[0].metrics[0].name);

  // 6. Session carryover.
  head('6', '跨 agent 会话续接 sessionCarryover');
  const sc = require(path.join(GW, 'sessionCarryover'));
  const packet = sc.createCarryoverPacket({
    agentId: 'claude-code', title: 'Fix login',
    turns: [{ role: 'user', content: 'login fails on refresh' }, { role: 'assistant', content: 'found race in auth.js' }],
    toolTrace: [{ name: 'read', filePath: 'src/auth.js' }],
  });
  console.log(sc.renderCarryoverPrompt(packet).split('\n').map(l => '  ' + l).join('\n'));

  // 7. Fast tools batch edit all-or-nothing.
  head('7', '批量编辑事务性 fastTools.applyEdits');
  const ft = require(path.join(GW, 'fastTools'));
  const files = { 'a.js': 'const x = 1;' };
  const ok = ft.applyEdits(files, [{ file: 'a.js', find: '1', replace: '2' }]);
  const bad = ft.applyEdits(files, [{ file: 'a.js', find: 'MISSING', replace: '3' }]);
  show('可应用', ok.ok + ' -> ' + ok.files['a.js']);
  show('有未命中', bad.ok + ' (原文件不变: ' + bad.files['a.js'] + ')');

  // 8. Memory discipline.
  head('8', '记忆三纪律 memoryDiscipline');
  const md = require(path.join(GW, 'memoryDiscipline'));
  const last = { m1: md.hashContent('original') };
  show('未改动是用户的?', md.isUserOwned('m1', 'original', last));
  show('手改后是用户的?', md.isUserOwned('m1', 'user edit', last));
  show('读坏 fail-closed', md.readOrUnknown(() => { throw new Error('corrupt meta'); }).ok);

  // 9. MCP router.
  head('9', 'MCP 单入口 mcpRouter');
  const mr = require(path.join(GW, 'mcpRouter'));
  const mcp = mr.createMcpRouter();
  mcp.register('search', { web_search: async () => ['result'] });
  mcp.register('fs', { read_file: async () => 'data' });
  show('工具清单', mcp.listTools().map(t => t.tool + '@' + t.server));

  // 10. Atomic config rewrite.
  head('10', '原子配置重写 atomicConfig');
  const ac = require(path.join(GW, 'atomicConfig'));
  const cfg = '# user comment\nmodel = "old"\nother = "keep"\n';
  console.log('  原文:\n' + cfg.split('\n').map(l => '    ' + l).join('\n'));
  console.log('  改后:\n' + ac.applyEdit(cfg, 'model', 'new-model').split('\n').map(l => '    ' + l).join('\n'));

  // 11. Protocol translation.
  head('11', '协议互转 protocolTranslator');
  const pt = require(path.join(GW, 'protocolTranslator'));
  const out = pt.translateRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'openai', 'anthropic');
  show('OpenAI->Anthropic messages', out.messages);

  // 12. Subscription bridge + artifacts + tui + others exist.
  head('12', '其余模块加载检查');
  for (const m of ['subscriptionBridge', 'artifacts', 'tuiDriving', 'libraryFormats', 'libraryWriter', 'pluginMiddleware', 'remoteSync', 'agentUpdater', 'webSearchOrchestrator', 'usageQuota']) {
    try { require(path.join(GW, m)); console.log('  ✅ ' + m); }
    catch (e) { console.log('  ❌ ' + m + ': ' + e.message); }
  }

  // 13. Live insights event store (the data behind a future diagnostics panel).
  head('13', '可观测事件流 gatewayInsights');
  const gi = require(path.join(GW, 'gatewayInsights'));
  const insights = gi.createInsightsStore();
  insights.recordDecision({ conversationId: 'c1', chosen: 'acc-2', affinity: true, mode: 'order', candidates: ['acc-1', 'acc-2'] });
  insights.recordMasking({ count: 2, kinds: { API_KEY: 1, EMAIL: 1 } });
  insights.recordQuota({ accountId: 'acc-2', allowed: true, remaining: 70, limit: 100 });
  const snap = insights.snapshot();
  console.log('  事件数:', snap.count, '| 脱敏累计:', JSON.stringify(snap.maskingTotals));
  for (const e of snap.events) console.log('   -', e.type, JSON.stringify({ ...e, seq: undefined, ts: undefined, type: undefined }));

  line('═');
  console.log(' 视觉验证完成：以上为各模块真实输入/输出。自动化断言见 core/runtime/node/backend/tests/*.test.js');
  line('═');
}

main();
