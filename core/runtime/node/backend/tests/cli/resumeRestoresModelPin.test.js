// khy resume 恢复会话后必须把快照里登记的模型钉回本进程；否则继续对话仍走
// .env 里可能过期的 GATEWAY_PREFERRED_*（2026-12-17：api:commandcode-free:... 会话
// 继续时落到「密钥池 deepseek 无可用 key」）。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-resume-model-'))
process.env.KHY_DATA_HOME = tmpHome
process.env.KHY_ENV_SYNC_ROOT = 'false'
fs.writeFileSync(
  path.join(tmpHome, 'api_keys.json'),
  JSON.stringify({ 'opencode-zen': [{ key: 'k', endpoint: 'https://opencode.ai/zen/v1' }] })
)
for (const k of ['GATEWAY_PREFERRED_ADAPTER', 'GATEWAY_PREFERRED_MODEL', 'GATEWAY_PREFERRED_STRICT']) {
  delete process.env[k]
}

const router = require('../../../../../../terminal/src/cli/router')
const apply = router._applyResumedModelPreference

test('api:<pool>:<model> 会话模型恢复为 api 钉选', () => {
  assert.equal(apply('api:commandcode-free:deepseek/deepseek-v4.1-flash'), true)
  assert.equal(process.env.GATEWAY_PREFERRED_ADAPTER, 'api')
  assert.equal(
    process.env.GATEWAY_PREFERRED_MODEL,
    'api:commandcode-free:deepseek/deepseek-v4.1-flash'
  )
  assert.equal(process.env.GATEWAY_PREFERRED_STRICT, 'false')
})

test('旧两段式 <poolKey>:<model> 且池有 key → 归一成 api 三段式', () => {
  assert.equal(apply('opencode-zen:beam-free'), true)
  assert.equal(process.env.GATEWAY_PREFERRED_MODEL, 'api:opencode-zen:beam-free')
})

test('裸 vendor/model 不确定归属池 → 不改写 env', () => {
  process.env.GATEWAY_PREFERRED_ADAPTER = 'keep-adapter'
  process.env.GATEWAY_PREFERRED_MODEL = 'keep-model'
  assert.equal(apply('deepseek/deepseek-v4.1-flash'), false)
  assert.equal(process.env.GATEWAY_PREFERRED_ADAPTER, 'keep-adapter')
  assert.equal(process.env.GATEWAY_PREFERRED_MODEL, 'keep-model')
})
