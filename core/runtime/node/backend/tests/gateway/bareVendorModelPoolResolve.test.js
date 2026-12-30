// 裸 vendor/model（如 deepseek/deepseek-v4.1-flash）不能因为第一段像 provider 就
// 硬塞给该 pool：若该 pool 无可用 key，按已登记池的模型清单反查归属池（exact →
// 同 vendor 前缀）。2026-12-17 误路由到「密钥池 deepseek 无可用 key」。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-bare-vendor-'))
process.env.KHY_DATA_HOME = tmpHome
process.env.KHY_ENV_SYNC_ROOT = 'false'
delete process.env.GATEWAY_API_POOL_PROVIDER
fs.writeFileSync(
  path.join(tmpHome, 'api_keys.json'),
  JSON.stringify({
    commandcode: [{ key: 'sk-test', endpoint: 'https://api.commandcode.ai/provider/v1' }],
  })
)
fs.writeFileSync(
  path.join(tmpHome, 'custom_providers.json'),
  JSON.stringify([
    {
      name: 'Command Code',
      poolKey: 'commandcode',
      endpoint: 'https://api.commandcode.ai/provider/v1',
      models: ['deepseek/deepseek-v4-pro', 'deepseek/deepseek-v4-flash'],
    },
  ])
)

const gateway = require('../../src/services/gateway/aiGateway')
const resolve = gateway.__test__._resolveApiPoolProviderForRequest

test('裸 vendor/model：前缀池没有 key 时按同 vendor 登记清单归池', () => {
  assert.equal(
    resolve({ model: 'deepseek/deepseek-v4.1-flash' }),
    'commandcode',
    '应归到登记过 deepseek/ 模型的可用池，而不是无 key 的 deepseek 池'
  )
})

test('scoped pool:model 原行为不变（无匹配归属时仍尊重显式前缀）', () => {
  assert.equal(resolve({ model: 'agnes:agnes-2.0-flash' }), 'agnes')
})

test('显式 apiPoolProvider 仍最高优先', () => {
  assert.equal(
    resolve({ model: 'deepseek/deepseek-v4.1-flash', apiPoolProvider: 'commandcode' }),
    'commandcode'
  )
})
