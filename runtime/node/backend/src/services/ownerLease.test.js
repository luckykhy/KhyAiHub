'use strict';

/**
 * ownerLease.test.js — 数据家单写者租约（node:test）。
 *
 * 对应判据 A~E。**A/B/C 用真实子进程**，不是同一个进程里调两次 API——租约的意义
 * 就在跨进程，同进程自调只能证明「函数没抛」。
 *
 *   A 两个进程写同一 dataDir：第二个被明确拒绝 + 落盘内容无交错
 *   B 持锁进程被 SIGKILL 后，第二个能接管并成功写入
 *   C 两个进程同开 taskBoard：第二个拿到租约拒绝，且 DB open 尝试次数为 0
 *   D 正常退出释放租约，下一次启动无残留阻塞
 *   E 不同 cwd 下租约目录位置一致（只经 dataHome 解析器）
 *
 * 子进程一律 `node -e` 起。子脚本经 CHILD_PRE 注入 backend 路径与 `done()`
 * （打 `@@{json}@@` 后 exit 0）。**换行一律用 NL 常量**（`String.fromCharCode(10)`）——
 * 不用 `'\n'`：测试文件本身是模板字面量，`\n` 会在到达子进程前就被展开成真换行，
 * 从而把子脚本切成语法错误（这个坑本轮踩了两次）。
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BACKEND = path.resolve(__dirname, '..');
const lease = require('./ownerLease');

const ORIG_ENV = { ...process.env };
let tmpHome;

before(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-lease-'));
  process.env.KHY_DATA_HOME = tmpHome;
  process.env.KHY_PROJECT_DATA_HOME = tmpHome;
  lease._resetForTests();
});

after(() => {
  process.env = { ...ORIG_ENV };
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

/** 跑一段源码在独立进程里。 */
function runChild(script, { env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: cwd || process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      err += d.toString();
    });
    child.on('close', (code) => resolve({ code, out, err }));
    child.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
  });
}

const CHILD_PRE = `
const fs=require('fs'),os=require('os'),path=require('path');
const B=${JSON.stringify(BACKEND)};
const lease=require(B+'/services/ownerLease.js');
const NL=String.fromCharCode(10);
function done(o){ process.stdout.write('@@'+JSON.stringify(o)+'@@'); process.exit(0); }
`;

/** 从子进程 stdout 取回 @@{json}@@。 */
function parseOut(res) {
  const m = /@@(.*)@@/.exec(res.out || '');
  assert.ok(m, `子进程没有返回结果。code=${res.code}\nSTDERR: ${(res.err || '').slice(0, 900)}`);
  return JSON.parse(m[1]);
}

async function waitForFile(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/**
 * 起一个「持锁并活着」的进程。顺序严格是：
 *   acquire → 落 ready 标记 → 跑 work（在闭包里，可用 r.lease）→ 轮询等 release 标记
 *   → release 租约 → done。
 * work 里**不得**调 done()（否则进程在 acquire 前就退了，ready 标记永远不出现）。
 */
function startHolder({ work, readyMarker, releaseMarker, env = {} }) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `${CHILD_PRE}
const r=lease.acquire('session-writer',{processLabel:'holder'});
if(!r.ok){ done({acquired:false, reason:r.reason}); }
fs.mkdirSync(path.dirname(${JSON.stringify(readyMarker)}),{recursive:true});
fs.writeFileSync(${JSON.stringify(readyMarker)}, String(process.pid));
let workResult=null;
try { workResult=(function(){ ${work} })(); } catch(e){ workResult={threw:String(e && e.stack || e)}; }
const deadline=Date.now()+60000;
// 注意：这个 interval **不能 unref** —— 否则 work 跑完后事件 Loop 里只剩它一个
// unref 句柄，Node 直接退出，持有者「活着」的前提就不成立了（A/C 曾因此假绿）。
const iv=setInterval(()=>{
  if(fs.existsSync(${JSON.stringify(releaseMarker)}) || Date.now()>deadline){
    clearInterval(iv);
    r.lease.release();
    done({acquired:true, released:true, workResult});
  }
},100);
`,
    ],
    { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => {
    out += d.toString();
  });
  child.stderr.on('data', (d) => {
    err += d.toString();
  });
  const exited = new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, out, err }));
  });
  return { child, exited };
}

