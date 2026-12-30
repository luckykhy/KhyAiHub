const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cli = require('../../../../../terminal/src/cli/insightsCli');
const gi = require('../src/services/gateway/gatewayInsights');

test('buildUrl joins route and query', () => {
  assert.equal(cli.buildUrl('http://127.0.0.1:9100/'), 'http://127.0.0.1:9100/api/ai-gateway-admin/insights');
  const u = cli.buildUrl('http://127.0.0.1:9100', { type: 'routing' });
  assert.match(u, /\/insights\?type=routing$/);
});

test('buildUrl empty without base (no hardcoded host)', () => {
  assert.equal(cli.buildUrl(''), '');
});

test('buildHeaders uses token arg then env', () => {
  assert.equal(cli.buildHeaders('tok').Authorization, 'Bearer tok');
  process.env.KHY_ADMIN_TOKEN = 'envtok';
  assert.equal(cli.buildHeaders().Authorization, 'Bearer envtok');
  delete process.env.KHY_ADMIN_TOKEN;
});

test('formatSnapshot renders event kinds', () => {
  const snap = {
    count: 3, cap: 500, maskingTotals: { API_KEY: 1 },
    events: [
      { ts: 0, type: 'routing', chosen: 'a1', affinity: true, mode: 'order', candidates: ['a1', 'a2'] },
      { ts: 0, type: 'masking', count: 1, kinds: { API_KEY: 1 } },
      { ts: 0, type: 'quota', accountId: 'a1', allowed: true, remaining: 7, limit: 10 },
    ],
  };
  const out = cli.formatSnapshot(snap);
  assert.match(out, /chosen=a1/);
  assert.match(out, /affinity=true/);
  assert.match(out, /masking.*API_KEY/);
  assert.match(out, /account=a1/);
  assert.match(out, /API_KEY=1/);
});

test('formatSnapshot empty state hints gate', () => {
  assert.match(cli.formatSnapshot({ events: [] }), /KHY_GATEWAY_ROUTING/);
});

test('shared insights singleton records and snapshots (route data source)', () => {
  gi.insights.reset();
  gi.insights.recordDecision({ chosen: 'acc-x', affinity: false, mode: 'smart' });
  const snap = gi.insights.snapshot();
  assert.equal(snap.count, 1);
  assert.equal(snap.events[0].chosen, 'acc-x');
});

test('admin route wires GET /insights to shared snapshot', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'aiGatewayAdmin.js'), 'utf8');
  assert.match(src, /router\.get\('\/insights'/);
  assert.match(src, /gatewayInsights/);
  assert.match(src, /insights\.snapshot/);
  // read-only: no post/put/delete on /insights
  assert.doesNotMatch(src, /router\.(post|put|delete)\('\/insights'/);
});

test('generate wiring records to shared insights behind gate', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'gateway', 'aiGatewayGenerateMethod.js'), 'utf8');
  assert.match(src, /_insightsMod\.insights/);
  assert.match(src, /recordDecision/);
});

test('router registers gw-insights CLI case without hijacking existing insights', () => {
  const routerSrc = fs.readFileSync(path.join(__dirname, '../../../../../terminal/src/cli/router.js'), 'utf8');
  assert.match(routerSrc, /case 'gw-insights'/);
  assert.match(routerSrc, /insightsCli\.fetchInsights/);
  // the gateway viewer must NOT shadow the pre-existing session-insights command
  assert.doesNotMatch(routerSrc, /case 'insights':/);
  const aliasSrc = fs.readFileSync(path.join(__dirname, '../../../../../terminal/src/cli/aliases.js'), 'utf8');
  assert.match(aliasSrc, /'?gw-events'?:\s*\{\s*command:\s*'gw-insights'/);
  assert.match(aliasSrc, /'?事件流'?:\s*\{\s*command:\s*'gw-insights'/);
});

test('existing insights handler gains non-breaking gateway subcommand', () => {
  const hSrc = fs.readFileSync(path.join(__dirname, '../../../../../terminal/src/cli/handlers/insights.js'), 'utf8');
  // gateway branch exists and dispatches to the HTTP client
  assert.match(hSrc, /sub === 'gateway'/);
  assert.match(hSrc, /_handleGateway/);
  assert.match(hSrc, /require\('\.\.\/insightsCli'\)/);
  assert.match(hSrc, /\.fetchInsights\(/);
  // pre-existing session-insights behavior preserved
  assert.match(hSrc, /function _handleReport/);
  assert.match(hSrc, /sub === 'list'/);
  assert.match(hSrc, /sub === 'on'/);
  assert.match(hSrc, /sub === 'off'/);
});

test('insights gateway subcommand fails soft without base URL', async () => {
  delete process.env.KHY_GATEWAY_BASE_URL;
  const { handleInsights } = require('../../../../../terminal/src/cli/handlers/insights');
  // must resolve (not throw) to a non-zero code, and NOT fall through to session report.
  const code = await handleInsights('gateway', ['--json'], { json: true });
  assert.equal(code, 1);
});
