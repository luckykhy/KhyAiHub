// ccModelsUiContract — 「设置 → Claude Code 模型」契约测试。
// 约束：通道名全小写、main/preload/renderer 三方接线一致、脱敏不变式（不含 apiKey）。
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

test('ccmodels channels are registered in main + preload + renderer api', () => {
  const ipc = read('src/main/keyManager/ipc.ts')
  assert.match(ipc, /ipc\.handle\('ccmodels:list'/, 'main must register ccmodels:list')
  assert.match(ipc, /ipc\.handle\('ccmodels:apply'/, 'main must register ccmodels:apply')
  assert.match(ipc, /ipc\.handle\('ccmodels:backup'/, 'main must register ccmodels:backup')
  assert.match(ipc, /ipc\.handle\('ccmodels:restore'/, 'main must register ccmodels:restore')
  assert.match(ipc, /ipc\.handle\('ccmodels:setkey'/, 'main must register ccmodels:setkey')
  assert.match(ipc, /ipc\.handle\('ccmodels:listmodels'/, 'main must register ccmodels:listmodels')
  assert.match(ipc, /ipc\.handle\('ccmodels:verify'/, 'main must register ccmodels:verify')

  const preload = read('src/preload/index.ts')
  assert.match(preload, /invoke\('ccmodels:list'\)/, 'preload must invoke ccmodels:list')
  assert.match(preload, /invoke\('ccmodels:apply'/, 'preload must invoke ccmodels:apply')
  assert.match(preload, /invoke\('ccmodels:backup'\)/, 'preload must invoke ccmodels:backup')
  assert.match(preload, /invoke\('ccmodels:restore'/, 'preload must invoke ccmodels:restore')
  assert.match(preload, /invoke\('ccmodels:setkey'/, 'preload must invoke ccmodels:setkey')
  assert.match(preload, /invoke\('ccmodels:listmodels'/, 'preload must invoke ccmodels:listmodels')
  assert.match(preload, /invoke\('ccmodels:verify'/, 'preload must invoke ccmodels:verify')

  const api = read('src/renderer/keyManager/api.ts')
  assert.match(api, /ccModelsList\(\)/, 'renderer api must expose ccModelsList')
  assert.match(api, /ccModelsApply\(/, 'renderer api must expose ccModelsApply')
  assert.match(api, /ccModelsBackup\(\)/, 'renderer api must expose ccModelsBackup')
  assert.match(api, /ccModelsRestore\(/, 'renderer api must expose ccModelsRestore')
  assert.match(api, /ccModelsSetKey\(/, 'renderer api must expose ccModelsSetKey')
  assert.match(api, /ccModelsListEndpointModels\(/, 'renderer api must expose ccModelsListEndpointModels')
  assert.match(api, /ccModelsVerifySlot\(/, 'renderer api must expose ccModelsVerifySlot')
})

test('settings page merges the model manager into one nav entry with tabs', () => {
  const page = read('src/renderer/components/settings/SettingsPage.tsx')
  assert.match(page, /id: 'models', label: '模型设置'/, 'models nav item missing')
  assert.ok(!/id: 'ccModel'/.test(page), 'duplicate nav entry must be gone')
  // 顶部分页取代了左侧二级导航：分类来自 MODEL_SECTIONS，选择器是 modelsSection。
  assert.match(page, /const MODEL_SECTIONS/, 'model section tabs missing')
  assert.match(page, /label: 'Claude Code'/, 'claude code tab label missing')
  assert.match(page, /modelsSection === 'cc-routing'/, 'cc tab branch missing')
  assert.match(page, /Claude Code 模型/, 'tab label missing')
  assert.match(page, /<ClaudeCodeModels \/>/, 'component not mounted')
  assert.match(page, /import\('\.\/ClaudeCodeModels'\)/, 'component not lazily imported')

  const icon = read('src/renderer/components/settings/SettingsNavIcon.tsx')
  assert.ok(!/ccModel/.test(icon), 'nav icon union must not keep ccModel')
})

test('list payload never carries the api key (masking invariant)', () => {
  const api = read('src/renderer/keyManager/api.ts')
  const start = api.indexOf('export interface CcModelsListResult')
  assert.ok(start >= 0, 'CcModelsListResult missing')
  const end = api.indexOf('export interface ', start + 10)
  const block = api.slice(start, end > 0 ? end : undefined)
  assert.ok(!/apiKey/.test(block), 'CcModelsListResult must not expose apiKey')

  const comp = read('src/renderer/components/settings/ClaudeCodeModels.tsx')
  assert.ok(!comp.includes('apiKey'), 'renderer component must not touch apiKey')
})

test('main module writes Claude Code settings with a backup first', () => {
  const src = read('src/main/keyManager/claudeCodeModels.ts')
  assert.match(src, /backupCurrent\(settingsPath\)/, 'backup before write missing')
  assert.match(src, /modelPicker/, 'modelPicker write missing')
  assert.match(src, /ANTHROPIC_MODEL/, 'ANTHROPIC_MODEL write missing')
  assert.match(src, /CLAUDE_CODE_SUBAGENT_MODEL/, 'subagent slot missing')
  assert.match(src, /restoreClaudeCodeSettings/, 'restore missing')
})

test('list payload exposes slots and backups without key material', () => {
  const api = read('src/renderer/keyManager/api.ts')
  const start = api.indexOf('export interface CcModelsListResult')
  assert.ok(start >= 0, 'CcModelsListResult missing')
  const end = api.indexOf('export interface ', start + 10)
  const block = api.slice(start, end > 0 ? end : undefined)
  assert.match(block, /slots: CcSlots/, 'slots missing from list payload')
  assert.match(block, /backups: CcBackupEntry\[\]/, 'backups missing from list payload')
  assert.match(block, /keyMasked: string/, 'masked key missing from list payload')
  assert.ok(!/apiKey/.test(block), 'list payload must not expose apiKey')

  const entry = api.slice(api.indexOf('export interface CcBackupEntry'), start)
  assert.ok(!/apiKey/.test(entry), 'backup entries must not expose apiKey')
})
