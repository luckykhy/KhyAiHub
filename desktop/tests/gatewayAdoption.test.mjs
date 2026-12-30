import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { adoptRunningGateway, buildGatewayCandidates } = await import(
  pathToFileURL(path.resolve(here, '../src/main/keyManager/proxyStatus.ts')).href
)

test('候选端口：去重、保序、丢弃非法值', () => {
  assert.deepEqual(buildGatewayCandidates([9100, null, 9101, 9100, undefined, -1, 0, 9102]), [
    9100, 9101, 9102,
  ])
  assert.deepEqual(buildGatewayCandidates([]), [])
})

test('收养：第一个活着的端口即复用，并回写运行时记录', async () => {
  const probed = []
  const written = []
  const result = await adoptRunningGateway({
    candidates: [9100, 9101, 9102],
    probePort: async (port) => {
      probed.push(port)
      return port === 9101 // 9100 死、9101 活 → 收养 9101，立即停
    },
    writeRuntime: (port) => written.push(port),
  })
  assert.deepEqual(result, { endpoint: 'http://127.0.0.1:9101', port: 9101 })
  assert.deepEqual(probed, [9100, 9101], '发现活实例后不再往后探测')
  assert.deepEqual(written, [9101], '运行时记录被校正到被收养的端口')
})

test('收养：全死 → 返回 null，且不写运行时记录', async () => {
  const written = []
  const result = await adoptRunningGateway({
    candidates: [9100, 9101],
    probePort: async () => false,
    writeRuntime: (port) => written.push(port),
  })
  assert.equal(result, null)
  assert.deepEqual(written, [])
})

test('收养：探测抛错视为不可用，不阻断后续候选', async () => {
  const result = await adoptRunningGateway({
    candidates: [9100, 9101],
    probePort: async (port) => {
      if (port === 9100) throw new Error('ECONNRESET')
      return true
    },
    writeRuntime: () => {},
  })
  assert.equal(result?.port, 9101)
})