// ── 单元层：协议形状 ─────────────────────────────────────────────────────

test('租约目录只经 dataHome 解析器取址', () => {
  const dir = lease.leaseDir();
  assert.ok(dir, 'leaseDir() 必须返回路径');
  assert.equal(dir, path.join(tmpHome, 'runtime-owner-leases'));
  assert.ok(!dir.includes('1-code'), '不得含仓库路径片段');
  const { lockDir, ownerFile } = lease.leasePaths('x');
  assert.equal(lockDir, path.join(dir, 'x.owner.lock'));
  assert.equal(ownerFile, path.join(dir, 'x.owner.lock', 'owner.json'));
});

test('门控默认 on；0/false/off/no 降级为「无租约」', () => {
  assert.equal(lease.isEnabled({}), true);
  for (const v of ['0', 'false', 'off', 'no', 'OFF']) {
    assert.equal(lease.isEnabled({ KHY_OWNER_LEASE: v }), false, v);
  }
  const degraded = lease.acquire('gate-test', { env: { KHY_OWNER_LEASE: '0' } });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.lease, null);
  assert.equal(degraded.degraded, true, '降级必须显式标记，不许假装拿到了锁');
});

test('acquire → assertStillOwner → release 全链（同进程）', () => {
  const r = lease.acquire('unit-chain', { processLabel: 'test' });
  assert.equal(r.ok, true, r.reason || '');
  assert.ok(r.lease);
  assert.equal(lease.assertStillOwner(r.lease).ok, true);
  const owner = lease.readOwner('unit-chain');
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.lease, 'unit-chain');
  assert.equal(owner.processLabel, 'test');
  assert.ok(Number.isFinite(owner.heartbeatAt));
  r.lease.release();
  assert.equal(lease.assertStillOwner(r.lease).ok, false, '释放后必须不再是持有者');
  assert.equal(lease.readOwner('unit-chain'), null, '释放必须清掉 owner.json');
});

test('同进程第二次 acquire 同一租约也被拒', () => {
  const a = lease.acquire('unit-double', { processLabel: 'first' });
  assert.equal(a.ok, true, a.reason || '');
  const b = lease.acquire('unit-double', { processLabel: 'second' });
  assert.equal(b.ok, false, '同进程第二次 acquire 也必须被拒');
  assert.ok(b.reason.includes('pid=' + process.pid), b.reason);
  assert.ok(b.reason.includes('KHY_OWNER_LEASE=0'), '拒绝原因必须给出逃生门');
  a.lease.release();
});

test('PID 已死 → 判定陈旧（接管不等心跳超时）', () => {
  const r = lease.acquire('unit-deadpid', { processLabel: 'ghost' });
  assert.equal(r.ok, true, r.reason || '');
  const { ownerFile } = lease.leasePaths('unit-deadpid');
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  owner.pid = 2147483646; // 必不存在的 pid
  fs.writeFileSync(ownerFile, JSON.stringify(owner), 'utf-8');
  const v = lease.assessHolder('unit-deadpid');
  assert.equal(v.stale, true, 'PID 死了必须立刻算陈旧');
  assert.ok(v.reason.includes('已不存在'), v.reason);
  const b = lease.acquire('unit-deadpid', { processLabel: 'second' });
  assert.equal(b.ok, true, b.reason || 'PID 死后必须可接管');
  b.lease.release();
});

test('心跳超时 → 判定陈旧', () => {
  const r = lease.acquire('unit-stale', { processLabel: 'hung' });
  assert.equal(r.ok, true, r.reason || '');
  const { ownerFile } = lease.leasePaths('unit-stale');
  const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  owner.heartbeatAt = Date.now() - 60_000;
  fs.writeFileSync(ownerFile, JSON.stringify(owner), 'utf-8');
  const v = lease.assessHolder('unit-stale');
  assert.equal(v.stale, true);
  assert.ok(v.reason.includes('心跳超时'), v.reason);
  r.lease.release();
});

