'use strict';

/**
 * ownerLease.js — 数据家的**单写者租约**（对标 mcode 的 runtime-owner-leases/）。
 *
 * 要解决的事：同一个 dataDir 会被多个进程同时打开（CLI / Desktop / server /
 * 后台 worker）。此前两条关键路径都没有跨进程保护——
 *   · `sessionPersistence.appendMessage` 对 JSONL 裸 append + fsync，
 *     两个进程同时写会把行**交错**（半行 JSON），resume/rewind 直接读坏；
 *   · `coordinator/taskBoard._initDb` 自己注释里就写着「two processes opening
 *     the shared taskboard.db at the same time can hit SQLITE_BUSY」，只能靠
 *     3 次有界重试兜，重试耗尽就整块禁用。
 *
 * 协议**刻意复用仓内既有形状，不造第三种锁**：
 *   · atomic-mkdir 抢占 + `owner.json` 身份 + 陈旧抢占 —— 抄
 *     `services/tasks/largeTaskRuntimeStore.js` 的 `_acquireStoreLock`
 *     （同一个 mkdir=原子创建 的思路，同一套「抢占前二次核龄」的防竞态）；
 *   · PID 存活判定 `process.kill(pid, 0)` —— 直接委托
 *     `services/domain/maintenance/claimMain/claimMainStore.js` 的 `isPidAlive`，
 *     不复制第二份。
 * 目录名 `runtime-owner-leases/` 与 mcode 对齐，锁目录后缀 `.owner.lock` 亦同。
 *
 * 与 largeTaskRuntimeStore 的锁的**关键差异**（因此不能直接复用它）：
 *   那把锁只跨一次写，所以「锁目录 mtime 年龄 > 5s」就是合理的陈旧判据；
 *   本租约跨**整个进程生命周期**，mtime 从 acquisition 起就只会单调变老。
 *   所以陈旧判据取二者的并：
 *       owner.pid 已死                        → 陈旧（崩溃/被杀，立即接管，不等心跳超时）
 *       now - owner.heartbeatAt > STALE_MS    → 陈旧（活着但不再刷心跳）
 *   持有者靠一个 unref 的 interval 刷 heartbeatAt，所以「活着且在写」永远不会被误抢占。
 *
 * 降级语义（任务书要求「宁可拒绝并提示，也不要静默双写」）：
 *   · 拿不到租约 → `acquire()` 返 `{ok:false, reason, holder}`，调用方**必须**拒绝本次
 *     写入/开库，并把 reason 显示给人。绝不存在「拿不到锁也照样写」的分支。
 *   · 门控 `KHY_OWNER_LEASE=0` → 不建租约、`acquire()` 返 `{ok:true, lease:null,
 *     degraded:true}`，行为与今日逐字节一致（逃生门，不是常规路径）。
 *
 * 契约：绝不抛。所有 fs 失败都变成 `{ok:false, reason}` 或 best-effort 忽略。
 *
 * @module services/ownerLease
 */

const fs = require('fs');
const path = require('path');

/** 租约根目录名（与 mcode 的 runtime-owner-leases/ 对齐）。 */
const LEASE_DIR_NAME = 'runtime-owner-leases';

/** 锁目录后缀（与 mcode 的 <uuid>.owner.lock 对齐）。 */
const LOCK_SUFFIX = '.owner.lock';

/** owner 身份文件名。 */
const OWNER_FILE = 'owner.json';

/** 内置租约名。新增租约必须在此登记，避免散落字符串。 */
const LEASE_NAMES = Object.freeze({
  /** 会话 JSONL transcript 的单一追加者。 */
  SESSION_WRITER: 'session-writer',
  /** 任务协调库 taskboard.db 的单一开库者。 */
  TASKBOARD_WRITER: 'taskboard-writer',
});

const OFF_VALUES = ['0', 'false', 'off', 'no'];

/** 心跳超时即视为陈旧。5s：短到「进程卡死」不会长时间阻塞接管，长到不误杀健康持有者。 */
const DEFAULT_STALE_MS = 5_000;
/** 心跳间隔。必须显著小于 STALE_MS，否则健康持有者会把自己饿成陈旧。 */
const DEFAULT_HEARTBEAT_MS = 1_000;
/** 抢占竞态的最大重试次数（mkdir 与 rm 之间的窗口）。 */
const MAX_PREEMPT_ATTEMPTS = 3;
/** 每次重试之间的同步休眠（ms）。 */
const RETRY_SLEEP_MS = 5;

