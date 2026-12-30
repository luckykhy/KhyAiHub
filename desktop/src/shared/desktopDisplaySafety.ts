// khy-canary: KHY-20261202-DESKTOP-DISPLAY-SAFETY
/**
 * Display-only sanitation shared by the desktop host and renderer.
 *
 * Persisted sessions intentionally keep raw model-facing history. This module
 * projects that history into safe user-visible strings without mutating the
 * original messages or weakening tool context needed for resume.
 */

export type DesktopUserMessageKind = 'human' | 'tool' | 'compact-summary' | 'control'

export interface DesktopDisplayMessage {
  hidden: boolean
  role: string
  content: string
  reasoning: string
}

type UnknownRecord = Record<string, unknown>

const CONTROL_OPENERS = [
  '[system:',
  '[system]',
  '[system follow-up:',
  '[stop]',
  '[loopdetector:',
  '[loopwarning:',
] as const

const TOOL_PREFIXES = ['[tool result]', '[tool execution results]'] as const
const COMPACT_PREFIX = '[contextcompact '
const STRUCTURED_PREFIX = '[结构化提示词]'
const ORIGINAL_REQUEST_MARKER = /\[Original user request\]/i
const HUMAN_CONTENT_HEADING = /^##\s*内容(?:\s*\/\s*Content)?\s*$/im
const PROMPT_TOOL_NAMES = new Set(['optimize_config', 'optimize-config', 'optimizeprompt'])
const PROMPT_INPUT_KEYS = new Set([
  'content',
  'prompt',
  'systemprompt',
  'system_prompt',
  'instructions',
])

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null
}

function startsWithAny(text: string, prefixes: readonly string[]): boolean {
  const lower = text.trimStart().toLowerCase()
  return prefixes.some((prefix) => lower.startsWith(prefix))
}

function isControlOpener(text: string, index: number): boolean {
  const lower = text.slice(index, index + 40).toLowerCase()
  return CONTROL_OPENERS.some((opener) => lower.startsWith(opener))
}

/** Remove balanced model-only control blocks, keeping whitespace exactly as streamed. */
export function stripModelOnlyControlTags(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  let out = ''
  let copiedTo = 0
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] !== '[' || !isControlOpener(value, i)) continue
    let depth = 0
    let end = -1
    for (let j = i; j < value.length; j += 1) {
      if (value[j] === '[') depth += 1
      else if (value[j] === ']') {
        depth -= 1
        if (depth === 0) {
          end = j
          break
        }
      }
    }
    if (end < 0) continue
    out += value.slice(copiedTo, i)
    copiedTo = end + 1
    i = end
  }
  out += value.slice(copiedTo)
  return out
}

/**
 * Remove balanced model-only control blocks while preserving ordinary brackets.
 * Whole strings only: a streamed delta carries the whitespace between two tokens
 * on its edges, so trimming every delta glues those tokens together.
 */
export function stripModelOnlyControlText(value: unknown): string {
  return stripModelOnlyControlTags(value)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim()
}

/** Recover the human tail from known augmented user-turn wrappers. */
export function extractHumanUserText(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  const src = value.trim()
  if (src.startsWith(STRUCTURED_PREFIX)) {
    const heading = HUMAN_CONTENT_HEADING.exec(src)
    if (!heading) return ''
    return stripModelOnlyControlText(src.slice(heading.index + heading[0].length))
  }
  if (/^\[System follow-up:/i.test(src)) {
    const marker = ORIGINAL_REQUEST_MARKER.exec(src)
    if (!marker) return ''
    return stripModelOnlyControlText(src.slice(marker.index + marker[0].length))
  }
  return stripModelOnlyControlText(src)
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    const rec = asRecord(content)
    return typeof rec?.text === 'string' ? rec.text : ''
  }
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      const rec = asRecord(part)
      return typeof rec?.text === 'string' ? rec.text : ''
    })
    .join('\n')
}

function reasoningText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      const rec = asRecord(part)
      if (rec?.type !== 'thinking') return ''
      return typeof rec.thinking === 'string' ? rec.thinking : typeof rec.text === 'string' ? rec.text : ''
    })
    .filter(Boolean)
    .join('\n\n')
}

