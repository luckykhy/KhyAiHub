// ccZcodeProviders — ZCode 已配置 provider 进入 Claude Code 槽位订阅的契约。
//
// 起因（2026-12-11 用户实测）：首页模型选择器能列出 ZCode 里配的 TierFlow / APIGOTO /
// Amoo API / StepX Local / Command Code，Claude Code 六个槽位的「端点」下拉里却一条都
// 没有 —— 槽位只认 khy 自己的池与卡片，ZCode 那几家的 key 从来没进过这两份账。
//
// 本套跑真实主进程模块：ZCode 配置用临时文件（ZCODE_PROVIDER_CONFIG_FILE），
// khy 侧数据用临时 KHY_DATA_HOME，网关启动注入 fake —— 无网络、无 Electron。
//
// Run: node --experimental-strip-types --test apps/khyos-desktop/tests/ccZcodeProviders.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-cc-zcode-'))
const MODELS_DIR = path.join(ROOT, 'models')
const CLAUDE_DIR = path.join(ROOT, 'claude')
const DATA_HOME = path.join(ROOT, 'data')
for (const dir of [MODELS_DIR, CLAUDE_DIR, DATA_HOME]) fs.mkdirSync(dir, { recursive: true })

const REGISTRY = {
  provider: 'command-code',
  displayName: 'Command Code',
  catalogVersion: 'test',
  models: [
    { id: 'model-a', name: 'Model A', group: 'Anthropic', context: 1000000, contextLabel: '1M', price: '$1', minPlan: 'goat', minPlanLabel: 'GOAT', available: true, vision: false, description: '', order: 1 }
  ]
}
const PROVIDER = {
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
        ANTHROPIC_BASE_URL: PROVIDER.upstream,
        ANTHROPIC_API_KEY: PROVIDER.apiKey,
        ANTHROPIC_AUTH_TOKEN: PROVIDER.apiKey,
        ANTHROPIC_MODEL: 'model-a'
      }
    },
    null,
    2
  )
)

// ZCode 桌面端的真实 schema：config.providerConfigRules.providerRules[]
const ZCODE_CONFIG = {
  schemaVersion: 1,
  config: {
    providerOrder: ['tierflow', 'apigoto', 'keyless-zen', 'zhipu-plan', 'stepfun-step-plan'],
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'tierflow',
          templateId: null,
          providerName: 'TierFlow',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: 'sk-tier-zcode-12345678' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://tierflow.example/v1' },
            personalModelIds: ['tierflow', 'tierflow_pro'],
            modelOrder: ['tierflow_pro', 'tierflow', 'tierflow_extra']
          }
        },
        {
          providerId: 'apigoto',
          templateId: null,
          providerName: 'APIGOTO',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: 'sk-apigoto-12345678' },
            api: { type: 'anthropic-messages', baseUrl: 'http://127.0.0.1:1/v1' },
            personalModelIds: ['claude-sonnet-5-5', 'gpt-6.2-sol']
          }
        },
        {
          providerId: 'keyless-zen',
          templateId: null,
          providerName: '免费但没 key',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://zen.example/v1' },
            personalModelIds: ['zen-model']
          }
        },
        {
          providerId: 'zhipu-plan',
          templateId: null,
          providerName: '智谱账号套餐',
          config: {
            group: 'standard-personal',
            access: { type: 'zhipu-account' },
            api: { type: 'openai-chat-completions', baseUrl: 'https://bigmodel.example/v4' },
            personalModelIds: ['glm-5.3']
          }
        },
        {
          providerId: 'stepfun-step-plan',
          templateId: 'stepfun-step-plan',
          providerName: '阶跃星辰 Step Plan',
          config: {
            group: 'standard-personal',
            access: { type: 'api-key', apiKey: 'QEcdw-test-12345678' },
            personalModelIds: ['step-5']
          }
        }
      ]
    }
  }
}
const ZCODE_FILE = path.join(ROOT, 'zcode-provider_config.json')
fs.writeFileSync(ZCODE_FILE, JSON.stringify(ZCODE_CONFIG, null, 2))

process.env.KHY_CC_MODELS_DIR = MODELS_DIR
process.env.KHY_DATA_HOME = DATA_HOME
process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR
process.env.ZCODE_PROVIDER_CONFIG_FILE = ZCODE_FILE

const mod = await import('../src/main/keyManager/claudeCodeModels.ts')
const zcode = await import('../src/main/keyManager/zcodeProviders.ts')

const deps = {
  ensureProxy: async () => ({ ok: true, endpoint: 'http://127.0.0.1:9999', token: 'relay-token-test' })
}

