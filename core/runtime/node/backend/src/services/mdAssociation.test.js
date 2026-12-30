'use strict';

/**
 * mdAssociation.test.js — .md 关联控制面单测（node:test）。
 *
 * 全程 deps 注入：spawnSync / spawn / existsSync / platform / toolsDir 全可替，
 * 不真读注册表、不真起 powershell。被测的是判决逻辑（什么算已注册、什么算 node 可发现、
 * 失败怎么映射），不是 Windows 本身。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');

const svc = require('./mdAssociation');

const TOOLS = 'D:\\fake\\markdown-tools';

function regHit(value) {
  return { status: 0, stdout: `HKEY_CURRENT_USER\\X\n    (默认)    REG_SZ    ${value}\n` };
}
function regMiss() {
  return { status: 1, stdout: '', stderr: '错误: 系统找不到指定的注册表项或值。' };
}

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = false;
  c.kill = () => { c.killed = true; };
  return c;
}

const WIN_ENV = { APPDATA: 'C:\\Users\\u\\AppData\\Roaming', ProgramFiles: 'C:\\Program Files' };

// spawn 类用例共用：toolsDir 里的脚本「存在」由注入的 existsSync 说了算
//（用真实 fs 的话 D:\fake 路径会一律判 script-missing，测不到 spawn 分支）。
const SPAWN_BASE = { platform: 'win32', toolsDir: TOOLS, existsSync: () => true };

// ── 常量 ───────────────────────────────────────────────────────────────────
test('PROGID / EXTS 与 register-windows.ps1 的 $progId / $exts 对应', () => {
  assert.equal(svc.PROGID, 'KhyosMarkdown.exe');
  assert.deepEqual(svc.EXTS, ['.md', '.markdown', '.mdown', '.mkd']);
});

// ── getStatus ───────────────────────────────────────────────────────────────
test('getStatus win32:已注册 + 四个扩展名全默认 + node 可发现', () => {
  const st = svc.getStatus({
    platform: 'win32',
    env: WIN_ENV,
    toolsDir: TOOLS,
    existsSync: (p) => String(p).includes('fnm'),
    spawnSync: (cmd, args) => (args[0] === 'query' ? regHit(svc.PROGID) : { status: 1 }),
  });
  assert.equal(st.supported, true);
  assert.equal(st.registered, true);
  assert.equal(st.defaultFor['.md'], true);
  assert.equal(st.defaultFor['.mkd'], true);
  assert.equal(st.nodeReady, true);
  assert.equal(st.reason, undefined);
});

test('getStatus win32:node 经 PATH where 发现', () => {
  const st = svc.getStatus({
    platform: 'win32',
    env: WIN_ENV,
    toolsDir: TOOLS,
    existsSync: () => false,
    spawnSync: (cmd, args) => (args[0] === 'where' ? { status: 0 } : regHit(svc.PROGID)),
  });
  assert.equal(st.nodeReady, true);
});

test('getStatus win32:未注册 + node 三候选皆无 → 两个信号都如实为负', () => {
  const st = svc.getStatus({
    platform: 'win32',
    env: WIN_ENV,
    toolsDir: TOOLS,
    existsSync: () => false,
    spawnSync: (cmd, args) => (args[0] === 'query' ? regMiss() : { status: 1 }),
  });
  assert.equal(st.registered, false);
  assert.equal(st.defaultFor['.md'], false);
  assert.equal(st.nodeReady, false);
});

test('getStatus win32:.md 默认值指向别的程序 → defaultFor 为 false', () => {
  const st = svc.getStatus({
    platform: 'win32',
    env: WIN_ENV,
    toolsDir: TOOLS,
    existsSync: () => true,
    spawnSync: (cmd, args) => (args[0] === 'query' ? regHit('Notepad.exe') : { status: 1 }),
  });
  assert.equal(st.registered, true); // ProgID 键仍在
  assert.equal(st.defaultFor['.md'], false); // 但默认被抢了
});

test('getStatus:不支持的平台给 reason，不抛', () => {
  const st = svc.getStatus({ platform: 'darwin', toolsDir: TOOLS });
  assert.equal(st.supported, false);
  assert.match(st.reason, /暂无注册脚本/);
  assert.equal(st.registered, undefined);
});

test('getStatus:KHY_MD_EDITOR=0 → gate false + reason', () => {
  const st = svc.getStatus({ platform: 'win32', env: { KHY_MD_EDITOR: '0' }, toolsDir: TOOLS });
  assert.equal(st.gate, false);
  assert.match(st.reason, /KHY_MD_EDITOR/);
});

test('getStatus:拓展未安装 → reason，不进注册表探测', () => {
  let probed = false;
  const st = svc.getStatus({
    platform: 'win32',
    toolsDir: null,
    spawnSync: () => { probed = true; return regMiss(); },
  });
  assert.equal(st.toolsDir, null);
  assert.match(st.reason, /未找到/);
  assert.equal(probed, false, '没拓展就不该白探注册表');
});

test('getStatus linux:XDG_DATA_HOME 覆盖生效', () => {
  const probed = [];
  const st = svc.getStatus({
    platform: 'linux',
    env: { XDG_DATA_HOME: '/custom/xdg' },
    toolsDir: TOOLS,
    existsSync: (p) => { probed.push(p); return String(p).includes('khyosMarkdown.desktop'); },
  });
  assert.equal(st.registered, true);
  // 分隔符随宿主平台变（win32 下 path.join 出反斜杠），故按段匹配而非前缀。
  assert.ok(
    probed.some((p) => /custom[\\/]xdg[\\/]applications[\\/]khyosMarkdown\.desktop$/.test(p)),
    `应走 XDG 覆盖，实探：${probed.join(' | ')}`
  );
  assert.equal(st.nodeReady, undefined, 'node 探测仅 win32 有意义');
});

// ── register / unregister ───────────────────────────────────────────────────
test('register:spawn powershell -File 脚本，close 0 → ok，输出累积', async () => {
  const child = fakeChild();
  const spawn = (cmd, args) => {
    assert.equal(cmd, 'powershell');
    assert.equal(args[0], '-NoProfile');
    assert.ok(args.includes('-ExecutionPolicy'));
    assert.ok(args.some((a) => a.endsWith('register-windows.ps1')), '须跑 register 脚本');
    process.nextTick(() => {
      child.stdout.emit('data', '[1/5] 创建 ProgID ...');
      child.emit('close', 0);
    });
    return child;
  };
  const out = await svc.register({ ...SPAWN_BASE, spawn });
  assert.equal(out.ok, true);
  assert.equal(out.reason, null);
  assert.match(out.output, /1\/5/);
});

test('register:close 非零 → ok false + nonzero-exit + 退出码', async () => {
  const child = fakeChild();
  const spawn = () => {
    process.nextTick(() => {
      child.stderr.emit('data', '启动器缺失');
      child.emit('close', 1);
    });
    return child;
  };
  const out = await svc.register({ ...SPAWN_BASE, spawn });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'nonzero-exit');
  assert.equal(out.exitCode, 1);
  assert.match(out.output, /启动器缺失/);
});

test('register:spawn 同步抛 → spawn-failed，不抛给调用方', async () => {
  const out = await svc.register({
    ...SPAWN_BASE,
    spawn: () => { throw new Error('EPERM'); },
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'spawn-failed');
  assert.match(out.output, /EPERM/);
});

test('register:child error 事件 → spawn-failed', async () => {
  const child = fakeChild();
  const spawn = () => {
    process.nextTick(() => child.emit('error', new Error('ENOENT')));
    return child;
  };
  const out = await svc.register({ ...SPAWN_BASE, spawn });
  assert.equal(out.reason, 'spawn-failed');
  assert.match(out.output, /ENOENT/);
});

test('register:脚本缺失 → script-missing，不 spawn', async () => {
  let spawned = false;
  const out = await svc.register({
    platform: 'win32',
    toolsDir: TOOLS,
    existsSync: (p) => !String(p).endsWith('.ps1'),
    spawn: () => { spawned = true; return fakeChild(); },
  });
  assert.equal(out.reason, 'script-missing');
  assert.equal(spawned, false);
});

test('register:拓展未安装 → tools-missing', async () => {
  const out = await svc.register({ platform: 'win32', toolsDir: null });
  assert.equal(out.reason, 'tools-missing');
});

test('register:不支持的平台 → unsupported-platform，不 spawn', async () => {
  let spawned = false;
  const out = await svc.register({
    platform: 'darwin',
    toolsDir: TOOLS,
    spawn: () => { spawned = true; return fakeChild(); },
  });
  assert.equal(out.reason, 'unsupported-platform');
  assert.equal(spawned, false);
});

test('unregister:跑 unregister 脚本', async () => {
  const child = fakeChild();
  let seenArgs = null;
  const spawn = (cmd, args) => {
    seenArgs = args;
    process.nextTick(() => child.emit('close', 0));
    return child;
  };
  const out = await svc.unregister({ ...SPAWN_BASE, spawn });
  assert.equal(out.ok, true);
  assert.ok(seenArgs.some((a) => a.endsWith('unregister-windows.ps1')));
});

test('register:脚本静默超过空闲上限 → kill 并报 idle-timeout（有输出则续期，不误杀）', async (t) => {
  // 注册脚本会打印 [n/5] 进度；空闲超时必须按「最后输出时间」算，不能按墙上时钟
  // （RUNTIME-003：慢但在推进的脚本不许杀）。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = fakeChild();
  const spawn = () => child;
  const p = svc.register({ ...SPAWN_BASE, spawn });

  t.mock.timers.tick(10000);
  child.stdout.emit('data', '[3/5] 关联扩展名 ...'); // 推进 → 续期
  t.mock.timers.tick(10000); // 距最后输出又 10s，未到上限
  assert.equal(child.killed, false, '有输出的脚本不能被判卡死');

  t.mock.timers.tick(16000); // 彻底静默 → 超上限
  const out = await p;
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'idle-timeout');
  assert.equal(child.killed, true);
  assert.match(out.output, /无输出，已中断/);
  t.mock.timers.reset();
});

test('register linux:bash 跑 .sh，不带 powershell 参数', async () => {
  const child = fakeChild();
  let seenCmd = null;
  const spawn = (cmd) => {
    seenCmd = cmd;
    process.nextTick(() => child.emit('close', 0));
    return child;
  };
  const out = await svc.register({ ...SPAWN_BASE, platform: 'linux', spawn });
  assert.equal(out.ok, true);
  assert.equal(seenCmd, 'bash');
});

// ── describeFailure：三端共用的失败措辞 ─────────────────────────────────────
test('describeFailure:工具缺失 → 含识别码 + KHY_MD_TOOLS_DIR 修复', () => {
  const msg = svc.describeFailure('register', {
    ok: false,
    exitCode: null,
    reason: 'tools-missing',
    output: '未找到 khy-markdown 拓展',
  });
  assert.match(msg, /注册失败（tools-missing）/);
  assert.match(msg, /KHY_MD_TOOLS_DIR/);
});

test('describeFailure:非零退出 → 退出码入消息 + 脚本输出尾部', () => {
  const msg = svc.describeFailure('register', {
    ok: false,
    exitCode: 1,
    reason: 'nonzero-exit',
    output: '[1/5] 创建 ProgID ...\n启动器缺失：KhyosMarkdown.exe',
  });
  assert.match(msg, /注册失败（退出码 1）/);
  assert.match(msg, /启动器缺失/);
  assert.match(msg, /khy md register/, '要指一条能看到完整过程的路');
});

test('describeFailure:注销动词与未知 reason 都不抛', () => {
  assert.match(svc.describeFailure('unregister', { reason: 'tools-missing', output: 'x' }), /注销失败/);
  assert.match(svc.describeFailure('register', {}), /注册失败（unknown）/);
  assert.doesNotThrow(() => svc.describeFailure('register', null));
});
