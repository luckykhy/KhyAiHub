// thinkingStructure.ts — 思维链的结构化纯逻辑（无 React、无 IO、可单测）。
//
// 为什么要它：思维链此前只是一坨纯文本（ThinkingBlock 里一个 {text} + whitespace-pre-wrap），
// 于是三个诉求都落不了地——
//   · 关键词提不出来：过程里的关键术语混在流水句里，没有可点的标签；
//   · 过程不够结构化：一整块文本只能顺序读，不能逐步扫描；
//   · 过程与产物分不开：模型只输出思考过程时，同一段文本会同时出现在正文与思维块里，
//     两个通道各占一份，屏幕上就是「同一段话出现两次」。
//
// 本模块只做三件纯的事：
//   1. splitThinkingSteps      —— 把思维链切成可逐步扫描的步骤；
//   2. extractThinkingKeywords —— 从思维链里抽关键词（显式标记 > 强调片段 > 词频）；
//   3. isTraceEchoOfProduct    —— 判定「正文与思维链同源」，供渲染层只展示一次。
//
// 口径说明：关键词抽取不引第三方分词器（CJK 分词没有零依赖的可靠实现）。优先级是
// 「显式标记 > 强调片段 > 词频」：前两类精度高、后一类召回高，全程确定性（同输入同输出，
// 频次并列时按首次出现位置）。CJK 走二元组词频近似 —— 这是**召回优先、精度有限**的
// 诚实近似，不是分词。

/** 思维链的一个步骤：一段连续文本 + 一行摘要（折叠态/扫描视图用）。 */
export interface ThinkingStep {
  /** 1 起的序号 */
  index: number
  /** 步骤全文（保留模型自己的换行与列表符） */
  text: string
  /** 首行摘要（截断到 80 字），用于一眼扫过 */
  headline: string
  /** 关键步骤的短解释：保留前两句，避免把整段内心独白铺到主视图。 */
  explanation: string
}

const HEADLINE_MAX = 80
const EXPLANATION_MAX = 180

function buildExplanation(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  const sentences = compact.match(/[^。！？!?]+[。！？!?]?/g) || [compact]
  const out = sentences.slice(0, 2).join('').trim()
  return out.length > EXPLANATION_MAX ? `${out.slice(0, EXPLANATION_MAX)}…` : out
}

/** 步骤切分：空行分段；连续编号列表按行拆，段内其它换行原样保留。 */
export function splitThinkingSteps(trace: string): ThinkingStep[] {
  const src = typeof trace === 'string' ? trace : ''
  if (!src.trim()) return []
  const blocks = src.split(/\r?\n\s*\r?\n/)
  const steps: ThinkingStep[] = []
  for (const block of blocks) {
    const text = block.replace(/^\s+/, '').replace(/\s+$/, '')
    if (!text.trim()) continue
    const lines = text.split(/\r?\n/)
    const numbered = lines.filter((line) => /^\s*\d+[.、)]\s+/.test(line))
    const pieces = numbered.length >= 2 && numbered.length === lines.filter((line) => line.trim()).length
      ? numbered
      : [text]
    for (const piece of pieces) {
      const pieceText = piece.trim()
      if (!pieceText) continue
      const firstLine = pieceText.split(/\r?\n/).find((line) => line.trim().length > 0) ?? ''
      const headline = firstLine.trim()
      steps.push({
        index: steps.length + 1,
        text: pieceText,
        headline: headline.length > HEADLINE_MAX ? `${headline.slice(0, HEADLINE_MAX)}…` : headline,
        explanation: buildExplanation(pieceText),
      })
    }
  }
  return steps
}

/** 折叠态只展示最新稳定步骤标题，不回退原始最后一行。 */
export function selectThinkingPreview(steps: ThinkingStep[], _isStreaming = false): string {
  const latest = steps[steps.length - 1]
  return latest?.headline || '正在整理思路'
}

/** 精确步骤级回显过滤：只删正文已完整覆盖的步骤，不做模糊匹配。 */
export function filterEchoThinkingSteps(steps: ThinkingStep[], productText: string): ThinkingStep[] {
  const product = normalizeForCompare(productText)
  if (!product) return steps
  return steps.filter((step) => {
    const text = normalizeForCompare(step.text)
    return !(text.length >= 8 && product.includes(text))
  })
}

/** 常见英文词/虚词：出现在思维链里但不是「关键词」。 */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'has', 'was', 'were', 'are',
  'not', 'but', 'you', 'your', 'our', 'its', 'it', 'in', 'on', 'at', 'to', 'of', 'or', 'if',
  'is', 'be', 'by', 'as', 'an', 'we', 'i', 'he', 'she', 'they', 'them', 'then',
  'there', 'here', 'what', 'which', 'who', 'how', 'why', 'when', 'where', 'all', 'can',
  'will', 'would', 'should', 'could', 'about', 'into', 'than', 'so', 'no', 'yes', 'use',
  'used', 'using', 'get', 'got', 'make', 'made', 'need', 'want', 'see', 'also', 'more',
  'most', 'some', 'such', 'only', 'just', 'like', 'now', 'new', 'one', 'two', 'out',
])

/** 常见中文虚词/通用词：二元组词频近似里必须排掉的噪声。 */
const CJK_STOP_WORDS = new Set([
  '我们', '你们', '他们', '这个', '那个', '这些', '那些', '什么', '怎么', '这样', '那样',
  '因为', '所以', '但是', '如果', '可以', '需要', '应该', '已经', '正在', '然后', '最后',
  '首先', '其次', '一个', '现在', '之后', '之前', '上面', '下面', '这里', '那里', '进行',
  '使用', '通过', '对于', '关于', '以及', '或者', '而且', '并且', '不过', '只是', '还是',
  '一些', '每个', '所有', '其中', '以上', '以下', '而且', '不过', '开始', '继续', '直接',
])

