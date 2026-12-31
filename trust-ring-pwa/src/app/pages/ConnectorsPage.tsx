import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ChevronRight, ExternalLink, RotateCcw, ShieldCheck } from 'lucide-react'

import { MarkdownDoc } from '@/app/components/trust-ring/MarkdownDoc'
import {
  CONNECTOR_CATEGORIES,
  CONNECTORS,
  getConnector,
  READY_CONNECTOR_COUNT,
  type ConnectorInfo,
} from '@/app/connectors/catalog'
import {
  appendCollectionItems,
  browseOrientCatalog,
  catalogItems,
  collectionItems,
  connectorErrorMessage,
  firstCatalogCollection,
  loadOrientBooks,
  loadOrientBusinessLinks,
  readOrientSection,
  type OrientBook,
  type OrientBusinessLink,
  type OrientCollection,
  type OrientSection,
  type OrientSectionContent,
} from '@/app/connectors/platformInvoke'
import { usePageTitle } from '@/app/layout/PageTitle'
import { openClientExternalUrl } from '@/app/trust-ring/khyClientBridge'
import { getBridgeMode, initBridge, invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { EmptyState, ErrorState, SkeletonList } from '@/shared/ui/Feedback'
import { useToast } from '@/shared/ui/Toast'

type KnowledgeView = 'books' | 'catalog' | 'reader'

interface ReaderState {
  bookKey: string
  bookName: string
  section: OrientSection
  content: OrientSectionContent | null
  children: OrientSection[]
  loading: boolean
  error: string
}

function ConnectorIcon({ connector, className }: { connector: ConnectorInfo; className?: string }) {
  const Icon = connector.icon
  return (
    <span
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-md',
        connector.ready ? 'bg-primary-soft text-primary' : 'bg-surface-muted text-muted-foreground',
        className,
      )}
    >
      <Icon className="size-5" aria-hidden />
    </span>
  )
}

