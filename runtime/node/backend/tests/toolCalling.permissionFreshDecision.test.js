'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

let tmpHome;
let perm;
const mockTools = {};

function loadPermissionsModule() {
  jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => tmpHome }));
  jest.doMock('../src/tools', () => ({ get: (name) => mockTools[name] }));
  jest.doMock('../src/services/permissionStore', () => ({
    check: jest.fn(() => 'ask'), approve: jest.fn(), deny: jest.fn(),
    setProfile: jest.fn(), getProfile: jest.fn(() => 'normal'),
  }));
  jest.doMock('../src/services/permissionPolicy', () => ({ evaluate: jest.fn(() => null) }));
  jest.doMock('../src/services/execApproval', () => ({ EXEC_APPROVED: Symbol('EXEC_APPROVED') }));
  const mod = require('../src/services/tool/toolCallingPermissions');
  mod.setPermissionResolvers({
    resolveToolDescriptor: (name) => mockTools[name] ? { tool: mockTools[name], resolvedName: name } : null,
    findBuiltinTool: (name) => mockTools[name] || null,
  });
  return mod;
}

beforeEach(() => {
  jest.resetModules();
  mockTools.PhoneGuiAgent = {
    name: 'PhoneGuiAgent', risk: 'high',
    isReadOnly: () => false, isDestructive: () => true,
  };
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-fresh-permission-'));
  process.env.KHY_HUMAN_GATE = 'off';
  delete process.env.KHY_LEGACY_PERMISSION_UI;
  perm = loadPermissionsModule();
});

afterEach(() => {
  perm.clearPreflightContext();
  process.env = { ...originalEnv };
  jest.resetModules();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const originalEnv = { ...process.env };

test('a preflight grant cannot authorize unseen internal device actions', async () => {
  perm.setPreflightContext(new Set(['PhoneGuiAgent']));
  const batchGranted = {};
  expect(await perm.requestPermission('PhoneGuiAgent', batchGranted)).toBe('allow');
  expect(perm.lastPermissionRule(batchGranted)).toBe('preflight-batch');

  const fresh = { [Symbol.for('khy.permission.require-fresh')]: true };
  expect(await perm.requestPermission('PhoneGuiAgent', fresh, async () => false)).toBe('deny');
  expect(perm.lastPermissionRule(fresh)).toBe('user-deny');
});
