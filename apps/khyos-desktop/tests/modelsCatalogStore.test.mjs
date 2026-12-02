// 模型选项表存储的回归契约（T-053 缓存失效三件套）。
//
// 此前的模块缓存是一行 `let cached: ModelOption[] | null`：首屏失败 → error 分支
// 常驻且没有任何重试入口；首屏采到一个旧表 → 永不再刷新。本文件锁：
//   ① 成功即缓存，二次 ensure 不再打 host（模块级共享）；
//   ② 失败不写成空表——已有好表时原样保留，只报 error；
//   ③ 失败且无表 → 自动重试一次（2.5s），仍失败才落 error；
//   ④ refreshModelCatalog = 强制重取（刷新路径，不自动重试）；
//   ⑤ invalidateModelCatalog = 丢缓存，下次 ensure 重取；
//   ⑥ describeModelListDiagnostics = 诊断回传的渲染位（纯函数）。
import { test, mock } from 'node:test'
import assert from 'node:assert'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// window.__KHYOS__ 桩必须在 import 之前装好（模块只在调用时读它，但类型上要先存在）。
const calls = []
let impl = async () => ({ ok: true, models: [], diagnostics: null })
globalThis.window = {
  __KHYOS__: {
    listModels: (...args) => {
      calls.push(args)
      return impl()
    },
  },
}

const mod = await import(pathToFileURL(path.resolve(here, '../src/renderer/utils/useModelCatalog.ts')).href)
const {
  ensureModelCatalog,
  refreshModelCatalog,
  invalidateModelCatalog,
  getModelCatalogState,
  describeModelListDiagnostics,
} = mod

const OPTIONS = [
  {
    id: 'auto',
    label: '★ Auto',
    format: 'openai',
    adapter: 'auto',
    model: '',
    fromUpstream: true,
  },
  {
    id: 'api/gpt-5',
    label: 'gpt-5',
    format: 'openai',
    adapter: 'api',
    model: 'gpt-5',
    fromUpstream: true,
  },
]
const DIAG = {
  source: 'gateway',
  notices: ['已隐藏 1 个未通过实测的通道'],
  hiddenAdapters: [{ name: 'Kiro', type: 'kiro', reason: '未检测到' }],
  skippedUnavailableAdapters: 1,
}

test('ensure：成功 → 进缓存并回传 diagnostics；二次 ensure 不再打 host', async () => {
  invalidateModelCatalog()
  impl = async () => ({ ok: true, models: OPTIONS, diagnostics: DIAG })
  const s1 = await ensureModelCatalog()
  assert.equal(s1.loading, false)
  assert.equal(s1.error, '')
  assert.equal(s1.options.length, 2)
  assert.equal(s1.diagnostics.source, 'gateway')
  const before = calls.length
  const s2 = await ensureModelCatalog()
  assert.equal(calls.length, before, '缓存命中不再请求')
  assert.equal(s2.options.length, 2)
})

test('ensure：失败 → error 分支；不把缓存写成空表（已有好表时原样保留）', async () => {
  invalidateModelCatalog()
  impl = async () => ({ ok: true, models: OPTIONS, diagnostics: DIAG })
  await ensureModelCatalog()
  impl = async () => ({ ok: false, error: 'host 无响应' })
  const s = await refreshModelCatalog()
  assert.equal(s.error, 'host 无响应')
  assert.equal(s.options.length, 2, '上一次的好表不许被失败清掉')
})

