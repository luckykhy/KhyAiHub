'use strict';

/**
 * 一键部署（khyos_deploy）测试（node:test,零依赖）：
 *   node --test services/backend/tests/khyosDeploy.test.js
 *
 * 覆盖容错契约：门控关闭 → disabled；ISO 已在本地 → 快速路径 ready；ISO 缺失 →
 * 拉起 `khy os provision` 子进程并回推 building；子进程成功/失败 → ready/error；
 * 多会话并发 → 全局单飞只跑一个构建；看门狗超时 → 强杀并报错；帧发送失败 → 不崩。
 * 子进程与 khyos 模块全部打桩，绝不真编译、绝不真下载。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const mod = require('../src/services/aiManagementKhyosWs');
const deploy = require('../src/services/khyosDeploy');
const khyos = require('@khy/shared/runtime/khyos');

// 装一个捕获式 wsSend：把每条 WS 帧收进 session._sent 便于断言。
mod.setKhyosDeps({
  wsSend: (session, frame) => session._sent.push(frame),
});

function makeSession() {
  const sent = [];
  const session = { _sent: sent, ws: { send: () => {} } };
  return { session, sent };
}

function withEnv(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) saved[k] = process.env[k];
  const restore = () => {
    for (const k of Object.keys(patch)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  // 异步回调必须等它 settle 再还原环境：否则 `await fn()` 一开始就让出了调用栈，
  // finally 会在第一个 await 之前还原，回调里读到的仍是旧 env（超时测试曾因此退回默认）。
  return Promise.resolve(result).finally(restore);
}

/** 装一个最小可用的假子进程：可注入 stdout/stderr 数据并触发 close。 */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

/** 临时替换 khyos 依赖对象上的方法，返回 restore。 */
function stubKhyos(patch) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = khyos[k];
    khyos[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) khyos[k] = v;
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test('_resolveKernelSrcDir: 在本仓能定位到内核源码（dev 布局 core/runtime/boot/kernel）', () => {
  const dir = mod._resolveKernelSrcDir();
  assert.ok(dir, '应找到内核源码目录');
  assert.match(dir.replace(/\\/g, '/'), /kernel$/);
  assert.ok(require('fs').existsSync(require('path').join(dir, 'Makefile')));
});

test('_deployTimeoutMs: 默认 15 分钟，环境变量可调（<50ms 视为无效）', async () => {
  await withEnv({ KHY_KHYOS_DEPLOY_TIMEOUT_MS: undefined }, () => {
    assert.equal(deploy._deployTimeoutMs(), 15 * 60 * 1000);
  });
  await withEnv({ KHY_KHYOS_DEPLOY_TIMEOUT_MS: '120000' }, () => {
    assert.equal(deploy._deployTimeoutMs(), 120000);
  });
  await withEnv({ KHY_KHYOS_DEPLOY_TIMEOUT_MS: '5' }, () => {
    assert.equal(deploy._deployTimeoutMs(), 15 * 60 * 1000);
  });
});

test('handleKhyosDeploy: 门控关闭 → disabled，不拉子进程', async () => {
  await withEnv({ KHY_WEB_LOCAL_ACTIONS: 'off' }, async () => {
    const { session, sent } = makeSession();
    await mod.handleKhyosDeploy(session);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'khyos_deploy_status');
    assert.equal(sent[0].phase, 'disabled');
  });
});

test('handleKhyosDeploy: ISO 已在本地 → 快速路径 ready（不构建）', async () => {
  const restore = stubKhyos({
    ensureKhyosIso: async () => 'C:/fake/khy-os-kernel.iso',
    locateSystemQemu: () => 'C:/fake/qemu-system-x86_64.exe',
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined }, async () => {
      const { session, sent } = makeSession();
      await mod.handleKhyosDeploy(session);
      const last = sent[sent.length - 1];
      assert.equal(last.type, 'khyos_deploy_status');
      assert.equal(last.phase, 'ready');
      assert.equal(last.iso, 'C:/fake/khy-os-kernel.iso');
      assert.equal(last.qemu, 'C:/fake/qemu-system-x86_64.exe');
    });
  } finally {
    restore();
  }
});

test('handleKhyosDeploy: ISO 就绪但无 QEMU → needs-qemu（不谎报 ready）', async () => {
  const restore = stubKhyos({
    ensureKhyosIso: async () => 'C:/fake/khy-os-kernel.iso',
    locateSystemQemu: () => null,
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined, KHY_QEMU: undefined }, async () => {
      const { session, sent } = makeSession();
      await mod.handleKhyosDeploy(session);
      const last = sent[sent.length - 1];
      assert.equal(last.phase, 'needs-qemu');
      assert.match(last.message, /QEMU/);
    });
  } finally {
    restore();
  }
});

test('handleKhyosDeploy: 帧发送抛错（socket 已断）→ 静默丢弃，不崩', async () => {
  const restore = stubKhyos({
    ensureKhyosIso: async () => 'C:/fake/khy-os-kernel.iso',
    locateSystemQemu: () => 'C:/fake/qemu.exe',
  });
  mod.setKhyosDeps({
    wsSend: () => {
      throw new Error('socket closed');
    },
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined }, async () => {
      const { session } = makeSession();
      await assert.doesNotReject(() => mod.handleKhyosDeploy(session));
    });
  } finally {
    restore();
    mod.setKhyosDeps({ wsSend: (s, f) => s._sent.push(f), spawn: null });
  }
});

