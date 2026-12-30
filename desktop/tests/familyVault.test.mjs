import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createFamilyVaultService } from '../src/host/familyVaultService.ts'
import { registerFamilyVaultIpc } from '../src/main/familyVault.ts'
import { budgetNotice, normalizeBudget } from '../src/shared/familyVault.ts'

const PASS = 'TEST-ONLY-PASSPHRASE'
const SECRET = 'TEST-ONLY-SECRET-NOT-A-REAL-KEY'
const profile = {
  profileId: 'child', displayName: 'Child', provider: 'openai', endpoint: 'https://example.invalid/v1',
  defaultModel: 'test-model', timezone: 'UTC', budget: { daily: { costMicroUsd: 1, tokens: 2, requests: 3 }, warnRatio: 0.8 },
  keyBindings: [],
}
function fakeRuntime(overrides = {}) {
  let wrapped = null
  let locked = true
  let active = ''
  const records = new Map()
  return {
    store: { all: () => ({ wrap: wrapped }) },
    syncClient: null,
    status: () => ({ locked, familyId: wrapped ? 'family' : '', revision: records.size, activeProfileId: active, profileCount: locked ? 0 : 1, deviceId: 'device', pendingRecords: records.size }),
    create: () => { wrapped = {}; locked = false; records.set('profile:child', profile); return { recoveryCode: 'RECOVERY-ONCE', status: { locked: false, familyId: 'family' } } },
    unlock: () => { locked = false; return { locked: false } },
    recover: () => { locked = false; return { recoveryCode: 'RECOVERY-ROTATED', status: { locked: false } } },
    lock: () => { locked = true; return { locked: true } },
    listProfiles: () => [profile],
    saveProfile: (value) => { records.set(`profile:${value.profileId}`, value); return value },
    saveKey: () => ({ keyId: 'k', provider: 'openai', label: 'label', endpoint: '' }),
    deleteRecord: (kind, id) => { records.delete(`${kind}:${id}`); return { deleted: true } },
    setActiveProfile: (id) => { active = id; return { activeProfileId: id } },
    resolveCredentials: async () => ({ profile, key: { secret: SECRET } }),
    sync: async () => { throw new Error('not configured') },
    ...overrides,
  }
}

test('family vault IPC/service responses never echo passphrase or provider secret', async () => {
  const service = createFamilyVaultService(fakeRuntime)
  const created = await service.execute({ op: 'create', passphrase: PASS })
  assert.equal(created.ok, true)
  assert.equal(created.recoveryCode, 'RECOVERY-ONCE')
  assert.ok(!JSON.stringify(created).includes(PASS))
  const savedKey = await service.execute({ op: 'saveKey', key: { keyId: 'k', provider: 'openai', secret: SECRET } })
  assert.equal(savedKey.ok, true)
  assert.ok(!JSON.stringify(savedKey).includes(SECRET))
  const snapshot = await service.execute({ op: 'snapshot' })
  assert.ok(!JSON.stringify(snapshot).includes(SECRET))
  assert.ok(!JSON.stringify(snapshot).includes(PASS))
  const snapshotAgain = service.snapshot()
  assert.ok(!JSON.stringify(snapshotAgain).includes('RECOVERY-ONCE'))
  const locked = await service.execute({ op: 'lock' })
  assert.equal(locked.ok, true)
  assert.deepEqual(locked.snapshot.profiles, [])
})

