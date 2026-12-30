/**
 * Task Board — SQLite-backed shared task list for coordinator & workers.
 *
 * 借鉴 Hermes Agent kanban_db.py:
 * - SQLite WAL + BEGIN IMMEDIATE 实现 CAS 原子认领
 * - 7 状态 Kanban 状态机: triage → todo → ready → running → blocked/done → archived
 * - 父子任务链 (parent_id) + 依赖检查
 * - claim_lock + claim_expires 防止僵尸认领
 * - consecutive_failures + max_retries → dead_letter
 *
 * 保持文件级 API 向后兼容，底层从 JSON 文件迁移到 SQLite。
 */
'use strict';

const crypto = require('crypto');
const path = require('path');

// ── State Constants ──

const STATUS = Object.freeze({
  TRIAGE: 'triage',
  TODO: 'todo',
  READY: 'ready',
  RUNNING: 'running',
  BLOCKED: 'blocked',
  DONE: 'done',
  ARCHIVED: 'archived',
  // Terminal state for tasks abandoned after exhausting automatic retries
  // (e.g. repeated zombie-worker reaps). Distinct from BLOCKED, which is
  // recoverable once the blocking condition clears.
  DEAD_LETTER: 'dead_letter',
  // Legacy compat
  PENDING: 'pending',
  CLAIMED: 'claimed',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

// Legacy status → canonical status mapping
const LEGACY_TO_CANONICAL = {
  pending: STATUS.READY,
  claimed: STATUS.RUNNING,
  completed: STATUS.DONE,
  failed: STATUS.BLOCKED,
};

const CANONICAL_TO_LEGACY = {
  [STATUS.TRIAGE]: 'pending',
  [STATUS.TODO]: 'pending',
  [STATUS.READY]: 'pending',
  [STATUS.RUNNING]: 'claimed',
  [STATUS.BLOCKED]: 'failed',
  [STATUS.DONE]: 'completed',
  [STATUS.ARCHIVED]: 'completed',
  [STATUS.DEAD_LETTER]: 'failed',
};

const DEFAULT_CLAIM_TTL_MS = 300_000; // 5 分钟认领过期
const DEFAULT_MAX_RETRIES = 3;

let _db = null;
const _stmts = {};
let _available = false;

// ── 单写者租约（ownerLease，对标 mcode runtime-owner-leases/）─────────────
// 为什么要它：`_initDb` 下面的有界重试只为「启动瞬间的短暂锁」而设；两个进程
// **长时间**同开 taskboard.db 时，3 次 SQLITE_BUSY 重试耗尽后整块禁用，且期间
// 两边都在写同一个库。租约把「能不能开库」这个判断前移到 `new Database()` 之前：
// 拿不到租约的进程**一次都不尝试开库**（重试次数 0），并拿到一条可读的拒绝原因。
//
// 只做仲裁，不动存储形态：SQLite / WAL / 文件回退全部保持原样。
let _lease = null;
let _leaseRefusal = null;

/** 取任务库的单写者租约。幂等；返回 {ok, degraded?}。 */
function _acquireBoardLease() {
  if (_lease) {
    return { ok: true };
  }
  try {
    const ownerLease = require('../services/ownerLease');
    const r = ownerLease.acquire(ownerLease.LEASE_NAMES.TASKBOARD_WRITER, {
      processLabel: 'taskboard',
    });
    if (r.ok && r.lease) {
      _lease = r.lease;
      _leaseRefusal = null;
      return { ok: true };
    }
    if (r.degraded) {
      return { ok: true, degraded: true }; // 门控关 → 无租约，行为与今日一致
    }
    _leaseRefusal = r.reason || '租约获取失败';
    return { ok: false, reason: _leaseRefusal };
  } catch (err) {
    // 租约模块不可用 → 不静默放行：记下原因并按「拿不到」处理（fail-closed），
    // 与「模块可用但租约被占」走同一条拒绝路径。
    _leaseRefusal = `租约模块不可用（${(err && err.message) || err}）——按 fail-closed 拒绝开库`;
    return { ok: false, reason: _leaseRefusal };
  }
}

/** 释放租约（closeDb 时调）。幂等。 */
function _releaseBoardLease() {
  if (!_lease) {
    return;
  }
  try {
    _lease.release();
  } catch {
    /* best-effort */
  }
  _lease = null;
}

/** 租约现状（供 /status 与测试观测）。 */
function getLeaseStatus() {
  return {
    held: !!_lease,
    owner: _lease
      ? { pid: _lease.pid, instanceId: _lease.instanceId, acquiredAt: _lease.acquiredAt }
      : null,
    refusal: _leaseRefusal,
  };
}

// ── Database ──

function _dbPath() {
  try {
    const dataHome = require('../utils/dataHome');
    // 文件级路径必须走 resolveDataPath（只算路径、不建末级）：旧写法
    // getDataDir('taskboard.db') 会把「文件」当目录建出来，全新数据家里 SQLite
    // 随后永久报 unable to open database file —— 见 dataHome.getProjectDataPath
    // 头注释记载的同一坑。父目录由下面补建。
    const rel =
      (dataHome.DATA_PATHS && dataHome.DATA_PATHS['taskboard.db']) ||
      'T0-authoritative/state/taskboard.db';
    const target = dataHome.resolveDataPath(...String(rel).split('/'));
    try {
      require('fs').mkdirSync(path.dirname(target), { recursive: true });
    } catch {
      /* best-effort：真正的错误交给 open 抛 */
    }
    return target;
  } catch {
    const os = require('os');
    const dir = path.join(os.homedir(), '.khyquant');
    const fs = require('fs');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ok */
    }
    return path.join(dir, 'taskboard.db');
  }
}

/**
 * Add a column to the tasks table when an older database predates it.
 * Idempotent and fail-soft: a duplicate column error means we are already
 * migrated, any other failure degrades to the pre-migration behaviour.
 * @param {string} name
 * @param {string} ddl - Column definition, e.g. 'INTEGER DEFAULT 0'
 */
function _addColumnIfMissing(name, ddl) {
  try {
    const cols = _db.prepare('PRAGMA table_info(tasks)').all();
    if (cols.some((c) => c.name === name)) {
      return;
    }
    _db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
  } catch {
    /* best-effort migration */
  }
}

function _initDb() {
  if (_db) {
    return _available;
  }

  let Database;
  try {
    Database = require('../config/sqlite-adapter');
  } catch {
    _available = false;
    return false;
  }

  // 单写者租约前置于开库：拿不到就不 new Database（于是 SQLITE_BUSY 重试次数为 0，
  // 而不是「重试 3 次后禁用」）。拒绝原因经 getLeaseStatus() 可读。
  //
  // 历史坏数据的隔离先于租约：旧版 _dbPath 用 getDataDir 可能把 taskboard.db
  // 建成同名目录，SQLite 会永久报 unable to open database file。只隔离不删除
  // （LAYOUT-004），名字带时间戳，人工可原路撤回。
  try {
    const fs = require('fs');
    const dbFile = _dbPath();
    if (fs.statSync(dbFile).isDirectory()) {
      fs.renameSync(dbFile, `${dbFile}.dir-backup-${Date.now()}`);
    }
  } catch {
    /* 目标不存在 / 不可读 → 交给 open 报错 */
  }
  const leaseGate = _acquireBoardLease();
  if (!leaseGate.ok) {
    _available = false;
    return false;
  }

  // Bounded retry: two processes opening the shared taskboard.db at the same
  // time can hit SQLITE_BUSY on open/DDL. Retry a bounded number of times so a
  // brief startup lock succeeds instead of permanently disabling the board.
  // （租约生效后这条只剩「启动瞬间的短暂锁」一种触发场景；长时间双开已被租约挡在
  //  上面，根本走不到这里。）
  const MAX_OPEN_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_OPEN_ATTEMPTS; attempt += 1) {
    try {
      _db = new Database(_dbPath());
      _db.pragma('journal_mode = WAL');
      _db.pragma('synchronous = NORMAL');
    // Lower auto-checkpoint threshold (pages) to prevent unbounded WAL growth
    _db.pragma('wal_autocheckpoint = 256');

    _db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        assignee TEXT,
        priority TEXT NOT NULL DEFAULT 'medium',
        parent_id TEXT,
        dependencies TEXT DEFAULT '[]',
        claim_lock TEXT,
        claim_expires REAL,
        consecutive_failures INTEGER DEFAULT 0,
        max_retries INTEGER DEFAULT ${DEFAULT_MAX_RETRIES},
        retry_count INTEGER DEFAULT 0,
        retry_after INTEGER,
        result TEXT,
        skills TEXT DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        started_at INTEGER,
        FOREIGN KEY (parent_id) REFERENCES tasks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);

      CREATE TABLE IF NOT EXISTS task_runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        result TEXT,
        FOREIGN KEY (task_id) REFERENCES tasks(id)
      );
    `);

    // Migrate boards created before the auto-retry columns existed.
    _addColumnIfMissing('retry_count', 'INTEGER DEFAULT 0');
    _addColumnIfMissing('retry_after', 'INTEGER');

    // Prepare statements
    _stmts.insert = _db.prepare(`
      INSERT INTO tasks (id, title, description, status, assignee, priority, parent_id,
                         dependencies, max_retries, skills, created_at, updated_at)
      VALUES (@id, @title, @description, @status, @assignee, @priority, @parentId,
              @dependencies, @maxRetries, @skills, @createdAt, @updatedAt)
    `);

    _stmts.get = _db.prepare('SELECT * FROM tasks WHERE id = ?');

    // DB-02：更新的 CAS 版本 —— 以「读到的当前状态」为条件写回。并发方改了状态
    // 时 changes===0，调用方重读后重试，绝不把别人刚写的状态回滚（旧版是全列
    // 读-改-写、WHERE 只有主键，会把并发写入的 status/result/claim_lock 一起覆盖）。
    _stmts.updateGuarded = _db.prepare(`
      UPDATE tasks SET title=@title, description=@description, status=@status,
        assignee=@assignee, priority=@priority, dependencies=@dependencies,
        result=@result, updated_at=@updatedAt, completed_at=@completedAt,
        started_at=@startedAt, claim_lock=@claimLock, claim_expires=@claimExpires,
        consecutive_failures=@consecutiveFailures
      WHERE id = @id AND status = @expectedStatus
    `);

    // DB-02：终态迁移只允许从活动态进入。旧版 complete/fail 走全列读-改-写、
    // 没有状态守卫 —— done 被 requeue 改回 ready（重复执行）、blocked 被改回
    // ready（绕过重试预算）、done 被 dead_letter 覆盖（产出丢弃）。
    _stmts.complete = _db.prepare(`
      UPDATE tasks
      SET status='done', result=@result, completed_at=@completedAt, updated_at=@now
      WHERE id=@id AND status='running'
    `);
    _stmts.fail = _db.prepare(`
      UPDATE tasks
      SET status=@status, claim_lock=NULL, claim_expires=NULL,
          result=@result, completed_at=@completedAt,
          consecutive_failures=@consecutiveFailures, updated_at=@now
      WHERE id=@id AND status IN ('running','ready')
    `);

    // CAS 认领: BEGIN IMMEDIATE + WHERE status='ready' AND claim_lock IS NULL
    // retry_after 是重试抖动窗口——刚被 zombie reap 重新入队的任务在窗口内不可认领，
    // 避免立刻撞上同一个阻塞源。
    _stmts.claim = _db.prepare(`
      UPDATE tasks
      SET status='running', claim_lock=@claimLock, claim_expires=@claimExpires,
          assignee=@assignee, started_at=COALESCE(started_at, @now), updated_at=@now
      WHERE id=@id AND status='ready' AND claim_lock IS NULL
        AND (retry_after IS NULL OR retry_after <= @now)
    `);

    // Zombie reap → 重新入队 (retry_count+1，retry_after 抖动窗口)
    // DB-02：只允许 running → ready。没有这条守卫时，已 done 的任务会被僵尸
    // 回收改回 ready 并重复执行，blocked 的任务会被改回 ready 绕过重试预算。
    _stmts.requeue = _db.prepare(`
      UPDATE tasks
      SET status='ready', claim_lock=NULL, claim_expires=NULL, assignee=NULL,
          retry_count=COALESCE(retry_count,0)+1, retry_after=@retryAfter,
          result=@result, completed_at=NULL, updated_at=@now
      WHERE id=@id AND status='running'
    `);

    // 放弃任务 (重试次数耗尽) → dead_letter 终态
    // DB-02：只允许 running/ready → dead_letter，绝不覆盖 done 的产出。
    _stmts.deadLetterOne = _db.prepare(`
      UPDATE tasks
      SET status='dead_letter', claim_lock=NULL, claim_expires=NULL,
          result=@result, completed_at=@now, updated_at=@now
      WHERE id=@id AND status IN ('running','ready')
    `);

    _stmts.insertRun = _db.prepare(`
      INSERT INTO task_runs (id, task_id, agent, started_at) VALUES (@id, @taskId, @agent, @startedAt)
    `);

    _stmts.list = _db.prepare('SELECT * FROM tasks ORDER BY priority ASC, created_at ASC');
    _stmts.listByStatus = _db.prepare(
      'SELECT * FROM tasks WHERE status = ? ORDER BY priority ASC, created_at ASC'
    );
    _stmts.listByAssignee = _db.prepare(
      'SELECT * FROM tasks WHERE assignee = ? ORDER BY priority ASC, created_at ASC'
    );
    _stmts.listByParent = _db.prepare(
      'SELECT * FROM tasks WHERE parent_id = ? ORDER BY created_at ASC'
    );

    _stmts.cleanOld = _db.prepare(`
      DELETE FROM tasks WHERE status IN ('done','archived') AND completed_at < ?
    `);

    _stmts.expireStaleClaims = _db.prepare(`
      UPDATE tasks SET status='ready', claim_lock=NULL, claim_expires=NULL,
        consecutive_failures=consecutive_failures+1, updated_at=?
      WHERE status='running' AND claim_expires IS NOT NULL AND claim_expires < ?
    `);

    _stmts.deadLetter = _db.prepare(`
      UPDATE tasks SET status='blocked', updated_at=?
      WHERE status='ready' AND consecutive_failures >= max_retries
    `);

    _available = true;
    // 启动恢复：首次打开 taskboard.db 就把「claim 已过期但仍卡在 running」的任务
    // 放回 ready。此前这条清理只挂在 listTasks() 上 —— 重启后没人列看板，任务就
    // 永久卡 running（worker 注册表是进程内的，重启后无人 reap）。幂等：活跃 claim
    // 未过期，不会被别的进程抢走。
    try {
      const now = Date.now();
      _stmts.expireStaleClaims.run(now, now);
      _stmts.deadLetter.run(now);
    } catch {
      /* 恢复失败不阻塞开库 */
    }
    _registerShutdownHook();
    return true;
  } catch (err) {
    _db = null;
    if (_isBusyError(err) && attempt < MAX_OPEN_ATTEMPTS) {
      _busyBackoff(attempt);
      continue; // transient lock — retry the open/DDL (bounded)
    }
    _available = false;
    return false;
  }
  }

  _available = false;
  return false;
}

// True when an error is a transient SQLite busy/lock (retryable), as opposed to
// a hard failure (missing adapter, bad path) that should disable the board.
function _isBusyError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
  if (code.startsWith('SQLITE_')) return false; // other SQLITE_* are not busy
  const msg = String(err.message || '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database is busy');
}

// Short, bounded backoff between busy retries. Synchronous (init is sync); kept
// tiny so a contended open never blocks the event loop meaningfully.
function _busyBackoff(attempt) {
  const ms = Math.min(50 * attempt, 200);
  try {
    const buf = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(buf), 0, 0, ms);
  } catch {
    /* Atomics.wait unavailable — proceed without a pause */
  }
}

function _newId() {
  return 't_' + crypto.randomBytes(8).toString('hex');
}

// Observability hook — mirror board mutations into the append-only event log.
// Fail-soft by contract: never throws, never alters task-board behavior or
// return values (末尾埋点). eventLog itself is fail-soft; the extra try/catch
// guards the require() so a missing module can't disrupt the coordinator.
function _emitTaskEvent(type, data) {
  try {
    const traceId = data && (data.id || data.taskId || null);
    require('../observability/eventLog').append({
      type,
      source: 'taskBoard',
      traceId,
      payload: data,
    });
  } catch {
    /* fail-soft: observability must never break the task board */
  }
}

function _parseJson(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function _toRecord(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status,
    assignee: row.assignee,
    priority: row.priority,
    parentId: row.parent_id,
    dependencies: _parseJson(row.dependencies, []),
    claimLock: row.claim_lock,
    claimExpires: row.claim_expires,
    consecutiveFailures: row.consecutive_failures,
    maxRetries: row.max_retries,
    retryCount: row.retry_count || 0,
    retryAfter: row.retry_after || null,
    result: row.result,
    skills: _parseJson(row.skills, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    startedAt: row.started_at,
  };
}

// ── CRUD Operations ──

/**
 * Create a new task.
 * @param {object} task
 * @param {string} task.description
 * @param {string} [task.title]
 * @param {string} [task.assignee]
 * @param {string[]} [task.dependencies] - IDs of tasks that must complete first
 * @param {string} [task.priority] - low/medium/high
 * @param {string} [task.parentId] - Parent task ID
 * @param {string} [task.status] - Initial status (default: ready)
 * @returns {object} Created task with id
 */
function createTask(task) {
  if (!_initDb()) {
    // Fallback: 文件模式 (向后兼容)
    const rec = _createTaskFile(task);
    _emitTaskEvent('task.created', rec);
    return rec;
  }

  const id = _newId();
  const now = Date.now();
  // 将 legacy 'pending' 映射为 'ready'
  const status = LEGACY_TO_CANONICAL[task.status] || task.status || STATUS.READY;

  _stmts.insert.run({
    id,
    title: task.title || task.description || '',
    description: task.description || '',
    status,
    assignee: task.assignee || null,
    priority: task.priority || 'medium',
    parentId: task.parentId || null,
    dependencies: JSON.stringify(task.dependencies || []),
    maxRetries: task.maxRetries || DEFAULT_MAX_RETRIES,
    skills: JSON.stringify(task.skills || []),
    createdAt: now,
    updatedAt: now,
  });

  const created = _toRecord(_stmts.get.get(id));
  _emitTaskEvent('task.created', created);
  return created;
}

function getTask(id) {
  if (!_initDb()) {
    return _getTaskFile(id);
  }
  return _toRecord(_stmts.get.get(id));
}

function updateTask(id, updates) {
  if (!_initDb()) {
    return _updateTaskFile(id, updates);
  }

  // DB-02：以读到的状态为 CAS 条件写回；并发改动导致 changes===0 时重读重试
  // （有界），绝不把别人刚写的状态/结果回滚。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = _stmts.get.get(id);
    if (!existing) {
      return null;
    }

    const now = Date.now();
    // 将 legacy status 映射为 canonical
    let status = updates.status || existing.status;
    if (LEGACY_TO_CANONICAL[status]) {
      status = LEGACY_TO_CANONICAL[status];
    }

    const info = _stmts.updateGuarded.run({
      id,
      expectedStatus: existing.status,
      title: updates.title || existing.title,
      description: updates.description || existing.description,
      status,
      assignee: updates.assignee !== undefined ? updates.assignee : existing.assignee,
      priority: updates.priority || existing.priority,
      dependencies: updates.dependencies
        ? JSON.stringify(updates.dependencies)
        : existing.dependencies,
      result: updates.result !== undefined ? updates.result : existing.result,
      updatedAt: now,
      completedAt: updates.completedAt || existing.completed_at,
      startedAt: updates.startedAt || existing.started_at,
      claimLock: updates.claimLock !== undefined ? updates.claimLock : existing.claim_lock,
      claimExpires:
        updates.claimExpires !== undefined ? updates.claimExpires : existing.claim_expires,
      consecutiveFailures:
        updates.consecutiveFailures !== undefined
          ? updates.consecutiveFailures
          : existing.consecutive_failures,
    });
    if (info.changes === 1) {
      return _toRecord(_stmts.get.get(id));
    }
    // 状态在读出后被别人改了：重读后按新的当前状态重放这次更新
  }

  // 三次都撞车：返回最新行（本次更新未生效，调用方可据此判断）
  return _toRecord(_stmts.get.get(id));
}

/**
 * 启动恢复的显式入口：把 claim 已过期却仍停在 running 的任务放回 ready，并把
 * 重试预算耗尽的任务转 blocked。
 *
 * `_initDb()` 首次打开库时已自动跑过一次（重启即恢复）；这个导出供测试、运维
 * 手动触发，以及将来接入周期性巡检 —— 不要把它当成 `listTasks()` 的替代，
 * 后者顺带清理只是历史副作用，不是可靠恢复路径。
 * @returns {{ok:boolean, recovered:number}}
 */
function recoverStaleClaims() {
  if (!_initDb()) {
    return { ok: false, recovered: 0 };
  }
  try {
    const now = Date.now();
    const res = _stmts.expireStaleClaims.run(now, now);
    _stmts.deadLetter.run(now);
    return { ok: true, recovered: res.changes || 0 };
  } catch {
    return { ok: false, recovered: 0 };
  }
}

function listTasks(filter = {}) {
  if (!_initDb()) {
    return _listTasksFile(filter);
  }

  // 先清理过期认领 + dead letter
  const now = Date.now();
  try {
    _stmts.expireStaleClaims.run(now, now);
    _stmts.deadLetter.run(now);
  } catch {
    /* non-fatal */
  }

  let rows;
  if (filter.status) {
    const canonical = LEGACY_TO_CANONICAL[filter.status] || filter.status;
    rows = _stmts.listByStatus.all(canonical);
  } else if (filter.assignee) {
    rows = _stmts.listByAssignee.all(filter.assignee);
  } else {
    rows = _stmts.list.all();
  }

  return rows.map(_toRecord);
}

/**
 * CAS 原子认领 (借鉴 Hermes Agent kanban_db.py claim_task).
 * BEGIN IMMEDIATE + WHERE status='ready' AND claim_lock IS NULL
 *
 * @param {string} id
 * @param {string} workerId
 * @param {object} [opts]
 * @param {number} [opts.claimTtlMs] - 认领过期时间 (默认 5 分钟)
 * @returns {boolean} true if claim succeeded
 */
function claimTask(id, workerId, opts = {}) {
  if (!_initDb()) {
    const ok = _claimTaskFile(id, workerId, opts);
    _emitTaskEvent('task.claimed', { id, workerId, ok });
    return ok;
  }

  const now = Date.now();
  const ttl = opts.claimTtlMs || DEFAULT_CLAIM_TTL_MS;
  const claimLock = `${workerId}:${crypto.randomBytes(4).toString('hex')}`;

  // 先检查依赖
  const task = _stmts.get.get(id);
  if (!task) {
    return false;
  }

  const deps = _parseJson(task.dependencies, []);
  if (deps.length > 0) {
    for (const depId of deps) {
      const dep = _stmts.get.get(depId);
      if (!dep || dep.status !== 'done') {
        return false;
      }
    }
  }

  // 检查父任务
  if (task.parent_id) {
    const parent = _stmts.get.get(task.parent_id);
    if (parent && parent.status !== 'running' && parent.status !== 'done') {
      return false;
    }
  }

  // CAS: 在事务中执行
  const txn = _db.transaction(() => {
    const result = _stmts.claim.run({
      id,
      claimLock,
      claimExpires: now + ttl,
      assignee: workerId,
      now,
    });

    if (result.changes !== 1) {
      return false;
    }

    // 记录 task_run
    _stmts.insertRun.run({
      id: crypto.randomBytes(8).toString('hex'),
      taskId: id,
      agent: workerId,
      startedAt: now,
    });

    return true;
  });

  const ok = txn();
  _emitTaskEvent('task.claimed', { id, workerId, ok });
  return ok;
}

/**
 * Evidence gate in front of DONE — the coordinator lane's counterpart to hq's
 * `review → done` hard gate.
 *
 * hq demands a non-empty evidence directory plus machine-checkable criteria
 * before a task may flip to done (hqStore.reviewDoneBlockers, enforced on the
 * write path in cli/handlers/hq.js). This lane used to write done for any
 * non-null result, so "an AI self-report", "an empty string" and "a canned
 * dispatch acknowledgement" were indistinguishable from finished work. Two
 * narrow criteria, both required:
 *   1. non-empty result — there is output to audit;
 *   2. zero hallucination hits — nothing was claimed that does not exist.
 *
 * Pure function: judging and routing stay separate, so the caller decides
 * completeTask vs failTask/requeue from `ok`. completeTask runs the same gate
 * internally — the store does not trust the caller's own judgement.
 *
 * @param {string} result - the completion result about to be persisted
 * @param {{hallucinations?: Array<{type:string,target:string,detail:string}>}} [opts]
 * @returns {{ok: boolean, reason: string}}
 */
function completionGate(result, opts = {}) {
  const text = result == null ? '' : String(result);
  if (!text.trim()) {
    return { ok: false, reason: '完成证据为空：没有可核对的产出，不标记 done' };
  }
  const hits = Array.isArray(opts.hallucinations) ? opts.hallucinations : [];
  if (hits.length > 0) {
    const detail = hits.map((h) => (h && h.detail) || String(h)).join('; ');
    return { ok: false, reason: `幻觉检测命中 ${hits.length} 项：${detail}` };
  }
  return { ok: true, reason: '' };
}

function completeTask(id, result, opts = {}) {
  const gate = completionGate(result, opts);
  if (!gate.ok) {
    _emitTaskEvent('task.complete_rejected', { id, reason: gate.reason });
    return null;
  }

  if (!_initDb()) {
    const existing = _getTaskFile(id);
    if (!existing) {
      return null;
    }
    const current = LEGACY_TO_CANONICAL[existing.status] || existing.status;
    if (current !== STATUS.RUNNING) {
      // DB-02：JSON 回退路径同样只允许 running → done
      _emitTaskEvent('task.complete_rejected', {
        id,
        reason: `任务不在 running 状态（当前 ${current}），拒绝标记完成`,
      });
      return null;
    }
    const rec = _updateTaskFile(id, { status: STATUS.DONE, result, completedAt: Date.now() });
    _emitTaskEvent('task.completed', rec || { id, result });
    return rec;
  }

  const now = Date.now();
  // DB-02：CAS —— 只允许 running → done；0 行意味着任务已结束/未认领，不得覆盖
  const info = _stmts.complete.run({ id, result, completedAt: now, now });
  if (info.changes !== 1) {
    _emitTaskEvent('task.complete_rejected', {
      id,
      reason: '任务不在 running 状态（可能已结束或未被认领），拒绝标记完成',
    });
    return null;
  }
  const rec = _toRecord(_stmts.get.get(id));
  _emitTaskEvent('task.completed', rec || { id, result });
  return rec;
}

function failTask(id, error) {
  if (!_initDb()) {
    const existing = _getTaskFile(id);
    if (!existing) {
      return null;
    }
    const current = LEGACY_TO_CANONICAL[existing.status] || existing.status;
    if (current === STATUS.DONE || current === STATUS.DEAD_LETTER || current === STATUS.BLOCKED) {
      // DB-02：终态不得被失败路径逆转
      _emitTaskEvent('task.failed_rejected', {
        id,
        reason: `任务已在终态（${current}），拒绝改写`,
      });
      return null;
    }
    const rec = _updateTaskFile(id, { status: 'failed', result: error, completedAt: Date.now() });
    _emitTaskEvent('task.failed', rec || { id, error });
    return rec;
  }

  const existing = _stmts.get.get(id);
  if (!existing) {
    return null;
  }

  const failures = (existing.consecutive_failures || 0) + 1;
  const status =
    failures >= (existing.max_retries || DEFAULT_MAX_RETRIES) ? STATUS.BLOCKED : STATUS.READY;
  const now = Date.now();

  // DB-02：CAS —— 只允许 running/ready → ready|blocked；终态（done/blocked/
  // dead_letter）一律 0 行，不会被失败路径改写。
  const info = _stmts.fail.run({
    id,
    status,
    result: error || null,
    completedAt: status === STATUS.BLOCKED ? now : null,
    consecutiveFailures: failures,
    now,
  });
  if (info.changes !== 1) {
    _emitTaskEvent('task.failed_rejected', {
      id,
      reason: `任务不在活动态（当前 ${existing.status}），拒绝改写`,
    });
    return null;
  }

  const rec = _toRecord(_stmts.get.get(id));
  _emitTaskEvent('task.failed', rec || { id, error, status });
  return rec;
}

/**
 * 重新入队一个被自动回收的任务 (zombie worker reap / 崩溃恢复)。
 * retry_count 自增，retry_after 设为抖动窗口末端——窗口内 claimTask 拒绝认领，
 * 避免重试立刻撞上同一个阻塞源。
 *
 * @param {string} id
 * @param {object} [opts]
 * @param {string} [opts.reason] - 重新入队原因 (写入 result 供排查)
 * @param {number} [opts.delayMs=0] - 抖动延迟，任务在此之后才可被认领
 * @returns {object|null} 更新后的任务，任务不存在时返回 null
 */
function requeueTask(id, opts = {}) {
  const delayMs = Number(opts.delayMs) > 0 ? Number(opts.delayMs) : 0;
  const now = Date.now();
  const retryAfter = delayMs > 0 ? now + delayMs : null;

  if (!_initDb()) {
    const task = _getTaskFile(id);
    if (!task) {
      return null;
    }
    const current = LEGACY_TO_CANONICAL[task.status] || task.status;
    // DB-02：JSON 回退路径同样只允许 running → pending
    if (current !== STATUS.RUNNING) {
      _emitTaskEvent('task.requeue_rejected', {
        id,
        reason: `任务不在 running 状态（当前 ${current}），拒绝重排队`,
      });
      return null;
    }
    const rec = _updateTaskFile(id, {
      status: 'pending',
      assignee: null,
      result: opts.reason || null,
      completedAt: null,
      retryCount: (task.retryCount || 0) + 1,
      retryAfter,
    });
    _emitTaskEvent('task.requeued', rec || { id, retryAfter });
    return rec;
  }

  if (!_stmts.get.get(id)) {
    return null;
  }
  // DB-02：CAS —— 只允许 running → ready。0 行意味着任务已结束（done）或已被
  // 封锁（blocked），不得逆转权威状态。
  const info = _stmts.requeue.run({ id, retryAfter, result: opts.reason || null, now });
  if (info.changes !== 1) {
    _emitTaskEvent('task.requeue_rejected', {
      id,
      reason: '任务不在 running 状态（可能已完成或已封锁），拒绝重排队',
    });
    return null;
  }

  const rec = _toRecord(_stmts.get.get(id));
  _emitTaskEvent('task.requeued', rec || { id, retryAfter });
  return rec;
}

/**
 * 将任务标记为 dead_letter 终态 (自动重试次数耗尽，放弃)。
 * @param {string} id
 * @param {string} [reason] - 放弃原因，写入 result
 * @returns {object|null} 更新后的任务，任务不存在时返回 null
 */
function deadLetterTask(id, reason) {
  const now = Date.now();

  if (!_initDb()) {
    const task = _getTaskFile(id);
    if (!task) {
      return null;
    }
    const current = LEGACY_TO_CANONICAL[task.status] || task.status;
    // DB-02：终态不得被改写（done 的产出不许被 dead_letter 覆盖丢弃）
    if (current === STATUS.DONE || current === STATUS.DEAD_LETTER) {
      _emitTaskEvent('task.dead_letter_rejected', {
        id,
        reason: `任务已在终态（${current}），拒绝改写`,
      });
      return null;
    }
    const rec = _updateTaskFile(id, {
      status: STATUS.DEAD_LETTER,
      result: reason || null,
      completedAt: now,
    });
    _emitTaskEvent('task.dead_letter', rec || { id, reason });
    return rec;
  }

  if (!_stmts.get.get(id)) {
    return null;
  }
  // DB-02：CAS —— 只允许 running/ready → dead_letter
  const info = _stmts.deadLetterOne.run({ id, result: reason || null, now });
  if (info.changes !== 1) {
    _emitTaskEvent('task.dead_letter_rejected', {
      id,
      reason: '任务不在 running/ready 状态（可能已完成），拒绝改写成 dead_letter',
    });
    return null;
  }

  const rec = _toRecord(_stmts.get.get(id));
  _emitTaskEvent('task.dead_letter', rec || { id, reason });
  return rec;
}

/**
 * 获取子任务列表.
 * @param {string} parentId
 * @returns {object[]}
 */
function getChildTasks(parentId) {
  if (!_initDb()) {
    return [];
  }
  return _stmts.listByParent.all(parentId).map(_toRecord);
}

function cleanup(olderThanMs = 3600000) {
  if (!_initDb()) {
    return _cleanupFile(olderThanMs);
  }
  const cutoff = Date.now() - olderThanMs;
  const result = _stmts.cleanOld.run(cutoff);
  return result.changes;
}

// ── File-based fallback (向后兼容，SQLite 不可用时) ──

function _tasksDir() {
  const { getDataDir } = require('../utils/dataHome');
  return getDataDir('tasks');
}

function _taskPath(id) {
  return path.join(_tasksDir(), `${id}.json`);
}

function _createTaskFile(task) {
  const fs = require('fs');
  const id = 't-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');
  const record = {
    id,
    description: task.description,
    status: 'pending',
    assignee: task.assignee || null,
    dependencies: task.dependencies || [],
    priority: task.priority || 'medium',
    result: null,
    retryCount: 0,
    retryAfter: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    completedAt: null,
  };
  fs.writeFileSync(_taskPath(id), JSON.stringify(record, null, 2), 'utf-8');
  return record;
}

function _getTaskFile(id) {
  const fs = require('fs');
  try {
    return JSON.parse(fs.readFileSync(_taskPath(id), 'utf-8'));
  } catch {
    return null;
  }
}

function _updateTaskFile(id, updates) {
  const fs = require('fs');
  const task = _getTaskFile(id);
  if (!task) {
    return null;
  }
  Object.assign(task, updates, { updatedAt: Date.now() });
  fs.writeFileSync(_taskPath(id), JSON.stringify(task, null, 2), 'utf-8');
  return task;
}

function _listTasksFile(filter = {}) {
  const fs = require('fs');
  const dir = _tasksDir();
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const tasks = [];
  for (const file of files) {
    try {
      const task = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8'));
      if (filter.status && task.status !== filter.status) {
        continue;
      }
      if (filter.assignee && task.assignee !== filter.assignee) {
        continue;
      }
      tasks.push(task);
    } catch {
      /* skip */
    }
  }
  const po = { high: 0, medium: 1, low: 2 };
  tasks.sort((a, b) => (po[a.priority] ?? 1) - (po[b.priority] ?? 1) || a.createdAt - b.createdAt);
  return tasks;
}

function _claimTaskFile(id, workerId, opts = {}) {
  const task = _getTaskFile(id);
  if (!task || task.status !== 'pending') {
    return false;
  }
  // Retry jitter window: a just-requeued task is not claimable yet.
  if (task.retryAfter && Date.now() < task.retryAfter) {
    return false;
  }
  if (task.dependencies && task.dependencies.length > 0) {
    for (const depId of task.dependencies) {
      const dep = _getTaskFile(depId);
      if (!dep || dep.status !== 'completed') {
        return false;
      }
    }
  }
  task.status = 'claimed';
  task.assignee = workerId;
  task.updatedAt = Date.now();
  const fs = require('fs');
  fs.writeFileSync(_taskPath(id), JSON.stringify(task, null, 2), 'utf-8');
  return true;
}

function _cleanupFile(olderThanMs = 3600000) {
  const fs = require('fs');
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  const tasks = _listTasksFile();
  for (const task of tasks) {
    if ((task.status === 'completed' || task.status === 'failed') && task.completedAt < cutoff) {
      try {
        fs.unlinkSync(_taskPath(task.id));
        removed++;
      } catch {
        /* ok */
      }
    }
  }
  return removed;
}

// ── Graceful close (WAL normal-close hook) ───────────────────────────
// The persistent taskboard.db connection is opened in WAL mode at init
// and would otherwise stay open until process exit, leaving -wal/-shm
// sidecars orphaned after a crash or kill. A clean shutdown truncates
// the WAL and closes the connection so no sidecar outlives the main db.

let _closeHookRegistered = false;

/**
 * Gracefully close the taskboard DB: truncate the WAL, then close.
 * Best-effort and idempotent; safe to call multiple times.
 */
function closeDb() {
  if (!_db) {
    return;
  }
  try {
    _db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    /* best-effort — close() still flushes the WAL */
  }
  try {
    _db.close();
  } catch {
    /* best-effort */
  }
  _db = null;
  _available = false;
  // 租约随关库一起释放：正常退出不得给下一任留阻塞（D）。
  _releaseBoardLease();
}

/**
 * Register the close hook with the centralized shutdown manager, once.
 * Fail-soft: the shutdown module is optional (absent in unit tests).
 */
function _registerShutdownHook() {
  if (_closeHookRegistered) {
    return;
  }
  _closeHookRegistered = true;
  try {
    const { addShutdownHook } = require('../bootstrap/shutdown');
    addShutdownHook('task-board', closeDb);
  } catch {
    /* shutdown module optional — closeDb remains available to callers */
  }
}

module.exports = {
  createTask,
  getTask,
  updateTask,
  listTasks,
  claimTask,
  completeTask,
  completionGate,
  failTask,
  requeueTask,
  deadLetterTask,
  recoverStaleClaims,
  cleanup,
  getChildTasks,
  STATUS,
  LEGACY_TO_CANONICAL,
  CANONICAL_TO_LEGACY,
  // Test / ops hooks
  initDb: _initDb,
  closeDb,
  getLeaseStatus,
  _resetForTests,
};

// Reset module-level DB state so a test can re-run init against a fresh (mocked)
// adapter. No-ops the cached handle + availability flag.
function _resetForTests() {
  _db = null;
  _available = false;
  for (const k of Object.keys(_stmts)) delete _stmts[k];
  _releaseBoardLease();
  _leaseRefusal = null;
}
