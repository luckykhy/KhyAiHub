import { useCallback, useEffect, useState } from 'react'
import { SkeletonCard } from '../ui/Skeleton'
import {
  budgetNotice, EMPTY_PROFILE_BUDGET, normalizeBudget,
  type FamilyBudget, type FamilyProfile, type FamilyVaultResult, type FamilyVaultSnapshot,
} from '../../../shared/familyVault'

interface FamilyVaultApi {
  familyVaultSnapshot: () => Promise<FamilyVaultResult>
  familyVaultCreate: (passphrase: string) => Promise<FamilyVaultResult>
  familyVaultUnlock: (passphrase: string) => Promise<FamilyVaultResult>
  familyVaultRecover: (recoveryCode: string) => Promise<FamilyVaultResult>
  familyVaultPersistWrap: () => Promise<FamilyVaultResult>
  familyVaultLock: () => Promise<FamilyVaultResult>
  familyVaultSaveProfile: (profile: FamilyProfile) => Promise<FamilyVaultResult>
  familyVaultSaveKey: (key: Record<string, unknown>) => Promise<FamilyVaultResult>
  familyVaultDeleteRecord: (kind: string, id: string) => Promise<FamilyVaultResult>
  familyVaultSetActiveProfile: (id: string) => Promise<FamilyVaultResult>
  familyVaultSync: () => Promise<FamilyVaultResult>
  setSetting: (key: string, value: unknown) => Promise<void>
}
const api = () => (window as unknown as { __KHYOS__?: FamilyVaultApi }).__KHYOS__
const inputClass = 'w-full rounded-lg border border-card-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-brand'
const buttonClass = 'rounded-lg border border-card-border px-3 py-2 text-sm text-foreground hover:bg-surface-hover disabled:opacity-50'
// text-brand-foreground 全仓无此令牌（Tailwind 4 不生成且不报错，文字退回继承色）；
// bg-brand 是品牌强调色，不是实心按钮底色 —— 暗色 #f0a868 上白字仅约 2:1。
// 实心主按钮统一走 primary / primary-foreground 配对（两套主题均 ≥4.5:1）。
const primaryClass = 'rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground hover:bg-primary-hover active:bg-primary-active disabled:bg-primary-disabled-bg disabled:text-primary-disabled-fg disabled:cursor-not-allowed'

function blankProfile(): FamilyProfile {
  return { profileId: '', displayName: '', provider: '', endpoint: '', defaultModel: '', timezone: 'UTC', budget: { ...EMPTY_PROFILE_BUDGET, daily: { ...EMPTY_PROFILE_BUDGET.daily } }, keyBindings: [] }
}

