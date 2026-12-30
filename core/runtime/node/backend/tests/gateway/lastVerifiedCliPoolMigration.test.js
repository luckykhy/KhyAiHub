// 旧 lastVerified 记忆若钉在 commandcode 本地 CLI 行，重启 TUI 时 Tier2 会把它
// 当默认通道 → 每次请求弹 external_delegation 审批（2026-12-17 复现）。这里钉住
// 迁移：同模型改走 api 池直连，并且 :free 后缀按池静态清单校正。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-lv-mig-'))
process.env.KHY_DATA_HOME = tmpHome
fs.writeFileSync(
  path.join(tmpHome, 'api_keys.json'),
  JSON.stringify({
    'commandcode-free': [
      { key: 'sk-test', endpoint: 'https://api.commandcode.ai/provider/v1' },
    ],
  })
)
fs.writeFileSync(
  path.join(tmpHome, 'custom_providers.json'),
  JSON.stringify([
    {
      name: 'Command Code (Free)',
      poolKey: 'commandcode-free',
      endpoint: 'https://api.commandcode.ai/provider/v1',
      models: ['stealth/crux-alpha:free'],
    },
  ])
)

const { AIGatewayModelMethods } = require('../../src/services/gateway/aiGatewayModelMethods.js')

function fakeGateway() {
  return {
    _adapters: [
      {
        key: 'api',
        enabled: true,
        adapter: {
          detect: () => true,
          getStatus: () => ({ available: true, name: 'API 云端服务' }),
        },
      },
    ],
  }
}

test('lastVerified 的 commandcode 旧记录迁移为 api 池直连', () => {
  const status = AIGatewayModelMethods._getCoveredCliPoolActiveAdapter.call(
    fakeGateway(),
    { adapter: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' },
    'commandcode-free'
  )
  assert.ok(status, '有 commandcode-free key 时必须迁移')
  assert.equal(status.key, 'api')
  assert.equal(status.activeModel, 'api:commandcode-free:deepseek/deepseek-v4.1-flash')
  assert.equal(status.modelSource, 'lastVerified')
})

test('CLI 免费档 :free 后缀按池静态清单剥掉（LongCat-2.0:free → LongCat-2.0）', () => {
  const status = AIGatewayModelMethods._getCoveredCliPoolActiveAdapter.call(
    fakeGateway(),
    { adapter: 'commandcode', model: 'meituan/LongCat-2.0:free' },
    'commandcode-free'
  )
  assert.equal(status.activeModel, 'api:commandcode-free:meituan/LongCat-2.0')
})

test('池静态清单本就登记 :free 的模型名保持原样', () => {
  const status = AIGatewayModelMethods._getCoveredCliPoolActiveAdapter.call(
    fakeGateway(),
    { adapter: 'commandcode', model: 'stealth/crux-alpha:free' },
    'commandcode-free'
  )
  assert.equal(status.activeModel, 'api:commandcode-free:stealth/crux-alpha:free')
})
