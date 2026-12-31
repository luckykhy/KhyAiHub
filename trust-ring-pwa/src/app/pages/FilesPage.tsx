import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Bookmark,
  BookmarkCheck,
  ChevronUp,
  File,
  FileArchive,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  Menu,
  MoreVertical,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react'

import { invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { formatBytes, formatDateTime } from '@/shared/lib/format'
import { storage } from '@/shared/lib/storage'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { EmptyState } from '@/shared/ui/Feedback'
import { FIELD_BASE } from '@/shared/ui/fieldStyles'
import { Input, Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface VfsNode {
  id: string
  parentId: string | null
  name: string
  kind: 'folder' | 'file'
  mime?: string
  size: number
  text?: string
  url?: string
  updatedAt: number
}

const FILES_STORAGE_KEY = 'khy-os.files.v1'
const BOOKMARK_STORAGE_KEY = 'khy-os.files.bookmarks.v1'
const ROOT_NAME = '/khy-os'
const MAX_IMPORT_BYTES = 8 * 1024 * 1024

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function openBlobDb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') {
      resolve(null)
      return
    }
    try {
      const request = indexedDB.open('khy-os-files', 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function saveBlobData(id: string, data: string): Promise<boolean> {
  const db = await openBlobDb()
  if (!db) return false
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').put(data, id)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

async function readBlobData(id: string): Promise<string | null> {
  const db = await openBlobDb()
  if (!db) return null
  return await new Promise((resolve) => {
    try {
      const request = db.transaction('blobs', 'readonly').objectStore('blobs').get(id)
      request.onsuccess = () => resolve(typeof request.result === 'string' ? request.result : null)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function deleteBlobData(id: string): Promise<void> {
  const db = await openBlobDb()
  if (!db) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction('blobs', 'readwrite')
      tx.objectStore('blobs').delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

function isTextMime(mime: string, name: string): boolean {
  if (mime.startsWith('text/')) return true
  return /\.(txt|md|json|js|ts|tsx|css|html|xml|yml|yaml|csv|log)$/i.test(name)
}

function nodeIcon(node: VfsNode) {
  if (node.kind === 'folder') return Folder
  if ((node.mime ?? '').startsWith('image/')) return ImageIcon
  if ((node.mime ?? '').startsWith('text/') || /\.(md|txt|json)$/i.test(node.name)) return FileText
  if (/\.(zip|rar|7z|tar|gz)$/i.test(node.name)) return FileArchive
  if (/\.(js|ts|tsx|css|html|py|java|kt|sh)$/i.test(node.name)) return FileCode
  return File
}

function folderPath(nodes: VfsNode[], folderId: string | null): string {
  const parts: string[] = []
  let cursor = folderId
  let guard = 0
  while (cursor && guard < 64) {
    const node = nodes.find((item) => item.id === cursor)
    if (!node) break
    parts.unshift(node.name)
    cursor = node.parentId
    guard += 1
  }
  return parts.length > 0 ? `${ROOT_NAME}/${parts.join('/')}` : ROOT_NAME
}

function collectSubtree(nodes: VfsNode[], rootId: string): VfsNode[] {
  const result: VfsNode[] = []
  const queue = [rootId]
  while (queue.length > 0) {
    const currentId = queue.shift()
    if (!currentId) continue
    const node = nodes.find((item) => item.id === currentId)
    if (!node) continue
    result.push(node)
    if (node.kind === 'folder') {
      for (const child of nodes.filter((item) => item.parentId === node.id)) queue.push(child.id)
    }
  }
  return result
}

export function FilesPage() {
  const navigate = useNavigate()
  const { toast } = useToast()
  const [nodes, setNodes] = useState<VfsNode[]>(() => storage.get<VfsNode[]>(FILES_STORAGE_KEY, []))
  const [bookmarks, setBookmarks] = useState<string[]>(() => storage.get<string[]>(BOOKMARK_STORAGE_KEY, []))
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [folderDialog, setFolderDialog] = useState(false)
  const [textDialog, setTextDialog] = useState(false)
  const [renameNode, setRenameNode] = useState<VfsNode | null>(null)
  const [actionNode, setActionNode] = useState<VfsNode | null>(null)
  const [deleteNode, setDeleteNode] = useState<VfsNode | null>(null)
  const [previewNode, setPreviewNode] = useState<VfsNode | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [textDraft, setTextDraft] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    storage.set(FILES_STORAGE_KEY, nodes)
  }, [nodes])

  useEffect(() => {
    storage.set(BOOKMARK_STORAGE_KEY, bookmarks)
  }, [bookmarks])

  const currentFolder = currentId ? nodes.find((node) => node.id === currentId) ?? null : null
  const path = folderPath(nodes, currentId)
  const bookmarked = currentId ? bookmarks.includes(currentId) : false

  const items = useMemo(() => {
    const folderId = currentId
    const list = nodes.filter((node) => node.parentId === folderId)
    const keyword = query.trim().toLowerCase()
    const filtered = keyword ? list.filter((node) => node.name.toLowerCase().includes(keyword)) : list
    return filtered.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
      return left.name.localeCompare(right.name, 'zh-CN')
    })
  }, [currentId, nodes, query])

  const totalSize = useMemo(
    () => nodes.reduce((sum, node) => sum + (node.kind === 'file' ? node.size : 0), 0),
    [nodes],
  )

  const openFolder = (node: VfsNode | null) => {
    setQuery('')
    setSearchOpen(false)
    setCurrentId(node ? node.id : null)
  }

  const goUp = () => {
    if (!currentFolder) return
    setQuery('')
    setCurrentId(currentFolder.parentId)
  }

  const importFiles = async () => {
    setBusy(true)
    try {
      const result = await invokeNative('chooseMessageFile', { count: 1, type: 'all' })
      const files = result.tempFiles ?? []
      if (files.length === 0) return
      const created: VfsNode[] = []
      for (const file of files) {
        if (file.size > MAX_IMPORT_BYTES) {
          toast({ title: `「${file.name}」超过 8 MB，未导入` })
          continue
        }
        let text: string | null = null
        let dataUrl: string | null = null
        let mime = file.type === 'image' ? 'image/*' : file.type === 'video' ? 'video/*' : 'application/octet-stream'
        try {
          const response = await fetch(file.path)
          if (response.ok) {
            mime = response.headers.get('content-type') || mime
            if (isTextMime(mime, file.name)) {
              text = await response.text()
            } else {
              const blob = await response.blob()
              dataUrl = await new Promise<string | null>((resolve) => {
                try {
                  const reader = new FileReader()
                  reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
                  reader.onerror = () => resolve(null)
                  reader.readAsDataURL(blob)
                } catch {
                  resolve(null)
                }
              })
            }
          }
        } catch {
          // 虚拟媒体地址取不到字节时保留地址用于预览 / 下载
        }
        const id = newId('file')
        if (dataUrl) await saveBlobData(id, dataUrl)
        created.push({
          id,
          parentId: currentId,
          name: file.name,
          kind: 'file',
          mime,
          size: file.size,
          ...(text !== null ? { text } : {}),
          ...(!text && !dataUrl ? { url: file.path } : {}),
          updatedAt: Date.now(),
        })
      }
      if (created.length > 0) {
        setNodes((current) => [...current, ...created])
        toast({ title: `已导入 ${created.length} 个文件` })
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持选择文件' })
      else if (code === 'denied') toast({ title: '需要文件访问权限后才能导入' })
      else toast({ title: '导入文件失败，请稍后重试' })
    } finally {
      setBusy(false)
    }
  }

  const createFolder = () => {
    const name = nameDraft.trim()
    if (!name) return
    if (name.includes('/')) {
      toast({ title: '目录名不能包含斜杠' })
      return
    }
    const now = Date.now()
    setNodes((current) => [
      ...current,
      { id: newId('dir'), parentId: currentId, name, kind: 'folder', size: 0, updatedAt: now },
    ])
    setFolderDialog(false)
    setNameDraft('')
    toast({ title: '已新建目录' })
  }

  const createTextFile = () => {
    const name = nameDraft.trim()
    if (!name) return
    if (name.includes('/')) {
      toast({ title: '文件名不能包含斜杠' })
      return
    }
    const content = textDraft
    setNodes((current) => [
      ...current,
      {
        id: newId('file'),
        parentId: currentId,
        name: name.endsWith('.txt') || name.endsWith('.md') ? name : `${name}.txt`,
        kind: 'file',
        mime: 'text/plain',
        size: new Blob([content]).size,
        text: content,
        updatedAt: Date.now(),
      },
    ])
    setTextDialog(false)
    setNameDraft('')
    setTextDraft('')
    toast({ title: '已新建文本文件' })
  }

  const saveRename = () => {
    if (!renameNode) return
    const name = nameDraft.trim()
    if (!name) return
    setNodes((current) =>
      current.map((node) => (node.id === renameNode.id ? { ...node, name, updatedAt: Date.now() } : node)),
    )
    setRenameNode(null)
    setNameDraft('')
    toast({ title: '已重命名' })
  }

  const confirmDelete = async () => {
    if (!deleteNode) return
    const removed = collectSubtree(nodes, deleteNode.id)
    for (const node of removed) {
      if (node.kind === 'file' && node.text === undefined) await deleteBlobData(node.id)
    }
    const removedIds = new Set(removed.map((node) => node.id))
    setNodes((current) => current.filter((node) => !removedIds.has(node.id)))
    setBookmarks((current) => current.filter((id) => !removedIds.has(id)))
    if (currentId && removedIds.has(currentId)) setCurrentId(null)
    if (actionNode && removedIds.has(actionNode.id)) setActionNode(null)
    if (previewNode && removedIds.has(previewNode.id)) {
      setPreviewNode(null)
      setPreviewUrl(null)
    }
    setDeleteNode(null)
    toast({ title: `已删除 ${removed.length} 项` })
  }

  const openFile = async (node: VfsNode) => {
    setPreviewNode(node)
    setPreviewUrl(null)
    if (node.text !== undefined) return
    if (node.url) {
      setPreviewUrl(node.url)
      return
    }
    const dataUrl = await readBlobData(node.id)
    if (dataUrl) setPreviewUrl(dataUrl)
  }

  const copyText = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast({ title: '已复制内容，可进入信任环流转' })
    } catch {
      toast({ title: '复制失败，请长按文本手动复制' })
    }
  }

  const openCreate = (kind: 'folder' | 'text' | 'import') => {
    setMenuOpen(false)
    if (kind === 'folder') {
      setNameDraft('')
      setFolderDialog(true)
    } else if (kind === 'text') {
      setNameDraft('')
      setTextDraft('')
      setTextDialog(true)
    } else {
      void importFiles()
    }
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/85 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="位置与菜单"
            onClick={() => setMenuOpen(true)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Menu className="size-5" aria-hidden />
          </button>
          <h1 className="min-w-0 flex-1 truncate text-title font-semibold text-foreground">文件</h1>
          <button
            type="button"
            aria-label="搜索"
            onClick={() => setSearchOpen((value) => !value)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Search className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={bookmarked ? '取消书签' : '添加书签'}
            disabled={!currentId}
            onClick={() =>
              setBookmarks((current) =>
                currentId
                  ? current.includes(currentId)
                    ? current.filter((id) => id !== currentId)
                    : [...current, currentId]
                  : current,
              )
            }
            className={cn(
              'flex size-10 shrink-0 items-center justify-center rounded-md disabled:opacity-40',
              bookmarked ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            {bookmarked ? <BookmarkCheck className="size-5" aria-hidden /> : <Bookmark className="size-5" aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="新建"
            onClick={() => openCreate('folder')}
            className="flex h-10 shrink-0 items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-3 text-caption font-medium text-primary active:bg-primary/20"
          >
            <Plus className="size-4" aria-hidden />
            新建
          </button>
        </div>

        <div className="mt-2 flex items-center gap-2 rounded-lg border border-border bg-surface-muted px-2 py-1.5">
          <button
            type="button"
            aria-label="上一级"
            disabled={!currentFolder}
            onClick={goUp}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground disabled:opacity-30"
          >
            <ChevronUp className="size-4" aria-hidden />
          </button>
          <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">{path}</span>
          <button
            type="button"
            aria-label="刷新"
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
            onClick={() => {
              setNodes(storage.get<VfsNode[]>(FILES_STORAGE_KEY, []))
              setBookmarks(storage.get<string[]>(BOOKMARK_STORAGE_KEY, []))
              toast({ title: '目录已刷新' })
            }}
          >
            <RefreshCw className="size-4" aria-hidden />
          </button>
        </div>

        {searchOpen && (
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="在当前目录搜索"
            className={cn(FIELD_BASE, 'mt-2 min-h-tap')}
          />
        )}
      </header>

      <div className="flex-1">
        {items.length === 0 ? (
          <EmptyState
            icon={query ? Search : FolderOpen}
            title={query ? '没有找到匹配的文件' : '当前目录为空'}
            description={query ? '换个关键词试试。' : '导入文件、新建文本或创建目录，文件会保存在本机工作区。'}
            action={
              !query ? (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button onClick={() => void importFiles()} loading={busy}>
                    <Upload className="size-4" aria-hidden />
                    导入文件
                  </Button>
                  <Button variant="secondary" onClick={() => openCreate('text')}>
                    <FileText className="size-4" aria-hidden />
                    新建文本
                  </Button>
                </div>
              ) : undefined
            }
          />
        ) : (
          <ul>
            {items.map((node) => {
              const Icon = nodeIcon(node)
              return (
                <li key={node.id} className="list-row min-h-tap py-3">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-3 text-left active:opacity-80"
                    onClick={() => {
                      if (node.kind === 'folder') openFolder(node)
                      else void openFile(node)
                    }}
                  >
                    <span
                      className={cn(
                        'flex size-10 shrink-0 items-center justify-center rounded-xl',
                        node.kind === 'folder' ? 'bg-primary/15 text-primary' : 'bg-surface-muted text-muted-foreground',
                      )}
                    >
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body font-medium text-foreground">{node.name}</span>
                      <span className="mt-0.5 block text-caption text-muted-foreground">
                        {node.kind === 'folder' ? '目录' : formatBytes(node.size)} · {formatDateTime(new Date(node.updatedAt).toISOString())}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`${node.name} 更多操作`}
                    onClick={() => setActionNode(node)}
                    className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                  >
                    <MoreVertical className="size-4" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2 text-caption text-muted-foreground">
        <span>共 {items.length} 项</span>
        <span>本地已用 {formatBytes(totalSize)}</span>
      </div>

      <Dialog open={menuOpen} onClose={() => setMenuOpen(false)} title="文件位置与操作">
        <div className="space-y-3">
          <div className="overflow-hidden rounded-md border border-border">
            {[
              { label: '根目录 /khy-os', run: () => openFolder(null) },
              { label: '新建文件夹', run: () => openCreate('folder') },
              { label: '新建文本文件', run: () => openCreate('text') },
              { label: '导入文件', run: () => openCreate('import') },
              { label: '打开控制台', run: () => navigate('/console') },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                onClick={() => {
                  setMenuOpen(false)
                  item.run()
                }}
              >
                <span className="text-body text-foreground">{item.label}</span>
              </button>
            ))}
          </div>
          {bookmarks.length > 0 && (
            <div>
              <p className="pb-1 text-caption font-medium text-muted-foreground">已添加书签</p>
              <div className="flex flex-wrap gap-2">
                {bookmarks.map((id) => {
                  const node = nodes.find((item) => item.id === id)
                  if (!node) return null
                  return (
                    <button
                      key={id}
                      type="button"
                      className="rounded-full border border-border bg-surface-muted px-3 py-1 text-caption text-foreground"
                      onClick={() => {
                        setCurrentId(id)
                        setMenuOpen(false)
                        setQuery('')
                      }}
                    >
                      {folderPath(nodes, id)}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </Dialog>

      <Dialog
        open={folderDialog}
        onClose={() => setFolderDialog(false)}
        title="新建目录"
        footer={
          <>
            <Button variant="secondary" onClick={() => setFolderDialog(false)}>
              取消
            </Button>
            <Button disabled={!nameDraft.trim()} onClick={createFolder}>
              创建
            </Button>
          </>
        }
      >
        <Input label="目录名称" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} placeholder="例如 下载" />
      </Dialog>

      <Dialog
        open={textDialog}
        onClose={() => setTextDialog(false)}
        title="新建文本文件"
        footer={
          <>
            <Button variant="secondary" onClick={() => setTextDialog(false)}>
              取消
            </Button>
            <Button disabled={!nameDraft.trim()} onClick={createTextFile}>
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input label="文件名" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} placeholder="未命名" />
          <Textarea
            label="内容"
            rows={6}
            value={textDraft}
            onChange={(event) => setTextDraft(event.target.value)}
            placeholder="写点什么…"
          />
        </div>
      </Dialog>

      <Dialog
        open={!!renameNode}
        onClose={() => setRenameNode(null)}
        title="重命名"
        footer={
          <>
            <Button variant="secondary" onClick={() => setRenameNode(null)}>
              取消
            </Button>
            <Button disabled={!nameDraft.trim()} onClick={saveRename}>
              保存
            </Button>
          </>
        }
      >
        <Input label="名称" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} />
      </Dialog>

      <Dialog
        open={!!actionNode}
        onClose={() => setActionNode(null)}
        title={actionNode?.name}
        description={actionNode?.kind === 'folder' ? '文件夹' : formatBytes(actionNode?.size ?? 0)}
      >
        {actionNode && (
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setRenameNode(actionNode)
                setNameDraft(actionNode.name)
                setActionNode(null)
              }}
            >
              <Pencil className="size-4" aria-hidden />
              重命名
            </Button>
            <Button
              variant="danger-ghost"
              onClick={() => {
                setDeleteNode(actionNode)
                setActionNode(null)
              }}
            >
              <Trash2 className="size-4" aria-hidden />
              删除
            </Button>
            {actionNode.kind === 'file' && actionNode.text !== undefined && (
              <Button
                variant="secondary"
                className="col-span-2"
                onClick={() => {
                  void copyText(actionNode.text ?? '')
                  setActionNode(null)
                }}
              >
                复制文本内容
              </Button>
            )}
            {actionNode.kind === 'file' && (
              <Button
                variant="secondary"
                className="col-span-2"
                onClick={() => {
                  void openFile(actionNode)
                  setActionNode(null)
                }}
              >
                查看文件
              </Button>
            )}
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!deleteNode}
        onClose={() => setDeleteNode(null)}
        title="删除确认"
        description={
          deleteNode
            ? `确定要删除「${deleteNode.name}」吗？${deleteNode.kind === 'folder' ? '目录内的文件也会一起删除，' : ''}此操作不可撤销。`
            : undefined
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteNode(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              删除
            </Button>
          </>
        }
      >
        <p className="text-caption text-muted-foreground">删除只影响本机工作区，不会修改其他设备或网盘中的文件。</p>
      </Dialog>

      <Dialog open={!!previewNode} onClose={() => setPreviewNode(null)} title={previewNode?.name} description={previewNode ? formatBytes(previewNode.size) : undefined}>
        {previewNode && (
          <div>
            {previewNode.text !== undefined ? (
              <pre className="max-h-[52dvh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-muted p-3 font-mono text-caption text-foreground">
                {previewNode.text || '（空文件）'}
              </pre>
            ) : previewUrl ? (
              (previewNode.mime ?? '').startsWith('image/') ? (
                <img src={previewUrl} alt={previewNode.name} className="max-h-[56dvh] w-full rounded-md object-contain" />
              ) : (
                <div className="space-y-3">
                  <p className="text-body text-muted-foreground">该文件已保存在本机工作区，可下载后用其他应用打开。</p>
                  <a
                    href={previewUrl}
                    download={previewNode.name}
                    className="inline-flex min-h-tap items-center justify-center rounded-md bg-primary px-4 text-body font-medium text-primary-foreground"
                  >
                    下载文件
                  </a>
                </div>
              )
            ) : (
              <EmptyState title="正在读取文件" description="如果长时间没有显示，可能是文件已不在本机存储中。" />
            )}
          </div>
        )}
      </Dialog>
    </div>
  )
}
