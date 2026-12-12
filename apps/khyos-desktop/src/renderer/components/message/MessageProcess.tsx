// khy-canary: Khy-20261201-DESKTOP-MESSAGE-PROCESS
import type { DesktopTurnTranscript } from '../../../shared/desktopTranscript'
import { projectDesktopTranscript } from '../../../shared/desktopTranscript'

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

/** Context metadata + narration only. Raw prompts never enter the transcript. */
export function MessageProcess({ transcript }: { transcript?: DesktopTurnTranscript }) {
  if (!transcript) return null
  const projection = projectDesktopTranscript(transcript)
  const context = projection.context
  const hasContext = !!context && (
    context.systemPromptPresent === true ||
    !!context.model ||
    !!context.provider ||
    !!context.adapter ||
    (context.categories?.length || 0) > 0 ||
    (context.sources?.length || 0) > 0
  )
  if (!hasContext && projection.narration.length === 0) return null

  return (
    <div className="space-y-2 pl-10 pr-1">
      {hasContext ? (
        <details className="rounded-lg border border-border/50 bg-surface/60 px-3 py-2 text-xs">
          <summary className="cursor-pointer select-none text-foreground-muted">
            上下文信息
            {context.model ? (
              <span className="ml-2 font-mono text-foreground/70">
                {context.model}
                {context.modelSource ? (
                  <span className="ml-1 text-foreground-muted">({context.modelSource})</span>
                ) : null}
              </span>
            ) : null}
          </summary>
          <div className="mt-2 space-y-1.5 text-foreground/70">
            {context.systemPromptPresent === true ? (
              <div>系统提示词：已注入（正文不展示）</div>
            ) : null}
            {context.categories?.map((category) => (
              <div key={category.name} className="flex items-center justify-between gap-3">
                <span>{category.name}</span>
                <span className="font-mono text-foreground-muted">{formatTokens(category.tokens)} tokens</span>
              </div>
            ))}
            {context.sources?.map((source) => (
              <div key={source.kind} className="flex items-center justify-between gap-3 text-foreground-muted">
                <span>{source.kind}</span>
                <span className="font-mono">
                  {source.present ? '已注入' : '未使用'}
                  {source.count !== undefined ? ` · ${source.count}` : ''}
                  {source.tokens !== undefined ? ` · ${formatTokens(source.tokens)} tokens` : ''}
                </span>
              </div>
            ))}
            {context.contextWindow ? (
              <div className="flex items-center justify-between gap-3 text-foreground-muted">
                <span>上下文窗口</span>
                <span className="font-mono">{formatTokens(context.contextWindow)} tokens</span>
              </div>
            ) : null}
          </div>
        </details>
      ) : null}
      {projection.narration.length > 0 ? (
        <details
          className="rounded-lg border border-border/40 bg-surface/40 px-3 py-2 text-xs"
          data-testid="chat-message-process-narration"
        >
          <summary className="cursor-pointer select-none text-foreground-muted">
            <span>关键步骤 · {projection.narration.length}</span>
            {projection.narration.length > 0 ? (
              <span className="ml-2 inline-block max-w-[70%] align-middle truncate text-foreground/60">
                {projection.narration[projection.narration.length - 1].text}
              </span>
            ) : null}
          </summary>
          <div className="mt-2 space-y-1.5 max-h-64 overflow-auto">
            {projection.narration.map((entry) => (
              <div key={entry.id} className="flex items-start gap-2 text-xs leading-relaxed">
                <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-brand/60" aria-hidden="true" />
                <span className="whitespace-pre-wrap break-words text-foreground/70">{entry.text}</span>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}
