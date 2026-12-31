import { storage } from '@/shared/lib/storage'

import { blobToDataUrl, bytesToDataUrl, dataUrlToBytes } from './bytes'
import { readBlobData } from './blobStore'

export interface VfsNode {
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

export interface VfsSort {
  by: 'name' | 'size' | 'time' | 'type'
  asc: boolean
}

export const FILES_STORAGE_KEY = 'khy-os.files.v1'
export const BOOKMARK_STORAGE_KEY = 'khy-os.files.bookmarks.v1'
export const RECENT_STORAGE_KEY = 'khy-os.files.recent.v1'
export const SORT_STORAGE_KEY = 'khy-os.files.sort.v1'
export const ROOT_NAME = '/khy-os'
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024

export function newVfsId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export function loadVfsNodes(): VfsNode[] {
  const raw = storage.get<VfsNode[]>(FILES_STORAGE_KEY, [])
  return Array.isArray(raw) ? raw.filter((node) => node && typeof node.id === 'string' && typeof node.name === 'string') : []
}

export function saveVfsNodes(nodes: VfsNode[]): void {
  storage.set(FILES_STORAGE_KEY, nodes)
}

export function loadBookmarks(): string[] {
  const raw = storage.get<string[]>(BOOKMARK_STORAGE_KEY, [])
  return Array.isArray(raw) ? raw : []
}

export function saveBookmarks(ids: string[]): void {
  storage.set(BOOKMARK_STORAGE_KEY, ids)
}

export function loadRecentIds(): string[] {
  const raw = storage.get<string[]>(RECENT_STORAGE_KEY, [])
  return Array.isArray(raw) ? raw : []
}

export function saveRecentIds(ids: string[]): void {
  storage.set(RECENT_STORAGE_KEY, ids.slice(0, 20))
}

export function loadVfsSort(): VfsSort {
  const raw = storage.get<Partial<VfsSort>>(SORT_STORAGE_KEY, {})
  const by = raw.by === 'size' || raw.by === 'time' || raw.by === 'type' ? raw.by : 'name'
  return { by, asc: raw.asc !== false }
}

export function saveVfsSort(sort: VfsSort): void {
  storage.set(SORT_STORAGE_KEY, sort)
}

export function folderPath(nodes: VfsNode[], folderId: string | null): string {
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

export function nodeFullPath(nodes: VfsNode[], node: VfsNode): string {
  const base = folderPath(nodes, node.parentId)
  return `${base}/${node.name}`
}

export function collectSubtree(nodes: VfsNode[], rootId: string): VfsNode[] {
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

export function isTextMime(mime: string, name: string): boolean {
  if (mime.startsWith('text/')) return true
  return /\.(txt|md|json|js|ts|tsx|css|html|xml|yml|yaml|csv|log)$/i.test(name)
}

export function guessMime(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return `image/${ext === 'jpg' ? 'jpeg' : ext}`
  if (ext === 'txt' || ext === 'log') return 'text/plain'
  if (ext === 'md') return 'text/markdown'
  if (ext === 'json') return 'application/json'
  if (['html', 'htm'].includes(ext)) return 'text/html'
  if (['js', 'mjs'].includes(ext)) return 'text/javascript'
  if (ext === 'ts' || ext === 'tsx') return 'text/typescript'
  if (ext === 'css') return 'text/css'
  if (ext === 'csv') return 'text/csv'
  if (ext === 'zip') return 'application/zip'
  if (['mp4', 'webm', 'mov'].includes(ext)) return `video/${ext === 'mov' ? 'quicktime' : ext}`
  if (['mp3', 'wav', 'ogg', 'm4a'].includes(ext)) return `audio/${ext}`
  if (ext === 'pdf') return 'application/pdf'
  return 'application/octet-stream'
}

export function uniqueName(existingNames: string[], name: string): string {
  if (!existingNames.includes(name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let index = 1
  while (existingNames.includes(`${base} (${index})${ext}`)) index += 1
  return `${base} (${index})${ext}`
}

export function textToDataUrl(text: string, mime = 'text/plain'): string {
  return bytesToDataUrl(new TextEncoder().encode(text), mime)
}

export async function readNodeBytes(node: VfsNode): Promise<Uint8Array | null> {
  if (node.kind !== 'file') return null
  if (node.text !== undefined) return new TextEncoder().encode(node.text)
  if (node.url) {
    try {
      const response = await fetch(node.url)
      if (response.ok) return new Uint8Array(await response.arrayBuffer())
    } catch {
      // 继续尝试本机 blob
    }
  }
  const dataUrl = await readBlobData(node.id)
  return dataUrl ? dataUrlToBytes(dataUrl) : null
}

export async function readNodeDataUrl(node: VfsNode): Promise<string | null> {
  if (node.kind !== 'file') return null
  if (node.text !== undefined) return textToDataUrl(node.text, node.mime ?? 'text/plain')
  if (node.url) {
    try {
      const response = await fetch(node.url)
      if (response.ok) return await blobToDataUrl(await response.blob())
    } catch {
      // 继续尝试本机 blob
    }
  }
  return await readBlobData(node.id)
}
