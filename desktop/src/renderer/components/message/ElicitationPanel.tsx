import { useState, useEffect, useRef } from 'react'
import { DiffViewer } from './DiffViewer'
import {
  collaborationRemainingSeconds,
  collaborationRequestView,
  collaborationTypedPhrase,
  collaborationTypedRequired,
  formatCollaborationCountdown,
  collaborationResourceText,
  collaborationDiffPreview,
  buildCollaborationResponse,
  buildBatchItemDecisions,
} from '../../../shared/collaboration'
import type { CollaborationRequest, CollaborationResponse, CollaborationAction } from '../../../shared/collaboration'
import type { ToolDiff } from '../../../shared/toolDiff'

const SCOPE_LABEL: Record<string, string> = {
  once: '仅本次',
  task: '本任务',
  always: '始终允许',
}

function actionLabel(action: CollaborationAction): string {
  if (action.scope !== 'once' && action.decision === 'allow') {
    return `${action.label}（${SCOPE_LABEL[action.scope] || action.scope}）`
  }
  return action.label
}

function previewText(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function DiffPreviewEvidence({ value }: { value: unknown }) {
  if (!Array.isArray(value)) {
    return (
      <pre className="whitespace-pre-wrap break-all text-foreground-muted mt-1">{previewText(value)}</pre>
    )
  }
  return (
    <div className="mt-1 space-y-1">
      {value.map((entry, i) => {
        if (!entry || typeof entry !== 'object') {
          return <div key={i} className="break-all text-foreground-muted">{previewText(entry)}</div>
        }
        const e = entry as Record<string, unknown>
        if (e.kind === 'diff-summary') {
          return (
            <div key={i} className="flex items-center gap-2">
              <span className="text-foreground-muted">{String(e.summary || '改动')}</span>
              {typeof e.additions === 'number' && <span className="text-success-text">+{String(e.additions)}</span>}
              {typeof e.deletions === 'number' && <span className="text-destructive">-{String(e.deletions)}</span>}
            </div>
          )
        }
        if (e.kind === 'file-list') {
          return (
            <div key={i} className="space-y-0.5">
              {(Array.isArray(e.files) ? e.files : []).map((file, j) => (
                <div key={j} className="break-all text-foreground-muted">{previewText(file)}</div>
              ))}
            </div>
          )
        }
        if (e.kind === 'test-result') {
          return (
            <div key={i} className="text-foreground-muted">
              {String(e.suite || '测试')}：{String(e.passed ?? 0)}/{String(e.total ?? 0)} 通过
              {Number(e.failed) > 0 ? `，失败 ${String(e.failed)}` : ''}
            </div>
          )
        }
        if (e.kind === 'artifact-ref') {
          return (
            <div key={i} className="break-all text-foreground-muted">
              附件：{previewText(e.ref)}
              {e.mediaType ? ` (${String(e.mediaType)})` : ''}
            </div>
          )
        }
        return (
          <pre key={i} className="whitespace-pre-wrap break-all text-foreground-muted">
            {previewText(e.kind === 'text' ? e.text : entry)}
          </pre>
        )
      })}
    </div>
  )
}

export function ElicitationPanel({
  questions,
  request,
  onSubmit,
  onRespond,
  onDismiss,
  submitting = false,
  expired = false,
  submitError,
  previewDiff,
}: {
  questions?: Array<{
    id: string
    question: string
    options?: string[]
    allowCustom?: boolean
  }>
  request?: CollaborationRequest
  onSubmit?: (answers: Record<string, string | string[]>) => void
  onRespond?: (response: CollaborationResponse) => void
  onDismiss?: () => void
  submitting?: boolean
  expired?: boolean
  submitError?: string
  previewDiff?: ToolDiff
}) {
  const legacyQuestions = questions || []
  const [currentIndex, setCurrentIndex] = useState(0)
  const [answers, setAnswers] = useState<Record<string, string | string[]>>({})
  const [customAnswer, setCustomAnswer] = useState('')
  const [customActive, setCustomActive] = useState(false)
  const [expanded, setExpanded] = useState(true)
  const [selectedActionId, setSelectedActionId] = useState('')
  const [typed, setTyped] = useState('')
  const [allowedItemIds, setAllowedItemIds] = useState<string[]>([])
  const [now, setNow] = useState(() => Date.now())
  const expiredRef = useRef(false)

  const canonicalQuestions = request?.questions || []
  const isClarification = request?.kind === 'clarification'
  const isBatch = request?.kind === 'batch'
  const canonicalCurrent = isClarification ? canonicalQuestions[currentIndex] : undefined
  const legacyCurrent = !isClarification ? legacyQuestions[currentIndex] : undefined
  const isLast = currentIndex >= (isClarification ? canonicalQuestions.length : legacyQuestions.length) - 1
  const remaining = request ? collaborationRemainingSeconds(request.expiresAt, now) : null
  const requestView = request ? collaborationRequestView(request) : null
  const typedPhrase = request ? collaborationTypedPhrase(request) : 'YES'

  useEffect(() => {
    if (!request) return
    const preferred = request.actions.find((action) => action.recommended) || request.actions[0]
    setSelectedActionId(preferred?.id || '')
    setAllowedItemIds([])
    setTyped('')
    setAnswers({})
    setCurrentIndex(0)
    setCustomAnswer('')
    setCustomActive(false)
    expiredRef.current = false
  }, [request])

  useEffect(() => {
    if (!request?.expiresAt) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [request?.expiresAt])

  useEffect(() => {
    if (remaining !== 0 || expiredRef.current || submitting || expired) return
    expiredRef.current = true
    onDismiss?.()
  }, [remaining, onDismiss, submitting, expired])

  const selectedAction =
    request?.actions.find((action) => action.id === selectedActionId)
    || request?.actions.find((action) => action.recommended)
    || request?.actions[0]
  const typedRequired = !!request && collaborationTypedRequired(request, selectedAction)
  const typedReady = !typedRequired || selectedAction?.decision !== 'allow' || typed === typedPhrase

  const respondAction = (action: { id: string; decision: string }, answerOverride?: Record<string, string | string[]>, itemIdsOverride?: string[]) => {
    if (!request || !onRespond || submitting) return
    const response = buildCollaborationResponse(request, {
      actionId: action.id,
      typed: typedRequired && action.decision === 'allow' ? typed : undefined,
      answers: isClarification ? answerOverride || answers : undefined,
      // 动作按钮的「允许本批」是明确全批授权；主提交按钮仍按勾选项精确提交。
      itemDecisions: isBatch ? buildBatchItemDecisions(request, itemIdsOverride ?? allowedItemIds) : undefined,
    })
    if (response) onRespond(response)
  }

  const selectCanonicalOption = (questionId: string, optionId: string, multiSelect?: boolean) => {
    setCustomActive(false)
    setCustomAnswer('')
    setAnswers((previous) => {
      if (!multiSelect) return { ...previous, [questionId]: optionId }
      const prior = Array.isArray(previous[questionId]) ? previous[questionId] as string[] : []
      return {
        ...previous,
        [questionId]: prior.includes(optionId) ? prior.filter((entry) => entry !== optionId) : [...prior, optionId],
      }
    })
  }

  const currentCustomAnswer = (): string | null => {
    if (!canonicalCurrent) return null
    if (customActive || (isClarification && canonicalCurrent.allowCustom && customAnswer.trim())) return customAnswer.trim() || null
    return null
  }

  const submitCanonical = () => {
    if (!request || !selectedAction || !typedReady || submitting) return
    if (isClarification) {
      const merged = { ...answers }
      const custom = currentCustomAnswer()
      if (canonicalCurrent && custom) merged[canonicalCurrent.questionId] = custom
      const complete = canonicalQuestions.every((question) => {
        const value = merged[question.questionId]
        return Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value.length > 0
      })
      if (!complete) return
      respondAction(selectedAction, merged)
      return
    }
    respondAction(selectedAction)
  }

  const handleLegacySelect = (questionId: string, answer: string) => {
    setAnswers((previous) => ({ ...previous, [questionId]: answer }))
  }

  const handleLegacySubmit = () => {
    if (!legacyCurrent || !onSubmit || submitting) return
    const merged = legacyCurrent.allowCustom && customAnswer.trim()
      ? { ...answers, [legacyCurrent.id]: customAnswer.trim() }
      : answers
    onSubmit(merged)
  }

  const handleNext = () => {
    if (isLast) {
      if (isClarification) submitCanonical()
      else handleLegacySubmit()
    } else {
      setCurrentIndex((index) => index + 1)
      setCustomAnswer('')
      setCustomActive(false)
    }
  }

  if (!request && legacyQuestions.length === 0) return null
  const title = request?.presentation.title || '需要确认'
  const summary = request?.presentation.summary || ''
  const headerKind = isBatch ? '批次确认' : isClarification ? '需要你选择' : '需要确认'

  // 卡片槽位：宽度由外层消息列统一约束，不再自带 khy-content-col
  // （嵌套会二次收窄 32px，与消息行边距错位）
  return (
    <div className="my-3 w-full rounded-xl border border-border bg-interaction-ask-surface overflow-hidden animate-slide-down">
      <div className="flex items-center gap-2 px-4 py-3 border-b border-border">
        <span className="text-sm">{isClarification ? '?' : '!'}</span>
        <span className="text-sm font-medium text-interaction-ask-foreground">{request ? headerKind : '需要确认'}</span>
        {request?.stage && request.stage !== 'enforce' && (
          <span className="rounded bg-surface-hover px-2 py-0.5 text-xs text-foreground-muted">协作预览</span>
        )}
        {remaining !== null && (
          <span className={`text-xs tabular-nums ${remaining <= 30 ? 'text-warning-text' : 'text-foreground-muted'}`}>
            {remaining > 0 ? `剩余 ${formatCollaborationCountdown(remaining)}` : '已到期'}
          </span>
        )}
        <span className="text-xs text-foreground-muted ml-auto">
          {isClarification ? `${currentIndex + 1} / ${canonicalQuestions.length}` : request?.kind === 'batch' ? `${request.items.length} 项` : ''}
        </span>
        <button
          onClick={() => setExpanded(!expanded)}
          className="p-1 rounded text-foreground-muted hover:text-foreground text-xs"
        >
          {expanded ? '收起' : '展开'}
        </button>
      </div>

      {expanded && request && (
        <div className="p-4 space-y-3">
          <div>
            <div className="text-sm font-medium text-foreground">{title}</div>
            {summary && <div className="text-xs text-foreground-muted mt-1 leading-relaxed">{summary}</div>}
          </div>

          {isClarification && canonicalCurrent && (
            <div className="space-y-3">
              <div className="text-xs font-semibold text-foreground-muted">{canonicalCurrent.header}</div>
              {canonicalCurrent.description && <div className="text-xs text-foreground-muted">{canonicalCurrent.description}</div>}
              <div className="text-sm text-foreground">{canonicalCurrent.question}</div>
              <div className="space-y-1.5">
                {canonicalCurrent.options.map((option) => {
                  const selected = customActive ? false : canonicalCurrent.multiSelect
                    ? Array.isArray(answers[canonicalCurrent.questionId]) && (answers[canonicalCurrent.questionId] as string[]).includes(option.id)
                    : answers[canonicalCurrent.questionId] === option.id
                  return (
                    <button
                      key={option.id}
                      disabled={submitting}
                      aria-pressed={selected}
                      onClick={() => selectCanonicalOption(canonicalCurrent.questionId, option.id, canonicalCurrent.multiSelect)}
                      className={`w-full text-left px-3 py-2.5 rounded-lg border transition-all text-sm ${selected ? 'border-brand bg-selected text-foreground' : 'border-card-border bg-card hover:bg-surface-hover text-foreground/80'}`}
                    >
                      <span className="flex items-center gap-2">
                        <span>{option.label}</span>
                        {option.id === canonicalCurrent.recommendedOptionId && (
                          <span className="text-[10px] text-brand border border-brand/30 rounded px-1 py-px">推荐</span>
                        )}
                      </span>
                      {option.description && <span className="block text-xs text-foreground-muted mt-1">{option.description}</span>}
                      {option.preview !== undefined && (
                        <span className="block whitespace-pre-wrap text-xs text-foreground-muted mt-1 font-mono">{previewText(option.preview)}</span>
                      )}
                    </button>
                  )
                })}
                {canonicalCurrent.allowCustom && (
                  <div>
                    <button
                      disabled={submitting}
                      aria-pressed={customActive}
                      onClick={() => {
                        setCustomActive(true)
                        setAnswers((previous) => ({ ...previous, [canonicalCurrent.questionId]: '' }))
                      }}
                      className={`w-full text-left px-3 py-2.5 rounded-lg border text-sm ${customActive ? 'border-brand bg-selected text-foreground' : 'border-card-border bg-card hover:bg-surface-hover text-foreground/80'}`}
                    >
                      其他（自定义回答）
                    </button>
                    {customActive && (
                      <input
                        value={customAnswer}
                        disabled={submitting}
                        onChange={(event) => setCustomAnswer(event.target.value)}
                        placeholder="输入你的回答…"
                        className="mt-2 w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {isBatch && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-xs text-foreground-muted">
                <button onClick={() => setAllowedItemIds(request.items.map((item) => item.itemId))} className="text-brand hover:underline">全选</button>
                <button onClick={() => setAllowedItemIds([])} className="text-brand hover:underline">清空</button>
                <span>可只批准部分项目；未勾选项目将拒绝。</span>
              </div>
              {request.items.map((item) => (
                <label key={item.itemId} className="flex items-start gap-2 rounded-lg border border-card-border bg-card px-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    disabled={submitting}
                    checked={allowedItemIds.includes(item.itemId)}
                    onChange={() => setAllowedItemIds((previous) => previous.includes(item.itemId) ? previous.filter((id) => id !== item.itemId) : [...previous, item.itemId])}
                    className="mt-1 accent-brand"
                  />
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">
                      {item.toolName} · {item.action}
                    </span>
                    <span className="block text-xs text-foreground-muted break-all">{collaborationResourceText(item.resource)}</span>
                    {item.diffSummary && <span className="block text-xs text-foreground-muted mt-1">{item.diffSummary}</span>}
                  </span>
                </label>
              ))}
            </div>
          )}

          {!isClarification && !isBatch && previewDiff && (
            <DiffViewer diff={previewDiff} embedded defaultExpanded />
          )}

          {!isClarification && !isBatch && (
            <div className="rounded-lg border border-card-border bg-card px-3 py-2 text-xs space-y-1">
              <div>
                <span className="text-foreground-muted">工具：</span>
                {requestView?.tool}
              </div>
              <div>
                <span className="text-foreground-muted">目标：</span>
                <span className="break-all">{requestView?.target}</span>
              </div>
              <div>
                <span className="text-foreground-muted">风险：</span>
                {requestView?.risk}
                {requestView?.irreversible ? ' · 不可逆' : ''}
              </div>
              {request && collaborationDiffPreview(request) !== undefined && (
                <DiffPreviewEvidence value={collaborationDiffPreview(request)} />
              )}
            </div>
          )}

          {!isClarification && (
            <div className="flex flex-wrap gap-2">
              {request.actions.map((action) => (
                <button
                  key={action.id}
                  disabled={submitting}
                  aria-pressed={selectedActionId === action.id}
                  onClick={() => {
                    if (isBatch && action.decision === 'allow') {
                      respondAction(action, undefined, request.items.map((item) => item.itemId))
                    } else {
                      setSelectedActionId(action.id)
                    }
                  }}
                  className={`px-3 py-1.5 rounded-lg border text-xs transition-colors ${selectedActionId === action.id ? 'border-brand bg-selected text-foreground' : 'border-card-border bg-card hover:bg-surface-hover text-foreground-muted'}`}
                >
                  {actionLabel(action)}
                  {action.recommended ? '（推荐）' : ''}
                </button>
              ))}
            </div>
          )}

          {typedRequired && selectedAction?.decision === 'allow' && (
            <div>
              <label className="block text-xs text-foreground-muted mb-1">
                此操作需要精确输入 {typedPhrase} 才能批准
              </label>
              <input
                value={typed}
                disabled={submitting}
                onChange={(event) => setTyped(event.target.value)}
                placeholder={typedPhrase}
                className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
              />
            </div>
          )}

          {(submitting || submitError || expired) && (
            <div className={`text-xs ${submitError ? 'text-warning-text' : 'text-foreground-muted'}`} role="status">
              {submitting ? '正在提交，等待宿主确认…' : submitError || '该确认已过期，可重新提交查询状态。'}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            <div className="flex items-center gap-2">
              {currentIndex > 0 && isClarification && (
                <button
                  disabled={submitting}
                  onClick={() => {
                    setCurrentIndex((index) => index - 1)
                    setCustomAnswer('')
                    setCustomActive(false)
                  }}
                  className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                >
                  上一题
                </button>
              )}
              {!isLast && isClarification && (
                <button
                  disabled={submitting}
                  onClick={handleNext}
                  className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                >
                  下一题
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {request.actions
                .filter((action) => isClarification ? action.decision !== 'answer' : action.decision === 'deny' || action.decision === 'discuss')
                .map((action) => (
                  <button
                    key={action.id}
                    disabled={submitting}
                    onClick={() => respondAction(action)}
                    className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                  >
                    {action.label}
                  </button>
                ))}
              <button
                onClick={submitCanonical}
                disabled={submitting || !selectedAction || !typedReady || (remaining === 0 && !expired) || (isBatch && selectedAction.decision === 'allow' && allowedItemIds.length === 0)}
                className="px-4 py-1.5 bg-interaction-ask-fill text-interaction-ask-foreground rounded-lg text-sm font-medium hover:opacity-90 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isBatch && selectedAction?.decision === 'allow'
                  ? `允许所选 ${allowedItemIds.length} 项`
                  : isClarification
                    ? isLast ? '提交' : '继续'
                    : '确认'}
              </button>
            </div>
          </div>
        </div>
      )}

      {expanded && !request && legacyCurrent && (
        <div className="p-4">
          <div className="text-sm text-foreground mb-3">{legacyCurrent.question}</div>
          {legacyCurrent.options && legacyCurrent.options.length > 0 && (
            <div className="space-y-1.5 mb-3">
              {legacyCurrent.options.map((option, index) => (
                <button
                  key={index}
                  disabled={submitting}
                  aria-pressed={answers[legacyCurrent.id] === option}
                  onClick={() => handleLegacySelect(legacyCurrent.id, option)}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition-all text-sm ${answers[legacyCurrent.id] === option ? 'border-brand bg-selected text-foreground' : 'border-card-border bg-card hover:bg-surface-hover text-foreground/80'}`}
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          {legacyCurrent.allowCustom && (
            <div className="mb-3">
              <input
                value={customAnswer}
                disabled={submitting}
                onChange={(event) => setCustomAnswer(event.target.value)}
                placeholder="输入你的回答…"
                className="w-full bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
              />
            </div>
          )}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {currentIndex > 0 && (
                <button
                  disabled={submitting}
                  onClick={() => setCurrentIndex((index) => index - 1)}
                  className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                >
                  上一题
                </button>
              )}
              {!isLast && (
                <button
                  disabled={submitting}
                  onClick={handleNext}
                  className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                >
                  下一题
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {onDismiss && (
                <button
                  disabled={submitting}
                  onClick={onDismiss}
                  className="px-3 py-1.5 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover"
                >
                  忽略
                </button>
              )}
              <button
                disabled={submitting}
                onClick={handleLegacySubmit}
                className="px-4 py-1.5 bg-interaction-ask-fill text-interaction-ask-foreground rounded-lg text-sm font-medium hover:opacity-90 transition-opacity"
              >
                {isLast ? '提交' : '继续'}
              </button>
            </div>
          </div>
          <div className="mt-3 text-xs text-foreground-muted">使用 Tab 选择，回车或空格确认</div>
        </div>
      )}
    </div>
  )
}
