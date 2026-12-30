'use strict';

/**
 * aiManageDaemonLifecycle — 复活的 daemon 必须带全套参数。
 *
 * 这条测试守的是一个已经造成真实故障的缺陷：`spawnDaemon()` 曾经是
 * `spawn(nodeBin, [script])`，一个 CLI 参数都不传。而守护进程自己不解析前端
 * 目录（ai-manage-daemon.js 的 resolveFrontend 只用 argv 里的 frontendDir，
 * 见 `if (autoFrontend && frontendDir)`），所以复活出来的是**纯 API 模式**的
 * daemon —— API 回来了，8090 照样是死的。用户看到的现象是「重启成功了但网页
 * 还是打不开」，而这正是「时间久了断线怎么复活」的核心一环。
 *
 * 第二条断言是防漂移：lifecycle 与 cli/handlers/gatewayManageDaemon.js 各有一份
 * 前端目录解析（没有抽共享 service 的理由见 _resolveFrontendPaths 的注释）。
 * 布局再迁一次，两份候选会分叉——先让这里红，而不是让用户发现网页打不开。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const LIFECYCLE = '../src/services/aiManageDaemonLifecycle';
const GATEWAY = '../src/cli/handlers/gatewayManageDaemon';

test('复活的 daemon 带上 api / frontend / idle 三组参数', () => {
  const { _daemonArgs, _scriptPath } = require(LIFECYCLE);
  const args = _daemonArgs(_scriptPath());

  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };

  assert.equal(args[0], _scriptPath(), '第一个参数是 daemon 脚本本体');
  assert.ok(flag('--api-port'), '必须带 --api-port');
  assert.ok(flag('--frontend-port'), '必须带 --frontend-port');
  assert.equal(flag('--frontend-host'), '127.0.0.1');
  // 不传的话 daemon 脚本用默认 10 分钟熔断，刚复活又在十分钟后被回收，
  // 构成「复活→再断线→再复活」的循环。
  assert.equal(flag('--idle-ms'), '7200000', '空闲熔断默认 2 小时');
});

test('复活的 daemon 带 --frontend-dir，所以不是纯 API 模式', () => {
  const { _daemonArgs, _scriptPath, _resolveFrontendPaths } = require(LIFECYCLE);
  const paths = _resolveFrontendPaths();
  assert.ok(paths.dir, '必须能解析出前端目录（本机 checkout 是 forest 布局）');
  assert.match(paths.dir, /ai-frontend$/);

  const args = _daemonArgs(_scriptPath());
  const i = args.indexOf('--frontend-dir');
  assert.ok(i >= 0, '不带 --frontend-dir 的话 resolveFrontend 永远不会起前端');
  assert.equal(args[i + 1], paths.dir);
});

test('lifecycle 与 CLI 的前端目录解析指向同一个路径（防布局漂移）', () => {
  const { _resolveFrontendPaths } = require(LIFECYCLE);
  const { _resolveAiFrontendDir } = require(GATEWAY);

  const fromLifecycle = _resolveFrontendPaths().dir;
  const fromCli = _resolveAiFrontendDir({});

  assert.ok(fromCli, 'CLI 侧也必须能解析出前端目录');
  assert.equal(
    path.resolve(fromLifecycle),
    path.resolve(fromCli),
    '两份解析分叉了：布局迁过一次而只改了一处'
  );
});

test('dist 只在真的存在 index.html 时才传', () => {
  const { _daemonArgs, _scriptPath, _resolveFrontendPaths } = require(LIFECYCLE);
  const fs = require('node:fs');
  const paths = _resolveFrontendPaths();
  const args = _daemonArgs(_scriptPath());
  const i = args.indexOf('--frontend-dist-dir');

  if (fs.existsSync(path.join(paths.dist, 'index.html'))) {
    assert.ok(i >= 0, 'dist/index.html 存在时应当传 --frontend-dist-dir');
    assert.equal(args[i + 1], paths.dist);
  } else {
    assert.equal(i, -1, '没有 index.html 就不该传一个空 dist 目录');
  }
});
