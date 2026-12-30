'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hostMod = require('../../src/services/domain/workspace/mobileStudioHost');
const router = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');
const contract = require('@khy/core/contracts');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mobile-studio-test-'));
}

test('sync plan: push / pull / unchanged / delete / conflict', () => {
  let plan = hostMod.computeProjectSyncPlan({
    local: { 'index.html': 'h1' },
    remote: { 'index.html': 'h1' },
    base: { 'index.html': 'h1' },
  });
  assert.deepEqual(plan.unchanged, ['index.html']);
  assert.equal(plan.conflicts.length, 0);

  plan = hostMod.computeProjectSyncPlan({
    local: { 'a.html': 'h2', 'b.html': 'b1' },
    remote: { 'a.html': 'h1', 'b.html': 'b2' },
    base: { 'a.html': 'h1', 'b.html': 'b1' },
  });
  assert.deepEqual(plan.push, ['a.html']);
  assert.deepEqual(plan.pull, ['b.html']);
  assert.equal(plan.conflicts.length, 0);

  plan = hostMod.computeProjectSyncPlan({
    local: { 'a.html': 'local' },
    remote: { 'a.html': 'remote' },
    base: { 'a.html': 'base' },
  });
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].path, 'a.html');
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.pull, []);

  plan = hostMod.computeProjectSyncPlan({
    local: { 'b.html': 'h1' },
    remote: { 'a.html': 'h1', 'b.html': 'h1' },
    base: { 'a.html': 'h1', 'b.html': 'h1' },
  });
  assert.deepEqual(plan.deleteRemote, ['a.html']);
  assert.deepEqual(plan.unchanged, ['b.html']);
});

test('path guard and excluded filter mirror the Dart contract', () => {
  assert.equal(hostMod.isExcludedFromSync('.env'), true);
  assert.equal(hostMod.isExcludedFromSync('node_modules/x.js'), true);
  assert.equal(hostMod.isExcludedFromSync('project.json'), true);
  assert.equal(hostMod.isExcludedFromSync('index.html'), false);
  assert.throws(() => hostMod.normalizeRelativePath('../escape'), /路径/);
  assert.throws(() => hostMod.normalizeRelativePath('/abs/path'), /路径|相对/);
  assert.throws(() => hostMod.normalizeRelativePath('project.json'), /元数据/);
  const filtered = hostMod.normalizeHashMap({
    'index.html': 'h1',
    'node_modules/x.js': 'h2',
    '.env': 'secret',
  });
  assert.deepEqual(filtered, { 'index.html': 'h1' });
});

