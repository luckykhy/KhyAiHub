import { bytesToBase64 } from './bytes'

export interface ZipEntryInput {
  path: string
  data: Uint8Array
}

export interface ZipReadEntry {
  path: string
  data: Uint8Array
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function zipDate(date: Date): { time: number; date: number } {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

/** 生成无压缩 ZIP（store）；不依赖第三方库。 */
export function buildZip(entries: ZipEntryInput[]): Blob {
  const encoder = new TextEncoder()
  const { time, date } = zipDate(new Date())
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const name = encoder.encode(entry.path)
    const data = entry.data
    const crc = crc32(data)
    const local = new Uint8Array(30 + name.length)
    const view = new DataView(local.buffer)
    view.setUint32(0, 0x04034b50, true)
    view.setUint16(4, 20, true)
    view.setUint16(6, 0x0800, true)
    view.setUint16(8, 0, true)
    view.setUint16(10, time, true)
    view.setUint16(12, date, true)
    view.setUint32(14, crc, true)
    view.setUint32(18, data.length, true)
    view.setUint32(22, data.length, true)
    view.setUint16(26, name.length, true)
    view.setUint16(28, 0, true)
    local.set(name, 30)
    chunks.push(local, data)

    const dir = new Uint8Array(46 + name.length)
    const dirView = new DataView(dir.buffer)
    dirView.setUint32(0, 0x02014b50, true)
    dirView.setUint16(4, 20, true)
    dirView.setUint16(6, 20, true)
    dirView.setUint16(8, 0x0800, true)
    dirView.setUint16(10, 0, true)
    dirView.setUint16(12, time, true)
    dirView.setUint16(14, date, true)
    dirView.setUint32(16, crc, true)
    dirView.setUint32(20, data.length, true)
    dirView.setUint32(24, data.length, true)
    dirView.setUint16(28, name.length, true)
    dirView.setUint16(30, 0, true)
    dirView.setUint16(32, 0, true)
    dirView.setUint16(34, 0, true)
    dirView.setUint16(36, 0, true)
    dirView.setUint32(38, 0, true)
    dirView.setUint32(42, offset, true)
    dir.set(name, 46)
    central.push(dir)
    offset += local.length + data.length
  }

  const centralSize = central.reduce((sum, item) => sum + item.length, 0)
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, 0x06054b50, true)
  endView.setUint16(4, 0, true)
  endView.setUint16(6, 0, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, centralSize, true)
  endView.setUint32(16, offset, true)
  endView.setUint16(20, 0, true)

  const parts = [...chunks, ...central, end]
  const total = parts.reduce((sum, item) => sum + item.length, 0)
  const output = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    output.set(part, cursor)
    cursor += part.length
  }
  return new Blob([output], { type: 'application/zip' })
}

export function zipBlobToBase64(blob: Blob): Promise<string> {
  return blob.arrayBuffer().then((buffer) => bytesToBase64(new Uint8Array(buffer)))
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null
  try {
    const copy = new Uint8Array(data.length)
    copy.set(data)
    const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    const buffer = await new Response(stream).arrayBuffer()
    return new Uint8Array(buffer)
  } catch {
    return null
  }
}

/** 读取 ZIP（支持 store 与 deflate-raw；其他压缩方式跳过）。 */
export async function readZip(buffer: ArrayBuffer): Promise<{ entries: ZipReadEntry[]; error: string }> {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  let eocd = -1
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65557); index -= 1) {
    if (view.getUint32(index, true) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) return { entries: [], error: '不是有效的 ZIP 文件（缺少目录结束标记）' }
  const count = view.getUint16(eocd + 10, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  if (centralOffset === 0xffffffff) return { entries: [], error: '暂不支持 ZIP64 压缩包' }

  const decoder = new TextDecoder('utf-8')
  const entries: ZipReadEntry[] = []
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) break
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength))
    cursor += 46 + nameLength + extraLength + commentLength
    if (!name || name.endsWith('/')) continue
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) continue
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = bytes.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) {
      entries.push({ path: name, data: raw.slice() })
    } else if (method === 8) {
      const inflated = await inflateRaw(raw)
      if (inflated) entries.push({ path: name, data: inflated })
    }
  }
  return { entries, error: entries.length === 0 ? '压缩包内没有可解压的文件（或使用了不支持的压缩方式）' : '' }
}
