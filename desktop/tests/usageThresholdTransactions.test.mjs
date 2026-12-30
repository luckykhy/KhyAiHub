import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-threshold-'))
process.env.KHY_DATA_HOME = path.join(dataHome, 'khy')
process.env.KHYOS_DESKTOP_REPO_ROOT = path.join(dataHome, 'repo')
process.env.HOME = path.join(dataHome, 'home')
process.env.USERPROFILE = process.env.HOME

const { createUsageThresholdTransactions } = await import('../src/main/usageThresholdTransactions.ts')
const { compareAndSetUsageMonthlyTokenLimit, getFreshSetting } = await import('../src/main/settingsStore.ts')
const { baseHomeFile, _resetDataHomeCache } = await import('../src/main/keyManager/keyStore.ts')
_resetDataHomeCache()
const settingsPath = baseHomeFile('settings.json')
after(() => {
  fs.rmSync(dataHome, { recursive: true, force: true })
})

function fixture(initial) {
  let current = initial
  let disk = initial
  const transactions = createUsageThresholdTransactions({
    async getCurrent() {
      current = disk
      return current
    },
    async compareAndSet(expected, next) {
      if (!Object.is(disk, expected)) return { ok: false }
      disk = next
      current = next
      return { ok: true }
    },
  })
  return {
    transactions,
    disk: () => disk,
    editDisk(value) { disk = value },
  }
}

test('settingsStore 串行比较真实 settings.json，应用/撤销只改阈值键并识别外部修改', async () => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', usageMonthlyTokenLimit: 10000 }))
  const storeBackedTransactions = createUsageThresholdTransactions({
    getCurrent: () => getFreshSetting('usageMonthlyTokenLimit'),
    compareAndSet: compareAndSetUsageMonthlyTokenLimit,
  })
  const preview = await storeBackedTransactions.preview(20000)
  assert.equal(preview.ok, true)
  const applied = await storeBackedTransactions.apply(preview.id)
  assert.equal(applied.ok, true)
  const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
  assert.equal(saved.theme, 'dark')
  assert.equal(saved.usageMonthlyTokenLimit, 20000)
  const undoPreview = await storeBackedTransactions.preview(30000)
  fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', usageMonthlyTokenLimit: 25000 }))
  const rejected = await storeBackedTransactions.apply(undoPreview.id)
  assert.equal(rejected.ok, false)
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).usageMonthlyTokenLimit, 25000)
})

test('preview 不写 settings.json；apply 后撤销恢复未设置状态', async () => {
  fs.rmSync(settingsPath, { force: true })
  const storeBackedTransactions = createUsageThresholdTransactions({
    getCurrent: () => getFreshSetting('usageMonthlyTokenLimit'),
    compareAndSet: compareAndSetUsageMonthlyTokenLimit,
  })
  const preview = await storeBackedTransactions.preview(25000)
  assert.equal(preview.ok, true)
  assert.equal(fs.existsSync(settingsPath), false)
  const applied = await storeBackedTransactions.apply(preview.id)
  assert.equal(applied.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).usageMonthlyTokenLimit, 25000)
  const undone = await storeBackedTransactions.undo(preview.id)
  assert.deepEqual(undone, { ok: true, value: undefined })
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), 'usageMonthlyTokenLimit'), false)
})

test('预览后磁盘手改时 apply 拒绝', async () => {
  const f = fixture(10000)
  const preview = await f.transactions.preview(20000)
  f.editDisk(15000)
  const result = await f.transactions.apply(preview.id)
  assert.equal(result.ok, false)
  assert.equal(f.disk(), 15000)
})

test('apply 后磁盘值改变时 undo 拒绝且不覆盖新值', async () => {
  const f = fixture(10000)
  const preview = await f.transactions.preview(20000)
  await f.transactions.apply(preview.id)
  f.editDisk(30000)
  const result = await f.transactions.undo(preview.id)
  assert.equal(result.ok, false)
  assert.equal(f.disk(), 30000)
})

test('同一预览只能消费一次', async () => {
  const f = fixture(10000)
  const preview = await f.transactions.preview(20000)
  assert.equal((await f.transactions.apply(preview.id)).ok, true)
  assert.equal((await f.transactions.apply(preview.id)).ok, false)
})

test('同一基线的并发 apply 仅一个成功', async () => {
  const f = fixture(10000)
  const previewA = await f.transactions.preview(20000)
  const previewB = await f.transactions.preview(30000)
  const results = await Promise.all([
    f.transactions.apply(previewA.id),
    f.transactions.apply(previewB.id),
  ])
  assert.equal(results.filter((result) => result.ok).length, 1)
})

test('拒绝非安全整数与重复值', async () => {
  const f = fixture(10000)
  assert.equal((await f.transactions.preview(-1)).ok, false)
  assert.equal((await f.transactions.preview(1.5)).ok, false)
  assert.equal((await f.transactions.preview(10000)).ok, false)
})

test('外部修改恰好落在末次磁盘比较前时，apply 拒绝且不覆盖、不写盘', async () => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', usageMonthlyTokenLimit: 10000 }))
  // 先同步缓存与 diskRevision，避免前面测试留下的陈旧缓存影响读取次数
  assert.equal(await getFreshSetting('usageMonthlyTokenLimit'), 10000)

  const originalReadFile = fs.promises.readFile
  const originalRename = fs.promises.rename
  let reads = 0
  let renames = 0
  fs.promises.readFile = async function (target, ...args) {
    if (target === settingsPath) {
      reads += 1
      // compareAndSet 的第 3 次读是 rename 前的末次比较：外部编辑恰好落在此刻
      if (reads === 3) {
        fs.writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', usageMonthlyTokenLimit: 15000 }))
      }
    }
    return originalReadFile.call(this, target, ...args)
  }
  fs.promises.rename = async (...args) => {
    renames += 1
    return originalRename(...args)
  }
  let result
  try {
    result = await compareAndSetUsageMonthlyTokenLimit(10000, 20000)
  } finally {
    fs.promises.readFile = originalReadFile
    fs.promises.rename = originalRename
  }
  assert.deepEqual(result, { ok: false })
  assert.equal(renames, 0, '检测到冲突后不得 commit')
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).usageMonthlyTokenLimit, 15000)
  const leftovers = fs.readdirSync(path.dirname(settingsPath)).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '冲突路径必须清掉临时文件')
})

test('陈旧锁文件被接管，操作完成后锁被清除', async () => {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify({ usageMonthlyTokenLimit: 10000 }))
  const lock = settingsPath + '.lock'
  fs.writeFileSync(lock, 'crashed-writer')
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, past, past)
  const result = await compareAndSetUsageMonthlyTokenLimit(10000, 12000)
  assert.deepEqual(result, { ok: true })
  assert.equal(fs.existsSync(lock), false)
  assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).usageMonthlyTokenLimit, 12000)
})
