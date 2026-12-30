// Host-owned family vault. Backend runtime is required directly (CH-2), never
// over HTTP. Plaintext passphrases/secrets exist only in the IPC call frame and
// backend runtime memory; responses below are allow-listed and secret-free.
import { publicVaultError, type FamilyProfile, type FamilyVaultSnapshot } from '../shared/familyVault.ts'

export interface FamilyVaultBackend {
  status(): Record<string, unknown>
  create(input: { passphrase: string }): { recoveryCode: string; status: Record<string, unknown> }
  unlock(input: { passphrase: string }): Record<string, unknown>
  recover(input: { recoveryCode: string }): { recoveryCode?: string; status: Record<string, unknown> }
  persistWrap?(): Promise<{ persisted?: boolean }>
  lock(): Record<string, unknown>
  listProfiles(): FamilyProfile[]
  saveProfile(profile: FamilyProfile): FamilyProfile
  saveKey(key: Record<string, unknown>): Record<string, unknown>
  deleteRecord(kind: string, id: string): unknown
  setActiveProfile(id: string): Record<string, unknown>
  resolveCredentials(id: string): Promise<{ profile: FamilyProfile; key: { secret: string } }>
  recordUsage(event: unknown): unknown
  sync(): Promise<Record<string, unknown>>
  syncClient?: unknown
  store: { all(): { wrap?: unknown } }
}

export interface FamilyVaultRequest {
  op: 'snapshot' | 'create' | 'unlock' | 'recover' | 'persistWrap' | 'lock' | 'saveProfile' | 'saveKey' | 'deleteRecord' | 'setActiveProfile' | 'sync'
  passphrase?: string
  recoveryCode?: string
  profile?: FamilyProfile
  key?: Record<string, unknown>
  kind?: string
  id?: string
}

export interface FamilyVaultService {
  runtime(): FamilyVaultBackend
  snapshot(): FamilyVaultSnapshot
  execute(request: FamilyVaultRequest): Promise<
    | { ok: true; result?: unknown; snapshot?: FamilyVaultSnapshot; recoveryCode?: string; warning?: string; retryPersistWrap?: boolean }
    | { ok: false; error: string }
  >
}

const id = (value: unknown): string => String(value || '').trim()
const secretFreeProfile = (profile: FamilyProfile): FamilyProfile => {
  const optional = (value: unknown) => id(value) ? id(value) : undefined
  return {
    profileId: id(profile.profileId), displayName: id(profile.displayName),
    provider: optional(profile.provider), endpoint: optional(profile.endpoint),
    defaultModel: optional(profile.defaultModel), timezone: optional(profile.timezone) || 'UTC',
    budget: {
    daily: { costMicroUsd: Number(profile.budget?.daily?.costMicroUsd) || 0, tokens: Number(profile.budget?.daily?.tokens) || 0, requests: Number(profile.budget?.daily?.requests) || 0 },
    warnRatio: Number(profile.budget?.warnRatio) || 0.8,
  },
  keyBindings: Array.isArray(profile.keyBindings) ? profile.keyBindings.map((binding) => ({
    bindingId: id(binding.bindingId), keyId: id(binding.keyId), ...(id(binding.provider) ? { provider: id(binding.provider) } : {}),
    priority: Number(binding.priority) || 0, enabled: binding.enabled !== false,
  })) : [],
  }
}

