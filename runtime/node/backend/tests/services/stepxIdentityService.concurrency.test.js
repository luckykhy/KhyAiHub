'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stepx-nonce-'));
process.env.KHY_DATA_HOME = tmpHome;
process.env.KHY_STEPX_BIND_SECRET = 'test-secret';

jest.mock('../../src/models', () => ({
  User: { findOne: jest.fn(), create: jest.fn() },
  UserAuthState: {},
}));

jest.mock('../../src/services/authSessionService', () => ({
  issueSessionForUser: jest.fn(),
}));

const { User } = require('../../src/models');
const svc = require('../../src/services/stepxIdentityService');

const PHONE = '+8613800138000';

function uniqueError() {
  const e = new Error('duplicate key');
  e.name = 'SequelizeUniqueConstraintError';
  return e;
}

function makeAssertion(nonce, ts = Date.now()) {
  const sig = require('crypto')
    .createHmac('sha256', 'test-secret')
    .update(`${PHONE}.${ts}.${nonce}`)
    .digest('hex');
  return `${ts}.${nonce}.${sig}`;
}

describe('findOrCreateUser 并发首次登录', () => {
  beforeEach(() => {
    delete process.env.KHY_STEPX_ADMIN_PHONES;
    jest.clearAllMocks();
  });

  test('create 撞唯一约束时回查拿到赢家账号', async () => {
    const winner = { id: 42, username: 'stepx_x', status: 'active' };
    User.findOne
      .mockResolvedValueOnce(null)   // 首次探测未命中
      .mockResolvedValueOnce(winner); // 竞态回查命中
    User.create.mockRejectedValueOnce(uniqueError());

    const user = await svc.findOrCreateUser(PHONE);

    expect(user).toBe(winner);
    expect(User.create).toHaveBeenCalledTimes(1);
    expect(User.findOne).toHaveBeenCalledTimes(2);
  });

  test('非唯一约束错误原样抛出', async () => {
    const boom = new Error('db down');
    User.findOne.mockResolvedValueOnce(null);
    User.create.mockRejectedValueOnce(boom);

    await expect(svc.findOrCreateUser(PHONE)).rejects.toBe(boom);
    expect(User.findOne).toHaveBeenCalledTimes(1);
  });
});

describe('断言 nonce 跨进程消费', () => {
  test('同一断言只能消费一次，重载模块（清空内存 Map）后仍拒绝重放', () => {
    const nonce = 'replay-' + Date.now();
    const assertion = makeAssertion(nonce);

    expect(svc.verifyStepxAssertion(PHONE, assertion)).toEqual({ ok: true });

    // 新模块实例 = 另一个进程视角：内存 Map 为空，只有文件标记还在。
    jest.resetModules();
    const fresh = require('../../src/services/stepxIdentityService');
    expect(fresh.verifyStepxAssertion(PHONE, assertion)).toEqual({ ok: false, code: 'REPLAY' });
  });

  test('无效签名不消费 nonce', () => {
    const nonce = 'bad-sig-' + Date.now();
    const assertion = makeAssertion(nonce).replace(/.$/, '0');
    expect(svc.verifyStepxAssertion(PHONE, assertion).ok).toBe(false);

    const good = makeAssertion(nonce);
    expect(svc.verifyStepxAssertion(PHONE, good)).toEqual({ ok: true });
  });
});

afterAll(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});