test('recover keeps the rotated code when cloud persistence fails and retries the committed wrap', async () => {
  let persistedWrap
  let fail = true
  const backend = fakeRuntime({
    syncClient: {},
    persistWrap: async () => {
      if (fail) throw new Error('upload failed with TEST-ONLY-SECRET-NOT-A-REAL-KEY')
      persistedWrap = backend.store.all().wrap
      return { persisted: true }
    },
  })
  const service = createFamilyVaultService(() => backend)
  const recovered = await service.execute({ op: 'recover', recoveryCode: 'OLD-TEST-CODE' })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.recoveryCode, 'RECOVERY-ROTATED')
  assert.equal(recovered.retryPersistWrap, true)
  assert.match(recovered.warning, /本机轮换并保存/)
  assert.match(recovered.warning, /重试上传/)
  assert.equal(recovered.snapshot.status.locked, false)
  assert.equal(recovered.snapshot.status.sync.state, 'error')
  assert.ok(!JSON.stringify(recovered).includes(SECRET))
  assert.ok(!JSON.stringify(recovered).includes('OLD-TEST-CODE'))

  await service.execute({ op: 'lock' })
  assert.equal((await service.execute({ op: 'snapshot' })).snapshot.status.locked, true)
  fail = false
  const retried = await service.execute({ op: 'persistWrap' })
  assert.equal(retried.ok, true, retried.error)
  assert.equal(retried.retryPersistWrap, false)
  assert.equal(retried.warning, undefined)
  assert.equal(retried.snapshot.status.sync.state, 'synced')
  assert.deepEqual(persistedWrap, backend.store.all().wrap)
})

test('recover treats persisted:false without a sync client as pending, and retry never reports synced', async () => {
  for (const syncClient of [null, {}]) {
    const backend = fakeRuntime({ syncClient, persistWrap: async () => ({ persisted: false }) })
    const service = createFamilyVaultService(() => backend)
    const recovered = await service.execute({ op: 'recover', recoveryCode: 'OLD-TEST-CODE' })
    assert.equal(recovered.ok, true)
    assert.equal(recovered.recoveryCode, 'RECOVERY-ROTATED')
    assert.equal(recovered.retryPersistWrap, true)
    assert.match(recovered.warning, /云端上传失败/)
    assert.equal(recovered.snapshot.status.sync.state, syncClient ? 'error' : 'unconfigured')

    const retried = await service.execute({ op: 'persistWrap' })
    assert.equal(retried.ok, false)
    const snapshot = await service.execute({ op: 'snapshot' })
    assert.equal(snapshot.snapshot.status.sync.state, syncClient ? 'error' : 'unconfigured')
  }
})

test('failed wrap retry preserves the code display and reports a retryable error', async () => {
  const backend = fakeRuntime({ syncClient: {}, persistWrap: async () => { throw new Error('offline') } })
  const service = createFamilyVaultService(() => backend)
  const recovered = await service.execute({ op: 'recover', recoveryCode: 'OLD-TEST-CODE' })
  assert.equal(recovered.recoveryCode, 'RECOVERY-ROTATED')
  const retried = await service.execute({ op: 'persistWrap' })
  assert.equal(retried.ok, false)
  assert.ok(!JSON.stringify(retried).includes('RECOVERY-ROTATED'))
  const snapshot = await service.execute({ op: 'snapshot' })
  assert.equal(snapshot.snapshot.status.sync.state, 'error')
})

test('IPC registers the documented channel surface and forwards only request payloads', async () => {
  const handlers = new Map()
  const calls = []
  registerFamilyVaultIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, async (payload) => {
    calls.push(payload)
    return { ok: true }
  })
  assert.deepEqual([...handlers.keys()].sort(), [
    'familyVault:create', 'familyVault:deleteRecord', 'familyVault:lock', 'familyVault:persistWrap', 'familyVault:recover',
    'familyVault:saveKey', 'familyVault:saveProfile', 'familyVault:setActiveProfile',
    'familyVault:snapshot', 'familyVault:sync', 'familyVault:unlock',
  ].sort())
  await handlers.get('familyVault:saveKey')({}, { key: { keyId: 'k', provider: 'openai', secret: SECRET } })
  assert.deepEqual(calls[0], { op: 'saveKey', key: { keyId: 'k', provider: 'openai', secret: SECRET } })
  await handlers.get('familyVault:persistWrap')()
  assert.deepEqual(calls.at(-1), { op: 'persistWrap' })
  await handlers.get('familyVault:snapshot')()
  assert.deepEqual(calls.at(-1), { op: 'snapshot' })
})

