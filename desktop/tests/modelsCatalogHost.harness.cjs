'use strict'

// modelsCatalogHost.harness.cjs — T-053 host 投影层的行为跑床（被测试文件当子进程拉起）
//
// 用法: node modelsCatalogHost.harness.cjs <embedded|attached>
// 输出: 每场景一行 `RESULT <json>`，另可能有 `BOOT <host 日志行>`。退出码 0=跑完。
//
// 为何是独立进程：host/index.ts 是入口脚本——模块装载即注册 process 监听并起热身，
// bootCore 一个进程只跑一次（`if (coreHandle) return`）。要同时覆盖「自建核心
// （embedded，成员=本地实例）」与「挂接已有核心（attached，成员是死代理）」两条
// 启动路径，只能一个模式一个进程。
//
// 假后端树全部落在沙箱里（KHY_OS_DIR 指过去），采集叶经 global.__T053_COLLECT__
// 逐场景可控；@khy/core 用 Module._load 拦截，不起真核心、不碰真数据家。

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const esbuild = require('esbuild')

const APP_DIR = path.resolve(__dirname, '..')
const MODE = process.argv[2] === 'attached' ? 'attached' : 'embedded'
// 沙箱目录可由调用方指定（--sandbox <dir>）：同一目录跑两种模式时，pathInjected
// 等路径字段才能逐条对拍。缺省自建。
let SANDBOX = ''
const sbIdx = process.argv.indexOf('--sandbox')
if (sbIdx >= 0 && process.argv[sbIdx + 1]) {
  SANDBOX = path.resolve(process.argv[sbIdx + 1])
  fs.mkdirSync(SANDBOX, { recursive: true })
} else {
  SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 't053-host-'))
}
// ── 沙箱假后端树 ────────────────────────────────────────────────────────
// 布局必须匹配 host 的可迁移解析：portableRoot = dirname(dirname(repoRoot))
// （<portableRoot>/1-code/<repo>），便携工具树在 <portableRoot>/2-tools/agent/…。
const PORTABLE_ROOT = path.join(SANDBOX, 'portable')
const REPO = path.join(PORTABLE_ROOT, '1-code', 'repo')
const mk = (p) => fs.mkdirSync(p, { recursive: true })
mk(path.join(REPO, 'core/runtime/node/backend/src/services/gateway'))
mk(path.join(REPO, 'core/runtime/node/backend/src/services'))
mk(path.join(REPO, 'core/runtime/node/backend/src/utils'))
// 便携 opencode 布局：<portableRoot>/2-tools/agent/opencode/opencode.exe
mk(path.join(PORTABLE_ROOT, '2-tools', 'agent', 'opencode'))
fs.writeFileSync(path.join(PORTABLE_ROOT, '2-tools', 'agent', 'opencode', 'opencode.exe'), 'stub')

const write = (rel, src) => fs.writeFileSync(path.join(REPO, rel), src)

