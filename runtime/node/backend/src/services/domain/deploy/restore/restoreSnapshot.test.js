'use strict';

// 契约测试：restoreSnapshot.js 的公开导出面。
// 导出面（键集合、各导出类型、冻结状态）变化即红；不代行行为审计。
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('restoreSnapshot：可加载且导出面稳定', () => {
  const mod = require('./restoreSnapshot');
  assert.notEqual(mod, undefined);
  assert.deepEqual(Object.keys(mod).sort(), ["BACKEND_ROOT","_extractTarGz","_findSnapshotSourceDir","_listTarGzEntries","_readSourceReleaseSecret","_resolveRestoreSecrets","_restoreArchiveCheckEnabled","_restoreFromSnapshot","_restoreHostPlatform","_restorePathPortabilityEnabled","_restorePreflightEnabled","_restoreProvenanceEnabled","_restoreVerifyEnabled","_snapshotDirHasFiles","handleRestore"]);
  assert.equal(typeof mod["BACKEND_ROOT"], 'string');
  assert.equal(typeof mod["_extractTarGz"], 'function');
  assert.equal(mod["_extractTarGz"].length, 2);
  assert.equal(typeof mod["_findSnapshotSourceDir"], 'function');
  assert.equal(mod["_findSnapshotSourceDir"].length, 0);
  assert.equal(typeof mod["_listTarGzEntries"], 'function');
  assert.equal(mod["_listTarGzEntries"].length, 1);
  assert.equal(typeof mod["_readSourceReleaseSecret"], 'function');
  assert.equal(mod["_readSourceReleaseSecret"].length, 0);
  assert.equal(typeof mod["_resolveRestoreSecrets"], 'function');
  assert.equal(mod["_resolveRestoreSecrets"].length, 0);
  assert.equal(typeof mod["_restoreArchiveCheckEnabled"], 'function');
  assert.equal(mod["_restoreArchiveCheckEnabled"].length, 0);
  assert.equal(typeof mod["_restoreFromSnapshot"], 'function');
  assert.equal(mod["_restoreFromSnapshot"].length, 1);
  assert.equal(typeof mod["_restoreHostPlatform"], 'function');
  assert.equal(mod["_restoreHostPlatform"].length, 0);
  assert.equal(typeof mod["_restorePathPortabilityEnabled"], 'function');
  assert.equal(mod["_restorePathPortabilityEnabled"].length, 0);
  assert.equal(typeof mod["_restorePreflightEnabled"], 'function');
  assert.equal(mod["_restorePreflightEnabled"].length, 0);
  assert.equal(typeof mod["_restoreProvenanceEnabled"], 'function');
  assert.equal(mod["_restoreProvenanceEnabled"].length, 0);
  assert.equal(typeof mod["_restoreVerifyEnabled"], 'function');
  assert.equal(mod["_restoreVerifyEnabled"].length, 0);
  assert.equal(typeof mod["_snapshotDirHasFiles"], 'function');
  assert.equal(mod["_snapshotDirHasFiles"].length, 1);
  assert.equal(typeof mod["handleRestore"], 'function');
  assert.equal(mod["handleRestore"].length, 0);
});
