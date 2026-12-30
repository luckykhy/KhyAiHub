'use strict';

/**
 * 一键部署内核 ISO / 工具链（Web 端没有终端，不能要求用户去 CLI 跑 `khy os build`）。
 *
 * 从 aiManagementKhyosWs 抽出为独立叶子：主文件已逼近改动文件 800 行门禁
 * （KHY_ARCH_CHANGED_FILE_LOC），而本段是自洽的「发现 → 拉起子进程 → 回推进度」
 * 流程，依赖只有内置模块 + 懒加载的 @khy/shared。
 *
 * 行为契约：
 *   - 幂等：ISO/工具链已在本地 → 立即回 ready，前端重连即可启动；
 *   - 非阻塞：用异步 spawn 跑 `khy os provision`，绝不 spawnSync（make 编译要几分钟，
 *     spawnSync 会冻死整个 WS 服务）；
 *   - 诚实：区分 ready / needs-qemu / error，缺 QEMU 不谎报成功；
 *   - 可回收：子进程句柄挂 session，断线/空闲清扫时 kill，不留孤儿构建。
 *
 * 容错（本文件重点）：
 *   - 全局单飞：多个标签页/用户同时点「一键部署」只跑一个构建进程，其余等待并共享结果，
 *     避免并发编译撕裂工具链缓存；
 *   - 看门狗超时：构建卡死（网络挂起/编译死循环）到点强杀进程树并如实报错；
 *   - 进程树回收：Windows 用 `taskkill /T /F` 连 npm→node→esbuild 一起杀，不留孤儿；
 *   - 帧发送 fail-soft：部署途中 socket 已断时进度帧静默丢弃，绝不让回调抛进事件循环；
 *   - 输出缓冲封顶：子进程吐超长无换行行时不会无限增长内存。
 */

let _wsSend = null;
let _spawn = null;
let _isLocalActionsEnabled = () => true;

// 全局单飞：同一时刻只允许一个构建进程（跨会话共享）。{ promise, ownerSessionId }
let _activeDeploy = null;

/** 构建看门狗超时（默认 15 分钟；测试可用 KHY_KHYOS_DEPLOY_TIMEOUT_MS 调小）。 */
function _deployTimeoutMs() {
  const n = parseInt(process.env.KHY_KHYOS_DEPLOY_TIMEOUT_MS, 10);
  if (Number.isFinite(n) && n >= 50) return n;
  return 15 * 60 * 1000;
}

/** 宿主注入无态依赖（wsSend/spawn/门控），保持本叶子零模块作用域可变态。 */
function setKhyosDeployDeps(deps = {}) {
  if (typeof deps.wsSend === 'function') _wsSend = deps.wsSend;
  if (typeof deps.spawn === 'function') _spawn = deps.spawn;
  else if (deps.spawn === null) _spawn = null; // 显式复位（测试收尾）
  if (typeof deps.isLocalActionsEnabled === 'function') {
    _isLocalActionsEnabled = deps.isLocalActionsEnabled;
  }
}

/** 进度帧发送：socket 可能在部署途中关闭，进度是 best-effort，绝不抛。 */
function _send(session, phase, message, extra) {
  if (typeof _wsSend !== 'function') return;
  try {
    _wsSend(session, { type: 'khyos_deploy_status', phase, message, ...(extra || {}) });
  } catch {
    /* 会话已断：丢弃该帧，不影响构建 */
  }
}

/** 终止子进程及其整棵进程树（Windows 上 npm→node→esbuild 是多个进程）。 */
function _killTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32' && child.pid) {
      require('child_process').execFileSync(
        'taskkill',
        ['/PID', String(child.pid), '/T', '/F'],
        { stdio: 'ignore', windowsHide: true }
      );
      return;
    }
  } catch {
    /* 进程可能已退出 / 无权限 → 回退单进程 kill */
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
}

