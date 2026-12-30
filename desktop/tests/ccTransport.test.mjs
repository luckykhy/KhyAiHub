import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { decideSlotTransport, buildDirectPickerOptions, pickBareSlotCardId } = await import(
  pathToFileURL(path.resolve(here, '../src/main/keyManager/claudeCodeModels.ts')).href
)

const CARDS = [
  { id: 'c_default', baseUrl: 'https://api.commandcode.ai/provider' },
  { id: 'c_free', baseUrl: 'https://api.commandcode.ai/provider' },
  { id: 'c_other', baseUrl: 'https://other.example.com/v1' },
]

const planWith = (entries) => Object.fromEntries(entries)

test('全部槽位同属默认端点且 Anthropic 线 → 直连（网关可关闭）', () => {
  const plan = planWith([
    ['main', { model: 'tierflow_pro', cardId: 'c_default', protocol: 'anthropic' }],
    ['opus', { model: 'tierflow', cardId: 'c_default', protocol: 'anthropic' }],
    ['sonnet', { model: 'tierflow', cardId: 'c_default', protocol: 'anthropic' }],
  ])
  const t = decideSlotTransport(plan, CARDS, 'c_default')
  assert.equal(t.mode, 'direct')
  assert.match(t.reason, /直连/)
})

test('同端点但不同卡（免费卡共享端点）也算同端点，Anthropic 线仍直连', () => {
  const plan = planWith([
    ['main', { model: 'tierflow_pro', cardId: 'c_default', protocol: 'anthropic' }],
    ['fable', { model: 'some-anthropic-model', cardId: 'c_free', protocol: 'anthropic' }],
  ])
  assert.equal(decideSlotTransport(plan, CARDS, 'c_default').mode, 'direct')
})

test('任一槽位需要协议转换（openai 线）→ 网关', () => {
  const plan = planWith([
    ['main', { model: 'tierflow_pro', cardId: 'c_default', protocol: 'anthropic' }],
    ['fable', { model: 'stealth/tinsel-alpha:free', cardId: 'c_free', protocol: 'openai' }],
  ])
  const t = decideSlotTransport(plan, CARDS, 'c_default')
  assert.equal(t.mode, 'gateway')
  assert.match(t.reason, /转换/)
})

test('非默认端点（tierflow 双线）全槽位同端点 + Anthropic → 直连并给出目标卡', () => {
  const cards = [
    { id: 'c_default', baseUrl: 'https://api.commandcode.ai/provider' },
    { id: 'c_tierflow', baseUrl: 'https://tierflow.cn/v1' },
  ]
  const plan = planWith([
    ['main', { model: 'tierflow_pro', cardId: 'c_tierflow', protocol: 'anthropic' }],
    ['opus', { model: 'tierflow', cardId: 'c_tierflow', protocol: 'anthropic' }],
  ])
  const t = decideSlotTransport(plan, cards, 'c_default')
  assert.equal(t.mode, 'direct')
  assert.equal(t.targetCardId, 'c_tierflow')
  assert.equal(t.targetBaseUrl, 'https://tierflow.cn/v1')
})

test('同端点、两卡（主槽在默认卡）→ 直连目标取主槽卡', () => {
  const plan = planWith([
    ['main', { model: 'a', cardId: 'c_default', protocol: 'anthropic' }],
    ['fable', { model: 'b', cardId: 'c_free', protocol: 'anthropic' }],
  ])
  const t = decideSlotTransport(plan, CARDS, 'c_default')
  assert.equal(t.mode, 'direct')
  assert.equal(t.targetCardId, 'c_default')
})

test('槽位跨多个端点 → 网关分流', () => {
  const plan = planWith([
    ['main', { model: 'tierflow_pro', cardId: 'c_default', protocol: 'anthropic' }],
    ['opus', { model: 'x', cardId: 'c_other', protocol: 'anthropic' }],
  ])
  const t = decideSlotTransport(plan, CARDS, 'c_default')
  assert.equal(t.mode, 'gateway')
  assert.match(t.reason, /多个端点/)
})

test('协议未知（空串）按保守处理 → 网关', () => {
  const plan = planWith([['main', { model: 'm', cardId: 'c_default', protocol: '' }]])
  assert.equal(decideSlotTransport(plan, CARDS, 'c_default').mode, 'gateway')
})

test('槽位缺卡片 → 网关（不猜端点）', () => {
  const plan = planWith([['main', { model: 'm', protocol: 'anthropic' }]])
  assert.equal(decideSlotTransport(plan, CARDS, 'c_default').mode, 'gateway')
})

test('无已绑槽位 → 网关', () => {
  assert.equal(decideSlotTransport({}, CARDS, 'c_default').mode, 'gateway')
})

test('直连菜单：槽位裸名 + 清单 :free，付费与 subq 不入菜单', () => {
  const options = buildDirectPickerOptions(
    ['tierflow_pro', 'tierflow'],
    [
      { id: 'stealth/tinsel-alpha:free', name: 'Tinsel', contextLabel: '1.05M' },
      { id: 'recursive/flint-v1.1:free', name: 'Flint', contextLabel: '262K' },
      { id: 'subquadratic/subq-savant-1.4', name: 'SubQ', contextLabel: '4.19M' },
      { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek', contextLabel: '1M' },
    ]
  )
  assert.deepEqual(
    options.map((o) => o.model),
    ['tierflow_pro', 'tierflow', 'stealth/tinsel-alpha:free', 'recursive/flint-v1.1:free']
  )
})

test('pickBareSlotCardId：sidecar 记录的卡优先，模型不属于该卡则回默认卡', () => {
  const cards = [
    { id: 'c_default', models: ['tierflow_pro', 'gpt-6-luna'] },
    { id: 'c_tierflow', models: ['tierflow_pro', 'tierflow'] },
  ]
  // 记录卡存在且包含该模型 → 用记录卡
  assert.equal(pickBareSlotCardId({ main: 'c_tierflow' }, 'main', 'tierflow_pro', cards, 'c_default'), 'c_tierflow')
  // 模型不属于记录卡 → 回默认卡
  assert.equal(pickBareSlotCardId({ main: 'c_tierflow' }, 'main', 'gpt-6-luna', cards, 'c_default'), 'c_default')
  // 无记录 → 默认卡
  assert.equal(pickBareSlotCardId({}, 'main', 'tierflow_pro', cards, 'c_default'), 'c_default')
  // 记录的卡已删除 → 默认卡
  assert.equal(pickBareSlotCardId({ main: 'c_gone' }, 'main', 'tierflow_pro', cards, 'c_default'), 'c_default')
})

test('直连菜单：清单内追加模型进入菜单，清单外忽略', () => {
  const options = buildDirectPickerOptions(
    ['tierflow_pro'],
    [
      { id: 'gpt-6-luna', name: 'GPT-6 Luna', contextLabel: '1M' },
      { id: 'z-ai/glm-5.3-flash', name: 'GLM 5.3 Flash', contextLabel: '1M' },
    ],
    ['gpt-6-luna', 'vendor/unknown-model']
  )
  const models = options.map((o) => o.model)
  assert.deepEqual(models, ['tierflow_pro', 'gpt-6-luna'])
})

test('直连菜单去重：槽位与免费目录重名只留一条', () => {
  const options = buildDirectPickerOptions(
    ['stealth/tinsel-alpha:free'],
    [{ id: 'stealth/tinsel-alpha:free', name: 'Tinsel' }]
  )
  assert.equal(options.length, 1)
  assert.match(options[0].label, /槽位/)
})
