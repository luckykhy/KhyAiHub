import { nativeLog } from '@/shared/bridge'
import { callFunction } from '@/shared/track'

export type OrientCapability =
  | 'knowledge_base_list_books'
  | 'knowledge_browse_catalog'
  | 'knowledge_read_section'
  | 'business_links_get'

export interface OrientBook {
  key: string
  name: string
  asOfDate?: string
  sectionCount?: number
}

export interface OrientBooksResponse {
  books: OrientBook[]
}

export interface OrientSection {
  key: string
  title: string
  childCount?: number
  subtreeSizeBytes?: number
}

export interface OrientCollection {
  book_key: string
  name: string
  asOfDate?: string
  sections: OrientSection[]
  next_section_offset?: number | null
}

export interface OrientCatalogResponse {
  collections: OrientCollection[]
  next_book_offset?: number | null
}

export interface OrientSectionContent {
  book: string
  section: string
  title: string
  titlePath?: string
  markdown: string
  oversized?: boolean
  asOfDate?: string
}

export interface OrientBusinessLink {
  id: string
  label: string
  url: string
  purpose?: string
  enabled?: boolean
}

export interface OrientBusinessLinksResponse {
  links: OrientBusinessLink[]
  state?: string
}

function mergeOrientSections(current: OrientSection[], incoming: OrientSection[]): OrientSection[] {
  const seen = new Set(current.map((item) => item.key))
  const next = [...current]
  for (const item of incoming) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    next.push(item)
  }
  return next
}

export function firstCatalogCollection(catalog: OrientCatalogResponse | null | undefined): OrientCollection | null {
  return catalog?.collections?.[0] ?? null
}

export function collectionItems(collection: OrientCollection | null | undefined): OrientSection[] {
  return Array.isArray(collection?.sections) ? collection.sections : []
}

export function catalogItems(catalog: OrientCatalogResponse | null | undefined): OrientSection[] {
  return collectionItems(firstCatalogCollection(catalog))
}

export function appendCollectionItems(previous: OrientCollection, next: OrientCollection): OrientCollection {
  return {
    ...previous,
    sections: mergeOrientSections(previous.sections, next.sections ?? []),
    next_section_offset: next.next_section_offset ?? null,
  }
}

