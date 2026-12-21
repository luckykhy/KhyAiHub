// 前端选定具体模型 = 只允许走该模型 + 该端点：即使 env 写着 STRICT=false，带池前缀
// 的模型钉选也不得在失败后静默级联到另一个通道/模型（2026-12-17 需求）。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-exact-pin-'))
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-exact-pin-env-'))
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env')
fs.writeFileSync(
  TMP_ENV_FILE,
  'GATEWAY_PREFERRED_ADAPTER=api\nGATEWAY_PREFERRED_STRICT=false\n',
  'utf8'
)
process.env.KHY_DATA_HOME = TMP_DATA
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP_DATA, 'project')
process.env.KHY_ENV_FILE = TMP_ENV_FILE
process.env.KHY_ENV_SYNC_ROOT = 'false'
process.env.KHY_DELEGATION_APPROVAL = 'allow'
fs.writeFileSync(
  path.join(TMP_DATA, 'api_keys.json'),
  JSON.stringify({
    testpool: [{ key: 'k-test', endpoint: 'https://api.test.invalid/v1' }],
  })
)

const gateway = require('../../src/services/gateway/aiGateway')

function mkAdapter(key, impl) {
  const calls = { n: 0, args: [] }
  return {
    key,
    enabled: true,
    available: true,
    priority: 1,
    adapter: {
      detect: () => true,
      getStatus: () => ({ name: key, available: true, detail: 'ok' }),
      generate: async (...a) => {
        calls.n += 1
        calls.args.push(a)
        return impl(...a)
      },
    },
    _calls: calls,
  }
}

test('显式池模型钉选即使 env STRICT=false 也不跨通道换模型/端点', async () => {
  const api = mkAdapter('api', async () => ({
    success: false,
    error: 'upstream 500',
    statusCode: 500,
    errorType: 'server_error',
    provider: 'api',
    adapter: 'api',
    attempts: [],
  }))
  const backup = mkAdapter('relay', async () => ({
    success: true,
    content: 'SHOULD NOT BE USED',
    provider: 'relay',
    adapter: 'relay',
    attempts: [],
  }))
  gateway._initialized = true
  gateway._initPromise = null
  gateway._adapters = [api, backup]
  delete process.env.GATEWAY_PREFERRED_MODEL
  delete process.env.GATEWAY_PREFERRED_STRICT

  const result = await gateway.generate('hi', {
    preferredAdapter: 'api',
    preferredModel: 'api:testpool:model-x',
    onChunk: () => {},
  })

  assert.equal(result.success, false, '所选模型失败必须诚实失败，不得改走其他端点/模型')
  assert.equal(api._calls.n, 1, '所选 api 通道应被尝试一次')
  assert.equal(backup._calls.n, 0, '未选中的 relay 通道绝不能接手')
  assert.equal(api._calls.args[0][1].model, 'api:testpool:model-x', '模型串必须原样保持所选的池+模型')
})
