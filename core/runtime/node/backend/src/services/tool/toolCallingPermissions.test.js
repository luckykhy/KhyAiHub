'use strict';

/**
 * 权限态契约测试（PERM-ACK-SESSION-001）：enableDangerousMode 的 ack 门（check-then-set）
 * 与会话级权限态（runWithSessionMode）不得写全局。PERMISSIONS_FILE 钉到 tmp，
 * 测试绝不触碰真实 tool_permissions.json。
 *
 * 为什么用 node:test 而不是 jest：本文件与源同目录（[RESEARCH-018] §2.3 的共置约定
 * —— 同目录必须有 <源名>.test.js），而 `npm run test:node:src` 的 glob 会扫到 src/ 下的
 * 每一个 *.test.js。一份 jest 套件混进来，跑者不认识 `jest` 这个全局，整跑会以
 * "jest is not defined" 崩掉那个文件（不是它自己的断言错，是整条 src 套件红）。
 * jest.config.js 本就按「跑者标记」把两套跑者分开（node:test 套件不交给 jest），
 * 这里按同一条规矩改写：模块打桩走 require.cache（与
 * src/services/domain/config/ccSwitch/usageScan.test.js 同一范式）。
 */

const { test, describe, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PERM_TMP_DIR = path.join(os.tmpdir(), `khy-perm-test-${process.pid}`);

/**
 * 按解析后的绝对路径打桩：被测模块自己的 require 必须拿到同一份桩，
 * 所以桩必须在 require 被测模块之前装好（jest.mock 的等价物）。
 */
function cacheStub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

cacheStub(require.resolve('./toolCallingBuiltins'), {
  PERMISSIONS_FILE: path.join(PERM_TMP_DIR, 'tool_permissions.json'),
  RISK_LEVELS: {
    safe: { label: '安全', color: 'green' },
    low: { label: '低', color: 'cyan' },
    medium: { label: '中', color: 'yellow' },
    high: { label: '高', color: 'red' },
    critical: { label: '临界', color: 'redBright' },
  },
});
cacheStub(require.resolve('../../tools'), { get: () => undefined });
cacheStub(require.resolve('../permissionPolicy'), { evaluate: () => null });
cacheStub(require.resolve('../riskGate'), {
  assess: () => ({ riskLevel: 'medium' }),
  isUnbypassableGate: () => false,
});
cacheStub(require.resolve('../domain/extensions/hooks/hookContribSeams'), {
  applyToolPermissionHooks: async (decision) => decision,
});

process.env.KHY_PERMISSION_STORE = 'false';

const tp = require('./toolCallingPermissions');

beforeEach(() => {
  tp.setPermissionMode('default');
  tp.loadPermissions().dangerousAcknowledged = false;
});

after(() => {
  fs.rmSync(PERM_TMP_DIR, { recursive: true, force: true });
});

describe('enableDangerousMode ack 门（check-then-set）', () => {
  test('未 acknowledge：返回 false 且权限模式不得变 bypass', () => {
    assert.strictEqual(tp.enableDangerousMode(), false);
    assert.notStrictEqual(tp.getPermissionMode(), 'bypass');
    assert.strictEqual(tp.isDangerousMode(), false);
  });

  test('acknowledge 后：返回 true 且进入 bypass', () => {
    tp.loadPermissions().dangerousAcknowledged = true;
    assert.strictEqual(tp.enableDangerousMode(), true);
    assert.strictEqual(tp.getPermissionMode(), 'bypass');
    assert.strictEqual(tp.isDangerousMode(), true);
  });

  test('acknowledgeDangerousMode 落 ack 并进入 bypass', () => {
    tp.acknowledgeDangerousMode();
    assert.strictEqual(tp.loadPermissions().dangerousAcknowledged, true);
    assert.strictEqual(tp.getPermissionMode(), 'bypass');
  });
});

describe('会话级权限态（runWithSessionMode / ALS）', () => {
  test('scope 内 bypass 生效，退出后全局未被写', async () => {
    assert.strictEqual(tp.isDangerousMode(), false);
    await tp.runWithSessionMode('bypass', async () => {
      assert.strictEqual(tp.isDangerousMode(), true);
      assert.strictEqual(tp.getPermissionMode(), 'bypass');
    });
    assert.notStrictEqual(tp.getPermissionMode(), 'bypass');
    assert.strictEqual(tp.isDangerousMode(), false);
  });

  test('scoped bypass 穿过 requestPermission（bypass-mode 放行），全局仍 default', async () => {
    tp.setPermissionResolvers({
      resolveToolDescriptor: () => null,
      findBuiltinTool: () => ({ risk: 'medium' }),
    });
    const params = { probe: 1 };
    const decision = await tp.runWithSessionMode('bypass', () =>
      tp.requestPermission('probe_tool', params)
    );
    assert.strictEqual(decision, 'allow');
    assert.strictEqual(tp.lastPermissionRule(params), 'bypass-mode');
    assert.notStrictEqual(tp.getPermissionMode(), 'bypass');
  });
});