test('ensure：失败且无表 → 2.5s 后自动重试一次；成功则恢复', async (t) => {
  invalidateModelCatalog()
  let n = 0
  impl = async () => {
    n += 1
    if (n === 1) return { ok: false, error: '第一次失败' }
    return { ok: true, models: OPTIONS, diagnostics: DIAG }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const s1 = await ensureModelCatalog()
  assert.equal(s1.error, '第一次失败')
  assert.equal(s1.options.length, 0, '无表时失败不伪造内容')
  assert.equal(n, 1)
  t.mock.timers.tick(2500)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  const s2 = await ensureModelCatalog()
  assert.equal(n, 2, '自动重试恰好一次')
  assert.equal(s2.error, '')
  assert.equal(s2.options.length, 2, '重试成功后表落地')
  t.mock.timers.reset()
})

test('ensure：重试后仍失败 → 落 error 且不再自动重试（刷新路径留给用户）', async (t) => {
  invalidateModelCatalog()
  let n = 0
  impl = async () => {
    n += 1
    return { ok: false, error: `第 ${n} 次失败` }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await ensureModelCatalog()
  t.mock.timers.tick(2500)
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(10000)
  await Promise.resolve()
  await Promise.resolve()
  const s = getModelCatalogState()
  assert.equal(n, 2, '最多自动重试一次，没有无限重试')
  assert.equal(s.error, '第 2 次失败')
  assert.equal(s.options.length, 0, '失败分支不许把空表伪装成有空表')
  t.mock.timers.reset()
})

test('refresh：强制重取并覆盖缓存（刷新路径）', async () => {
  invalidateModelCatalog()
  impl = async () => ({ ok: true, models: OPTIONS, diagnostics: DIAG })
  await ensureModelCatalog()
  const next = [
    {
      id: 'api/new',
      label: 'new',
      format: 'openai',
      adapter: 'api',
      model: 'new',
      fromUpstream: true,
    },
  ]
  impl = async () => ({
    ok: true,
    models: next,
    diagnostics: { source: 'gateway' },
  })
  const s = await refreshModelCatalog()
  assert.deepEqual(
    s.options.map((o) => o.id),
    ['api/new']
  )
  const before = calls.length
  await ensureModelCatalog()
  assert.equal(calls.length, before, '刷新后的新表同样进缓存')
})

test('invalidate：丢缓存与诊断，下次 ensure 重新拉取', async () => {
  invalidateModelCatalog()
  impl = async () => ({ ok: true, models: OPTIONS, diagnostics: DIAG })
  await ensureModelCatalog()
  invalidateModelCatalog()
  const before = calls.length
  const s = await ensureModelCatalog()
  assert.equal(calls.length, before + 1, '失效后重新拉取')
  assert.equal(s.options.length, 2)
})

test('ensure / refresh：并发调用合并在途请求，不重复探测 host', async () => {
  invalidateModelCatalog()
  let resolveRequest
  impl = () => new Promise((resolve) => { resolveRequest = resolve })
  const before = calls.length
  const first = ensureModelCatalog()
  const second = ensureModelCatalog()
  const refreshed = refreshModelCatalog()
  assert.equal(first, second, '并发 ensure 必须返回同一个在途 promise')
  assert.equal(first, refreshed, '在途请求期间的 refresh 不得再打一次 host')
  assert.equal(calls.length, before + 1, '只产生一个在途请求')
  resolveRequest({ ok: true, models: OPTIONS, diagnostics: DIAG })
  const [s1, s2, s3] = await Promise.all([first, second, refreshed])
  assert.equal(s1, s2)
  assert.equal(s2, s3)
  assert.equal(s1.loading, false)
  assert.equal(s1.options, OPTIONS)
})

test('invalidate：在途失效保持 loading，旧请求晚到不写回，新请求可独立完成', async () => {
  invalidateModelCatalog()
  const pending = []
  impl = () => new Promise((resolve) => { pending.push(resolve) })
  const oldRequest = ensureModelCatalog()
  assert.equal(getModelCatalogState().loading, true)
  const before = calls.length

  invalidateModelCatalog()
  const invalidated = getModelCatalogState()
  assert.equal(invalidated.loading, true, '失效不能把加载态悬在 true，也不能先灭再亮')
  assert.equal(invalidated.options.length, 0, '旧缓存必须立即失效')

  // 模拟失效后 effect / 调用方接手；不得被旧 promise 阻塞。
  const newRequest = ensureModelCatalog()
  assert.equal(calls.length, before + 1, '失效后恰好重新请求一次')
  pending[0]({ ok: true, models: [{ ...OPTIONS[0], id: 'stale' }], diagnostics: DIAG })
  await oldRequest
  const duringNew = getModelCatalogState()
  assert.equal(duringNew.loading, true, '旧请求完成不得提前清掉新请求的 loading')
  assert.equal(duringNew.options.length, 0, '旧请求结果不得回填')

  pending[1]({ ok: true, models: OPTIONS, diagnostics: DIAG })
  const settled = await newRequest
  assert.equal(settled.loading, false)
  assert.equal(settled.error, '')
  assert.deepEqual(settled.options.map((o) => o.id), OPTIONS.map((o) => o.id))
})

test('invalidate：无在途请求时进入待加载态，ensure 可重新拉取', async () => {
  invalidateModelCatalog()
  impl = async () => ({ ok: true, models: OPTIONS, diagnostics: DIAG })
  await ensureModelCatalog()
  invalidateModelCatalog()
  const invalidated = getModelCatalogState()
  assert.equal(invalidated.loading, true, '已失效但尚未接手时必须表现为待加载')
  assert.equal(invalidated.options.length, 0)
  const before = calls.length
  const s = await ensureModelCatalog()
  assert.equal(calls.length, before + 1)
  assert.equal(s.loading, false)
  assert.equal(s.options, OPTIONS)
})

test('preload 缺失 → 明错，不静默空表', async () => {
  invalidateModelCatalog()
  const saved = globalThis.window.__KHYOS__.listModels
  delete globalThis.window.__KHYOS__.listModels
  const s = await ensureModelCatalog()
  assert.match(s.error, /preload 未注入/)
  globalThis.window.__KHYOS__.listModels = saved
})

test('describeModelListDiagnostics：notices 原文优先（不重排造成同句两遍）', () => {
  const lines = describeModelListDiagnostics({
    notices: [
      '已隐藏 2 个未通过实测的通道（可用 khy gateway status 查看详情）',
      '  - Kiro IDE (kiro): 未检测到通道可用',
    ],
    skippedUnavailableAdapters: 2,
    hiddenAdapters: [{ name: 'Kiro IDE', type: 'kiro', reason: '未检测到通道可用' }],
  })
  assert.deepEqual(lines, [
    '已隐藏 2 个未通过实测的通道（可用 khy gateway status 查看详情）',
    '  - Kiro IDE (kiro): 未检测到通道可用',
  ])
})

// 进度旁白必须滤掉（2026-11-30 回归修复）：采集叶的 notice 是「终端边采边播」的
// 流水——逐通道探测行一次 18 行、阶段叙述若干行。整包渲染进选择器脚注会把弹层
// 撑到几百像素、把模型行顶出窗口（实测：用户看到半屏 [n/18] 而选不到模型）。
// 结论行（已隐藏 N 个…/已启动 N 个后台深测…）必须保留——那正是「列表为什么不全」。
test('describeModelListDiagnostics：滤掉进度旁白（逐通道探测行/阶段叙述），保留结论行', () => {
  const lines = describeModelListDiagnostics({
    source: 'gateway',
    notices: [
      '正在初始化网关...',
      '正在获取适配器状态...',
      '检测各通道连通性（18 通道，总超时 30s）...',
      '  [10/18 55.6%] ✗ kiro (257ms)',
      '  [18/18 100.0%] ✓ claude (450ms)',
      '已隐藏 12 个未通过实测的通道（可用 khy gateway status 查看详情）',
      '  - Kiro IDE (kiro): 未检测到通道可用',
      '  - 其余 9 个通道请用 khy gateway status 查看完整原因',
      '已启动 4 个后台深测任务（strict 通道），下次 /model 会显示更准确告警',
    ],
    skippedUnavailableAdapters: 12,
  })
  assert.deepEqual(lines, [
    '已隐藏 12 个未通过实测的通道（可用 khy gateway status 查看详情）',
    '  - Kiro IDE (kiro): 未检测到通道可用',
    '  - 其余 9 个通道请用 khy gateway status 查看完整原因',
    '已启动 4 个后台深测任务（strict 通道），下次 /model 会显示更准确告警',
  ])
  // 折叠渲染后脚注默认只露一行：默认行数必须远小于弹层高度预算
  assert.ok(lines.length <= 8, `脚注行数必须受控（实际 ${lines.length}）——弹层向上展开，全量渲染会顶掉模型行`)
})

test('describeModelListDiagnostics：无 notices 时从结构化字段兜底', () => {
  const lines = describeModelListDiagnostics({
    skippedUnavailableAdapters: 4,
    hiddenAdapters: [
      { name: 'Kiro IDE', type: 'kiro', reason: '未检测到通道可用' },
      { name: 'Cursor IDE', type: 'cursor', reason: '未检测到通道可用' },
      { name: 'Trae IDE', type: 'trae', reason: '超时' },
      { name: 'Codex', type: 'codex', reason: '未安装' },
    ],
    generationWarnCount: 1,
    filteredModelCount: 3,
  })
  assert.equal(lines[0], '已隐藏 4 个未通过实测的通道（可用 khy gateway status 查看详情）')
  assert.equal(lines[1], '  - Kiro IDE (kiro): 未检测到通道可用')
  assert.equal(lines[4], '  - 其余 1 个通道请用 khy gateway status 查看完整原因')
  assert.ok(lines.some((l) => l.includes('探测告警 1 项')))
  assert.ok(lines.some((l) => l.includes('已过滤 3 个低置信模型')))
})

test('describeModelListDiagnostics：采集失败 / 兜底来源 / 重复 id 都有解释行', () => {
  const lines = describeModelListDiagnostics({
    source: 'presets',
    collectError: 'gateway 成员通道未接线：六成员调用面随 S4/S5 落地',
    duplicateIds: ['api/x', 'api/y'],
  })
  assert.ok(lines.some((l) => l.includes('模型采集失败') && l.includes('成员通道未接线')))
  assert.ok(lines.some((l) => l.includes('内置静态目录')))
  assert.ok(lines.some((l) => l.includes('合并了 2 个重复条目')))
})

test('describeModelListDiagnostics：null / 空诊断 → 无行', () => {
  assert.deepEqual(describeModelListDiagnostics(null), [])
  assert.deepEqual(describeModelListDiagnostics(undefined), [])
  assert.deepEqual(describeModelListDiagnostics({}), [])
})

// getSnapshot 引用稳定性（useSyncExternalStore 死循环回归）。
//
// getCatalogSnapshot 原先每次调用都 return 一个新对象，React 的 is() 比较于是恒为
// false：每次渲染都判定「快照变了」→ 当场安排下一次渲染 → 嵌套超过 50 层就抛
// "Maximum update depth exceeded"（React #185）。2026-11-24 实测：Composer 一挂载
// 即触发，componentStack 栈底是调用 useModelCatalog() 的 Composer；App 与
// ChatEmptyState 同样调它，所以根边界还会再捕到一条短栈。
//
// useModelCatalog() 的 getSnapshot 与 getModelCatalogState() 走同一个
// catalogSnapshot()，所以锁住这里的引用稳定性就等于锁住 hook 的那个不变量。
test('getModelCatalogState：状态没变时返回同一个引用（useSyncExternalStore 快照稳定性）', async () => {
  invalidateModelCatalog()
  await ensureModelCatalog()

  const a = getModelCatalogState()
  const b = getModelCatalogState()
  const c = getModelCatalogState()
  assert.equal(a, b, '无变化时重复读取必须是同一个引用，否则 useSyncExternalStore 会无限重渲染')
  assert.equal(b, c)

  // 空表也要稳定：catalogOptions ?? [] 里的 [] 是每次新建，必须走共享空数组常量，
  // 否则「重建对象」这条路照样每次都命中。
  invalidateModelCatalog()
  const e1 = getModelCatalogState()
  const e2 = getModelCatalogState()
  assert.equal(e1, e2, '空表的快照同样必须引用稳定')
  assert.equal(e1.options.length, 0)
})

// 诊断回传必须有人消费（2026-11-30：「模型列表和终端不统一」投诉的修复面）。
//
// T-053 之前 describeModelListDiagnostics 在全仓只有定义处——采集失败走 presets
// 静态兜底时，选择器与正常态长得一模一样：用户看到「每家 1 个模型」却不知道那是
// 内置目录、不知道为什么采不到，也没有刷新入口（重试按钮挂在 groups.length===0
// 分支上，兜底态 16 组 > 0 永不出现）。本测试锁住 Composer 的接线不断。
test('Composer：选择器渲染采集诊断并留刷新入口（诊断回传的消费方）', () => {
  const composer = readFileSync(
    path.resolve(here, '../src/renderer/components/composer/Composer.tsx'),
    'utf8'
  )
  assert.ok(
    composer.includes('describeModelListDiagnostics(catalog.diagnostics)'),
    'Composer 必须消费 describeModelListDiagnostics——诊断回传不能没有渲染位'
  )
  assert.ok(composer.includes('diagLines.map'), '诊断行必须有实际渲染点，不是只 import')
  assert.ok(
    composer.includes('refreshModelCatalog()'),
    '兜底态必须有刷新入口：groups.length>0 时空态重试分支不出现，静态目录态将没有任何自救路径'
  )
})