let _staleMs = DEFAULT_STALE_MS;
let _heartbeatMs = DEFAULT_HEARTBEAT_MS;

// ── 取址（只经 dataHome 解析器，绝不 process.cwd()）──────────────────────

/** 租约根目录：`<dataHome>/runtime-owner-leases`（不存在则创建）。 */
function leaseDir() {
  try {
    const { getDataDir } = require('../utils/dataHome');
    return getDataDir(LEASE_DIR_NAME);
  } catch {
    return null; // 解析器不可用 → 调用方走降级/拒绝，绝不猜路径
  }
}

/** 单个租约的三个路径。dir 为 null 表示解析器不可用。 */
function leasePaths(name) {
  const dir = leaseDir();
  if (!dir) {
    return { dir: null, lockDir: null, ownerFile: null };
  }
  const lockDir = path.join(dir, `${name}${LOCK_SUFFIX}`);
  return { dir, lockDir, ownerFile: path.join(lockDir, OWNER_FILE) };
}

// ── 门控 ────────────────────────────────────────────────────────────────

/** 租约总开关。默认 on；`0/false/off/no` → 降级为「无租约」（与今日逐字节一致）。 */
function isEnabled(env) {
  const e = env || process.env;
  const raw = String(e.KHY_OWNER_LEASE == null ? '' : e.KHY_OWNER_LEASE)
    .trim()
    .toLowerCase();
  return !OFF_VALUES.includes(raw);
}

