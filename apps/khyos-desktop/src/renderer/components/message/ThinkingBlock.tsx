import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Icon } from '../ui/Icon'
import { Spinner } from '../ui/Spinner'
import {
  filterEchoThinkingSteps,
  isTraceEchoOfProduct,
  selectThinkingPreview,
  splitThinkingSteps,
} from './thinkingStructure'

/**
 * 思维链折叠块（assistant 消息专用）。
 * 默认收起，整条头部是唯一切换入口；text 为空时整体不渲染。
 *
 * 主阅读路径只展示关键步骤；完整原始思考放进二级折叠，避免内心独白噪声。
 * `showReasoning` 关闭时本块整体不渲染，但 MessageProcess 的关键步骤仍独立保留。
 */
export function ThinkingBlock({
  text,
  isStreaming = false,
  enabled = true,
  productText = '',
}: {
  text: string
  isStreaming?: boolean
  enabled?: boolean
  productText?: string
}) {
  if (!text || enabled === false) return null

  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!expanded || !isStreaming) return
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [expanded, isStreaming, text])

  const rawSteps = useMemo(() => splitThinkingSteps(text), [text])
  const steps = useMemo(() => filterEchoThinkingSteps(rawSteps, productText), [rawSteps, productText])
  const echo = isTraceEchoOfProduct(text, productText)
  const preview = selectThinkingPreview(steps, isStreaming)
  const title = isStreaming ? t('chat.reasoning.thinking') : t('chat.reasoning.thought')

  return (
    <div className="mb-3 rounded-xl border border-border border-l-2 border-l-trajectory-reasoning bg-reasoning-surface overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        aria-expanded={expanded}
        data-testid="chat-reasoning-trigger"
        className="w-full flex items-center gap-2 px-3 py-2.5 text-sm text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors"
      >
        <span className={`transition-transform duration-200 text-xs ${expanded ? 'rotate-90' : ''}`}>
          <Icon name="chevron-right" size={12} />
        </span>
        <span className="font-medium shrink-0">{title}</span>
        {isStreaming && <Spinner size="sm" className="shrink-0 text-trajectory-reasoning" />}
        {!expanded && !echo && steps.length > 0 && (
          <span className="min-w-0 flex-1 truncate text-xs font-normal text-foreground-muted">{preview}</span>
        )}
        {steps.length > 0 && (
          <span className="shrink-0 text-xs text-foreground-muted">{steps.length}</span>
        )}
        <span className="text-xs text-foreground-muted ml-auto shrink-0">
          {expanded ? t('chat.message.collapse') : t('chat.message.expand')}
        </span>
      </button>
      {expanded && (
        <div className="px-3 pb-3 animate-slide-down">
          {echo ? (
            <div className="text-xs text-foreground-muted" data-testid="chat-reasoning-echo">
              {t('chat.reasoning.sameAsContent')}
            </div>
          ) : (
            <>
              {/* 全文只有这一处出口：步骤本身就是全文的分段，不再另开二级折叠重复一遍。 */}
              <div
                ref={bodyRef}
                aria-label={t('chat.reasoning.fullThinking')}
                className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground-muted"
                data-testid="chat-reasoning-full-text"
              >
                {steps.length > 0 ? (
                  <div data-testid="chat-reasoning-key-steps">
                    <div className="mb-1.5 text-[11px] font-medium text-foreground-muted">
                      {t('chat.reasoning.keySteps')}
                    </div>
                    <ol className="space-y-2">
                      {steps.map((step) => (
                        <li key={step.index} className="flex gap-2">
                          <span className="shrink-0 w-4 text-right tabular-nums text-[11px] opacity-70">
                            {step.index}
                          </span>
                          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{step.text}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : (
                  <>{text}</>
                )}
                {isStreaming && <span className="khy-stream-caret" aria-hidden="true" />}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