write(
  'core/runtime/node/backend/src/services/gateway/modelEntryCollection.js',
  `'use strict';
module.exports = {
  collectModelEntries: async (opts) => {
    global.__T053_COLLECT_CALLS__ = (global.__T053_COLLECT_CALLS__ || 0) + 1;
    global.__T053_COLLECT_OPTS__ = { hasOnNotice: typeof opts.onNotice === 'function', hasOnError: typeof opts.onError === 'function' };
    const ctl = global.__T053_COLLECT__ || {};
    if (ctl.throw) throw new Error(ctl.throw);
    for (const n of ctl.notices || []) opts.onNotice && opts.onNotice(n);
    for (const e of ctl.errors || []) opts.onError && opts.onError(e);
    return ctl.result || { entries: [], diagnostics: {}, auto: null };
  },
};`
)
write(
  'core/runtime/node/backend/src/services/gateway/providerPresets.js',
  `'use strict';
module.exports = { getProviderPresets: () => ([
  { id: 'openai', label: 'OpenAI 官方' },
  { id: 'anthropic', label: 'Anthropic 官方' },
  { id: 'zhipu', label: '智谱 GLM', models: ['glm-5'] },
]) };`
)
write(
  'core/runtime/node/backend/src/services/gateway/autoModelSelect.js',
  `'use strict';
module.exports = { isEnabled: () => true };`
)
write(
  'core/runtime/node/backend/src/services/gateway/builtinProviderConfig.js',
  `'use strict';
module.exports = { BUILTIN_PROVIDERS: [{ name: 'OpenAI', poolKey: 'openai' }, { name: 'Anthropic', poolKey: 'anthropic' }] };`
)
write(
  'core/runtime/node/backend/src/services/sessionPersistence.js',
  `'use strict';
module.exports = { listPersistedSessions: () => [], restoreSession: () => null, persistSession: () => 's' };`
)
write(
  'core/runtime/node/backend/src/services/sessionGroupService.js',
  `'use strict';
module.exports = { ensureSystemGroups: () => true };`
)
write(
  'core/runtime/node/backend/src/utils/dataHome.js',
  `'use strict';
module.exports = { getDataHome: () => ${JSON.stringify(path.join(SANDBOX, 'home'))} };`
)
write(
  'core/runtime/node/backend/src/services/gateway/aiGateway.js',
  `'use strict';
module.exports = {
  generate: async () => ({ text: '' }),
  createGateway: () => {
    global.__T053_GATEWAY_CREATES__ = (global.__T053_GATEWAY_CREATES__ || 0) + 1;
    return {
      isInitialized: () => true,
      getStatus: () => global.__T053_STATUS__ || [],
      init: async () => {},
      generate: async () => ({ text: '' }),
    };
  },
};`
)
global.__T053_STATUS__ = [
  { type: 'api', name: 'API 中转', enabled: true, available: true },
  { type: 'opencode', name: 'OpenCode', enabled: true, available: true },
  { type: 'kiro', name: 'Kiro IDE', enabled: false, available: false },
]

// ── @khy/core 拦截（embedded: 成员=注入的本地实例；attached: 死代理）──────
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '@khy/core/locator-host') {
    return {
      obtainCoreNode: async (opts) => {
        const member = opts.members && opts.members.gateway
        if (MODE === 'attached') {
          const notYet = async () => {
            throw new Error('gateway 成员通道未接线：六成员调用面随 S4/S5 落地，当前仅完成发现与握手')
          }
          return {
            mode: 'attached',
            coreId: 'core-attached-1',
            epoch: 9,
            gateway: new Proxy(
              {},
              {
                get: (_t, prop) => (typeof prop === 'string' ? notYet : undefined),
              }
            ),
            close: async () => {},
          }
        }
        if (global.__T053_SLOW_CORE_MS__) {
          await new Promise((r) => setTimeout(r, global.__T053_SLOW_CORE_MS__))
        }
        return {
          mode: 'embedded',
          coreId: 'core-test-1',
          epoch: 1,
          gateway: member,
          close: async () => {},
        }
      },
    }
  }
  if (request === '@khy/core/server') return {}
  return origLoad.apply(this, arguments)
}

// stdin 监听桩（不打桩会挂在跑床进程的 stdin 上）
Object.defineProperty(process, 'stdin', {
  value: { on: () => {} },
  configurable: true,
})
process.env.KHY_OS_DIR = REPO
// 关掉模型列表预热：预热会在后台发起一次采集，与跑床逐场景的 ctl 抢同一轮
// 单飞，结果不可确定性（2026-12-10 起 host 有预热 + 缓存）。
process.env.KHY_MODEL_LIST_PREWARM = 'false'

const BUNDLE = path.join(SANDBOX, 'host-bundle.mjs')
esbuild.buildSync({
  entryPoints: [path.join(APP_DIR, 'src', 'host', 'index.ts')],
  outfile: BUNDLE,
  bundle: true,
  format: 'esm',
  platform: 'node',
  absWorkingDir: APP_DIR,
  logLevel: 'silent',
})

// ── 抓 host 日志（send() 无 IPC 时回落 console.log('[host] {json}')）──────
const hostLogs = []
const realLog = console.log
console.log = (...args) => {
  hostLogs.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '))
}
const out = (line) => process.stdout.write(line + '\n')

function waitFor(pred, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = () => {
      if (pred()) return resolve()
      if (Date.now() - t0 > timeoutMs) return reject(new Error('waitFor 超时: ' + hostLogs.slice(-5).join(' | ')))
      setTimeout(tick, 20)
    }
    tick()
  })
}

