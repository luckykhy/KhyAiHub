'use strict';

/**
 * Leaf-contract test for gatewayManageDaemon.js (extracted from cli/handlers/gateway.js).
 *
 * Proves: (1) the host-consumed exports are functions, (2) the host re-imports them by the
 * same names so the public gateway handler contract is unchanged, (3) _parseIntWithMin is a
 * pure deterministic re-export (the shared util the host still calls at several sites),
 * (4) _resolveAiManageApiBaseUrl runs deterministically for the explicit-port path.
 *
 * The leaf is a unidirectional extraction: it requires nothing from the host, so no DI is
 * involved — requiring it in isolation must fully wire.
 */
const test = require('node:test');
const assert = require('node:assert');

const LEAF = '../../../src/cli/handlers/gatewayManageDaemon';
const HOST = '../../../src/cli/handlers/gateway';

test('leaf exports the host-consumed daemon handlers + shared util as functions', () => {
  const leaf = require(LEAF);
  for (const n of ['handleGatewayManage', 'handleAiServer', '_resolveAiManageApiBaseUrl', '_parseIntWithMin']) {
    assert.strictEqual(typeof leaf[n], 'function', `missing ${n}`);
  }
});

// 桌面端（apps/khyos-desktop/src/main/webStack.ts）经 nodeRequire 消费这两个解析器。
// 为什么值得钉：守护进程自己不解析 --frontend-dir / --frontend-dist-dir（resolveFrontend
// 只用 argv），所以任何「自己起 daemon」的调用方都必须自己算出这两个路径；而目录布局已经
// 迁过三轮（apps/ai-frontend → delivery/channel/web/ai-frontend，forest 又多两级）。
// 删掉这两个导出，桌面端会静默退化成纯 API 栈——页面能开但什么都没有。
test('leaf exports the frontend dir resolvers the desktop consumes', () => {
  const leaf = require(LEAF);
  assert.strictEqual(typeof leaf._resolveAiFrontendDir, 'function');
  assert.strictEqual(typeof leaf._resolveAiFrontendDistDir, 'function');

  const dir = leaf._resolveAiFrontendDir({});
  assert.ok(dir, '空 options 下也必须能解析出前端目录（靠 __dirname 相对定位，与 cwd 无关）');
  assert.match(dir, /ai-frontend$/);
  assert.ok(dir.includes('delivery'), `当前布局下前端在 delivery/channel/web 下，实际解析到 ${dir}`);

  const dist = leaf._resolveAiFrontendDistDir({}, dir);
  assert.ok(dist, 'dist 目录也必须能解析到（本机已构建过 dist）');
});

test('_parseIntWithMin is a pure deterministic re-export (clamp-to-min + fallback)', () => {
  const { _parseIntWithMin } = require(LEAF);
  assert.strictEqual(_parseIntWithMin('42', 5, 1), 42);
  assert.strictEqual(_parseIntWithMin('0', 5, 1), 5);   // below min → fallback
  assert.strictEqual(_parseIntWithMin('abc', 7, 1), 7); // non-numeric → fallback
  assert.strictEqual(_parseIntWithMin(undefined, 9, 1), 9);
});

test('_resolveAiManageApiBaseUrl honours an explicit api port deterministically', () => {
  const { _resolveAiManageApiBaseUrl } = require(LEAF);
  const out = _resolveAiManageApiBaseUrl({ apiPort: 8123 });
  assert.strictEqual(out, 'http://127.0.0.1:8123');
});

test('requiring the host re-imports the leaf by the same names (contract intact)', () => {
  const host = require(HOST);
  assert.strictEqual(typeof host.handleGatewayManage, 'function');
  assert.strictEqual(typeof host.handleAiServer, 'function');
  assert.strictEqual(typeof host.__test__._resolveAiManageApiBaseUrl, 'function');
});
