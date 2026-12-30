// fileAssociation（桌面 main 侧）运行时契约：不启 Electron，用假 nodeRequire 驱动
// src/main/fileAssociation.ts。钉三件事：状态透传、动作后回拉、加载失败诚实可见。
//
// 不真读注册表、不真起 powershell——那是后端服务的单测范围；这里只验「桌面端
// 这层壳有没有把后端的形状与失败如实搬给 UI」。
import { test } from 'node:test'
import assert from 'node:assert'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

const { queryMdAssociation, applyMdAssociation } = await import(
  pathToFileURL(path.resolve(here, '../src/main/fileAssociation.ts')).href
)

const OK_STATUS = {
  platform: 'win32',
  supported: true,
  gate: true,
  progId: 'KhyosMarkdown.exe',
  exts: ['.md', '.markdown', '.mdown', '.mkd'],
  toolsDir: 'D:/tools/khy-markdown',
  registered: true,
  defaultFor: { '.md': true },
  nodeReady: false,
}

function fakeService(overrides = {}) {
  const calls = []
  const svc = {
    getStatus: () => {
      calls.push('getStatus')
      return OK_STATUS
    },
    register: async () => {
      calls.push('register')
      return { ok: true, exitCode: 0, reason: null, output: '[5/5] done' }
    },
    unregister: async () => {
      calls.push('unregister')
      return { ok: true, exitCode: 0, reason: null, output: 'done' }
    },
    describeFailure: (action, out) => `${action}失败（${out?.reason}）：${out?.output || ''}`,
    ...overrides,
  }
  return { svc, calls }
}

const depsOf = (svc) => ({ nodeRequire: () => svc, repoRoot: 'D:/repo' })

test('status：透传后端快照（含 nodeReady 这个「注册了也打不开」的信号）', async () => {
  const { svc } = fakeService()
  const snap = await queryMdAssociation(depsOf(svc))
  assert.equal(snap.ok, true)
  assert.equal(snap.status.registered, true)
  assert.deepEqual(snap.status.exts, ['.md', '.markdown', '.mdown', '.mkd'])
  assert.equal(snap.status.nodeReady, false, 'nodeReady 必须原样带到 UI，不能被这层壳吞掉')
})

test('status：getStatus 抛异常 → 诚实 error，不把异常抛给 IPC 对端', async () => {
  const { svc } = fakeService({
    getStatus: () => {
      throw new Error('reg query 炸了')
    },
  })
  const snap = await queryMdAssociation(depsOf(svc))
  assert.equal(snap.ok, false)
  assert.match(snap.error, /状态探测失败/);
  assert.match(snap.error, /reg query 炸了/)
})

test('status：后端服务加载不到（打包态/模块被裁剪）→ 可读的不可用原因', async () => {
  const snap = await queryMdAssociation({
    nodeRequire: () => {
      throw new Error('MODULE_NOT_FOUND')
    },
    repoRoot: 'D:/repo',
  })
  assert.equal(snap.ok, false)
  assert.match(snap.error, /后端 md 关联服务不可用/)
})

test('status：缺 deps（nodeRequire/repoRoot 未给）→ 不可用，不崩', async () => {
  const snap = await queryMdAssociation({})
  assert.equal(snap.ok, false)
  assert.ok(snap.error)
})

test('register 成功 → ok + 回拉状态（UI 不漂移）', async () => {
  const { svc, calls } = fakeService()
  const r = await applyMdAssociation('register', depsOf(svc))
  assert.equal(r.ok, true)
  assert.equal(r.status.registered, true)
  assert.deepEqual(calls, ['register', 'getStatus'], '动作后必须回拉')
})

test('register 失败 → error 用服务层 describeFailure 的措辞（不另写一套）', async () => {
  const { svc } = fakeService({
    register: async () => ({ ok: false, exitCode: null, reason: 'tools-missing', output: '未找到 khy-markdown 拓展' }),
  })
  const r = await applyMdAssociation('register', depsOf(svc))
  assert.equal(r.ok, false)
  assert.match(r.error, /register失败（tools-missing）/)
  assert.equal(r.reason, 'tools-missing')
})

test('register 失败且服务无 describeFailure（旧版后端）→ 兜底消息仍含识别码', async () => {
  const { svc } = fakeService({
    describeFailure: undefined,
    register: async () => ({ ok: false, exitCode: null, reason: 'idle-timeout', output: 'x' }),
  })
  const r = await applyMdAssociation('register', depsOf(svc))
  assert.equal(r.ok, false)
  assert.match(r.error, /注册失败（idle-timeout）/)
})

test('register 服务抛异常 → 捕获为 error，不穿过 IPC', async () => {
  const { svc } = fakeService({
    register: async () => {
      throw new Error('spawn EPERM')
    },
  })
  const r = await applyMdAssociation('register', depsOf(svc))
  assert.equal(r.ok, false)
  assert.match(r.error, /注册失败：spawn EPERM/)
})

test('unregister 成功后回拉；回拉失败时动作仍算成功（不谎报失败）', async () => {
  const { svc, calls } = fakeService({
    getStatus: () => {
      calls.push('getStatus')
      throw new Error('probe 挂了')
    },
  })
  const r = await applyMdAssociation('unregister', depsOf(svc))
  assert.equal(r.ok, true, '注销本身成功了，不能因回拉失败就说失败')
  assert.match(r.error, /状态探测失败/, '但要把回拉失败说清楚')
})