export function createFamilyVaultService(loadRuntime: () => FamilyVaultBackend): FamilyVaultService {
  let backend: FamilyVaultBackend | undefined
  let syncState: FamilyVaultSnapshot['status']['sync'] = { state: 'unconfigured' }
  const runtime = (): FamilyVaultBackend => (backend ||= loadRuntime())
  const snapshot = (): FamilyVaultSnapshot => {
    const current = runtime()
    const status = current.status()
    return {
      status: {
        configured: Boolean(current.store.all().wrap), locked: Boolean(status.locked),
        familyId: id(status.familyId), revision: Number(status.revision) || 0,
        activeProfileId: id(status.activeProfileId), profileCount: Number(status.profileCount) || 0,
        deviceId: id(status.deviceId), pendingRecords: Number(status.pendingRecords) || 0,
        sync: current.syncClient ? syncState : { state: 'unconfigured' },
      },
      profiles: status.locked ? [] : current.listProfiles().map(secretFreeProfile),
    }
  }
  return {
    runtime,
    snapshot,
    async execute(request) {
      try {
        const current = runtime()
        let recoveryCode: string | undefined
        let warning: string | undefined
        let retryPersistWrap = false
        let result: unknown
        switch (request.op) {
          case 'snapshot': break
          case 'create':
            if (!id(request.passphrase)) throw new TypeError('passphrase is required')
            result = current.create({ passphrase: request.passphrase! })
            recoveryCode = (result as { recoveryCode: string }).recoveryCode
            break
          case 'unlock':
            if (!id(request.passphrase)) throw new TypeError('passphrase is required')
            result = current.unlock({ passphrase: request.passphrase! })
            break
          case 'recover':
            if (!id(request.recoveryCode)) throw new TypeError('recoveryCode is required')
            result = current.recover({ recoveryCode: request.recoveryCode! })
            recoveryCode = (result as { recoveryCode?: string }).recoveryCode
            try {
              const persisted = await current.persistWrap?.()
              if (persisted?.persisted === false) throw new Error('family vault wrap persistence is not configured')
            } catch {
              // recover() has already committed the rotated wrap/verifier locally.
              // Never discard the new code: the user needs it after restart/lock,
              // and a retry can upload the same locally persisted wrap later.
              syncState = { state: 'error' }
              warning = '恢复码已在本机轮换并保存，但云端上传失败。请先离线保存下方新恢复码，再重试上传；重启或锁定后本机仍可使用新恢复码。'
              retryPersistWrap = true
            }
            break
          case 'persistWrap': {
            const persisted = await current.persistWrap?.()
            if (persisted?.persisted === false) throw new Error('family vault wrap persistence is not configured')
            result = persisted
            syncState = { state: 'synced' }
            break
          }
          case 'lock': result = current.lock(); break
          case 'saveProfile': {
            const profile = secretFreeProfile(request.profile as FamilyProfile)
            if (!profile.profileId) throw new TypeError('profileId is required')
            current.saveProfile(profile)
            break
          }
          case 'saveKey': {
            const key = request.key || {}
            if (!id(key.keyId)) throw new TypeError('keyId is required')
            if (!id(key.provider)) throw new TypeError('provider is required')
            if (typeof key.secret !== 'string' || !key.secret) throw new TypeError('secret is required')
            // Only the backend runtime sees this secret; its masked return value
            // is deliberately not copied to the IPC result.
            current.saveKey({
              keyId: id(key.keyId), provider: id(key.provider), secret: key.secret,
              ...(id(key.label) ? { label: id(key.label) } : {}),
              ...(id(key.endpoint) ? { endpoint: id(key.endpoint) } : {}),
            })
            break
          }
          case 'deleteRecord':
            if (!id(request.kind) || !id(request.id)) throw new TypeError('kind and recordId are required')
            current.deleteRecord(request.kind!, request.id!)
            break
          case 'setActiveProfile':
            if (!id(request.id)) throw new TypeError('profileId is required')
            current.setActiveProfile(request.id!)
            break
          case 'sync':
            if (!current.syncClient) throw new Error('family vault sync client is not configured')
            await current.sync()
            syncState = { state: 'synced' }
            break
          default: throw new TypeError('unsupported operation')
        }
        return { ok: true, result, snapshot: snapshot(), recoveryCode, warning, retryPersistWrap }
      } catch (error) {
        if (request.op === 'sync' || request.op === 'persistWrap') {
          syncState = (error as { status?: number })?.status === 409 || /conflict/i.test(String(error))
            ? { state: 'conflict' }
            : { state: 'error' }
        }
        return { ok: false, error: publicVaultError(error) }
      }
    },
  }
}
