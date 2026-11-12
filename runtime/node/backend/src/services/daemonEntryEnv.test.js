'use strict';

/**
 * 入口校验一致性回归（DISCOVERIES D-3-5）。
 *
 * server.js 同时跑 applyEnvDefaults + validateRequiredEnv；两个 daemon 入口此前
 * 只调 ensureJwtSecret，于是同一个 PORT=70000 的环境在 HTTP 入口被拒、在 daemon
 * 入口被接受。这条测试只钉「生产 + 非法环境 ⇒ 子进程非零退出且报出该原因」，
 * 不测开发档（那会真的把管理服务拉起来）。
 */

const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BACKEND_ROOT = path.join(__dirname, '..', '..');
const ENTRIES = {
  daemonEntry: path.join(__dirname, 'daemonEntry.js'),
  scriptDaemon: path.join(BACKEND_ROOT, 'scripts', 'ai-manage-daemon.js'),
};

function runProductionWithInvalidPort(entry) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-daemon-env-'));
  try {
    const result = spawnSync(process.execPath, [entry], {
      cwd: BACKEND_ROOT,
      encoding: 'utf8',
      timeout: 20000,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        JWT_SECRET: 'x'.repeat(64),
        PORT: '70000',
        KHY_DATA_HOME: tmp,
        KHY_APP_HOME: tmp,
        KHY_ENV_FILE: path.join(tmp, '.env'),
      },
    });
    return {
      status: result.status,
      output: `${result.stdout || ''}${result.stderr || ''}`,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

for (const [name, entry] of Object.entries(ENTRIES)) {
  test(`${name}: 生产环境 PORT 非法时拒绝启动（与 server.js 同判据）`, () => {
    const { status, output } = runProductionWithInvalidPort(entry);
    assert.doesNotMatch(output, /MODULE_NOT_FOUND/, `入口依赖缺失，判据未被执行：\n${output}`);
    assert.strictEqual(status, 1, `期望非零退出，实际 status=${status}：\n${output}`);
    assert.match(output, /PORT must be a valid number between 1 and 65535/, output);
  });
}
