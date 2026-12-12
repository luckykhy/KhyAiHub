'use strict';

/**
 * testCiStrategy.js — Test CI concurrency/cache strategy (magpie test.yml parity).
 *
 * Pure decision helpers mirrored by pr-gate.yml:
 *  - main/master runs are never cancelled (a release waits for a green run).
 *  - PR runs cancel the previous run for the same PR.
 *  - Cache keys are sharded per job/part.
 */

function concurrencyGroup(ref, prNumber) {
  if (typeof prNumber === 'number' && prNumber > 0) return 'pr-gate-pr-' + prNumber;
  return 'pr-gate-' + String(ref || 'main');
}

function cancelInProgress(ref, prNumber) {
  // main/master: never cancel (release needs a green run to wait for).
  if (ref === 'refs/heads/main' || ref === 'refs/heads/master') return false;
  return true;
}

function cacheKeyFor(part, lockfileHash) {
  const p = part || 'whole';
  const h = lockfileHash || 'nolock';
  return 'pnpm-' + p + '-' + h;
}

function shardJobs(jobNames, shardCount) {
  const names = Array.isArray(jobNames) ? jobNames : [];
  const n = Math.max(1, shardCount || 1);
  const shards = Array.from({ length: n }, () => []);
  names.forEach((name, i) => shards[i % n].push(name));
  return shards;
}

module.exports = { concurrencyGroup, cancelInProgress, cacheKeyFor, shardJobs };
