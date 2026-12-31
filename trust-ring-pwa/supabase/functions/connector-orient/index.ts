import { HttpError, json, readJson, toErrorResponse } from '../_shared/http.ts'

/**
 * 东方证券期货知识库的只读代转函数。
 * 页面只调用本项目云函数；平台运行期入口只存在服务端，不下发到客户端。
 */
const INVOKE_URL =
  'https://studio.stepx.com/api/integrate/runtime/apps/ra_699ab59d85a16a74/mcp/invoke'

const CAPABILITIES = new Set([
  'knowledge_base_list_books',
  'knowledge_browse_catalog',
  'knowledge_read_section',
  'business_links_get',
])

const BUSINESS_ACTIONS = new Set([
  'company_fee_schedule',
  'company_margin_parameters',
  'individual_pre_account_opening',
  'zhida_app_download',
])

const BOOK_KEY_RE = /^[A-Za-z0-9._-]{1,160}$/
const SECTION_KEY_RE = /^\d{1,6}(\/\d{1,6})*$/

interface Payload {
  capability?: unknown
  arguments?: unknown
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function assertKeys(value: Record<string, unknown>, allowed: string[]): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) throw new HttpError('不支持的参数', 400)
  }
}

function readBookKey(value: unknown, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new HttpError('缺少 book_key', 400)
    return undefined
  }
  if (typeof value !== 'string' || !BOOK_KEY_RE.test(value)) throw new HttpError('book_key 格式有误', 400)
  return value
}

function readSectionKey(value: unknown): string {
  if (typeof value !== 'string' || !SECTION_KEY_RE.test(value)) throw new HttpError('section 格式有误', 400)
  return value
}

function readOffset(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100000) {
    throw new HttpError('分页参数有误', 400)
  }
  return value
}

function validateArguments(capability: string, raw: Record<string, unknown>): Record<string, unknown> {
  if (capability === 'knowledge_base_list_books') {
    assertKeys(raw, [])
    return {}
  }

  if (capability === 'knowledge_browse_catalog') {
    assertKeys(raw, ['book_key', 'root', 'book_offset', 'section_offset'])
    const result: Record<string, unknown> = {}
    const bookKey = readBookKey(raw.book_key, false)
    if (bookKey) result.book_key = bookKey
    if (raw.root !== undefined && raw.root !== null) result.root = readSectionKey(raw.root)
    const bookOffset = readOffset(raw.book_offset)
    if (bookOffset !== undefined) result.book_offset = bookOffset
    const sectionOffset = readOffset(raw.section_offset)
    if (sectionOffset !== undefined) result.section_offset = sectionOffset
    return result
  }

  if (capability === 'knowledge_read_section') {
    assertKeys(raw, ['book_key', 'section', 'view', 'max_bytes'])
    const result: Record<string, unknown> = {
      book_key: readBookKey(raw.book_key, true),
      section: readSectionKey(raw.section),
    }
    if (raw.view !== undefined && raw.view !== null) {
      if (raw.view !== 'self' && raw.view !== 'subtree') throw new HttpError('view 参数有误', 400)
      result.view = raw.view
    }
    if (raw.max_bytes !== undefined && raw.max_bytes !== null) {
      if (
        typeof raw.max_bytes !== 'number' ||
        !Number.isInteger(raw.max_bytes) ||
        raw.max_bytes < 1000 ||
        raw.max_bytes > 200000
      ) {
        throw new HttpError('max_bytes 参数有误', 400)
      }
      result.max_bytes = raw.max_bytes
    }
    return result
  }

  if (capability === 'business_links_get') {
    assertKeys(raw, ['action_ids', 'catalog_version'])
    if (!Array.isArray(raw.action_ids) || raw.action_ids.length < 1 || raw.action_ids.length > 4) {
      throw new HttpError('action_ids 参数有误', 400)
    }
    const actionIds: string[] = []
    for (const item of raw.action_ids) {
      if (typeof item !== 'string' || !BUSINESS_ACTIONS.has(item)) {
        throw new HttpError('action_ids 参数有误', 400)
      }
      if (!actionIds.includes(item)) actionIds.push(item)
    }
    const result: Record<string, unknown> = { action_ids: actionIds }
    if (raw.catalog_version !== undefined && raw.catalog_version !== null) {
      if (raw.catalog_version !== '1.0.0') throw new HttpError('catalog_version 参数有误', 400)
      result.catalog_version = raw.catalog_version
    }
    return result
  }

  throw new HttpError('不支持的能力', 400)
}

function parseUpstream(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json({ error: '仅支持 POST' }, 405)

  try {
    const body = await readJson<Payload>(req)
    if (typeof body.capability !== 'string' || !CAPABILITIES.has(body.capability)) {
      throw new HttpError('不支持的能力', 400)
    }
    const rawArguments = body.arguments ?? {}
    if (!isPlainObject(rawArguments)) throw new HttpError('参数格式有误', 400)
    const args = validateArguments(body.capability, rawArguments)

    let upstream: Response
    try {
      upstream = await fetch(INVOKE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capability: body.capability, arguments: args }),
        signal: AbortSignal.timeout(25000),
      })
    } catch {
      throw new HttpError('连接器服务暂时不可达，请稍后重试', 502)
    }

    const text = await upstream.text()
    const parsed = parseUpstream(text)

    if (!upstream.ok) {
      const record = isPlainObject(parsed) ? parsed : {}
      const message =
        typeof record.error === 'string' && record.error.trim()
          ? record.error
          : `连接器请求未成功（HTTP ${upstream.status}），请稍后重试`
      const code = record.error_code
      return json(code !== undefined ? { error: message, error_code: code } : { error: message }, upstream.status)
    }

    if (parsed !== null && typeof parsed === 'object') return json(parsed, 200)
    return json({ result: parsed }, 200)
  } catch (err) {
    return toErrorResponse(err)
  }
})
