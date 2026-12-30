// khy-canary: Khy-20261223-DESKTOP-TIMELINE
import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { MarkdownRenderer } from './MarkdownRenderer'
import { useTicker } from '../ui/useTicker'
import type { DesktopTimelineItem } from '../../../shared/desktopTranscript'

/**
 * Arrival-ordered desktop the timeline (thinking / narration / tool / answer /
 * permission / failover / round_meta). Items come from the backend TimelineStore
 * through the host, so the desktop and the TUI render the exact same order and
 * segmentation instead of two aggregated cards (思考摘要 + 关键步骤) + one big
 * markdown block.
 */

const TOOL_LABELS: Record<string, string> = {
  web_search: 'search',
  websearch: 'search',
  web_fetch: 'fetch',
  webfetch: 'fetch',
  read: 'read',
  readfile: 'read',
  write: 'write',
  writefile: 'write',
  create_file: 'write',
  createfile: 'write',
  edit: 'edit',
  editfile: 'edit',
  multiedit: 'edit',
  multi_edit: 'edit',
  apply_patch: 'edit',
  applypatch: 'edit',
  patch: 'edit',
  replace_at_location: 'edit',
  replaceatlocation: 'edit',
  delete: 'delete',
  deletefile: 'delete',
  delete_file: 'delete',
  remove: 'delete',
  removefile: 'delete',
  rm: 'delete',
  unlink: 'delete',
  rmdir: 'delete',
  bash: 'shell',
  shell: 'shell',
  powershell: 'shell',
  pwsh: 'shell',
  cmd: 'shell',
  terminal: 'shell',
}

function safeParseResult(result: unknown): unknown {
  if (typeof result !== 'string') return result
  const trimmed = result.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

function prettyJsonPretty(value: unknown, maxChars = 4000): string {
  const parsed = typeof value === 'string' ? safeParseResult(value) : value
  if (parsed == null) return value == null ? '' : String(value)
  try {
    const text = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2)
    return text.length > maxChars ? `${text.slice(0, maxChars - 12)}\n…（已截断）` : text
  } catch {
    return String(value)
  }
}

function describeStructuredShape(parsed: unknown): string {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    for (const key of ['results', 'items', 'entries', 'matches', 'hits', 'sources']) {
      if (Array.isArray(rec[key])) return `${(rec[key] as unknown[]).length} 条结果`
    }
    if (typeof rec.count === 'number') return `${rec.count} 条结果`
    if (typeof rec.total === 'number') return `${rec.total} 条结果`
    const keys = Object.keys(rec)
    return keys.length > 0 ? `JSON 对象 · ${keys.length} 字段（${keys.slice(0, 4).join(', ')}${keys.length > 4 ? '…' : ''}）` : 'JSON 对象'
  }
  if (Array.isArray(parsed)) return `JSON 数组 · ${parsed.length} 项`
  return ''
}

function maybeJsonMarkdown(text: string): string {
  const s = String(text || '').trim()
  if (!s || (s[0] !== '{' && s[0] !== '[')) return text
  const parsed = safeParseResult(s)
  if (parsed == null) return text
  return `\`\`\`json\n${prettyJsonPretty(parsed, 4000)}\n\`\`\``
}

export function summarizeToolArgs(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input : ''
  const rec = input as Record<string, unknown>
  const keys = ['query', 'q', 'command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'url', 'keyword', 'prompt', 'description']
  for (const key of keys) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) {
      const one = value.replace(/\s+/g, ' ').trim()
      return one.length > 60 ? `${one.slice(0, 60)}…` : one
    }
  }
  const keysList = Object.keys(rec)
  return keysList.length > 0 ? keysList.slice(0, 3).join(', ') : ''
}

