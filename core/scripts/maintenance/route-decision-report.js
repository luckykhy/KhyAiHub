#!/usr/bin/env node
'use strict';

/**
 * route-decision-report.js — 读 route-decision.jsonl 并打印 P0 指标。
 *
 * 用法：
 *   node core/scripts/maintenance/route-decision-report.js
 *   node core/scripts/maintenance/route-decision-report.js --json
 *   KHY_ROUTE_DECISION_FILE=<path> node core/scripts/maintenance/route-decision-report.js --json
 *
 * 这是 PROCESS-008 的 samples.source 执行器：`--json` 的 counts.decisions
 * 就是 route-ticket-observer 的可复算样本量。零写盘、只读。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const report = require(path.join(
  ROOT,
  'core/runtime/node/backend/src/services/gateway/routeDecisionReport'
));
const store = require(path.join(
  ROOT,
  'core/runtime/node/backend/src/services/gateway/routeDecisionStore'
));

function readRows() {
  try {
    const file = store._resolveFile(process.env);
    if (!file || !fs.existsSync(file)) {
      return [];
    }
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function main() {
  const rows = readRows();
  const summary = report.summarize(rows);
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return;
  }
  const c = summary.counts || {};
  const f = summary.firstVsLater || {};
  const d = summary.display || {};
  const l = summary.legacy || {};
  const cd = summary.cooldown || {};
  const cs = summary.cooldownScope || {};
  const rr = summary.rerank || {};
  const st = summary.sticky || {};
  const qu = summary.quality || {};
  const au = summary.audit || {};
  const oc = summary.outcome || {};
  process.stdout.write('route-decision report\n');
  process.stdout.write(`  samples: decision=${c.decisions || 0} outcome=${c.outcomes || 0} rerank=${c.reranks || 0}\n`);
  process.stdout.write(`  pool: ${JSON.stringify(summary.pool || {})}\n`);
  process.stdout.write(
    `  firstVsLater: sessions=${f.sessions || 0} compared=${f.compared || 0} changes=${f.changes || 0} rate=${f.changeRate == null ? 'n/a' : f.changeRate}\n`
  );
  process.stdout.write(
    `  display: available=${d.available || 0} mismatches=${d.mismatches || 0} rate=${d.mismatchRate == null ? 'n/a' : d.mismatchRate}\n`
  );
  process.stdout.write(
    `  legacy: available=${l.available || 0} divergences=${l.mismatches || 0} rate=${l.mismatchRate == null ? 'n/a' : l.mismatchRate}\n`
  );
  process.stdout.write(
    `  cooldown: decisions=${cd.decisionsWithCooldown || 0}/${cd.decisions || 0} rate=${cd.rate == null ? 'n/a' : cd.rate}\n`
  );
  process.stdout.write(
    `  cooldownScope: events=${cs.events || 0} observe=${cs.observe || 0} bypass=${cs.bypass || 0} adapters=${JSON.stringify(cs.adapters || {})}\n`
  );
  process.stdout.write(
    `  rerank: events=${rr.events || 0} affected=${rr.decisionsAffected || 0}/${rr.decisions || 0} rate=${rr.rate == null ? 'n/a' : rr.rate}\n`
  );
  process.stdout.write(
    `  sticky: available=${st.available || 0} holds=${st.holds || 0} switches=${st.switches || 0} wouldDiffer=${st.wouldDiffer || 0} rate=${st.switchRate == null ? 'n/a' : st.switchRate}\n`
  );
  process.stdout.write(
    `  quality: available=${qu.available || 0} differs=${qu.differs || 0} rate=${qu.differRate == null ? 'n/a' : qu.differRate} allowed=${JSON.stringify(qu.allowed || {})}\n`
  );
  process.stdout.write(
    `  audit: tickets=${au.tickets || 0} duplicates=${au.duplicates || 0} missingOutcome=${au.missingOutcome || 0} coverage=${au.coverageRate == null ? 'n/a' : au.coverageRate} unstableHashes=${au.unstableHashes || 0}\n`
  );
  process.stdout.write(
    `  outcome: joined=${oc.joined || 0} ok=${oc.ok || 0} failed=${oc.failed || 0} actualMismatch=${oc.actualMismatch || 0} rate=${oc.actualMismatchRate == null ? 'n/a' : oc.actualMismatchRate}\n`
  );
}

main();
