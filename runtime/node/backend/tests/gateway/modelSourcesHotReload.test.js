// 三端（桌面 host / 终端 / web 后端）是独立长驻进程，共用同一组模型来源文件：
// model_overrides.json、custom_providers.json、api_keys.json。任一端新增模型/provider/key
// 后，其余进程下一次读列表必须热加载（mtime+size 签名），不能吃启动时的内存缓存。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-model-hot-reload-'))
process.env.KHY_DATA_HOME = tmpHome
process.env.KHY_ENV_SYNC_ROOT = 'false'
process.env.KHY_MODEL_OVERRIDES_FILE = path.join(tmpHome, 'model_overrides.json')

// 初始空文件，模拟三个进程启动时各自的空缓存
fs.writeFileSync(path.join(tmpHome, 'model_overrides.json'), '{}')
fs.writeFileSync(path.join(tmpHome, 'custom_providers.json'), '[]')
fs.writeFileSync(path.join(tmpHome, 'api_keys.json'), '{}')

const modelCuration = require('../../src/services/gateway/modelCuration')
const registry = require('../../src/services/customProviderRegistry')
const apiKeyPool = require('../../src/services/apiKeyPool')

function bumpAfterWrite(file) {
  const t = new Date(Date.now() + 2000)
  fs.utimesSync(file, t, t)
}

test('modelCuration：另一端写入 model_overrides.json 后立即生效', () => {
  assert.deepEqual(modelCuration.applyOverrides('api', []), [], '初始应为空')
  fs.writeFileSync(
    path.join(tmpHome, 'model_overrides.json'),
    JSON.stringify({ api: { added: [{ id: 'api:testpool:new-model', name: 'api:testpool:new-model' }] } })
  )
  bumpAfterWrite(path.join(tmpHome, 'model_overrides.json'))
  const rows = modelCuration.applyOverrides('api', [])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'api:testpool:new-model')
  assert.equal(rows[0].custom, true)
})

test('customProviderRegistry：另一端写入 custom_providers.json 后立即生效', () => {
  assert.deepEqual(registry.listProviders(), [])
  fs.writeFileSync(
    path.join(tmpHome, 'custom_providers.json'),
    JSON.stringify([
      {
        name: 'New Pool',
        poolKey: 'newpool',
        endpoint: 'https://newpool.example/v1',
        models: ['m1'],
      },
    ])
  )
  bumpAfterWrite(path.join(tmpHome, 'custom_providers.json'))
  assert.deepEqual(
    registry.listProviders().map((p) => p.poolKey),
    ['newpool']
  )
})

test('apiKeyPool：另一端写入 api_keys.json 后立即热加载出新池/key', () => {
  apiKeyPool.init()
  assert.equal(apiKeyPool.hasAvailableKeys('newpool'), false)
  fs.writeFileSync(
    path.join(tmpHome, 'api_keys.json'),
    JSON.stringify({ newpool: [{ key: 'sk-new', endpoint: 'https://newpool.example/v1' }] })
  )
  bumpAfterWrite(path.join(tmpHome, 'api_keys.json'))
  assert.equal(apiKeyPool.hasAvailableKeys('newpool'), true)
  assert.ok(apiKeyPool.getProviders().includes('newpool'))
})
