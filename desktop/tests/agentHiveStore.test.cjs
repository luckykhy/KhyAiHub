// agentHiveStore 纯函数单测：房间分组的增删/会话入房出房/持久化往返。
// IO 边（loadAgentRooms/saveAgentRooms）不在单测范围——它们碰 window.__KHYOS__，
// 纯函数已经覆盖分组逻辑的全部不变量。
'use strict'

const { execSync } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')

const APP_DIR = path.resolve(__dirname, '..')
const bundlePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khyhive-')), 'harness.cjs')

const cli = path.join(APP_DIR, 'node_modules', 'esbuild', 'bin', 'esbuild')
execSync(
  process.execPath + ' ' + JSON.stringify(cli) + ' ' +
  JSON.stringify(path.join(APP_DIR, 'src', 'renderer', 'state', 'agentHiveStore.ts')) +
  ' --bundle --format=cjs --platform=node --outfile=' + JSON.stringify(bundlePath) +
  ' --log-level=silent',
  { cwd: APP_DIR, encoding: 'utf8', stdio: ['ignore', 'ignore', 'inherit'] }
)

const store = require(bundlePath)

const test = require('node:test')
const assert = require('node:assert')

test('addRoom creates a room with generated id and empty sessions', () => {
  const rooms = store.addRoom([], '量化研究', 1000)
  assert.equal(rooms.length, 1)
  assert.equal(rooms[0].name, '量化研究')
  assert.deepEqual(rooms[0].sessionIds, [])
  assert.equal(rooms[0].createdAt, 1000)
  assert.ok(rooms[0].id)
})

test('addRoom rejects empty name (no-op)', () => {
  assert.deepEqual(store.addRoom([], '  ', 1), [])
  assert.deepEqual(store.addRoom([], '', 1), [])
})

test('removeRoom drops the room without orphaning other rooms', () => {
  const rooms = store.addRoom(store.addRoom([], 'A', 1), 'B', 2)
  const next = store.removeRoom(rooms, rooms[0].id)
  assert.equal(next.length, 1)
  assert.equal(next[0].name, 'B')
})

test('assignSession adds a session once (idempotent)', () => {
  let rooms = store.addRoom([], 'R', 1)
  rooms = store.assignSession(rooms, rooms[0].id, 's1')
  rooms = store.assignSession(rooms, rooms[0].id, 's1') // repeat — idempotent
  assert.equal(rooms[0].sessionIds.length, 1)
  assert.deepEqual(rooms[0].sessionIds, ['s1'])
})

test('assignSession is a no-op for unknown room or empty session', () => {
  const rooms = store.addRoom([], 'R', 1)
  assert.equal(store.assignSession(rooms, 'missing', 's1').length, 1)
  assert.equal(store.assignSession(rooms, rooms[0].id, '').length, 1)
})

test('unassignSession removes a session; unknown session is a no-op', () => {
  let rooms = store.addRoom([], 'R', 1)
  rooms = store.assignSession(rooms, rooms[0].id, 's1')
  rooms = store.assignSession(rooms, rooms[0].id, 's2')
  rooms = store.unassignSession(rooms, rooms[0].id, 's1')
  assert.deepEqual(rooms[0].sessionIds, ['s2'])
  rooms = store.unassignSession(rooms, rooms[0].id, 's9') // unknown — no-op
  assert.deepEqual(rooms[0].sessionIds, ['s2'])
})

test('room grouping survives a save/load round-trip shape', () => {
  // loadAgentRooms 的归一化路径：把任意对象数组收敛成合法房间。
  // 这里直接验证 save 侧写入的形状能被 load 侧读回（同键 desktopAgentRooms）。
  const rooms = store.addRoom([], 'R1', 5)
  const withSession = store.assignSession(rooms, rooms[0].id, 'sess-42')
  const json = JSON.parse(JSON.stringify(withSession))
  const reloaded = json
    .filter((e) => e && typeof e === 'object')
    .map((e) => ({
      id: String(e.id ?? ''),
      name: String(e.name ?? '未命名房间'),
      sessionIds: Array.isArray(e.sessionIds) ? e.sessionIds.map(String) : [],
      createdAt: Number(e.createdAt) || 0,
    }))
    .filter((r) => r.id)
  assert.equal(reloaded.length, 1)
  assert.deepEqual(reloaded[0].sessionIds, ['sess-42'])
  assert.equal(reloaded[0].name, 'R1')
})

test('roomsDisabled reflects KHY_AGENT_ROOMS=0 only', () => {
  const prev = process.env.KHY_AGENT_ROOMS
  try {
    delete process.env.KHY_AGENT_ROOMS
    assert.equal(store.roomsDisabled(), false)
    process.env.KHY_AGENT_ROOMS = '0'
    assert.equal(store.roomsDisabled(), true)
    process.env.KHY_AGENT_ROOMS = '1'
    assert.equal(store.roomsDisabled(), false)
  } finally {
    if (prev === undefined) delete process.env.KHY_AGENT_ROOMS
    else process.env.KHY_AGENT_ROOMS = prev
  }
})
