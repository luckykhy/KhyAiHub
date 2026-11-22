'use strict';

// 权限态契约测试（PERM-ACK-SESSION-001）：enableDangerousMode 的 ack 门（check-then-set）
// 与会话级权限态（runWithSessionMode）不得写全局。PERMISSIONS_FILE 钉到 tmp，
// 测试绝不触碰真实 tool_permissions.json。

jest.mock('./toolCallingBuiltins', () => {
  const os = require('os');
  const path = require('path');
  return {
    PERMISSIONS_FILE: path.join(
      os.tmpdir(),
      `khy-perm-test-${process.pid}`,
      'tool_permissions.json'
    ),
    RISK_LEVELS: {
      safe: { label: '安全', color: 'green' },
      low: { label: '低', color: 'cyan' },
      medium: { label: '中', color: 'yellow' },
      high: { label: '高', color: 'red' },
      critical: { label: '临界', color: 'redBright' },
    },
  };
});
jest.mock('../../tools', () => ({ get: () => undefined }));
jest.mock('../permissionPolicy', () => ({ evaluate: () => null }));
jest.mock('../riskGate', () => ({
  assess: () => ({ riskLevel: 'medium' }),
  isUnbypassableGate: () => false,
}));
jest.mock('../domain/extensions/hooks/hookContribSeams', () => ({
  applyToolPermissionHooks: async (decision) => decision,
}));

process.env.KHY_PERMISSION_STORE = 'false';

const tp = require('./toolCallingPermissions');

beforeEach(() => {
  tp.setPermissionMode('default');
  tp.loadPermissions().dangerousAcknowledged = false;
});

describe('enableDangerousMode ack 门（check-then-set）', () => {
  test('未 acknowledge：返回 false 且权限模式不得变 bypass', () => {
    expect(tp.enableDangerousMode()).toBe(false);
    expect(tp.getPermissionMode()).not.toBe('bypass');
    expect(tp.isDangerousMode()).toBe(false);
  });

  test('acknowledge 后：返回 true 且进入 bypass', () => {
    tp.loadPermissions().dangerousAcknowledged = true;
    expect(tp.enableDangerousMode()).toBe(true);
    expect(tp.getPermissionMode()).toBe('bypass');
    expect(tp.isDangerousMode()).toBe(true);
  });

  test('acknowledgeDangerousMode 落 ack 并进入 bypass', () => {
    tp.acknowledgeDangerousMode();
    expect(tp.loadPermissions().dangerousAcknowledged).toBe(true);
    expect(tp.getPermissionMode()).toBe('bypass');
  });
});

describe('会话级权限态（runWithSessionMode / ALS）', () => {
  test('scope 内 bypass 生效，退出后全局未被写', async () => {
    expect(tp.isDangerousMode()).toBe(false);
    await tp.runWithSessionMode('bypass', async () => {
      expect(tp.isDangerousMode()).toBe(true);
      expect(tp.getPermissionMode()).toBe('bypass');
    });
    expect(tp.getPermissionMode()).not.toBe('bypass');
    expect(tp.isDangerousMode()).toBe(false);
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
    expect(decision).toBe('allow');
    expect(tp.lastPermissionRule(params)).toBe('bypass-mode');
    expect(tp.getPermissionMode()).not.toBe('bypass');
  });
});