export function summarizeToolResultText(result: unknown, error?: unknown, structuredResult?: unknown): string {
  const raw = error !== undefined && error !== '' ? error : result
  if (raw == null && structuredResult == null) return ''
  const parsed = structuredResult !== undefined && structuredResult !== null
    ? structuredResult
    : safeParseResult(raw)
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    for (const key of ['results', 'items', 'entries', 'matches', 'hits', 'sources']) {
      const val = rec[key]
      if (Array.isArray(val)) return `${val.length} 条结果`
    }
    if (typeof rec.count === 'number') return `${rec.count} 条结果`
    if (typeof rec.total === 'number') return `${rec.total} 条结果`
    if (typeof rec.summary === 'string') return clipOne(rec.summary)
    if (typeof rec.message === 'string') return clipOne(rec.message)
    if (rec.deleted === true) return '已删除'
    if (typeof rec.lines === 'number') return `${rec.lines} 行`
    if (typeof rec.text === 'string') return clipOne(rec.text)
    if (rec.success === true) return '成功'
    const shape = describeStructuredShape(rec)
    if (shape) return clipOne(shape)
  }
  if (Array.isArray(parsed)) return describeStructuredShape(parsed)
  const text = typeof raw === 'string' ? raw : JSON.stringify(parsed || raw)
  const lines = String(text || '').split('\n').map((ln) => ln.trim()).filter(Boolean)
  return clipOne(lines[0] || '')
}

function clipOne(text: string): string {
  const one = String(text || '').replace(/\s+/g, ' ').trim()
  return one.length > 56 ? `${one.slice(0, 56)}…` : one
}

function toolLabel(name: string): string {
  const n = String(name || 'tool').trim()
  return TOOL_LABELS[n.toLowerCase().replace(/[\s_-]/g, '')] || n
}

function describeTool(item: DesktopTimelineItem, now = Date.now()): string {
  const rawLabel = toolLabel(item.name || 'tool')
  const label =
    item.toolKind && ['write', 'edit', 'delete'].includes(item.toolKind) && rawLabel === 'shell'
      ? item.toolKind
      : rawLabel
  let args = summarizeToolArgs(item.name || '', item.input)
  const inputRec = item.input && typeof item.input === 'object' ? (item.input as Record<string, unknown>) : null
  if (
    (label === 'write' || label === 'edit') &&
    inputRec &&
    typeof inputRec.content === 'string' &&
    inputRec.content
  ) {
    args = `${args}${args ? ' ' : ''}(${inputRec.content.split('\n').length} 行)`
  }
  const status =
    item.status === 'running'
      ? '… 运行中'
      : item.status === 'error'
        ? '✗ 失败'
        : '✓ 完成'
  const durMs =
    Number(item.elapsedMs) > 0
      ? Number(item.elapsedMs)
      : item.completedAt && item.startedAt && item.completedAt > item.startedAt
        ? item.completedAt - item.startedAt
        : item.status === 'running' && item.startedAt
          ? Math.max(0, now - Number(item.startedAt))
          : 0
  const dur = durMs > 0 ? ` ${(durMs / 1000).toFixed(1)}s` : ''
  const summary = summarizeToolResultText(item.result, item.error, item.structuredResult)
  return `${label}${args ? ` ${args}` : ''}  ${status}${dur}${summary ? ` · ${summary}` : ''}`
}

function collectUrls(items: DesktopTimelineItem[]): string[] {
  const urls: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.kind !== 'tool') continue
    const text = `${item.result || ''}\n${item.error || ''}`
    const matches = text.match(/https?:\/\/[^\s)\]"'<>]+/gi) || []
    for (const raw of matches) {
      const url = raw.replace(/[.,;:!?，。；：！？、]+$/, '')
      if (!url || seen.has(url)) continue
      seen.add(url)
      urls.push(url)
      if (urls.length >= 20) return urls
    }
  }
  return urls
}

function artifactLabel(action: string | undefined): string {
  if (action === 'delete') return '删除'
  if (action === 'edit') return '编辑'
  if (action === 'read') return '读取'
  return '写入'
}

function actionBadgeClass(action: string | undefined): string {
  if (action === 'delete') return 'bg-destructive/15 text-destructive border-destructive/30'
  if (action === 'edit') return 'bg-warning/15 text-warning-text border-warning/30'
  return 'bg-blue-500/15 text-blue-600 border-blue-500/30'
}

