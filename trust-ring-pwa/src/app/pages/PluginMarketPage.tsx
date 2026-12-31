import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ChevronRight,
  Download,
  Link2,
  Package,
  Plug,
  Puzzle,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react'

import {
  addCustomSource,
  fetchMarketCatalog,
  installMarketEntry,
  listMarketSources,
  loadInstalledMarket,
  MARKET_CHANGED_EVENT,
  removeCustomSource,
  uninstallMarketEntry,
  type MarketEntry,
  type MarketKind,
  type MarketSource,
  type MarketSourceResult,
} from '@/app/khy-os/market'
import { RemoteMarketPanel } from '@/app/components/market/RemoteMarketPanel'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { EmptyState, SkeletonList } from '@/shared/ui/Feedback'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const KIND_LABELS: Record<MarketKind, string> = { skill: '技能', mcp: 'MCP 配置', plugin: '插件' }
const SOURCE_PLACEHOLDER = ['https://example.com/your-source', 'json'].join('.')
const FILTERS: Array<{ id: 'all' | MarketKind; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'skill', label: '技能' },
  { id: 'mcp', label: 'MCP' },
  { id: 'plugin', label: '插件' },
]

function kindIcon(kind: MarketKind) {
  if (kind === 'skill') return Sparkles
  if (kind === 'mcp') return Plug
  return Puzzle
}