// ── PID 存活（委托 claimMainStore，不复制第二份判据）──────────────────────

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) {
    return false;
  }
  try {
    const store = require('./domain/maintenance/claimMain/claimMainStore');
    if (store && typeof store.isPidAlive === 'function') {
      return store.isPidAlive(Math.floor(n));
    }
  } catch {
    /* fall through to the local probe below */
  }
  try {
    process.kill(Math.floor(n), 0);
    return true;
  } catch (err) {
    // EPERM: 进程存在但无权发信号 → 仍视为存活（与 claimMainStore 同口径）。
    if (err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

// ── owner 身份 ──────────────────────────────────────────────────────────

let _instanceCounter = 0;

/** 本进程实例 id：pid + 启动时刻 + 进程内计数 + 随机后缀。 */
function instanceId() {
  _instanceCounter += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `p${process.pid}-${Date.now()}-${_instanceCounter}-${rand}`;
}

function _newOwner(name, processLabel) {
  const now = Date.now();
  return {
    instanceId: instanceId(),
    pid: process.pid,
    // bootId 用于区分「PID 被回收」：同 PID 不同启动时刻是两个不同的持有者。
    bootId: now,
    processLabel: processLabel || 'khy',
    lease: name,
    acquiredAt: new Date(now).toISOString(),
    heartbeatAt: now,
  };
}

/** 读 owner.json；缺失/损坏 → null（不当成有效持有者）。 */
function readOwner(name) {
  const { ownerFile } = leasePaths(name);
  if (!ownerFile) {
    return null;
  }
  try {
    const obj = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

/** 原子写 owner.json（temp + rename），避免读到半份 JSON。 */
function _writeOwner(ownerFile, owner) {
  try {
    const tmp = `${ownerFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(owner, null, 2), 'utf-8');
    fs.renameSync(tmp, ownerFile);
    return true;
  } catch {
    return false;
  }
}

// ── 陈旧判定 ────────────────────────────────────────────────────────────

/**
 * 持有者是否已失效（可被接管）。
 *
 * 两个条件取并：
 *   ① owner.pid 已死            —— 崩溃 / kill -9，**立即**接管（不等心跳超时）；
 *   ② 心跳超时                  —— 活着但不再刷（挂死 / 磁盘卡住）。
 * 二者都不满足 → 持有者健康，第二个写者必须被拒绝。
 *
 * @returns {{stale:boolean, reason:string, holder:object|null}}
 */
function assessHolder(name, opts = {}) {
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : _staleMs;
  const owner = readOwner(name);
  if (!owner) {
    // 锁目录在但没有 owner.json：可能是抢占方刚 mkdir 还没写完，也可能是上次崩溃在
    // 写之前。按「抢占竞态」处理——由调用方二次核验后决定，不在这里断言健康。
    return { stale: true, reason: 'owner 身份缺失或不可读', holder: null };
  }
  const holder = {
    pid: owner.pid,
    bootId: owner.bootId,
    processLabel: owner.processLabel,
    lease: owner.lease,
    acquiredAt: owner.acquiredAt,
    heartbeatAt: owner.heartbeatAt,
    instanceId: owner.instanceId,
  };
  if (!isPidAlive(owner.pid)) {
    return { stale: true, reason: `持有者进程 pid=${owner.pid} 已不存在`, holder };
  }
  const beat = Number(owner.heartbeatAt);
  if (!Number.isFinite(beat)) {
    return { stale: true, reason: `持有者 pid=${owner.pid} 的心跳时间戳非法`, holder };
  }
  const age = Date.now() - beat;
  if (age > staleMs) {
    return {
      stale: true,
      reason: `持有者 pid=${owner.pid} 心跳超时 ${Math.round(age)}ms > ${staleMs}ms`,
      holder,
    };
  }
  return { stale: false, reason: `持有者 pid=${owner.pid} 健康`, holder };
}

// ── 抢占 ────────────────────────────────────────────────────────────────

function _sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* Atomics 不可用 → 立即重试（抢占窗口本身有上界兜底） */
  }
}

/**
 * 抢占陈旧租约：rm 前**二次核验**，避免与「刚好刷新完心跳的健康持有者」竞态。
 * 与 largeTaskRuntimeStore 的 double-check age 同形状。
 */
function _preemptStale(name, opts = {}) {
  const { lockDir } = leasePaths(name);
  if (!lockDir) {
    return false;
  }
  const first = assessHolder(name, opts);
  if (!first.stale) {
    return false; // 核验期间持有者变健康 → 不抢
  }
  const second = assessHolder(name, opts);
  if (!second.stale) {
    return false;
  }
  try {
    fs.rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false; // rm 失败 → 下一轮重新竞争
  }
}

// ── 对外 API ────────────────────────────────────────────────────────────

/**
 * 获取租约。
 *
 * @param {string} name - 租约名（见 LEASE_NAMES）
 * @param {object} [opts]
 * @param {string} [opts.processLabel] - 给人看的持有者身份（'cli'/'desktop'/…）
 * @param {object} [opts.env]
 * @param {number} [opts.staleMs]
 * @returns {{ok:boolean, lease:object|null, degraded?:boolean, reason?:string, holder?:object}}
 *          ok=false 时**调用方必须拒绝写入**，不得静默继续。
 */
function acquire(name, opts = {}) {
  const o = opts || {};
  if (!name || typeof name !== 'string') {
    return { ok: false, lease: null, reason: '租约名缺失' };
  }
  if (!isEnabled(o.env)) {
    return { ok: true, lease: null, degraded: true };
  }
  const { lockDir, ownerFile } = leasePaths(name);
  if (!lockDir) {
    return {
      ok: false,
      lease: null,
      reason: '无法解析租约目录（dataHome 解析器不可用）——按 fail-closed 拒绝，不静默双写',
    };
  }

  for (let attempt = 1; attempt <= MAX_PREEMPT_ATTEMPTS; attempt += 1) {
    try {
      fs.mkdirSync(lockDir); // 原子创建 = 抢占成功
      const owner = _newOwner(name, o.processLabel);
      _writeOwner(ownerFile, owner);
      const lease = _makeLease(name, owner, o);
      return { ok: true, lease };
    } catch (err) {
      if (err && err.code !== 'EEXIST') {
        return {
          ok: false,
          lease: null,
          reason: `创建租约锁目录失败（${err.code || err.message}）——按 fail-closed 拒绝`,
        };
      }
      // 已有人持有 → 判定是否陈旧
      const verdict = assessHolder(name, { staleMs: o.staleMs });
      if (!verdict.stale) {
        return {
          ok: false,
          lease: null,
          reason: _refusalText(name, verdict.holder),
          holder: verdict.holder,
        };
      }
      if (!_preemptStale(name, { staleMs: o.staleMs })) {
        // 抢占没成功（对方刚好变健康 / rm 失败）→ 再判一次，健康就直接拒
        const recheck = assessHolder(name, { staleMs: o.staleMs });
        if (!recheck.stale) {
          return {
            ok: false,
            lease: null,
            reason: _refusalText(name, recheck.holder),
            holder: recheck.holder,
          };
        }
      }
      _sleepSync(RETRY_SLEEP_MS);
    }
  }
  return {
    ok: false,
    lease: null,
    reason: `租约 ${name} 抢占重试 ${MAX_PREEMPT_ATTEMPTS} 次仍未成功——按 fail-closed 拒绝，不静默双写`,
  };
}

function _refusalText(name, holder) {
  if (!holder) {
    return `租约 ${name} 已被占用但读不到持有者身份——按 fail-closed 拒绝，不静默双写`;
  }
  const label = holder.processLabel || 'unknown';
  return (
    `数据家已被另一进程占用（租约 ${name}）：持有者 pid=${holder.pid}（${label}），` +
    `取得时间 ${holder.acquiredAt || '未知'}。` +
    `为避免双写/状态互相覆盖，本进程拒绝写入。` +
    `请先退出那个进程；若它已崩溃，等心跳超时后本进程会自动接管。` +
    `（逃生门：KHY_OWNER_LEASE=0 可临时关闭租约，但会退回无保护的双写风险）`
  );
}

function _makeLease(name, owner, opts) {
  const { lockDir } = leasePaths(name);
  let stopped = false;
  const beat = () => {
    if (stopped) {
      return;
    }
    owner.heartbeatAt = Date.now();
    const { ownerFile } = leasePaths(name);
    if (ownerFile) {
      _writeOwner(ownerFile, owner);
    }
  };
  // 心跳 interval：unref，绝不因为一个后台定时器把进程吊住不退出。
  const timer = setInterval(beat, _heartbeatMs);
  if (timer && typeof timer.unref === 'function') {
    timer.unref();
  }
  beat(); // 立刻落一次，让「刚拿到」与「心跳超时」之间有完整一个间隔

  return {
    name,
    instanceId: owner.instanceId,
    pid: owner.pid,
    lockDir,
    acquiredAt: owner.acquiredAt,
    /** 立刻刷一次心跳（写路径可调用，省掉等 interval）。 */
    touch: beat,
    /** 释放：先停心跳再删锁目录。幂等。 */
    release() {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        clearInterval(timer);
      } catch {
        /* best-effort */
      }
      try {
        fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {
        /* best-effort：残留由陈旧抢占接管 */
      }
    },
  };
}

/**
 * 校验「我仍然是这个租约的持有者」。
 *
 * 热路径每次写入前调用。判据是 `owner.instanceId === lease.instanceId`——
 * 比 PID 精确：PID 被回收后，新进程会拿到同一个 pid，但 instanceId 不同。
 *
 * @param {object} lease - acquire() 返回的 lease（null = 门控降级，恒 ok）
 * @returns {{ok:boolean, reason?:string, holder?:object}}
 */
function assertStillOwner(lease, opts = {}) {
  if (!lease) {
    return { ok: true }; // 门控降级：无租约即无校验
  }
  const owner = readOwner(lease.name);
  if (!owner) {
    return {
      ok: false,
      reason: `租约 ${lease.name} 的持有者身份已消失（被接管或锁目录被删）——停止写入，避免双写`,
    };
  }
  if (owner.instanceId !== lease.instanceId) {
    return {
      ok: false,
      reason:
        `租约 ${lease.name} 已被接管：现持有者 pid=${owner.pid}（${owner.processLabel || 'unknown'}），` +
        `本进程（pid=${lease.pid}）不再是写者——停止写入，避免双写`,
      holder: owner,
    };
  }
  return { ok: true };
}

/**
 * 测试/运维辅助：列出当前租约根目录下的锁目录名。
 * @returns {string[]}
 */
function listLocks() {
  const dir = leaseDir();
  if (!dir) {
    return [];
  }
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(LOCK_SUFFIX))
      .sort();
  } catch {
    return [];
  }
}

/** 测试辅助：重置可调参数到默认值。 */
function _resetForTests() {
  _staleMs = DEFAULT_STALE_MS;
  _heartbeatMs = DEFAULT_HEARTBEAT_MS;
  _instanceCounter = 0;
}

module.exports = {
  LEASE_DIR_NAME,
  LOCK_SUFFIX,
  OWNER_FILE,
  LEASE_NAMES,
  DEFAULT_STALE_MS,
  DEFAULT_HEARTBEAT_MS,
  leaseDir,
  leasePaths,
  isEnabled,
  isPidAlive,
  instanceId,
  readOwner,
  assessHolder,
  acquire,
  assertStillOwner,
  listLocks,
  _resetForTests,
};