// `fresh` 默认 true：每个场景前先发 models.invalidate。host 自 2026-12-10 起有
// 90s TTL 缓存 + 单飞，不失效的话第二个场景会命中第一个场景的缓存（那正是缓存
// 该有的行为，跑床要的却是逐场景的独立观测）。要测缓存本身时传 false。
async function askModelsList({ fresh = true } = {}) {
  if (fresh) {
    process.emit('message', { type: 'models.invalidate', reason: 'harness-scenario' })
    await new Promise((r) => setTimeout(r, 10))
  }
  const before = hostLogs.length
  process.emit('message', {
    type: 'models.list',
    id: `t-${Math.random().toString(36).slice(2)}`,
  })
  await waitFor(() => hostLogs.slice(before).some((l) => l.startsWith('[host] {')))
  const line = hostLogs.slice(before).find((l) => l.startsWith('[host] {'))
  return JSON.parse(line.slice('[host] '.length))
}

// ── 场景表（embedded 与 attached 跑同一批：投影结果必须逐条一致）──────────
const SCENARIOS = [
  {
    name: 'basic',
    ctl: {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'API 中转',
            display: { primary: 'gpt-5', secondary: '视觉' },
            value: { adapter: 'api', model: 'gpt-5' },
          },
          {
            kind: 'external-agent',
            group: 'opencode',
            display: {
              primary: 'glm-5(opencode·zen)',
              secondary: '直连 ● ready',
            },
            value: { adapter: 'opencode', model: 'opencode-zen/glm-5' },
          },
          {
            kind: 'external-agent',
            group: 'claudecode',
            display: {
              primary: 'step(claudecode·x)',
              secondary: '中继 ● ready',
            },
            value: { adapter: 'zzz-not-enabled', model: 'step-3' },
          },
          {
            kind: 'default-model',
            group: 'relay',
            display: { primary: 'Web 中转服务', secondary: '(默认模型)' },
            value: { adapter: 'relay', model: null },
          },
        ],
        diagnostics: {},
        auto: null,
      },
    },
  },
  {
    name: 'mode-axis',
    ctl: {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'm1' },
            value: { adapter: 'api', model: 'm1' },
          },
        ],
        diagnostics: {},
        auto: {
          kind: 'mode-axis',
          previewModel: '',
          modes: [
            { key: 'auto', label: 'Auto', current: true },
            { key: 'economy', label: '经济' },
          ],
        },
      },
    },
  },
  {
    name: 'single-auto',
    ctl: {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'm1' },
            value: { adapter: 'api', model: 'm1' },
          },
        ],
        diagnostics: {},
        auto: { kind: 'single-auto', previewModel: 'glm-5', modes: [] },
      },
    },
  },
  {
    name: 'duplicate-ids',
    ctl: {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'x' },
            value: { adapter: 'api', model: 'x' },
          },
          {
            kind: 'external-agent',
            group: 'api',
            display: { primary: 'x(投影重复)' },
            value: { adapter: 'api', model: 'x' },
          },
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'y' },
            value: { adapter: 'api', model: 'y' },
          },
        ],
        diagnostics: {},
        auto: null,
      },
    },
  },
  {
    name: 'notices-passthrough',
    ctl: {
      notices: [
        '正在初始化网关...',
        '已隐藏 2 个未通过实测的通道（可用 khy gateway status 查看详情）',
        '  - Kiro IDE (kiro): 未检测到通道可用',
      ],
      errors: [],
      result: {
        entries: [
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'm1' },
            value: { adapter: 'api', model: 'm1' },
          },
        ],
        diagnostics: {
          hiddenAdapters: [
            { name: 'Kiro IDE', type: 'kiro', reason: '未检测到通道可用' },
            { name: 'Cursor IDE', type: 'cursor', reason: '未检测到通道可用' },
          ],
          skippedUnavailableAdapters: 2,
          generationWarnCount: 1,
          filteredModelCount: 3,
          debounceRetried: 1,
          debounceRecovered: 1,
          backgroundDeepProbeStarted: 2,
        },
        auto: null,
      },
    },
  },
  {
    name: 'collect-throws',
    ctl: { throw: 'gateway 成员通道未接线：六成员调用面随 S4/S5 落地' },
  },
  {
    name: 'collect-empty',
    ctl: {
      errors: ['无已启用 AI 通道'],
      result: {
        entries: [],
        diagnostics: { skippedUnavailableAdapters: 0, hiddenAdapters: [] },
        auto: null,
      },
    },
  },
  {
    name: 'leaf-without-diagnostics',
    ctl: {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'g',
            display: { primary: 'm1' },
            value: { adapter: 'api', model: 'm1' },
          },
        ],
        auto: null,
      },
    },
  },
]

