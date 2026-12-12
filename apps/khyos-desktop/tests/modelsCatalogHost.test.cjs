'use strict'

// modelsCatalogHost.test.cjs — T-053 桌面投影层行为测试（跑 host/index.ts 真码）
//
// 覆盖（对应台账 T-053 期望项 1/2/4 的桌面侧）：
//   ① 投影判定：external-agent 行「源适配器已启用即算上游」；模式轴只投影单行
//      Auto（id='auto'、model=''、fromUpstream=true 的形状锁定）；default-model
//      行保持调暗（显式差异）；id 撞车去重且记入 diagnostics.duplicateIds；
//   ② 采集叶 notices/diagnostics 原样回传（「隐藏了哪些适配器、为什么」）；
//   ③ 采集抛错/采空 → presets 兜底可达（修「采集失败只剩一行 ★Auto」），
//      失败原因进 diagnostics.collectError；
//   ④ host 治理：attached 模式下网关成员是死代理 → 回落宿主本地实例照常采集，
//      且与 embedded 路径的投影结果逐条一致（小号对拍）；
//   ⑤ 便携工具 PATH 注入（存在性门控 + 可迁移解析），注入记录随诊断回传。
//
// 跑床在子进程里（modelsCatalogHost.harness.cjs）：host 是入口脚本，bootCore 一
// 进程只跑一次，两种启动路径必须分开进程。host 真码 vs 终端真码的同 dataHome
// 对拍探针要真起 Electron host 与后端网关（分钟级），由批次实跑探针承担。

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

const HARNESS = path.join(__dirname, 'modelsCatalogHost.harness.cjs')

// 两种模式共用同一个沙箱目录：pathInjected 等路径字段要能逐条对拍。
const SHARED_SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 't053-shared-'))

function runHarness(mode) {
  const r = spawnSync(process.execPath, [HARNESS, mode, '--sandbox', SHARED_SANDBOX], {
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.equal(r.status, 0, `跑床(${mode})退出码 ${r.status}: ${r.stderr}`)
  const boots = []
  const results = {}
  // metas 存整条 RESULT 行（缓存/单飞用例要读 res 以外的计数，如采集次数）。
  const metas = {}
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('BOOT ')) boots.push(line.slice(5))
    if (line.startsWith('RESULT ')) {
      const parsed = JSON.parse(line.slice(7))
      results[parsed.name] = parsed.res
      metas[parsed.name] = parsed
    }
  }
  assert.ok(Object.keys(results).length >= 8, `跑床(${mode})结果不足: ${Object.keys(results).join(',')}`)
  return { boots, results, metas }
}

const embedded = runHarness('embedded')
const attached = runHarness('attached')
const byId = (res) => Object.fromEntries(res.models.map((m) => [m.id, m]))

test('T-053 投影：external-agent 行按「源适配器已启用」判定上游态', () => {
  const res = embedded.results.basic
  const m = byId(res)
  assert.equal(res.ok, true)
  assert.equal(m['api/gpt-5'].fromUpstream, true, 'model 行恒为上游')
  assert.equal(m['opencode/opencode-zen/glm-5'].fromUpstream, true, '源适配器已启用 → 算上游（不再一律调暗）')
  assert.equal(m['zzz-not-enabled/step-3'].fromUpstream, false, '源适配器未启用 → 不算上游')
  assert.equal(m.relay.fromUpstream, false, 'default-model 占位行保持调暗（显式投影差异，见 host 注释）')
  assert.deepEqual(m['api/gpt-5'].tags, ['视觉'], '能力徽章仍从 secondary 提取')
  assert.equal(res.diagnostics.source, 'gateway')
})

test('T-053 投影：模式轴只投影单行 Auto，形状锁定（id/model/label/fromUpstream）', () => {
  const res = embedded.results['mode-axis']
  const autos = res.models.filter((m) => m.adapter === 'auto')
  assert.equal(autos.length, 1, '模式轴不铺四行，只留单行 Auto')
  assert.deepEqual(
    {
      id: autos[0].id,
      model: autos[0].model,
      fromUpstream: autos[0].fromUpstream,
      label: autos[0].label,
      first: res.models[0].id,
    },
    {
      id: 'auto',
      model: '',
      fromUpstream: true,
      label: '★ Auto',
      first: 'auto',
    },
    "桌面 Auto 形状：model 留空（与 TUI 的 model:'auto' 显式不统一，取舍见 ensureAutoOption 注释）"
  )
  assert.equal(res.diagnostics.auto.kind, 'mode-axis', '四档明细随诊断回传，不静默丢')
  assert.deepEqual(
    res.diagnostics.auto.modes.map((x) => x.key),
    ['auto', 'economy']
  )
})