test('daily budget is normalized and warn-only, never a save/request gate', async () => {
  assert.deepEqual(normalizeBudget({ costMicroUsd: -1, tokens: 2.9, requests: Number.NaN }), { costMicroUsd: 0, tokens: 2, requests: 0 })
  assert.match(budgetNotice(profile), /仅警告，不阻断请求/)
  const service = createFamilyVaultService(fakeRuntime)
  const result = await service.execute({ op: 'saveProfile', profile: { ...profile, budget: { daily: { costMicroUsd: 1, tokens: 0, requests: 0 }, warnRatio: 0.8 } } })
  assert.equal(result.ok, true, 'over-budget profile must remain saveable')
  const sync = await service.execute({ op: 'sync' })
  assert.equal(sync.ok, false)
  assert.equal(service.snapshot().status.sync.state, 'unconfigured')
})

test('real backend runtime: nested budget saves and vault cache contains no plaintext secret', async () => {
  const { createRequire } = await import('node:module')
  const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dataHome = mkdtempSync(join(tmpdir(), 'khy-family-real-'))
  const previous = process.env.KHY_DATA_HOME
  process.env.KHY_DATA_HOME = dataHome
  try {
    const require = createRequire(import.meta.url)
    const repo = new URL('../../../', import.meta.url)
    const { fileURLToPath } = await import('node:url')
    const runtimePath = new URL('core/runtime/node/backend/src/services/familyVaultRuntime.js', repo)
    const { FamilyVaultRuntime } = require(fileURLToPath(runtimePath))
    const { FamilyVaultStore } = require(fileURLToPath(new URL('core/runtime/node/backend/src/services/familyVaultStore.js', repo)))
    const service = createFamilyVaultService(() => new FamilyVaultRuntime({ store: new FamilyVaultStore({ filePath: join(dataHome, 'vault.json') }) }))
    assert.equal((await service.execute({ op: 'create', passphrase: PASS })).ok, true)
    const saved = await service.execute({ op: 'saveKey', key: { keyId: 'k', provider: 'openai', secret: SECRET, label: 'test' } })
    assert.equal(saved.ok, true, saved.error)
    const bound = await service.execute({ op: 'saveProfile', profile: { ...profile, keyBindings: [{ bindingId: 'b', keyId: 'k', provider: 'openai', priority: 0, enabled: true }] } })
    assert.equal(bound.ok, true, bound.error)
    const backend = service.runtime()
    assert.equal((await backend.resolveCredentials('child')).key.secret, SECRET)
    const cache = readFileSync(backend.store.filePath, 'utf8')
    assert.ok(!cache.includes(SECRET))
    assert.ok(!cache.includes(PASS))
    assert.ok(!JSON.stringify(bound).includes(SECRET))
  } finally {
    if (previous === undefined) delete process.env.KHY_DATA_HOME
    else process.env.KHY_DATA_HOME = previous
    // Windows may keep the backend outbox DB handle open until process exit;
    // cleanup is best-effort and must not turn successful assertions red.
    try { rmSync(dataHome, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }) } catch { /* open SQLite handle */ }
  }
})

