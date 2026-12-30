#!/usr/bin/env node
'use strict';

/**
 * PC relay for Amoo's on-device TLS MITM.
 *
 * Pairing (one time, manual):
 *   1. In Khy OS settings -> Amoo MITM, tap "显示 PC 配对码".
 *   2. On this PC set KHY_AMOO_MITM_TOKEN to that value. Never pass it in argv.
 *   3. Run: node core/scripts/amoo-mitm.cjs
 * The script establishes `adb reverse tcp:8443 tcp:8443`, then listens only on
 * loopback. The phone's TLS termination stays on-device; this process receives
 * already-decrypted HTTP and forwards it with normal upstream TLS validation.
 */

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
  resolveAmooMitmConfig,
  createAmooMitmServer,
} = require('../runtime/node/backend/src/services/domain/network/amoo/amooMitm/index');

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const out = { noAdb: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-adb') out.noAdb = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--adb') out.adb = argv[++i];
    else if (arg === '--serial') out.serial = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

async function runAdbReverse({ adbPath = 'adb', serial = '', port = 8443 } = {}) {
  const args = serial ? ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`]
    : ['reverse', `tcp:${port}`, `tcp:${port}`];
  await execFileAsync(adbPath, args, { windowsHide: true, timeout: 10000 });
  return { ok: true, port, args };
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write([
      'Usage: node core/scripts/amoo-mitm.cjs [--adb <path>] [--serial <serial>] [--no-adb]',
      '',
      'Required environment:',
      '  KHY_AMOO_MITM_TOKEN   one-time code shown by Khy OS settings -> Amoo MITM',
      '',
      'Optional environment:',
      '  KHY_AMOO_MITM_PORT     default 8443',
      '  KHY_AMOO_ADB_PATH      adb executable path',
      '  KHY_AMOO_DEVICE_SERIAL explicit adb serial',
      '',
    ].join('\n'));
    return { ok: true, help: true };
  }
  const config = resolveAmooMitmConfig(env);
  if (!config.token) {
    throw new Error('缺少 KHY_AMOO_MITM_TOKEN；请在手机设置中点「显示 PC 配对码」后配置到本机环境变量。');
  }
  if (!['127.0.0.1', '::1', 'localhost'].includes(config.host)) {
    throw new Error('Amoo MITM relay 只允许监听回环地址。');
  }
  if (!options.noAdb) {
    await runAdbReverse({
      adbPath: options.adb || env.KHY_AMOO_ADB_PATH || 'adb',
      serial: options.serial || env.KHY_AMOO_DEVICE_SERIAL || '',
      port: config.port,
    });
  }
  const server = createAmooMitmServer(config);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  process.stdout.write(`Amoo MITM PC relay listening on ${config.host}:${config.port}\n`);
  const shutdown = () => server.close(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return { ok: true, server, config: { host: config.host, port: config.port } };
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`amoo-mitm: ${error.message}\n`);
    process.exitCode = 2;
  });
}

module.exports = { parseArgs, runAdbReverse, main };
