// failureNotice.ts — 认「网关失败通知」的**无框线**形态，拆成结构化字段交给卡片渲染。
//
// 为什么需要：后端这段文案是给终端排版写的 —— 一行一条、靠缩进分层、行间只有单个
// \n。进聊天正文就交给 Markdown，而 Markdown 里单 \n 是软换行（渲染成一个空格），
// 于是标题 / [CODE] / 通道 / 「真实失败原因」/ 下一步指引被拼成一句 154 字的长句；
// 更糟的是以 `- ` 开头的那条会把其后**所有**行吞进同一个列表项（实测 764 字挤在
// 一个 <li> 里）。2026-12-10 人报障「错误文案渲染不清晰」即此。
//
// 分工：带 ┌─ 框的卡片归 failureCard.parseFailureCard；本文件只管没有框的那种
// （信封首屏 + 失败墙 + 指引）。首行不是失败标题 → null，绝不劫持模型自己的输出。
//
// 后端格式真源：services/gateway/cliFailureEnvelope.js 的 renderCliFailureEnvelope
// （有测试锁格式）。解析必须能跟随后端演进而不崩——认不出的行一律进正文，不猜。

/** 信封首屏字段。缺的一律空值，渲染层按空省略。 */
export interface FailureNoticeHead {
  /** 「本次请求未能完成 —— 目标通道不可用」 */
  title: string
  /** 机器码（CHANNEL_EXHAUSTED 等）；信封不给则为空 */
  code: string
  /** `通道:` 行的适配器名（零尝试的信封没有这一行） */
  channel: string
  /** `通道: x (504)` 里的状态码；0 = 没打过上游 */
  statusCode: number
  /** `— ` 之后的人话详情 */
  reason: string
  /** `路由:` 行原文（钉选 strict 等） */
  routing: string
  /** 信封自带的 `→ ` 指引 */
  hints: string[]
}

export type FailureNoticeLine =
  /** 段标题（「真实失败原因:」「免费方案 (推荐):」）；warn = 原文带 ⚠ */
  | { kind: 'section'; text: string; warn: boolean }
  /** `- ` / `• ` / `▸ ` 行 */
  | { kind: 'bullet'; text: string }
  /** `→ ` 行 */
  | { kind: 'arrow'; text: string }
  /** 其余正文行 */
  | { kind: 'text'; text: string }

export interface FailureNotice {
  head: FailureNoticeHead
  lines: FailureNoticeLine[]
}

// 标题签名：后端 TITLES 表全部以这两句开头（CANCELLED 是「请求已取消」）。
const TITLE_RE = /^⚠\s*(?:本次请求未能完成|请求已取消)/
const CODE_LINE_RE = /^\[([A-Za-z][A-Za-z0-9_]{1,30})\]$/
const CODE_TAIL_RE = /\s*\[([A-Za-z][A-Za-z0-9_]{1,30})\]\s*$/
// `通道: api (504) [cancelled] — 请求超时 (504): …`
const CHANNEL_RE = /^通道[:：]\s*(\S+)\s*(?:\((\d{3})\))?\s*(?:\[[^\]]*\])?\s*(?:—+\s*([\s\S]*))?$/

/** 这一行像不像段标题：短句 + 冒号结尾（「真实失败原因:」「免费方案 (推荐):」）。 */
const SECTION_RE = /^(⚠\s*)?([^\n]{1,24})[:：]$/

function trimmed(v: string | undefined): string {
  return (v || '').trim()
}

function classify(rawLine: string): FailureNoticeLine {
  const t = rawLine.trim()
  const bullet = t.match(/^(?:[-*]|[•·▸])\s+([\s\S]*)$/)
  if (bullet) return { kind: 'bullet', text: trimmed(bullet[1]) }
  if (t.startsWith('→')) return { kind: 'arrow', text: trimmed(t.replace(/^→\s*/, '')) }
  const section = t.match(SECTION_RE)
  if (section) return { kind: 'section', text: trimmed(section[2]), warn: Boolean(section[1]) }
  return { kind: 'text', text: t }
}

/**
 * 解析无框线失败通知。首行不是失败标题 / 认不出信封首屏 → null（调用方走原渲染）。
 */
export function parseFailureNotice(content: string): FailureNotice | null {
  if (!content) return null
  const all = content.replace(/\r\n?/g, '\n').split('\n')

  let first = -1
  for (let i = 0; i < all.length; i++) {
    if (all[i].trim()) {
      first = i
      break
    }
  }
  if (first < 0) return null
  const titleLine = all[first].trim()
  if (!TITLE_RE.test(titleLine)) return null

  let title = titleLine.replace(/^⚠\s*/, '').trim()
  let code = ''
  const inlineCode = title.match(CODE_TAIL_RE)
  if (inlineCode) {
    // 有的消费面把首行压平过（`⚠ 本次请求未能完成 [NONE]`），码贴在标题尾巴上。
    code = inlineCode[1]
    title = title.slice(0, title.length - inlineCode[0].length).trim()
  }

  const head: FailureNoticeHead = {
    title,
    code,
    channel: '',
    statusCode: 0,
    reason: '',
    routing: '',
    hints: [],
  }

  // 首屏 = 连续的「[CODE] / 通道: / 路由: / → 指引」行，遇空行或别的段落即止。
  let i = first + 1
  for (; i < all.length; i++) {
    const t = all[i].trim()
    if (!t) {
      i++
      break
    }
    const codeLine = t.match(CODE_LINE_RE)
    if (codeLine && !head.code) {
      head.code = codeLine[1]
      continue
    }
    const channelLine = t.match(CHANNEL_RE)
    if (channelLine && !head.channel) {
      head.channel = trimmed(channelLine[1])
      head.statusCode = channelLine[2] ? Number(channelLine[2]) : 0
      head.reason = trimmed(channelLine[3])
      continue
    }
    if (t.startsWith('路由:') || t.startsWith('路由：')) {
      head.routing = trimmed(t.replace(/^路由[:：]\s*/, ''))
      continue
    }
    if (t.startsWith('→')) {
      head.hints.push(trimmed(t.replace(/^→\s*/, '')))
      continue
    }
    break
  }

  // 既没有码也没有通道行 → 不是信封（只是碰巧以 ⚠ 开头的正文），不接管。
  if (!head.code && !head.channel && head.hints.length === 0) return null

  const lines: FailureNoticeLine[] = []
  for (; i < all.length; i++) {
    if (!all[i].trim()) continue
    lines.push(classify(all[i]))
  }

  return { head, lines }
}