test('real backend keeps the rotated wrap usable after failed upload and host restart', async () => {
  const { createRequire } = await import('node:module')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const dataHome = mkdtempSync(join(tmpdir(), 'khy-family-recover-'))
  const previous = process.env.KHY_DATA_HOME
  process.env.KHY_DATA_HOME = dataHome
  try {
    const require = createRequire(import.meta.url)
    const runtimePath = new URL('core/runtime/node/backend/src/services/familyVaultRuntime.js', new URL('../../../', import.meta.url))
    const { FamilyVaultRuntime } = require(fileURLToPath(runtimePath))
    const { FamilyVaultStore } = require(fileURLToPath(new URL('core/runtime/node/backend/src/services/familyVaultStore.js', new URL('../../../', import.meta.url))))
    const store = () => new FamilyVaultStore({ filePath: join(dataHome, 'vault.json') })
    const uploads = []
    const offline = { updateVault: async () => { throw new Error('offline') } }
    const first = createFamilyVaultService(() => new FamilyVaultRuntime({ store: store(), syncClient: offline }))
    const created = await first.execute({ op: 'create', passphrase: PASS })
    assert.equal(created.ok, true, created.error)
    await first.execute({ op: 'lock' })
    const recovered = await first.execute({ op: 'recover', recoveryCode: created.recoveryCode })
    assert.equal(recovered.ok, true)
    assert.equal(recovered.retryPersistWrap, true)
    assert.ok(recovered.recoveryCode)
    assert.notEqual(recovered.recoveryCode, created.recoveryCode)

    // A fresh host/runtime only sees the durable local store, not IPC memory.
    const restarted = createFamilyVaultService(() => new FamilyVaultRuntime({
      store: store(),
      syncClient: { updateVault: async (_id, payload) => { uploads.push(payload); return { ok: true } } },
    }))
    assert.equal(restarted.snapshot().status.configured, true)
    assert.equal(restarted.snapshot().status.locked, true)
    const recoveredAgain = await restarted.execute({ op: 'recover', recoveryCode: recovered.recoveryCode })
    assert.equal(recoveredAgain.ok, true, recoveredAgain.error)
    assert.ok(recoveredAgain.recoveryCode)
    const uploaded = await restarted.execute({ op: 'persistWrap' })
    assert.equal(uploaded.ok, true, uploaded.error)
    assert.equal(uploads.length, 2, 'recover and explicit retry each upload the current wrap')
    assert.equal(uploads[0].recoveryCodeVerifier, uploads[1].recoveryCodeVerifier)
    assert.ok(!JSON.stringify(uploads).includes(recoveredAgain.recoveryCode))
  } finally {
    if (previous === undefined) delete process.env.KHY_DATA_HOME
    else process.env.KHY_DATA_HOME = previous
    try { rmSync(dataHome, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }) } catch { /* open SQLite handle */ }
  }
})

test('host resolves profile credentials in-process and carries only secret-free request context', () => {
  const host = readFileSync(new URL('../src/host/index.ts', import.meta.url), 'utf8')
  assert.match(host, /withRequestContext\(\{ profileId \}/)
  assert.match(host, /_familyCredentialResolver: \(id: string\) => familyVault\.runtime\(\)\.resolveCredentials\(id\)/)
  assert.match(host, /familyVault\.request/)
  const preload = readFileSync(new URL('../src/preload/index.ts', import.meta.url), 'utf8')
  assert.ok(!/familyVault\w*[^\n]*(?:reveal|getKey|resolveCredentials)/.test(preload))
})

test('recovery UI displays compensated codes and offers a wrap persistence retry', () => {
  const page = readFileSync(new URL('../src/renderer/components/familyVault/FamilyVaultPage.tsx', import.meta.url), 'utf8')
  assert.match(page, /if \(result\.ok && result\.recoveryCode\) setRecoveryCode\(result\.recoveryCode\)/)
  assert.match(page, /result\.retryPersistWrap/)
  assert.match(page, /familyVaultPersistWrap\(\)/)
  assert.match(page, /重试上传新 wrap/)
  assert.ok(!/setRecoveryCode\([^\n]*(?:setSetting|localStorage|sessionStorage)/.test(page))
})

test('family vault page tolerates the null first-frame snapshot before rendering', () => {
  const page = readFileSync(new URL('../src/renderer/components/familyVault/FamilyVaultPage.tsx', import.meta.url), 'utf8')
  // The page renders once with snapshot=null while the effect is in flight.
  // Dereferencing snapshot.status there throws and hands the whole app to ErrorBoundary.
  assert.match(page, /const status = snapshot\?\.status/)
  assert.match(page, /if \(!snapshot \|\| !status\) return/)
})

test('Composer forwards profileId and main injects persisted fallback only when absent', () => {
  const composer = readFileSync(new URL('../src/renderer/components/composer/Composer.tsx', import.meta.url), 'utf8')
  assert.match(composer, /if \(familyProfileId\) sendOptions\.profileId = familyProfileId/)
  const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.match(main, /!payload\?\.options\?\.profileId && selectedProfileId \? \{ profileId: selectedProfileId \}/)
  const settings = readFileSync(new URL('../src/main/settingsStore.ts', import.meta.url), 'utf8')
  assert.match(settings, /familyProfileId: ''/)
})
