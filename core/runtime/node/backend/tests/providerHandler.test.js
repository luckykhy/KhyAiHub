'use strict';

/**
 * providerHandler.test.js — covers khy provider (sprint 17) pure paths.
 *
 * The handler is a thin orchestrator over:
 *   - filesystem read/write of ~/.commandcode/auth.json
 *   - persistGatewayPreference() in ./gateway
 *   - portableCliInstaller.install() for missing-binary bootstrap
 *
 * We don't spawn `cmdcode`, and we don't touch the real ~/.commandcode or
 * ~/.khy/.env — those paths are redirected to temp dirs.
 *
 * [T-059] 隔离纪律（批37 补；此前本文件是**已实证的 .env 污染源**）：
 *   `use cmdc --key …` 与 `use <other-adapter>` 两条用例会走到
 *   `src/cli/handlers/provider.js` → `persistGatewayPreference()`
 *   （cli/handlers/gateway.js）→ `_writeEnvPatch()` → `services/gatewayEnvFile
 *   .writeEnvPatch()`，而 KHY_ENV_FILE 未钉时 canonical 解析结果就是**仓库真实
 *   services/backend/.env**（外加 services/.env 镜像）——跑一次测试就把用户真实的
 *   GATEWAY_PREFERRED_ADAPTER 改成 commandcode / claude。故连同
 *   KHY_ENV_SYNC_ROOT 一起钉到临时文件，手法同
 *   tests/gateway/t057EnvPinWriteGuard.test.js。
 *
 * [T-059 批43] 数据家侧：withTempHome 原本已逐用例钉 KHY_DATA_HOME（批37），
 *   本批补 KHY_PROJECT_DATA_HOME 成对（贴 khyHome/project）——单文件裸跑时
 *   getProjectDataHome() 无该变量会解析到仓内真实项目家，与 .env 侧同漏网同修。
 *
 * Coverage:
 *  1. readAuth / writeAuth round-trips a payload
 *  2. list verb prints a non-empty list
 *  3. use cmdc --key <newKey> writes a new auth.json
 *  4. use cmdc without --key and no existing auth.json prints guidance
 *  5. logout cmdc removes the auth.json
 *  6. status verb reports the current GATEWAY_PREFERRED_ADAPTER and cmdc
 *     auth.json state
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// [T-059] .env 写目标钉选：真实覆写器（persistGatewayPreference → writeEnvPatch）
// 必须落到临时文件。KHY_ENV_SYNC_ROOT=false 断掉 repo 级 services/.env 镜像——
// 只钉前者不断后者等于没钉（resolveGatewayEnvPaths 见 canonical 存在即补 mirror）。
const ENV_PIN_KEYS = ['KHY_ENV_FILE', 'KHY_ENV_SYNC_ROOT'];
function pinEnvFile(dir) {
  const saved = {};
  for (const k of ENV_PIN_KEYS) saved[k] = process.env[k];
  process.env.KHY_ENV_FILE = path.join(dir, '.env');
  process.env.KHY_ENV_SYNC_ROOT = 'false';
  return () => {
    for (const k of ENV_PIN_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

function withTempHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'khyos-provider-'));
  // Point ~/.commandcode and ~/.khy at the same temp dir
  const cmdcHome = path.join(home, '.commandcode');
  const khyHome = path.join(home, '.khy');
  fs.mkdirSync(cmdcHome, { recursive: true });
  fs.mkdirSync(khyHome, { recursive: true });
  const prevCmdc = process.env.COMMAND_CODE_HOME;
  const prevKhyData = process.env.KHY_DATA_HOME;
  // [T-059 批43] 项目家成对钉选（与 nodeTestEnvPin.cjs / jest 全局钉选同布局）：
  // 无 KHY_PROJECT_DATA_HOME 时 getProjectDataHome() 会 established-wins 钉
  // <appRoot>/works/data/khy 并参与指针解析，单文件裸跑即写真实项目家。
  const prevKhyProjectData = process.env.KHY_PROJECT_DATA_HOME;
  const prevKhyOs = process.env.KHYOS_HOME;
  const prevGate = process.env.KHY_COMMANDCODE;
  process.env.COMMAND_CODE_HOME = cmdcHome;
  process.env.KHY_DATA_HOME = khyHome;
  process.env.KHY_PROJECT_DATA_HOME = path.join(khyHome, 'project');
  process.env.KHYOS_HOME = khyHome;
  process.env.KHY_COMMANDCODE = '1';
  const restoreEnvFile = pinEnvFile(home); // [T-059] .env 也钉进同一临时领地
  delete require.cache[require.resolve('../../../../../terminal/src/cli/handlers/provider')];
  delete require.cache[require.resolve('../../../../../terminal/src/cli/handlers/gateway')];
  const handler = require('../../../../../terminal/src/cli/handlers/provider');
  const restore = () => {
    restoreEnvFile(); // [T-059] 先还原 .env 钉选，再动其余键
    if (prevCmdc === undefined) delete process.env.COMMAND_CODE_HOME;
    else process.env.COMMAND_CODE_HOME = prevCmdc;
    if (prevKhyData === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevKhyData;
    if (prevKhyProjectData === undefined) delete process.env.KHY_PROJECT_DATA_HOME;
    else process.env.KHY_PROJECT_DATA_HOME = prevKhyProjectData;
    if (prevKhyOs === undefined) delete process.env.KHYOS_HOME;
    else process.env.KHYOS_HOME = prevKhyOs;
    if (prevGate === undefined) delete process.env.KHY_COMMANDCODE;
    else process.env.KHY_COMMANDCODE = prevGate;
    delete require.cache[require.resolve('../../../../../terminal/src/cli/handlers/provider')];
    delete require.cache[require.resolve('../../../../../terminal/src/cli/handlers/gateway')];
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best-effort */ }
  };
  try {
    const ret = fn(handler, { cmdcHome, khyHome, home, envFile: path.join(home, '.env') });
    if (ret && typeof ret.then === 'function') {
      return ret.finally(restore);
    }
    restore();
    return ret;
  } catch (e) {
    restore();
    throw e;
  }
}

