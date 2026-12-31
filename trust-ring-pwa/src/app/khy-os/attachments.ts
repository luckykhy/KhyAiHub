import { storage } from '@/shared/lib/storage'

import { blobToDataUrl, dataUrlToBytes, decodeTextBytes } from './bytes'
import { readBlobData, saveBlobData } from './blobStore'
import { guessMime, isTextMime, loadVfsNodes, readNodeDataUrl, textToDataUrl, type VfsNode } from './vfs'

export interface ChatAttachment {
  id: string
  name: string
  size: number
  mime: string
  kind: 'image' | 'file'
  text?: string
  previewKey?: string
  previewUrl?: string
  path?: string
  fromWorkspace?: boolean
}

const PENDING_ATTACHMENT_KEY = 'khy-os.chat.pending-attachment.v1'
const MAX_ATTACHMENT_TEXT = 20000
const MAX_PERSISTED_TEXT = 12000

export function newAttachmentId(): string {
  return `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

export function setPendingAttachment(nodeId: string): void {
  storage.set(PENDING_ATTACHMENT_KEY, nodeId)
}

export function consumePendingAttachment(): string {
  const nodeId = storage.get<string>(PENDING_ATTACHMENT_KEY, '')
  if (nodeId) storage.remove(PENDING_ATTACHMENT_KEY)
  return nodeId
}

export async function buildAttachmentFromPath(
  path: string,
  name: string,
  declaredSize: number,
  typeHint = 'file',
): Promise<ChatAttachment | null> {
  const id = newAttachmentId()
  let mime = guessMime(name)
  let size = declaredSize
  let dataUrl: string | null = null
  let text: string | undefined
  try {
    const response = await fetch(path)
    if (response.ok) {
      mime = response.headers.get('content-type') || mime
      const blob = await response.blob()
      size = blob.size || size
      dataUrl = await blobToDataUrl(blob)
      const bytes = dataUrl ? dataUrlToBytes(dataUrl) : null
      if (bytes && isTextMime(mime, name)) {
        const decoded = decodeTextBytes(bytes)
        if (decoded !== null) text = decoded.slice(0, MAX_ATTACHMENT_TEXT)
      }
    }
  } catch {
    // 虚拟媒体地址取不到字节时仍保留元数据
  }
  const kind: 'image' | 'file' = typeHint === 'image' || mime.startsWith('image/') ? 'image' : 'file'
  if (kind === 'image' && dataUrl) {
    await saveBlobData(id, dataUrl)
    return { id, name, size, mime, kind, previewKey: id, previewUrl: dataUrl, path }
  }
  if (text !== undefined) {
    return { id, name, size, mime, kind, text, path }
  }
  if (dataUrl) {
    await saveBlobData(id, dataUrl)
    return { id, name, size, mime, kind, previewKey: id, path }
  }
  return { id, name, size, mime, kind, path }
}

export async function buildAttachmentFromWorkspace(nodeId: string): Promise<ChatAttachment | null> {
  const nodes = loadVfsNodes()
  const node = nodes.find((item) => item.id === nodeId && item.kind === 'file')
  if (!node) return null
  return await buildAttachmentFromVfs(node)
}

export async function buildAttachmentFromVfs(node: VfsNode): Promise<ChatAttachment | null> {
  if (node.kind !== 'file') return null
  const id = newAttachmentId()
  const mime = node.mime || guessMime(node.name)
  const kind: 'image' | 'file' = mime.startsWith('image/') ? 'image' : 'file'
  if (kind === 'image') {
    const dataUrl = await readNodeDataUrl(node)
    if (dataUrl) await saveBlobData(id, dataUrl)
    return {
      id,
      name: node.name,
      size: node.size,
      mime,
      kind,
      ...(dataUrl ? { previewKey: id, previewUrl: dataUrl } : {}),
      fromWorkspace: true,
    }
  }
  let text: string | undefined = node.text
  if (text === undefined) {
    const dataUrl = await readNodeDataUrl(node)
    const bytes = dataUrl ? dataUrlToBytes(dataUrl) : null
    const decoded = bytes ? decodeTextBytes(bytes) : null
    if (decoded !== null) text = decoded.slice(0, MAX_ATTACHMENT_TEXT)
  }
  return {
    id,
    name: node.name,
    size: node.size,
    mime,
    kind,
    ...(text !== undefined ? { text } : {}),
    fromWorkspace: true,
  }
}

export function attachmentFileNotes(attachments: ChatAttachment[]): string {
  const notes: string[] = []
  let budget = MAX_ATTACHMENT_TEXT
  for (const attachment of attachments) {
    if (attachment.kind === 'image') continue
    if (attachment.text !== undefined) {
      const part = attachment.text.slice(0, Math.max(0, budget))
      budget -= part.length
      notes.push(`附件「${attachment.name}」文本：\n${part}${attachment.text.length > part.length ? '\n[附件文本已截断]' : ''}`)
    } else if (attachment.mime === 'application/zip' || /\.(zip|rar|7z|tar|gz)$/i.test(attachment.name)) {
      notes.push(`压缩包「${attachment.name}」：${attachment.mime}，${attachment.size} bytes；未自动解压。`)
    } else {
      notes.push(`附件「${attachment.name}」：${attachment.mime}，${attachment.size} bytes${attachment.path ? `，路径：${attachment.path}` : ''}`)
    }
  }
  const joined = notes.join('\n')
  return joined.length > MAX_ATTACHMENT_TEXT ? `${joined.slice(0, MAX_ATTACHMENT_TEXT)}\n[附件说明已截断]` : joined
}

export function stripAttachmentsForStorage(attachments?: ChatAttachment[]): ChatAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined
  return attachments.map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    size: attachment.size,
    mime: attachment.mime,
    kind: attachment.kind,
    ...(attachment.text !== undefined ? { text: attachment.text.slice(0, MAX_PERSISTED_TEXT) } : {}),
    ...(attachment.previewKey ? { previewKey: attachment.previewKey } : {}),
    ...(attachment.path ? { path: attachment.path } : {}),
    ...(attachment.fromWorkspace ? { fromWorkspace: true } : {}),
  }))
}

export async function resolveAttachmentImage(attachment: ChatAttachment): Promise<string | null> {
  if (attachment.previewUrl) return attachment.previewUrl
  if (attachment.previewKey) {
    const stored = await readBlobData(attachment.previewKey)
    if (stored) return stored
  }
  if (attachment.path) {
    try {
      const response = await fetch(attachment.path)
      if (response.ok) return await blobToDataUrl(await response.blob())
    } catch {
      return null
    }
  }
  return null
}

export function attachmentPreviewDataUrl(text: string): string {
  return textToDataUrl(text)
}
