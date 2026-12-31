import { initBridge, invokeNative } from '@/shared/bridge'
import { clientHttpRequest, isKhyClientAvailable } from '@/app/trust-ring/khyClientBridge'

export interface JsonResponse {
  status: number
  data: unknown
}

export interface JsonRequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
}

export function parseJsonSafe(input: unknown): unknown {
  if (typeof input !== 'string') return input
  const text = input.trim()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

export function errorCodeOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return ''
}

/** 统一外部 JSON 请求：Khy 客户端桥 → 原生 request（https）→ 浏览器 fetch */
export async function requestJson(url: string, options: JsonRequestOptions = {}): Promise<JsonResponse> {
  const method = (options.method ?? 'GET').toUpperCase()
  const headers = options.headers ?? {}
  const timeoutMs = options.timeoutMs ?? 15000

  if (isKhyClientAvailable()) {
    const response = await clientHttpRequest({
      url,
      method,
      headers,
      body: options.body,
      timeoutMs,
    })
    if (response) {
      if (!response.statusCode) throw new Error('NETWORK')
      return { status: response.statusCode, data: parseJsonSafe(response.body) }
    }
  }

  let mode: string | undefined
  try {
    mode = await initBridge()
  } catch {
    mode = 'browser'
  }

  if (mode === 'native' && /^https:\/\//i.test(url)) {
    try {
      const response = await invokeNative('request', {
        url,
        method,
        header: headers,
        ...(method !== 'GET' && options.body !== undefined ? { data: options.body } : {}),
        timeout: timeoutMs,
        dataType: 'json',
      })
      if (!response.statusCode) throw new Error('NETWORK')
      return { status: response.statusCode, data: parseJsonSafe(response.data) }
    } catch {
      throw new Error('NETWORK')
    }
  }

  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      method,
      headers: {
        ...headers,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    })
    const text = await response.text()
    return { status: response.status, data: parseJsonSafe(text) }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw new Error('TIMEOUT')
    throw new Error('NETWORK')
  } finally {
    window.clearTimeout(timer)
  }
}
