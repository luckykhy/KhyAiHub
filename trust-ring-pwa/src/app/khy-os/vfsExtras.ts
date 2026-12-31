import { storage } from '@/shared/lib/storage'

import type { VfsNode } from './vfs'

export const TAGS_STORAGE_KEY = 'khy-os.files.tags.v1'
export const SCRIPTS_STORAGE_KEY = 'khy-os.files.scripts.v1'

export type SuggestionKind = 'duplicates' | 'largeFiles' | 'staleFiles' | 'installPackages' | 'tempFiles'

export interface VfsSuggestion {
  id: string
  kind: SuggestionKind
  title: string
  reason: string
  targets: string[]
  estimatedBytes: number
}

const LARGE_FILE_BYTES = 100 * 1024 * 1024
const STALE_DAYS = 90
const TEMP_EXTENSIONS = new Set(['.tmp', '.temp', '.part', '.crdownload', '.download'])
const PACKAGE_EXTENSIONS = new Set(['.apk', '.apkm', '.apks'])

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  if (index <= 0 || index === name.length - 1) return ''
  return name.slice(index).toLowerCase()
}

export function suggestionLabel(kind: SuggestionKind): string {
  switch (kind) {
    case 'duplicates':
      return '疑似重复'
    case 'largeFiles':
      return '占地方'
    case 'staleFiles':
      return '很久没动'
    case 'installPackages':
      return '安装包'
    case 'tempFiles':
      return '临时文件'
  }
}

export function buildSuggestions(nodes: VfsNode[], now = Date.now()): VfsSuggestion[] {
  const files = nodes.filter((node) => node.kind === 'file')
  const suggestions: VfsSuggestion[] = []

  const groups = new Map<string, VfsNode[]>()
  for (const node of files) {
    const key = `${node.name}#${node.size}`
    const group = groups.get(key) ?? []
    group.push(node)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const reclaim = group.slice(1).reduce((sum, node) => sum + node.size, 0)
    suggestions.push({
      id: `dup-${group[0].name}-${group[0].size}`,
      kind: 'duplicates',
      title: `「${group[0].name}」有 ${group.length} 份同名同大小的文件`,
      reason: '同名同大小，可能是重复；要确证需比哈希。可保留一份，其余可清理。',
      targets: group.map((node) => node.id),
      estimatedBytes: reclaim,
    })
  }

  const big = files.filter((node) => node.size > LARGE_FILE_BYTES)
  if (big.length > 0) {
    suggestions.push({
      id: 'large',
      kind: 'largeFiles',
      title: `${big.length} 个文件超过 100MB`,
      reason: '大文件往往是最占空间的那批；看看是不是还能删或移到别处。',
      targets: big.map((node) => node.id),
      estimatedBytes: big.reduce((sum, node) => sum + node.size, 0),
    })
  }

  const cutoff = now - STALE_DAYS * 24 * 60 * 60 * 1000
  const stale = files.filter((node) => node.updatedAt > 0 && node.updatedAt < cutoff)
  if (stale.length > 0) {
    suggestions.push({
      id: 'stale',
      kind: 'staleFiles',
      title: `${stale.length} 个文件超过 ${STALE_DAYS} 天没动过`,
      reason: '很久没碰过的文件大概率是残留；确认一下还用不用。',
      targets: stale.map((node) => node.id),
      estimatedBytes: stale.reduce((sum, node) => sum + node.size, 0),
    })
  }

  const packages = files.filter((node) => PACKAGE_EXTENSIONS.has(extensionOf(node.name)))
  if (packages.length > 0) {
    suggestions.push({
      id: 'packages',
      kind: 'installPackages',
      title: `${packages.length} 个安装包`,
      reason: '装完就基本没用了；留着只是占空间。',
      targets: packages.map((node) => node.id),
      estimatedBytes: packages.reduce((sum, node) => sum + node.size, 0),
    })
  }

  const temps = files.filter((node) => TEMP_EXTENSIONS.has(extensionOf(node.name)))
  if (temps.length > 0) {
    suggestions.push({
      id: 'temp',
      kind: 'tempFiles',
      title: `${temps.length} 个临时文件`,
      reason: '下载中断留下的半成品一般可以直接删。',
      targets: temps.map((node) => node.id),
      estimatedBytes: temps.reduce((sum, node) => sum + node.size, 0),
    })
  }

  return suggestions.sort((left, right) => {
    if (right.estimatedBytes !== left.estimatedBytes) return right.estimatedBytes - left.estimatedBytes
    return left.title.localeCompare(right.title, 'zh-CN')
  })
}

export function loadTags(): Record<string, string[]> {
  const raw = storage.get<Record<string, string[]>>(TAGS_STORAGE_KEY, {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) result[key] = value.filter((item) => typeof item === 'string' && item.trim().length > 0)
  }
  return result
}

export function saveTags(tags: Record<string, string[]>): void {
  storage.set(TAGS_STORAGE_KEY, tags)
}

export interface AutomationStep {
  description: string
}

export interface AutomationScript {
  id: string
  name: string
  steps: AutomationStep[]
  createdAt: number
}

export function loadScripts(): AutomationScript[] {
  const raw = storage.get<AutomationScript[]>(SCRIPTS_STORAGE_KEY, [])
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (item) =>
      item &&
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      Array.isArray(item.steps) &&
      item.steps.every((step) => step && typeof step.description === 'string'),
  )
}