export function PluginMarketPage() {
  usePageTitle('插件市场')
  const navigate = useNavigate()
  const { toast } = useToast()
  const [results, setResults] = useState<MarketSourceResult[]>([])
  const [sources, setSources] = useState<MarketSource[]>(() => listMarketSources())
  const [installed, setInstalled] = useState(() => loadInstalledMarket())
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | MarketKind>('all')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [activeEntry, setActiveEntry] = useState<MarketEntry | null>(null)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [sourceTitle, setSourceTitle] = useState('')
  const [sourceUrl, setSourceUrl] = useState('')
  const [sourceToken, setSourceToken] = useState('')
  const [sourceError, setSourceError] = useState('')
  const [pendingSource, setPendingSource] = useState<{ url: string; title: string; token: string } | null>(null)
  const [mode, setMode] = useState<'direct' | 'remote'>('direct')

  const installedIds = useMemo(() => new Set(installed.map((item) => item.id)), [installed])

  const refresh = async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true)
    else setLoading(true)
    try {
      const next = await fetchMarketCatalog()
      setResults(next)
      setSources(listMarketSources())
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  useEffect(() => {
    void refresh()
    const onChanged = () => setInstalled(loadInstalledMarket())
    window.addEventListener(MARKET_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(MARKET_CHANGED_EVENT, onChanged)
  }, [])

  const allEntries = useMemo(() => results.flatMap((result) => result.entries), [results])
  const failedSources = useMemo(() => results.filter((result) => result.error), [results])

  const filteredEntries = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return allEntries.filter((entry) => {
      if (kindFilter !== 'all' && entry.kind !== kindFilter) return false
      if (sourceFilter !== 'all' && entry.sourceId !== sourceFilter) return false
      if (!keyword) return true
      return `${entry.title} ${entry.description} ${entry.sourceTitle} ${entry.capabilities.join(' ')}`
        .toLowerCase()
        .includes(keyword)
    })
  }, [allEntries, kindFilter, query, sourceFilter])

  const install = (entry: MarketEntry) => {
    installMarketEntry(entry)
    setInstalled(loadInstalledMarket())
    toast({
      title: entry.kind === 'skill' ? `已安装「${entry.title}」，可在能力页使用` : `已安装「${entry.title}」`,
    })
  }

  const uninstall = (entry: MarketEntry) => {
    uninstallMarketEntry(entry.id)
    setInstalled(loadInstalledMarket())
    toast({ title: `已卸载「${entry.title}」` })
  }

  const requestAddSource = () => {
    const url = sourceUrl.trim()
    if (!url) {
      setSourceError('请填写自定义插件源 JSON 地址')
      return
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      setSourceError('插件源地址格式有误')
      return
    }
    if (parsed.protocol !== 'https:' || !parsed.pathname.endsWith('.json')) {
      setSourceError('自定义插件源必须是 HTTPS，并指向 .json 清单')
      return
    }
    setSourceError('')
    setPendingSource({ url, title: sourceTitle.trim(), token: sourceToken.trim() })
  }

  const confirmAddSource = () => {
    if (!pendingSource) return
    const result = addCustomSource(pendingSource.url, pendingSource.title, pendingSource.token)
    if (!result.ok) {
      setSourceError(result.message)
      setPendingSource(null)
      return
    }
    setPendingSource(null)
    setSourceTitle('')
    setSourceUrl('')
    setSourceToken('')
    setSourceError('')
    setSources(listMarketSources())
    toast({ title: '已添加插件源，正在刷新市场' })
    void refresh(true)
  }

  const removeSource = (source: MarketSource) => {
    removeCustomSource(source.id)
    setSources(listMarketSources())
    if (sourceFilter === source.id) setSourceFilter('all')
    toast({ title: `已移除来源「${source.title}」` })
    void refresh(true)
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Package className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">插件市场</p>
              <Badge tone="primary">{mode === 'direct' ? '手机直连' : '电脑连接'}</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              {mode === 'direct'
                ? '读取内置公开来源与自定义 HTTPS 插件源：可安装技能与 MCP 配置；插件条目按兼容性显示。安装只影响本机。'
                : '市场数据从电脑上的 khy-os 后端读取，与终端和桌面端是同一份编目；安装与卸载也走同一份后端台账。'}
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {mode === 'direct' && (
            <>
              <Button variant="secondary" loading={refreshing} onClick={() => void refresh(true)}>
                <RefreshCw className="size-4" aria-hidden />
                刷新
              </Button>
              <Button variant="secondary" onClick={() => setSourcesOpen(true)}>
                <Settings2 className="size-4" aria-hidden />
                管理插件源
              </Button>
            </>
          )}
          <Button variant="ghost" onClick={() => navigate('/abilities')}>
            返回能力
          </Button>
        </div>
        <div className="mt-3">
          <div className="flex rounded-full border border-border bg-surface-muted p-0.5" role="tablist" aria-label="市场连接方式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'direct'}
              onClick={() => setMode('direct')}
              className={cn(
                'min-h-9 flex-1 rounded-full px-3 text-caption transition-colors',
                mode === 'direct' ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'text-muted-foreground',
              )}
            >
              手机直连
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'remote'}
              onClick={() => setMode('remote')}
              className={cn(
                'min-h-9 flex-1 rounded-full px-3 text-caption transition-colors',
                mode === 'remote' ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'text-muted-foreground',
              )}
            >
              电脑连接
            </button>
          </div>
          <p className="mt-1.5 text-caption text-muted-foreground">
            {mode === 'direct' ? '手机直连 · 无需电脑' : 'khy-os 生态编目 · 电脑连接'}
          </p>
        </div>
      </section>

      {mode === 'remote' ? (
        <RemoteMarketPanel />
      ) : (
        <>
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2 rounded-md border border-input bg-surface px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索插件名、用途、作者或能力"
            className="min-h-tap min-w-0 flex-1 bg-transparent text-body text-surface-foreground placeholder:text-muted-foreground focus:outline-none"
          />
        </div>
        <div className="mt-3 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          <button
            type="button"
            onClick={() => setSourceFilter('all')}
            className={cn(
              'min-h-8 shrink-0 rounded-full border px-3 text-caption',
              sourceFilter === 'all' ? 'border-primary bg-primary/15 font-medium text-primary' : 'border-border bg-surface-muted text-muted-foreground',
            )}
          >
            全部来源 · {allEntries.length}
          </button>
          {sources.map((source) => {
            const count = results.find((item) => item.source.id === source.id)?.entries.length ?? 0
            return (
              <button
                key={source.id}
                type="button"
                onClick={() => setSourceFilter(source.id)}
                className={cn(
                  'min-h-8 shrink-0 rounded-full border px-3 text-caption',
                  sourceFilter === source.id
                    ? 'border-primary bg-primary/15 font-medium text-primary'
                    : 'border-border bg-surface-muted text-muted-foreground',
                )}
              >
                {source.title} · {count}
              </button>
            )
          })}
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          {FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setKindFilter(item.id)}
              className={cn(
                'min-h-8 rounded-full px-3 text-caption',
                kindFilter === item.id ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'bg-surface-muted text-muted-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2">
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{allEntries.length}</p>
            <p className="text-caption text-muted-foreground">条目</p>
          </div>
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{installed.length}</p>
            <p className="text-caption text-muted-foreground">已安装</p>
          </div>
          <div className="rounded-md bg-surface-muted p-2.5 text-center">
            <p className="text-title font-semibold text-foreground">{sources.length}</p>
            <p className="text-caption text-muted-foreground">来源</p>
          </div>
        </div>
      </section>

      {failedSources.length > 0 && (
        <section className="rounded-lg border border-warning/30 bg-warning/10 p-3">
          <p className="text-caption font-medium text-warning">部分来源未读取成功</p>
          <ul className="mt-1 space-y-1">
            {failedSources.map((result) => (
              <li key={result.source.id} className="text-caption text-muted-foreground">
                {result.source.title}：{result.error}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-caption text-muted-foreground">修复：点上方「刷新」重试，或在「管理插件源」检查自定义地址；本机精选技能不受影响。</p>
        </section>
      )}

      {loading ? (
        <SkeletonList rows={4} />
      ) : filteredEntries.length === 0 ? (
        <EmptyState
          icon={Puzzle}
          title={query ? `没有匹配「${query}」的条目` : '暂无可用条目'}
          description={query ? '换个关键词，或清空搜索看全部。' : '可刷新重试，或在「管理插件源」添加自定义 HTTPS JSON 清单。'}
          action={
            <Button variant="secondary" onClick={() => void refresh(true)}>
              重新读取
            </Button>
          }
        />
      ) : (
        <div className="space-y-2">
          {filteredEntries.map((entry) => {
            const Icon = kindIcon(entry.kind)
            const isInstalled = installedIds.has(entry.id)
            return (
              <button
                key={`${entry.sourceId}:${entry.id}`}
                type="button"
                className="w-full rounded-lg border border-border bg-surface p-3.5 text-left active:bg-accent"
                onClick={() => setActiveEntry(entry)}
              >
                <div className="flex items-start gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">{entry.title}</span>
                      <Badge tone={isInstalled ? 'success' : entry.supported ? 'primary' : 'neutral'}>
                        {isInstalled ? '已安装' : entry.supported ? '可安装' : '仅浏览'}
                      </Badge>
                    </div>
                    <p className="mt-0.5 truncate text-caption text-muted-foreground">
                      {entry.sourceTitle} · {KIND_LABELS[entry.kind]}
                      {entry.version ? ` · v${entry.version}` : ''}
                    </p>
                    {entry.description && (
                      <p className="mt-1 line-clamp-2 text-caption text-muted-foreground">{entry.description}</p>
                    )}
                  </div>
                  <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground" aria-hidden />
                </div>
              </button>
            )
          })}
        </div>
      )}

        </>
      )}

      <Dialog
        open={!!activeEntry}
        onClose={() => setActiveEntry(null)}
        title={activeEntry?.title}
        description={activeEntry ? `${activeEntry.sourceTitle} · ${KIND_LABELS[activeEntry.kind]}${activeEntry.version ? ` · v${activeEntry.version}` : ''}` : undefined}
        footer={
          activeEntry ? (
            installedIds.has(activeEntry.id) ? (
              <>
                {activeEntry.kind === 'skill' && (
                  <Button
                    onClick={() => {
                      const prompt = activeEntry.prompt ?? `请使用技能「${activeEntry.title}」：`
                      setActiveEntry(null)
                      navigate(`/chat?draft=${encodeURIComponent(prompt)}`)
                    }}
                  >
                    去聊天使用
                  </Button>
                )}
                <Button
                  variant="danger-ghost"
                  onClick={() => {
                    uninstall(activeEntry)
                    setActiveEntry(null)
                  }}
                >
                  <Trash2 className="size-4" aria-hidden />
                  卸载
                </Button>
              </>
            ) : (
              <>
                <Button variant="secondary" onClick={() => setActiveEntry(null)}>
                  关闭
                </Button>
                <Button disabled={!activeEntry.supported} onClick={() => install(activeEntry)}>
                  <Download className="size-4" aria-hidden />
                  {activeEntry.supported ? '安装到本机' : '当前环境不支持'}
                </Button>
              </>
            )
          ) : null
        }
      >
        {activeEntry && (
          <div className="space-y-3">
            <p className="text-body text-muted-foreground">{activeEntry.description || '暂无描述'}</p>
            {!activeEntry.supported && activeEntry.unsupportedReason && (
              <p className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-caption text-warning">
                {activeEntry.unsupportedReason}
              </p>
            )}
            {activeEntry.capabilities.length > 0 && (
              <div>
                <p className="pb-1.5 text-caption font-medium text-muted-foreground">插件能力</p>
                <div className="flex flex-wrap gap-2">
                  {activeEntry.capabilities.map((capability) => (
                    <span key={capability} className="rounded-full bg-surface-muted px-2.5 py-1 text-caption text-foreground">
                      {capability}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {Boolean(activeEntry.config?.url) && (
              <div>
                <p className="pb-1 text-caption font-medium text-muted-foreground">远程 MCP 配置</p>
                <p className="break-all rounded-md bg-surface-muted p-3 font-mono text-caption text-foreground">
                  {String(activeEntry.config?.type ?? 'http')} · {String(activeEntry.config?.url ?? '')}
                </p>
              </div>
            )}
            {activeEntry.upstreamUrl && (
              <div>
                <p className="pb-1 text-caption font-medium text-muted-foreground">上游地址</p>
                <p className="break-all rounded-md bg-surface-muted p-3 font-mono text-caption text-muted-foreground">
                  {activeEntry.upstreamUrl}
                </p>
              </div>
            )}
            <p className="text-caption text-muted-foreground">
              {activeEntry.kind === 'skill'
                ? '安装后可在「能力」页找到，并在聊天中预填对应任务。'
                : activeEntry.kind === 'mcp'
                  ? '安装会保存远程 MCP 配置；实际连接还需要对应的 MCP 客户端或连接器通道。'
                  : '该条目仅作为插件记录展示，当前 Web 环境不执行 QuickJS/VS Code 插件代码。'}
            </p>
          </div>
        )}
      </Dialog>

      <Dialog open={sourcesOpen} onClose={() => setSourcesOpen(false)} title="插件源">
        <div className="space-y-4">
          <p className="text-caption text-muted-foreground">
            手机直连模式无需电脑。内置来源固定走 HTTPS；自定义来源需显式信任，令牌只保存在本机，不写进插件包。
          </p>
          <div className="space-y-2">
            {sources.map((source) => (
              <div key={source.id} className="rounded-md border border-border bg-surface-muted p-3">
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                    <Link2 className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-body font-medium text-foreground">{source.title}</p>
                      <Badge tone={source.builtin ? 'primary' : 'neutral'}>{source.builtin ? '内置' : '自定义'}</Badge>
                      {source.browseOnly && <Badge>仅浏览</Badge>}
                    </div>
                    {source.baseUrls.map((url) => (
                      <p key={url} className="mt-0.5 break-all text-caption text-muted-foreground">{url}</p>
                    ))}
                    {source.note && <p className="mt-1 text-caption text-muted-foreground">{source.note}</p>}
                  </div>
                  {!source.builtin && (
                    <button
                      type="button"
                      aria-label={`移除来源 ${source.title}`}
                      onClick={() => removeSource(source)}
                      className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                    >
                      <Trash2 className="size-4" aria-hidden />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-md border border-border p-3">
            <p className="text-body font-medium text-foreground">添加自定义源</p>
            <div className="mt-3 space-y-2.5">
              <Input
                label="显示名称（可选）"
                value={sourceTitle}
                onChange={(event) => setSourceTitle(event.target.value)}
                placeholder="例如 团队插件源"
              />
              <Input
                label="HTTPS JSON 清单地址"
                value={sourceUrl}
                onChange={(event) => setSourceUrl(event.target.value)}
                placeholder={SOURCE_PLACEHOLDER}
                autoCapitalize="none"
                autoCorrect="off"
              />
              <Input
                label="访问令牌（可选）"
                type="password"
                value={sourceToken}
                onChange={(event) => setSourceToken(event.target.value)}
                placeholder="仅保存在本机，不写进插件包"
                autoCapitalize="none"
                autoCorrect="off"
              />
              {sourceError && <p className="text-caption text-danger">{sourceError}</p>}
              <Button variant="secondary" onClick={requestAddSource}>
                <ShieldCheck className="size-4" aria-hidden />
                添加并信任
              </Button>
            </div>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={!!pendingSource}
        onClose={() => setPendingSource(null)}
        title="信任这个插件源？"
        description="该源可以提供技能与 MCP 配置；安装前会校验来源，但自定义源的内容由维护者负责。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPendingSource(null)}>
              取消
            </Button>
            <Button onClick={confirmAddSource}>信任并添加</Button>
          </>
        }
      >
        <p className="break-all rounded-md bg-surface-muted p-3 font-mono text-caption text-foreground">
          {pendingSource?.url}
        </p>
      </Dialog>
    </div>
  )
}
