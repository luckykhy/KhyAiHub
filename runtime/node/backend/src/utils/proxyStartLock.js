'use strict';

/**
 * proxyStartLock — 跨进程网关启动单飞锁（CLI 与桌面端共用）。
 *
 * 为什么存在（2026-12-08 用户裁定「现在就加进程单飞锁」）：CLI `khy proxy start`
 * 与桌面端看护/托盘/槽位页可能同时发现「没有健康实例」，各自 spawn → 第二个
 * 端口 +1、运行时记录互相覆盖。锁把「复检 → 收养现有实例 → 必要时才拉起」
 * 包成临界区；等待者拿到锁后先复检，已有实例就直接收养，绝不盲目再起。
 *
 * 语义：
 *   · `open(lockFile, 'wx')` 原子占锁（EEXIST = 别人持有）；
 *   · 等待者每 pollMs 重试，最多 waitMs；超时明确报错（不 fail-open）；
 *   · mtime 超 staleMs 的锁视为遗留（进程崩死/被挂起），可抢占；
 *   · release 只删「token 还是自己」的锁——遗留锁被后来者抢占后，旧持有者
 *     醒来不会误删新锁；
 *   · 文件内只有 pid/token/时间戳，绝无凭据；锁文件在 finally 释放。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_FILE_NAME = 'proxy_start.lock';
const DEFAULT_STALE_MS = 90_000;
const DEFAULT_WAIT_MS = 20_000;
const DEFAULT_POLL_MS = 200;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeToken() {
  return `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * @param {object} [options]
 * @param {string} options.dataHome 共享数据家（CLI 与桌面端必须同一个）
 * @param {string} [options.file] 锁文件路径（默认 <dataHome>/proxy_start.lock）
 * @param {number} [options.staleMs=90000] 锁 mtime 超过此值可抢占
 * @param {number} [options.waitMs=20000] 等待锁的最长时间
 * @param {number} [options.pollMs=200] 轮询间隔
 * @param {(ms:number)=>Promise<void>} [options.sleep] 测试可注入
 * @param {(line:string)=>void} [options.log]
 * @returns {Promise<{token:string, file:string, release:()=>void}>}
 */
async function acquireProxyStartLock(options = {}) {
  if (!options.dataHome) throw new Error('proxyStartLock: dataHome is required');
  const file = options.file || path.join(options.dataHome, LOCK_FILE_NAME);
  const staleMs = Math.max(1000, Number(options.staleMs) || DEFAULT_STALE_MS);
  const waitMs = Math.max(0, Number(options.waitMs) || DEFAULT_WAIT_MS);
  const pollMs = Math.max(10, Number(options.pollMs) || DEFAULT_POLL_MS);
  const sleep = options.sleep || defaultSleep;
  const log = options.log || (() => {});
  const now = Date.now;
  const token = makeToken();
  const deadline = now() + waitMs;

  fs.mkdirSync(options.dataHome, { recursive: true });

  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: now() }), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      log(`[proxy-start-lock] acquired pid=${process.pid} token=${token.slice(-8)}`);
      return {
        token,
        file,
        release() {
          try {
            const current = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (current && current.token === token) {
              fs.unlinkSync(file);
              log(`[proxy-start-lock] released pid=${process.pid}`);
            } else {
              log(`[proxy-start-lock] release_skipped_token_mismatch pid=${process.pid}`);
            }
          } catch (error) {
            log(`[proxy-start-lock] release_error pid=${process.pid} code=${error && error.code ? error.code : 'parse'}`);
          }
        },
      };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
      // 遗留锁：owner 进程已死 → 立即抢占；owner 还活着但 mtime 超 staleMs
      // （可能被挂起）→ 也可抢占。PID 复用极罕见，token 校验仍保护 release。
      let ownerAlive = true;
      let lockAgeMs = 0;
      try {
        const stat = fs.statSync(file);
        lockAgeMs = now() - stat.mtimeMs;
        const current = JSON.parse(fs.readFileSync(file, 'utf8'));
        const ownerPid = Number(current && current.pid);
        if (Number.isFinite(ownerPid) && ownerPid > 0) {
          try {
            process.kill(ownerPid, 0);
          } catch (killError) {
            if (killError && killError.code === 'ESRCH') ownerAlive = false;
          }
        }
        if (!ownerAlive || lockAgeMs > staleMs) {
          fs.unlinkSync(file);
          log(
            `[proxy-start-lock] reclaimed stale lock ownerAlive=${ownerAlive} ageMs=${lockAgeMs}`,
          );
          continue;
        }
      } catch (statError) {
        if (statError && statError.code === 'ENOENT') continue;
        throw statError;
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new Error(`proxyStartLock: timed out waiting ${waitMs}ms for ${file}`);
      }
      await sleep(Math.min(pollMs, remaining));
    }
  }
}

module.exports = {
  LOCK_FILE_NAME,
  DEFAULT_STALE_MS,
  DEFAULT_WAIT_MS,
  DEFAULT_POLL_MS,
  acquireProxyStartLock,
};
