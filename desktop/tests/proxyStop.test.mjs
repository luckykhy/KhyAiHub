import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const { stopProxy } = await import(
  pathToFileURL(path.resolve(here, '../src/main/keyManager/proxyStatus.ts')).href
)

function deps(runtime, onKill, onRemove) {
  return {
    readRuntime: () => runtime,
    kill: (pid) => onKill(pid),
    removeRuntime: () => onRemove(),
  }
}

test('带 bootId 的网关拒绝优雅停止但身份可确认 → 不强杀', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy({
    ...deps({ running: true, endpoint: 'http://127.0.0.1:9100', host: '127.0.0.1', port: 9100, pid: 4321, bootId: 'boot-a' }, (p) => killed.push(p), () => { removed += 1 }),
    gracefulStop: async () => false,
    verifyInstance: async (_endpoint, bootId) => bootId === 'boot-a',
  })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /未强制终止/)
  assert.deepEqual(killed, [])
  assert.equal(removed, 0)
})

test('带 bootId 的网关无法核验 listener → 不强杀且保留记录', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy({
    ...deps({ running: true, endpoint: 'http://127.0.0.1:9100', host: '127.0.0.1', port: 9100, pid: 4321, bootId: 'boot-a' }, (p) => killed.push(p), () => { removed += 1 }),
    gracefulStop: async () => false,
    verifyInstance: async () => false,
  })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /无法核验/)
  assert.deepEqual(killed, [])
  assert.equal(removed, 0)
})

test('运行中 + 有 PID → 杀进程并清运行时记录', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy(
    deps({ running: true, endpoint: 'http://127.0.0.1:9100', host: '127.0.0.1', port: 9100, pid: 4321 }, (p) => killed.push(p), () => { removed += 1 })
  )
  assert.equal(result.ok, true)
  assert.deepEqual(killed, [4321])
  assert.equal(removed, 1)
})

test('未运行且无 PID → 明确报未运行，不杀不删', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy(
    deps({ running: false, endpoint: '', host: '', port: null, pid: null }, (p) => killed.push(p), () => { removed += 1 })
  )
  assert.equal(result.ok, false)
  assert.match(String(result.error), /未运行/)
  assert.equal(killed.length, 0)
  assert.equal(removed, 0)
})

test('记录在运行但缺 PID（旧 schema）→ 报错且保留记录（不制造孤儿网关）', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy(
    deps({ running: true, endpoint: 'http://127.0.0.1:9100', host: '127.0.0.1', port: 9100, pid: null }, (p) => killed.push(p), () => { removed += 1 })
  )
  assert.equal(result.ok, false)
  assert.match(String(result.error), /缺少 PID/)
  assert.equal(killed.length, 0)
  assert.equal(removed, 0)
})

test('僵尸记录（未运行但有 PID）→ 清掉旧进程记录', async () => {
  const killed = []
  let removed = 0
  const result = await stopProxy(
    deps({ running: false, endpoint: '', host: '', port: null, pid: 999 }, (p) => killed.push(p), () => { removed += 1 })
  )
  assert.equal(result.ok, true)
  assert.deepEqual(killed, [999])
  assert.equal(removed, 1)
})

test('进程已退出（kill 抛错）→ 仍按已停止处理并清记录', async () => {
  let removed = 0
  const result = await stopProxy(
    deps({ running: true, endpoint: 'http://127.0.0.1:9100', host: '127.0.0.1', port: 9100, pid: 777 }, () => {
      throw new Error('ESRCH')
    }, () => { removed += 1 })
  )
  assert.equal(result.ok, true)
  assert.equal(removed, 1)
})
