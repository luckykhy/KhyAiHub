// Command Code 免费档/付费档必须分开且免费档完整：
//   1. 远端发现必须带 ?view=client（默认 /models 漏掉 24 个 hidden 模型，多数是免费档）；
//   2. 同端点的 commandcode 与 commandcode-free 不再合并成一组；
//   3. 免费组只收 badge=free / pricing 0 / :free 的模型，付费组收其余。
// 2026-12-17 用户反馈：Free 组缺模型且混入付费模型。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-cc-tier-'))
process.env.KHY_DATA_HOME = tmpHome

let lastProbeArgs = null
const REMOTE_MODELS = [
  { id: 'paid/big-model', badge: null, pricing: { inputCost: 0.6, outputCost: 2.4 } },
  { id: 'paid/plain', badge: null },
  { id: 'free/with-badge', badge: 'free' },
  { id: 'free/with-zero-price', badge: null, pricing: { inputCost: 0, outputCost: 0 } },
  { id: 'free/suffix:free', badge: null },
].map((m) => ({ id: m.id, contextWindow: 1000, badge: m.badge, pricing: m.pricing }))

// 先塞 probe 桩，再 require apiAdapter。
const probePath = require.resolve('../../src/services/gateway/upstreamModelProbe.js')
require.cache[probePath] = {
  id: probePath,
  filename: probePath,
  loaded: true,
  exports: {
    fetchUpstreamModels: async () => [],
    probeUpstreamModels: async (opts) => {
      lastProbeArgs = opts
      return { ok: true, status: 200, models: REMOTE_MODELS, error: '' }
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
    return p ? { key: `k-${key}`, endpoint: p.endpoint, keyId: `id-${key}`, label: '', proxy: '' } : null
  }
  pool.markSuccess = () => {}
  pool.listAvailableKeys = (key) => (pools[key] ? [{ label: '', endpoint: pools[key].endpoint }] : [])
  registry.listProviders = () =>
    Object.entries(pools).map(([poolKey, p]) => ({
      poolKey,
      name: p.name,
      models: p.models || [],
      defaults: null,
    }))
}

test('Command Code 免费/付费拆组 + client 目录全量免费档', async () => {
  stubPools({
    commandcode: {
      name: 'Command Code',
      endpoint: 'https://api.commandcode.ai/provider/v1',
      models: ['static-paid'],
    },
    'commandcode-free': {
      name: 'Command Code (Free)',
      endpoint: 'https://api.commandcode.ai/provider/v1',
      models: ['static-free:free'],
    },
  })
  const rows = await apiAdapter.listModels()
  assert.equal(lastProbeArgs && lastProbeArgs.listQuery, 'view=client', '必须请求 ?view=client')

  const free = rows.filter((r) => String(r.id).startsWith('api:commandcode-free:')).map((r) => r.id.slice('api:commandcode-free:'.length))
  const paid = rows.filter((r) => String(r.id).startsWith('api:commandcode:')).map((r) => r.id.slice('api:commandcode:'.length))
  assert.deepEqual(
    free.sort(),
    ['free/with-badge', 'free/with-zero-price', 'free/suffix:free'].sort(),
    '免费组只收免费档（badge/pricing 0/:free 后缀）'
  )
  assert.deepEqual(paid.sort(), ['paid/big-model', 'paid/plain'].sort(), '付费组只收付费档')
  assert.equal(
    rows.filter((r) => r.upstreamProvider === 'Command Code (Free)').length,
    3,
    '免费组标签与行数一致'
  )
  assert.equal(rows.filter((r) => r.upstreamProvider === 'Command Code').length, 2, '付费组单独成组')
})