test('isPidAlive：本进程存活、不存在的 pid 死亡、坏入参不抛', () => {
  assert.equal(lease.isPidAlive(process.pid), true);
  assert.equal(lease.isPidAlive(2147483646), false);
  assert.equal(lease.isPidAlive(0), false);
  assert.equal(lease.isPidAlive(-1), false);
  assert.equal(lease.isPidAlive('abc'), false);
  assert.equal(lease.isPidAlive(null), false);
});

// ── A：两个进程写同一 dataDir ────────────────────────────────────────────

test('A：第二进程被明确拒绝，且第一进程的落盘内容无交错', async () => {
  const jsonl = path.join(tmpHome, 'sessions', 'sess-A.jsonl');
  const ready = path.join(tmpHome, 'ready-A.pid');
  const release = path.join(tmpHome, 'release-A.flag');

  const holder = startHolder({
    readyMarker: ready,
    releaseMarker: release,
    work: `
const target=${JSON.stringify(jsonl)};
fs.mkdirSync(path.dirname(target),{recursive:true});
let written=0;
for(let i=0;i<200;i++){
  const gate=lease.assertStillOwner(r.lease);
  if(!gate.ok){ return {acquired:true, aborted:true, written, reason:gate.reason}; }
  fs.appendFileSync(target, JSON.stringify({i, pad:'x'.repeat(80)})+NL);
  written++;
}
return {acquired:true, written};
`,
  });
  assert.ok(await waitForFile(ready), '持锁进程应先就绪');
  await new Promise((r) => setTimeout(r, 500)); // 让它把 200 行写完

  // 第二进程：同一 dataDir、同一租约名 → 必须被拒
  const second = await runChild(
    `${CHILD_PRE}
const r=lease.acquire('session-writer',{processLabel:'second-A'});
done({acquired:r.ok, reason:r.reason||null, holder: r.holder||null});
`
  );
  const r2 = parseOut(second);
  assert.equal(r2.acquired, false, '第二进程必须被拒绝');
  assert.ok(
    r2.reason && r2.reason.includes('数据家已被另一进程占用'),
    `拒绝原因必须可读且点名占用：${r2.reason}`
  );
  assert.ok(r2.reason.includes('holder'), '原因里要带持有者身份');
  assert.ok(r2.reason.includes('为避免双写'), '原因里要说明为什么拒绝');
  assert.ok(r2.holder && r2.holder.pid > 0, '拒绝结果应带上持有者身份对象');

  fs.writeFileSync(release, '1');
  const rh = parseOut(await holder.exited);
  assert.equal(rh.acquired, true, rh.reason || '');
  assert.equal(rh.workResult.written, 200, `持有者应写完 200 行，实测 ${rh.workResult.written}`);

  // 无交错：恰好 200 行、每行完整 JSON、i 从 0 到 199
  const lines = fs.readFileSync(jsonl, 'utf-8').split('\n').filter(Boolean);
  assert.equal(lines.length, 200, `落盘必须恰好 200 行，实测 ${lines.length}`);
  const seen = [];
  for (const line of lines) {
    seen.push(JSON.parse(line).i); // 半行 JSON 会在这里抛
  }
  assert.deepStrictEqual(seen, Array.from({ length: 200 }, (_, i) => i), 'i 必须 0..199 有序无缺');
});

// ── B：持锁进程被强杀后可接管 ────────────────────────────────────────────