function ToolArtifacts({ items }: { items: NonNullable<DesktopTimelineItem['artifacts']> }) {
  if (!items || items.length === 0) return null
  return (
    <div className="mt-2 space-y-1" data-testid="timeline-tool-artifacts">
      <div className="text-[11px] font-medium text-foreground-muted">产物: 共 {items.length} 项</div>
      {items.map((a, i) => {
        const stats = [
          typeof a.added === 'number' && a.added > 0 ? `+${a.added}` : '',
          typeof a.removed === 'number' && a.removed > 0 ? `-${a.removed}` : '',
          typeof a.lines === 'number' && a.lines > 0 ? `${a.lines} 行` : '',
        ]
          .filter(Boolean)
          .join(' ')
        return (
          <div key={`${a.path}-${i}`} className="flex items-start gap-1.5 text-[11px] leading-relaxed min-w-0" data-testid="timeline-tool-artifact">
            <span className={`shrink-0 px-1 rounded border text-[10px] leading-4 ${actionBadgeClass(a.action)}`}>
              {artifactLabel(a.action)}
            </span>
            <span className="min-w-0 flex-1 font-mono text-foreground/80 break-all">{a.path}</span>
            {stats ? <span className="shrink-0 font-mono text-foreground-muted">{stats}</span> : null}
            {a.via === 'shell' ? <span className="shrink-0 text-[10px] text-foreground-muted">via shell</span> : null}
          </div>
        )
      })}
    </div>
  )
}

function richListOf(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as Record<string, unknown>
    for (const key of ['results', 'items', 'entries', 'matches', 'hits']) {
      if (Array.isArray(rec[key])) return rec[key] as unknown[]
    }
  }
  return null
}

function resultMetaText(parsed: unknown): string {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
  const rec = parsed as Record<string, unknown>
  const bits: string[] = []
  if (typeof rec.query === 'string' && rec.query.trim()) bits.push(`查询: ${rec.query.trim()}`)
  if (typeof rec.engine === 'string' && rec.engine.trim()) bits.push(`引擎: ${rec.engine.trim()}`)
  if (typeof rec.provider === 'string' && rec.provider.trim()) bits.push(`来源: ${rec.provider.trim()}`)
  if (typeof rec.total === 'number') bits.push(`共 ${rec.total} 条`)
  if (typeof rec.count === 'number') bits.push(`共 ${rec.count} 条`)
  if (typeof rec.elapsedMs === 'number') bits.push(`耗时 ${rec.elapsedMs}ms`)
  if (rec.cached === true) bits.push('缓存命中')
  return bits.join(' · ')
}

function resultEntryExtra(rec: Record<string, unknown>): string[] {
  const extras: Array<[string, string]> = [
    ['source', '来源'],
    ['publishedAt', '时间'],
    ['publishDate', '时间'],
    ['date', '时间'],
    ['author', '作者'],
    ['score', '评分'],
    ['rank', '排名'],
    ['category', '分类'],
  ]
  const out: string[] = []
  for (const [key, label] of extras) {
    const value = rec[key]
    if (value === undefined || value === null || value === '') continue
    out.push(`${label}: ${String(value).slice(0, 120)}`)
  }
  return out
}

