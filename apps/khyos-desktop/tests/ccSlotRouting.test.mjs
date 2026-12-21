// ccSlotRouting — per-slot endpoint routing (khy gateway) contract.
//
// Claude Code only reads one ANTHROPIC_BASE_URL + key, so per-slot endpoints
// are written as routable names api:<pool>:<model> with the base URL pointed at
// the khy gateway. This suite drives the real main-process module against temp
// dirs (KHY_CC_MODELS_DIR / KHY_DATA_HOME / CLAUDE_CONFIG_DIR), with the
// gateway start injected as a fake — no network, no Electron.
//
// Run: node --experimental-strip-types --test apps/khyos-desktop/tests/ccSlotRouting.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-cc-slot-'))
const MODELS_DIR = path.join(ROOT, 'models')
const CLAUDE_DIR = path.join(ROOT, 'claude')
const DATA_HOME = path.join(ROOT, 'data')
for (const dir of [MODELS_DIR, CLAUDE_DIR, DATA_HOME]) fs.mkdirSync(dir, { recursive: true })

const REGISTRY = {
  provider: 'command-code',
  displayName: 'Command Code',
  catalogVersion: 'test',
  models: [
    { id: 'model-a', name: 'Model A', group: 'Anthropic', context: 1000000, contextLabel: '1M', price: '$1', minPlan: 'goat', minPlanLabel: 'GOAT', available: true, vision: false, description: '', order: 1 },
    { id: 'model-b', name: 'Model B', group: 'Anthropic', context: 200000, contextLabel: '200K', price: '$1', minPlan: 'goat', minPlanLabel: 'GOAT', available: true, vision: false, description: '', order: 2 }
  ]
}
const PROVIDER = {
  baseUrl: 'http://127.0.0.1:1/v1',
  upstream: 'http://127.0.0.1:1/provider',
  apiKey: 'sk-provider-test-12345678',
  claudeConfigDir: CLAUDE_DIR
}
fs.writeFileSync(path.join(MODELS_DIR, 'registry.json'), JSON.stringify(REGISTRY, null, 2))
fs.writeFileSync(path.join(MODELS_DIR, 'provider.json'), JSON.stringify(PROVIDER, null, 2))

const SETTINGS = path.join(CLAUDE_DIR, 'settings.json')
fs.writeFileSync(
  SETTINGS,
  JSON.stringify(
    {
      model: 'model-a',
      env: {
        ANTHROPIC_BASE_URL: PROVIDER.baseUrl,
        ANTHROPIC_API_KEY: PROVIDER.apiKey,
        ANTHROPIC_AUTH_TOKEN: PROVIDER.apiKey,
        ANTHROPIC_MODEL: 'model-a'
      }
    },
    null,
    2
  )
)

process.env.KHY_CC_MODELS_DIR = MODELS_DIR
process.env.KHY_DATA_HOME = DATA_HOME
process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR

const mod = await import('../src/main/keyManager/claudeCodeModels.ts')

const FAKE_GATEWAY = {
  ok: true,
  endpoint: 'http://127.0.0.1:9999',
  token: 'relay-token-test',
  detail: 'fake gateway'
}
const deps = { ensureProxy: async () => FAKE_GATEWAY }

function readSettings() {
  return JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
}

test('initial state is direct (no routable names)', async () => {
  const d = await mod.listClaudeCodeModels()
  assert.equal(d.routing.active, false)
  assert.equal(d.routing.slots.main.model, 'model-a')
  assert.equal(d.routing.slots.haiku.model, '')
  // 直连槽位走 Claude Code 原生 Anthropic 线，必须标成「无需转换」而不是「未识别」
  assert.equal(d.routing.slots.main.protocol, 'anthropic')
  assert.equal(d.routing.slots.main.protocolExplicit, false)
  // 聚合订阅里默认端点也应写明协议（minimax/... 之类的模型名不改变端点出口线）
  const defSub = d.subscriptions.find((s) => s.key === '')
  assert.ok(defSub, 'default subscription present')
  assert.equal(defSub.protocol, 'anthropic')
})

