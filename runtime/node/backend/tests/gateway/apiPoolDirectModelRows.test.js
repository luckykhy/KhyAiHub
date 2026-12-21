// 2026-12-17 复现：api 池模型清单被 4s 外层超时砍掉 → 选择器只剩 CommandCode
// 本地 CLI 行（agent:true）→ 用户选中就被要求 external_delegation 审批，而非
// 直连 api.commandcode.ai 的 HTTP 池。这里钉住两段防线：
// 1) api 的模型清单超时独立放宽，且涵盖内层 upstreamModelProbe 的 5s 单次探测；
// 2) api 池行覆盖同源 CLI 行时，旧选中（含 :free 后缀变体）也登记为别名。

const test = require('node:test')
const assert = require('node:assert')

const { collectModelEntries, getAdapterModelListTimeoutMs } = require('../../src/services/gateway/modelEntryCollection.js')

test('api 模型清单超时不再沿用 4s 兜底，且 env 可覆盖', () => {
  const ms = getAdapterModelListTimeoutMs('api', 4000)
  assert.ok(ms > 5000, `api 模型清单超时 ${ms}ms 应大于内层单次探测 5000ms`)
  assert.ok(ms >= 15000, `api 模型清单超时应 >= 15000ms，实际 ${ms}`)
})

test('api 池行覆盖 commandcode 本地 CLI 行，并登记 :free 旧选中别名', async () => {
  const gateway = {
    isInitialized: () => true,
    init: async () => {},
    refreshAdapters: async () => {},
    getStatus: () => [
      { type: 'api', name: 'API 云端服务', enabled: true, available: true, detail: 'stub' },
      { type: 'commandcode', name: 'CommandCode', enabled: true, available: true, detail: 'stub' },
      { type: 'opencode', name: 'OpenCode', enabled: true, available: true, detail: 'stub' },
    ],
    listModels: async (type) => {
      if (type === 'api') {
        return [
          {
            id: 'api:commandcode-free:meituan/LongCat-2.0',
            name: 'Command Code (Free) / meituan/LongCat-2.0',
            provider: 'api',
            upstreamProvider: 'Command Code (Free)',
          },
        ]
      }
      if (type === 'commandcode') {
        return [
          { id: 'meituan/LongCat-2.0', name: 'meituan/LongCat-2.0', provider: 'commandcode' },
          { id: 'meituan/LongCat-2.0:free', name: 'meituan/LongCat-2.0:free', provider: 'commandcode' },
        ]
      }
      if (type === 'opencode') {
        return [{ id: 'some-opencode-agent-model', name: 'some-opencode-agent-model', provider: 'opencode' }]
      }
      return []
    },
    testAdapter: async () => ({
      connectivity: { success: true, latencyMs: 1 },
      generation: { success: true },
    }),
  }
  const notices = []
  const out = await collectModelEntries({
    gateway,
    onNotice: (m) => notices.push(String(m)),
    onError: () => {},
  })
  const apiRow = out.entries.find(
    (e) => e.value && e.value.adapter === 'api' && e.value.model === 'api:commandcode-free:meituan/LongCat-2.0'
  )
  assert.ok(apiRow, 'api 池直连行必须保留')
  assert.ok(
    apiRow.aliases.includes('commandcode/meituan/LongCat-2.0'),
    '旧裸名选中应归位到 api 池行'
  )
  assert.ok(
    apiRow.aliases.includes('commandcode/meituan/LongCat-2.0:free'),
    '旧 CLI :free 选中应归位到同模型 api 池行'
  )
  const cliRows = out.entries.filter((e) => e.value && e.value.adapter === 'commandcode')
  assert.equal(cliRows.length, 0, '池覆盖后不得再列 commandcode 本地 CLI 行')
  assert.equal(
    out.entries.filter((e) => e.agent === true || e.value?.adapter === 'opencode').length,
    0,
    '需外派审批的外部智能体行不得进模型选择器'
  )
  assert.ok(notices.some((n) => n.includes('已合并 commandcode')))
  assert.match(
    String(apiRow.display && apiRow.display.secondary),
    /Command Code \(Free\)/,
    '前端行必须标明真实上游池，不能只显示裸模型名'
  )
  assert.equal(apiRow.value.model, 'api:commandcode-free:meituan/LongCat-2.0')
})
