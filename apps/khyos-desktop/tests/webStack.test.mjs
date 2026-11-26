// webStack（桌面 main 侧）运行时契约：不启 Electron，用假 nodeRequire / 假 spawn /
// 假 fetch 驱动 src/main/webStack.ts。钉的是「找到它，找不到就起它」这条链的每个分叉，
// 尤其是那些**说错话比不说话更糟**的分叉。
//
// 不真起守护进程（那是隔一栈才能验的事，见计划文件）；这里只验桌面端这层壳有没有
// 把后端的形状与失败如实搬给 UI，以及去重/快速失败这些只能在本层做的判断。
//
// 跑法（与 fileAssociation.test.mjs 同组，需 strip-types）：
//   node --experimental-strip-types --test tests/webStack.test.mjs
import { test } from 'node:test'
import assert from 'node:assert'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')

const { createWebStackService } = await import(
  pathToFileURL(path.resolve(here, '../src/main/webStack.ts')).href
)

// 一个肯定不存在的 pid（isPidAlive 对它返回 false），以及本进程自己（肯定活着）。
const DEAD_PID = 999999
const LIVE_PID = process.pid

function runtimeRecord(overrides = {}) {
  return {
    pid: LIVE_PID,
    phase: 'ready',
    frontendAvailable: true,
    frontendPort: 8090,
    frontendHost: '127.0.0.1',
    frontendUrl: 'http://127.0.0.1:8090',
    ...overrides,
  }
}

/**
 * 假的 child.process：能答 capability 探测（-e）与 daemon 启动两种调用。
 * 必须在 stdout 数据之后补一个 close 事件——capability 探测的 promise 是靠 close
 * 收口的，少了它整个测试会挂住（第一次写这个假 child 时就漏了）。
 */
function fakeChild({ pid = LIVE_PID, stdoutText = 'node:sqlite' } = {}) {
  const handlers = {}
  const emit = (evt, arg) => {
    for (const cb of handlers[evt] || []) cb(arg)
  }
  const child = {
    pid,
    unrefCalled: false,
    stdout: {
      on: (evt, cb) => {
        if (evt !== 'data') return
        queueMicrotask(() => {
          cb(Buffer.from(stdoutText))
          emit('close', 0)
          emit('exit', 0)
        })
      },
    },
    stderr: { on: () => {} },
    on: (evt, cb) => {
      ;(handlers[evt] = handlers[evt] || []).push(cb)
      return child
    },
    unref: () => {
      child.unrefCalled = true
    },
    kill: () => {},
  }
  return child
}

/** 记录每次 spawn 的 (command, args, options)，按 args 分派到不同假 child。 */
function recordingSpawn(handler) {
  const calls = []
  const spawnImpl = (command, args, options) => {
    const child = handler(command, args, options, calls.length)
    calls.push({ command, args, options, child })
    return child
  }
  return { spawnImpl, calls }
}

const isCapabilityProbe = (args) => args.includes('-e')
const isDaemonSpawn = (args) => args.some((a) => String(a).endsWith('ai-manage-daemon.js'))
const daemonCallsOf = (calls) => calls.filter((c) => isDaemonSpawn(c.args))

/**
 * 后端模块的假 nodeRequire。默认给一套「能解析出端口、探不到前端」的最小集合；
 * 各个测试按需覆写其中一两项，避免每个测试都重抄一遍。
 */
function backendRequire(overrides = {}) {
  const defaults = {
    'serviceDefaults.js': { WEB_FRONTEND_PORT: 8090, AI_BACKEND_DEFAULT_PORT: 9090 },
    'aiFrontendLocator.js': { discoverKhyFrontend: async () => null },
    'dataHome.js': { getDataHome: () => 'D:/data-home', getLegacyDataHome: () => 'D:/data-home-legacy' },
    'gatewayManageDaemon.js': {
      _resolveAiFrontendDir: () => 'D:/fe',
      _resolveAiFrontendDistDir: () => 'D:/fe/dist',
    },
    'daemonSpawnLocation.js': {
      resolveDaemonSpawnLocation: () => ({ cwd: 'D:/cwd', envPatch: { KHYQUANT_ROOT: 'D:/be' } }),
    },
  }
  const table = { ...defaults, ...overrides }
  return (id) => {
    const s = String(id)
    for (const [suffix, mod] of Object.entries(table)) {
      if (s.endsWith(suffix)) return mod
    }
    return null
  }
}