async function copyText(text: string): Promise<boolean> {
  try {
    await invokeNative('setClipboardData', { data: text })
    return true
  } catch {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
}

async function openExternalLink(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false
  if (await openClientExternalUrl(url)) return true
  let mode: string | undefined = getBridgeMode()
  if (!mode) {
    try {
      mode = await initBridge()
    } catch {
      mode = 'browser'
    }
  }
  if (mode === 'native') {
    try {
      await invokeNative('openUrl', { url })
      return true
    } catch {
      return false
    }
  }
  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  return opened !== null
}

function OrientKnowledgeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast } = useToast()
  const [view, setView] = useState<KnowledgeView>('books')
  const [books, setBooks] = useState<OrientBook[]>([])
  const [booksLoading, setBooksLoading] = useState(false)
  const [booksError, setBooksError] = useState('')
  const [booksRetryTick, setBooksRetryTick] = useState(0)
  const [activeBook, setActiveBook] = useState<OrientBook | null>(null)
  const [collection, setCollection] = useState<OrientCollection | null>(null)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [moreLoading, setMoreLoading] = useState(false)
  const [reader, setReader] = useState<ReaderState | null>(null)
  const [readerStack, setReaderStack] = useState<ReaderState[]>([])
  const [links, setLinks] = useState<OrientBusinessLink[]>([])
  const [linksLoading, setLinksLoading] = useState(false)
  const [linksError, setLinksError] = useState('')
  const [linksRequested, setLinksRequested] = useState(false)
  const [fallbackUrl, setFallbackUrl] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setView('books')
    setBooks([])
    setBooksError('')
    setBooksLoading(true)
    setActiveBook(null)
    setCollection(null)
    setCatalogError('')
    setReader(null)
    setReaderStack([])
    setLinks([])
    setLinksError('')
    setLinksRequested(false)
    setFallbackUrl('')
    loadOrientBooks()
      .then((result) => {
        if (cancelled) return
        setBooks(Array.isArray(result.books) ? result.books : [])
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setBooksError(connectorErrorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setBooksLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, booksRetryTick])

  const loadBookCatalog = async (book: OrientBook) => {
    setActiveBook(book)
    setView('catalog')
    setCatalogLoading(true)
    setCatalogError('')
    setCollection(null)
    setReader(null)
    setReaderStack([])
    setFallbackUrl('')
    try {
      const result = await browseOrientCatalog({ book_key: book.key })
      const first = firstCatalogCollection(result)
      setCollection(first)
      if (!first) setCatalogError('这本书暂时没有可展示的目录。')
    } catch (error) {
      setCatalogError(connectorErrorMessage(error))
    } finally {
      setCatalogLoading(false)
    }
  }

  const loadMoreCatalog = async () => {
    if (!activeBook || !collection || typeof collection.next_section_offset !== 'number') return
    setMoreLoading(true)
    try {
      const result = await browseOrientCatalog({
        book_key: activeBook.key,
        section_offset: collection.next_section_offset,
      })
      const next = firstCatalogCollection(result)
      if (!next) return
      setCollection((previous) => (previous ? appendCollectionItems(previous, next) : previous))
    } catch (error) {
      toast({ title: connectorErrorMessage(error) })
    } finally {
      setMoreLoading(false)
    }
  }

  const loadSection = async (book: OrientBook, section: OrientSection, pushCurrent: boolean) => {
    const previous = reader
    if (pushCurrent && previous) setReaderStack((stack) => [...stack, previous])
    const nextReader: ReaderState = {
      bookKey: book.key,
      bookName: book.name,
      section,
      content: null,
      children: [],
      loading: true,
      error: '',
    }
    setView('reader')
    setReader(nextReader)
    setFallbackUrl('')
    try {
      const [content, childCatalog] = await Promise.all([
        readOrientSection({ book_key: book.key, section: section.key, view: 'self', max_bytes: 16000 }),
        (section.childCount ?? 0) > 0
          ? browseOrientCatalog({ book_key: book.key, root: section.key }).catch(() => null)
          : Promise.resolve(null),
      ])
      const children = catalogItems(childCatalog)
      setReader((current) =>
        current && current.section.key === section.key
          ? { ...current, content, children, loading: false }
          : current,
      )
    } catch (error) {
      setReader((current) =>
        current && current.section.key === section.key
          ? { ...current, loading: false, error: connectorErrorMessage(error) }
          : current,
      )
    }
  }

  const requestBusinessLinks = async () => {
    setLinksRequested(true)
    setLinksLoading(true)
    setLinksError('')
    try {
      const result = await loadOrientBusinessLinks()
      setLinks((Array.isArray(result.links) ? result.links : []).filter((link) => link.enabled !== false))
    } catch (error) {
      setLinksError(connectorErrorMessage(error))
    } finally {
      setLinksLoading(false)
    }
  }

  const handleOpenLink = async (link: OrientBusinessLink) => {
    const opened = await openExternalLink(link.url)
    if (opened) {
      setFallbackUrl('')
      toast({ title: '已在浏览器打开' })
      return
    }
    setFallbackUrl(link.url)
    toast({ title: '无法直接打开，已显示完整链接，可复制后在浏览器打开' })
  }

  const handleCopyUrl = async (url: string) => {
    const ok = await copyText(url)
    toast({ title: ok ? '已复制链接' : '复制失败，请长按链接手动复制' })
  }

  const backToBooks = () => {
    setView('books')
    setActiveBook(null)
    setCollection(null)
    setCatalogError('')
    setReader(null)
    setReaderStack([])
    setFallbackUrl('')
  }

  const backToCatalog = () => {
    setView('catalog')
    setReader(null)
    setReaderStack([])
    setFallbackUrl('')
  }

  const backOneReader = () => {
    setReaderStack((stack) => {
      const previous = stack[stack.length - 1]
      if (!previous) return stack
      setReader(previous)
      return stack.slice(0, -1)
    })
    setFallbackUrl('')
  }

  const footer =
    view === 'books' ? (
      <Button variant="secondary" onClick={onClose}>
        关闭
      </Button>
    ) : view === 'catalog' ? (
      <>
        <Button variant="secondary" onClick={backToBooks}>
          返回书目
        </Button>
        <Button variant="ghost" onClick={onClose}>
          关闭
        </Button>
      </>
    ) : (
      <>
        <Button variant="secondary" onClick={readerStack.length > 0 ? backOneReader : backToCatalog}>
          返回
        </Button>
        <Button variant="ghost" onClick={onClose}>
          关闭
        </Button>
      </>
    )

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="东方证券期货知识库"
      description="数据来源：东方证券期货 · 首次打开时才读取"
      footer={footer}
      className="md:w-[min(94vw,640px)]"
    >
      {view === 'books' && (
        <div>
          {booksLoading && <SkeletonList rows={3} />}
          {!booksLoading && booksError && (
            <ErrorState message={booksError} onRetry={() => setBooksRetryTick((tick) => tick + 1)} />
          )}
          {!booksLoading && !booksError && books.length === 0 && (
            <EmptyState title="暂无可用内容" description="东方证券期货知识库目前没有返回书目。" />
          )}
          {!booksLoading && !booksError && books.length > 0 && (
            <div className="overflow-hidden rounded-md border border-border">
              {books.map((book) => (
                <button
                  key={book.key}
                  type="button"
                  className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                  onClick={() => void loadBookCatalog(book)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body font-medium">{book.name}</span>
                    {typeof book.sectionCount === 'number' && (
                      <span className="mt-0.5 block text-caption text-muted-foreground">{book.sectionCount} 节</span>
                    )}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              ))}
            </div>
          )}

          <section className="mt-4 rounded-md bg-surface-muted p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-body font-medium">业务办理入口</p>
                <p className="mt-0.5 text-caption text-muted-foreground">需要时再查看手续费、保证金、开户与智达 App 入口。</p>
              </div>
              {!linksRequested && (
                <Button variant="secondary" className="shrink-0 px-3" onClick={() => void requestBusinessLinks()}>
                  查看入口
                </Button>
              )}
            </div>
            {linksLoading && <SkeletonList rows={2} />}
            {!linksLoading && linksError && <ErrorState message={linksError} onRetry={() => void requestBusinessLinks()} />}
            {!linksLoading && !linksError && links.length > 0 && (
              <ul className="mt-3 space-y-2">
                {links.map((link) => (
                  <li key={link.id} className="rounded-md bg-surface p-3">
                    <button
                      type="button"
                      className="flex min-h-tap w-full items-center gap-2 text-left active:opacity-80"
                      onClick={() => void handleOpenLink(link)}
                    >
                      <ExternalLink className="size-4 shrink-0 text-primary" aria-hidden />
                      <span className="min-w-0 flex-1 text-body text-foreground">{link.label}</span>
                    </button>
                    {link.purpose && <p className="mt-0.5 text-caption text-muted-foreground">{link.purpose}</p>}
                    {fallbackUrl === link.url && (
                      <div className="mt-2 rounded-md bg-surface-muted p-2">
                        <p className="break-all text-caption text-muted-foreground">{link.url}</p>
                        <Button variant="ghost" className="mt-1 px-3" onClick={() => void handleCopyUrl(link.url)}>
                          复制链接
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {view === 'catalog' && activeBook && (
        <div>
          <div className="mb-3 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-body font-medium">{activeBook.name}</p>
              <p className="mt-0.5 text-caption text-muted-foreground">按原目录层级展示，点章节阅读原文。</p>
            </div>
            <Button variant="ghost" className="shrink-0 px-3" onClick={() => void loadBookCatalog(activeBook)}>
              <RotateCcw className="size-4" aria-hidden />
              刷新
            </Button>
          </div>
          {catalogLoading && <SkeletonList rows={5} />}
          {!catalogLoading && catalogError && (
            <ErrorState message={catalogError} onRetry={() => void loadBookCatalog(activeBook)} />
          )}
          {!catalogLoading && !catalogError && collection && collectionItems(collection).length === 0 && (
            <EmptyState title="暂无目录" description="这本书暂时没有可展示的章节。" />
          )}
          {!catalogLoading && !catalogError && collection && collectionItems(collection).length > 0 && (
            <div className="overflow-hidden rounded-md border border-border">
              {collectionItems(collection).map((section) => (
                <button
                  key={section.key}
                  type="button"
                  className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                  onClick={() => void loadSection(activeBook, section, false)}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body text-foreground">{section.title}</span>
                    {(section.childCount ?? 0) > 0 && (
                      <span className="mt-0.5 block text-caption text-muted-foreground">含下级章节 · 继续展开</span>
                    )}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              ))}
            </div>
          )}
          {collection && typeof collection.next_section_offset === 'number' && (
            <Button
              variant="secondary"
              block
              className="mt-3"
              loading={moreLoading}
              onClick={() => void loadMoreCatalog()}
            >
              加载更多章节
            </Button>
          )}
        </div>
      )}

      {view === 'reader' && reader && (
        <div>
          <p className="text-caption text-muted-foreground">
            {reader.bookName} / {reader.section.title}
          </p>
          {reader.loading && (
            <div className="mt-3">
              <SkeletonList rows={4} />
            </div>
          )}
          {!reader.loading && reader.error && (
            <ErrorState
              message={reader.error}
              onRetry={() => void loadSection({ key: reader.bookKey, name: reader.bookName }, reader.section, false)}
            />
          )}
          {!reader.loading && !reader.error && reader.content && (
            <div className="mt-2">
              <MarkdownDoc markdown={reader.content.markdown || '此章节没有正文内容，请查看下级章节。'} />
              {reader.content.oversized && (
                <p className="rounded-md bg-surface-muted p-3 text-caption text-muted-foreground">
                  当前章节篇幅较长，正文未全部展示，请打开相关下级章节继续阅读。
                </p>
              )}
              {reader.children.length > 0 && (
                <section className="mt-4">
                  <p className="pb-1 text-caption font-medium text-muted-foreground">下级章节</p>
                  <div className="overflow-hidden rounded-md border border-border">
                    {reader.children.map((child) => (
                      <button
                        key={child.key}
                        type="button"
                        className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                        onClick={() =>
                          void loadSection({ key: reader.bookKey, name: reader.bookName }, child, true)
                        }
                      >
                        <span className="min-w-0 flex-1 text-body text-foreground">{child.title}</span>
                        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                      </button>
                    ))}
                  </div>
                </section>
              )}
              <p className="mt-4 text-caption text-muted-foreground">数据来源：东方证券期货</p>
            </div>
          )}
        </div>
      )}
    </Dialog>
  )
}

export function ConnectorsPage() {
  usePageTitle('能力中心')
  const [searchParams, setSearchParams] = useSearchParams()
  const [activeConnector, setActiveConnector] = useState<ConnectorInfo | null>(null)
  const [knowledgeOpen, setKnowledgeOpen] = useState(false)

  useEffect(() => {
    const connectorId = searchParams.get('connector')
    if (!connectorId) return
    const found = getConnector(connectorId)
    if (found) setActiveConnector(found)
    setSearchParams({}, { replace: true })
  }, [searchParams, setSearchParams])

  const activeCategory = activeConnector
    ? CONNECTOR_CATEGORIES.find((category) => category.id === activeConnector.categoryId)
    : null

  return (
    <div className="page space-y-4">
      <section className="rounded-xl border border-primary/30 bg-primary-soft p-4">
        <div className="flex items-center gap-2 text-primary">
          <ShieldCheck className="size-4" aria-hidden />
          <span className="text-caption font-medium">按需连接</span>
        </div>
        <p className="mt-1 text-title font-semibold text-foreground">所有能力都不会提前连接</p>
        <p className="mt-1 text-caption text-muted-foreground">
          启动时不会请求授权，也不会读取任何数据。点开某个能力后，才在首次使用时发起连接。
        </p>
        <p className="mt-2 text-caption text-muted-foreground">
          已接通 {READY_CONNECTOR_COUNT} 项 · 共 {CONNECTORS.length} 项能力 · 其余保持未连接
        </p>
      </section>

      {CONNECTOR_CATEGORIES.map((category) => {
        const items = CONNECTORS.filter((connector) => connector.categoryId === category.id)
        if (items.length === 0) return null
        return (
          <section key={category.id}>
            <div className="flex items-baseline justify-between gap-2 px-1 pb-1.5 pt-1">
              <h2 className="text-caption font-medium text-muted-foreground">{category.title}</h2>
              <span className="text-caption text-muted-foreground">{category.hint}</span>
            </div>
            <div className="overflow-hidden rounded-md bg-surface">
              {items.map((connector) => (
                <button
                  key={connector.id}
                  type="button"
                  className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                  onClick={() => setActiveConnector(connector)}
                >
                  <ConnectorIcon connector={connector} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-body font-medium text-foreground">
                        {connector.name}
                      </span>
                      <Badge tone={connector.ready ? 'primary' : 'neutral'}>{connector.statusLabel}</Badge>
                    </span>
                    <span className="mt-0.5 block truncate text-caption text-muted-foreground">
                      {connector.tagline}
                    </span>
                    <span className="mt-0.5 block text-caption text-muted-foreground">{connector.accessLabel}</span>
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              ))}
            </div>
          </section>
        )
      })}

      <Dialog
        open={!!activeConnector}
        onClose={() => setActiveConnector(null)}
        title={activeConnector?.name}
        description={activeCategory ? `${activeCategory.title} · ${activeConnector?.accessLabel}` : undefined}
        footer={
          activeConnector?.ready ? (
            <Button
              onClick={() => {
                setActiveConnector(null)
                setKnowledgeOpen(true)
              }}
            >
              打开知识库
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => setActiveConnector(null)}>
              关闭
            </Button>
          )
        }
      >
        {activeConnector && (
          <div className="space-y-3">
            <p className="text-body font-medium text-foreground">{activeConnector.tagline}</p>
            <p className="text-body text-muted-foreground">{activeConnector.description}</p>
            <div className="rounded-md bg-surface-muted p-3">
              <div className="flex items-center gap-2">
                <Badge tone={activeConnector.ready ? 'primary' : 'neutral'}>{activeConnector.statusLabel}</Badge>
                <span className="text-caption text-muted-foreground">{activeConnector.accessLabel}</span>
              </div>
              <p className="mt-2 text-caption text-muted-foreground">{activeConnector.usage}</p>
            </div>
            <div>
              <p className="pb-1.5 text-caption font-medium text-muted-foreground">支持的能力</p>
              <div className="flex flex-wrap gap-2">
                {activeConnector.capabilities.map((capability) => (
                  <span
                    key={capability}
                    className="rounded-full bg-surface-muted px-2.5 py-1 text-caption text-foreground"
                  >
                    {capability}
                  </span>
                ))}
              </div>
            </div>
            {!activeConnector.ready && (
              <p className="rounded-md border border-border px-3 py-2 text-caption text-muted-foreground">
                当前保持未连接，不会在启动或后台发起任何请求。真正使用这项能力时，再从这里发起首次连接。
              </p>
            )}
          </div>
        )}
      </Dialog>

      <OrientKnowledgeDialog open={knowledgeOpen} onClose={() => setKnowledgeOpen(false)} />
    </div>
  )
}
