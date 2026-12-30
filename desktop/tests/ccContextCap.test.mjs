import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { computeSlotContextCap } = await import(
  pathToFileURL(path.resolve(here, '../src/main/keyManager/claudeCodeModels.ts')).href
)

const REG = [
  { id: 'stealth/tinsel-alpha:free', context: 1048576 },
  { id: 'stealth/glyph-cluster:free', context: 256000 },
  { id: 'recursive/flint-v1.1:free', context: 262144 },
  { id: 'subquadratic/subq-savant-1.4', context: 4194304 },
  { id: 'claude-sonnet-5-5', context: 1000000 },
]

test('混合已知/未知模型 → 取已知 context 的最小值', () => {
  // tierflow_pro 不在清单（真实情况），tinsel 1.05M 已知 → cap = 1048576
  const cap = computeSlotContextCap(REG, {
    main: 'api:cc_switch_c_fad4d4e1de:tierflow_pro',
    fable: 'api:cc_switch_c_0663ed3010:stealth/tinsel-alpha:free',
  })
  assert.equal(cap, 1048576)
})

test('多槽位含小上下文模型 → min 保证任何菜单项都不超限', () => {
  const cap = computeSlotContextCap(REG, {
    main: 'claude-sonnet-5-5',
    fable: 'api:cc_switch_c_0663ed3010:recursive/flint-v1.1:free',
  })
  assert.equal(cap, 262144)
})

test('全部未知 → null（不写 cap，保留用户手设值）', () => {
  const cap = computeSlotContextCap(REG, {
    main: 'api:cc_switch_c_fad4d4e1de:tierflow_pro',
    fable: 'api:cc_switch_c_fad4d4e1de:tierflow',
  })
  assert.equal(cap, null)
})

test('空槽位 → null', () => {
  assert.equal(computeSlotContextCap(REG, {}), null)
  assert.equal(computeSlotContextCap(REG, { main: '', fable: '' }), null)
})

test('裸名与可路由三名都能解析', () => {
  const cap = computeSlotContextCap(REG, { main: 'stealth/glyph-cluster:free' })
  assert.equal(cap, 256000)
})

test('context 缺失/非法的清单项不参与计算', () => {
  const cap = computeSlotContextCap(
    [{ id: 'x', context: 'not-a-number' }, { id: 'y' }],
    { main: 'x', fable: 'y' }
  )
  assert.equal(cap, null)
})
