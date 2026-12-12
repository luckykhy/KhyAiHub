// automationStore.test.mjs — 定时任务运行记录收口契约。
//
// Bug 复盘（桌面端 2026-12-05）：recordRunStart 落盘时取一次 startedAt，
// fireAutomation 随后重新 Date.now()，两者差几毫秒；recordRunEnd 按精确
// startedAt 查找永远找不到，ok:false 又被调用方吞掉，运行记录永远停在
// running，下次启动被自愈成“进程异常退出”。51 次运行全中。
//
// Run: node --experimental-strip-types --test apps/khyos-desktop/tests/automationStore.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import ts from 'typescript'

// The persistence module resolves its data home on first use.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-automation-store-'))
process.env.KHY_DATA_HOME = path.join(tmp, 'khy')
process.env.KHYOS_DESKTOP_REPO_ROOT = tmp

const require = createRequire(import.meta.url)

function loadTsModule(relativePath) {
  const filename = path.join(process.cwd(), relativePath)
  const source = fs.readFileSync(filename, 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText.replaceAll('import.meta.url', JSON.stringify(`file://${filename.replaceAll('\\', '/')}`))
  const module = { exports: {} }
  const localRequire = (id) => {
    if (id === './keyManager/keyStore') return loadTsModule('src/main/keyManager/keyStore.ts')
    if (id.endsWith('/types.ts')) return {}
    if (id.endsWith('/audit.ts')) return { appendAudit: async () => {} }
    return require(id)
  }
  new Function('exports', 'module', 'require', '__filename', '__dirname', js)(
    module.exports,
    module,
    localRequire,
    filename,
    path.dirname(filename),
  )
  return module.exports
}

const store = loadTsModule('src/main/automationStore.ts')

test('a started run can be settled by the exact startedAt returned by recordRunStart', async () => {
  const created = await store.createAutomation({
    title: '每日问候测试',
    prompt: '你好，请用一句话介绍你自己',
    schedule: { kind: 'daily', time: '09:00' },
  })
  assert.equal(created.ok, true)
  assert.ok(created.automation)

  const started = await store.recordRunStart(created.automation.id, 'schedule')
  assert.equal(started.ok, true)
  assert.ok(started.automation)
  const persistedRun = started.automation.runs[0]
  assert.equal(persistedRun.status, 'running')

  // This is the exact value fireAutomation must carry into pendingAutomationRuns.
  const ended = await store.recordRunEnd(created.automation.id, persistedRun.startedAt, 'failed', {
    durationMs: 1,
    error: 'gateway refused',
  })
  assert.equal(ended.ok, true)

  const [automation] = await store.getAutomations()
  assert.equal(automation.runs[0].status, 'failed')
  assert.equal(automation.runs[0].error, 'gateway refused')
})

test('a divergent startedAt still cannot settle a run (the regression is visible, not hidden)', async () => {
  const [automation] = await store.getAutomations()
  assert.ok(automation)

  const started = await store.recordRunStart(automation.id, 'manual')
  assert.equal(started.ok, true)
  assert.ok(started.automation)
  const persistedRun = started.automation.runs[0]

  // Simulate the old fireAutomation behaviour: a fresh clock read after the
  // store has persisted a later timestamp.
  const ended = await store.recordRunEnd(automation.id, persistedRun.startedAt + 1, 'failed', {
    durationMs: 1,
    error: 'wrong key',
  })
  assert.equal(ended.ok, false)
  assert.match(ended.error || '', /未找到进行中的运行记录/)

  // Settle it with the real key so the temp store is left clean.
  assert.equal(
    (await store.recordRunEnd(automation.id, persistedRun.startedAt, 'succeeded', { durationMs: 1 })).ok,
    true,
  )
})
