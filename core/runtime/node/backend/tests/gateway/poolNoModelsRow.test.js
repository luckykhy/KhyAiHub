// 池里配了 key、却拿不到任何模型清单时，这家必须仍然可见。
//
// 案发现场（2026-12-09）：Command Code 的两个池在 `cc_endpoint_models` 里有 116 条，
// 但在某些端点上远端 /v1/models 不吐清单、也没有登记卡片给静态清单 → `models` 为空
// → 采集叶静默跳过 → 提供商列表里整家消失。用户只看到「我明明配了凭据却找不到」。
// apiAdapter 现在会给这种池补一行 disabled 占位；这里钉住它穿过可靠性过滤的那一段：
// 占位行不是候选模型，被判 malformed / 未验证而删掉，就等于把「这家存在」也删了。

const test = require('node:test')
const assert = require('node:assert')

const { collectModelEntries } = require('../../src/services/gateway/modelEntryCollection.js')

function stubGateway(models) {
  return {
    isInitialized: () => true,
    getStatus: () => [{ type: 'api', name: 'api', enabled: true, available: true, detail: 'stub' }],
    listModels: async (type) => (type === 'api' ? models : []),
    testAdapter: async () => ({
      connectivity: { success: true, latencyMs: 1 },
      generation: { success: true },
    }),
  }
}

test('无模型清单的池留下 disabled 占位行', async () => {
  const out = await collectModelEntries({
    gateway: stubGateway([
      {
        id: 'pool:dummy:__no_models__',
        name: 'Dummy（无模型清单）',
        disabled: true,
        upstreamProvider: 'Dummy',
      },
    ]),
    onNotice() {},
    onError() {},
  })
  const rows = out.entries.filter((e) => e.group === 'Dummy')
  assert.equal(rows.length, 1, '占位行不该被可靠性过滤吃掉')
  assert.equal(rows[0].disabled, true, '占位行必须标 disabled，不能伪装成可选用')
  assert.equal(rows[0].display.primary, 'Dummy（无模型清单）')
})

test('正常模型不会被 disabled 标记污染', async () => {
  const out = await collectModelEntries({
    gateway: stubGateway([{ id: 'api:dummy:real-model', name: 'Dummy / real-model', upstreamProvider: 'Dummy' }]),
    onNotice() {},
    onError() {},
  })
  const rows = out.entries.filter((e) => e.group === 'Dummy')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].disabled, false)
})
