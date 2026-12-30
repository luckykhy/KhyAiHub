// 同端点池合并 + 脏端点可见性。
//
// 案发现场（2026-12-09，用户报「commandcode 的两个池各 116 条，一模一样」）：
// `commandcode` 与 `commandcode-free` 都指向 api.commandcode.ai/provider/v1，
// 远端 /v1/models 吐同一份清单，列表里就出现两组完全相同的模型，用户无从选择。
// 另一头是 cc-switch 导入的历史池里躺着 `u` / `v` 这种端点值——请求层连 URL 都
// 拼不出来，但池里有 key，以前静默消失。
//
// 这里钉住三件事：同端点合成一组、脏端点留可见占位、cc_switch_ 池不参与合并
// （它们的池名是协议账本的主键）。

const test = require('node:test')
const assert = require('node:assert')

// upstreamModelProbe 在 apiAdapter 顶部被解构，必须在 require 之前塞进 require.cache。
const probePath = require.resolve('../../src/services/gateway/upstreamModelProbe.js')
let remoteByEndpoint = {}
require.cache[probePath] = {
  id: probePath,
  filename: probePath,
  loaded: true,
  exports: {
    fetchUpstreamModels: async ({ endpoint }) => remoteByEndpoint[endpoint] || null,
    probeUpstreamModels: async ({ endpoint }) => {
      const models = remoteByEndpoint[endpoint]
      return models
        ? { ok: true, status: 200, models, error: '' }
        : { ok: false, status: 502, models: [], error: '' }
    },
    buildProxyDispatcher: () => null,
  },
}

const servicePath = require.resolve('../../src/services/multiFreeService.js')
require.cache[servicePath] = {
  id: servicePath,
  filename: servicePath,
  loaded: true,
  exports: class {
    getAvailableProviders() {
      return []
    }
    getStatus() {
      return { available: false, configuredProviders: [], provider: '' }
    }
  },
}

const pool = require('../../src/services/apiKeyPool.js')
const registry = require('../../src/services/customProviderRegistry.js')
const apiAdapter = require('../../src/services/gateway/adapters/apiAdapter.js')

function stubPools(pools) {
  pool.init = () => {}
  pool.getProviders = () => Object.keys(pools)
  pool.hasAvailableKeys = (key) => Boolean(pools[key])
  pool.pick = (key) => {
    const p = pools[key]
    if (!p) return null
    p.pickCount = (p.pickCount || 0) + 1
    return { key: `k-${key}`, endpoint: p.endpoint, keyId: `id-${key}`, label: p.label, proxy: '' }
  }
  pool.markSuccess = () => {}
  pool.listAvailableKeys = (key) =>
    pools[key] ? [{ label: pools[key].label, endpoint: pools[key].endpoint }] : []
  registry.listProviders = () =>
    Object.entries(pools).map(([key, p]) => ({
      poolKey: key,
      name: p.name,
      models: p.models,
      defaults: null,
    }))
}

test('同端点两池只出一组，模型取并集', async () => {
  remoteByEndpoint = {}
  stubPools({
    mera: { name: 'Merged A', endpoint: 'https://same.example/v1', label: '', models: ['a-only'] },
    merb: { name: 'Merged B', endpoint: 'https://same.example/v1/', label: '', models: ['b-only'] },
  })
  const rows = await apiAdapter.listModels()
  const groups = new Set(rows.map((r) => r.upstreamProvider))
  assert.equal(groups.size, 1, `同端点应只留一组，实际：${[...groups].join(',')}`)
  assert.equal(rows.length, 2, '两个池的静态清单要并集，不能只剩一家的')
  assert.deepEqual(
    rows.map((r) => r.id).sort(),
    ['api:mera:a-only', 'api:mera:b-only'],
    '行挂在主池名下——主池是静态清单多的那个，同数量时按名字长度定'
  )
  assert.match(rows[0].description, /同端点合并/)
})

test('主池远端探测空时换成员 key 再试', async () => {
  remoteByEndpoint = { 'https://same.example/v1': null, 'https://same.example/v1/': ['from-b'] }
  stubPools({
    mera: { name: 'Merged A', endpoint: 'https://same.example/v1', label: '', models: [] },
    merb: { name: 'Merged B', endpoint: 'https://same.example/v1/', label: '', models: [] },
  })
  const rows = await apiAdapter.listModels()
  assert.equal(rows.length, 1, '第二个 key 的远端结果必须被采纳')
  assert.equal(rows[0].id, 'api:mera:from-b')
})

test('每个池只 pick 一次，轮询游标不错位', async () => {
  remoteByEndpoint = {}
  const pools = {
    once: { name: 'Once', endpoint: 'https://once.example/v1', label: '', models: ['m1'] },
  }
  stubPools(pools)
  await apiAdapter.listModels()
  assert.equal(pools.once.pickCount, 1, 'pick 会推进游标并计一次 totalRequests，调两遍等于白吃配额')
})

test('端点不是 URL 的池留 disabled 占位，而不是消失', async () => {
  remoteByEndpoint = {}
  stubPools({
    'cc-switch:c_bad': { name: 'Bad', endpoint: 'u', label: 'cc-switch:B', models: ['x'] },
  })
  const rows = await apiAdapter.listModels()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].disabled, true)
  assert.match(rows[0].id, /__invalid_endpoint__$/)
  assert.match(rows[0].description, /不是合法的 http\(s\) 地址/)
  assert.equal(rows[0].upstreamProvider, 'cc-switch:B', '分组标签要留住用户的池标签')
})

test('cc_switch 卡片池与同端点同协议的普通池合成一组', async () => {
  remoteByEndpoint = {}
  stubPools({
    plain: { name: 'Plain', endpoint: 'https://shared.example/v1', label: '', models: ['p1'] },
    cc_switch_c_abc: { name: 'Card', endpoint: 'https://shared.example/v1', label: '', models: ['c1'] },
  })
  const rows = await apiAdapter.listModels()
  const groups = [...new Set(rows.map((r) => r.upstreamProvider))]
  assert.equal(groups.length, 1, '端点与协议都相同的两张卡是同一家，名字不同只是历史遗留')
  assert.deepEqual(rows.map((r) => r.id).sort(), ['api:plain:c1', 'api:plain:p1'])
})

test('被 slotProtocols 钉住协议覆盖的池不参与合并', async () => {
  remoteByEndpoint = {}
  stubPools({
    plain: { name: 'Plain', endpoint: 'https://shared.example/v1', label: '', models: ['p1'] },
    cc_switch_c_abc: { name: 'Card', endpoint: 'https://shared.example/v1', label: '', models: ['c1'] },
  })
  const slotProtocols = require('../../src/services/gateway/slotProtocols.js')
  const saved = slotProtocols.listOverriddenPools
  slotProtocols.listOverriddenPools = () => new Set(['cc_switch_c_abc'])
  try {
    const rows = await apiAdapter.listModels()
    const groups = [...new Set(rows.map((r) => r.upstreamProvider))].sort()
    assert.deepEqual(groups, ['Card', 'Plain'], '覆盖键是 api:<pool>:<model>，换掉池名覆盖就跟不上了')
  } finally {
    slotProtocols.listOverriddenPools = saved
  }
})
