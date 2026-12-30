'use strict';

/**
 * mdEditor route 契约（/api/md-editor）。
 *
 * 钉住四件事：
 *   1. server.js 真挂载 —— 路由曾是死代码的话网页面会 404 而单测全绿
 *      （clientApps / ccSwitch 都踩过这个坑，见其测试注释）；
 *   2. 门禁强度对齐 ccSwitch / clientApps（authMiddleware + adminMiddleware）：
 *      改本机「打开方式」是机器级写操作，不给匿名/普通用户；
 *   3. 三个端点真的存在且行为正确（status 只读、register/unregister 成功后回拉状态）；
 *   4. 动作失败走 409 + 可动手的消息，而不是 500 或静默 200。
 *
 * HTTP 层用真实 express app + listen；门禁与服务都 mock 成替身以聚焦语义，
 * 门禁自身的接线用源码文本断言钉住（同 clientApps 范式）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');

const SERVER_SRC = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'server.js'), 'utf8');
const ROUTE_SRC = fs.readFileSync(path.resolve(__dirname, 'index.js'), 'utf8');

// --- 1. 真挂载 -----------------------------------------------------------------
test('server.js mounts /api/md-editor', () => {
  assert.match(
    SERVER_SRC,
    /app\.use\(\s*['"]\/api\/md-editor['"]\s*,\s*mdEditorRoutes\s*\)/,
    'server.js 必须挂载 routes/mdEditor，否则三端 UI 全 404 而单测全绿'
  );
  assert.match(
    SERVER_SRC,
    /const mdEditorRoutes = require\(['"]\.\/src\/routes\/mdEditor['"]\)/,
    '导入区必须有 mdEditorRoutes'
  );
});

// --- 2. 门禁接线 ---------------------------------------------------------------
test('route is auth + admin gated (machine-level side effect)', () => {
  assert.match(ROUTE_SRC, /router\.use\(authMiddleware\)/);
  assert.match(ROUTE_SRC, /router\.use\(adminMiddleware\)/);
});

// --- 3. 端点存在 ---------------------------------------------------------------
test('status + register + unregister endpoints exist', () => {
  assert.match(ROUTE_SRC, /router\.get\(\s*['"]\/status['"]/);
  assert.match(ROUTE_SRC, /router\.post\(\s*['"]\/register['"]/);
  assert.match(ROUTE_SRC, /router\.post\(\s*['"]\/unregister['"]/);
});

// --- HTTP 行为 -----------------------------------------------------------------
// node:test 没有 jest.mock，用 require.cache 预置替身：在 index.js require
// 依赖之前先把缓存换掉（clientApps 同款手法）。服务替身让测试不依赖本机注册表。
// 注意：路由模块首次 require 时就**捕获**了服务引用，所以桩必须在任何 makeApp()
// 之前装好，且行为用可变变量控制——事后再换 cache 条目是不会被已捕获引用看到的。
const AUTH_PATH = require.resolve('../../middleware/auth');
require.cache[AUTH_PATH] = {
  id: AUTH_PATH,
  filename: AUTH_PATH,
  loaded: true,
  children: [],
  paths: [],
  exports: {
    authMiddleware: (req, res, next) => next(),
    adminMiddleware: (req, res, next) => next(),
    authenticateToken: (req, res, next) => next(),
    requireAdmin: (req, res, next) => next(),
  },
};

const ASSOC_PATH = require.resolve('../../services/mdAssociation');
// 真身先在换缓存前抓住：桩只负责「可控制的返回值」，describeFailure 用真身的
// （它有自己的单测；这里钉的是「失败 → 409 + 服务层措辞」的接线）。
const realAssoc = require('../../services/mdAssociation');
const calls = [];
const OK_RESULT = () => ({ ok: true, exitCode: 0, reason: null, output: '[5/5] done' });
const STATUS_VALUE = () => ({
  platform: 'win32',
  supported: true,
  gate: true,
  progId: 'KhyosMarkdown.exe',
  exts: ['.md', '.markdown', '.mdown', '.mkd'],
  toolsDir: 'T',
  registered: true,
  defaultFor: { '.md': true },
  nodeReady: true,
});
let registerResult = OK_RESULT();
let unregisterResult = OK_RESULT();
let statusValue = STATUS_VALUE();

require.cache[ASSOC_PATH] = {
  id: ASSOC_PATH,
  filename: ASSOC_PATH,
  loaded: true,
  children: [],
  paths: [],
  exports: {
    getStatus: () => {
      calls.push('getStatus');
      return statusValue;
    },
    register: async () => {
      calls.push('register');
      return registerResult;
    },
    unregister: async () => {
      calls.push('unregister');
      return unregisterResult;
    },
    describeFailure: (action, out) => realAssoc.describeFailure(action, out),
  },
};

function reset() {
  calls.length = 0;
  registerResult = OK_RESULT();
  unregisterResult = OK_RESULT();
  statusValue = STATUS_VALUE();
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.authContext = { ok: true, user: null }; next(); });
  app.use('/api/md-editor', require('./index'));
  return app;
}

function req(app, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const payload = body === undefined ? null : JSON.stringify(body);
      const r = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: pathname,
          method,
          headers: payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {},
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            server.close(() => {
              let json = null;
              try { json = raw ? JSON.parse(raw) : null; } catch { /* non-JSON */ }
              resolve({ status: res.statusCode, body: json, raw });
            });
          });
        }
      );
      r.on('error', (e) => server.close(() => reject(e)));
      if (payload) r.write(payload);
      r.end();
    });
  });
}