/**
 * 关键词抽取（确定性）。
 *
 * @param trace 思维链全文
 * @param limit 最多返回多少个关键词
 */
export function extractThinkingKeywords(trace: string, limit = 8): string[] {
  const src = typeof trace === 'string' ? trace : ''
  if (!src.trim() || limit <= 0) return []

  const picked: string[] = []
  const seen = new Set<string>()
  const push = (raw: string) => {
    const term = raw
      .replace(/^[\s"'「『“*#>\-•·、,，]+/, '')
      .replace(/[\s"'」』”*：:，,、；;。.!！?？]+$/, '')
      .trim()
    if (!term || term.length > 24) return
    const key = term.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    picked.push(term)
  }

  // A. 显式标记行：「关键词：…」「关键点：…」「要点：…」「Key points: …」
  const marker =
    /(?:关键(?:词|点|结论)|要点|核心(?:要点)?|重点|key\s*(?:words?|points?|terms?))\s*[:：]/i
  for (const line of src.split(/\r?\n/)) {
    const hit = marker.exec(line)
    if (!hit) continue
    const tail = line.slice(hit.index + hit[0].length)
    for (const part of tail.split(/[、,，;；/|]|\t|\s{2,}/)) {
      if (picked.length >= limit) break
      // 拉丁短语按词拆（"max tokens" → max / tokens），中文词组整块保留。
      if (/[A-Za-z]/.test(part) && /\s/.test(part.trim())) {
        for (const word of part.trim().split(/\s+/)) push(word)
      } else {
        push(part)
      }
    }
    if (picked.length >= limit) break
  }

  // B. 强调片段：**粗体**、「引号」、『书名号』、“弯引号” —— 模型自己标出来的重点。
  if (picked.length < limit) {
    const emphasis =
      /\*\*([^*\n]{1,40})\*\*|「([^」\n]{1,40})」|『([^』\n]{1,40})』|“([^”\n]{1,40})”/g
    let m: RegExpExecArray | null
    while ((m = emphasis.exec(src)) !== null && picked.length < limit) {
      push(m[1] || m[2] || m[3] || m[4] || '')
    }
  }

  // C. 拉丁词/标识符词频（≥3 字符），并列按首次出现位置。
  if (picked.length < limit) {
    const tokens = src.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || []
    const counts = new Map<string, { count: number; first: number }>()
    tokens.forEach((token, idx) => {
      const key = token.toLowerCase()
      if (STOP_WORDS.has(key)) return
      const hit = counts.get(key)
      if (hit) {
        hit.count += 1
      } else {
        counts.set(key, { count: 1, first: idx })
      }
    })
    const ranked = [...counts.entries()].sort((a, b) => {
      if (b[1].count !== a[1].count) return b[1].count - a[1].count
      return a[1].first - b[1].first
    })
    for (const [key, info] of ranked) {
      if (picked.length >= limit) break
      if (seen.has(key)) continue
      const original = tokens.find((t, i) => t.toLowerCase() === key && i >= info.first)
      if (original) push(original)
    }
  }

  // D. CJK 二元组词频近似（召回优先）：没有零依赖分词器时的诚实近似。
  if (picked.length < limit) {
    const runs = src.match(/[一-鿿]{2,}/g) || []
    const counts = new Map<string, { count: number; first: number }>()
    let order = 0
    for (const run of runs) {
      for (let i = 0; i + 2 <= run.length; i++) {
        const gram = run.slice(i, i + 2)
        if (CJK_STOP_WORDS.has(gram)) continue
        const hit = counts.get(gram)
        if (hit) {
          hit.count += 1
        } else {
          counts.set(gram, { count: 1, first: order++ })
        }
      }
    }
    const ranked = [...counts.entries()].sort((a, b) => {
      if (b[1].count !== a[1].count) return b[1].count - a[1].count
      return a[1].first - b[1].first
    })
    const selectedGrams: string[] = []
    for (const [gram, info] of ranked) {
      if (picked.length >= limit) break
      if (info.count < 2 || seen.has(gram)) continue
      if (selectedGrams.some((pickedGram) => pickedGram[0] === gram[1] || pickedGram[1] === gram[0])) continue
      selectedGrams.push(gram)
      push(gram)
    }
  }

  return picked.slice(0, limit)
}

/** 比较用的归一：折叠空白、去首尾空白。 */
export function normalizeForCompare(text: string): string {
  const src = typeof text === 'string' ? text : ''
  return src.replace(/\s+/g, ' ').trim()
}

/**
 * 判定「正文与思维链同源」。
 *
 * 同源 = 正文（归一后）完整覆盖了思维链（归一后），或两者相等。命中时渲染层只展示
 * 一次（正文那份），不再把同一段文本在思维块里重复一遍 —— 同一段话在屏幕上出现两次，
 * 就是「思维链和产物混在一起」最直观的症状。
 *
 * 反向不判：思维链比正文长（模型在过程里复述了答案）不算同源，思维链里仍有正文没有的
 * 内容，藏起来等于把过程也藏了。
 */
export function isTraceEchoOfProduct(trace: string, product: string): boolean {
  const t = normalizeForCompare(trace)
  const p = normalizeForCompare(product)
  if (!t || !p) return false
  if (t === p) return true
  return p.includes(t)
}