export function FamilyVaultPage() {
  const [snapshot, setSnapshot] = useState<FamilyVaultSnapshot | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [recoveryInput, setRecoveryInput] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const [warning, setWarning] = useState('')
  const [retryPersistWrap, setRetryPersistWrap] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<FamilyProfile | null>(null)
  const [keyId, setKeyId] = useState('')
  const [keySecret, setKeySecret] = useState('')
  const [keyLabel, setKeyLabel] = useState('')

  const apply = useCallback((result: FamilyVaultResult) => {
    if (result.ok && result.snapshot) setSnapshot(result.snapshot)
    if (!result.ok) setError(result.error)
    if (result.ok) {
      setWarning(result.warning || '')
      setRetryPersistWrap(Boolean(result.retryPersistWrap))
    }
    // Recovery codes are rendered once and never put in application state
    // stores, settings, logs, or clipboard automatically. A compensated
    // recover response remains successful so its new code is not lost.
    if (result.ok && result.recoveryCode) setRecoveryCode(result.recoveryCode)
    return result.ok
  }, [])
  const load = useCallback(async () => {
    try { apply(await api()!.familyVaultSnapshot()) } catch (err) { setError(`保险库读取失败：${String(err)}`) }
  }, [apply])
  useEffect(() => { void load() }, [load])

  const run = async (action: () => Promise<FamilyVaultResult>) => {
    if (!api()) { setError('preload 未注入家庭保险库接口，请重启应用'); return }
    setBusy(true); setError('')
    try { apply(await action()) } catch (err) { setError(`家庭保险库操作失败：${String(err)}`) }
    finally { setBusy(false); setPassphrase(''); setRecoveryInput(''); setKeySecret('') }
  }
  // snapshot 在首帧为 null（useEffect 尚未回填）。此处必须先做可选访问，
  // 提前解引用会在「家庭保险库」首次渲染时抛 TypeError 并被 ErrorBoundary 接管。
  const status = snapshot?.status
  const profiles = snapshot?.profiles || []

  const saveProfile = () => run(async () => {
    const profile = { ...editing!, budget: { ...editing!.budget, daily: normalizeBudget(editing?.budget.daily) } }
    return api()!.familyVaultSaveProfile(profile)
  })
  const saveKeyAndBind = () => run(async () => {
    if (!editing || !keyId.trim()) throw new Error('请填写密钥 ID')
    const saved = await api()!.familyVaultSaveKey({
      keyId: keyId.trim(), secret: keySecret, provider: editing.provider || '',
      label: keyLabel || keyId, endpoint: editing.endpoint,
    })
    if (!saved.ok) return saved
    const bindings = editing.keyBindings.filter((binding) => binding.keyId !== keyId.trim())
    bindings.push({ bindingId: `binding_${keyId.trim()}`, keyId: keyId.trim(), provider: editing.provider || '', priority: 0, enabled: true })
    setEditing({ ...editing, keyBindings: bindings })
    setKeyId(''); setKeyLabel(''); setKeySecret('')
    return api()!.familyVaultSaveProfile({ ...editing, keyBindings: bindings })
  })
  const activate = (profileId: string) => run(async () => {
    const result = await api()!.familyVaultSetActiveProfile(profileId)
    if (result.ok) await api()!.setSetting('familyProfileId', profileId)
    return result
  })
  const removeProfile = (profileId: string) => {
    // 删除 Profile 是永久操作（含绑定密钥），且删除当前激活项会清空激活状态；
    // 此前单击即执行，误触代价不可逆（2026-12-11 UI 审计）。
    const name = profiles.find((p) => p.profileId === profileId)?.displayName || profileId
    const extra = status?.activeProfileId === profileId ? '\n它是当前设备激活的 Profile，删除后会清空激活项。' : ''
    if (!window.confirm(`永久删除成员「${name}」及其绑定的密钥？${extra}`)) return
    return run(async () => {
      const result = await api()!.familyVaultDeleteRecord('profile', profileId)
      if (result.ok && status?.activeProfileId === profileId) {
        await api()!.familyVaultSetActiveProfile('')
        await api()!.setSetting('familyProfileId', '')
        return api()!.familyVaultSnapshot()
      }
      return result
    })
  }

  if (!snapshot || !status) {
    return (
      <div role="status" aria-live="polite" aria-busy="true" className="space-y-3 pt-4">
        <span className="sr-only">正在读取家庭保险库</span>
        <SkeletonCard />
        <SkeletonCard />
      </div>
    )
  }
  return (
    <div className="space-y-5 pt-4 text-sm text-foreground">
      {warning && (
        <div role="alert" className="space-y-3 rounded-xl border border-brand bg-brand-subtle px-4 py-3 text-foreground">
          <div>{warning}</div>
          {retryPersistWrap && <button className={primaryClass} disabled={busy} onClick={() => run(() => api()!.familyVaultPersistWrap())}>重试上传新 wrap</button>}
        </div>
      )}
      {error && <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-destructive">{error}</div>}
      {recoveryCode && (
        <div role="alert" className="space-y-3 rounded-xl border border-brand bg-brand-subtle p-4">
          <div className="font-medium">恢复码仅展示这一次，请离线保存到安全位置</div>
          <code className="block select-all break-all rounded-lg bg-background p-3 font-mono text-foreground">{recoveryCode}</code>
          <div className="flex flex-wrap gap-2">
            <button className={buttonClass} onClick={() => setRecoveryCode('')}>我已安全保存，关闭展示</button>
          </div>
        </div>
      )}

      <section className="rounded-xl border border-card-border bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-medium">本机 E2EE 保险库</h2>
            <p className="mt-1 text-foreground-muted">
              {!status.configured ? '尚未创建' : status.locked ? '已锁定' : '已解锁'} ·  revision {status.revision} · 待同步 {status.pendingRecords} 条
            </p>
          </div>
          {status.configured && !status.locked && <button className={buttonClass} disabled={busy} onClick={() => run(() => api()!.familyVaultLock())}>立即锁定</button>}
        </div>
        {!status.configured && (
          <div className="mt-4 flex flex-wrap items-end gap-2">
            <label className="min-w-56 flex-1 space-y-1">主口令<input type="password" autoComplete="new-password" className={inputClass} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} /></label>
            <button className={primaryClass} disabled={busy || !passphrase} onClick={() => run(() => api()!.familyVaultCreate(passphrase))}>创建保险库</button>
          </div>
        )}
        {status.configured && status.locked && (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap items-end gap-2">
              <label className="min-w-56 flex-1 space-y-1">主口令<input type="password" autoComplete="current-password" className={inputClass} value={passphrase} onChange={(e) => setPassphrase(e.target.value)} /></label>
              <button className={primaryClass} disabled={busy || !passphrase} onClick={() => run(() => api()!.familyVaultUnlock(passphrase))}>解锁</button>
            </div>
            <details className="rounded-lg border border-card-border p-3">
              <summary className="cursor-pointer">忘记口令：使用恢复码</summary>
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <label className="min-w-56 flex-1 space-y-1">恢复码<input type="password" autoComplete="off" className={inputClass} value={recoveryInput} onChange={(e) => setRecoveryInput(e.target.value)} /></label>
                <button className={buttonClass} disabled={busy || !recoveryInput} onClick={() => run(() => api()!.familyVaultRecover(recoveryInput))}>恢复并轮换恢复码</button>
              </div>
            </details>
          </div>
        )}
      </section>

      {status.configured && !status.locked && (
        <>
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-medium">家庭成员 Profile</h2>
              <button className={primaryClass} disabled={busy} onClick={() => { setEditing(blankProfile()); setError('') }}>添加成员</button>
            </div>
            {profiles.length === 0 && <p className="rounded-xl border border-card-border p-4 text-foreground-muted">还没有成员。添加 Profile 并绑定密钥后即可发送请求。</p>}
            {profiles.map((profile) => (
              <article key={profile.profileId} className="space-y-2 rounded-xl border border-card-border bg-surface p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div><span className="font-medium">{profile.displayName}</span> <span className="text-foreground-muted">{profile.profileId}</span></div>
                  <div className="flex flex-wrap gap-2">
                    {status.activeProfileId === profile.profileId && <span className="rounded-lg bg-brand-subtle px-2 py-1 text-xs text-brand">当前设备激活</span>}
                    <button className={buttonClass} disabled={busy || status.activeProfileId === profile.profileId} onClick={() => activate(profile.profileId)}>设为当前</button>
                    <button className={buttonClass} disabled={busy} onClick={() => setEditing(profile)}>编辑 / 预算</button>
                    <button className={buttonClass} disabled={busy} onClick={() => removeProfile(profile.profileId)}>删除</button>
                  </div>
                </div>
                <p className="text-foreground-muted">{profile.provider || '未设置供应商'} · {profile.defaultModel || '未设置模型'} · {profile.timezone}</p>
                <p className="text-xs text-foreground-muted">已绑定密钥：{profile.keyBindings.filter((b) => b.enabled).map((b) => b.keyId).join('、') || '无'}</p>
                <p className="text-xs text-foreground-muted">{budgetNotice(profile)}</p>
              </article>
            ))}
          </section>

          {editing && (
            <section className="space-y-4 rounded-xl border border-brand bg-brand-subtle p-4">
              <h2 className="font-medium">{profiles.some((p) => p.profileId === editing.profileId) ? '编辑' : '添加'} Profile</h2>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">Profile ID<input className={inputClass} value={editing.profileId} disabled={profiles.some((p) => p.profileId === editing.profileId)} onChange={(e) => setEditing({ ...editing, profileId: e.target.value })} /></label>
                <label className="space-y-1">显示名称<input className={inputClass} value={editing.displayName} onChange={(e) => setEditing({ ...editing, displayName: e.target.value })} /></label>
                <label className="space-y-1">供应商<input className={inputClass} value={editing.provider || ''} onChange={(e) => setEditing({ ...editing, provider: e.target.value })} /></label>
                <label className="space-y-1">默认模型<input className={inputClass} value={editing.defaultModel || ''} onChange={(e) => setEditing({ ...editing, defaultModel: e.target.value })} /></label>
                <label className="space-y-1">Endpoint<input className={inputClass} value={editing.endpoint || ''} onChange={(e) => setEditing({ ...editing, endpoint: e.target.value })} /></label>
                <label className="space-y-1">时区<input className={inputClass} value={editing.timezone} onChange={(e) => setEditing({ ...editing, timezone: e.target.value })} /></label>
              </div>
              <fieldset className="space-y-3">
                <legend className="font-medium">每日软预算（超限仅提醒，不阻断）</legend>
                <div className="grid gap-3 sm:grid-cols-3">
                  {([
                    ['costMicroUsd', '费用上限（micro USD）'], ['tokens', 'Token 上限'], ['requests', '请求次数上限'],
                  ] as Array<[keyof FamilyBudget, string]>).map(([field, label]) => (
                    <label key={field} className="space-y-1">{label}<input type="number" min={0} step={1} className={inputClass} value={editing.budget.daily[field]} onChange={(e) => setEditing({ ...editing, budget: { ...editing.budget, daily: normalizeBudget({ ...editing.budget.daily, [field]: Number(e.target.value) }) } })} /></label>
                  ))}
                </div>
                <p className="text-xs text-foreground-muted">{budgetNotice(editing)}</p>
              </fieldset>
              <div className="space-y-2">
                <h3 className="font-medium">绑定 Key</h3>
                {editing.keyBindings.map((binding, index) => (
                  <div key={binding.bindingId} className="flex flex-wrap items-center gap-2 text-xs">
                    <span>{binding.keyId} · 优先级 {binding.priority}</span>
                    <button className={buttonClass} onClick={() => setEditing({ ...editing, keyBindings: editing.keyBindings.map((b, i) => i === index ? { ...b, enabled: !b.enabled } : b) })}>{binding.enabled ? '停用' : '启用'}</button>
                    <button className={buttonClass} onClick={() => setEditing({ ...editing, keyBindings: editing.keyBindings.filter((_, i) => i !== index) })}>解绑</button>
                  </div>
                ))}
                <div className="grid gap-2 sm:grid-cols-3">
                  <input aria-label="新密钥 ID" placeholder="密钥 ID" className={inputClass} value={keyId} onChange={(e) => setKeyId(e.target.value)} />
                  <input aria-label="密钥标签" placeholder="标签（可选）" className={inputClass} value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} />
                  <input aria-label="密钥内容" type="password" autoComplete="new-password" placeholder="密钥内容（不落 renderer 存储）" className={inputClass} value={keySecret} onChange={(e) => setKeySecret(e.target.value)} />
                </div>
                <button className={buttonClass} disabled={busy || !keyId || !keySecret || !editing.provider} onClick={saveKeyAndBind}>安全保存 Key 并绑定</button>
              </div>
              <div className="flex gap-2">
                <button className={primaryClass} disabled={busy || !editing.profileId || !editing.displayName} onClick={saveProfile}>保存 Profile 与预算</button>
                <button className={buttonClass} onClick={() => setEditing(null)}>取消</button>
              </div>
            </section>
          )}

          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-card-border bg-surface p-4">
            <div>
              <h2 className="font-medium">云端同步</h2>
              <p className="mt-1 text-foreground-muted">
                {status.sync.state === 'unconfigured' && '未配置同步客户端：本期仅使用本机保险库，密钥不会上传。'}
                {status.sync.state === 'synced' && '已同步。云端仅保存密文。'}
                {status.sync.state === 'conflict' && '检测到版本冲突：请勿覆盖，合并修改后重试。'}
                {status.sync.state === 'error' && '同步失败：本机数据已保留，请稍后重试。'}
              </p>
            </div>
            <button className={buttonClass} disabled={busy || status.sync.state === 'unconfigured'} onClick={() => run(() => api()!.familyVaultSync())}>立即同步</button>
          </section>
        </>
      )}
    </div>
  )
}