test('add endpoint → card with its own pool key', async () => {
  const r = await mod.addClaudeCodeEndpoint({
    name: 'Tierflow',
    baseUrl: 'https://tier.example',
    protocol: 'anthropic',
    key: 'sk-tier-test-12345678',
    models: ['tierflow_pro']
  })
  assert.ok(r.cardId)
  const d = await mod.listClaudeCodeModels()
  const card = d.cards.find((c) => c.id === r.cardId)
  assert.ok(card, 'card visible in list')
  assert.equal(card.protocol, 'anthropic')
  assert.equal(card.keyBound, true)
  assert.deepEqual(card.models, ['tierflow_pro'])

  // The key lives in the card's own pool namespace.
  const pool = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'api_keys.json'), 'utf8'))
  assert.ok(Array.isArray(pool[`cc_switch_${r.cardId}`]))
  assert.equal(pool[`cc_switch_${r.cardId}`][0].key, 'sk-tier-test-12345678')
})

test('applying one slot routes the whole settings file through the gateway', async () => {
  const d0 = await mod.listClaudeCodeModels()
  const tier = d0.cards.find((c) => c.name === 'Tierflow')
  const r = await mod.applyClaudeCodeSlot(
    { slot: 'haiku', cardId: tier.id, model: 'tierflow_pro', protocol: 'openai' },
    deps
  )
  assert.equal(r.routed, true)

  const s = readSettings()
  assert.equal(s.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9999')
  assert.equal(s.env.ANTHROPIC_AUTH_TOKEN, 'relay-token-test')
  assert.equal(s.env.ANTHROPIC_API_KEY, undefined, 'real provider key must not stay in settings')
  // main (bare model-a) is normalized onto the default endpoint card
  assert.match(s.env.ANTHROPIC_MODEL, /^api:cc_switch_[a-z0-9_]+:model-a$/)
  // the applied slot points at Tierflow's own pool
  assert.equal(s.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, `api:cc_switch_${tier.id}:tierflow_pro`)
  assert.ok(s.modelPicker && Array.isArray(s.modelPicker.options))
  assert.ok(s.modelPicker.options.some((o) => o.model === `api:cc_switch_${tier.id}:tierflow_pro`))

  // explicit target protocol is persisted per routed model (three-protocol routing)
  const protoFile = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_slot_protocols.json'), 'utf8'))
  assert.equal(protoFile[s.env.ANTHROPIC_DEFAULT_HAIKU_MODEL], 'openai')

  // default endpoint card was materialized with upstream endpoint + provider key
  const d1 = await mod.listClaudeCodeModels()
  assert.equal(d1.routing.active, true)
  assert.equal(d1.routing.slots.main.model, 'model-a')
  assert.equal(d1.routing.slots.haiku.model, 'tierflow_pro')
  assert.equal(d1.routing.slots.haiku.cardId, tier.id)
  assert.equal(d1.routing.slots.haiku.protocol, 'openai')
  assert.equal(d1.routing.slots.haiku.protocolExplicit, true)
  const defCard = d1.cards.find((c) => c.name === 'Command Code（默认）')
  assert.ok(defCard, 'default endpoint card created')
  assert.equal(defCard.baseUrl, PROVIDER.upstream)
  assert.equal(defCard.keyBound, true)
})

test('catalog apply while routed binds the model to the default card', async () => {
  const r = await mod.applyClaudeCodeModel('model-b', 'opus', deps)
  assert.match(r.detail, /经网关/)
  const s = readSettings()
  assert.match(s.env.ANTHROPIC_DEFAULT_OPUS_MODEL, /^api:cc_switch_[a-z0-9_]+:model-b$/)

  // 端点探测不可达时回退卡片声明（anthropic）：不写槽位覆盖，避免 UI 误标「已指定」
  const protoFile = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_slot_protocols.json'), 'utf8'))
  assert.equal(protoFile[s.env.ANTHROPIC_DEFAULT_OPUS_MODEL], undefined)
})

test('direct mode reverses to bare names + provider key', async () => {
  const r = await mod.applyClaudeCodeDirect()
  assert.equal(r.routed, false)
  const s = readSettings()
  assert.equal(s.env.ANTHROPIC_BASE_URL, PROVIDER.baseUrl)
  assert.equal(s.env.ANTHROPIC_API_KEY, PROVIDER.apiKey)
  assert.equal(s.env.ANTHROPIC_AUTH_TOKEN, undefined, 'direct mode keeps API_KEY only (no dual auth)')
  assert.equal(s.env.ANTHROPIC_MODEL, 'model-a')
  assert.equal(s.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'tierflow_pro')
  assert.ok(s.modelPicker.options.every((o) => !String(o.model).startsWith('api:')))

  const d = await mod.listClaudeCodeModels()
  assert.equal(d.routing.active, false)
  assert.equal(d.routing.slots.main.protocol, 'anthropic')
  assert.equal(fs.existsSync(path.join(DATA_HOME, 'cc_slot_protocols.json')), false, 'direct mode clears slot protocol overrides')
})

test('verify slot: a real minimal request confirms the saved model is usable', async () => {
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      let model = ''
      try {
        model = JSON.parse(raw).model || ''
      } catch {
        /* ignore */
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const s = readSettings()
    s.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`
    s.env.ANTHROPIC_AUTH_TOKEN = 'sk-verify-12345678'
    s.env.ANTHROPIC_MODEL = 'model-a'
    delete s.env.ANTHROPIC_API_KEY
    fs.writeFileSync(SETTINGS, JSON.stringify(s, null, 2))

    const v = await mod.verifyClaudeCodeSlot('main')
    assert.equal(v.ok, true)
    assert.equal(v.status, 200)
    assert.equal(v.model, 'model-a')
    assert.equal(v.routed, false)
    assert.match(v.detail, /可用/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('protocol detection picks the wire that responds (three protocols)', async () => {
  const statuses = { '/v1/messages': 404, '/v1/chat/completions': 200, '/v1/responses': 404 }
  const server = http.createServer((req, res) => {
    res.writeHead(statuses[req.url] || 404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const out = await mod.detectEndpointProtocol(`http://127.0.0.1:${port}`)
    assert.equal(out.protocol, 'openai')
    assert.equal(out.candidates.anthropic, 404)
    assert.equal(out.candidates.openai, 200)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('auto protocol: new endpoint is detected and mapped without manual choice', async () => {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(req.url)
    // 网关只支持 OpenAI Chat 线：其余路径 404，chat 路径 400（模型/参数不合法但路由存在）
    res.writeHead(req.url === '/v1/chat/completions' ? 400 : 404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const r = await mod.addClaudeCodeEndpoint({
      name: 'AutoWire',
      baseUrl: `http://127.0.0.1:${port}`,
      protocol: 'auto',
      key: 'sk-auto-test-12345678',
      models: ['auto-model']
    })
    assert.equal(r.protocol, 'openai')
    assert.equal(r.detected, true)
    assert.ok(hits.includes('/v1/chat/completions'), 'add must probe the endpoint')

    const d = await mod.listClaudeCodeModels()
    const card = d.cards.find((c) => c.id === r.cardId)
    assert.equal(card.protocol, 'openai', 'detected wire is written back to the card')
    assert.equal(card.detectedProtocol, 'openai')

    // 槽位不手动指定目标协议：自动沿用识别结果（缓存），网关按 openai 线转换
    const a = await mod.applyClaudeCodeSlot(
      { slot: 'fable', cardId: r.cardId, model: 'auto-model', protocol: '' },
      deps
    )
    assert.match(a.detail, /自动识别/)
    const s = readSettings()
    assert.equal(s.env.ANTHROPIC_DEFAULT_FABLE_MODEL, `api:cc_switch_${r.cardId}:auto-model`)
    const d2 = await mod.listClaudeCodeModels()
    assert.equal(d2.routing.slots.fable.protocol, 'openai')
    // 自动识别结果按槽位落盘（网关热加载），因此 storage 层是「有覆盖」；
    // UI 用 card.detectedProtocol 与 route.protocol 相等来标「自动识别」而非「已指定」。
    assert.equal(d2.routing.slots.fable.protocolExplicit, true)
    const protoFile = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_slot_protocols.json'), 'utf8'))
    assert.equal(protoFile[s.env.ANTHROPIC_DEFAULT_FABLE_MODEL], 'openai')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('endpoint model list: same key pulls /models and persists to the card', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [{ id: 'tierflow_pro' }, { id: 'tierflow' }, { id: 'tierflow_mini' }]
        })
      )
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const created = await mod.addClaudeCodeEndpoint({
      name: 'ModelLister',
      baseUrl: `http://127.0.0.1:${port}`,
      protocol: 'anthropic',
      key: 'sk-list-test-12345678',
      models: ['seed_model']
    })
    const r = await mod.listEndpointModels({ cardId: created.cardId })
    assert.equal(r.source, 'endpoint')
    assert.deepEqual(r.models, ['seed_model', 'tierflow_pro', 'tierflow', 'tierflow_mini'])
    assert.ok(seen.some((s) => s === 'GET /v1/models'))

    // 卡片 models 已回写：刷新页面后同端点模型仍可选
    const d = await mod.listClaudeCodeModels()
    const card = d.cards.find((c) => c.id === created.cardId)
    assert.deepEqual(card.models, ['seed_model', 'tierflow_pro', 'tierflow', 'tierflow_mini'])
    assert.equal(card.defaultModel, 'seed_model')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('subscriptions aggregate free pool providers and bind on apply', async () => {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/zen/v1/models' || req.url === '/zen/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'zen-free' }, { id: 'zen-pro' }] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const endpoint = `http://127.0.0.1:${port}/zen`
    const ks = await import('../src/main/keyManager/keyStore.ts')
    await ks.addKey({
      provider: 'opencode-zen',
      key: 'sk-zen-free-12345678',
      endpoint,
      label: 'Zen Free',
      priority: 0
    })

    const d = await mod.listClaudeCodeModels()
    const sub = d.subscriptions.find((x) => x.provider === 'opencode-zen')
    assert.ok(sub, 'pool provider appears as a subscription')
    assert.equal(sub.free, true, 'zen is a free tier endpoint')
    assert.equal(sub.key, 'provider:opencode-zen')

    // 拉取该订阅的模型列表（同 key 同 endpoint）
    const lm = await mod.listEndpointModels({ provider: 'opencode-zen' })
    assert.deepEqual(lm.models, ['zen-free', 'zen-pro'])

    // 选择池 provider 的模型 → 自动建卡并绑定该槽位
    const a = await mod.applyClaudeCodeSlot(
      { slot: 'sonnet', provider: 'opencode-zen', model: 'zen-free', protocol: '' },
      deps
    )
    assert.match(a.detail, /opencode-zen/)
    const s = readSettings()
    assert.match(s.env.ANTHROPIC_DEFAULT_SONNET_MODEL, /^api:cc_switch_[a-z0-9_]+:zen-free$/)

    const d2 = await mod.listClaudeCodeModels()
    const created = d2.cards.find((c) => c.name === 'opencode-zen')
    assert.ok(created, 'provider card materialized')
    assert.equal(d2.routing.slots.sonnet.cardId, created.id)
    const cardSub = d2.subscriptions.find((x) => x.cardId === created.id)
    assert.ok(cardSub.models.includes('zen-free'), 'pulled models show up in the subscription')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('protocol detection never guesses when candidates tie', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const out = await mod.detectEndpointProtocol(`http://127.0.0.1:${port}`, 'sk-test')
    assert.equal(out.protocol, '')
    assert.match(out.detail, /无法判定/)
    // 三条都 401 时说清是鉴权失败，而不是含糊的「未识别」
    assert.match(out.detail, /鉴权失败/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('protocol detection probes with the endpoint model (404-on-unknown gateways)', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      let model = ''
      try {
        model = JSON.parse(raw).model || ''
      } catch {
        /* ignore */
      }
      seen.push(`${req.url}:${model}`)
      // 未知模型回 404（会被误判成路径不存在），真实模型才回 400
      const okPath = req.url === '/v1/messages' && model === 'tierflow_pro'
      res.writeHead(okPath ? 400 : 404, { 'content-type': 'application/json' })
      res.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const out = await mod.detectEndpointProtocol(`http://127.0.0.1:${port}`, 'sk-test', 'tierflow_pro')
    assert.equal(out.protocol, 'anthropic')
    assert.ok(seen.includes('/v1/messages:tierflow_pro'), 'probe must use the given model')
    assert.ok(seen.includes('/v1/responses:tierflow_pro'), 'responses probe must use the given model')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