function baseDeps(overrides = {}) {
  return {
    nodeRequire: backendRequire(),
    repoRoot,
    dataHome: 'D:/data-home',
    env: { KHY_NODE_BIN: 'D:/node.exe', PATH: 'D:/node-dir' },
    platform: 'win32',
    existsSync: () => true,
    readFileSync: () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    },
    mkdirSync: () => {},
    openSync: () => 7,
    closeSync: () => {},
    fetchImpl: async () => ({ ok: false, status: 503 }),
    sleep: async () => {},
    now: () => 0,
    log: () => {},
    ...overrides,
  }
}

// ── 已经在跑 ────────────────────────────────────────────────────────────────

test('running：运行时文件 phase=ready 且 pid 活着 → 复用，并用文件里的 URL', async () => {
  // 端口故意写成 8090 之外的值：断言的是「用文件里的真实端口」，不是 serviceDefaults 的基准口。
  // vite 漂到 8091 时旧实现（硬编码 WEB_FRONTEND_PORT）会指错，这条钉住那个修复。
  const fetched = []
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () =>
        JSON.stringify(runtimeRecord({ frontendPort: 8091, frontendUrl: 'http://127.0.0.1:8091' })),
      fetchImpl: async (url) => {
        fetched.push(url)
        return { ok: true, status: 200 }
      },
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, true)
  assert.equal(res.source, 'running')
  assert.equal(res.url, 'http://127.0.0.1:8091')
  assert.deepEqual(fetched, ['http://127.0.0.1:8091'])
})

test('running：运行时文件就绪时不再调用 discoverKhyFrontend', async () => {
  // 顺序是设计决策不是巧合：discoverKhyFrontend 认人靠 identity 端点或 <title> 含 KHY，
  // 而静态 dist 的标题不含 KHY、也不提供 identity 端点（入口还是 /admin/ai-gateway）。
  // 先问 discover 会在 pip/便携安装最常落到的静态模式上重复起一整个栈。
  let discoverCalls = 0
  const svc = createWebStackService(
    baseDeps({
      nodeRequire: backendRequire({
        'aiFrontendLocator.js': {
          discoverKhyFrontend: async () => {
            discoverCalls += 1
            return null
          },
        },
      }),
      readFileSync: () => JSON.stringify(runtimeRecord()),
      fetchImpl: async () => ({ ok: true, status: 200 }),
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, true)
  assert.equal(discoverCalls, 0, '运行时文件已经答话了，就不该再去扫端口')
})

test('running：没有运行时文件时退回 discovery，认到就算在跑', async () => {
  const svc = createWebStackService(
    baseDeps({
      nodeRequire: backendRequire({
        'aiFrontendLocator.js': {
          discoverKhyFrontend: async () => ({ url: 'http://127.0.0.1:8090', source: 'scan' }),
        },
      }),
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, true)
  assert.equal(res.source, 'running')
  assert.equal(res.url, 'http://127.0.0.1:8090')
})

test('running：运行时文件的 pid 已死 → 不当成在跑（过期文件不能把入口钉死在死端口上）', async () => {
  const { spawnImpl, calls } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: DEAD_PID })
  )
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  // 走到了 spawn，并且因为假 pid 已死而快速失败——证明没把过期文件当成「在跑」。
  assert.equal(daemonCallsOf(calls).length, 1)
  assert.match(res.error, /启动后即退出/)
})

// ── 明令禁止的情况 ─────────────────────────────────────────────────────────

test('refuse：守护进程在跑但 frontendAvailable=false → 不起第二个进程', async () => {
  const { spawnImpl, calls } = recordingSpawn(() => fakeChild())
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ frontendAvailable: false })),
      spawnImpl,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  assert.match(res.error, /纯 API 模式/)
  assert.equal(calls.length, 0, '明令禁止的情况下一个进程都不该起')
})

