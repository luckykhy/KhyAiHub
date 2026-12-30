'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hostMod = require('../../src/services/domain/workspace/mobileStudioHost');
const buildMod = require('../../src/services/domain/workspace/mobileStudioBuildHost');
const router = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');
const contract = require('@khy/core/contracts');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mobile-build-test-'));
}

test('capacitor detection and command builder stay explicit', () => {
  const root = tempDir();
  try {
    assert.equal(buildMod.isCapacitorProject(root), false);
    fs.writeFileSync(path.join(root, 'capacitor.config.json'), '{}');
    assert.equal(buildMod.isCapacitorProject(root), true);
    const spec = buildMod.buildAndroidCommand({
      projectDir: root,
      outputDir: path.join(root, 'out'),
      release: true,
      binary: 'khy',
      env: { PATH: 'x' },
    });
    assert.equal(spec.command, 'khy');
    assert.deepEqual(spec.args, ['build', 'android', '--output', path.join(root, 'out'), '--release']);
    assert.equal(spec.options.env.KHY_ANDROID_PROJECT, root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dev:build.request returns artifact metadata for a Capacitor project', async () => {
  const root = tempDir();
  try {
    router.resetForTest();
    const host = hostMod.createMobileStudioHost({ projectsRoot: root });
    host.ensureProject('p1');
    host.writeFile('p1', 'capacitor.config.json', '{"appId":"demo"}');
    const calls = [];
    const runBuild = async ({ outputDir }) => {
      calls.push(outputDir);
      fs.mkdirSync(outputDir, { recursive: true });
      const apk = path.join(outputDir, 'app-debug.apk');
      fs.writeFileSync(apk, 'fake-apk');
      return { ok: true, artifactPath: apk, bytes: 8, sha256: 'abc', package: 'demo' };
    };
    const installed = buildMod.installMobileStudioBuildHandlers(router, { host, runBuild });
    const frames = [];
    router.handle({ deviceId: 'dev1', send: (f) => frames.push(f) }, {
      type: contract.FRAME_TYPES.DEV_BUILD_REQUEST,
      msg_id: 'b1',
      project_id: 'p1',
      kind: 'capacitor',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const types = frames.map((f) => f.type);
    assert.ok(types.includes(contract.FRAME_TYPES.DEV_BUILD_EVENT));
    const result = frames.find((f) => f.type === contract.FRAME_TYPES.DEV_BUILD_RESULT);
    assert.ok(result);
    assert.equal(result.ok, true);
    assert.equal(result.sha256, 'abc');
    assert.equal(result.bytes, 8);
    assert.equal(result.reply_to, 'b1');
    assert.equal(calls.length, 1);
    installed.unregister();
  } finally {
    router.resetForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('non-Capacitor projects and missing mirrors fail explicitly', async () => {
  const root = tempDir();
  try {
    router.resetForTest();
    const host = hostMod.createMobileStudioHost({ projectsRoot: root });
    host.ensureProject('p1');
    host.writeFile('p1', 'index.html', '<h1>x</h1>');
    const installed = buildMod.installMobileStudioBuildHandlers(router, {
      host,
      runBuild: async () => ({ ok: true }),
    });
    const frames = [];
    const ctx = { deviceId: 'dev1', send: (f) => frames.push(f) };
    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_BUILD_REQUEST,
      msg_id: 'b2',
      project_id: 'p1',
      kind: 'capacitor',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].code, 'BUILD_DISABLED');
    assert.equal(frames[0].reply_to, 'b2');

    frames.length = 0;
    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_BUILD_REQUEST,
      msg_id: 'b3',
      project_id: 'missing',
      kind: 'capacitor',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].code, 'PROJECT_NOT_FOUND');
    installed.unregister();
  } finally {
    router.resetForTest();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