test('GET /status returns the authoritative snapshot', async () => {
  reset();
  const res = await req(makeApp(), 'GET', '/api/md-editor/status');
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.registered, true);
  assert.equal(res.body.data.progId, 'KhyosMarkdown.exe');
  assert.deepEqual(res.body.data.exts, ['.md', '.markdown', '.mdown', '.mkd']);
  assert.equal(res.body.data.nodeReady, true);
});

test('POST /register succeeds and re-pulls status (UI 不漂移)', async () => {
  reset();
  const res = await req(makeApp(), 'POST', '/api/md-editor/register', {});
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.result.ok, true);
  assert.equal(res.body.data.status.registered, true, '成功后必须回拉状态');
  assert.deepEqual(calls, ['register', 'getStatus']);
});

test('POST /unregister succeeds and re-pulls status', async () => {
  reset();
  const res = await req(makeApp(), 'POST', '/api/md-editor/unregister', {});
  assert.equal(res.status, 200);
  assert.equal(res.body.data.result.ok, true);
  assert.deepEqual(calls, ['unregister', 'getStatus']);
});

test('POST /register failure → 409 + 可动手的消息（不是 500，不是静默 200）', async () => {
  reset();
  registerResult = {
    ok: false,
    exitCode: null,
    reason: 'tools-missing',
    output: '未找到 khy-markdown 拓展',
  };
  const res = await req(makeApp(), 'POST', '/api/md-editor/register', {});
  assert.equal(res.status, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /KHY_MD_TOOLS_DIR/, '消息要告诉用户能做什么');
  assert.equal(res.body.data.reason, 'tools-missing');
});

test('POST /register script nonzero exit → 409 + 退出码入消息', async () => {
  reset();
  registerResult = {
    ok: false,
    exitCode: 1,
    reason: 'nonzero-exit',
    output: '[1/5] 创建 ProgID ...\n启动器缺失：KhyosMarkdown.exe',
  };
  const res = await req(makeApp(), 'POST', '/api/md-editor/register', {});
  assert.equal(res.status, 409);
  assert.match(res.body.message, /退出码 1/);
  assert.match(res.body.message, /启动器缺失/, '脚本输出尾部要进消息');
});

test('unknown subpath → 404', async () => {
  reset();
  const res = await req(makeApp(), 'GET', '/api/md-editor/nope');
  assert.equal(res.status, 404);
});