test('refuse：serviceDefaults 加载失败 → 诚实报错，绝不硬编码一个端口', async () => {
  const svc = createWebStackService(baseDeps({ nodeRequire: () => null }))
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  assert.match(res.error, /serviceDefaults/)
})

test('refuse：找不到 node 时报出全部尝试过的地方，且不起进程', async () => {
  const { spawnImpl, calls } = recordingSpawn(() => fakeChild())
  const svc = createWebStackService(
    baseDeps({
      env: { PATH: '', APPDATA: '', ProgramFiles: '' },
      existsSync: () => false,
      spawnImpl,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  assert.match(res.error, /KHY_NODE_BIN/)
  assert.match(res.error, /fnm/)
  assert.match(res.hint, /KHY_NODE_BIN/)
  assert.equal(calls.length, 0)
})

test('refuse：node 载不入 sqlite 驱动 → 拦住（静默降级是最难查的那类故障）', async () => {
  const { spawnImpl, calls } = recordingSpawn(() => fakeChild({ stdoutText: 'none' }))
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  assert.match(res.error, /sqlite/)
  assert.equal(calls.length, 1, '只有 capability 探测，没有 daemon')
})

// ── 起服务 ────────────────────────────────────────────────────────────────

test('started：daemon 参数与 CLI 同形，且 detached / windowsHide / 不占管道', async () => {
  const { spawnImpl, calls } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: DEAD_PID })
  )
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false) // 假 pid 已死 → 快速失败，但调用形状已经记录到了

  const daemonCall = daemonCallsOf(calls)[0]
  assert.ok(daemonCall, '应当 spawn 一次 daemon')
  assert.deepEqual(
    daemonCall.args.slice(1),
    [
      '--api-port', '9090',
      '--frontend-port', '8090',
      '--frontend-host', '127.0.0.1',
      '--idle-ms', '7200000',
      '--frontend-dir', 'D:/fe',
      '--frontend-dist-dir', 'D:/fe/dist',
    ]
  )
  assert.equal(daemonCall.options.detached, true)
  assert.equal(daemonCall.options.windowsHide, true)
  assert.equal(daemonCall.options.stdio[0], 'ignore', '父进程不占管道，否则桌面退出会掐断 daemon')
  assert.equal(daemonCall.options.cwd, 'D:/cwd')
  assert.equal(daemonCall.options.env.KHYQUANT_ROOT, 'D:/be')
  assert.equal(daemonCall.child.unrefCalled, true, '不 unref 会让桌面端退出时被 daemon 挂住')
})

test('started：显式传 2 小时的 --idle-ms，与 CLI 默认值一致', async () => {
  // 曾经这里断言的是「不传 --idle-ms，让 daemon 自己决定」。那个决定是 10 分钟，
  // 于是桌面端拉起来的栈比 CLI 拉起来的短命 12 倍——同一种「放着就没了」。
  // 现在两边都显式传 2 小时（用户 2026-11-26 定）。
  const { spawnImpl, calls } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: DEAD_PID })
  )
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  await svc.ensure()
  const args = daemonCallsOf(calls)[0].args
  const i = args.indexOf('--idle-ms')
  assert.ok(i >= 0, '必须显式传 --idle-ms')
  assert.equal(args[i + 1], '7200000')
})

test('started：测试可用 deps.idleMs 覆盖空闲熔断（下限 10s 仍生效）', async () => {
  const { spawnImpl, calls } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: DEAD_PID })
  )
  const svc = createWebStackService(
    baseDeps({
      idleMs: 1000, // 低于 daemon 的 10s 下限
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  await svc.ensure()
  const args = daemonCallsOf(calls)[0].args
  assert.equal(args[args.indexOf('--idle-ms') + 1], '10000', '低于下限时抬到 10s')
})

test('started：等到 phase=ready 且前端应答 2xx 才交地址，并说明用了多久', async () => {
  let reads = 0
  const { spawnImpl } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: LIVE_PID })
  )
  const svc = createWebStackService(
    baseDeps({
      // 记录里的 pid 是死的（所以「在跑」判定不成立、也不会触发「纯 API 模式」拒绝），
      // 但 daemon 自己是活的——就绪判定只看运行时文件 + 一次 HTTP 探测。
      readFileSync: () => {
        reads += 1
        const starting = runtimeRecord({ pid: DEAD_PID, phase: 'starting', frontendAvailable: false })
        const ready = runtimeRecord({ pid: DEAD_PID })
        return JSON.stringify(reads < 3 ? starting : ready)
      },
      fetchImpl: async () => ({ ok: true, status: 200 }),
      spawnImpl,
      now: () => 42000,
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, true)
  assert.equal(res.source, 'started')
  assert.equal(res.url, 'http://127.0.0.1:8090')
  assert.match(res.note, /用时约/)
})

