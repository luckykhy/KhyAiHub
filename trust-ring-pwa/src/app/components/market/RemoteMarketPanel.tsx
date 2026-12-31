import { useEffect, useMemo, useState } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  Download,
  KeyRound,
  Link2,
  RefreshCw,
  Search,
  Server,
  Trash2,
  UserRound,
} from 'lucide-react'

import {
  clearRemoteAccessToken,
  connectRemoteBackend,
  installRemoteEntry,
  loadRemoteConnection,
  loadRemoteMarket,
  loginRemote,
  remoteEntryCompatLabel,
  remoteEntryHaystack,
  remoteEntryInstallMode,
  remoteEntryMeta,
  remoteEntryName,
  remoteEntryWhat,
  remoteSourceStatusLabel,
  uninstallRemoteEntry,
  type RemoteConnection,
  type RemoteEco,
  type RemoteMarketPayload,
} from '@/app/khy-os/remoteMarket'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { SkeletonList } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

type Stage = 'address' | 'login' | 'loading' | 'ready' | 'error'

interface ActiveEntry {
  eco: string
  ecoTitle: string
  entry: Record<string, unknown>
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '操作失败，请稍后重试。'
}

export function RemoteMarketPanel() {
  const tr = useTrustRing()
  const { toast } = useToast()
  const [connection, setConnection] = useState<RemoteConnection>(() => loadRemoteConnection())
  const [stage, setStage] = useState<Stage>('loading')
  const [payload, setPayload] = useState<RemoteMarketPayload | null>(null)
  const [address, setAddress] = useState(() => {
    const saved = loadRemoteConnection().baseUrl
    return saved || tr.khyHost?.baseUrl || 'http://127.0.0.1:13000'
  })
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [authError, setAuthError] = useState('')
  const [query, setQuery] = useState('')
  const [ecoFilter, setEcoFilter] = useState('all')
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [active, setActive] = useState<ActiveEntry | null>(null)
  const [entryBusy, setEntryBusy] = useState(false)
  const [entryError, setEntryError] = useState('')

  async function load(force = false) {
    setStage('loading')
    setError('')
    try {
      const next = await loadRemoteMarket(force)
      setPayload(next)
      setStage('ready')
    } catch (caught) {
      const status = (caught as { status?: number } | null)?.status
      if (status === 401) {
        clearRemoteAccessToken()
        setConnection(loadRemoteConnection())
        setStage('login')
        setAuthError(errorText(caught))
        return
      }
      setError(errorText(caught))
      setStage('error')
    }
  }

  useEffect(() => {
    const saved = loadRemoteConnection()
    setConnection(saved)
    if (!saved.baseUrl) {
      setStage('address')
      return
    }
    if (!saved.accessToken) {
      setStage('login')
      return
    }
    void load(false)
    // 只在进入电脑连接模式时引导一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const connect = async () => {
    setBusy(true)
    setError('')
    try {
      const next = await connectRemoteBackend(address)
      setConnection(next)
      setAddress(next.baseUrl)
      if (next.accessToken) await load(true)
      else setStage('login')
    } catch (caught) {
      setError(errorText(caught))
      setStage('address')
    } finally {
      setBusy(false)
    }
  }

  const login = async () => {
    if (!username.trim() || !password) {
      setAuthError('登录信息不完整：请填写用户名和密码后重试。')
      return
    }
    setBusy(true)
    setAuthError('')
    try {
      const next = await loginRemote(connection.baseUrl, username.trim(), password)
      setConnection(next)
      setUsername('')
      setPassword('')
      await load(true)
    } catch (caught) {
      setAuthError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const allEntries = useMemo(() => {
    if (!payload) return []
    return payload.ecosystems.flatMap((eco: RemoteEco) =>
      eco.entries.map((entry) => ({ eco: eco.eco, ecoTitle: eco.title, entry })),
    )
  }, [payload])

  const filteredEntries = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return allEntries.filter((item) => {
      if (ecoFilter !== 'all' && item.eco !== ecoFilter) return false
      if (!keyword) return true
      return `${remoteEntryName(item.entry)} ${item.ecoTitle} ${remoteEntryHaystack(item.entry)}`
        .toLowerCase()
        .includes(keyword)
    })
  }, [allEntries, ecoFilter, query])

  const runEntryAction = async (kind: 'install' | 'uninstall') => {
    if (!active) return
    setEntryBusy(true)
    setEntryError('')
    try {
      const result =
        kind === 'install'
          ? await installRemoteEntry(active.entry)
          : await uninstallRemoteEntry(active.entry)
      if (result.ok) {
        toast({ title: result.message || '后端已完成操作。' })
        setActive(null)
        await load(true)
      } else {
        setEntryError(result.message || '后端未完成这次操作，请稍后重试。')
      }
    } catch (caught) {
      setEntryError(errorText(caught))
    } finally {
      setEntryBusy(false)
    }
  }

  if (stage === 'loading') {
    return (
      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-caption text-muted-foreground">正在读取电脑上的 khy-os 市场编目…</p>
        <div className="mt-3">
          <SkeletonList rows={5} />
        </div>
      </section>
    )
  }

  if (stage === 'address') {
    return (
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Server className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-title font-semibold text-foreground">连接电脑上的 khy-os 后端</p>
            <p className="mt-1 text-caption text-muted-foreground">
              市场数据从电脑上的 khy-os 后端读取，与终端和桌面端是同一份编目；安装与卸载也走后端台账。
            </p>
          </div>
        </div>
        <div className="mt-3 space-y-3">
          <Input
            label="khy-os 后端地址"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            placeholder="http://192.168.1.10:13000"
            hint="填写 khy-os 后端地址（默认端口 13000），不是 /admin/ 管理页地址。"
            autoCapitalize="none"
            autoCorrect="off"
            inputMode="url"
            error={error || undefined}
          />
          <div className="flex flex-wrap gap-2">
            <Button loading={busy} onClick={() => void connect()}>
              <Link2 className="size-4" aria-hidden />
              连接并读取
            </Button>
            {loadRemoteConnection().baseUrl && (
              <Button variant="ghost" onClick={() => setAddress(loadRemoteConnection().baseUrl)}>
                恢复上次地址
              </Button>
            )}
          </div>
        </div>
      </section>
    )
  }

  if (stage === 'login') {
    return (
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <KeyRound className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-title font-semibold text-foreground">登录 khy-os</p>
            <p className="mt-1 break-all text-caption text-muted-foreground">
              已连接 {connection.baseUrl || address}。生态市场接口需要 khy-os 账号登录，令牌只保存在本机。
            </p>
          </div>
        </div>
        <div className="mt-3 space-y-3">
          <Input
            label="用户名"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder="khy-os 账号用户名"
            autoCapitalize="none"
            autoCorrect="off"
          />
          <Input
            label="密码"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="khy-os 账号密码"
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key === 'Enter') void login()
            }}
          />
          {authError && <p className="rounded-md bg-danger/10 px-3 py-2 text-caption text-danger">{authError}</p>}
          <div className="flex flex-wrap gap-2">
            <Button loading={busy} onClick={() => void login()}>
              <KeyRound className="size-4" aria-hidden />
              登录并读取市场
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setAuthError('')
                setStage('address')
              }}
            >
              <ArrowLeft className="size-4" aria-hidden />
              改用其它后端地址
            </Button>
          </div>
        </div>
      </section>
    )
  }

  if (stage === 'error' || !payload) {
    return (
      <section className="rounded-lg border border-warning/30 bg-warning/10 p-4">
        <p className="text-body font-medium text-foreground">读取市场失败</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-caption text-muted-foreground">{error}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button loading={busy} onClick={() => void load(true)}>
            <RefreshCw className="size-4" aria-hidden />
            重试
          </Button>
          <Button variant="secondary" onClick={() => setStage('address')}>
            改用其它后端地址
          </Button>
          <Button variant="ghost" onClick={() => setStage('login')}>
            切换账号
          </Button>
        </div>
      </section>
    )
  }

  const installMode = active ? remoteEntryInstallMode(active.entry) : null
  const activeInstalled = active?.entry.installed === true

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-body font-medium text-foreground">khy-os 生态编目</p>
              <Badge tone="primary">电脑连接</Badge>
              {connection.userLabel && <Badge tone="neutral">{connection.userLabel}</Badge>}
            </div>
            <p className="mt-1 break-all text-caption text-muted-foreground">{connection.baseUrl}</p>
          </div>
          <Button variant="secondary" className="shrink-0 whitespace-nowrap" loading={busy} onClick={() => void load(true)}>
            <RefreshCw className="size-4" aria-hidden />
            刷新
          </Button>
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{payload.totals.entries}</p>
            <p className="text-caption text-muted-foreground">条目</p>
          </div>
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{payload.totals.installed}</p>
            <p className="text-caption text-muted-foreground">已安装</p>
          </div>
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{payload.totals.ecosystems}</p>
            <p className="text-caption text-muted-foreground">生态</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => setSourcesOpen(true)}>
            <Server className="size-4" aria-hidden />
            来源状态 · {payload.sources.length}
          </Button>
          <Button variant="ghost" onClick={() => setStage('login')}>
            <UserRound className="size-4" aria-hidden />
            切换账号
          </Button>
          <Button variant="ghost" onClick={() => setStage('address')}>
            改用其它地址
          </Button>
        </div>
        {payload.refreshError && (
          <p className="mt-2 rounded-md bg-warning/10 px-3 py-2 text-caption text-warning">{payload.refreshError}</p>
        )}
        {payload.degraded && (
          <p className="mt-2 rounded-md bg-warning/10 px-3 py-2 text-caption text-warning">{payload.degraded}</p>
        )}
        {payload.warnings.length > 0 && (
          <ul className="mt-2 space-y-1">
            {payload.warnings.map((warning) => (
              <li key={warning} className="text-caption text-muted-foreground">· {warning}</li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2 rounded-md border border-input bg-surface px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索条目名、用途、作者或说明"
            className="min-h-tap min-w-0 flex-1 bg-transparent text-body text-surface-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </div>
        <div className="mt-3 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <button
            type="button"
            onClick={() => setEcoFilter('all')}
            className={cn(
              'min-h-8 shrink-0 rounded-full border px-3 text-caption',
              ecoFilter === 'all' ? 'border-primary bg-primary/15 font-medium text-primary' : 'border-border bg-surface-muted text-muted-foreground',
            )}
          >
            全部生态 · {allEntries.length}
          </button>
          {payload.ecosystems.map((eco) => (
            <button
              key={eco.eco}
              type="button"
              onClick={() => setEcoFilter(eco.eco)}
              className={cn(
                'min-h-8 shrink-0 rounded-full border px-3 text-caption',
                ecoFilter === eco.eco
                  ? 'border-primary bg-primary/15 font-medium text-primary'
                  : 'border-border bg-surface-muted text-muted-foreground',
              )}
            >
              {eco.title} · {eco.entries.length}
            </button>
          ))}
        </div>
      </section>

      {filteredEntries.length === 0 ? (
        <section className="rounded-lg border border-border bg-surface p-4">
          <p className="text-caption text-muted-foreground">
            {query ? `没有匹配「${query}」的条目，换个关键词试试。` : '后端当前没有可展示的市场条目。'}
          </p>
        </section>
      ) : (
        <div className="space-y-2">
          {filteredEntries.map((item) => {
            const installed = item.entry.installed === true
            const what = remoteEntryWhat(item.entry)
            const meta = remoteEntryMeta(item.entry)
            return (
              <button
                key={`${item.eco}:${String(item.entry.marketId ?? item.entry.name ?? '')}`}
                type="button"
                className="w-full rounded-lg border border-border bg-surface p-3.5 text-left active:bg-accent"
                onClick={() => {
                  setEntryError('')
                  setActive(item)
                }}
              >
                <div className="flex items-start gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                    <Server className="size-5" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
                        {remoteEntryName(item.entry)}
                      </span>
                      <Badge tone={installed ? 'success' : 'primary'}>
                        {installed ? '已安装' : remoteEntryCompatLabel(item.entry)}
                      </Badge>
                    </div>
                    <p className="mt-0.5 truncate text-caption text-muted-foreground">
                      {item.ecoTitle}
                      {meta.length > 0 ? ` · ${meta.join(' · ')}` : ''}
                    </p>
                    {what && <p className="mt-1 line-clamp-2 text-caption text-muted-foreground">{what}</p>}
                  </div>
                  <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
                </div>
              </button>
            )
          })}
        </div>
      )}

      <Dialog
        open={!!active}
        onClose={() => setActive(null)}
        title={active ? remoteEntryName(active.entry) : undefined}
        description={active ? `${active.ecoTitle} · ${remoteEntryCompatLabel(active.entry)}` : undefined}
        footer={
          active ? (
            <>
              <Button variant="secondary" onClick={() => setActive(null)}>
                关闭
              </Button>
              {activeInstalled ? (
                <Button variant="danger-ghost" loading={entryBusy} onClick={() => void runEntryAction('uninstall')}>
                  <Trash2 className="size-4" aria-hidden />
                  卸载
                </Button>
              ) : (
                <Button disabled={!installMode} loading={entryBusy} onClick={() => void runEntryAction('install')}>
                  <Download className="size-4" aria-hidden />
                  {installMode ? '安装到后端' : '当前环境不支持安装'}
                </Button>
              )}
            </>
          ) : null
        }
      >
        {active && (
          <div className="space-y-3">
            <p className="text-body text-muted-foreground">{remoteEntryWhat(active.entry) || '暂无描述'}</p>
            {entryError && <p className="rounded-md bg-danger/10 px-3 py-2 text-caption text-danger">{entryError}</p>}
            <dl className="space-y-2 rounded-md bg-surface-muted p-3 text-caption">
              {[
                ['生态', active.ecoTitle],
                ['作者', String(active.entry.author ?? '')],
                ['分类', String(active.entry.categoryLabel ?? '')],
                ['许可', String(active.entry.license ?? '')],
                ['兼容性', remoteEntryCompatLabel(active.entry)],
                ['安装方式', installMode ?? '仅浏览'],
                ['接入命令', String(active.entry.khyCommand ?? '')],
                ['上游地址', String(active.entry.upstreamUrl ?? '')],
              ]
                .filter(([, value]) => value)
                .map(([label, value]) => (
                  <div key={label} className="flex items-start justify-between gap-3">
                    <dt className="shrink-0 text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 break-all text-right text-foreground">{value}</dd>
                  </div>
                ))}
            </dl>
            <p className="text-caption text-muted-foreground">
              {activeInstalled
                ? '该条目由后端台账记录为已安装，卸载会删除后端上的产物。'
                : installMode
                  ? '安装与卸载由电脑上的 khy-os 后端执行，并与终端、桌面端共享同一份台账。'
                  : '该条目当前仅支持浏览，或由上游覆盖，无法在这里安装。'}
            </p>
          </div>
        )}
      </Dialog>

      <Dialog open={sourcesOpen} onClose={() => setSourcesOpen(false)} title="来源状态">
        <div className="space-y-2">
          {payload.sources.length === 0 ? (
            <p className="text-caption text-muted-foreground">后端没有返回来源状态。</p>
          ) : (
            payload.sources.map((source) => (
              <div key={source.id || source.title} className="rounded-md border border-border bg-surface-muted p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 truncate text-body font-medium text-foreground">{source.title || source.id}</p>
                  <Badge tone={source.status === 'error' ? 'warning' : source.status === 'ok' ? 'success' : 'neutral'}>
                    {remoteSourceStatusLabel(source)}
                  </Badge>
                </div>
                <p className="mt-1 text-caption text-muted-foreground">
                  {source.eco || '未指定生态'} · 条目 {source.entries}
                  {source.blocked > 0 ? ` · 受限 ${source.blocked}` : ''}
                </p>
                {source.message && <p className="mt-1 break-words text-caption text-muted-foreground">{source.message}</p>}
              </div>
            ))
          )}
        </div>
      </Dialog>
    </div>
  )
}