test('handleKhyosDeploy: ISO 缺失 → spawn `os provision`，成功后回 ready', async () => {
  const child = fakeChild();
  let spawned = null;
  const restore = stubKhyos({
    // 第一次解析失败（触发构建），子进程结束后第二次成功（模拟 ISO 落地）。
    ensureKhyosIso: (() => {
      let n = 0;
      return async () => {
        n += 1;
        if (n === 1) throw new Error('No KHY OS ISO available');
        return 'C:/fake/khy-os-kernel.iso';
      };
    })(),
    locateSystemQemu: () => 'C:/fake/qemu-system-x86_64.exe',
  });
  mod.setKhyosDeps({
    wsSend: (session, frame) => session._sent.push(frame),
    spawn: (exe, argv, opts) => {
      spawned = { exe, argv, opts };
      return child;
    },
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined }, async () => {
      const { session, sent } = makeSession();
      const done = mod.handleKhyosDeploy(session);
      await tick();
      assert.ok(spawned, '应 spawn 子进程');
      assert.deepEqual(spawned.argv.slice(1), ['os', 'provision']);
      assert.equal(spawned.exe, process.execPath);
      assert.ok(/[\\/]bin[\\/]khy\.js$/.test(spawned.argv[0]), `入口应为 bin/khy.js, got: ${spawned.argv[0]}`);
      assert.equal(spawned.opts.windowsHide, true);
      assert.ok(session.khyosDeployChild === child, '子进程应挂在 session 上以便断线回收');
      assert.ok(sent.some((f) => f.phase === 'building'));

      child.emit('close', 0);
      await done;
      const last = sent[sent.length - 1];
      assert.equal(last.phase, 'ready');
      assert.equal(session.khyosDeployChild, null);
    });
  } finally {
    restore();
    mod.setKhyosDeps({ spawn: null });
  }
});

test('handleKhyosDeploy: 子进程失败退出 → error，不误报 ready', async () => {
  const child = fakeChild();
  const restore = stubKhyos({
    ensureKhyosIso: async () => {
      throw new Error('No KHY OS ISO available');
    },
  });
  mod.setKhyosDeps({
    wsSend: (session, frame) => session._sent.push(frame),
    spawn: () => child,
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined }, async () => {
      const { session, sent } = makeSession();
      const done = mod.handleKhyosDeploy(session);
      await tick();
      child.emit('close', 1);
      await done;
      const last = sent[sent.length - 1];
      assert.equal(last.phase, 'error');
      assert.match(last.message, /退出码 1/);
    });
  } finally {
    restore();
    mod.setKhyosDeps({ spawn: null });
  }
});

test('handleKhyosDeploy: 看门狗超时 → 强杀子进程并报错', async () => {
  const child = fakeChild();
  const restore = stubKhyos({
    ensureKhyosIso: async () => {
      throw new Error('No KHY OS ISO available');
    },
  });
  mod.setKhyosDeps({
    wsSend: (session, frame) => session._sent.push(frame),
    spawn: () => child,
  });
  try {
    await withEnv(
      { KHY_WEB_LOCAL_ACTIONS: undefined, KHY_KHYOS_DEPLOY_TIMEOUT_MS: '60' },
      async () => {
        const { session, sent } = makeSession();
        await mod.handleKhyosDeploy(session); // 子进程从不 close → 60ms 后超时
        assert.equal(child.killed, true, '超时应强杀子进程');
        const last = sent[sent.length - 1];
        assert.equal(last.phase, 'error');
        assert.match(last.message, /超时/);
        assert.equal(session.khyosDeployChild, null);
      }
    );
  } finally {
    restore();
    mod.setKhyosDeps({ spawn: null });
  }
});

test('handleKhyosDeploy: 多会话并发 → 全局单飞只跑一个构建，双方都拿到结果', async () => {
  const child = fakeChild();
  let spawnCount = 0;
  const restore = stubKhyos({
    ensureKhyosIso: (() => {
      let n = 0;
      return async () => {
        n += 1;
        if (n === 1) throw new Error('No KHY OS ISO available');
        return 'C:/fake/khy-os-kernel.iso';
      };
    })(),
    locateSystemQemu: () => 'C:/fake/qemu-system-x86_64.exe',
  });
  mod.setKhyosDeps({
    wsSend: (session, frame) => session._sent.push(frame),
    spawn: () => {
      spawnCount += 1;
      return child;
    },
  });
  try {
    await withEnv({ KHY_WEB_LOCAL_ACTIONS: undefined }, async () => {
      const a = makeSession();
      const b = makeSession();
      const pa = mod.handleKhyosDeploy(a.session);
      await tick();
      const pb = mod.handleKhyosDeploy(b.session);
      await tick();
      assert.equal(spawnCount, 1, '并发部署只能拉起一个构建进程');
      child.emit('close', 0);
      await Promise.all([pa, pb]);
      assert.equal(a.sent[a.sent.length - 1].phase, 'ready');
      assert.equal(b.sent[b.sent.length - 1].phase, 'ready');
    });
  } finally {
    restore();
    mod.setKhyosDeps({ spawn: null });
  }
});

test('stopKhyosDeploy: 终止仍在跑的子进程并清空 session 句柄', () => {
  const child = fakeChild();
  const session = { khyosDeployChild: child };
  mod.stopKhyosDeploy(session);
  assert.equal(child.killed, true);
  assert.equal(session.khyosDeployChild, null);
});