export function saveScripts(scripts: AutomationScript[]): void {
  storage.set(SCRIPTS_STORAGE_KEY, scripts)
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length)
  copy.set(bytes)
  return copy.buffer
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(bytes))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') throw new Error('当前环境不支持 gzip 压缩')
  const compressed = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(compressed).arrayBuffer())
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error('当前环境不支持 gzip 解压')
  const stream = new Blob([toArrayBuffer(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function writeText(target: Uint8Array, offset: number, value: string): void {
  const encoded = new TextEncoder().encode(value)
  target.set(encoded.slice(0, target.length - offset), offset)
}

function splitTarPath(path: string): { name: string; prefix: string } {
  const clean = path.replace(/^\/+/, '')
  const encoded = new TextEncoder().encode(clean)
  if (encoded.length <= 100) return { name: clean, prefix: '' }
  const parts = clean.split('/')
  for (let cut = parts.length - 1; cut > 0; cut -= 1) {
    const prefix = parts.slice(0, cut).join('/')
    const name = parts.slice(cut).join('/')
    if (new TextEncoder().encode(prefix).length <= 155 && new TextEncoder().encode(name).length <= 100) {
      return { name, prefix }
    }
  }
  return { name: clean.slice(0, 100), prefix: '' }
}

function tarHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(512)
  const split = splitTarPath(name)
  writeText(header, 0, split.name)
  writeText(header, 100, '0000644\0')
  writeText(header, 108, '0000000\0')
  writeText(header, 116, '0000000\0')
  writeText(header, 124, `${size.toString(8).padStart(11, '0')}\0`)
  writeText(header, 136, '00000000000\0')
  header.fill(0x20, 148, 156)
  header[156] = 48
  writeText(header, 257, 'ustar\0')
  writeText(header, 263, '00')
  writeText(header, 345, split.prefix)
  let checksum = 0
  for (const byte of header) checksum += byte
  writeText(header, 148, `${checksum.toString(8).padStart(6, '0')}\0 `)
  return header
}

export function buildTar(entries: Array<{ path: string; data: Uint8Array }>): Uint8Array {
  const chunks: Uint8Array[] = []
  for (const entry of entries) {
    chunks.push(tarHeader(entry.path, entry.data.length))
    chunks.push(entry.data)
    const padding = (512 - (entry.data.length % 512)) % 512
    if (padding > 0) chunks.push(new Uint8Array(padding))
  }
  chunks.push(new Uint8Array(1024))
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

export async function buildTarGz(entries: Array<{ path: string; data: Uint8Array }>): Promise<Uint8Array> {
  return gzipBytes(buildTar(entries))
}

function readTar(bytes: Uint8Array): { entries: Array<{ path: string; data: Uint8Array }>; error: string } {
  const decoder = new TextDecoder()
  const entries: Array<{ path: string; data: Uint8Array }> = []
  let offset = 0
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '').trim()
    const prefix = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, '').trim()
    const sizeText = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, '').trim()
    const size = Number.parseInt(sizeText, 8)
    if (!Number.isFinite(size) || size < 0) return { entries, error: 'TAR 头信息损坏' }
    const fullName = prefix ? `${prefix}/${name}` : name
    const type = String.fromCharCode(header[156] || 48)
    offset += 512
    const data = bytes.subarray(offset, Math.min(offset + size, bytes.length))
    if (type === '0' || type === '\0' || type === '0') entries.push({ path: fullName, data: new Uint8Array(data) })
    offset += Math.ceil(size / 512) * 512
  }
  return { entries, error: '' }
}

export async function readTarGz(bytes: Uint8Array): Promise<{ entries: Array<{ path: string; data: Uint8Array }>; error: string }> {
  try {
    const tar = await gunzipBytes(bytes)
    return readTar(tar)
  } catch (error) {
    return { entries: [], error: error instanceof Error ? error.message : '无法读取 TAR.GZ' }
  }
}

const ENCRYPT_MAGIC = 'KHYENC1'

async function deriveAesKey(password: string, salt: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  const encoder = new TextEncoder()
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(encoder.encode(password)), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: toArrayBuffer(salt), iterations: 150000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  )
}

export async function encryptArchive(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  if (!password) throw new Error('密码不能为空')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveAesKey(password, salt, ['encrypt'])
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, toArrayBuffer(bytes)))
  const magic = new TextEncoder().encode(ENCRYPT_MAGIC)
  const result = new Uint8Array(magic.length + 1 + salt.length + iv.length + cipher.length)
  result.set(magic, 0)
  result[magic.length] = 0x0a
  result.set(salt, magic.length + 1)
  result.set(iv, magic.length + 1 + salt.length)
  result.set(cipher, magic.length + 1 + salt.length + iv.length)
  return result
}

export async function decryptArchive(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  if (!password) throw new Error('密码不能为空')
  const magic = new TextEncoder().encode(ENCRYPT_MAGIC)
  const headerLength = magic.length + 1
  if (bytes.length < headerLength + 16 + 12 || !magic.every((byte, index) => bytes[index] === byte)) {
    throw new Error('不是有效的加密归档')
  }
  const salt = bytes.subarray(headerLength, headerLength + 16)
  const iv = bytes.subarray(headerLength + 16, headerLength + 28)
  const cipher = bytes.subarray(headerLength + 28)
  const key = await deriveAesKey(password, salt, ['decrypt'])
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, toArrayBuffer(cipher))
    return new Uint8Array(plain)
  } catch {
    throw new Error('密码错误或文件已损坏')
  }
}

export function isEncryptedName(name: string): boolean {
  return /\.khyenc$/i.test(name)
}

export function isTarGzName(name: string): boolean {
  return /\.(tar\.gz|tgz)$/i.test(name)
}
