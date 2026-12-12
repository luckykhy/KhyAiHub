// 工具改动的红绿 ±行模型（host → renderer 的载荷契约）。
//
// 行由后端 `runtime/node/backend/src/cli/writeDiffRows.js` 生产，形状与终端端
// 逐字节一致（kind/num/numNew/text）——四端共用同一份「改了什么」，渲染层只负责
// 上色与折叠。渲染层不再自己解析 before/after 算 diff：那会让桌面端与终端端
// 各有一套口径，同一次改动两端显示不一致。
export type DiffRowKind = 'add' | 'del' | 'ctx' | 'gap' | 'meta' | 'more' | 'stat'

export interface DiffRow {
  kind: DiffRowKind
  /** 旧文件 1-based 行号（del/ctx）；单列 gutter 下 add 行也用它表示新行号。 */
  num?: number
  /** 新文件 1-based 行号（双列 gutter 开时 ctx/add 行携带）。 */
  numNew?: number
  text: string
}

export interface ToolDiff {
  filePath: string
  rows: DiffRow[]
  added: number
  removed: number
  /** 行数超过上限被截断：界面必须说明「还有 N 行未显示」，不许假装完整。 */
  truncated: boolean
  /**
   * 写入前后的完整内容。只在实时通道（host → 渲染层）携带，用于语法高亮视图；
   * 转录持久化时被丢弃（JSONL 里只留 rows），回放时可由工具参数重建。
   */
  beforeContent?: string
  afterContent?: string
  /** beforeContent 为空 = 新建文件；汇总面板据此显示 added 而不是 modified。 */
  created?: boolean
}

/** 单次工具结果进入渲染层的行数上限；超出部分不传，由 truncated 标记兜底说明。 */
export const MAX_DIFF_ROWS = 2000
/** 高亮视图的全文上限：再大就不值得经 IPC 搬运，退回行视图。 */
export const MAX_DIFF_CONTENT_CHARS = 100_000
const MAX_ROW_TEXT_CHARS = 4000
const MAX_FILE_PATH_CHARS = 1000

const ROW_KINDS = new Set<DiffRowKind>(['add', 'del', 'ctx', 'gap', 'meta', 'more', 'stat'])

function nonNegativeInt(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

/**
 * 唯一净化入口：无论 diff 来自 host IPC 还是转录回读，都必须过这里。
 * 默认丢弃全文（转录持久化口径）；只有实时展示通道显式传 `keepContent: true`。
 */
export function sanitizeToolDiff(
  value: unknown,
  opts: { keepContent?: boolean } = {},
): ToolDiff | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const rec = value as Record<string, unknown>
  const rawRows = Array.isArray(rec.rows) ? rec.rows : []
  const rows: DiffRow[] = []
  for (const raw of rawRows) {
    if (rows.length >= MAX_DIFF_ROWS) break
    if (!raw || typeof raw !== 'object') continue
    const r = raw as Record<string, unknown>
    const kind = String(r.kind || '')
    if (!ROW_KINDS.has(kind as DiffRowKind)) continue
    const text = typeof r.text === 'string' ? r.text : ''
    const row: DiffRow = { kind: kind as DiffRowKind, text: text.slice(0, MAX_ROW_TEXT_CHARS) }
    const num = nonNegativeInt(r.num)
    const numNew = nonNegativeInt(r.numNew)
    if (num !== undefined) row.num = num
    if (numNew !== undefined) row.numNew = numNew
    rows.push(row)
  }
  if (rows.length === 0) return undefined

  const out: ToolDiff = {
    filePath: typeof rec.filePath === 'string' ? rec.filePath.slice(0, MAX_FILE_PATH_CHARS) : '',
    rows,
    added: nonNegativeInt(rec.added) ?? rows.filter((row) => row.kind === 'add').length,
    removed: nonNegativeInt(rec.removed) ?? rows.filter((row) => row.kind === 'del').length,
    truncated: rec.truncated === true,
  }
  if (opts.keepContent === true) {
    if (typeof rec.beforeContent === 'string') {
      out.beforeContent = rec.beforeContent.slice(0, MAX_DIFF_CONTENT_CHARS)
    }
    if (typeof rec.afterContent === 'string') {
      out.afterContent = rec.afterContent.slice(0, MAX_DIFF_CONTENT_CHARS)
    }
    if (rec.created === true || (out.beforeContent === '' && !!out.afterContent)) out.created = true
  }
  return out
}

export interface DiffPreviewContents {
  beforeContent: string
  afterContent: string
  filePath: string
}

/**
 * 从工具参数重建「写入前/后」内容（纯函数，不读盘）。
 * 用途有二：host 在 `_khyWriteDiff` 缺失时兜底出行；回放时给只有 rows 的旧转录补全文，
 * 让高亮视图仍可用。Edit 只能看到被替换的片段（old_string → new_string），
 * 因为真正的文件前态早已被后续改动覆盖，读盘只会得到错误的 before。
 */
export function previewContentsFromToolInput(
  toolName: string,
  input: unknown,
): DiffPreviewContents | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const params = input as Record<string, unknown>
  const name = String(toolName || '').toLowerCase().replace(/[^a-z]/g, '')
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
  const filePath =
    str(params.file_path) || str(params.filePath) || str(params.path) || ''

  if (name === 'write' || name === 'writefile' || name === 'createfile') {
    const content = str(params.content) ?? str(params.new_content)
    if (content === undefined) return null
    return { beforeContent: '', afterContent: content, filePath }
  }
  if (name === 'edit' || name === 'editfile') {
    const oldStr = str(params.old_string) ?? str(params.oldString) ?? str(params.old_str)
    const newStr = str(params.new_string) ?? str(params.newString) ?? str(params.new_str)
    if (oldStr === undefined || newStr === undefined) return null
    return { beforeContent: oldStr, afterContent: newStr, filePath }
  }
  if (name === 'multiedit') {
    const edits = Array.isArray(params.edits) ? params.edits : []
    const olds: string[] = []
    const news: string[] = []
    for (const entry of edits) {
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      const oldStr = str(e.old_string) ?? str(e.oldString) ?? str(e.old_str)
      const newStr = str(e.new_string) ?? str(e.newString) ?? str(e.new_str)
      if (oldStr === undefined || newStr === undefined) continue
      olds.push(oldStr)
      news.push(newStr)
    }
    if (olds.length === 0) return null
    return { beforeContent: olds.join('\n'), afterContent: news.join('\n'), filePath }
  }
  return null
}
