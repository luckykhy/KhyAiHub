import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(path.resolve(here, '../src/host/staleBuildGuard.ts')).href)
const { createStaleBuildGuard, STALE_GUARD_ENV } = mod

function makeFs(overrides = {}) {
  const mtimes = new Map(Object.entries(overrides))
  return {
    mtimes,
    fs: {
      statMtime(file) {
        return mtimes.has(file) ? mtimes.get(file) : null
      },
    },
  }
}

function appDir() {
  return path.resolve(here, '..')
}

test('未 snapshot 时不误伤：check 恒为 false', () => {
  const { fs } = makeFs()
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  assert.equal(guard.check().stale, false)
})

test('产物 mtime 不变时报告未陈旧', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const b = path.join(appDir(), 'out', 'host', 'index.js')
  const c = path.join(appDir(), 'out', 'scheduler', 'index.js')
  const { fs, mtimes } = makeFs({ [a]: 100, [b]: 100, [c]: 100 })
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  guard.snapshot()
  assert.deepEqual(guard.check(), { stale: false, changed: [] })
  mtimes.set(a, 100)
  assert.equal(guard.check().stale, false)
})

test('任一产物变新即判定陈旧，并报出变化的文件', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const b = path.join(appDir(), 'out', 'host', 'index.js')
  const c = path.join(appDir(), 'out', 'scheduler', 'index.js')
  const { fs, mtimes } = makeFs({ [a]: 100, [b]: 100, [c]: 100 })
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  guard.snapshot()
  mtimes.set(b, 200)
  const result = guard.check()
  assert.equal(result.stale, true)
  assert.deepEqual(result.changed, ['out/host/index.js'])
})

test('snapshot 重复调用以首次为准：后重建的产物不会被当成基线', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const { fs, mtimes } = makeFs({ [a]: 100 })
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  guard.snapshot()
  mtimes.set(a, 300)
  guard.snapshot()
  assert.equal(guard.check().stale, true)
})

test('关停开关生效：KHY_DESKTOP_STALE_BUILD_GUARD=0 全部退化为空操作', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const { fs, mtimes } = makeFs({ [a]: 100 })
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: { [STALE_GUARD_ENV]: '0' } })
  assert.equal(guard.enabled, false)
  guard.snapshot()
  mtimes.set(a, 999)
  assert.equal(guard.check().stale, false)
})

test('产物消失也算陈旧（重建中途/被清理）', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const { fs, mtimes } = makeFs({ [a]: 100 })
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  guard.snapshot()
  mtimes.delete(a)
  const result = guard.check()
  assert.equal(result.stale, true)
  assert.deepEqual(result.changed, ['out/main/index.js'])
})

test('启动时产物缺失不纳入基线，不误判后续出现的新文件', () => {
  const a = path.join(appDir(), 'out', 'main', 'index.js')
  const { fs, mtimes } = makeFs({})
  const guard = createStaleBuildGuard({ appDir: appDir(), fs, join: path.join, env: {} })
  guard.snapshot()
  mtimes.set(a, 500)
  assert.equal(guard.check().stale, false)
})
