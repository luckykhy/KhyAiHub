const CODE_PREFIX = 'KHY1'

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step))
  }
  return btoa(binary)
}

export function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

function toBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function fromBase64Url(value: string): Uint8Array {
  let normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  while (normalized.length % 4 !== 0) normalized += '='
  return base64ToBytes(normalized)
}

async function compress(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null
  try {
    const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new CompressionStream('gzip'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  } catch {
    return null
  }
}

async function decompress(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** 把配对载荷编成可复制 / 可放进二维码的短码（优先 gzip 压缩，不支持时退回原始 JSON） */
export async function encodeCode(payload: unknown): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(payload))
  const packed = await compress(json)
  if (packed && packed.length < json.length) return `${CODE_PREFIX}z.${toBase64Url(packed)}`
  return `${CODE_PREFIX}r.${toBase64Url(json)}`
}

export async function decodeCode<T>(code: string): Promise<T> {
  const trimmed = code.trim().replace(/\s+/g, '')
  if (!trimmed.startsWith(CODE_PREFIX)) throw new Error('配对码格式不正确')
  const mode = trimmed.charAt(CODE_PREFIX.length)
  const body = trimmed.slice(CODE_PREFIX.length + 2)
  if (!body) throw new Error('配对码格式不正确')
  const raw = fromBase64Url(body)
  let bytes: Uint8Array
  if (mode === 'z') {
    if (typeof DecompressionStream === 'undefined') throw new Error('当前浏览器不支持解压配对码')
    bytes = await decompress(raw)
  } else if (mode === 'r') {
    bytes = raw
  } else {
    throw new Error('配对码格式不正确')
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T
}