export class ConnectorError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean

  constructor(message: string, status: number, code: string, retryable: boolean) {
    super(message)
    this.name = 'ConnectorError'
    this.status = status
    this.code = code
    this.retryable = retryable
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

function parseBody(body: unknown): unknown {
  if (typeof body !== 'string') return body
  const text = body.trim()
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function parseStructuredText(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const text = value.trim()
  if (!text || !/^[\[{]/.test(text)) return value
  try {
    return JSON.parse(text) as unknown
  } catch {
    return value
  }
}

function unwrapResult(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.content)) {
      const blocks = record.content
        .map((item) => {
          if (!item || typeof item !== 'object') return undefined
          const block = item as Record<string, unknown>
          if (block.type !== 'text' || typeof block.text !== 'string') return undefined
          return parseStructuredText(block.text)
        })
        .filter((item) => item !== undefined)
      if (blocks.length === 1) return blocks[0]
      if (blocks.length > 1) return blocks
    }
  }
  return parseStructuredText(value)
}

function errorFromResponse(status: number, code: string, serverError: string): ConnectorError {
  const detail = serverError.trim()
  if (status === 404) {
    return new ConnectorError(
      detail ? `连接器未就绪：${detail}` : '连接器未就绪，请重新关联连接器或稍后重试。',
      status,
      code,
      false,
    )
  }
  if (status === 409) {
    return new ConnectorError(
      detail ? `连接凭据已失效：${detail}` : '连接凭据已失效，请重新填写。',
      status,
      code,
      false,
    )
  }
  if (status === 429) {
    return new ConnectorError(
      detail ? `额度或频率受限：${detail}` : '额度或频率受限，请稍后重试。',
      status,
      code,
      false,
    )
  }
  if (status >= 500) {
    return new ConnectorError(detail || '服务暂时异常，请稍后重试。', status, code, true)
  }
  if (status >= 400) {
    return new ConnectorError(detail || '请求未成功，请检查输入后重试。', status, code, false)
  }
  return new ConnectorError(detail || '暂时无法完成，请重试。', status, code, false)
}

function networkError(timedOut = false): ConnectorError {
  return new ConnectorError(
    timedOut ? '请求超时，请检查网络后重试。' : '网络连接失败，请检查网络后重试。',
    0,
    timedOut ? 'timeout' : 'network',
    true,
  )
}

async function callOrient<T>(capability: OrientCapability, args: Record<string, unknown>): Promise<T> {
  const payload = { capability, arguments: args }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await callFunction('connector-orient', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = parseBody(await response.text())
      const record =
        body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : null
      const serverError = typeof record?.error === 'string' ? record.error : ''
      const code = record?.error_code != null ? String(record.error_code) : ''

      if (response.status >= 400) {
        throw errorFromResponse(response.status, code, serverError)
      }
      if (serverError.trim()) {
        throw errorFromResponse(502, code, serverError)
      }
      if (!record || !('result' in record)) {
        if (body && typeof body === 'object') return body as T
        throw new ConnectorError('没有返回可展示的内容，请稍后重试。', response.status, 'EMPTY_RESULT', true)
      }
      const value = unwrapResult(record.result)
      if (value === undefined || value === null || value === '') {
        throw new ConnectorError('没有返回可展示的内容，请稍后重试。', response.status, 'EMPTY_RESULT', true)
      }
      return value as T
    } catch (error) {
      const failure =
        error instanceof ConnectorError
          ? error
          : networkError(
              /timeout|timed out|abort/i.test(error instanceof Error ? error.message : ''),
            )
      if (failure.retryable && attempt < 2) {
        await sleep(attempt === 0 ? 500 : 1000)
        continue
      }
      nativeLog.w('connectors', '平台能力调用失败', {
        connector: 'ic_orientfutures_kb',
        capability,
        status: failure.status,
        code: failure.code,
      })
      throw failure
    }
  }

  throw new ConnectorError('暂时无法完成，请稍后重试。', 0, 'UNKNOWN', true)
}

export async function loadOrientBooks(): Promise<OrientBooksResponse> {
  return await callOrient<OrientBooksResponse>('knowledge_base_list_books', {})
}

export async function browseOrientCatalog(input: {
  book_key?: string
  root?: string
  book_offset?: number
  section_offset?: number
} = {}): Promise<OrientCatalogResponse> {
  const args: Record<string, unknown> = {}
  if (input.book_key) args.book_key = input.book_key
  if (input.root) args.root = input.root
  if (typeof input.book_offset === 'number') args.book_offset = input.book_offset
  if (typeof input.section_offset === 'number') args.section_offset = input.section_offset
  return await callOrient<OrientCatalogResponse>('knowledge_browse_catalog', args)
}

export async function readOrientSection(input: {
  book_key: string
  section: string
  view?: 'self' | 'subtree'
  max_bytes?: number
}): Promise<OrientSectionContent> {
  const args: Record<string, unknown> = {
    book_key: input.book_key,
    section: input.section,
    view: input.view ?? 'self',
    max_bytes: input.max_bytes ?? 16000,
  }
  return await callOrient<OrientSectionContent>('knowledge_read_section', args)
}

export async function loadOrientBusinessLinks(): Promise<OrientBusinessLinksResponse> {
  return await callOrient<OrientBusinessLinksResponse>('business_links_get', {
    action_ids: [
      'company_fee_schedule',
      'company_margin_parameters',
      'zhida_app_download',
      'individual_pre_account_opening',
    ],
    catalog_version: '1.0.0',
  })
}

export function connectorErrorMessage(error: unknown): string {
  if (error instanceof ConnectorError) return error.message
  if (error instanceof Error && error.message) return error.message
  return '暂时无法完成，请稍后重试。'
}
