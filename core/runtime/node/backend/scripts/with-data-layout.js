'use strict';

/**
 * with-data-layout.js — npm script 入口的 APP_* 注入包装器。
 *
 * npm 的 prestart 钩子跑在独立进程，导出的环境变量传不到 start 进程，所以
 * start / dev / start:db / cli 统一经本包装器拉起真实目标。dev/test 由系统
 * 变量推导（与 khy-env.bat、install-khy.ps1 同契约），prod 不设默认 —— 缺
 * APP_DATA_DIR / APP_CONFIG_DIR 时由 bootstrap 自检 fail-fast。
 * 其余 APP_* 与老 KHY_* 由 src/bootstrap/dataLayoutGuard.js 在 init 时回写，
 * 包装器只钉两个根，不复制第二套真源。
 */

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

function systemBase(env, kind) {
  if (process.platform === 'win32') {
    return kind === 'data'
      ? env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
      : env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  }
  return kind === 'data'
    ? env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')
    : env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
}

/** 只钉缺失的两个外置根；prod 不设默认。返回同一个 env 对象便于链式传递。 */
function injectDataLayout(env = process.env) {
  if (!env.APP_ENV) env.APP_ENV = 'dev';
  if (env.APP_ENV === 'prod') return env;
  if (!env.APP_DATA_DIR) {
    env.APP_DATA_DIR = path.join(systemBase(env, 'data'), 'khy-os', 'data');
  }
  if (!env.APP_CONFIG_DIR) {
    env.APP_CONFIG_DIR = path.join(systemBase(env, 'config'), 'khy-os');
  }
  return env;
}

function main(argv = process.argv.slice(2)) {
  const childEnv = injectDataLayout({ ...process.env });
  if (argv.length === 0) {
    console.error(
      '[with-data-layout] 缺少要启动的目标（例：node core/scripts/with-data-layout.js server.js）'
    );
    process.exitCode = 1;
    return;
  }
  const [cmd, ...rest] = argv;
  const isScript = cmd.endsWith('.js');
  const child = spawn(
    isScript ? process.execPath : cmd,
    isScript ? [path.resolve(cmd), ...rest] : rest,
    {
      stdio: 'inherit',
      env: childEnv,
      shell: !isScript && process.platform === 'win32',
    }
  );
  child.on('error', (err) => {
    console.error(`[with-data-layout] 拉起 ${cmd} 失败：${err.message}`);
    process.exitCode = 1;
  });
  // 不设超时：server / dev / cli 可能长跑，何时结束由目标自己决定（RUNTIME-003）。
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code === null ? 1 : code;
  });
}

if (require.main === module) main();

module.exports = { injectDataLayout, systemBase };