function ToolResultView({ item, expanded }: { item: DesktopTimelineItem; expanded: boolean }) {
  const raw = item.status === 'error' ? item.error || '' : item.result || ''
  const parsed = item.structuredResult !== undefined ? item.structuredResult : safeParseResult(raw)
  const rich = richListOf(parsed)
  const meta = resultMetaText(parsed)
  const metaLine = meta ? (
    <div className="mb-1 text-[11px] font-mono text-foreground-muted" data-testid="timeline-tool-result-meta">
      {meta}
    </div>
  ) : null
  if (rich && rich.length > 0) {
    const limit = expanded ? 20 : 3
    return (
      <div className="mt-2" data-testid="timeline-tool-result">
        <div className="mb-1 text-[11px] font-medium text-foreground-muted">结果: 共 {rich.length} 条</div>
        {metaLine}
        <div className="space-y-1.5">
          {rich.slice(0, limit).map((entry, i) => {
            const rec = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : { value: entry }
            const title = String(rec.title || rec.name || rec.value || '').trim()
            const url = String(rec.url || rec.link || rec.href || '').trim()
            const snippet = String(rec.snippet || rec.description || rec.summary || '').trim()
            const extras = resultEntryExtra(rec)
            return (
              <div key={i} className="flex gap-1.5 text-[11px] leading-relaxed min-w-0" data-testid="timeline-tool-result-item">
                <span className="shrink-0 w-5 text-right text-foreground-muted tabular-nums">{i + 1}.</span>
                <div className="min-w-0 flex-1">
                  {url ? (
                    <a href={url} target="_blank" rel="noreferrer noopener" className="text-blue-600 hover:underline break-all font-medium">
                      {title || url}
                    </a>
                  ) : (
                    <span className="text-foreground/85 break-words font-medium">{title || url}</span>
                  )}
                  {title && url ? <div className="font-mono text-[10.5px] text-foreground-muted break-all">{url}</div> : null}
                  {snippet ? (
                    <div className="text-foreground/70 break-words">
                      {snippet.length > (expanded ? 240 : 120) ? `${snippet.slice(0, expanded ? 240 : 120)}…` : snippet}
                    </div>
                  ) : null}
                  {extras.length > 0 ? (
                    <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[10.5px] text-foreground-muted">
                      {extras.map((ex) => <span key={ex}>{ex}</span>)}
                    </div>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
        {rich.length > limit ? (
          <div className="mt-1 text-[11px] text-foreground-muted">… 另有 {rich.length - limit} 项（展开查看全部）</div>
        ) : null}
      </div>
    )
  }
  let previewRaw: unknown = parsed
  let exitCode: number | undefined
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    if (typeof rec.exitCode === 'number') exitCode = rec.exitCode
    for (const key of ['text', 'output', 'content', 'summary', 'message']) {
      if (typeof rec[key] === 'string' && rec[key].trim()) {
        previewRaw = rec[key]
        break
      }
    }
  }
  if (previewRaw == null || previewRaw === '') {
    return metaLine ? <div className="mt-2" data-testid="timeline-tool-result">{metaLine}</div> : null
  }
  const text = prettyJsonPretty(previewRaw)
  const lines = text.split('\n')
  const shown = expanded ? lines.slice(0, 60) : lines.slice(0, 5)
  return (
    <div className="mt-2" data-testid="timeline-tool-result">
      <div className="mb-1 text-[11px] font-medium text-foreground-muted">
        结果: 共 {lines.length} 行{exitCode !== undefined ? ` · 退出码 ${exitCode}` : ''}
      </div>
      {metaLine}
      <div className={`max-h-64 overflow-auto rounded bg-input px-2 py-1.5 font-mono text-[11px] leading-relaxed ${item.status === 'error' ? 'text-destructive' : 'text-foreground/75'}`}>
        {shown.map((line, i) => (
          <div key={i} className="flex gap-1.5 min-w-0">
            <span className="w-7 shrink-0 text-right text-foreground-muted tabular-nums select-none">{i + 1}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words">{line}</span>
          </div>
        ))}
      </div>
      {lines.length > shown.length ? (
        <div className="mt-1 text-[11px] text-foreground-muted">… 展开查看全部结果（共 {lines.length} 行）</div>
      ) : null}
    </div>
  )
}

export function TimelineToolCard({ item }: { item: DesktopTimelineItem }) {
  const [expanded, setExpanded] = useState(false)
  const now = useTicker(item.status === 'running', 100)
  const resultValue = item.structuredResult !== undefined ? item.structuredResult : (item.status === 'error' ? item.error || '' : item.result || '')
  const inputText = prettyJsonPretty(item.input || {})
  const resultText = prettyJsonPretty(resultValue)
  const hasInput = inputText && inputText !== '{}' && inputText.trim() !== ''
  const desc = describeTool(item, now)
  const allDiffRows = item.diff && Array.isArray(item.diff.rows) ? item.diff.rows : []
  const diffLimit = expanded ? 120 : 3
  const diffRows = allDiffRows.slice(0, diffLimit)
  const diffPath = item.diff && item.diff.filePath ? ` · ${item.diff.filePath}` : ''
  return (
    <div className="rounded-lg border border-border/50 bg-surface/40 px-2.5 py-1.5 text-xs" data-testid="timeline-tool">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') setExpanded((v) => !v)
        }}
        aria-expanded={expanded}
        className="w-full flex items-center gap-2 text-left min-w-0"
      >
        <span className="font-mono text-foreground-muted shrink-0">▸</span>
        <span className="min-w-0 flex-1 truncate font-mono text-foreground/85">{desc}</span>
        <span className="shrink-0 text-foreground-muted">[Enter/点击 展开]</span>
      </button>
      <ToolArtifacts items={item.artifacts || []} />
      <ToolResultView item={item} expanded={expanded} />
      {allDiffRows.length > 0 ? (
        <div className="mt-2" data-testid="timeline-tool-diff">
          <div className="mb-1 text-[11px] font-medium text-foreground-muted">
            变更{diffPath} (+{item.diff?.added || 0} -{item.diff?.removed || 0})
          </div>
          <div className="max-h-48 overflow-auto rounded bg-input px-2 py-1.5 font-mono text-[11px] leading-relaxed">
            {diffRows.map((row, i) => {
              const sign = row.kind === 'add' ? '+' : row.kind === 'del' || row.kind === 'remove' ? '-' : ' '
              const num = row.kind === 'add' ? row.numNew ?? row.num : row.num ?? row.numNew
              const lineClass =
                row.kind === 'add'
                  ? 'text-green-600'
                  : row.kind === 'del' || row.kind === 'remove'
                    ? 'text-red-600'
                    : 'text-foreground-muted'
              return (
                <div key={i} className={`flex gap-1.5 min-w-0 ${lineClass}`}>
                  <span className="w-7 shrink-0 text-right text-foreground-muted tabular-nums select-none">
                    {num !== undefined && num !== null ? num : ''}
                  </span>
                  <span className="shrink-0 select-none">{sign}</span>
                  <span className="min-w-0 whitespace-pre-wrap break-words">{row.text || ''}</span>
                </div>
              )
            })}
          </div>
          {allDiffRows.length > diffRows.length ? (
            <div className="mt-1 text-[11px] text-foreground-muted">
              … 展开查看全部 {allDiffRows.length} 变更行
            </div>
          ) : null}
        </div>
      ) : null}
      {expanded && (hasInput || resultText) ? (
        <div className="mt-2 space-y-2" data-testid="timeline-tool-json">
          {hasInput ? (
            <div>
              <div className="mb-1 text-[11px] font-medium text-foreground-muted">输入（结构化 JSON）</div>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-input px-2.5 py-2 font-mono text-[11px] text-foreground/75">
                {inputText}
              </pre>
            </div>
          ) : null}
          {resultText ? (
            <div>
              <div className="mb-1 text-[11px] font-medium text-foreground-muted">
                {item.status === 'error' ? '错误（结构化 JSON）' : '结果（结构化 JSON）'}
              </div>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-input px-2.5 py-2 font-mono text-[11px] text-foreground/75">
                {resultText}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function ThinkingRun({ items, isStreaming }: { items: DesktopTimelineItem[]; isStreaming: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const text = items.map((item) => item.text || '').join('\n').trim()
  if (!text) return null
  const lines = text.split('\n')
  const running = isStreaming || items.some((item) => item.state === 'streaming')
  const visible = expanded ? lines : lines.slice(-3)
  const more = lines.length > 3
  return (
    <div
      className={`border-l-2 pl-3 py-1 text-xs leading-relaxed whitespace-pre-wrap break-words ${
        running ? 'border-l-blue-500 text-foreground/85' : 'border-l-slate-400/50 text-foreground-muted/70'
      }`}
      data-testid="timeline-thinking"
    >
      {visible.map((line, i) => (
        <div key={i}>{line}</div>
      ))}
      {more ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-[11px] text-foreground-muted hover:text-foreground underline-offset-2 hover:underline"
        >
          {expanded ? '收起' : `展开全部（${lines.length} 行）`}
        </button>
      ) : null}
    </div>
  )
}

export function TimelineView({
  items,
  isStreaming = false,
  noProcessNote = false,
}: {
  items: DesktopTimelineItem[]
  isStreaming?: boolean
  noProcessNote?: boolean
}) {
  const urls = useMemo(() => collectUrls(items), [items])
  const hasThinking = items.some((item) => item.kind === 'thinking' && (item.text || '').trim())
  const nodes: ReactNode[] = []

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item.kind === 'thinking') {
      const run = [item]
      while (i + 1 < items.length && items[i + 1].kind === 'thinking') {
        i += 1
        run.push(items[i])
      }
      nodes.push(<ThinkingRun key={`th-${i}`} items={run} isStreaming={isStreaming} />)
      continue
    }
    if (item.kind === 'tool') {
      nodes.push(<TimelineToolCard key={`tool-${item.id || i}`} item={item} />)
      continue
    }
    if (item.kind === 'narration') {
      const text = String(item.text || '').trim()
      if (!text) continue
      nodes.push(
        <div key={`n-${item.id || i}`} className="text-sm text-foreground/80 leading-relaxed" data-testid="timeline-narration">
          {item.evaluation ? <span className="mr-1 text-warning-text" aria-hidden="true">◌</span> : null}
          <MarkdownRenderer content={maybeJsonMarkdown(text)} isStreaming={false} />
        </div>
      )
      continue
    }
    if (item.kind === 'answer' || item.kind === 'pending') {
      const text = String(item.text || '')
      if (!text.trim()) continue
      nodes.push(
        <div key={`a-${item.id || i}`} className="text-sm text-foreground leading-relaxed" data-testid="timeline-answer">
          <MarkdownRenderer content={maybeJsonMarkdown(text)} isStreaming={item.state === 'streaming'} />
        </div>
      )
      continue
    }
    if (item.kind === 'interjection') {
      const text = String(item.text || '').trim()
      if (!text) continue
      nodes.push(
        <div
          key={`ij-${item.id || i}`}
          className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-foreground leading-relaxed"
          data-testid="timeline-interjection"
        >
          <div className="mb-0.5 text-[11px] font-medium text-primary">你中途插话</div>
          <div className="whitespace-pre-wrap break-words">{text}</div>
        </div>
      )
      continue
    }
    if (item.kind === 'permission') {
      nodes.push(
        <div key={`p-${item.id || i}`} className="rounded-lg border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-xs text-warning-text">
          ⏸ {item.text || '权限确认'}
        </div>
      )
      continue
    }
    if (item.kind === 'failover') {
      nodes.push(
        <div key={`f-${item.id || i}`} className="rounded-lg border border-border/60 bg-surface/50 px-2.5 py-1.5 text-xs text-foreground-muted">
          ⇄ {item.text || '通道切换'}
        </div>
      )
      continue
    }
    if (item.kind === 'round_meta') {
      nodes.push(
        <div key={`r-${item.id || i}`} className="text-[11px] text-foreground-muted">
          {item.text}
        </div>
      )
    }
  }

  return (
    <div className="space-y-2.5 pr-1" data-testid="desktop-timeline">
      {noProcessNote && !hasThinking ? (
        <div className="text-xs text-foreground-muted" data-testid="timeline-no-process">
          该模型无过程输出（当前档位没有 reasoning 通道），可切换到带 reasoning 的档位查看思考过程。
        </div>
      ) : null}
      {nodes}
      {urls.length > 0 ? (
        <div className="rounded-lg border border-border/50 bg-surface/40 px-2.5 py-2 text-xs" data-testid="timeline-sources">
          <div className="mb-1 font-medium text-foreground-muted">来源</div>
          <ul className="space-y-1">
            {urls.map((url, i) => (
              <li key={i} className="truncate">
                <a href={url} target="_blank" rel="noreferrer noopener" className="text-blue-600 hover:underline">
                  {url}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

export default TimelineView
