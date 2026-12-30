// Secret-free family vault IPC contracts. Only create/recover may return a
// one-time recovery code; provider secrets are write-only through this bridge.
export interface FamilyBudget {
  costMicroUsd: number
  tokens: number
  requests: number
}
export interface FamilyProfile {
  profileId: string
  displayName: string
  provider?: string
  endpoint?: string
  defaultModel?: string
  timezone: string
  budget: { daily: FamilyBudget; warnRatio?: number }
  keyBindings: Array<{ bindingId: string; keyId: string; provider?: string; priority: number; enabled: boolean }>
}
export interface FamilyVaultStatus {
  configured: boolean
  locked: boolean
  familyId: string
  revision: number
  activeProfileId: string
  profileCount: number
  deviceId: string
  pendingRecords: number
  sync: { state: 'unconfigured' | 'idle' | 'synced' | 'conflict' | 'error'; message?: string }
}
export interface FamilyVaultSnapshot {
  status: FamilyVaultStatus
  profiles: FamilyProfile[]
}
export type FamilyVaultResult =
  | { ok: true; snapshot?: FamilyVaultSnapshot; recoveryCode?: string; warning?: string; retryPersistWrap?: boolean }
  | { ok: false; error: string }

export const EMPTY_BUDGET: FamilyBudget = { costMicroUsd: 0, tokens: 0, requests: 0 }
export const EMPTY_PROFILE_BUDGET = { daily: { ...EMPTY_BUDGET }, warnRatio: 0.8 }

export function normalizeBudget(input: Partial<FamilyBudget> | null | undefined): FamilyBudget {
  const number = (value: unknown): number => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0
  }
  return {
    costMicroUsd: number(input?.costMicroUsd),
    tokens: number(input?.tokens),
    requests: number(input?.requests),
  }
}

// Budgets are advisory in this release: validation must never block a profile
// save or an AI request. These limits are not authorization/policy gates.
export function budgetNotice(profile: FamilyProfile): string {
  const limits = normalizeBudget(profile.budget?.daily)
  if (!limits.costMicroUsd && !limits.tokens && !limits.requests) return '未设置预算上限（不限制用量）'
  return `预算提醒（仅警告，不阻断请求）：每日 $${(limits.costMicroUsd / 1_000_000).toFixed(2)} / ${limits.tokens.toLocaleString()} tokens / ${limits.requests.toLocaleString()} 次`
}

export function publicVaultError(error: unknown): string {
  const message = String((error as { message?: string })?.message || error || '')
  if (/locked/i.test(message)) return '家庭保险库已锁定，请先解锁'
  if (/already exists/i.test(message)) return '本机已有家庭保险库，请解锁而不是重复创建'
  if (/not configured/i.test(message)) return '尚未配置云端同步，本机保险库仍可正常使用'
  if (/unknown family profile/i.test(message)) return '找不到该家庭成员，请刷新后重试'
  if (/no usable key/i.test(message)) return '该家庭成员没有可用的已绑定密钥'
  if (/required|invalid|passphrase|recovery/i.test(message)) return '输入无效，请检查必填项、口令或恢复码'
  if ((error as { status?: number })?.status === 409 || /conflict/i.test(message)) return '云端版本冲突：请刷新并合并修改后重试'
  return '家庭保险库操作失败，请确认本机数据目录可写后重试'
}
