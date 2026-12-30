'use strict';

/**
 * insightsCli.js — `khy insights` viewer for the live gateway event stream.
 *
 * The gateway records routing/masking/quota events in the SERVER process memory
 * (gatewayInsights shared singleton). A separate CLI process cannot read that
 * memory, so this client fetches the read-only admin route:
 *
 *   GET ${KHY_GATEWAY_BASE_URL}/api/ai-gateway-admin/insights
 *
 * Configuration (no hardcoded host/port/token, RUNTIME-001):
 *   KHY_GATEWAY_BASE_URL   e.g. http://127.0.0.1:<port>
 *   KHY_ADMIN_TOKEN        admin/bearer token (falls back to PROXY_AUTH_TOKEN)
 *
 * Pure helpers (buildUrl/buildHeaders/formatSnapshot) are unit tested; main()
 * performs the fetch and is only invoked when run directly.
 */

const ROUTE = '/api/ai-gateway-admin/insights';

function buildUrl(baseUrl, query) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return '';
  const qs = new URLSearchParams();
  if (query && query.type) qs.set('type', query.type);
  if (query && query.since != null) qs.set('since', String(query.since));
  const q = qs.toString();
  return base + ROUTE + (q ? '?' + q : '');
}

function buildHeaders(token) {
  const t = token || process.env.KHY_ADMIN_TOKEN || process.env.PROXY_AUTH_TOKEN || '';
  const h = { Accept: 'application/json' };
  if (t) h.Authorization = 'Bearer ' + t;
  return h;
}

function formatSnapshot(snap) {
  const s = snap || {};
  const lines = [];
  lines.push('Gateway insights — events: ' + (s.count || 0) + ' (cap ' + (s.cap || 0) + ')');
  const totals = s.maskingTotals || {};
  const totalKinds = Object.keys(totals);
  if (totalKinds.length) {
    lines.push('Masking totals: ' + totalKinds.map(k => k + '=' + totals[k]).join(', '));
  }
  const events = Array.isArray(s.events) ? s.events : [];
  for (const e of events) {
    const when = e.ts ? new Date(e.ts).toISOString() : '';
    if (e.type === 'routing') {
      lines.push(`  ${when} routing  chosen=${e.chosen} affinity=${e.affinity} mode=${e.mode || ''} candidates=[${(e.candidates || []).join(',')}]`);
    } else if (e.type === 'masking') {
      lines.push(`  ${when} masking  count=${e.count} kinds=${JSON.stringify(e.kinds || {})}`);
    } else if (e.type === 'quota') {
      lines.push(`  ${when} quota    account=${e.accountId} allowed=${e.allowed} remaining=${e.remaining}/${e.limit}`);
    } else {
      lines.push(`  ${when} ${e.type || 'event'}`);
    }
  }
  if (!events.length) lines.push('  (no events yet — enable KHY_GATEWAY_ROUTING=1 and send a request)');
  return lines.join('\n');
}

async function fetchInsights(options) {
  const opts = options || {};
  const baseUrl = opts.baseUrl || process.env.KHY_GATEWAY_BASE_URL || '';
  if (!baseUrl) {
    return { ok: false, error: 'KHY_GATEWAY_BASE_URL is not set; point it at the running gateway base URL.' };
  }
  const url = buildUrl(baseUrl, opts.query);
  const res = await fetch(url, { headers: buildHeaders(opts.token) });
  if (!res.ok) {
    return { ok: false, error: 'HTTP ' + res.status + ' from ' + ROUTE + ' (check admin token / gateway running)' };
  }
  const body = await res.json();
  // apiResponse.success envelope: { success, data } or the raw snapshot.
  const snap = body && Object.prototype.hasOwnProperty.call(body, 'data') ? body.data : body;
  return { ok: true, snapshot: snap };
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const typeIdx = args.indexOf('--type');
  const query = {};
  if (typeIdx >= 0 && args[typeIdx + 1]) query.type = args[typeIdx + 1];
  const r = await fetchInsights({ query });
  if (!r.ok) {
    console.error(r.error);
    process.exitCode = 1;
    return;
  }
  if (asJson) console.log(JSON.stringify(r.snapshot, null, 2));
  else console.log(formatSnapshot(r.snapshot));
}

if (require.main === module) {
  main().catch(err => { console.error(String(err && err.message ? err.message : err)); process.exitCode = 1; });
}

module.exports = { ROUTE, buildUrl, buildHeaders, formatSnapshot, fetchInsights };