test('T-053 投影：single-auto 的预览模型进 Auto 标签', () => {
  const res = embedded.results['single-auto']
  assert.equal(res.models[0].label, '★ Auto · glm-5')
  assert.equal(res.diagnostics.auto.previewModel, 'glm-5')
})

test('T-053 投影：id 撞车去重，重复 id 记入 diagnostics.duplicateIds（不静默丢）', () => {
  const res = embedded.results['duplicate-ids']
  assert.equal(res.models.filter((m) => m.id === 'api/x').length, 1, '重复 id 只保留首条')
  assert.deepEqual(res.diagnostics.duplicateIds, ['api/x'])
  assert.ok(
    res.models.some((m) => m.id === 'api/y'),
    '去重不影响其他行'
  )
})

test('T-053 回传：采集叶 notices 与结构化 diagnostics 原样进 models.listResult', () => {
  const res = embedded.results['notices-passthrough']
  assert.deepEqual(res.diagnostics.hiddenAdapters[0], {
    name: 'Kiro IDE',
    type: 'kiro',
    reason: '未检测到通道可用',
  })
  assert.equal(res.diagnostics.skippedUnavailableAdapters, 2)
  assert.equal(res.diagnostics.generationWarnCount, 1)
  assert.equal(res.diagnostics.filteredModelCount, 3)
  assert.equal(res.diagnostics.debounceRetried, 1)
  assert.equal(res.diagnostics.debounceRecovered, 1)
  assert.equal(res.diagnostics.backgroundDeepProbeStarted, 2)
  assert.ok(
    res.diagnostics.notices.some((n) => n.includes('已隐藏 2 个未通过实测的通道')),
    'emitDiagnostics 文案透传'
  )
  assert.ok(res.diagnostics.notices.includes('正在初始化网关...'), '阶段旁白一并透传')
})

test('T-053 兜底：采集抛错 → presets 兜底可达 + collectError 回传（不再只剩一行 ★Auto）', () => {
  const res = embedded.results['collect-throws']
  assert.equal(res.ok, true)
  assert.equal(res.diagnostics.source, 'presets')
  assert.ok(res.diagnostics.collectError.includes('成员通道未接线'), '失败原因回传，不静默')
  const ids = res.models.map((m) => m.id)
  assert.equal(ids.filter((i) => i === 'auto').length, 1, 'Auto 仍在兜底表里')
  assert.ok(ids.includes('openai') && ids.includes('anthropic') && ids.includes('zhipu/glm-5'), 'presets 行全部可达')
  assert.equal(res.models.filter((m) => m.fromUpstream).length, 1, '兜底行只有 Auto 不算上游，其余调暗')
})

test('T-053 兜底：采集返回空 → 落 presets 且 onError 文案回传', () => {
  const res = embedded.results['collect-empty']
  assert.equal(res.diagnostics.source, 'presets')
  assert.ok(res.diagnostics.errors.includes('无已启用 AI 通道'))
  assert.ok(res.models.some((m) => m.id === 'openai'))
})

test('T-053 兜底：采集叶不给 diagnostics 字段（旧版）→ host 侧兜底成空对象', () => {
  const res = embedded.results['leaf-without-diagnostics']
  assert.equal(res.diagnostics.skippedUnavailableAdapters, 0)
  assert.deepEqual(res.diagnostics.hiddenAdapters, [])
  assert.deepEqual(res.diagnostics.duplicateIds, [])
  assert.equal(res.diagnostics.auto, null)
})

test('T-053 治理：attached（网关成员死代理）→ 回落宿主本地实例，采集照常且与 embedded 逐条一致', () => {
  const bootLine = attached.boots.find((b) => b.includes('T-053 attached 兜底'))
  assert.ok(bootLine, 'attached 启动必须留下换路日志：' + JSON.stringify(attached.boots))
  // 小号对拍：两种启动路径的投影结果必须一致（fallback 对投影层透明）。
  // 请求 id 是每次随机生成的，对拍前剥掉。
  const strip = (res) => {
    const c = { ...res }
    delete c.id
    return c
  }
  for (const name of Object.keys(embedded.results)) {
    assert.deepEqual(
      strip(attached.results[name]),
      strip(embedded.results[name]),
      `场景 ${name}：attached 与 embedded 的 models.listResult 必须一致`
    )
  }
})

