import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  AppWindow,
  ArrowUpDown,
  Bookmark,
  BookmarkCheck,
  CheckCircle2,
  ChevronRight,
  ChevronUp,
  Circle,
  Copy,
  Database,
  Download,
  Eraser,
  Eye,
  File,
  FileArchive,
  FileCode,
  FilePlus,
  FileSearch,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HardDrive,
  History,
  Image as ImageIcon,
  Info,
  Lock,
  LockOpen,
  Menu,
  MessageCircle,
  MoreVertical,
  Music,
  Package,
  Pencil,
  PieChart,
  Play,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Square,
  Tag,
  Terminal,
  Trash2,
  Upload,
  Video,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react'

import { setPendingAttachment } from '@/app/khy-os/attachments'
import { blobToDataUrl, bytesToDataUrl, dataUrlToBytes, decodeTextBytes } from '@/app/khy-os/bytes'
import { deleteBlobData, readBlobData, saveBlobData } from '@/app/khy-os/blobStore'
import {
  MAX_IMPORT_BYTES,
  ROOT_NAME,
  collectSubtree,
  folderPath,
  guessMime,
  isTextMime,
  loadBookmarks,
  loadRecentIds,
  loadVfsNodes,
  loadVfsSort,
  newVfsId,
  nodeFullPath,
  readNodeBytes,
  saveBookmarks,
  saveRecentIds,
  saveVfsNodes,
  saveVfsSort,
  uniqueName,
  type VfsNode,
  type VfsSort,
} from '@/app/khy-os/vfs'
import {
  buildSuggestions,
  buildTarGz,
  decryptArchive,
  encryptArchive,
  isEncryptedName,
  isTarGzName,
  loadScripts,
  loadTags,
  readTarGz,
  saveScripts,
  saveTags,
  sha256Hex,
  suggestionLabel,
  toArrayBuffer,
  type AutomationScript,
  type VfsSuggestion,
} from '@/app/khy-os/vfsExtras'
import { buildZip, readZip, type ZipReadEntry } from '@/app/khy-os/zip'
import { invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { formatBytes, formatDateTime } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { FIELD_BASE } from '@/shared/ui/fieldStyles'
import { Input, Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface ContextState {
  node: VfsNode | null
  multi: boolean
}

interface ArchiveState {
  node: VfsNode
  entries: ZipReadEntry[]
  format: 'ZIP' | 'TAR.GZ'
}

interface CompressState {
  targets: VfsNode[]
  format: 'zip' | 'tar.gz'
  name: string
}

interface CryptState {
  node: VfsNode
  mode: 'encrypt' | 'decrypt'
  password: string
  confirm: string
  error: string
}

interface BatchState {
  targets: VfsNode[]
  mode: 'template' | 'regex'
  template: string
  search: string
  replace: string
  startIndex: string
  step: string
  keepExtension: boolean
}

interface TargetState {
  mode: 'copy' | 'move' | 'extract'
  nodes: VfsNode[]
}

interface AiStep {
  id: string
  kind: 'mkdir' | 'move' | 'rename' | 'delete'
  label: string
  nodeIds?: string[]
  newName?: string
  targetParentId?: string | null
  targetName?: string
}

interface MenuAction {
  label: string
  icon: LucideIcon
  run: () => void
  danger?: boolean
}

const thumbnailCache = new Map<string, string | null>()

function isImageNode(node: VfsNode): boolean {
  return node.kind === 'file' && ((node.mime ?? '').startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|svg)$/i.test(node.name))
}

function isEditableNode(node: VfsNode): boolean {
  return node.kind === 'file' && (isTextMime(node.mime ?? '', node.name) || node.text !== undefined)
}

function isArchiveNode(node: VfsNode): boolean {
  if (node.kind !== 'file') return false
  return /\.(zip|tar\.gz|tgz|tar|gz)$/i.test(node.name) || (node.mime ?? '').includes('zip') || (node.mime ?? '').includes('gzip')
}

function nodeIcon(node: VfsNode): LucideIcon {
  if (node.kind === 'folder') return Folder
  const mime = node.mime ?? ''
  if (mime.startsWith('image/') || isImageNode(node)) return ImageIcon
  if (mime.startsWith('video/')) return Video
  if (mime.startsWith('audio/')) return Music
  if (mime.includes('zip') || mime.includes('gzip') || isArchiveNode(node)) return FileArchive
  if (/\.apk$/i.test(node.name) || mime.includes('apk')) return Package
  if (mime.includes('json') || mime.includes('xml') || /\.(json|xml)$/i.test(node.name)) return Database
  if (isEditableNode(node)) {
    if (/\.(js|ts|tsx|jsx|css|html|py|java|kt|sh)$/i.test(node.name)) return FileCode
    return FileText
  }
  return File
}

function formatListTime(millis: number): string {
  if (!millis) return ''
  const date = new Date(millis)
  const now = new Date()
  const two = (value: number) => String(value).padStart(2, '0')
  if (date.getFullYear() === now.getFullYear()) {
    return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`
  }
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`
}

function nodeSubtitle(node: VfsNode): string {
  const parts: string[] = []
  if (node.kind === 'folder') parts.push('目录')
  else parts.push(formatBytes(node.size))
  if (node.updatedAt > 0) parts.push(formatListTime(node.updatedAt))
  return parts.join(' · ')
}

function nodeKindLabel(node: VfsNode): string {
  if (node.kind === 'folder') return '文件夹'
  return node.mime || '文件'
}

function splitExtension(name: string): { base: string; ext: string } {
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return { base: name, ext: '' }
  return { base: name.slice(0, index), ext: name.slice(index) }
}

function formatDateToken(token: string): string {
  const now = new Date()
  const two = (value: number) => String(value).padStart(2, '0')
  if (token === 'yyyyMMdd') return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}`
  if (token === 'yyyy-MM-dd') return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
  if (token === 'yyyyMMddHHmm') return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}${two(now.getHours())}${two(now.getMinutes())}`
  return token
}

function NodeThumb({ node }: { node: VfsNode }) {
  const [src, setSrc] = useState<string | null>(() => thumbnailCache.get(node.id) ?? node.url ?? null)

  useEffect(() => {
    let alive = true
    if (thumbnailCache.has(node.id)) {
      setSrc(thumbnailCache.get(node.id) ?? null)
      return () => {
        alive = false
      }
    }
    if (node.url) {
      thumbnailCache.set(node.id, node.url)
      setSrc(node.url)
      return () => {
        alive = false
      }
    }
    if (!isImageNode(node) || node.text !== undefined) {
      thumbnailCache.set(node.id, null)
      return () => {
        alive = false
      }
    }
    void readBlobData(node.id).then((dataUrl) => {
      thumbnailCache.set(node.id, dataUrl)
      if (alive) setSrc(dataUrl)
    })
    return () => {
      alive = false
    }
  }, [node.id, node.mime, node.name, node.text, node.url])

  if (src) {
    return <img src={src} alt={node.name} className="size-11 shrink-0 rounded-md border border-border object-cover" />
  }
  const Icon = nodeIcon(node)
  return (
    <span
      className={cn(
        'flex size-11 shrink-0 items-center justify-center rounded-md',
        node.kind === 'folder' ? 'bg-primary/15 text-primary' : 'bg-surface-muted text-muted-foreground',
      )}
    >
      <Icon className="size-5" aria-hidden />
    </span>
  )
}

export function FilesPage() {
  const navigate = useNavigate()
  const { toast } = useToast()

  const [nodes, setNodes] = useState<VfsNode[]>(() => loadVfsNodes())
  const [bookmarks, setBookmarks] = useState<string[]>(() => loadBookmarks())
  const [recentIds, setRecentIds] = useState<string[]>(() => loadRecentIds())
  const [sort, setSort] = useState<VfsSort>(() => loadVfsSort())
  const [currentId, setCurrentId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [pathDraft, setPathDraft] = useState(ROOT_NAME)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [contextMenu, setContextMenu] = useState<ContextState | null>(null)

  const [folderDialog, setFolderDialog] = useState(false)
  const [textDialog, setTextDialog] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [textDraft, setTextDraft] = useState('')
  const [renameNode, setRenameNode] = useState<VfsNode | null>(null)
  const [deleteNodes, setDeleteNodes] = useState<VfsNode[] | null>(null)

  const [previewNode, setPreviewNode] = useState<VfsNode | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [imageDialog, setImageDialog] = useState<{ name: string; url: string } | null>(null)
  const [editNode, setEditNode] = useState<VfsNode | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [propsNode, setPropsNode] = useState<VfsNode | null>(null)
  const [propsDigest, setPropsDigest] = useState('—')
  const [apkInfoNode, setApkInfoNode] = useState<VfsNode | null>(null)
  const [targetDialog, setTargetDialog] = useState<TargetState | null>(null)
  const [targetFolderId, setTargetFolderId] = useState<string | null>(null)

  const [archive, setArchive] = useState<ArchiveState | null>(null)
  const [archiveSelected, setArchiveSelected] = useState<Set<string>>(new Set())
  const [compressing, setCompressing] = useState(false)
  const [compressDialog, setCompressDialog] = useState<CompressState | null>(null)
  const [cryptDialog, setCryptDialog] = useState<CryptState | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchDraft, setSearchDraft] = useState('')
  const [searchResults, setSearchResults] = useState<VfsNode[] | null>(null)
  const [sortOpen, setSortOpen] = useState(false)
  const [statsOpen, setStatsOpen] = useState(false)

  const [tags, setTags] = useState<Record<string, string[]>>(() => loadTags())
  const [tagNode, setTagNode] = useState<VfsNode | null>(null)
  const [tagDraft, setTagDraft] = useState('')
  const [tagsOpen, setTagsOpen] = useState(false)

  const [batchRename, setBatchRename] = useState<BatchState | null>(null)
  const [suggestionOpen, setSuggestionOpen] = useState<{ suggestion: VfsSuggestion; selected: Set<string> } | null>(null)
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false)

  const [terminalOpen, setTerminalOpen] = useState(false)
  const [terminalCwdId, setTerminalCwdId] = useState<string | null>(null)
  const [terminalLines, setTerminalLines] = useState<string[]>([])
  const [terminalInput, setTerminalInput] = useState('')

  const [aiOpen, setAiOpen] = useState(false)
  const [aiPrompt, setAiPrompt] = useState('')
  const [aiPlan, setAiPlan] = useState<AiStep[]>([])
  const [aiSelected, setAiSelected] = useState<Set<string>>(new Set())

  const [recording, setRecording] = useState(false)
  const [recordedSteps, setRecordedSteps] = useState<string[]>([])
  const [saveScriptOpen, setSaveScriptOpen] = useState(false)
  const [scriptName, setScriptName] = useState('')
  const [scriptsOpen, setScriptsOpen] = useState(false)
  const [scripts, setScripts] = useState<AutomationScript[]>(() => loadScripts())

  const [busy, setBusy] = useState(false)
  const previewRun = useRef(0)
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suppressClick = useRef(false)
  const recordingRef = useRef(false)
  const recordedRef = useRef<string[]>([])

  useEffect(() => {
    saveVfsNodes(nodes)
  }, [nodes])

  useEffect(() => {
    saveBookmarks(bookmarks)
  }, [bookmarks])

  useEffect(() => {
    saveRecentIds(recentIds)
  }, [recentIds])

  useEffect(() => {
    saveVfsSort(sort)
  }, [sort])

  useEffect(() => {
    saveTags(tags)
  }, [tags])

  useEffect(() => {
    saveScripts(scripts)
  }, [scripts])

  const currentFolder = currentId ? nodes.find((node) => node.id === currentId) ?? null : null
  const path = folderPath(nodes, currentId)
  const bookmarked = currentId !== null && bookmarks.includes(currentId)

  useEffect(() => {
    setPathDraft(path)
  }, [path])

  const items = useMemo(() => {
    const list = nodes.filter((node) => node.parentId === currentId)
    const direction = sort.asc ? 1 : -1
    return list.slice().sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
      if (sort.by === 'size') return (left.size - right.size) * direction
      if (sort.by === 'time') return (left.updatedAt - right.updatedAt) * direction
      if (sort.by === 'type') {
        const leftType = left.kind === 'folder' ? 'folder' : left.mime ?? ''
        const rightType = right.kind === 'folder' ? 'folder' : right.mime ?? ''
        return leftType.localeCompare(rightType) * direction
      }
      return left.name.localeCompare(right.name, 'zh-CN') * direction
    })
  }, [currentId, nodes, sort])

  const selectedNodes = useMemo(() => items.filter((node) => selectedIds.has(node.id)), [items, selectedIds])

  const totalSize = useMemo(() => nodes.reduce((sum, node) => sum + (node.kind === 'file' ? node.size : 0), 0), [nodes])
  const fileCount = useMemo(() => nodes.filter((node) => node.kind === 'file').length, [nodes])
  const folderCount = nodes.length - fileCount

  const stats = useMemo(() => {
    const byCategory = new Map<string, { count: number; size: number }>()
    for (const node of nodes) {
      if (node.kind !== 'file') continue
      const mime = node.mime ?? ''
      const key = mime.startsWith('image/')
        ? '图片'
        : isTextMime(mime, node.name)
          ? '文本 / 代码'
          : isArchiveNode(node)
            ? '压缩包'
            : mime.startsWith('video/') || mime.startsWith('audio/')
              ? '音视频'
              : '其他'
      const current = byCategory.get(key) ?? { count: 0, size: 0 }
      byCategory.set(key, { count: current.count + 1, size: current.size + node.size })
    }
    const largest = nodes
      .filter((node) => node.kind === 'file')
      .slice()
      .sort((left, right) => right.size - left.size)
      .slice(0, 5)
    return { byCategory: Array.from(byCategory.entries()), largest }
  }, [nodes])

  const suggestions = useMemo(() => buildSuggestions(items), [items])

  const folderOptions = useMemo(
    () =>
      nodes
        .filter((node) => node.kind === 'folder')
        .slice()
        .sort((left, right) => folderPath(nodes, left.id).localeCompare(folderPath(nodes, right.id))),
    [nodes],
  )

  const forbiddenTargetIds = useMemo(() => {
    if (!targetDialog) return new Set<string>()
    const blocked = new Set<string>()
    for (const node of targetDialog.nodes) {
      if (node.kind === 'folder') {
        for (const item of collectSubtree(nodes, node.id)) blocked.add(item.id)
      }
    }
    return blocked
  }, [nodes, targetDialog])

  const recordStep = (description: string) => {
    if (!recordingRef.current) return
    recordedRef.current = [...recordedRef.current, description]
    setRecordedSteps(recordedRef.current)
  }

  const markRecent = (id: string) => {
    setRecentIds((current) => [id, ...current.filter((item) => item !== id)].slice(0, 20))
  }

  const openFolder = (id: string | null) => {
    setCurrentId(id)
    setSelectedIds(new Set())
    setSuggestionsDismissed(false)
    setSearchResults(null)
    if (id) markRecent(id)
  }

  const resolvePathId = (raw: string): { ok: boolean; id: string | null } => {
    let value = raw.trim()
    if (!value) return { ok: false, id: null }
    if (!value.startsWith('/')) value = `${folderPath(nodes, currentId)}/${value}`
    const normalized = value.replace(/\/+/g, '/').replace(/\/$/, '') || '/'
    if (normalized === ROOT_NAME || normalized === '/') return { ok: true, id: null }
    if (!normalized.startsWith(`${ROOT_NAME}/`)) return { ok: false, id: null }
    const parts = normalized.slice(ROOT_NAME.length + 1).split('/').filter(Boolean)
    let parentId: string | null = null
    for (const part of parts) {
      const folder = nodes.find((node) => node.kind === 'folder' && node.parentId === parentId && node.name === part)
      if (!folder) return { ok: false, id: null }
      parentId = folder.id
    }
    return { ok: true, id: parentId }
  }

  const navigatePath = (raw: string) => {
    const result = resolvePathId(raw)
    if (!result.ok) {
      toast({ title: '路径不存在' })
      setPathDraft(path)
      return
    }
    openFolder(result.id)
  }

  const clearSelection = () => {
    setSelectedIds(new Set())
    setContextMenu(null)
  }

  const toggleSelect = (id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAll = () => {
    if (selectedIds.size === items.length) setSelectedIds(new Set())
    else setSelectedIds(new Set(items.map((node) => node.id)))
  }

  const goUp = () => {
    if (!currentFolder) return
    openFolder(currentFolder.parentId)
  }

  const removeSubtreeNodes = async (targetNodes: VfsNode[], reason: string) => {
    const removed: VfsNode[] = []
    const seen = new Set<string>()
    for (const node of targetNodes) {
      for (const item of collectSubtree(nodes, node.id)) {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          removed.push(item)
        }
      }
    }
    for (const node of removed) {
      if (node.kind === 'file' && node.text === undefined) await deleteBlobData(node.id)
    }
    const removedIds = new Set(removed.map((node) => node.id))
    setNodes((current) => current.filter((node) => !removedIds.has(node.id)))
    setBookmarks((current) => current.filter((id) => !removedIds.has(id)))
    setRecentIds((current) => current.filter((id) => !removedIds.has(id)))
    if (currentId && removedIds.has(currentId)) setCurrentId(null)
    if (previewNode && removedIds.has(previewNode.id)) setPreviewNode(null)
    clearSelection()
    recordStep(`${reason} ${removed.length} 项`)
    return removed.length
  }

  const importFiles = async () => {
    setBusy(true)
    try {
      const result = await invokeNative('chooseMessageFile', { count: 5, type: 'all' })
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
        let mime = file.type === 'image' ? guessMime(file.name) : file.type === 'video' ? 'video/*' : guessMime(file.name)
        try {
          const response = await fetch(file.path)
          if (response.ok) {
            mime = response.headers.get('content-type') || mime
            const blob = await response.blob()
            dataUrl = await blobToDataUrl(blob)
            if (dataUrl) {
              const bytes = dataUrlToBytes(dataUrl)
              if (bytes && isTextMime(mime, file.name)) text = decodeTextBytes(bytes)
            }
          }
        } catch {
          // 虚拟媒体地址取不到字节时保留地址用于预览 / 下载
        }
        const id = newVfsId('file')
        if (dataUrl && text === null) await saveBlobData(id, dataUrl)
        created.push({
          id,
          parentId: currentId,
          name: file.name,
          kind: 'file',
          mime,
          size: file.size,
          ...(text !== null ? { text } : {}),
          ...(text === null && dataUrl === null ? { url: file.path } : {}),
          updatedAt: Date.now(),
        })
      }
      if (created.length > 0) {
        setNodes((current) => [...current, ...created])
        recordStep(`导入 ${created.length} 个文件`)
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
    const unique = uniqueName(
      nodes.filter((node) => node.parentId === currentId).map((node) => node.name),
      name,
    )
    setNodes((current) => [
      ...current,
      { id: newVfsId('dir'), parentId: currentId, name: unique, kind: 'folder', size: 0, updatedAt: Date.now() },
    ])
    setFolderDialog(false)
    setNameDraft('')
    recordStep(`新建目录 ${unique}`)
    toast({ title: '已新建目录' })
  }

  const createTextFile = () => {
    const name = nameDraft.trim()
    if (!name) return
    if (name.includes('/')) {
      toast({ title: '文件名不能包含斜杠' })
      return
    }
    const fileName = /\.(txt|md)$/i.test(name) ? name : `${name}.txt`
    const unique = uniqueName(
      nodes.filter((node) => node.parentId === currentId).map((node) => node.name),
      fileName,
    )
    const content = textDraft
    setNodes((current) => [
      ...current,
      {
        id: newVfsId('file'),
        parentId: currentId,
        name: unique,
        kind: 'file',
        mime: unique.endsWith('.md') ? 'text/markdown' : 'text/plain',
        size: new Blob([content]).size,
        text: content,
        updatedAt: Date.now(),
      },
    ])
    setTextDialog(false)
    setNameDraft('')
    setTextDraft('')
    recordStep(`新建文本文件 ${unique}`)
    toast({ title: '已新建文本文件' })
  }

  const saveRename = () => {
    if (!renameNode) return
    const name = nameDraft.trim()
    if (!name) return
    if (name.includes('/')) {
      toast({ title: '名称不能包含斜杠' })
      return
    }
    const siblings = nodes.filter((node) => node.parentId === renameNode.parentId && node.id !== renameNode.id).map((node) => node.name)
    const unique = uniqueName(siblings, name)
    setNodes((current) => current.map((node) => (node.id === renameNode.id ? { ...node, name: unique, updatedAt: Date.now() } : node)))
    recordStep(`重命名 ${renameNode.name} 为 ${unique}`)
    clearSelection()
    setRenameNode(null)
    setNameDraft('')
    toast({ title: '已重命名' })
  }

  const confirmDelete = async () => {
    if (!deleteNodes || deleteNodes.length === 0) return
    const count = await removeSubtreeNodes(deleteNodes, '删除')
    setDeleteNodes(null)
    toast({ title: `已删除 ${count} 项` })
  }

  const openFile = async (node: VfsNode) => {
    if (isEncryptedName(node.name)) {
      openCrypt(node, 'decrypt')
      return
    }
    if (isArchiveNode(node)) {
      await openArchive(node)
      return
    }
    setPreviewNode(node)
    setPreviewUrl(null)
    if (node.text !== undefined) return
    const run = previewRun.current + 1
    previewRun.current = run
    if (node.url) {
      setPreviewUrl(node.url)
      return
    }
    const dataUrl = await readBlobData(node.id)
    if (dataUrl && previewRun.current === run) setPreviewUrl(dataUrl)
  }

  const openEdit = async (node: VfsNode) => {
    if (node.kind !== 'file') return
    let content = node.text
    if (content === undefined) {
      const bytes = await readNodeBytes(node)
      const decoded = bytes ? decodeTextBytes(bytes) : null
      if (decoded === null) {
        toast({ title: '这个文件不是文本，无法用内置编辑器修改' })
        return
      }
      content = decoded
    }
    setEditNode(node)
    setEditDraft(content)
  }

  const saveEdit = () => {
    if (!editNode) return
    setNodes((current) =>
      current.map((node) =>
        node.id === editNode.id
          ? { ...node, text: editDraft, size: new Blob([editDraft]).size, mime: guessMime(node.name), updatedAt: Date.now() }
          : node,
      ),
    )
    recordStep(`编辑 ${editNode.name}`)
    setEditNode(null)
    toast({ title: '已保存修改' })
  }

  const openTargetDialog = (mode: TargetState['mode'], targets: VfsNode[]) => {
    setTargetDialog({ mode, nodes: mode === 'extract' ? [] : targets })
    setTargetFolderId(mode === 'extract' ? archive?.node.parentId ?? currentId : currentId)
    setSelectedIds(new Set())
    setContextMenu(null)
  }

  const runCopyOrMove = async () => {
    if (!targetDialog) return
    if (targetDialog.mode === 'extract') {
      await extractArchiveTo(targetFolderId)
      return
    }
    if (targetFolderId && forbiddenTargetIds.has(targetFolderId)) {
      toast({ title: '不能复制或移动到自身或其子目录' })
      return
    }
    const { mode, nodes: targets } = targetDialog
    setBusy(true)
    try {
      if (mode === 'move') {
        const targetTopIds = new Set(targets.map((node) => node.id))
        const used = new Set(
          nodes
            .filter((node) => node.parentId === targetFolderId && !targetTopIds.has(node.id))
            .map((node) => node.name),
        )
        const renamed = new Map<string, string>()
        for (const node of targets) {
          const unique = uniqueName(Array.from(used), node.name)
          used.add(unique)
          renamed.set(node.id, unique)
        }
        setNodes((current) =>
          current.map((node) =>
            targetTopIds.has(node.id)
              ? { ...node, parentId: targetFolderId, name: renamed.get(node.id) ?? node.name, updatedAt: Date.now() }
              : node,
          ),
        )
        recordStep(`移动 ${targets.length} 项`)
        setTargetDialog(null)
        clearSelection()
        toast({ title: `已移动 ${targets.length} 项` })
        return
      }

      const now = Date.now()
      const created: VfsNode[] = []
      let targetSiblingNames = nodes.filter((node) => node.parentId === targetFolderId).map((node) => node.name)
      for (const source of targets) {
        const subtree = collectSubtree(nodes, source.id)
        const idMap = new Map<string, string>()
        for (const item of subtree) idMap.set(item.id, newVfsId(item.kind === 'folder' ? 'dir' : 'file'))
        const rootNewName = uniqueName(targetSiblingNames, source.name)
        targetSiblingNames = [...targetSiblingNames, rootNewName]
        for (const item of subtree) {
          const newId = idMap.get(item.id) ?? newVfsId('file')
          const isRoot = item.id === source.id
          const parentId = isRoot ? targetFolderId : item.parentId ? idMap.get(item.parentId) ?? targetFolderId : targetFolderId
          if (item.kind === 'file' && item.text === undefined) {
            const dataUrl = await readBlobData(item.id)
            if (dataUrl) await saveBlobData(newId, dataUrl)
          }
          created.push({ ...item, id: newId, parentId, name: isRoot ? rootNewName : item.name, updatedAt: now })
        }
      }
      setNodes((current) => [...current, ...created])
      recordStep(`复制 ${targets.length} 项`)
      setTargetDialog(null)
      clearSelection()
      toast({ title: `已复制 ${targets.length} 项` })
    } finally {
      setBusy(false)
    }
  }

  const collectArchiveEntries = async (targets: VfsNode[]) => {
    const entries: Array<{ path: string; data: Uint8Array }> = []
    let skipped = 0
    for (const target of targets) {
      const subtree = collectSubtree(nodes, target.id)
      for (const item of subtree) {
        if (item.kind !== 'file') continue
        const bytes = await readNodeBytes(item)
        if (!bytes) {
          skipped += 1
          continue
        }
        const parts: string[] = []
        let cursor: VfsNode | undefined = item
        while (cursor && cursor.id !== target.parentId) {
          parts.unshift(cursor.name)
          if (cursor.id === target.id) break
          cursor = nodes.find((node) => node.id === cursor?.parentId)
        }
        entries.push({ path: parts.join('/') || item.name, data: bytes })
      }
    }
    return { entries, skipped }
  }

  const openCompressDialog = (targets: VfsNode[], format: 'zip' | 'tar.gz') => {
    if (targets.length === 0) return
    const suffix = format === 'tar.gz' ? '.tar.gz' : '.zip'
    setCompressDialog({ targets, format, name: `${targets[0].name}${suffix}` })
    clearSelection()
  }

  const runCompress = async () => {
    if (!compressDialog) return
    const suffix = compressDialog.format === 'tar.gz' ? '.tar.gz' : '.zip'
    let targetName = compressDialog.name.trim()
    if (!targetName) return
    if (!targetName.toLowerCase().endsWith(suffix)) targetName = `${targetName}${suffix}`
    setCompressing(true)
    try {
      const { entries, skipped } = await collectArchiveEntries(compressDialog.targets)
      if (entries.length === 0) {
        toast({ title: '没有可压缩的文件内容' })
        return
      }
      const unique = uniqueName(
        nodes.filter((node) => node.parentId === currentId).map((node) => node.name),
        targetName,
      )
      const id = newVfsId('file')
      let size = 0
      let mime = 'application/zip'
      if (compressDialog.format === 'tar.gz') {
        const bytes = await buildTarGz(entries)
        size = bytes.length
        mime = 'application/gzip'
        await saveBlobData(id, bytesToDataUrl(bytes, mime))
      } else {
        const blob = buildZip(entries)
        size = blob.size
        const dataUrl = await blobToDataUrl(blob)
        if (dataUrl) await saveBlobData(id, dataUrl)
      }
      setNodes((current) => [
        ...current,
        { id, parentId: currentId, name: unique, kind: 'file', mime, size, updatedAt: Date.now() },
      ])
      recordStep(`压缩 ${unique}`)
      clearSelection()
      toast({
        title: skipped > 0 ? `已压缩 ${entries.length} 个文件（跳过 ${skipped} 个无法读取的）` : `已压缩 ${entries.length} 个文件`,
      })
      setCompressDialog(null)
    } catch (error) {
      toast({ title: error instanceof Error ? error.message : '压缩失败' })
    } finally {
      setCompressing(false)
    }
  }

  const openArchive = async (node: VfsNode) => {
    setCompressing(true)
    try {
      const bytes = await readNodeBytes(node)
      if (!bytes) {
        toast({ title: '无法读取这个压缩包' })
        return
      }
      if (isTarGzName(node.name)) {
        const result = await readTarGz(bytes)
        const entries = result.entries.filter((entry) => !entry.path.endsWith('/') && entry.path.length > 0)
        if (entries.length === 0) {
          toast({ title: result.error || '压缩包内没有可读取的文件' })
          return
        }
        setArchive({ node, entries, format: 'TAR.GZ' })
        setArchiveSelected(new Set())
        return
      }
      const result = await readZip(toArrayBuffer(bytes))
      const entries = result.entries.filter((entry) => !entry.path.endsWith('/') && entry.path.length > 0)
      if (entries.length === 0) {
        toast({ title: result.error || '压缩包内没有可读取的文件' })
        return
      }
      setArchive({ node, entries, format: 'ZIP' })
      setArchiveSelected(new Set())
    } finally {
      setCompressing(false)
    }
  }

  const extractArchiveTo = async (targetId: string | null) => {
    if (!archive) return
    const selectedEntries =
      archiveSelected.size > 0 ? archive.entries.filter((entry) => archiveSelected.has(entry.path)) : archive.entries
    if (selectedEntries.length === 0) return
    setCompressing(true)
    try {
      const created: VfsNode[] = []
      const dirMap = new Map<string, string>()
      const usedNames = new Map<string | null, string[]>()
      const namesFor = (parentId: string | null) => {
        let list = usedNames.get(parentId)
        if (!list) {
          list = nodes.filter((node) => node.parentId === parentId).map((node) => node.name)
          usedNames.set(parentId, list)
        }
        return list
      }
      const ensureDir = (parts: string[], startParent: string | null): string | null => {
        let parentId = startParent
        let key = ''
        const now = Date.now()
        for (const part of parts) {
          key = key ? `${key}/${part}` : part
          let id = dirMap.get(key)
          if (!id) {
            const siblings = namesFor(parentId)
            const unique = uniqueName(siblings, part)
            siblings.push(unique)
            id = newVfsId('dir')
            dirMap.set(key, id)
            created.push({ id, parentId, name: unique, kind: 'folder', size: 0, updatedAt: now })
          }
          parentId = id
        }
        return parentId
      }
      for (const entry of selectedEntries) {
        const parts = entry.path.split('/').filter(Boolean)
        if (parts.length === 0) continue
        const fileName = parts[parts.length - 1]
        const parentId = ensureDir(parts.slice(0, -1), targetId)
        const mime = guessMime(fileName)
        const text = decodeTextBytes(entry.data)
        const siblings = namesFor(parentId)
        const unique = uniqueName(siblings, fileName)
        siblings.push(unique)
        const id = newVfsId('file')
        if (text === null) await saveBlobData(id, bytesToDataUrl(entry.data, mime))
        created.push({
          id,
          parentId,
          name: unique,
          kind: 'file',
          mime,
          size: entry.data.length,
          ...(text !== null ? { text } : {}),
          updatedAt: Date.now(),
        })
      }
      setNodes((current) => [...current, ...created])
      setArchive(null)
      setTargetDialog(null)
      clearSelection()
      recordStep(`解压 ${selectedEntries.length} 个文件`)
      toast({ title: `已解压 ${selectedEntries.length} 个文件到「${folderPath(nodes, targetId)}」` })
    } finally {
      setCompressing(false)
    }
  }

  const openCrypt = (node: VfsNode, mode: 'encrypt' | 'decrypt') => {
    setCryptDialog({ node, mode, password: '', confirm: '', error: '' })
    clearSelection()
  }

  const runCrypt = async () => {
    if (!cryptDialog) return
    const { node, mode, password, confirm } = cryptDialog
    if (!password) {
      setCryptDialog((current) => (current ? { ...current, error: '密码不能为空' } : current))
      return
    }
    if (mode === 'encrypt' && password !== confirm) {
      setCryptDialog((current) => (current ? { ...current, error: '两次输入不一致' } : current))
      return
    }
    setCompressing(true)
    try {
      const bytes = await readNodeBytes(node)
      if (!bytes) {
        setCryptDialog((current) => (current ? { ...current, error: '无法读取文件内容' } : current))
        return
      }
      if (mode === 'encrypt') {
        const encrypted = await encryptArchive(bytes, password)
        const targetName = uniqueName(
          nodes.filter((item) => item.parentId === node.parentId).map((item) => item.name),
          `${node.name}.khyenc`,
        )
        const id = newVfsId('file')
        await saveBlobData(id, bytesToDataUrl(encrypted, 'application/octet-stream'))
        setNodes((current) => [
          ...current,
          {
            id,
            parentId: node.parentId,
            name: targetName,
            kind: 'file',
            mime: 'application/octet-stream',
            size: encrypted.length,
            updatedAt: Date.now(),
          },
        ])
        recordStep(`加密归档 ${node.name}`)
        toast({ title: `已加密为 ${targetName}` })
      } else {
        const decrypted = await decryptArchive(bytes, password)
        const baseName = node.name.replace(/\.khyenc$/i, '') || `${node.name}.zip`
        const targetName = uniqueName(
          nodes.filter((item) => item.parentId === node.parentId).map((item) => item.name),
          baseName,
        )
        const id = newVfsId('file')
        const mime = guessMime(targetName)
        await saveBlobData(id, bytesToDataUrl(decrypted, mime))
        setNodes((current) => [
          ...current,
          {
            id,
            parentId: node.parentId,
            name: targetName,
            kind: 'file',
            mime,
            size: decrypted.length,
            updatedAt: Date.now(),
          },
        ])
        recordStep(`解密归档 ${node.name}`)
        toast({ title: `已解密为 ${targetName}` })
      }
      clearSelection()
      setCryptDialog(null)
    } catch (error) {
      const message = error instanceof Error ? error.message : '操作失败'
      setCryptDialog((current) => (current ? { ...current, error: message } : current))
    } finally {
      setCompressing(false)
    }
  }

  const saveTag = () => {
    if (!tagNode) return
    const name = tagDraft.trim()
    if (!name) return
    const key = nodeFullPath(nodes, tagNode)
    setTags((current) => {
      const existing = current[key] ?? []
      if (existing.includes(name)) return current
      return { ...current, [key]: [...existing, name] }
    })
    recordStep(`给 ${tagNode.name} 加标签 ${name}`)
    clearSelection()
    setTagNode(null)
    setTagDraft('')
    toast({ title: `已给 ${tagNode.name} 打上标签「${name}」` })
  }

  const openTagsDialog = () => {
    setDrawerOpen(false)
    setTagsOpen(true)
  }

  const openBatchRename = (targets: VfsNode[]) => {
    if (targets.length === 0) return
    setBatchRename({
      targets,
      mode: 'template',
      template: '{name}_{n}',
      search: '',
      replace: '',
      startIndex: '1',
      step: '1',
      keepExtension: true,
    })
    clearSelection()
  }

  const computeBatchName = (rule: BatchState, node: VfsNode, index: number): string => {
    const { base, ext } = splitExtension(node.name)
    let result = node.name
    if (rule.mode === 'template') {
      const start = Number.parseInt(rule.startIndex, 10)
      const step = Number.parseInt(rule.step, 10)
      const number = (Number.isFinite(start) ? start : 1) + index * (Number.isFinite(step) ? step : 1)
      const sourceName = rule.keepExtension ? base : node.name
      result = rule.template
        .replace(/\{name\}/g, sourceName)
        .replace(/\{ext\}/g, rule.keepExtension ? ext : '')
        .replace(/\{n\}/g, String(number))
        .replace(/\{date:([^}]+)\}/g, (_, token: string) => formatDateToken(token.trim()))
      if (rule.keepExtension && ext && !result.toLowerCase().endsWith(ext.toLowerCase())) result = `${result}${ext}`
    } else {
      try {
        result = node.name.replace(new RegExp(rule.search, 'g'), rule.replace)
      } catch {
        result = node.name
      }
    }
    return result.trim() || node.name
  }

  const applyBatchRename = () => {
    if (!batchRename) return
    const targetIds = new Set(batchRename.targets.map((node) => node.id))
    const byParent = new Map<string | null, string[]>()
    for (const node of nodes) {
      if (targetIds.has(node.id)) continue
      const list = byParent.get(node.parentId) ?? []
      list.push(node.name)
      byParent.set(node.parentId, list)
    }
    const renames = new Map<string, string>()
    let failed = 0
    batchRename.targets.forEach((node, index) => {
      const proposed = computeBatchName(batchRename, node, index)
      if (!proposed || proposed.includes('/')) {
        failed += 1
        return
      }
      const siblings = byParent.get(node.parentId) ?? []
      const unique = uniqueName(siblings, proposed)
      siblings.push(unique)
      byParent.set(node.parentId, siblings)
      renames.set(node.id, unique)
    })
    setNodes((current) =>
      current.map((node) => (renames.has(node.id) ? { ...node, name: renames.get(node.id) ?? node.name, updatedAt: Date.now() } : node)),
    )
    recordStep(`批量重命名 ${renames.size} 项`)
    setBatchRename(null)
    clearSelection()
    toast({ title: failed > 0 ? `已重命名 ${renames.size} 项，${failed} 项跳过` : `已重命名 ${renames.size} 项` })
  }

  const openSuggestion = (suggestion: VfsSuggestion) => {
    setSuggestionOpen({ suggestion, selected: new Set(suggestion.targets.filter((id) => items.some((node) => node.id === id))) })
  }

  const cleanSuggestion = async () => {
    if (!suggestionOpen) return
    const targets = items.filter((node) => suggestionOpen.selected.has(node.id))
    if (targets.length === 0) return
    const count = await removeSubtreeNodes(targets, '清理')
    setSuggestionOpen(null)
    toast({ title: `已清理 ${count} 项` })
  }

  const submitSearch = () => {
    const pattern = searchDraft.trim().toLowerCase()
    if (!pattern) return
    const scope = currentId ? collectSubtree(nodes, currentId).slice(1) : nodes
    const results = scope.filter((node) => node.name.toLowerCase().includes(pattern))
    setSearchOpen(false)
    if (results.length === 0) {
      toast({ title: '没有匹配的文件' })
      return
    }
    setSearchResults(results)
  }

  const openSearchResult = (node: VfsNode) => {
    setSearchResults(null)
    if (node.kind === 'folder') openFolder(node.id)
    else openFolder(node.parentId)
  }

  const openProps = async (node: VfsNode) => {
    setPropsNode(node)
    setPropsDigest('—')
    clearSelection()
    try {
      const bytes = await readNodeBytes(node)
      if (bytes) setPropsDigest(await sha256Hex(bytes))
    } catch {
      setPropsDigest('—')
    }
  }

  const openApkInfo = (node: VfsNode) => {
    setApkInfoNode(node)
    clearSelection()
  }

  const sendToPc = () => {
    toast({ title: '当前 Web 环境未连接 Khy 客户端，无法发送到电脑' })
    setContextMenu(null)
  }

  const sendToChat = (node: VfsNode) => {
    setPendingAttachment(node.id)
    setContextMenu(null)
    setPreviewNode(null)
    navigate('/chat')
  }

  const toggleBookmark = () => {
    if (!currentId) {
      toast({ title: '进入目录后才能添加书签' })
      return
    }
    if (bookmarked) {
      setBookmarks((current) => current.filter((id) => id !== currentId))
      toast({ title: '已取消书签' })
      return
    }
    setBookmarks((current) => [...current, currentId])
    toast({ title: '已添加书签' })
  }

  const toggleRecording = () => {
    if (recordingRef.current) {
      recordingRef.current = false
      setRecording(false)
      const steps = recordedRef.current
      if (steps.length === 0) {
        toast({ title: '没有录到操作' })
        return
      }
      setScriptName('我的文件流程')
      setSaveScriptOpen(true)
      return
    }
    recordingRef.current = true
    recordedRef.current = []
    setRecordedSteps([])
    setRecording(true)
    toast({ title: '开始录制：接下来的文件操作会被收集成自动化脚本' })
  }

  const saveRecordedScript = () => {
    const name = scriptName.trim()
    if (!name) return
    const script: AutomationScript = {
      id: newVfsId('script'),
      name,
      steps: recordedRef.current.map((description) => ({ description })),
      createdAt: Date.now(),
    }
    setScripts((current) => [...current, script])
    recordedRef.current = []
    setRecordedSteps([])
    setSaveScriptOpen(false)
    setScriptName('')
    toast({ title: `已保存脚本「${name}」` })
  }

  const openTerminal = () => {
    setOverflowOpen(false)
    setTerminalCwdId(currentId)
    setTerminalLines((current) => (current.length > 0 ? current : ['Khy-OS 终端 · 输入 help 查看命令']))
    setTerminalOpen(true)
  }

  const terminalAppend = (lines: string[]) => {
    setTerminalLines((current) => [...current, ...lines].slice(-300))
  }

  const runTerminalCommand = async (raw: string) => {
    const cmd = raw.trim()
    if (!cmd) return
    setTerminalInput('')
    terminalAppend([`${folderPath(nodes, terminalCwdId)} $ ${cmd}`])
    const [name, ...rest] = cmd.split(/\s+/)
    const arg = rest.join(' ').trim()
    const cwd = terminalCwdId
    switch (name.toLowerCase()) {
      case 'help':
        terminalAppend(['可用命令：help / pwd / ls / cd <目录> / cat <文件> / mkdir <目录> / touch <文件> / rm <路径> / echo <文本> / clear'])
        return
      case 'pwd':
        terminalAppend([folderPath(nodes, cwd)])
        return
      case 'ls': {
        const list = nodes.filter((node) => node.parentId === cwd)
        terminalAppend([list.length === 0 ? '（空目录）' : list.map((node) => (node.kind === 'folder' ? `${node.name}/` : node.name)).join('  ')])
        return
      }
      case 'cd': {
        if (!arg || arg === '~' || arg === '/khy-os') {
          setTerminalCwdId(null)
          return
        }
        if (arg === '..') {
          const folder = cwd ? nodes.find((node) => node.id === cwd) : null
          setTerminalCwdId(folder ? folder.parentId : null)
          return
        }
        const target = nodes.find((node) => node.parentId === cwd && node.kind === 'folder' && node.name === arg)
        if (!target) {
          const resolved = resolvePathId(arg.startsWith('/') ? arg : `${folderPath(nodes, cwd)}/${arg}`)
          if (resolved.ok) setTerminalCwdId(resolved.id)
          else terminalAppend([`cd: 目录不存在：${arg}`])
          return
        }
        setTerminalCwdId(target.id)
        return
      }
      case 'cat': {
        const target = nodes.find((node) => node.parentId === cwd && node.kind === 'file' && node.name === arg)
        if (!target) {
          terminalAppend([`cat: 文件不存在：${arg}`])
          return
        }
        if (target.text !== undefined) {
          terminalAppend([target.text.slice(0, 2000) || '（空文件）'])
          return
        }
        const bytes = await readNodeBytes(target)
        const text = bytes ? decodeTextBytes(bytes) : null
        terminalAppend([text === null ? '（二进制文件，无法以文本显示）' : text.slice(0, 2000) || '（空文件）'])
        return
      }
      case 'echo':
        terminalAppend([arg])
        return
      case 'mkdir': {
        if (!arg || arg.includes('/')) {
          terminalAppend(['mkdir: 需要目录名（不能包含斜杠）'])
          return
        }
        const unique = uniqueName(nodes.filter((node) => node.parentId === cwd).map((node) => node.name), arg)
        setNodes((current) => [...current, { id: newVfsId('dir'), parentId: cwd, name: unique, kind: 'folder', size: 0, updatedAt: Date.now() }])
        recordStep(`新建目录 ${unique}`)
        terminalAppend([`已创建目录 ${unique}`])
        return
      }
      case 'touch': {
        if (!arg || arg.includes('/')) {
          terminalAppend(['touch: 需要文件名（不能包含斜杠）'])
          return
        }
        const fileName = /\.[a-z0-9]+$/i.test(arg) ? arg : `${arg}.txt`
        const unique = uniqueName(nodes.filter((node) => node.parentId === cwd).map((node) => node.name), fileName)
        setNodes((current) => [
          ...current,
          { id: newVfsId('file'), parentId: cwd, name: unique, kind: 'file', mime: 'text/plain', size: 0, text: '', updatedAt: Date.now() },
        ])
        recordStep(`新建文件 ${unique}`)
        terminalAppend([`已创建文件 ${unique}`])
        return
      }
      case 'rm': {
        const target = nodes.find((node) => node.parentId === cwd && node.name === arg)
        if (!target) {
          terminalAppend([`rm: 不存在：${arg}`])
          return
        }
        await removeSubtreeNodes([target], '删除')
        terminalAppend([`已删除 ${arg}`])
        return
      }
      case 'clear':
        setTerminalLines([])
        return
      default:
        terminalAppend([`未知命令：${name}（输入 help 查看可用命令）`])
    }
  }

  const generateAiPlan = () => {
    const prompt = aiPrompt.trim()
    if (!prompt) {
      toast({ title: '请输入文件操作指令' })
      return
    }
    const steps: AiStep[] = []
    const files = items.filter((node) => node.kind === 'file')
    const addStep = (step: Omit<AiStep, 'id'>) => {
      steps.push({ ...step, id: newVfsId('plan') })
    }
    const mkdirMatch = prompt.match(/(?:新建|创建)(?:目录|文件夹)\s*([^\s，。]+)/) ?? prompt.match(/mkdir\s+([^\s，。]+)/i)
    if (mkdirMatch) {
      addStep({ kind: 'mkdir', label: `新建目录「${mkdirMatch[1]}」`, newName: mkdirMatch[1] })
    }
    const renameMatch = prompt.match(/重命名\s*(.+?)\s*(?:为|成|->)\s*(.+)/)
    if (renameMatch) {
      const source = renameMatch[1].trim()
      const newName = renameMatch[2].trim()
      const targets = items.filter((node) => node.name.toLowerCase().includes(source.toLowerCase()))
      if (targets.length === 0) {
        toast({ title: `没有找到包含「${source}」的文件` })
        return
      }
      for (const target of targets) {
        addStep({ kind: 'rename', label: `重命名「${target.name}」为「${newName}」`, nodeIds: [target.id], newName })
      }
    }
    const moveFullMatch = prompt.match(/把\s*(.+?)\s*(?:移动到|移到)\s*([^\s，。]+)/)
    const moveSimpleMatch = prompt.match(/(?:移动到|移到)\s*([^\s，。]+)/)
    const moveMatch = moveFullMatch ?? moveSimpleMatch
    if (moveMatch) {
      const targetName = moveMatch[moveMatch.length - 1].trim()
      const sourceKeyword = moveFullMatch ? moveFullMatch[1].trim() : ''
      const existingTarget = items.find((node) => node.kind === 'folder' && node.name === targetName)
      if (!existingTarget) {
        addStep({ kind: 'mkdir', label: `新建目录「${targetName}」`, newName: targetName })
      }
      const movable =
        selectedNodes.length > 0
          ? selectedNodes.filter((node) => node.kind === 'file')
          : sourceKeyword && sourceKeyword !== '全部' && sourceKeyword !== '所有'
            ? files.filter((node) => node.name.toLowerCase().includes(sourceKeyword.toLowerCase()))
            : files
      if (movable.length === 0) {
        toast({ title: '没有可移动的文件' })
        return
      }
      addStep({
        kind: 'move',
        label: `把 ${movable.length} 个文件移动到「${targetName}」`,
        nodeIds: movable.map((node) => node.id),
        targetName,
      })
    }
    const deleteMatch = prompt.match(/(?:删除|清理)\s*(.+)/)
    if (deleteMatch) {
      const keyword = deleteMatch[1].trim()
      let targets: VfsNode[] = []
      if (keyword.includes('临时')) targets = files.filter((node) => /\.(tmp|temp|part|crdownload|download)$/i.test(node.name))
      else if (keyword.includes('全部') || keyword.includes('所有')) targets = files
      else targets = items.filter((node) => node.name.toLowerCase().includes(keyword.toLowerCase()))
      if (targets.length === 0) {
        toast({ title: '没有匹配的文件' })
        return
      }
      addStep({
        kind: 'delete',
        label: `删除 ${targets.length} 项文件`,
        nodeIds: targets.map((node) => node.id),
      })
    }
    if (steps.length === 0) {
      toast({ title: '暂未识别该指令，可试试：新建目录 / 重命名 / 移动到 / 清理临时文件' })
      return
    }
    setAiPlan(steps)
    setAiSelected(new Set(steps.map((step) => step.id)))
  }

  const runAiPlan = async () => {
    const chosen = aiPlan.filter((step) => aiSelected.has(step.id))
    if (chosen.length === 0) return
    let failed = 0
    const createdDirs = new Map<string, string>()
    const working = nodes.slice()
    for (const step of chosen) {
      try {
        if (step.kind === 'mkdir' && step.newName) {
          const unique = uniqueName(
            working.filter((node) => node.parentId === currentId).map((node) => node.name),
            step.newName,
          )
          const id = newVfsId('dir')
          working.push({ id, parentId: currentId, name: unique, kind: 'folder', size: 0, updatedAt: Date.now() })
          createdDirs.set(step.newName, id)
          createdDirs.set(unique, id)
        } else if (step.kind === 'move' && step.nodeIds) {
          let targetId: string | null = null
          if (step.targetName) {
            const found =
              createdDirs.get(step.targetName) ??
              working.find((node) => node.kind === 'folder' && node.parentId === currentId && node.name === step.targetName)?.id
            if (!found) throw new Error(`目标目录不存在：${step.targetName}`)
            targetId = found
          }
          const used = new Set(working.filter((node) => node.parentId === targetId).map((node) => node.name))
          for (let index = 0; index < working.length; index += 1) {
            const node = working[index]
            if (!step.nodeIds.includes(node.id)) continue
            const unique = uniqueName(Array.from(used), node.name)
            used.add(unique)
            working[index] = { ...node, parentId: targetId, name: unique, updatedAt: Date.now() }
          }
        } else if (step.kind === 'rename' && step.nodeIds?.[0] && step.newName) {
          const node = working.find((item) => item.id === step.nodeIds?.[0])
          if (!node) throw new Error('待重命名的文件不存在')
          const siblings = working.filter((item) => item.parentId === node.parentId && item.id !== node.id).map((item) => item.name)
          const unique = uniqueName(siblings, step.newName)
          const index = working.findIndex((item) => item.id === node.id)
          working[index] = { ...node, name: unique, updatedAt: Date.now() }
        } else if (step.kind === 'delete' && step.nodeIds) {
          const removeIds = new Set<string>()
          for (const id of step.nodeIds) {
            for (const item of collectSubtree(working, id)) removeIds.add(item.id)
          }
          for (let index = working.length - 1; index >= 0; index -= 1) {
            const node = working[index]
            if (!removeIds.has(node.id)) continue
            if (node.kind === 'file' && node.text === undefined) await deleteBlobData(node.id)
            working.splice(index, 1)
          }
        }
      } catch {
        failed += 1
      }
    }
    setNodes(working)
    setAiOpen(false)
    setAiPlan([])
    setAiPrompt('')
    clearSelection()
    toast({
      title: failed === 0 ? `AI 建议：已执行 ${chosen.length} 项` : `AI 建议：${failed} 项失败`,
    })
  }

  const selectedActionNodes = selectedNodes.length > 0 ? selectedNodes : contextMenu?.node ? [contextMenu.node] : []
  const isMultiMenu = selectedActionNodes.length > 1

  const menuActions: MenuAction[] = []
  if (contextMenu) {
    const single = contextMenu.node
    const targets = selectedActionNodes
    if (isMultiMenu) {
      menuActions.push(
        { label: '批量发送到电脑', icon: Upload, run: sendToPc },
        { label: '批量重命名…', icon: Pencil, run: () => openBatchRename(targets) },
        { label: '批量移动…', icon: FolderInput, run: () => openTargetDialog('move', targets) },
        {
          label: '批量删除',
          icon: Trash2,
          run: () => {
            setContextMenu(null)
            setDeleteNodes(targets)
          },
          danger: true,
        },
      )
    }
    if (single && !isMultiMenu) {
      if (single.kind === 'file') {
        menuActions.push({ label: '预览', icon: Eye, run: () => { setContextMenu(null); void openFile(single) } })
        if (isEditableNode(single)) menuActions.push({ label: '编辑', icon: Pencil, run: () => { setContextMenu(null); void openEdit(single) } })
      }
      if (single.kind === 'file') {
        menuActions.push({ label: '发送到对话', icon: MessageCircle, run: () => sendToChat(single) })
      }
      menuActions.push(
        { label: '复制到…', icon: Copy, run: () => openTargetDialog('copy', [single]) },
        { label: '发送到电脑', icon: Upload, run: sendToPc },
        { label: '从相册选择发送…', icon: ImageIcon, run: sendToPc },
        { label: '移动到…', icon: FolderInput, run: () => openTargetDialog('move', [single]) },
        {
          label: '重命名',
          icon: Pencil,
          run: () => {
            setRenameNode(single)
            setNameDraft(single.name)
            setContextMenu(null)
          },
        },
        { label: '压缩为 ZIP…', icon: FileArchive, run: () => openCompressDialog([single], 'zip') },
        { label: '压缩为 TAR.GZ…', icon: FileArchive, run: () => openCompressDialog([single], 'tar.gz') },
      )
      if (single.name.toLowerCase().endsWith('.zip')) {
        menuActions.push({ label: '加密归档…', icon: Lock, run: () => openCrypt(single, 'encrypt') })
      }
      if (isEncryptedName(single.name)) {
        menuActions.push({ label: '解密归档…', icon: LockOpen, run: () => openCrypt(single, 'decrypt') })
      }
      menuActions.push(
        {
          label: '加标签…',
          icon: Tag,
          run: () => {
            setTagNode(single)
            setTagDraft('')
            setContextMenu(null)
          },
        },
        {
          label: 'AI 建议…',
          icon: Sparkles,
          run: () => {
            setContextMenu(null)
            setAiOpen(true)
          },
        },
        { label: '属性', icon: Info, run: () => void openProps(single) },
      )
      if (single.kind === 'file' && /\.apk$/i.test(single.name)) {
        menuActions.push(
          { label: '提取应用信息', icon: FileSearch, run: () => openApkInfo(single) },
          { label: '冻结应用', icon: Shield, run: () => { setContextMenu(null); toast({ title: '需要 Khy 客户端宿主与提权代理' }) } },
          { label: '禁用应用', icon: Shield, run: () => { setContextMenu(null); toast({ title: '需要 Khy 客户端宿主与提权代理' }) } },
          { label: '卸载应用', icon: Trash2, run: () => { setContextMenu(null); toast({ title: '需要 Khy 客户端宿主与提权代理' }) }, danger: true },
        )
      }
      menuActions.push({
        label: '删除',
        icon: Trash2,
        run: () => {
          setContextMenu(null)
          setDeleteNodes([single])
        },
        danger: true,
      })
    }
  }

  const crumbs = useMemo(() => {
    const parts = path.split('/').filter(Boolean)
    const list: Array<{ label: string; target: string }> = []
    let accumulated = ''
    for (const part of parts) {
      accumulated = accumulated ? `${accumulated}/${part}` : `/${part}`
      list.push({ label: part, target: accumulated })
    }
    if (list.length === 1 && list[0].target === ROOT_NAME) return [{ label: '全部位置', target: ROOT_NAME }]
    return list
  }, [path])

  const shortcuts: Array<{
    label: string
    icon: LucideIcon
    path: string
    available: boolean
    subtitle?: string
    locked?: boolean
  }> = [
    { label: '内部存储', icon: HardDrive, path: ROOT_NAME, available: true },
    { label: '应用数据', icon: AppWindow, path: '/data/data', available: false, subtitle: '需启动提权代理' },
    { label: '系统目录', icon: Shield, path: '/system', available: false, subtitle: '需启动提权代理', locked: true },
    { label: '容器空间', icon: Package, path: '/data/container', available: false, subtitle: '需 Khy 客户端' },
  ]

  const openMenu = (node: VfsNode) => {
    setSelectedIds((current) => {
      if (current.has(node.id)) return current
      const next = new Set(current)
      next.add(node.id)
      return next
    })
    setContextMenu({ node, multi: false })
  }

  const contextTitle = isMultiMenu ? `已选 ${selectedActionNodes.length} 项` : contextMenu?.node?.name ?? '操作'
  const contextDescription =
    !isMultiMenu && contextMenu?.node ? `${nodeKindLabel(contextMenu.node)}${contextMenu.node.kind === 'file' ? ` · ${formatBytes(contextMenu.node.size)}` : ''}` : undefined

  const clearLongPress = () => {
    if (longPressTimer.current) {
      clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  const handleRowPointerDown = (event: React.PointerEvent, node: VfsNode) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    clearLongPress()
    longPressTimer.current = setTimeout(() => {
      suppressClick.current = true
      openMenu(node)
    }, 500)
  }

  const handleRowClick = (node: VfsNode) => {
    clearLongPress()
    if (suppressClick.current) {
      suppressClick.current = false
      return
    }
    if (selectedIds.size > 0) {
      toggleSelect(node.id)
      return
    }
    if (node.kind === 'folder') {
      openFolder(node.id)
      return
    }
    void openFile(node)
  }

  return (
    <div className="relative flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/95 px-4 pt-2 backdrop-blur">
        <div className="flex items-center gap-1">
          {selectedIds.size > 0 ? (
            <button
              type="button"
              aria-label="退出选择"
              onClick={clearSelection}
              className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
            >
              <X className="size-5" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              aria-label="位置"
              onClick={() => setDrawerOpen(true)}
              className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
            >
              <Menu className="size-5" aria-hidden />
            </button>
          )}
          <h1 className="min-w-0 flex-1 truncate text-title font-semibold text-foreground">
            {selectedIds.size > 0 ? `已选 ${selectedIds.size} 项` : '文件'}
          </h1>
          {selectedIds.size > 0 && (
            <button
              type="button"
              onClick={toggleSelectAll}
              className="flex h-10 shrink-0 items-center rounded-full border border-border px-3 text-caption text-foreground active:bg-accent"
            >
              {selectedIds.size === items.length && items.length > 0 ? '取消全选' : '全选'}
            </button>
          )}
          <button
            type="button"
            aria-label="搜索"
            onClick={() => {
              setOverflowOpen(false)
              setSearchDraft('')
              setSearchOpen(true)
            }}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Search className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={bookmarked ? '取消书签' : '添加书签'}
            onClick={toggleBookmark}
            className={cn(
              'flex size-10 shrink-0 items-center justify-center rounded-md active:bg-accent',
              bookmarked ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            {bookmarked ? <BookmarkCheck className="size-5" aria-hidden /> : <Bookmark className="size-5" aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="更多"
            onClick={() => setOverflowOpen(true)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <MoreVertical className="size-5" aria-hidden />
          </button>
        </div>

        <div className="flex h-10 items-center gap-1 overflow-x-auto">
          {crumbs.map((crumb) => (
            <button
              key={crumb.target}
              type="button"
              onClick={() => navigatePath(crumb.target)}
              className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-1 text-caption text-primary active:bg-accent"
            >
              {crumb.label}
              <ChevronRight className="size-3 text-muted-foreground" aria-hidden />
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2 pb-2">
          <button
            type="button"
            aria-label="上一级"
            disabled={!currentFolder}
            onClick={goUp}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground disabled:opacity-30 active:bg-accent"
          >
            <ChevronUp className="size-5" aria-hidden />
          </button>
          <div className="flex min-h-tap min-w-0 flex-1 items-center gap-2 rounded-md border border-input bg-surface px-3">
            <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <input
              value={pathDraft}
              onChange={(event) => setPathDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  navigatePath(pathDraft)
                }
              }}
              placeholder="输入路径"
              aria-label="输入路径"
              className="min-w-0 flex-1 bg-transparent py-2 font-mono text-caption text-surface-foreground placeholder:text-muted-foreground focus-visible:outline-none"
            />
          </div>
        </div>
      </header>

      <div className="flex-1 pb-6">
        {suggestions.length > 0 && !suggestionsDismissed && (
          <div className="mx-4 mt-2 rounded-lg border border-border bg-surface-muted p-3">
            <div className="flex items-center gap-2">
              <Sparkles className="size-4 shrink-0 text-primary" aria-hidden />
              <span className="min-w-0 flex-1 text-caption font-medium text-muted-foreground">AI 建议（{suggestions.length}）</span>
              <button
                type="button"
                aria-label="收起建议"
                onClick={() => setSuggestionsDismissed(true)}
                className="flex size-8 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <div className="mt-1 space-y-1">
              {suggestions.map((suggestion) => (
                <button
                  key={suggestion.id}
                  type="button"
                  onClick={() => openSuggestion(suggestion)}
                  className="w-full rounded-md px-3 py-2 text-left active:bg-accent"
                >
                  <span className="flex items-start justify-between gap-2">
                    <span className="min-w-0 flex-1 text-body text-foreground">{suggestion.title}</span>
                    {suggestion.estimatedBytes > 0 && (
                      <span className="shrink-0 text-caption text-warning">{formatBytes(suggestion.estimatedBytes)}</span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">
                    {suggestionLabel(suggestion.kind)} · {suggestion.reason}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {items.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-6 text-center">
            <FolderOpen className="size-8 text-muted-foreground" aria-hidden />
            <p className="text-body text-muted-foreground">这个目录是空的</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="secondary" onClick={() => void importFiles()} loading={busy}>
                <Upload className="size-4" aria-hidden />
                导入文件
              </Button>
              <Button
                onClick={() => {
                  setNameDraft('')
                  setFolderDialog(true)
                }}
              >
                <FolderPlus className="size-4" aria-hidden />
                新建目录
              </Button>
            </div>
          </div>
        ) : (
          <ul>
            {items.map((node) => {
              const checked = selectedIds.has(node.id)
              return (
                <li key={node.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    draggable
                    onDragStart={(event: DragEvent<HTMLDivElement>) => {
                      event.dataTransfer.setData('text/plain', nodeFullPath(nodes, node))
                      event.dataTransfer.effectAllowed = 'copy'
                    }}
                    onPointerDown={(event) => handleRowPointerDown(event, node)}
                    onPointerUp={clearLongPress}
                    onPointerLeave={clearLongPress}
                    onPointerCancel={clearLongPress}
                    onClick={() => handleRowClick(node)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        handleRowClick(node)
                      }
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      openMenu(node)
                    }}
                    className={cn(
                      'list-row flex min-h-tap w-full cursor-pointer items-center gap-3 px-4 py-2.5 text-left active:bg-accent',
                      checked && 'bg-surface-muted',
                    )}
                  >
                    {selectedIds.size > 0 && (
                      <span className="flex size-7 shrink-0 items-center justify-center text-primary">
                        {checked ? <CheckCircle2 className="size-5" aria-hidden /> : <Circle className="size-5 text-muted-foreground" aria-hidden />}
                      </span>
                    )}
                    <NodeThumb node={node} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body text-foreground">{node.name}</span>
                      <span className="mt-0.5 block truncate text-caption text-muted-foreground">{nodeSubtitle(node)}</span>
                    </span>
                    {isEncryptedName(node.name) && <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                    {node.kind === 'file' && /\.apk$/i.test(node.name) && <Package className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <button
        type="button"
        aria-label="AI 文件助手"
        onClick={() => {
          setAiPrompt('')
          setAiPlan([])
          setAiSelected(new Set())
          setAiOpen(true)
        }}
        className="fixed right-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))] z-30 flex size-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg active:scale-95"
      >
        <Sparkles className="size-6" aria-hidden />
      </button>

      {drawerOpen && (
        <div className="fixed inset-0 z-40 flex">
          <button
            type="button"
            aria-label="关闭侧栏"
            onClick={() => setDrawerOpen(false)}
            className="absolute inset-0 bg-overlay/50"
          />
          <aside className="relative flex h-full w-[min(84vw,320px)] flex-col overflow-y-auto bg-surface pb-safe-bottom shadow-lg">
            <div className="flex items-center gap-2 px-4 pb-2 pt-3">
              <FolderOpen className="size-5 shrink-0 text-primary" aria-hidden />
              <span className="min-w-0 flex-1 text-title font-semibold text-foreground">位置</span>
            </div>

            <div>
              {shortcuts.map((shortcut) => {
                const Icon = shortcut.icon
                const active = shortcut.available && path === shortcut.path
                return (
                  <button
                    key={shortcut.label}
                    type="button"
                    onClick={() => {
                      setDrawerOpen(false)
                      if (!shortcut.available) {
                        toast({ title: '需要 Khy 客户端宿主与提权代理' })
                        return
                      }
                      navigatePath(shortcut.path)
                    }}
                    className={cn(
                      'list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent',
                      active && 'bg-surface-muted',
                    )}
                  >
                    <Icon className={cn('size-5 shrink-0', shortcut.available ? (active ? 'text-primary' : 'text-muted-foreground') : 'text-muted-foreground/50')} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className={cn('block text-body', shortcut.available ? 'text-foreground' : 'text-muted-foreground')}>{shortcut.label}</span>
                      {shortcut.subtitle && <span className="block text-caption text-muted-foreground">{shortcut.subtitle}</span>}
                    </span>
                    {shortcut.locked && <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                  </button>
                )
              })}
            </div>

            <div className="my-2 border-t border-border" />

            {bookmarks.length > 0 && (
              <>
                <p className="px-4 py-1 text-caption text-muted-foreground">书签</p>
                {bookmarks.map((id) => {
                  const node = nodes.find((item) => item.id === id)
                  if (!node) return null
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => {
                        setDrawerOpen(false)
                        openFolder(id)
                      }}
                      className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
                    >
                      <Bookmark className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-body text-foreground">{node.name}</span>
                    </button>
                  )
                })}
                <div className="my-2 border-t border-border" />
              </>
            )}

            {recentIds.length > 0 && (
              <>
                <p className="px-4 py-1 text-caption text-muted-foreground">最近访问</p>
                {recentIds.slice(0, 8).map((id) => {
                  const node = nodes.find((item) => item.id === id)
                  if (!node) return null
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => {
                        setDrawerOpen(false)
                        openFolder(id)
                      }}
                      className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
                    >
                      <History className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{folderPath(nodes, node.parentId)}/{node.name}</span>
                    </button>
                  )
                })}
                <div className="my-2 border-t border-border" />
              </>
            )}

            <button
              type="button"
              onClick={openTagsDialog}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <Tag className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">标签</span>
                <span className="block text-caption text-muted-foreground">跨目录的归类</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false)
                toast({ title: '需要 Khy 客户端宿主才能浏览应用数据' })
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <Database className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">应用数据浏览器</span>
                <span className="block text-caption text-muted-foreground">把偏好与配置解析成表格</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false)
                setScriptsOpen(true)
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <Zap className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">自动化脚本</span>
                <span className="block text-caption text-muted-foreground">录下来的操作流程</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false)
                toast({ title: '需要 Khy 客户端宿主才能查看容器应用' })
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <Package className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">容器应用</span>
                <span className="block text-caption text-muted-foreground">沙盒内的应用与数据</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false)
                setStatsOpen(true)
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <PieChart className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">存储分析</span>
                <span className="block text-caption text-muted-foreground">空间被什么占了</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false)
                toast({ title: '需要 Khy 客户端宿主才能管理应用' })
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-2.5 text-left active:bg-accent"
            >
              <AppWindow className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">系统应用管理</span>
                <span className="block text-caption text-muted-foreground">查看、冻结与卸载应用</span>
              </span>
            </button>

            <div className="mt-auto space-y-2 border-t border-border px-4 py-3">
              <div className="flex items-center gap-2 text-caption text-muted-foreground">
                <Shield className="size-4 shrink-0" aria-hidden />
                提权代理未启动（当前 App 身份）
              </div>
              <div className="flex items-center gap-2 text-caption text-success">
                <CheckCircle2 className="size-4 shrink-0" aria-hidden />
                存储权限已授予 · 浏览器本地工作区
              </div>
            </div>
          </aside>
        </div>
      )}

      {recording && (
        <div className="mx-4 mt-2 flex items-center gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-caption text-danger">
          <span className="size-2 animate-pulse rounded-full bg-danger" aria-hidden />
          录制中：接下来的文件操作会被收集成自动化脚本
        </div>
      )}

      <Dialog open={overflowOpen} onClose={() => setOverflowOpen(false)} title="更多操作">
        <div className="overflow-hidden rounded-md border border-border">
          {[
            { label: '终端', icon: Terminal, run: openTerminal },
            {
              label: recording ? '停止录制（录制中）' : '录制操作为脚本',
              icon: recording ? Square : Play,
              run: () => {
                setOverflowOpen(false)
                toggleRecording()
              },
            },
            {
              label: '新建',
              icon: Plus,
              run: () => {
                setOverflowOpen(false)
                setCreateOpen(true)
              },
            },
            {
              label: '排序',
              icon: ArrowUpDown,
              run: () => {
                setOverflowOpen(false)
                setSortOpen(true)
              },
            },
            {
              label: '刷新',
              icon: RefreshCw,
              run: () => {
                setOverflowOpen(false)
                setNodes(loadVfsNodes())
                setBookmarks(loadBookmarks())
                setRecentIds(loadRecentIds())
                toast({ title: '目录已刷新' })
              },
            },
            {
              label: '导入文件',
              icon: Upload,
              run: () => {
                setOverflowOpen(false)
                void importFiles()
              },
            },
          ].map((action) => {
            const Icon = action.icon
            return (
              <button
                key={action.label}
                type="button"
                onClick={action.run}
                className="list-row flex min-h-tap w-full items-center gap-3 py-3 text-left last:after:hidden active:bg-accent"
              >
                <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 text-body text-foreground">{action.label}</span>
              </button>
            )
          })}
        </div>
      </Dialog>

      <Dialog open={createOpen} onClose={() => setCreateOpen(false)} title="新建">
        <div className="overflow-hidden rounded-md border border-border">
          {[
            {
              label: '新建目录',
              icon: FolderPlus,
              run: () => {
                setCreateOpen(false)
                setNameDraft('')
                setFolderDialog(true)
              },
            },
            {
              label: '新建文本文件',
              icon: FilePlus,
              run: () => {
                setCreateOpen(false)
                setNameDraft('')
                setTextDraft('')
                setTextDialog(true)
              },
            },
            {
              label: '导入文件',
              icon: Upload,
              run: () => {
                setCreateOpen(false)
                void importFiles()
              },
            },
          ].map((action) => {
            const Icon = action.icon
            return (
              <button
                key={action.label}
                type="button"
                onClick={action.run}
                className="list-row flex min-h-tap w-full items-center gap-3 py-3 text-left last:after:hidden active:bg-accent"
              >
                <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 text-body text-foreground">{action.label}</span>
              </button>
            )
          })}
        </div>
      </Dialog>

      <Dialog
        open={!!contextMenu}
        onClose={() => setContextMenu(null)}
        title={contextTitle}
        description={contextDescription}
        footer={
          <Button variant="secondary" onClick={() => setContextMenu(null)}>
            取消
          </Button>
        }
      >
        <div className="max-h-[60dvh] overflow-y-auto">
          <div className="overflow-hidden rounded-md border border-border">
            {menuActions.map((action) => {
              const Icon = action.icon
              return (
                <button
                  key={action.label}
                  type="button"
                  onClick={action.run}
                  className="list-row flex min-h-tap w-full items-center gap-3 py-3 text-left last:after:hidden active:bg-accent"
                >
                  <Icon className={cn('size-5 shrink-0', action.danger ? 'text-danger' : 'text-muted-foreground')} aria-hidden />
                  <span className={cn('min-w-0 flex-1 text-body', action.danger ? 'text-danger' : 'text-foreground')}>{action.label}</span>
                </button>
              )
            })}
          </div>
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
              确定
            </Button>
          </>
        }
      >
        <Input autoFocus label="名称" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} placeholder="名称" />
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
              确定
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input autoFocus label="文件名" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} placeholder="新建文件.txt" />
          <Textarea label="内容" rows={6} value={textDraft} onChange={(event) => setTextDraft(event.target.value)} placeholder="写点什么…" />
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
              确定
            </Button>
          </>
        }
      >
        <Input autoFocus label="名称" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} placeholder="名称" />
      </Dialog>

      <Dialog
        open={!!deleteNodes}
        onClose={() => setDeleteNodes(null)}
        title={deleteNodes && deleteNodes.length > 1 ? `删除 ${deleteNodes.length} 项` : '删除'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteNodes(null)}>
              取消
            </Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              删除
            </Button>
          </>
        }
      >
        {deleteNodes && deleteNodes.length === 1 ? (
          <p className="text-body text-foreground">确定要删除「{deleteNodes[0].name}」吗？此操作不可撤销。</p>
        ) : (
          <div className="space-y-2">
            <ul className="max-h-[40dvh] overflow-y-auto rounded-md border border-border">
              {deleteNodes?.map((node) => (
                <li key={node.id} className="list-row flex items-center gap-2 px-3 py-2 text-body text-foreground">
                  {node.kind === 'folder' ? <Folder className="size-4 shrink-0" aria-hidden /> : <File className="size-4 shrink-0" aria-hidden />}
                  <span className="min-w-0 truncate">{node.name}</span>
                </li>
              ))}
            </ul>
            <p className="text-caption text-warning">目录会被连同内容一起删除，此操作不可撤销。</p>
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!targetDialog}
        onClose={() => setTargetDialog(null)}
        title={targetDialog?.mode === 'copy' ? '复制到' : targetDialog?.mode === 'move' ? '移动到' : '解压到'}
        description="选择目标目录"
        footer={
          <>
            <Button variant="secondary" onClick={() => setTargetDialog(null)}>
              取消
            </Button>
            <Button loading={busy || compressing} onClick={() => void runCopyOrMove()}>
              {targetDialog?.mode === 'copy' ? '复制到此处' : targetDialog?.mode === 'move' ? '移动到此处' : '解压'}
            </Button>
          </>
        }
      >
        <div className="max-h-[52dvh] space-y-2 overflow-y-auto">
          <button
            type="button"
            onClick={() => setTargetFolderId(null)}
            className={cn(
              'flex w-full items-center gap-2 rounded-md border px-3 py-2.5 text-left text-body active:bg-accent',
              targetFolderId === null ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-surface-muted text-foreground',
            )}
          >
            <Folder className="size-4 shrink-0" aria-hidden />
            {ROOT_NAME}
          </button>
          {folderOptions
            .filter((folder) => !forbiddenTargetIds.has(folder.id))
            .map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => setTargetFolderId(folder.id)}
                className={cn(
                  'flex w-full items-center gap-2 rounded-md border px-3 py-2.5 text-left active:bg-accent',
                  targetFolderId === folder.id ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-surface-muted text-foreground',
                )}
              >
                <Folder className="size-4 shrink-0" aria-hidden />
                <span className="min-w-0 flex-1 truncate text-caption">{folderPath(nodes, folder.id)}</span>
              </button>
            ))}
        </div>
      </Dialog>

      <Dialog
        open={!!previewNode}
        onClose={() => setPreviewNode(null)}
        title={previewNode?.name}
        description={previewNode ? formatBytes(previewNode.size) : undefined}
        footer={
          previewNode ? (
            <>
              {isEditableNode(previewNode) && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    const target = previewNode
                    setPreviewNode(null)
                    void openEdit(target)
                  }}
                >
                  <Pencil className="size-4" aria-hidden />
                  编辑
                </Button>
              )}
              {previewNode.kind === 'file' && (
                <Button variant="secondary" onClick={() => sendToChat(previewNode)}>
                  <MessageCircle className="size-4" aria-hidden />
                  发送到对话
                </Button>
              )}
              <Button variant="secondary" onClick={() => setPreviewNode(null)}>
                关闭
              </Button>
            </>
          ) : null
        }
      >
        {previewNode && (
          <div>
            {previewNode.text !== undefined ? (
              <pre className="max-h-[52dvh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-muted p-3 font-mono text-caption text-foreground">
                {previewNode.text || '（空文件）'}
              </pre>
            ) : previewUrl ? (
              isImageNode(previewNode) ? (
                <button
                  type="button"
                  className="w-full active:opacity-80"
                  onClick={() => setImageDialog({ name: previewNode.name, url: previewUrl })}
                >
                  <img src={previewUrl} alt={previewNode.name} className="max-h-[56dvh] w-full rounded-md object-contain" />
                </button>
              ) : (
                <div className="space-y-3">
                  <p className="text-body text-muted-foreground">该文件已保存在本机工作区，可下载后用其他应用打开。</p>
                  <a
                    href={previewUrl}
                    download={previewNode.name}
                    className="inline-flex min-h-tap items-center justify-center gap-2 rounded-md bg-primary px-4 text-body font-medium text-primary-foreground"
                  >
                    <Download className="size-4" aria-hidden />
                    下载文件
                  </a>
                </div>
              )
            ) : (
              <p className="text-body text-muted-foreground">正在读取文件…</p>
            )}
          </div>
        )}
      </Dialog>

      <Dialog open={!!imageDialog} onClose={() => setImageDialog(null)} title={imageDialog?.name} footer={<Button variant="secondary" onClick={() => setImageDialog(null)}>关闭</Button>}>
        {imageDialog && <img src={imageDialog.url} alt={imageDialog.name} className="max-h-[60dvh] w-full rounded-md object-contain" />}
      </Dialog>

      <Dialog
        open={!!editNode}
        onClose={() => setEditNode(null)}
        title={editNode ? `编辑 ${editNode.name}` : '编辑'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setEditNode(null)}>
              取消
            </Button>
            <Button onClick={saveEdit}>保存</Button>
          </>
        }
      >
        <Textarea rows={12} value={editDraft} onChange={(event) => setEditDraft(event.target.value)} className="font-mono" />
      </Dialog>

      <Dialog
        open={!!propsNode}
        onClose={() => setPropsNode(null)}
        title={propsNode?.name}
        description="属性"
        footer={
          <Button variant="secondary" onClick={() => setPropsNode(null)}>
            关闭
          </Button>
        }
      >
        {propsNode && (
          <dl className="space-y-3">
            {[
              ['路径', nodeFullPath(nodes, propsNode)],
              ['类型', propsNode.kind === 'folder' ? '目录' : '文件'],
              ['大小', propsNode.kind === 'folder' ? '—' : formatBytes(propsNode.size)],
              ['权限', '—（浏览器工作区）'],
              ['属主', '—'],
              ['SELinux', '—（当前通道取不到标签）'],
              ['类型标识', propsNode.mime || '—'],
              ['SHA-256', propsNode.kind === 'folder' ? '—' : propsDigest],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-caption text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 break-all text-body text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </Dialog>

      <Dialog
        open={!!apkInfoNode}
        onClose={() => setApkInfoNode(null)}
        title={apkInfoNode?.name}
        description="APK 信息"
        footer={
          <Button variant="secondary" onClick={() => setApkInfoNode(null)}>
            关闭
          </Button>
        }
      >
        {apkInfoNode && (
          <dl className="space-y-3">
            {[
              ['文件名', apkInfoNode.name],
              ['大小', formatBytes(apkInfoNode.size)],
              ['类型标识', apkInfoNode.mime || 'application/vnd.android.package-archive'],
              ['说明', '解析包名、版本与权限信息需要 Khy 客户端宿主。'],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="text-caption text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 break-all text-body text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </Dialog>

      <Dialog open={sortOpen} onClose={() => setSortOpen(false)} title="排序方式">
        <div className="space-y-2">
          {([
            ['name', '按名称'],
            ['size', '按大小'],
            ['time', '按修改时间'],
            ['type', '按类型'],
          ] as Array<[VfsSort['by'], string]>).map(([by, label]) => (
            <button
              key={by}
              type="button"
              onClick={() => setSort((current) => ({ ...current, by }))}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-md border px-3 py-2.5 text-left text-body active:bg-accent',
                sort.by === by ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-surface-muted text-foreground',
              )}
            >
              {label}
              {sort.by === by && <span className="text-caption">{sort.asc ? '升序' : '降序'}</span>}
            </button>
          ))}
          <Button variant="secondary" block onClick={() => setSort((current) => ({ ...current, asc: !current.asc }))}>
            {sort.asc ? '切换为降序' : '切换为升序'}
          </Button>
          <Button block onClick={() => setSortOpen(false)}>
            完成
          </Button>
        </div>
      </Dialog>

      <Dialog
        open={statsOpen}
        onClose={() => setStatsOpen(false)}
        title="存储分析"
        description={`${fileCount} 个文件 · ${folderCount} 个目录 · 共 ${formatBytes(totalSize)}`}
        footer={<Button onClick={() => setStatsOpen(false)}>关闭</Button>}
      >
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            {stats.byCategory.map(([name, item]) => (
              <div key={name} className="rounded-md bg-surface-muted p-3">
                <p className="text-caption text-muted-foreground">{name}</p>
                <p className="mt-0.5 text-body font-medium text-foreground">{formatBytes(item.size)}</p>
                <p className="text-caption text-muted-foreground">{item.count} 个文件</p>
              </div>
            ))}
          </div>
          <div>
            <p className="pb-1 text-caption font-medium text-muted-foreground">最大的文件</p>
            {stats.largest.length === 0 ? (
              <p className="text-caption text-muted-foreground">还没有文件。</p>
            ) : (
              <ul className="space-y-1">
                {stats.largest.map((node) => (
                  <li key={node.id} className="flex items-center justify-between gap-2 rounded-md bg-surface-muted px-3 py-2 text-caption">
                    <span className="min-w-0 truncate text-foreground">{node.name}</span>
                    <span className="shrink-0 text-muted-foreground">{formatBytes(node.size)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Dialog>

      <Dialog
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        title="在当前目录搜索"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSearchOpen(false)}>
              取消
            </Button>
            <Button onClick={submitSearch}>搜索</Button>
          </>
        }
      >
        <Input
          autoFocus
          value={searchDraft}
          onChange={(event) => setSearchDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              submitSearch()
            }
          }}
          placeholder="文件名包含…"
        />
      </Dialog>

      <Dialog
        open={!!searchResults}
        onClose={() => setSearchResults(null)}
        title={`搜索结果（${searchResults?.length ?? 0}）`}
        footer={<Button variant="secondary" onClick={() => setSearchResults(null)}>关闭</Button>}
      >
        <ul className="max-h-[52dvh] overflow-y-auto">
          {searchResults?.map((node) => {
            const Icon = nodeIcon(node)
            return (
              <li key={node.id}>
                <button
                  type="button"
                  onClick={() => openSearchResult(node)}
                  className="list-row flex min-h-tap w-full items-center gap-3 py-2.5 text-left active:bg-accent"
                >
                  <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body text-foreground">{node.name}</span>
                    <span className="block truncate text-caption text-muted-foreground">{nodeFullPath(nodes, node)}</span>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </Dialog>

      <Dialog
        open={!!archive && !targetDialog}
        onClose={() => setArchive(null)}
        title={archive?.node.name}
        description={
          archive
            ? `共 ${archive.entries.length} 项 · ${archive.entries.reduce((sum, entry) => sum + entry.data.length, 0)} 字节（${archive.format}）`
            : undefined
        }
        footer={
          <>
            <Button variant="secondary" onClick={() => setArchive(null)}>
              关闭
            </Button>
            <Button
              disabled={compressing}
              onClick={() => {
                setArchiveSelected(archiveSelected)
                openTargetDialog('extract', [])
              }}
            >
              {archiveSelected.size === 0 ? '全部解压' : `解压 ${archiveSelected.size} 项`}
            </Button>
          </>
        }
      >
        <ul className="max-h-[52dvh] overflow-y-auto">
          {archive?.entries.map((entry) => {
            const selected = archiveSelected.has(entry.path)
            return (
              <li key={entry.path}>
                <button
                  type="button"
                  onClick={() =>
                    setArchiveSelected((current) => {
                      const next = new Set(current)
                      if (next.has(entry.path)) next.delete(entry.path)
                      else next.add(entry.path)
                      return next
                    })
                  }
                  className="list-row flex min-h-tap w-full items-center gap-2 py-2 text-left active:bg-accent"
                >
                  {selected ? <CheckCircle2 className="size-5 shrink-0 text-primary" aria-hidden /> : <Circle className="size-5 shrink-0 text-muted-foreground" aria-hidden />}
                  <File className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">{entry.path}</span>
                  <span className="shrink-0 text-caption text-muted-foreground">{formatBytes(entry.data.length)}</span>
                </button>
              </li>
            )
          })}
        </ul>
      </Dialog>

      <Dialog
        open={!!compressDialog}
        onClose={() => setCompressDialog(null)}
        title={compressDialog?.format === 'tar.gz' ? '压缩为 TAR.GZ' : '压缩为 ZIP'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCompressDialog(null)}>
              取消
            </Button>
            <Button loading={compressing} disabled={!compressDialog?.name.trim()} onClick={() => void runCompress()}>
              确定
            </Button>
          </>
        }
      >
        <Input
          autoFocus
          label="压缩为"
          value={compressDialog?.name ?? ''}
          onChange={(event) =>
            setCompressDialog((current) => (current ? { ...current, name: event.target.value } : current))
          }
        />
      </Dialog>

      <Dialog
        open={!!cryptDialog}
        onClose={() => setCryptDialog(null)}
        title={cryptDialog?.mode === 'encrypt' ? '设置密码' : '输入密码'}
        description={cryptDialog?.mode === 'encrypt' ? '加密为 .khyenc 归档' : '解密 .khyenc 归档'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCryptDialog(null)}>
              取消
            </Button>
            <Button loading={compressing} onClick={() => void runCrypt()}>
              确定
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            autoFocus
            type="password"
            label="密码"
            value={cryptDialog?.password ?? ''}
            onChange={(event) =>
              setCryptDialog((current) => (current ? { ...current, password: event.target.value, error: '' } : current))
            }
            placeholder="密码"
          />
          {cryptDialog?.mode === 'encrypt' && (
            <Input
              type="password"
              label="再输一遍"
              value={cryptDialog.confirm}
              onChange={(event) =>
                setCryptDialog((current) => (current ? { ...current, confirm: event.target.value, error: '' } : current))
              }
              placeholder="再输一遍"
            />
          )}
          {cryptDialog?.error && <p className="text-caption text-danger">{cryptDialog.error}</p>}
        </div>
      </Dialog>

      <Dialog
        open={!!tagNode}
        onClose={() => setTagNode(null)}
        title="加标签"
        footer={
          <>
            <Button variant="secondary" onClick={() => setTagNode(null)}>
              取消
            </Button>
            <Button disabled={!tagDraft.trim()} onClick={saveTag}>
              确定
            </Button>
          </>
        }
      >
        <Input autoFocus label="标签名称" value={tagDraft} onChange={(event) => setTagDraft(event.target.value)} placeholder="例如 工作、照片" />
        {tagNode && <p className="mt-2 text-caption text-muted-foreground">{nodeFullPath(nodes, tagNode)}</p>}
      </Dialog>

      <Dialog
        open={tagsOpen}
        onClose={() => setTagsOpen(false)}
        title="标签"
        description="跨目录的归类"
        footer={<Button variant="secondary" onClick={() => setTagsOpen(false)}>关闭</Button>}
      >
        {Object.keys(tags).length === 0 ? (
          <p className="text-body text-muted-foreground">还没有标签。长按文件即可「加标签」。</p>
        ) : (
          <div className="max-h-[52dvh] space-y-3 overflow-y-auto">
            {Object.entries(tags).map(([filePath, labels]) => (
              <button
                key={filePath}
                type="button"
                onClick={() => {
                  const target = nodes.find((node) => nodeFullPath(nodes, node) === filePath)
                  setTagsOpen(false)
                  if (!target) {
                    toast({ title: '标签对应的文件已不存在' })
                    return
                  }
                  if (target.kind === 'folder') openFolder(target.id)
                  else openFolder(target.parentId)
                }}
                className="w-full rounded-md border border-border bg-surface-muted px-3 py-2 text-left active:bg-accent"
              >
                <span className="flex flex-wrap gap-1">
                  {labels.map((label) => (
                    <span key={label} className="rounded-full bg-primary/10 px-2 py-0.5 text-caption text-primary">
                      {label}
                    </span>
                  ))}
                </span>
                <span className="mt-1 block truncate text-caption text-muted-foreground">{filePath}</span>
              </button>
            ))}
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!batchRename}
        onClose={() => setBatchRename(null)}
        title={batchRename ? `批量重命名（${batchRename.targets.length} 项）` : '批量重命名'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setBatchRename(null)}>
              取消
            </Button>
            <Button onClick={applyBatchRename}>重命名 {batchRename?.targets.length ?? 0} 项</Button>
          </>
        }
      >
        {batchRename && (
          <div className="space-y-3">
            <div className="flex gap-2">
              {(['template', 'regex'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setBatchRename((current) => (current ? { ...current, mode } : current))}
                  className={cn(
                    'rounded-full border px-3 py-1 text-caption active:bg-accent',
                    batchRename.mode === mode ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground',
                  )}
                >
                  {mode === 'template' ? '模板' : '正则'}
                </button>
              ))}
            </div>
            {batchRename.mode === 'template' ? (
              <>
                <Input
                  label="模板"
                  hint="例：{name}_{n} 或 {date:yyyyMMdd}_{n}"
                  value={batchRename.template}
                  onChange={(event) => setBatchRename((current) => (current ? { ...current, template: event.target.value } : current))}
                  placeholder="例：{name}_{n}"
                />
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    label="起始序号"
                    inputMode="numeric"
                    value={batchRename.startIndex}
                    onChange={(event) => setBatchRename((current) => (current ? { ...current, startIndex: event.target.value } : current))}
                  />
                  <Input
                    label="步长"
                    inputMode="numeric"
                    value={batchRename.step}
                    onChange={(event) => setBatchRename((current) => (current ? { ...current, step: event.target.value } : current))}
                  />
                </div>
                <label className="flex items-center gap-2 text-body text-foreground">
                  <input
                    type="checkbox"
                    checked={batchRename.keepExtension}
                    onChange={(event) => setBatchRename((current) => (current ? { ...current, keepExtension: event.target.checked } : current))}
                  />
                  保留原扩展名
                </label>
              </>
            ) : (
              <>
                <Input
                  label="查找"
                  hint="正则表达式"
                  value={batchRename.search}
                  onChange={(event) => setBatchRename((current) => (current ? { ...current, search: event.target.value } : current))}
                  placeholder="正则表达式"
                />
                <Input
                  label="替换为"
                  hint="例：Photo_$1"
                  value={batchRename.replace}
                  onChange={(event) => setBatchRename((current) => (current ? { ...current, replace: event.target.value } : current))}
                  placeholder="例：Photo_$1"
                />
              </>
            )}
            <div>
              <p className="pb-1 text-caption text-muted-foreground">预览</p>
              <ul className="max-h-[24dvh] space-y-1 overflow-y-auto rounded-md bg-surface-muted p-2">
                {batchRename.targets.slice(0, 12).map((node, index) => (
                  <li key={node.id} className="flex items-center gap-2 text-caption">
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{node.name}</span>
                    <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-foreground">{computeBatchName(batchRename, node, index)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!suggestionOpen}
        onClose={() => setSuggestionOpen(null)}
        title={suggestionOpen?.suggestion.title}
        description={suggestionOpen?.suggestion.reason}
        footer={
          <>
            <Button variant="secondary" onClick={() => setSuggestionOpen(null)}>
              取消
            </Button>
            <Button variant="danger" disabled={!suggestionOpen || suggestionOpen.selected.size === 0} onClick={() => void cleanSuggestion()}>
              清理选中的 {suggestionOpen?.selected.size ?? 0} 项
            </Button>
          </>
        }
      >
        <ul className="max-h-[44dvh] overflow-y-auto">
          {suggestionOpen &&
            items
              .filter((node) => suggestionOpen.suggestion.targets.includes(node.id))
              .map((node) => {
                const selected = suggestionOpen.selected.has(node.id)
                return (
                  <li key={node.id}>
                    <button
                      type="button"
                      onClick={() =>
                        setSuggestionOpen((current) => {
                          if (!current) return current
                          const next = new Set(current.selected)
                          if (next.has(node.id)) next.delete(node.id)
                          else next.add(node.id)
                          return { ...current, selected: next }
                        })
                      }
                      className="list-row flex min-h-tap w-full items-center gap-2 py-2 text-left active:bg-accent"
                    >
                      {selected ? <CheckCircle2 className="size-5 shrink-0 text-primary" aria-hidden /> : <Circle className="size-5 shrink-0 text-muted-foreground" aria-hidden />}
                      <span className="min-w-0 flex-1 truncate text-body text-foreground">{node.name}</span>
                      <span className="shrink-0 text-caption text-muted-foreground">{formatBytes(node.size)}</span>
                    </button>
                  </li>
                )
              })}
        </ul>
      </Dialog>

      <Dialog
        open={terminalOpen}
        onClose={() => setTerminalOpen(false)}
        title="终端"
        description={folderPath(nodes, terminalCwdId)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setTerminalLines([])}>
              <Eraser className="size-4" aria-hidden />
              清空
            </Button>
            <Button variant="secondary" onClick={() => setTerminalOpen(false)}>
              关闭
            </Button>
            <Button onClick={() => void runTerminalCommand(terminalInput)}>
              <Play className="size-4" aria-hidden />
              执行
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="max-h-[38dvh] overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-muted p-3 font-mono text-caption text-foreground">
            {terminalLines.length === 0 ? (
              <span className="text-muted-foreground">（终端输出会显示在这里）</span>
            ) : (
              terminalLines.map((line, index) => <div key={`${index}-${line}`}>{line}</div>)
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="shrink-0 font-mono text-caption text-muted-foreground">$</span>
            <input
              value={terminalInput}
              onChange={(event) => setTerminalInput(event.target.value)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault()
                const dropped = event.dataTransfer.getData('text/plain')
                if (dropped) setTerminalInput((current) => `${current}${current.endsWith(' ') || current.length === 0 ? '' : ' '}${dropped}`)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void runTerminalCommand(terminalInput)
                }
              }}
              placeholder="输入命令"
              aria-label="输入命令"
              className={cn(FIELD_BASE, 'min-h-tap min-w-0 flex-1 font-mono')}
            />
          </div>
          <p className="text-caption text-muted-foreground">支持 help / pwd / ls / cd / cat / mkdir / touch / rm / echo / clear；可从文件列表拖动路径到输入框。</p>
        </div>
      </Dialog>

      <Dialog
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        title="AI 文件助手"
        description={`当前目录 ${folderPath(nodes, currentId)}${selectedIds.size > 0 ? ` · 已选 ${selectedIds.size} 项` : ''}`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setAiOpen(false)}>
              取消
            </Button>
            <Button variant="secondary" disabled={!aiPrompt.trim()} onClick={generateAiPlan}>
              生成计划
            </Button>
            <Button disabled={aiSelected.size === 0} onClick={() => void runAiPlan()}>
              执行 {aiSelected.size} 项
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            autoFocus
            value={aiPrompt}
            onChange={(event) => setAiPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                generateAiPlan()
              }
            }}
            placeholder="例如：把上周下载的 PDF 全部移到 Documents/Work"
          />
          <p className="text-caption text-muted-foreground">
            基于本地规则生成文件操作计划，执行前可逐项确认；复杂语义可在设置中配置模型后继续增强。
          </p>
          <div className="flex flex-wrap gap-2">
            {['新建目录 整理', '清理临时文件', '把全部文件移动到 归档'].map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => setAiPrompt(example)}
                className="rounded-full border border-border px-3 py-1 text-caption text-muted-foreground active:bg-accent"
              >
                {example}
              </button>
            ))}
          </div>
          {aiPlan.length > 0 && (
            <ul className="max-h-[32dvh] overflow-y-auto rounded-md border border-border">
              {aiPlan.map((step) => {
                const selected = aiSelected.has(step.id)
                return (
                  <li key={step.id}>
                    <button
                      type="button"
                      onClick={() =>
                        setAiSelected((current) => {
                          const next = new Set(current)
                          if (next.has(step.id)) next.delete(step.id)
                          else next.add(step.id)
                          return next
                        })
                      }
                      className="list-row flex min-h-tap w-full items-center gap-2 px-3 py-2 text-left active:bg-accent"
                    >
                      {selected ? <CheckCircle2 className="size-5 shrink-0 text-primary" aria-hidden /> : <Circle className="size-5 shrink-0 text-muted-foreground" aria-hidden />}
                      <span className="min-w-0 flex-1 text-body text-foreground">{step.label}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </Dialog>

      <Dialog
        open={saveScriptOpen}
        onClose={() => setSaveScriptOpen(false)}
        title="保存自动化脚本"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSaveScriptOpen(false)}>
              取消
            </Button>
            <Button disabled={!scriptName.trim()} onClick={saveRecordedScript}>
              保存
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input autoFocus label="脚本名称" value={scriptName} onChange={(event) => setScriptName(event.target.value)} />
          <div>
            <p className="pb-1 text-caption text-muted-foreground">录制的步骤</p>
            <ul className="max-h-[32dvh] space-y-1 overflow-y-auto rounded-md bg-surface-muted p-2 text-caption text-foreground">
              {recordedSteps.map((step, index) => (
                <li key={`${index}-${step}`}>{step}</li>
              ))}
            </ul>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={scriptsOpen}
        onClose={() => setScriptsOpen(false)}
        title="自动化脚本"
        description="录下来的操作流程"
        footer={<Button variant="secondary" onClick={() => setScriptsOpen(false)}>关闭</Button>}
      >
        {scripts.length === 0 ? (
          <p className="text-body text-muted-foreground">还没有自动化脚本。在「更多 → 录制操作为脚本」开始录制。</p>
        ) : (
          <ul className="max-h-[52dvh] space-y-2 overflow-y-auto">
            {scripts.map((script) => (
              <li key={script.id} className="rounded-md border border-border bg-surface-muted p-3">
                <p className="text-body font-medium text-foreground">{script.name}</p>
                <p className="mt-0.5 text-caption text-muted-foreground">
                  {script.steps.length} 个步骤 · {formatDateTime(new Date(script.createdAt).toISOString())}
                </p>
                <ul className="mt-2 space-y-0.5">
                  {script.steps.map((step, index) => (
                    <li key={`${script.id}-${index}`} className="text-caption text-muted-foreground">
                      {index + 1}. {step.description}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Dialog>
    </div>
  )
}
