import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { buildPickerOptions } = await import(
  pathToFileURL(path.resolve(here, '../src/main/keyManager/claudeCodeModels.ts')).href
)

const FREE_CARD = {
  id: 'c_0663ed3010',
  name: 'Command Code (Free)',
  protocol: 'openai',
  models: [
    'stealth/tinsel-alpha:free',
    'reflection/beam-contributor:free',
    'stealth/glyph-cluster:free',
    'recursive/flint-v1.1:free',
    'subquadratic/subq-savant-1.4',
  ],
}
const PAID_CARD = {
  id: 'c_fad4d4e1de',
  name: 'Command Code',
  protocol: 'anthropic',
  models: ['tierflow_pro', 'tierflow', 'deepseek/deepseek-v4.1-flash', 'stealth/tinsel-alpha:free'],
}
const ZEN_CARD = {
  id: 'c_3c70776508',
  name: 'opencode-zen',
  protocol: 'openai',
  models: ['big-pickle', 'tinsel-alpha-free', 'claude-fable-5'],
}
const BYCARD = new Map([
  ['c_0663ed3010', 'cc_switch_c_0663ed3010'],
  ['c_fad4d4e1de', 'cc_switch_c_fad4d4e1de'],
  ['c_3c70776508', 'cc_switch_c_3c70776508'],
])

test('真实形态输入 + 手动追加清单 → 9 项（4 免费 + 3 追加 + 2 槽位）', () => {
  const paidWithExtras = {
    ...PAID_CARD,
    models: [...PAID_CARD.models, 'gpt-6-luna', 'z-ai/glm-5.3-flash'],
  }
  const options = buildPickerOptions(
    {
      main: 'api:cc_switch_c_fad4d4e1de:tierflow_pro',
      opus: 'api:cc_switch_c_fad4d4e1de:tierflow',
      fable: 'api:cc_switch_c_0663ed3010:stealth/tinsel-alpha:free',
    },
    [FREE_CARD, paidWithExtras],
    BYCARD,
    ['gpt-6-luna', 'deepseek/deepseek-v4.1-flash', 'z-ai/glm-5.3-flash'],
    'c_fad4d4e1de'
  )
  const models = options.map((o) => o.model)
  assert.equal(options.length, 9)
  assert.ok(models.includes('api:cc_switch_c_fad4d4e1de:gpt-6-luna'))
  assert.ok(models.includes('api:cc_switch_c_fad4d4e1de:deepseek/deepseek-v4.1-flash'))
  assert.ok(models.includes('api:cc_switch_c_fad4d4e1de:z-ai/glm-5.3-flash'))
})

test('追加清单里不存在的模型被跳过（不凭空造路由）', () => {
  const options = buildPickerOptions({}, [PAID_CARD], BYCARD, ['no-such-model'], 'c_fad4d4e1de')
  assert.deepEqual(options, [])
})

test('真实形态输入（无追加）→ 恰好 6 项：tierflow_pro/tierflow + 4 个 :free 模型', () => {
  const options = buildPickerOptions(
    {
      main: 'api:cc_switch_c_fad4d4e1de:tierflow_pro',
      opus: 'api:cc_switch_c_fad4d4e1de:tierflow',
      sonnet: 'api:cc_switch_c_fad4d4e1de:tierflow',
      haiku: 'api:cc_switch_c_fad4d4e1de:tierflow',
      fable: 'api:cc_switch_c_0663ed3010:stealth/tinsel-alpha:free',
    },
    [FREE_CARD, PAID_CARD, ZEN_CARD],
    BYCARD
  )
  const models = options.map((o) => o.model)
  assert.deepEqual(models, [
    'api:cc_switch_c_fad4d4e1de:tierflow_pro',
    'api:cc_switch_c_fad4d4e1de:tierflow',
    'api:cc_switch_c_0663ed3010:stealth/tinsel-alpha:free',
    'api:cc_switch_c_0663ed3010:reflection/beam-contributor:free',
    'api:cc_switch_c_0663ed3010:stealth/glyph-cluster:free',
    'api:cc_switch_c_0663ed3010:recursive/flint-v1.1:free',
  ])
  assert.equal(options.length, 6)
})

test('付费卡完整目录不再倾倒（即便其中也含 :free 名字）', () => {
  const options = buildPickerOptions({}, [PAID_CARD], BYCARD)
  assert.deepEqual(options, [])
})

test('opencode-zen 的连字符 -free 不匹配 :free 后缀', () => {
  const options = buildPickerOptions({}, [ZEN_CARD], BYCARD)
  assert.deepEqual(options, [])
})

test('subq-savant-1.4（无 :free 后缀）不进菜单，可在槽位页手动绑定', () => {
  const options = buildPickerOptions({}, [FREE_CARD], BYCARD)
  const models = options.map((o) => o.model)
  assert.ok(!models.some((m) => m.includes('subq-savant')))
  assert.equal(models.length, 4)
})

test('槽位与免费卡重名去重，槽位条目优先', () => {
  const options = buildPickerOptions(
    { fable: 'api:cc_switch_c_0663ed3010:stealth/tinsel-alpha:free' },
    [FREE_CARD],
    BYCARD
  )
  const tinselEntries = options.filter((o) => o.model.endsWith('stealth/tinsel-alpha:free'))
  assert.equal(tinselEntries.length, 1)
  assert.match(tinselEntries[0].label, /Fable 档/)
})

test('免费卡不在卡片清单里（未创建）→ 只剩余槽位条目', () => {
  const options = buildPickerOptions(
    { main: 'api:cc_switch_c_fad4d4e1de:tierflow_pro' },
    [PAID_CARD],
    BYCARD
  )
  assert.equal(options.length, 1)
})
