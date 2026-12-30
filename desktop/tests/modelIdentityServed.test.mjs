// 「非 auto 钉选模型 → 实际应答模型与所选一致」的渲染层/共享层回归契约：
// 1) 选择器对具体模型钉死 adapter+model+strict+userPinned；Auto 只钉 auto 哨兵；
// 2) 回合 finalize 带回的真实 served model 进入 context（servedModel），不被白名单丢弃；
// 3) Auto 选择带 autoModel 标记，界面据此区分「自动切换」与「钉选一致」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const transcript = await import(
  pathToFileURL(path.resolve(here, '../src/shared/desktopTranscript.ts')).href
)
const catalog = await import(
  pathToFileURL(path.resolve(here, '../src/renderer/utils/useModelCatalog.ts')).href
)

const {
  createDesktopTurnTranscript,
  finalizeDesktopTranscript,
  projectDesktopTranscript,
  sanitizeDesktopContextMetadata,
} = transcript
const { resolveModelPins } = catalog

test('resolveModelPins: Auto 只钉自动哨兵，具体模型钉死通道+模型+strict/userPinned', () => {
  const options = [
    { id: 'auto', label: 'Auto', model: '', channel: 'auto', channelKnown: true },
    {
      id: 'api/api:commandcode-free:stealth/crux-alpha:free',
      label: 'stealth/crux-alpha:free',
      model: 'api:commandcode-free:stealth/crux-alpha:free',
      channel: 'api',
      channelKnown: true,
    },
  ]
  assert.deepEqual(resolveModelPins('auto', options), { preferredAdapter: 'auto' })
  const pins = resolveModelPins('api/api:commandcode-free:stealth/crux-alpha:free', options)
  assert.equal(pins.preferredAdapter, 'api')
  assert.equal(pins.preferredModel, 'api:commandcode-free:stealth/crux-alpha:free')
  assert.equal(pins.strictPreferred, true)
  assert.equal(pins.userPinnedAdapter, true)
  assert.equal(pins._pinSource, 'caller')
})

test('sanitizeDesktopContextMetadata: 保留 servedModel 与布尔 autoModel，丢弃非法类型', () => {
  const pinned = sanitizeDesktopContextMetadata({
    model: 'stealth/crux-alpha:free',
    resolvedModel: 'stealth/crux-alpha:free',
    servedModel: 'stealth/crux-alpha:free',
    autoModel: false,
  })
  assert.equal(pinned?.servedModel, 'stealth/crux-alpha:free')
  assert.equal(pinned?.autoModel, false)

  const auto = sanitizeDesktopContextMetadata({ model: 'Auto', autoModel: true })
  assert.equal(auto?.model, 'Auto')
  assert.equal(auto?.autoModel, true)

  const bad = sanitizeDesktopContextMetadata({ model: 'x', autoModel: 'yes' })
  assert.equal(bad && 'autoModel' in bad, false)
})

test('finalize 事件把实际应答模型投影为 context.servedModel/model', () => {
  const t = createDesktopTurnTranscript({ turnId: 't1', sessionId: 's1', startedAt: 0 })
  finalizeDesktopTranscript(t, {
    ok: true,
    text: 'ok',
    model: 'reflection/beam-contributor:free',
    provider: 'api',
  })
  const projection = projectDesktopTranscript(t)
  assert.equal(projection.context?.servedModel, 'reflection/beam-contributor:free')
  assert.equal(projection.context?.model, 'reflection/beam-contributor:free')
  assert.equal(projection.context?.provider, 'api')
})