function parseArgs(verb) {
  // Build a fake `parsed` shaped like router does for `khy provider <sub> [args]`:
  //   { command:'provider', subCommand:<first>, args:[rest...], options:{...} }
  const arr = Array.isArray(verb) ? verb : [verb];
  return {
    command: 'provider',
    subCommand: arr[0] || null,
    args: arr.slice(1),
    options: {},
    rawInput: 'provider ' + arr.join(' '),
    rawCommandToken: 'provider',
    flag: null,
  };
}

test('list: prints without throwing', async () => {
  await withTempHome(async (handler) => {
    await handler.handleProviderCommand(parseArgs('list'));
    // No assertion on stdout content — just that it didn't throw.
  });
});

test('use cmdc --key <newKey>: writes auth.json + persists preference', async () => {
  // 这条用例是 [T-059] 的实证污染源：它真的驱动 persistGatewayPreference
  // （→ 真实 writeEnvPatch）。整段搬进 withTempHome，让 .env 也钉在临时领地。
  await withTempHome(async (handler, env) => {
    await handler.handleProviderCommand({
      ...parseArgs(['use', 'cmdc', '--key', 'user_TESTKEY1234']),
      options: { key: 'user_TESTKEY1234' },
    });
    const authFile = path.join(env.cmdcHome, 'auth.json');
    assert.ok(fs.existsSync(authFile), 'auth.json should be written');
    const body = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    assert.equal(body.apiKey, 'user_TESTKEY1234');
    // [T-059] 反向实证：真实覆写器确实跑了，但落点必须是临时 .env。
    // 钉选一旦被删掉，这条断言先红（临时文件里什么都没有），
    // 仓库真实 .env 则被 tests/gateway/envFileImmutability.test.js 兜住。
    assert.match(
      fs.readFileSync(env.envFile, 'utf8'),
      /GATEWAY_PREFERRED_ADAPTER=commandcode/,
      'persistGatewayPreference 必须写进 KHY_ENV_FILE 指向的临时 .env'
    );
  });
});

test('use cmdc without key + no existing auth.json: prints guidance, no throw', async () => {
  await withTempHome(async (handler, env) => {
    await handler.handleProviderCommand(parseArgs(['use', 'cmdc']));
    // auth.json must not be auto-created
    assert.ok(!fs.existsSync(path.join(env.cmdcHome, 'auth.json')));
  });
});

test('logout cmdc: removes auth.json', async () => {
  await withTempHome(async (handler, env) => {
    fs.writeFileSync(path.join(env.cmdcHome, 'auth.json'), JSON.stringify({ apiKey: 'x' }));
    await handler.handleProviderCommand(parseArgs(['logout', 'cmdc']));
    assert.ok(!fs.existsSync(path.join(env.cmdcHome, 'auth.json')));
  });
});

test('status: reports current GATEWAY_PREFERRED_ADAPTER (when set)', async () => {
  await withTempHome(async (handler) => {
    const prev = process.env.GATEWAY_PREFERRED_ADAPTER;
    process.env.GATEWAY_PREFERRED_ADAPTER = 'commandcode';
    try {
      await handler.handleProviderCommand(parseArgs('status'));
    } finally {
      if (prev === undefined) delete process.env.GATEWAY_PREFERRED_ADAPTER;
      else process.env.GATEWAY_PREFERRED_ADAPTER = prev;
    }
  });
});

test('use <other-adapter>: persists preference for any adapter key', async () => {
  await withTempHome(async (handler, env) => {
    await handler.handleProviderCommand(parseArgs(['use', 'claude']));
    // The handler should write GATEWAY_PREFERRED_ADAPTER=claude to .env
    // (we don't inspect the .env path; we only check no throw + no auth file
    // was created since target != cmdc)
    assert.ok(!fs.existsSync(path.join(env.cmdcHome, 'auth.json')));
    // [T-059] 同上：覆写必须落在临时 .env，而不是仓库真实文件。
    assert.match(
      fs.readFileSync(env.envFile, 'utf8'),
      /GATEWAY_PREFERRED_ADAPTER=claude/
    );
  });
});