test('started：等满超时 → 诚实报未就绪，并指向日志文件', async () => {
  const { spawnImpl } = recordingSpawn((c, args) =>
    isCapabilityProbe(args) ? fakeChild() : fakeChild({ pid: LIVE_PID })
  )
  let clock = 0
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () =>
        JSON.stringify(runtimeRecord({ pid: DEAD_PID, phase: 'starting', frontendAvailable: false })),
      spawnImpl,
      now: () => clock,
      sleep: async () => {
        clock += 60000 // 一次睡眠跳 60s，几跳就过 180s 上限
      },
    })
  )
  const res = await svc.ensure()
  assert.equal(res.ok, false)
  assert.match(res.error, /180 秒内未就绪/)
  assert.match(res.logFile, /ai_manage_daemon\.log$/)
})

// ── node 解析 ─────────────────────────────────────────────────────────────

test('node：KHY_NODE_BIN 优先于 PATH', async () => {
  const { spawnImpl, calls } = recordingSpawn(() => fakeChild({ pid: DEAD_PID }))
  const svc = createWebStackService(
    baseDeps({
      env: { KHY_NODE_BIN: 'D:/pinned/node.exe', PATH: 'D:/other' },
      existsSync: (p) => p === 'D:/pinned/node.exe' || p === path.join('D:/other', 'node.exe'),
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  await svc.ensure()
  assert.equal(calls[0].command, 'D:/pinned/node.exe')
})

test('node：PATH 扫描取第一个命中', async () => {
  const { spawnImpl, calls } = recordingSpawn(() => fakeChild({ pid: DEAD_PID }))
  const svc = createWebStackService(
    baseDeps({
      env: { PATH: ['D:/first', 'D:/second'].join(path.delimiter) },
      existsSync: (p) => p === path.join('D:/first', 'node.exe'),
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: DEAD_PID })),
      spawnImpl,
    })
  )
  await svc.ensure()
  assert.equal(calls[0].command, path.join('D:/first', 'node.exe'))
})

// ── 去重 ──────────────────────────────────────────────────────────────────

test('dedupe：连点两次只 spawn 一次，且失败不楔死下一次点击', async () => {
  // 第一次：运行时文件的 pid 是死的 + 探不到前端 → 起服务 → 假 daemon 立刻死 → 快速失败。
  // 第二次：pid 翻活、探测改口，直接复用（证明槽位已在 settlement 时清掉，
  // 而不是把第一次的失败缓存下来让按钮永久失灵）。
  let recordPid = DEAD_PID
  let probeOk = false
  let daemonSpawns = 0
  const { spawnImpl, calls } = recordingSpawn((c, args) => {
    if (isCapabilityProbe(args)) return fakeChild()
    daemonSpawns += 1
    return fakeChild({ pid: DEAD_PID })
  })
  const svc = createWebStackService(
    baseDeps({
      readFileSync: () => JSON.stringify(runtimeRecord({ pid: recordPid })),
      fetchImpl: async () => ({ ok: probeOk, status: probeOk ? 200 : 503 }),
      spawnImpl,
    })
  )

  const [a, b] = await Promise.all([svc.ensure(), svc.ensure()])
  assert.equal(a.ok, b.ok)
  assert.equal(daemonCallsOf(calls).length, 1, '并发两次点击只该起一个守护进程')
  assert.equal(daemonSpawns, 1)

  recordPid = LIVE_PID
  probeOk = true
  const second = await svc.ensure()
  assert.equal(second.ok, true)
  assert.equal(second.source, 'running')
})