test('T-053 治理：便携工具 PATH 注入（存在性门控），注入记录随 diagnostics 回传', () => {
  const bootLine = embedded.boots.find((b) => b.includes('便携工具 PATH 已注入'))
  assert.ok(bootLine, '必须留下 PATH 注入日志：' + JSON.stringify(embedded.boots))
  assert.match(bootLine, /2-tools[\\/]agent[\\/]opencode/, '注入的是沙箱便携 opencode 目录')
  const injected = embedded.results.basic.diagnostics.pathInjected
  assert.equal(injected.length, 1, '只注入存在的目录')
  assert.match(injected[0], /2-tools[\\/]agent[\\/]opencode$/, 'pathInjected 与启动日志同一目录')
  // attached 跑床同沙箱同布局，注入记录也应一致
  assert.deepEqual(attached.results.basic.diagnostics.pathInjected, injected)
})

test('T-053 治理：bootCore 经 createGateway 造本地实例并注入 core 成员（attached 兜底的物质基础）', () => {
  const bootInfo = JSON.parse(embedded.boots.find((b) => b.startsWith('{')))
  assert.ok(bootInfo.gatewayCreates >= 1, '本地网关实例已由 B1 工厂造出')
})

// 冷启动竞态（2026-11-30 真机复现并修复）：渲染层挂载即拉模型列表，而 bootCore 在
// 启动热身的 setTimeout 里跑——列表请求常常早于核心就绪。旧行为：loadGateway() 抛
// 「核心尚未启动完成」→ host 回落 presets 静态目录并**以 ok:true 返回** → 渲染层
// 把它当成功答案缓存整场会话，用户看到内置目录而非实时清单（截图：Auto/两家官方
// 各 1 条），诊断里的 collectError 无渲染位可去。修复：listModelOptions 先等
// ensureCoreBooted 再采集。跑床把 obtainCoreNode 挂慢 400ms、在就绪前发请求。
test('T-053 冷启动竞态：列表请求早于核心就绪时等就绪后采集，不回落静态目录', () => {
  const r = spawnSync(
    process.execPath,
    [HARNESS, 'embedded', '--sandbox', SHARED_SANDBOX, '--cold-race'],
    { encoding: 'utf8', timeout: 120000 }
  )
  assert.equal(r.status, 0, `跑床(cold-race)退出码 ${r.status}: ${r.stderr}`)
  const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '))
  assert.ok(line, `跑床(cold-race)没有结果行: ${r.stdout}`)
  const { res, gatewayCreates } = JSON.parse(line.slice(7))
  assert.equal(
    res.diagnostics.source,
    'gateway',
    '核心就绪前到达的列表请求必须等就绪后采集——回落 presets 会被渲染层当成功答案缓存整场会话'
  )
  assert.equal(res.diagnostics.collectError, '', '不产生「核心尚未启动完成」这类采集失败')
  assert.ok(res.models.some((m) => m.id === 'api/gpt-5'), '采集叶的投影行必须到达，而不是静态目录')
  assert.equal(gatewayCreates, 1, '启动热身与列表请求共用单飞：整个进程只建一次网关')
})

// 单飞 + TTL 缓存（2026-12-10 P1）：模型选择器每次打开都会打 models.list，超时后
// 还会 2.5s 自动重试 + 用户点「重试」。此前每一笔都整条链重跑（等核心 → init →
// 全通道探测 → 逐通道 listModels，冷启十几到几十秒），叠起来就是「越点越慢、
// 最后 45s 超时 0 家」。现在：同一份配置的第二笔请求命中缓存，不重复采集；
// models.invalidate（改 key / 切通道 / 手动刷新）之后必须重新采集。
test('P1 缓存：连续两笔 models.list 只采集一次，失效后重新采集', () => {
  for (const [mode, run] of [['embedded', embedded], ['attached', attached]]) {
    const hit = run.metas['cache-hit']
    assert.ok(hit, `${mode} 跑床缺 cache-hit 结果`)
    assert.equal(hit.callsAfterFirst, 1, `${mode}：首笔请求必须真采集一次`)
    assert.equal(hit.callsAfterSecond, 1, `${mode}：第二笔请求应命中缓存，不得再采集`)
    assert.deepEqual(
      hit.res.models.map((m) => m.id),
      run.results.basic.models.map((m) => m.id),
      `${mode}：缓存回包与首笔逐条一致（不是空表/错表）`
    )
    const invalidated = run.metas['cache-invalidate']
    assert.ok(invalidated, `${mode} 跑床缺 cache-invalidate 结果`)
    assert.equal(invalidated.callsAfterInvalidate, 2, `${mode}：失效后必须重新采集一次`)
    assert.ok(
      invalidated.res.models.some((m) => m.id === 'api/gpt-5'),
      `${mode}：失效后的结果来自新采集，不是旧缓存`
    )
  }
})