test('host mirrors files and computes a plan for the wire', () => {
  const root = tempDir();
  try {
    const host = hostMod.createMobileStudioHost({ projectsRoot: root, clock: () => 1000 });
    const projectId = 'proj1';
    host.ensureProject(projectId, { name: 'demo' });
    const sha = host.writeFile(projectId, 'index.html', '<h1>pc</h1>');
    assert.equal(host.readHashes(projectId)['index.html'], sha);
    assert.equal(host.listProjects()[0].name, 'demo');

    const result = host.syncPlan(projectId, {
      local: { 'index.html': 'phone-hash' },
      base: {},
    });
    assert.deepEqual(result.plan.conflicts, [{ path: 'index.html', local: 'phone-hash', remote: sha, base: null }]);
    assert.equal(result.remote['index.html'], sha);

    // Excluded paths never make it into the mirror plan.
    host.writeFile(projectId, 'app.js', 'console.log(1)');
    const next = host.syncPlan(projectId, { local: { 'app.js': 'same' }, base: {} });
    assert.equal(next.plan.conflicts.length, 1);
    host.deleteFile(projectId, 'app.js');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dev:project.sync.request frame returns a plan and errors are explicit', () => {
  const root = tempDir();
  try {
    router.resetForTest();
    const host = hostMod.createMobileStudioHost({ projectsRoot: root });
    host.ensureProject('p1');
    const baseHash = host.writeFile('p1', 'index.html', 'v1');
    host.writeFile('p1', 'index.html', 'v2');
    const installed = hostMod.installMobileStudioHandlers(router, { host });
    const frames = [];
    const ctx = {
      deviceId: 'dev1',
      send: (frame) => frames.push(frame),
    };

    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_PROJECT_SYNC_REQUEST,
      msg_id: 'm1',
      project_id: 'p1',
      local: { 'index.html': baseHash },
      base: { 'index.html': baseHash },
    });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, contract.FRAME_TYPES.DEV_PROJECT_SYNC_PLAN);
    assert.equal(frames[0].reply_to, 'm1');
    assert.deepEqual(frames[0].plan.pull, ['index.html']);

    frames.length = 0;
    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_PROJECT_SYNC_REQUEST,
      msg_id: 'm2',
      project_id: '../bad',
      local: {},
    });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].code, 'PROJECT_INVALID');
    assert.equal(frames[0].reply_to, 'm2');

    installed.unregister();
  } finally {
    router.resetForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('commit applies received push files, deletes remote files and writes base', () => {
  const root = tempDir();
  try {
    const projectsRoot = path.join(root, 'projects');
    const receivedRoot = path.join(root, 'received');
    const host = hostMod.createMobileStudioHost({ projectsRoot, clock: () => 1 });
    host.ensureProject('p1');
    host.writeFile('p1', 'index.html', 'old');
    host.writeFile('p1', 'obsolete.txt', 'bye');
    const newContent = 'new-content';
    const sha = require('crypto').createHash('sha256').update(newContent).digest('hex');
    const receivedFile = path.join(receivedRoot, 'dev1', 'sync-p1', 'index.html');
    fs.mkdirSync(path.dirname(receivedFile), { recursive: true });
    fs.writeFileSync(receivedFile, newContent);

    const result = host.commitSync('p1', {
      base: { 'index.html': sha },
      pushed: ['index.html'],
      deleted: ['obsolete.txt'],
      deviceId: 'dev1',
      receivedRoot,
    });
    assert.equal(result.ok, true);
    assert.equal(host.readHashes('p1')['index.html'], sha);
    assert.equal(host.readHashes('p1')['obsolete.txt'], undefined);
    assert.equal(host.readBase('p1')['index.html'], sha);
    assert.equal(fs.existsSync(path.join(receivedRoot, 'dev1', 'sync-p1')), false);

    fs.mkdirSync(path.dirname(receivedFile), { recursive: true });
    fs.writeFileSync(receivedFile, 'tampered');
    assert.throws(
      () => host.commitSync('p1', {
        base: { 'index.html': sha },
        pushed: ['index.html'],
        deviceId: 'dev1',
        receivedRoot,
      }),
      (err) => err.code === 'HASH_MISMATCH'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mobile project contract names and limits are aligned with Dart mirror', () => {
  assert.equal(
    contract.MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_REQUEST,
    'dev:project.sync.request'
  );
  for (const value of Object.values(contract.MOBILE_PROJECT_FRAME_TYPES)) {
    assert.ok(Object.values(contract.FRAME_TYPES).includes(value), `FRAME_TYPES missing ${value}`);
    assert.ok(contract.FIELD_TABLE[value], `FIELD_TABLE missing ${value}`);
  }
  assert.ok(contract.MOBILE_PROJECT_LIMITS.MAX_EDIT_FILES === 40);
  assert.ok(contract.MOBILE_PROJECT_LIMITS.MAX_EDIT_TOTAL_CHARS === 450000);
  assert.ok(contract.MOBILE_PROJECT_LIMITS.MAX_SNAPSHOTS === 10);
  const dart = fs.readFileSync(
    path.resolve(__dirname, '../../../../../../apk/khy-os-client-app/lib/core/projects/project_contract.dart'),
    'utf8'
  );
  const dartLink = fs.readFileSync(
    path.resolve(__dirname, '../../../../../../apk/khy-os-client-app/lib/core/services/device_link_protocol.dart'),
    'utf8'
  );
  assert.match(dart, /maxEditFiles = 40/);
  assert.match(dart, /maxEditTotalChars = 450000/);
  assert.match(dart, /maxSnapshots = 10/);
  for (const frame of Object.values(contract.MOBILE_PROJECT_FRAME_TYPES)) {
    assert.ok(dartLink.includes(frame), `Dart mirror missing ${frame}`);
  }
});
