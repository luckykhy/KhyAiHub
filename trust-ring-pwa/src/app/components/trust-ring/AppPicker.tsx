import { useState } from 'react'
import { LayoutGrid, Play, Plus, RefreshCw, ScanSearch, Trash2 } from 'lucide-react'

import {
  appKey,
  createManualApp,
  detectInstalledApps,
  mergeApps,
  type AppEntry,
} from '@/app/trust-ring/apps'
import { KHY_HOST_ID } from '@/app/trust-ring/khyHost'
import { launchClientApp } from '@/app/trust-ring/khyClientBridge'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { cn } from '@/shared/lib/cn'
import { Button } from '@/shared/ui/Button'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface AppPickerProps {
  selectedId?: string | null
  onSelect?: (app: AppEntry) => void
  peerId?: string
  peerName?: string
}

export function AppPicker({ selectedId, onSelect, peerId, peerName }: AppPickerProps) {
  const { toast } = useToast()
  const tr = useTrustRing()
  const apps = tr.localApps
  const khyClient = tr.inKhyClient
  const [detecting, setDetecting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [detectHint, setDetectHint] = useState('')
  const [nameDraft, setNameDraft] = useState('')
  const [targetDraft, setTargetDraft] = useState('')

  const persist = (next: AppEntry[]) => {
    tr.saveLocalApps(next)
  }

  const handleDetect = async () => {
    setDetecting(true)
    setDetectHint('')
    try {
      const result = await detectInstalledApps()
      const merged = mergeApps(apps, result.apps)
      const added = merged.length - apps.length
      if (added > 0) persist(merged)
      if (added > 0) {
        toast({
          title: result.clientSupported
            ? `已从 Khy 客户端识别 ${added} 个已安装应用`
            : `已识别 ${added} 个本机应用`,
        })
      } else if (result.clientSupported) {
        toast({ title: '已同步 Khy 客户端应用列表，没有新增应用' })
      } else if (!result.browserSupported && !result.hostSupported) {
        setDetectHint('当前环境不提供已安装应用枚举：可粘贴应用商店链接或填写包名添加，识别结果仅在真机壳内包含宿主应用。')
        toast({ title: '当前环境无法读取已安装应用，请用链接或包名添加' })
      } else {
        toast({ title: '没有发现新的应用，可用链接或包名添加' })
      }
    } catch {
      toast({ title: '识别本机应用失败，请重试' })
    } finally {
      setDetecting(false)
    }
  }

  const handleAdd = () => {
    const target = targetDraft.trim()
    if (!target) {
      toast({ title: '请填写应用包名或链接' })
      return
    }
    const created = createManualApp({ name: nameDraft, target })
    if (!created) {
      toast({ title: '无法识别，请填写包名或 http(s) 应用链接' })
      return
    }
    const key = appKey(created)
    if (apps.some((item) => appKey(item) === key)) {
      toast({ title: '这个应用已在列表中' })
      return
    }
    persist([created, ...apps])
    setNameDraft('')
    setTargetDraft('')
    toast({ title: `已添加「${created.name}」` })
  }

  const handleRemove = (app: AppEntry) => {
    persist(apps.filter((item) => item.id !== app.id))
  }

  const handleOpen = async (app: AppEntry) => {
    if (!app.packageName) return
    const ok = await launchClientApp(app.packageName)
    toast({ title: ok ? `已打开「${app.name}」` : `未能打开「${app.name}」，可能未安装` })
  }

  const peerApps = peerId ? (tr.peerApps[peerId] ?? []) : []
  const isKhyHost = peerId === KHY_HOST_ID

  const handleSyncPeer = async () => {
    if (!peerId) return
    setSyncing(true)
    try {
      await tr.requestPeerApps(peerId)
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <Button variant="secondary" loading={detecting} onClick={() => void handleDetect()}>
          <ScanSearch className="size-4" aria-hidden />
          识别本机应用
        </Button>
        <span className="text-caption text-muted-foreground">{apps.length} 个应用</span>
      </div>
      {detectHint && (
        <p role="status" className="mt-2 text-caption text-muted-foreground">
          {detectHint}
        </p>
      )}

      {apps.length === 0 ? (
        <p className="mt-2 rounded-md border border-dashed border-border px-4 py-2 text-center text-caption text-muted-foreground">
          还没有应用。点「识别本机应用」，或在下方粘贴应用链接 / 包名添加。
        </p>
      ) : (
        <ul className="mt-2 max-h-[176px] space-y-2 overflow-y-auto">
          {apps.map((app) => {
            const selected = selectedId === app.id
            return (
              <li key={app.id}>
                <div
                  className={cn(
                    'flex items-center gap-2 rounded-md border px-3 py-2',
                    selected ? 'border-primary bg-primary-soft' : 'border-border bg-surface',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onSelect?.(app)}
                    aria-pressed={onSelect ? selected : undefined}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-80"
                  >
                    <LayoutGrid className="size-5 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body font-medium">{app.name}</span>
                      <span className="block truncate text-caption text-muted-foreground">
                        {app.packageName || app.link || '已关联应用'}
                      </span>
                    </span>
                    {onSelect && selected && <span className="shrink-0 text-caption text-primary">已选</span>}
                  </button>
                  {khyClient && app.packageName && (
                    <button
                      type="button"
                      aria-label={`打开 ${app.name}`}
                      onClick={() => void handleOpen(app)}
                      className="flex size-10 shrink-0 items-center justify-center rounded-md text-primary active:bg-accent"
                    >
                      <Play className="size-4" aria-hidden />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`删除 ${app.name}`}
                    onClick={() => handleRemove(app)}
                    className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <div className="mt-2 space-y-2 rounded-md bg-surface-muted p-3">
        <Input
          label="应用名称（选填）"
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
          placeholder="例如：微信"
          maxLength={32}
        />
        <Input
          label="包名或应用链接"
          value={targetDraft}
          onChange={(event) => setTargetDraft(event.target.value)}
          placeholder="com.tencent.mm 或应用商店链接"
          hint="支持 Google Play、App Store、华为应用市场链接"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <Button variant="secondary" block onClick={handleAdd}>
          <Plus className="size-4" aria-hidden />
          添加到本机应用
        </Button>
      </div>

      {peerId && (
        <div className="mt-4 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-body font-medium">{peerName || '对方设备'} 的应用</p>
              <p className="truncate text-caption text-muted-foreground">
                {isKhyHost
                  ? tr.khyAppsState.detail
                  : peerApps.length > 0
                    ? `对方主动同步了 ${peerApps.length} 个应用`
                    : '等待对方同步，或点右侧主动拉取'}
              </p>
            </div>
            <Button
              variant="secondary"
              className="shrink-0 px-3"
              loading={syncing}
              onClick={() => void handleSyncPeer()}
            >
              <RefreshCw className="size-4" aria-hidden />
              同步
            </Button>
          </div>
          {peerApps.length === 0 ? (
            <p className="mt-2 rounded-md border border-dashed border-border px-4 py-2 text-center text-caption text-muted-foreground">
              {isKhyHost && tr.khyAppsState.status === 'unsupported'
                ? 'Khy-OS 暂未暴露 GET/POST /api/apps 接口；按接入说明配置后会自动双向同步。'
                : '对方还没有同步应用清单。'}
            </p>
          ) : (
            <ul className="mt-2 max-h-[160px] space-y-2 overflow-y-auto">
              {peerApps.map((app) => (
                <li key={app.id}>
                  <div className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2">
                    <LayoutGrid className="size-5 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body font-medium">{app.name}</span>
                      <span className="block truncate text-caption text-muted-foreground">
                        {app.packageName || app.link || '已关联应用'}
                      </span>
                    </span>
                    <Button
                      variant="secondary"
                      className="shrink-0 px-3"
                      onClick={() => tr.pullPeerApp(peerId, app)}
                    >
                      拉到本机
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
