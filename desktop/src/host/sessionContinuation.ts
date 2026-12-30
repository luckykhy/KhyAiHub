// 会话续写的纯函数面：host 的 AI 回合既要喂给模型，也要写回 .khy/sessions。
// 两者需求不同——模型只认 role/content，落盘要保留原有消息对象（uuid/parentUuid
// 链），所以拆成两个投影，避免「为了喂模型把历史洗掉、再把洗掉的历史存回去」。

import {
  classifyDesktopUserMessage,
  extractHumanUserText,
  stripModelOnlyControlText,
} from '../shared/desktopDisplaySafety.ts'

export type ContinuationMessage = { role: 'user' | 'assistant'; content: unknown }

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null
}

function sanitizeContinuationContent(role: 'user' | 'assistant', content: unknown): unknown {
  if (typeof content === 'string') {
    return role === 'user' ? extractHumanUserText(content) : stripModelOnlyControlText(content)
  }
  if (!Array.isArray(content)) return content
  const blocks = content.map((part) => {
    const rec = asRecord(part)
    if (!rec) return part
    if (rec.type === 'text') {
      const text = role === 'user'
        ? extractHumanUserText(String(rec.text || ''))
        : stripModelOnlyControlText(String(rec.text || ''))
      return text ? { ...rec, text } : null
    }
    if (rec.type === 'thinking') {
      const thinking = stripModelOnlyControlText(String(rec.thinking || rec.text || ''))
      return thinking ? { ...rec, thinking } : null
    }
    // Tool use/result payloads are model-facing context. Keep them for the pairing
    // pass below; display sanitization is a separate projection.
    return rec
  }).filter(Boolean)
  return blocks
}

function sanitizeContinuationMessage(message: unknown): ContinuationMessage | null {
  const rec = asRecord(message)
  if (!rec) return null
  const role = rec.role === 'assistant' ? 'assistant' : rec.role === 'user' ? 'user' : null
  if (!role) return null
  if (role === 'user' && rec.isCompactSummary === true) {
    return { role, content: rec.content }
  }
  const kind = classifyDesktopUserMessage(rec)
  if (kind === 'control') return null
  if (kind === 'compact-summary') return { role, content: rec.content }
  const content = sanitizeContinuationContent(role, rec.content)
  if (typeof content === 'string' && !content.trim()) return null
  if (Array.isArray(content) && content.length === 0) return null
  return { role, content }
}

function toolUseId(block: unknown): string {
  const rec = asRecord(block)
  return rec?.type === 'tool_use' && typeof rec.id === 'string' ? rec.id : ''
}

function toolResultId(block: unknown): string {
  const rec = asRecord(block)
  return rec?.type === 'tool_result' && typeof rec.tool_use_id === 'string' ? rec.tool_use_id : ''
}

function repairToolPairs(messages: ContinuationMessage[]): ContinuationMessage[] {
  const useIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      const use = toolUseId(block)
      const result = toolResultId(block)
      if (use) useIds.add(use)
      if (result) resultIds.add(result)
    }
  }
  const valid = new Set([...useIds].filter((id) => resultIds.has(id)))
  return messages.map((message) => {
    if (Array.isArray(message.content)) {
      const content = message.content.filter((block) => {
        const use = toolUseId(block)
        const result = toolResultId(block)
        if (use) return valid.has(use)
        if (result) return valid.has(result)
        return true
      })
      return content.length > 0 ? { ...message, content } : null
    }
    if (message.role === 'user' && typeof message.content === 'string') {
      const match = /\[tool_use_id=([A-Za-z0-9_-]+)\]/.exec(message.content)
      if (match && !valid.has(match[1])) return null
    }
    return message
  }).filter((message): message is ContinuationMessage => message !== null)
}

export function toContinuationMessages(prior: unknown): ContinuationMessage[] {
  if (!Array.isArray(prior)) return []
  const out: ContinuationMessage[] = []
  let previousUserText = ''
  for (const item of prior) {
    const message = sanitizeContinuationMessage(item)
    if (!message) continue
    if (message.role === 'user' && typeof message.content === 'string') {
      const normalized = message.content.replace(/\s+/g, ' ').trim()
      if (normalized && normalized === previousUserText) continue
      previousUserText = normalized
    } else {
      previousUserText = ''
    }
    out.push(message)
  }
  return repairToolPairs(out)
}

export function appendTurn(prior: unknown, prompt: string, reply: string): unknown[] {
  const base = Array.isArray(prior) ? prior.slice() : []
  base.push({ role: 'user', content: prompt })
  base.push({ role: 'assistant', content: reply })
  return base
}

// 会话列表只显示标题；首轮用户话是最容易被认出来的标签，超过一行就没有信息量。
export function titleForPrompt(prompt: string, max = 40): string {
  const oneLine = String(prompt || '').replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

export type PersistState = {
  messages: unknown[]
  model?: string
  metadata?: { cwd?: string; projectDir?: string; source?: { type: string; id?: string } }
  title?: string
  createdAt?: number
}

/**
 * 组装 persistSession 的入参。title / createdAt 必须显式带回：persistSession
 * 每轮整份重写 JSON 快照，缺省会把续写会话的标题清成空串、创建时间刷成「此刻」。
 *
 * **标题不能在续写时被抹空。** 原来是
 * `input.title || (input.sessionId ? '' : titleForPrompt(input.prompt))` —— 只在
 * sessionId 为空（全新会话）时派生。但会话的真实创建者是后端
 * aiSession._persistLiveSession（它先铸好 raw-UUID 再落盘），桌面这一层拿到的
 * sessionId 几乎从不为空，于是这个派生分支是死代码：实测 245 条会话里，222 条
 * raw-UUID 会话中 214 条标题为空（2026-11-30），侧栏按标题搜永远搜不到。
 * 现在：标题为空就从**首轮用户话**派生（prior 里第一条 user，比当前轮次的 prompt
 * 更接近"这个会话在讲什么"）；仍取不到才留空。原标题非空时一律不动 —— 用户改过
 * 名的会话不会被覆盖。
 */
export function composePersistState(input: {
  prior: unknown
  prompt: string
  reply: string
  sessionId: string
  title?: string
  createdAt?: number
  model?: string
  cwd: string
  source: { type: string; id: string }
}): PersistState {
  const prior = Array.isArray(input.prior) ? input.prior : []
  const firstUser = prior.find(
    (m): m is { role: 'user'; content: string } =>
      !!m &&
      typeof m === 'object' &&
      (m as { role?: unknown }).role === 'user' &&
      typeof (m as { content?: unknown }).content === 'string'
  )
  const derived = titleForPrompt(firstUser ? firstUser.content : input.prompt)
  return {
    messages: input.reply
      ? appendTurn(input.prior, input.prompt, input.reply)
      : [...(Array.isArray(input.prior) ? input.prior : []), { role: 'user', content: input.prompt }],
    model: input.model || '',
    metadata: { cwd: input.cwd, source: input.source },
    title: input.title || derived,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  }
}