test('B：SIGKILL 持锁进程后，第二进程能接管并成功写入', async () => {
  const target = path.join(tmpHome, 'sessions', 'sess-B.jsonl');
  const ready = path.join(tmpHome, 'ready-B.pid');
  const release = path.join(tmpHome, 'release-B.flag');

  const holder = startHolder({
    readyMarker: ready,
    releaseMarker: release,
    work: `
const target=${JSON.stringify(target)};
fs.mkdirSync(path.dirname(target),{recursive:true});
fs.appendFileSync(target, JSON.stringify({from:'holder', n:1})+NL);
return {wrote:1};
`,
  });
  assert.ok(await waitForFile(ready), '持锁进程应先就绪');
  assert.ok(await waitForFile(target), '持锁进程应已落一行');
  const holderPid = Number(fs.readFileSync(ready, 'utf-8').trim());
  assert.ok(holderPid > 0);

  // 强杀：不等 graceful exit，也不给 release 标记
  try {
    process.kill(holderPid, 'SIGKILL');
  } catch {
    /* 已退出 */
  }
  await new Promise((r) => setTimeout(r, 300));

  // 第二进程：PID 已死 → 应立即接管（不等 5s 心跳超时）
  const t0 = Date.now();
  const second = await runChild(
    `${CHILD_PRE}
const target=${JSON.stringify(target)};
fs.mkdirSync(path.dirname(target),{recursive:true});
const r=lease.acquire('session-writer',{processLabel:'takeover-B'});
if(!r.ok){ done({acquired:false, reason:r.reason}); }
const g=lease.assertStillOwner(r.lease);
if(!g.ok){ done({acquired:false, reason:g.reason}); }
fs.appendFileSync(target, JSON.stringify({from:'takeover', n:2})+NL);
r.lease.release();
done({acquired:true});
`
  );
  const tookMs = Date.now() - t0;
  const r2 = parseOut(second);
  assert.equal(r2.acquired, true, `接管失败：${r2.reason || ''}`);
  assert.ok(tookMs < 4000, `接管必须靠 PID 死亡判据快速完成，实测 ${tookMs}ms`);

  const lines = fs.readFileSync(target, 'utf-8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2, `应恰好 2 行，实测 ${lines.length}`);
  assert.equal(JSON.parse(lines[0]).from, 'holder');
  assert.equal(JSON.parse(lines[1]).from, 'takeover');
  try {
    holder.child.kill('SIGKILL');
  } catch {
    /* already dead */
  }
});

// ── C：两个进程同开 taskBoard ────────────────────────────────────────────

test('C：第二进程同开 taskBoard 拿到租约拒绝，DB open 尝试为 0', async () => {
  // 两个进程都用**桩 sqlite-adapter**，理由与 tests/taskBoardBusyRetry.test.js 相同：
  // `getDataDir('taskboard.db')` 会把末级当目录建出来，真实 SQLite 路径在本机走不到
  // （既有的 getDataDir 语义问题，不在本任务范围）。桩让我们能**数出 DB open 次数**
  // —— 正是判据 C 要的「重试次数为 0 或明确的租约拒绝」。
  const ADAPTER = path.join(BACKEND, 'config/sqlite-adapter.js');  const STUB = `
const adapterPath=${JSON.stringify(ADAPTER)};
require.cache[adapterPath]={id:adapterPath,filename:adapterPath,loaded:true,exports:class{
  constructor(){ global.__dbOpenCount=(global.__dbOpenCount||0)+1; }
  pragma(){}
  exec(){}
  prepare(){ return {run:()=>({changes:0}), get:()=>null, all:()=>[]}; }
  close(){}
}};
`;

  const ready = path.join(tmpHome, 'ready-C.pid');
  const release = path.join(tmpHome, 'release-C.flag');
  const holder = startHolder({
    readyMarker: ready,
    releaseMarker: release,
    work: `
${STUB}
const tb=require(B+'/coordinator/taskBoard.js');
const ok=tb.initDb();
return {initOk:ok, dbOpenCount: global.__dbOpenCount||0, lease: tb.getLeaseStatus().held};
`,
  });
  assert.ok(await waitForFile(ready), '持锁进程应先就绪');
  await new Promise((r) => setTimeout(r, 400));

  const second = await runChild(
    `${CHILD_PRE}
${STUB}
const tb=require(B+'/coordinator/taskBoard.js');
const ok=tb.initDb();
done({initOk:ok, dbOpenCount: global.__dbOpenCount||0, refusal: tb.getLeaseStatus().refusal});
`
  );
  const r2 = parseOut(second);
  assert.equal(r2.initOk, false, '第二进程必须开不了库');
  assert.equal(
    r2.dbOpenCount,
    0,
    `租约必须在 new Database 之前拦住，DB open 尝试必须为 0，实测 ${r2.dbOpenCount}`
  );
  assert.ok(
    r2.refusal && r2.refusal.includes('数据家已被另一进程占用'),
    `必须给出明确的租约拒绝原因：${r2.refusal}`
  );
  assert.ok(r2.refusal.includes('taskboard-writer'), '原因里要点名租约名');

  fs.writeFileSync(release, '1');
  const r1 = parseOut(await holder.exited).workResult;
  assert.equal(r1.initOk, true, '第一个进程必须能正常开库');
  assert.equal(r1.dbOpenCount, 1, `第一个进程应恰好开库一次，实测 ${r1.dbOpenCount}`);
  assert.equal(r1.lease, true, '第一个进程必须持有租约');
});

// ── D：正常退出释放租约 ──────────────────────────────────────────────────

test('D：正常 release 后无残留阻塞，下一个进程立刻能拿', async () => {
  const FIRST = `
${CHILD_PRE}
const r=lease.acquire('session-writer',{processLabel:'normal-exit'});
if(!r.ok){ done({acquired:false, reason:r.reason}); }
r.lease.release();
done({acquired:true, released:true});
`;
  const ra = parseOut(await runChild(FIRST));
  assert.equal(ra.acquired, true);
  assert.equal(ra.released, true);

  const { lockDir } = lease.leasePaths('session-writer');
  assert.equal(fs.existsSync(lockDir), false, 'release 后锁目录不得残留');

  const t0 = Date.now();
  const SECOND = `
${CHILD_PRE}
const r=lease.acquire('session-writer',{processLabel:'next'});
if(r.ok) r.lease.release();
done({acquired:r.ok, reason:r.reason||null});
`;
  const rb = parseOut(await runChild(SECOND));
  assert.equal(rb.acquired, true, rb.reason || '');
  assert.ok(Date.now() - t0 < 2000, '不得有陈旧等待');
});

// ── E：cwd 无关 ─────────────────────────────────────────────────────────

test('E：不同 cwd 下租约目录位置相同', async () => {
  const cwds = [process.cwd(), os.tmpdir()];
  const root = path.parse(process.cwd()).root;
  if (root && fs.existsSync(root)) {
    cwds.push(root);
  }
  const dirs = new Set();
  const errors = [];
  for (const cwd of cwds) {
    const r = await runChild(
      `${CHILD_PRE}
const acq=lease.acquire('cwd-probe',{processLabel:'probe'});
done({dir: lease.leaseDir(), acquired: acq.ok, reason: acq.reason||null});
`,
      { cwd }
    );
    if (r.code !== 0) {
      errors.push(`${cwd}: ${(r.err || '').slice(0, 100)}`);
      continue;
    }
    const o = parseOut(r);
    dirs.add(o.dir);
    if (o.acquired) {
      await runChild(
        `${CHILD_PRE}const r=lease.acquire('cwd-probe',{processLabel:'probe2'}); if(r.ok) r.lease.release(); done({});`,
        { cwd }
      );
    }
  }
  assert.ok(dirs.size > 0, `没有拿到任何租约目录；子进程错误：${errors.join(' | ')}`);
  assert.equal(dirs.size, 1, `不同 cwd 必须解析到同一租约目录，实测 ${[...dirs].join(' | ')}`);
  assert.ok([...dirs][0].startsWith(tmpHome), '必须在测试的临时 dataHome 下');
});

// ── F：sessionPersistence 的写入路径真的接了租约 ─────────────────────────

test('F：appendMessage 在租约被占时拒绝写入（不静默双写）', async () => {
  const ready = path.join(tmpHome, 'ready-F.pid');
  const release = path.join(tmpHome, 'release-F.flag');
  const sp = require('./sessionPersistence');
  const jsonl = sp.jsonlPathFor('sess-F');

  // 另一个进程持有 session-writer 租约
  const holder = startHolder({
    readyMarker: ready,
    releaseMarker: release,
    work: `return {held:true};`,
  });
  assert.ok(await waitForFile(ready), '持锁进程应先就绪');

  // 本进程直接调 sessionPersistence.appendMessage —— 必须被拒且不落盘
  const res = sp.appendMessage('sess-F', { role: 'user', content: 'hello from second writer' });
  assert.equal(res, null, '租约被占时 appendMessage 必须返回 null（不写）');
  assert.equal(fs.existsSync(jsonl), false, '租约被占时不得落盘 —— 否则就是静默双写');
  const status = sp.getSessionLeaseStatus();
  assert.equal(status.held, false);
  assert.ok(status.refusal && status.refusal.includes('数据家已被另一进程占用'), status.refusal);

  fs.writeFileSync(release, '1');
  await holder.exited;

  // 对端退出后不会立刻接管：_ensureSessionLease 有 5s 重试冷却（避免每条消息撞锁）。
  // 这一条同时是「冷却存在」与「冷却后自愈」两份证据。
  const stillRefused = sp.appendMessage('sess-F', { role: 'user', content: 'too early' });
  assert.equal(stillRefused, null, '冷却期内应仍然拒绝（不是无限重试撞锁）');

  await new Promise((r) => setTimeout(r, 5_200)); // 越过 _LEASE_RETRY_MS
  const ok = sp.appendMessage('sess-F', { role: 'user', content: 'now I am the writer' });
  assert.ok(ok && ok.uuid, '冷却过后应能接管并正常写入');
  const lines = fs.readFileSync(jsonl, 'utf-8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `应恰好 1 行，实测 ${lines.length}`);
  assert.equal(JSON.parse(lines[0]).content, 'now I am the writer');
  sp.releaseSessionLease();
});

test('F2：门控关时 sessionPersistence 不建租约（逐字节回退今日行为）', () => {
  const prev = process.env.KHY_OWNER_LEASE;
  process.env.KHY_OWNER_LEASE = '0';
  try {
    delete require.cache[require.resolve('./sessionPersistence')];
    const sp2 = require('./sessionPersistence');
    const target = sp2.jsonlPathFor('sess-F2');
    const r = sp2.appendMessage('sess-F2', { role: 'user', content: 'no lease' });
    assert.ok(r && r.uuid, '门控关时必须能直接写（与今日一致）');
    assert.equal(fs.existsSync(target), true, `应落盘到 ${target}`);
    assert.equal(sp2.getSessionLeaseStatus().held, false, '门控关时不得持有租约');
    sp2.releaseSessionLease();
  } finally {
    if (prev === undefined) delete process.env.KHY_OWNER_LEASE;
    else process.env.KHY_OWNER_LEASE = prev;
    delete require.cache[require.resolve('./sessionPersistence')];
  }
});

// ── 鲁棒性 ──────────────────────────────────────────────────────────────

test('坏入参全线不抛', () => {
  assert.doesNotThrow(() => lease.acquire(null));
  assert.doesNotThrow(() => lease.acquire(''));
  assert.doesNotThrow(() => lease.acquire(123));
  assert.doesNotThrow(() => lease.assertStillOwner(null));
  assert.doesNotThrow(() => lease.assertStillOwner({}));
  assert.doesNotThrow(() => lease.assertStillOwner({ name: 'nope', instanceId: 'x', pid: 1 }));
  assert.doesNotThrow(() => lease.readOwner('definitely-not-held'));
  assert.doesNotThrow(() => lease.assessHolder('definitely-not-held'));
  assert.doesNotThrow(() => lease.listLocks());
  assert.equal(lease.acquire(null).ok, false);
  assert.equal(lease.assertStillOwner(null).ok, true, '无租约（门控降级）时恒 ok');
  assert.equal(lease.readOwner('definitely-not-held'), null);
});

test('listLocks 只列 .owner.lock 目录', () => {
  const r = lease.acquire('list-probe', { processLabel: 'probe' });
  assert.equal(r.ok, true, r.reason || '');
  const locks = lease.listLocks();
  assert.ok(locks.includes('list-probe.owner.lock'), `实测 ${locks.join(', ')}`);
  assert.ok(locks.every((l) => l.endsWith('.owner.lock')));
  r.lease.release();
});
