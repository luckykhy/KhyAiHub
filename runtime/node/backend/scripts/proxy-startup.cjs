'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');

function findRepoRoot(start = __dirname) {
  let dir = path.resolve(start);
  for (;;) {
    if (
      fs.existsSync(path.join(dir, '.portable')) ||
      fs.existsSync(path.join(dir, 'runtime', 'node', 'backend', 'scripts', 'proxy-daemon.js'))
    ) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, '..', '..', '..', '..');
}

const repoRoot = process.env.KHY_OS_ROOT || findRepoRoot();
process.env.KHY_OS_ROOT = repoRoot;
if (!process.env.KHY_DATA_HOME) {
  process.env.KHY_DATA_HOME = fs.existsSync(path.join(repoRoot, '.portable'))
    ? path.join(repoRoot, 'works', 'data', 'khy')
    : path.join(require('os').homedir(), '.khy');
}
process.env.KHY_PROXY_SERVER_ACTIVE = '1';

// proxy-daemon has no single-instance guard: a second start just binds the next
// port and leaves two gateways serving. At logon the desktop app may already
// have brought one up, so only start when the recorded endpoint is not
// accepting connections. A TCP connect is the honest check -- a stale runtime
// file alone proves nothing.
function gatewayAlreadyListening() {
  return new Promise((resolve) => {
    let runtime;
    try {
      runtime = JSON.parse(
        fs.readFileSync(path.join(process.env.KHY_DATA_HOME, 'proxy_server_runtime.json'), 'utf-8')
      );
    } catch {
      resolve(false);
      return;
    }
    const port = Number(runtime && (runtime.port || runtime.httpPort || runtime.httpsPort));
    if (!Number.isFinite(port) || port <= 0) {
      resolve(false);
      return;
    }
    const recorded = typeof runtime.host === 'string' ? runtime.host : '';
    const host = !recorded || recorded === '0.0.0.0' || recorded === '::' ? '127.0.0.1' : recorded;
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (running) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(running);
    };
    socket.setTimeout(1500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

gatewayAlreadyListening().then((running) => {
  if (running) {
    console.log('[proxy-startup] 网关已在运行，跳过重复启动');
    return;
  }
  require(path.join(repoRoot, 'runtime', 'node', 'backend', 'scripts', 'proxy-daemon.js'));
});
