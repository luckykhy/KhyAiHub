'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { acquireProxyStartLock, LOCK_FILE_NAME } = require('../../src/utils/proxyStartLock');

let dir;
let lockFile;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-start-lock-'));
  lockFile = path.join(dir, LOCK_FILE_NAME);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('proxyStartLock 跨进程单飞锁', () => {
  test('acquire 原子占锁，release 删除；文件只含 pid/token/ts', async () => {
    const lock = await acquireProxyStartLock({ dataHome: dir });
    expect(fs.existsSync(lockFile)).toBe(true);
    const content = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(content.pid).toBe(process.pid);
    expect(typeof content.token).toBe('string');
    expect(typeof content.ts).toBe('number');
    expect(Object.keys(content).sort()).toEqual(['pid', 'token', 'ts']);
    lock.release();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  test('锁被持有时第二个申请者等待，直到第一个释放', async () => {
    const first = await acquireProxyStartLock({ dataHome: dir });
    const pending = acquireProxyStartLock({ dataHome: dir, waitMs: 2000, pollMs: 10 });
    await new Promise((r) => setTimeout(r, 40));
    expect(fs.existsSync(lockFile)).toBe(true);
    first.release();
    const second = await pending;
    expect(second.token).not.toBe(first.token);
    second.release();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  test('等待超时明确失败（不 fail-open）', async () => {
    const first = await acquireProxyStartLock({ dataHome: dir });
    await expect(
      acquireProxyStartLock({ dataHome: dir, waitMs: 80, pollMs: 10 }),
    ).rejects.toThrow(/timed out/);
    // 超时不能误删别人的锁
    expect(fs.existsSync(lockFile)).toBe(true);
    first.release();
  });

  test('遗留锁（mtime 超期）可抢占；旧持有者 release 不删新锁', async () => {
    const first = await acquireProxyStartLock({ dataHome: dir });
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lockFile, old, old);
    const second = await acquireProxyStartLock({ dataHome: dir, waitMs: 1000, pollMs: 10 });
    expect(second.token).not.toBe(first.token);
    // 旧持有者醒来：token 不匹配 → 不删新锁
    first.release();
    expect(fs.existsSync(lockFile)).toBe(true);
    const content = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(content.token).toBe(second.token);
    second.release();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  test('owner 进程已死的遗留锁立即抢占（不干等 staleMs）', async () => {
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ pid: 99999999, token: 'dead-owner', ts: Date.now() }),
    );
    const lock = await acquireProxyStartLock({ dataHome: dir, waitMs: 1000, pollMs: 10 });
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token).toBe(lock.token);
    lock.release();
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  test('release 时锁文件已被别人改写 → 不删除', async () => {
    const first = await acquireProxyStartLock({ dataHome: dir });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999, token: 'someone-else', ts: Date.now() }));
    first.release();
    expect(fs.existsSync(lockFile)).toBe(true);
  });

  test('release 重复调用安全（锁已不存在）', async () => {
    const first = await acquireProxyStartLock({ dataHome: dir });
    first.release();
    expect(() => first.release()).not.toThrow();
  });
});
