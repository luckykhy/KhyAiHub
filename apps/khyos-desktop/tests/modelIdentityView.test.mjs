// 模型身份展示与降级校验（阶段 2/3）的渲染层回归契约：
// 四处 UI 只读 useModelCatalog 的派生视图；别名解析失败 → 不可用；发送前降级/映射漂移 → 必须确认。
import { test } from 'node:test'
import assert from 'node:assert'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const mod = await import(
  pathToFileURL(path.resolve(here, '../src/renderer/utils/useModelCatalog.ts')).href
)
const {
  modelIdentityViewOfOption,
  modelTierLabel,
  isLightModelTier,
  pickDefaultModelId,
  recordModelIdentityBaseline,
  checkModelIdentityDowngrade,
  resetModelIdentityBaselinesForTests,
  LIGHT_MODEL_HINT,
} = mod

const cruxOption = {
  id: 'api/api:commandcode-free:stealth/crux-alpha:free',
  label: 'stealth/crux-alpha:free',
  format: 'openai',
  adapter: 'api',
  model: 'api:commandcode-free:stealth/crux-alpha:free',
  channel: 'api',
  channelKnown: true,
  fromUpstream: true,
  resolvedModel: 'stealth/crux-alpha:free',
  tier: 'flash',
  identity: {
    alias: 'api:commandcode-free:stealth/crux-alpha:free',
    displayName: 'stealth/crux-alpha:free',
    resolvedModel: 'stealth/crux-alpha:free',
    provider: 'api:commandcode-free',
    tier: 'flash',
    contextWindow: 1048576,
    updatedAt: 1700000000000,
  },
}

test('modelIdentityViewOfOption: 两行式（别名 / 真实模型 + tier）与轻量提示', () => {
  const v = modelIdentityViewOfOption(cruxOption)
  assert.equal(v.headline, 'stealth/crux-alpha:free')
  assert.equal(v.resolvedModel, 'stealth/crux-alpha:free')
  assert.equal(v.tierLabel, 'flash')
  assert.equal(v.light, true)
  assert.equal(v.available, true)
  assert.equal(v.subtitle, 'stealth/crux-alpha:free · flash')
  assert.equal(v.hint, LIGHT_MODEL_HINT)
  assert.equal(modelTierLabel('strong'), '强')
  assert.equal(modelTierLabel('weak'), '弱')
  assert.equal(isLightModelTier('weak'), true)
  assert.equal(isLightModelTier('medium'), false)
})

test('modelIdentityViewOfOption: 别名映射为空 → 不可用（不回退默认模型）', () => {
  const broken = {
    id: 'api/api:ghost:missing-model',
    label: 'missing-model',
    format: 'openai',
    adapter: 'api',
    model: 'api:ghost:missing-model',
    identity: {
      alias: 'api:ghost:missing-model',
      displayName: 'missing-model',
      resolvedModel: '',
      provider: 'api:ghost',
      tier: '',
      contextWindow: 0,
      updatedAt: 0,
    },
  }
  const v = modelIdentityViewOfOption(broken)
  assert.equal(v.available, false)
  assert.match(v.subtitle, /不可用/)
})

test('pickDefaultModelId: 跳过 disabled / 解析失败条目', () => {
  const options = [
    { id: 'api/broken', label: 'broken', format: 'openai', disabled: true },
    {
      id: 'api/ghost',
      label: 'ghost',
      format: 'openai',
      identity: { alias: 'x', displayName: 'ghost', resolvedModel: '', provider: '', tier: '', contextWindow: 0, updatedAt: 0 },
    },
    cruxOption,
  ]
  assert.equal(pickDefaultModelId(null, options), cruxOption.id)
})

test('发送前校验：tier 降低 → downgrade；映射变化 → mappingMismatch；一致 → 放行', () => {
  resetModelIdentityBaselinesForTests()
  const strong = {
    id: 'api/api:pool:strong-model',
    label: 'strong',
    format: 'openai',
    adapter: 'api',
    model: 'api:pool:strong-model',
    identity: {
      alias: 'api:pool:strong-model',
      displayName: 'strong-model',
      resolvedModel: 'provider/strong-pro',
      provider: 'api:pool',
      tier: 'strong',
      contextWindow: 100000,
      updatedAt: 1,
    },
  }
  recordModelIdentityBaseline(strong.id, [strong])
  const same = checkModelIdentityDowngrade(strong.id, [strong])
  assert.equal(same.downgrade, false)

  const downgraded = {
    ...strong,
    identity: { ...strong.identity, resolvedModel: 'other/flash-model', tier: 'flash' },
  }
  const v = checkModelIdentityDowngrade(strong.id, [downgraded])
  assert.equal(v.downgrade, true)
  assert.equal(v.tierDropped, true)
  assert.equal(v.mappingMismatch, true)
  assert.match(v.message, /解析目标发生变化/)

  // 同档但映射漂移 → 仍需确认
  const drifted = {
    ...strong,
    identity: { ...strong.identity, resolvedModel: 'other/strong-model' },
  }
  const d = checkModelIdentityDowngrade(strong.id, [drifted])
  assert.equal(d.downgrade, true)
  assert.equal(d.tierDropped, false)
  assert.equal(d.mappingMismatch, true)
})
