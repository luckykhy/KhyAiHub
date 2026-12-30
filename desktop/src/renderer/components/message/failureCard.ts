// failureCard.ts — 从 assistant 正文里识别后端失败卡片（failureCardModel 的框线文本）
// 并解析成结构化字段。桌面端拿到的失败回复是给终端对齐设计的一坨框线文本，经
// Markdown 渲染后行会被揉碎（单换行在 markdown 里不换行、宽体字符撑歪边框），
// 所以在渲染层把它换回真正的卡片组件。
//
// 后端格式真源：core/runtime/node/backend/src/services/gateway/failureCardModel.js
// 的 renderFailureCard（有测试锁格式）。解析必须能跟随后端演进而不崩——
// 认不出的行直接忽略，认不出的整体形态返回 null 走原有正文渲染，绝不猜测。

export interface FailureCardFields {
  /** 卡片标题（首行，如「本次请求未能完成 —— 模型不存在」） */
  title: string
  /** 机器码（如 MODEL_NOT_FOUND），取自首行末尾的 [CODE] */
  code: string
  /** 主因通道名（✗ 行） */
  channel: string
  /** 主因 HTTP 状态码；0 = 没有真实打过上游 */
  statusCode: number
  /** 原因行（人话或上游原文，可能带后端截断的「…」） */
  reason: string
  /** 来源行（密钥池 / 端点 / 模型串），三者齐备才出现 */
  source?: { pool: string; endpoint: string; model: string }
  /** ⚠ 该通道此前失败处于冷却中（缓存跳过，不是新的上游拒绝） */
  virtualSkip: boolean
  /** 冷却剩余秒数（快照，后端卡片「冷却时间剩余: N 秒」行）；0 = 未给出 */
  cooldownSeconds: number
  /** 「下一步」编号动作（原文保留反引号，由视图层转行内代码） */
  actions: string[]
  /** 「可换」候选（api:pool:model 三段式串） */
  alternatives: string[]
  /** 未安装/未启用的通道数（与主因分档，不许平级罗列） */
  noiseCount: number
  /** 未安装通道被点名的名字 */
  noiseNames: string[]
  /** 本轮可恢复（说「继续」即可续跑） */
  resumable: boolean
}

export interface ParsedFailureCard {
  card: FailureCardFields
  /** 去掉卡片块后剩下的正文（恢复注记 / 继续提示），交给 Markdown 渲染 */
  rest: string
}

// 标题签名：后端 TITLES 表全部以这两句开头（CANCELLED 是「请求已取消」）。
// 卡片框线本身不作为唯一判据——模型自己画 ASCII 框是合法输出，不能被劫持。
const TITLE_SIGNATURE = /本次请求未能完成|请求已取消/

const CODE_TAG_RE = /\[([A-Za-z][A-Za-z0-9_]{1,30})\]\s*$/
const STATUS_TAG_RE = /\s·\s*HTTP\s+(\d{3})\s*$/i
const NOISE_RE = /^▸\s*另有\s*(\d+)\s*个通道未安装\/未启用\s*(?:（([^）]*)）)?/
const ACTION_RE = /^(\d+)\.\s*(.+)$/

function isBorderLine(line: string): boolean {
  const t = line.trimStart()
  return t.startsWith('│') || t.startsWith('|')
}

function stripBorder(line: string): string {
  const t = line.trimStart().slice(1)
  return t.startsWith(' ') ? t.slice(1) : t
}

