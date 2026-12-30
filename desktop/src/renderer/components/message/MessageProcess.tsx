// khy-canary: Khy-20261201-DESKTOP-MESSAGE-PROCESS
import type { DesktopTurnTranscript } from '../../../shared/desktopTranscript'
import { projectDesktopTranscript } from '../../../shared/desktopTranscript'
import { modelTierLabel, isLightModelTier, LIGHT_MODEL_HINT } from '../../utils/useModelCatalog'

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

/** Context metadata + narration only. Raw prompts never enter the transcript. */
export function MessageProcess({ transcript, showNarration = true }: { transcript?: DesktopTurnTranscript; showNarration?: boolean }) {
  if (!transcript) return null
  const projection = projectDesktopTranscript(transcript)
  const context = projection.context
  // 阶段 2：上下文信息以实际应答模型为准：优先 finalize 回传的 servedModel
  //（网关实际 served），其次请求期解析的 resolvedModel（非 auto 时二者应一致），
  // 最后才退回 context.model。auto 选择允许自动切换，展示实际选中的模型。
  const servedModel = String(context?.servedModel || '').trim()
  const requestedModel = String(context?.resolvedModel || '').trim()
  const actualModel = servedModel || requestedModel || String(context?.model || '').trim()
  const autoModel = context?.autoModel === true
  const modelAlias = String(context?.modelAlias || '').trim()
  const modelTier = String(context?.tier || '').trim().toLowerCase()
  const tierText = modelTierLabel(modelTier)
  const light = isLightModelTier(modelTier)
  const hasContext = !!context && (
    context.systemPromptPresent === true ||
    !!context.model ||
    !!context.provider ||
    !!context.adapter ||
    (context.categories?.length || 0) > 0 ||
    (context.sources?.length || 0) > 0
  )
  if (!hasContext && (showNarration === false || projection.narration.length === 0)) return null

  return (
    <div className="space-y-2 pl-10 pr-1">
      {hasContext ? (
        <details className="rounded-lg border border-border/50 bg-surface/60 px-3 py-2 text-xs">
          <summary className="cursor-pointer select-none text-foreground-muted">
            上下文信息
            {actualModel ? (
              <span className="ml-2 inline-flex flex-col align-middle">
                <span className="font-mono text-foreground/70">{actualModel}</span>
                <span className="text-[10px] text-foreground-muted">
                  实际模型{modelAlias && modelAlias !== actualModel ? `（别名 ${modelAlias}）` : ''}
                  {tierText ? ` · ${tierText}` : ''}
                  {context.modelSource ? ` · ${context.modelSource}` : ''}
                </span>
              </span>
            ) : null}
          </summary>
          <div className="mt-2 space-y-1.5 text-foreground/70">
            {actualModel ? (
              <div className="flex items-center justify-between gap-3">
                <span>实际模型</span>
                <span className="font-mono text-foreground/80">{actualModel}</span>
              </div>
            ) : null}
            {autoModel ? (
              <div className="flex items-center justify-between gap-3 text-foreground-muted">
                <span>选择方式</span>
                <span>Auto（自动切换）</span>
              </div>
            ) : null}
            {modelAlias ? (
              <div className="flex items-center justify-between gap-3 text-foreground-muted">
                <span>选择别名</span>
                <span className="font-mono">{modelAlias}</span>
              </div>
            ) : null}
            {tierText ? (
              <div className="flex items-center justify-between gap-3 text-foreground-muted">
                <span>能力档</span>
                <span className={`font-mono ${light ? 'text-orange-500' : ''}`}>{tierText}</span>
              </div>
            ) : null}
            {light ? (
              <div className="text-[10px] text-orange-500">{LIGHT_MODEL_HINT}</div>
            ) : null}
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
      {showNarration && projection.narration.length > 0 ? (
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
