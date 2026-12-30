// env 继承的具体模型钉选 + GATEWAY_PREFERRED_STRICT=false 也不得自动换模型/通道：
// 2026-12-22 用户裁决：界面显示必须与实际响应一致，除 auto 外不要自动切换。
// pinSource=env 与 STRICT=false 不再构成软钉选；失败即报错，备份通道不得接手。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-soft-pin-'))
const TMP_ENV_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-soft-pin-env-'))
const TMP_ENV_FILE = path.join(TMP_ENV_DIR, '.env')
const ENV_TEXT = 'GATEWAY_PREFERRED_ADAPTER=api\nGATEWAY_PREFERRED_STRICT=false\n'
fs.writeFileSync(TMP_ENV_FILE, ENV_TEXT, 'utf8')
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

function resetGateway(adapters) {
  gateway._initialized = true
  gateway._initPromise = null
  gateway._adapters = adapters
  gateway._adapterFailures = {}
  gateway._adapterLastError = {}
  gateway._requestLog = {}
  gateway._envPinLeaseState = { key: '', count: 0, at: 0 }
  gateway._localAdapters = new Set()
  gateway._serializedAdapterKeys = new Set()
  gateway._adapterQueue = (key, fn) => fn()
  gateway._keyedLimiter = { consume: () => ({ allowed: true }) }
  gateway._lastRefreshTime = Date.now()
  gateway._enforceRateLimit = async () => {}
  gateway._getRecentFastFail = () => null
  gateway._clearAdapterFailure = () => {}
  gateway._recordAdapterFailure = () => {}
  gateway._shouldSerializeAdapter = () => false
  gateway._maybeBackgroundProbeToolCalling = () => {}
  gateway.refreshAdapters = async () => {}
}

function mkApi429() {
  return mkAdapter('api', async () => ({
    success: false,
    error: 'HTTP 429 rate limit exceeded',
    statusCode: 429,
    errorType: 'rate_limit',
    provider: 'commandcode-free',
    adapter: 'api',
    attempts: [],
  }))
}

function mkBackupOk() {
  return mkAdapter('claude', async () => ({
    success: true,
    content: 'FALLBACK OK',
    provider: 'claude',
    adapter: 'claude',
    attempts: [],
  }))
}

test('env 具体模型钉选 + STRICT=false：429 失败即报错，不级联到可用通道', async () => {
  const api = mkApi429()
  const backup = mkBackupOk()
  resetGateway([api, backup])
  delete process.env.GATEWAY_PREFERRED_MODEL
  delete process.env.GATEWAY_PREFERRED_STRICT

  const result = await gateway.generate('soft pin fallback probe', {
    preferredAdapter: 'api',
    preferredModel: 'api:testpool:model-x',
    preferredStrict: false,
    _pinSource: 'env',
    onChunk: () => {},
  })

  assert.equal(result.success, false, '所选模型失败必须诚实报错，不得改走其他模型/通道')
  assert.equal(api._calls.n, 1, '原钉选通道应被尝试一次')
  assert.equal(backup._calls.n, 0, '非 auto 钉选失败后不得级联到备份通道')
  assert.equal(result.actualAdapter, 'api')
  assert.equal(result.errorType, 'rate_limit')
})