/** 解析一张卡片块；blockBorder 只含卡片内部的行（不含 ┌ / └ 行）。 */
function parseRows(innerLines: string[]): Omit<FailureCardFields, 'title' | 'code'> | null {
  const out = {
    channel: '',
    statusCode: 0,
    reason: '',
    source: undefined as { pool: string; endpoint: string; model: string } | undefined,
    virtualSkip: false,
    cooldownSeconds: 0,
    actions: [] as string[],
    alternatives: [] as string[],
    noiseCount: 0,
    noiseNames: [] as string[],
    resumable: false,
  }
  let seenChannel = false
  let seenReason = false
  let inActions = false
  for (const raw of innerLines) {
    const text = isBorderLine(raw) ? stripBorder(raw) : raw
    const t = text.trim()
    if (!t) {
      // 空行（└ 单独一行）：「下一步」段结束；动作列表遇到非编号行也停
      inActions = false
      continue
    }
    if (!seenChannel && t.startsWith('✗')) {
      out.channel = t.slice(1).trim()
      seenChannel = true
      continue
    }
    const reasonMatch = t.match(/^原因[:：]\s*(.+)$/)
    if (reasonMatch && !seenReason) {
      const body = reasonMatch[1]
      const status = body.match(STATUS_TAG_RE)
      out.statusCode = status ? Number(status[1]) : 0
      out.reason = (status ? body.replace(STATUS_TAG_RE, '') : body).trim()
      seenReason = true
      continue
    }
    const srcMatch = t.match(/^来源[:：]\s*(.+)$/)
    if (srcMatch && !out.source) {
      const parts = srcMatch[1].split('·').map((s) => s.trim()).filter(Boolean)
      out.source = {
        pool: parts[0] || '',
        endpoint: parts[1] || '',
        model: parts[2] || '',
      }
      continue
    }
    if (t.startsWith('⚠') && /该通道此前失败/.test(t)) {
      out.virtualSkip = true
      continue
    }
    const cooldownMatch = t.match(/^冷却时间剩余[:：]\s*(\d+)\s*秒/)
    if (cooldownMatch) {
      out.cooldownSeconds = Number(cooldownMatch[1])
      continue
    }
    if (t === '下一步') {
      inActions = true
      continue
    }
    const altMatch = t.match(/^可换[:：]\s*(.+)$/)
    if (altMatch) {
      out.alternatives = altMatch[1].split('·').map((s) => s.trim()).filter(Boolean)
      continue
    }
    const noiseMatch = t.match(NOISE_RE)
    if (noiseMatch) {
      out.noiseCount = Number(noiseMatch[1]) || 0
      out.noiseNames = (noiseMatch[2] || '')
        // 后端把超出点名上限的折叠成「kiro, cursor 等 6 个」，尾缀不属名字
        .replace(/等\s*\d+\s*个$/, '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      continue
    }
    if (/本轮可恢复/.test(t)) {
      out.resumable = true
      continue
    }
    const actionMatch = t.match(ACTION_RE)
    if (actionMatch && inActions) {
      out.actions.push(actionMatch[2].trim())
      continue
    }
    inActions = false
  }
  return seenChannel || seenReason ? out : null
}

/**
 * 从消息正文里提取失败卡片。
 *
 * 找到带标题签名的卡片块 → 返回结构化字段 + 去掉卡片块的剩余正文；
 * 没有卡片 / 形态认不出 → null（调用方走原有渲染，行为不变）。
 *
 * 流式期 └ 还没到也认（块延伸到当前正文末尾），卡片会随 chunk 渐进补全；
 * 若 └ 缺失但后面还有非卡片正文，只吃到最后一行框线为止。
 */
export function parseFailureCard(content: string): ParsedFailureCard | null {
  if (!content || !/┌/.test(content)) return null
  const lines = content.split('\n')
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trimStart()
    if (t.startsWith('┌')) {
      start = i
      break
    }
  }
  if (start < 0) return null

  const header = lines[start].trimStart().slice(1).replace(/^[─-]\s*/, '')
  const codeMatch = header.match(CODE_TAG_RE)
  const title = (codeMatch ? header.slice(0, header.length - codeMatch[0].length) : header).trim()
  if (!codeMatch || !TITLE_SIGNATURE.test(title)) return null

  // 卡片块边界：└ 行；缺 └（流式中 / 被截断）则只吃到最后一行框线
  let end = -1
  let lastBorder = -1
  for (let i = start + 1; i < lines.length; i++) {
    const t = lines[i].trimStart()
    if (/^└[─-]*\s*$/.test(t)) {
      end = i
      break
    }
    if (isBorderLine(lines[i]) || !lines[i].trim()) lastBorder = i
    else break
  }
  // └ 缺失：只有当块后面没有别的正文时才吃到末尾；否则不劫持（形态可疑）
  const inner =
    end >= 0 ? lines.slice(start + 1, end) : lastBorder >= start + 1 ? lines.slice(start + 1, lastBorder + 1) : lines.slice(start + 1)

  const fields = parseRows(inner)
  if (!fields) return null

  const rest =
    (end >= 0 ? [...lines.slice(0, start), ...lines.slice(end + 1)] : [...lines.slice(0, start), ...lines.slice(start + 1 + inner.length)])
      .join('\n')
      .replace(/^\s+/, '')
      .replace(/\s+$/, '')

  return {
    card: { title, code: codeMatch[1], ...fields },
    rest,
  }
}