test('readZcodeProviders 只收有端点、有模型的 api-key 条目（缺 key 的仍如实列出）', () => {
  const r = zcode.readZcodeProviders()
  assert.equal(r.ok, true)
  assert.deepEqual(
    r.providers.map((p) => p.id),
    ['tierflow', 'apigoto', 'keyless-zen']
  )
  const apigoto = r.providers.find((p) => p.id === 'apigoto')
  assert.equal(apigoto.protocol, 'anthropic', 'anthropic-messages → anthropic 直通')
  assert.deepEqual(apigoto.models, ['claude-sonnet-5-5', 'gpt-6.2-sol'])
  // personalModelIds ∪ modelOrder，保序去重
  const tier = r.providers.find((p) => p.id === 'tierflow')
  assert.deepEqual(tier.models, ['tierflow', 'tierflow_pro', 'tierflow_extra'])
  assert.equal(tier.protocol, 'openai')
  // 缺 key 的条目留在 providers 里（UI 要能说清「ZCode 里有它，但没密钥」），
  // 但不进槽位订阅（选中必然报错，不如不提供入口）
  assert.equal(r.providers.find((p) => p.id === 'keyless-zen').key, '')

  const skipped = Object.fromEntries(r.skipped.map((s) => [s.id, s.reason]))
  assert.match(skipped['zhipu-plan'], /账号套餐/)
  assert.match(skipped['stepfun-step-plan'], /端点/)
  assert.equal(skipped['keyless-zen'], undefined)
})

test('槽位订阅里出现 ZCode 的 provider，且不带明文密钥', async () => {
  const d = await mod.listClaudeCodeModels()
  const subs = d.subscriptions.filter((s) => s.provider.startsWith('zcode:'))

  const tier = subs.find((s) => s.provider === 'zcode:tierflow')
  assert.ok(tier, 'TierFlow 出现在订阅列表')
  assert.equal(tier.key, 'provider:zcode:tierflow')
  assert.equal(tier.cardId, '')
  assert.match(tier.label, /TierFlow（ZCode）$/)
  assert.equal(tier.endpoint, 'https://tierflow.example/v1')
  assert.equal(tier.protocol, 'openai')
  assert.deepEqual(tier.models, ['tierflow', 'tierflow_pro', 'tierflow_extra'])

  // 渲染层拿到的整份清单不能含明文 key
  const wire = JSON.stringify(d)
  assert.equal(wire.includes('sk-tier-zcode-12345678'), false)
  assert.equal(wire.includes('sk-apigoto-12345678'), false)

  assert.equal(d.zcode.ok, true)
  assert.equal(d.zcode.providers.find((p) => p.id === 'tierflow').hasKey, true)
})

test('槽位选中 ZCode 模型 → 懒建卡片 + 绑定 ZCode 自己的 key', async () => {
  const r = await mod.applyClaudeCodeSlot(
    { slot: 'sonnet', provider: 'zcode:apigoto', model: 'claude-sonnet-5-5', protocol: 'auto' },
    deps
  )
  assert.equal(r.routed, true)

  const settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'))
  const routed = settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL
  assert.match(routed, /^api:cc_switch_[a-z0-9_]+:claude-sonnet-5-5$/)
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9999')

  const cardId = routed.split(':')[1].replace(/^cc_switch_/, '')
  const cards = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_switch.json'), 'utf8')).cards
  const card = cards.find((c) => c.id === cardId)
  assert.ok(card, '卡片落在 cc_switch.json')
  assert.equal(card.name, 'APIGOTO（ZCode）')
  assert.equal(card.baseUrl, 'http://127.0.0.1:1/v1')
  assert.equal(card.protocol, 'anthropic')

  // key 进卡片自己的池命名空间，且就是 ZCode 里那把
  const pool = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'api_keys.json'), 'utf8'))
  assert.equal(pool[`cc_switch_${cardId}`][0].key, 'sk-apigoto-12345678')
})

test('同一个 ZCode provider 重复应用不堆卡片', async () => {
  const before = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_switch.json'), 'utf8')).cards.length
  await mod.applyClaudeCodeSlot(
    { slot: 'haiku', provider: 'zcode:apigoto', model: 'gpt-6.2-sol' },
    deps
  )
  const after = JSON.parse(fs.readFileSync(path.join(DATA_HOME, 'cc_switch.json'), 'utf8')).cards
  assert.equal(after.length, before)
  assert.equal(after.filter((c) => c.name === 'APIGOTO（ZCode）').length, 1)
})

test('ZCode 里已删掉的 provider → 应用时明确报错，不静默落默认端点', async () => {
  await assert.rejects(
    () => mod.applyClaudeCodeSlot({ slot: 'opus', provider: 'zcode:gone', model: 'x' }, deps),
    /ZCode 里没有可用 provider/
  )
})