const { pathToFileURL } = require('node:url')

;(async () => {
  // 冷启动竞态场景（--cold-race）：把 obtainCoreNode 挂慢 400ms，在核心就绪**之前**
  // 就发 models.list。有修复（listModelOptions 等 ensureCoreBooted）→ 采集发生在
  // 就绪后，回 source=gateway 的投影；无修复 → loadGateway() 抛「核心尚未启动完成」
  // → host 静默回落 presets 静态目录（ok:true），正是 2026-11-30 用户截图那个病。
  if (process.argv.includes('--cold-race')) {
    global.__T053_SLOW_CORE_MS__ = 400
    global.__T053_COLLECT__ = {
      result: {
        entries: [
          {
            kind: 'model',
            group: 'API 中转',
            display: { primary: 'gpt-5' },
            value: { adapter: 'api', model: 'gpt-5' },
          },
        ],
        diagnostics: {},
        auto: null,
      },
    }
    await import(pathToFileURL(BUNDLE).href)
    const res = await askModelsList()
    out(
      'RESULT ' +
        JSON.stringify({ name: 'cold-race', res, gatewayCreates: global.__T053_GATEWAY_CREATES__ || 0 })
    )
    process.exit(0)
  }
  // ESM 动态 import（与真实 host 构建同构：out/host/index.js 也是 ESM，
  // import.meta.url → createRequire 才拿得到正确解析根）。
  await import(pathToFileURL(BUNDLE).href)
  await waitFor(() => hostLogs.some((l) => l.includes('core embedded 已就绪')))
  const fallbackLog = hostLogs.find((l) => l.includes('成员通道未接线') && l.includes('T-053'))
  if (fallbackLog) out('BOOT ' + fallbackLog)
  out('BOOT ' + (hostLogs.find((l) => l.includes('core embedded 已就绪')) || ''))
  out('BOOT ' + (hostLogs.find((l) => l.includes('便携工具 PATH 已注入')) || '(no path injection log)'))
  out(
    'BOOT ' +
      JSON.stringify({
        gatewayCreates: global.__T053_GATEWAY_CREATES__ || 0,
        collectOpts: global.__T053_COLLECT_OPTS__ || null,
      })
  )
  for (const sc of SCENARIOS) {
    global.__T053_COLLECT__ = sc.ctl
    const res = await askModelsList()
    out('RESULT ' + JSON.stringify({ name: sc.name, res }))
  }
  // 缓存 + 单飞（2026-12-10 P1）：同一份配置连续两次请求只采集一次；失效后必须
  // 重新采集（否则「刚配好的 key 90s 内看不到」）。
  {
    global.__T053_COLLECT__ = SCENARIOS[0].ctl
    global.__T053_COLLECT_CALLS__ = 0
    const first = await askModelsList({ fresh: true })
    const callsAfterFirst = global.__T053_COLLECT_CALLS__ || 0
    const second = await askModelsList({ fresh: false })
    out(
      'RESULT ' +
        JSON.stringify({
          name: 'cache-hit',
          res: second,
          firstRowCount: first.models.length,
          callsAfterFirst,
          callsAfterSecond: global.__T053_COLLECT_CALLS__ || 0,
        })
    )
    const third = await askModelsList({ fresh: true })
    out(
      'RESULT ' +
        JSON.stringify({ name: 'cache-invalidate', res: third, callsAfterInvalidate: global.__T053_COLLECT_CALLS__ || 0 })
    )
  }
  process.exit(0)
})().catch((err) => {
  process.stderr.write('HARNESS FAILED: ' + String((err && err.stack) || err) + '\n')
  process.stderr.write('LOGS: ' + hostLogs.join('\n') + '\n')
  process.exit(1)
})