function _resolveKernelSrcDir() {
  const fs = require('fs');
  const path = require('path');
  const env = String(process.env.KHY_KERNEL_SRC_DIR || '').trim();
  if (env) {
    try {
      if (fs.existsSync(path.join(env, 'Makefile'))) return env;
    } catch {
      /* ignore */
    }
  }
  let dir = __dirname;
  for (let i = 0; i < 12; i++) {
    for (const rel of [['runtime', 'boot', 'kernel'], ['kernel']]) {
      const cand = path.join(dir, ...rel);
      try {
        if (fs.existsSync(path.join(cand, 'Makefile'))) return cand;
      } catch {
        /* ignore */
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** 定位 QEMU：显式 KHY_QEMU 优先，否则复用 runner 同款自动定位叶子。 */
function _resolveQemu(khyos) {
  const fs = require('fs');
  if (process.env.KHY_QEMU) return process.env.KHY_QEMU;
  try {
    if (typeof khyos.locateSystemQemu === 'function') {
      return khyos.locateSystemQemu({
        platform: process.platform,
        env: process.env,
        exists: (p) => {
          try {
            return fs.existsSync(p);
          } catch {
            return false;
          }
        },
        readdir: (d) => fs.readdirSync(d),
      });
    }
  } catch {
    /* fail-soft */
  }
  return null;
}

/** 把子进程输出按行限流转成进度帧（make 每秒几十行，逐行回推会拖垮终端）。 */
function _makeDeployForwarder(session) {
  const THROTTLE_MS = 600;
  const MAX_BUF = 64 * 1024;
  let buf = '';
  let lastAt = 0;
  return (chunk) => {
    buf += String(chunk);
    // 无换行的超长行（进度条 / 二进制噪声）不得让缓冲无限增长。
    if (buf.length > MAX_BUF) buf = buf.slice(-MAX_BUF);
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (!line) continue;
      const now = Date.now();
      if (now - lastAt < THROTTLE_MS) continue;
      lastAt = now;
      _send(session, 'building', line.slice(0, 300));
    }
  };
}

/** 把刚构建好的 ISO 复制进共享缓存，让两种布局下的 ensureKhyosIso() 都能命中。 */
function _cacheBuiltIso(khyos, kernelDir) {
  const fs = require('fs');
  const path = require('path');
  if (!kernelDir) return null;
  const name = khyos.ISO_FILENAME || 'khy-os-kernel.iso';
  const built = path.join(kernelDir, 'build', name);
  try {
    if (!fs.existsSync(built)) return null;
    const dest = path.join(khyos.khyosCacheDir(), name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (path.resolve(built) !== path.resolve(dest)) fs.copyFileSync(built, dest);
    return dest;
  } catch {
    return null;
  }
}

/**
 * 解析 ISO 并回报最终结果（ready / needs-qemu / error）。构建结束后的公共收尾，
 * 快速路径与构建完成路径都走它，保证「有没有 ISO / 有没有 QEMU」只有一套判据。
 */
async function _reportDeployResult(session, khyos, iso, message = '内核部署完成') {
  let k = khyos;
  if (!k) {
    try {
      k = require('@khy/shared/runtime/khyos');
    } catch (err) {
      return _send(session, 'error', '运行时不可用: ' + ((err && err.message) || err));
    }
  }
  let resolved = iso || null;
  if (!resolved) {
    try {
      resolved = await k.ensureKhyosIso();
    } catch {
      /* 落到缓存复制 */
    }
  }
  if (!resolved) resolved = _cacheBuiltIso(k, _resolveKernelSrcDir());
  if (!resolved) {
    return _send(session, 'error', '部署进程已结束，但没有找到可引导的 ISO。请查看服务端日志后重试。');
  }
  const qemu = _resolveQemu(k);
  if (!qemu) {
    return _send(
      session,
      'needs-qemu',
      '内核 ISO 已就绪，但未找到 QEMU。请安装 QEMU，或运行 `khy os doctor` 查看自动定位结果。',
      { iso: resolved }
    );
  }
  return _send(session, 'ready', message, { iso: resolved, qemu });
}

/** 单个部署的实际执行：快速路径 → 子进程构建 → 收尾。 */
async function _runDeploy(session) {
  let khyos;
  try {
    khyos = require('@khy/shared/runtime/khyos');
  } catch (err) {
    return _send(session, 'error', '运行时不可用: ' + ((err && err.message) || err));
  }

  // 快速路径：ISO 已在本地构建/缓存 → 直接 ready（前端收到后重连即启动）。
  try {
    const iso = await khyos.ensureKhyosIso();
    if (iso) return _reportDeployResult(session, khyos, iso, '内核已就绪');
  } catch {
    /* 落到构建级联 */
  }

  const path = require('path');
  const kernelDir = _resolveKernelSrcDir();
  const backendRoot = path.resolve(__dirname, '..', '..');
  const entry = path.join(backendRoot, 'bin', 'khy.js');
  const childEnv = { ...process.env };
  if (kernelDir) childEnv.KHY_KERNEL_SRC_DIR = kernelDir;

  _send(
    session,
    'building',
    '内核 ISO 未就绪，开始一键部署（首次会下载工具链，可能耗时数分钟）…'
  );

  let child;
  try {
    const spawn = typeof _spawn === 'function' ? _spawn : require('child_process').spawn;
    child = spawn(process.execPath, [entry, 'os', 'provision'], {
      cwd: backendRoot,
      env: childEnv,
      windowsHide: true,
    });
  } catch (err) {
    return _send(session, 'error', '无法启动部署进程: ' + ((err && err.message) || err));
  }
  session.khyosDeployChild = child;

  // 用 Promise 包住子进程生命周期：error 与 close 可能都到，settled 保证只收尾一次。
  await new Promise((resolve) => {
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.khyosDeployChild = null;
      Promise.resolve()
        .then(fn)
        .catch((e) => _send(session, 'error', '部署收尾失败: ' + ((e && e.message) || e)))
        .finally(resolve);
    };

    const timeoutMs = _deployTimeoutMs();
    const timer = setTimeout(() => {
      _killTree(child);
      finish(() =>
        _send(
          session,
          'error',
          `部署超时（超过 ${Math.round(timeoutMs / 60000)} 分钟），已终止构建进程。可稍后重试。`
        )
      );
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const forward = _makeDeployForwarder(session);
    try {
      child.stdout && child.stdout.on('data', forward);
    } catch {
      /* ignore */
    }
    try {
      child.stderr && child.stderr.on('data', forward);
    } catch {
      /* ignore */
    }
    child.on('error', (err) => {
      finish(() => _send(session, 'error', '部署进程启动失败: ' + ((err && err.message) || err)));
    });
    child.on('close', (code) => {
      finish(async () => {
        if (code !== 0) {
          return _send(
            session,
            'error',
            `内核部署未完成（退出码 ${code}）。可查看服务端日志，或稍后重试。`
          );
        }
        return _reportDeployResult(session, khyos);
      });
    });
  });
}

async function handleKhyosDeploy(session) {
  if (!_isLocalActionsEnabled()) {
    return _send(session, 'disabled', '本机动作已关闭(KHY_WEB_LOCAL_ACTIONS)');
  }
  // 同一会话已在部署。
  if (session.khyosDeployChild) {
    return _send(session, 'running', '部署已在进行中…');
  }
  // 另一会话正在部署：等它结束再各自回报，绝不并发拉起第二个构建进程。
  if (_activeDeploy) {
    _send(session, 'running', '另一个会话正在部署内核，完成后会自动通知…');
    try {
      await _activeDeploy.promise;
    } catch {
      /* 结果由各会话自行解析回报 */
    }
    return _reportDeployResult(session);
  }

  const run = _runDeploy(session);
  _activeDeploy = { promise: run, ownerSessionId: session.id };
  try {
    await run;
  } finally {
    _activeDeploy = null;
  }
}

/** 会话断开/空闲清扫时终止仍在跑的一键部署，避免孤儿构建进程。 */
function stopKhyosDeploy(session) {
  const child = session && session.khyosDeployChild;
  if (session) session.khyosDeployChild = null;
  _killTree(child);
}

module.exports = {
  handleKhyosDeploy,
  stopKhyosDeploy,
  setKhyosDeployDeps,
  _resolveKernelSrcDir,
  _resolveQemu,
  _cacheBuiltIso,
  _makeDeployForwarder,
  _killTree,
  _deployTimeoutMs,
};