export function classifyDesktopUserMessage(message: unknown): DesktopUserMessageKind {
  const rec = asRecord(message)
  if (!rec) return 'control'
  if (rec.isCompactSummary === true) return 'compact-summary'
  if (rec.isMeta === true) return 'control'
  const role = String(rec.role || rec.type || '').toLowerCase()
  if (role === 'system') return 'control'
  if (role === 'tool') return 'tool'
  const raw = contentText(rec.content).trim()
  if (startsWithAny(raw, TOOL_PREFIXES)) return 'tool'
  if (raw.toLowerCase().startsWith(COMPACT_PREFIX)) return 'compact-summary'
  if (Array.isArray(rec.content)) {
    const blocks = rec.content.map(asRecord).filter(Boolean) as UnknownRecord[]
    const hasToolResult = blocks.some((block) => block?.type === 'tool_result')
    const visibleText = blocks
      .filter((block) => block?.type === 'text')
      .map((block) => stripModelOnlyControlText(block?.text))
      .filter(Boolean)
      .join('\n')
    if (hasToolResult && !visibleText) return 'tool'
  }
  if (/^\[(?:System(?:\s+follow-up)?|SYSTEM)\b/i.test(raw)) {
    return extractHumanUserText(raw) ? 'human' : 'control'
  }
  if (raw.startsWith(STRUCTURED_PREFIX)) {
    return extractHumanUserText(raw) ? 'human' : 'control'
  }
  return 'human'
}

export function sanitizeDesktopMessageForDisplay(message: unknown): DesktopDisplayMessage {
  const rec = asRecord(message)
  if (!rec) return { hidden: true, role: '', content: '', reasoning: '' }
  const role = String(rec.role || rec.type || '').toLowerCase()
  const kind = classifyDesktopUserMessage(rec)
  if (role === 'system' || role === 'tool' || kind === 'tool' || kind === 'compact-summary' || kind === 'control') {
    return { hidden: true, role, content: '', reasoning: '' }
  }
  const content = extractHumanUserText(contentText(rec.content))
  const reasoning = stripModelOnlyControlText(reasoningText(rec.content) || rec.reasoning)
  return {
    hidden: !content && !reasoning,
    role,
    content,
    reasoning,
  }
}

function sanitizeValue(value: unknown, redactPromptKeys: boolean): unknown {
  if (typeof value === 'string') return stripModelOnlyControlText(value)
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, redactPromptKeys))
  const rec = asRecord(value)
  if (!rec) return value
  const out: UnknownRecord = {}
  for (const [key, item] of Object.entries(rec)) {
    const normalizedKey = key.toLowerCase()
    if (redactPromptKeys && PROMPT_INPUT_KEYS.has(normalizedKey)) {
      out[key] = '[已隐藏：提示词内容]'
    } else {
      out[key] = sanitizeValue(item, redactPromptKeys)
    }
  }
  return out
}

export function sanitizeDesktopToolInput(name: string, input: unknown): unknown {
  const normalizedName = String(name || '').toLowerCase()
  const redactPromptKeys = PROMPT_TOOL_NAMES.has(normalizedName) || normalizedName.includes('systemprompt')
  return sanitizeValue(input, redactPromptKeys)
}

export function sanitizeDesktopToolResultText(result: unknown): string {
  const rec = asRecord(result)
  if (rec) {
    for (const key of ['_displayHint', 'notice', 'error', 'output', 'content'] as const) {
      const value = rec[key]
      if (typeof value === 'string' && value.trim()) return stripModelOnlyControlText(value)
    }
  }
  if (typeof result === 'string') return stripModelOnlyControlText(result)
  if (result == null) return ''
  try {
    return stripModelOnlyControlText(JSON.stringify(sanitizeValue(result, false), null, 2))
  } catch {
    return stripModelOnlyControlText(String(result))
  }
}

// 生成方（旧 CLI / 上游模板）留下的占位标题。它们**不是**用户看过的东西：
// 拿它当标题，侧栏就是一排「(untitled)」，而首条用户消息才是这轮对话的主题。
// 只用于 title 位，firstUserMessage 不走这个判定（用户真可能打出 "untitled"）。
const PLACEHOLDER_TITLES = new Set([
  '(untitled)',
  'untitled',
  'untitled session',
  'new chat',
  'new session',
  '未命名',
  '未命名会话',
  '新会话',
  '新任务',
])

export function sanitizeSessionTitle(title: unknown, firstUserMessage?: unknown): string {
  const cleanedTitle = extractHumanUserText(title)
  if (cleanedTitle && !PLACEHOLDER_TITLES.has(cleanedTitle.trim().toLowerCase())) return cleanedTitle
  const cleanedFirst = extractHumanUserText(firstUserMessage)
  return cleanedFirst || '未命名会话'
}
