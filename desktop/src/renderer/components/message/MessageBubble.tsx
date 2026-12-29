// khy-canary: Khy-20261102-299-VS1CK7JM
import { lazy, memo, Suspense, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { MarkdownInline, MarkdownRenderer } from './MarkdownRenderer'
import { ThinkingBlock } from './ThinkingBlock'
import { MessageProcess } from './MessageProcess'
import type { DesktopTimelineItem, DesktopTurnTranscript } from '../../../shared/desktopTranscript'
import { projectDesktopTranscript } from '../../../shared/desktopTranscript'
import { TimelineView } from './TimelineView'
import { ToolCardMessage } from './ToolCardMessage'
import { isLightModelTier } from '../../utils/useModelCatalog'
import { parseFailureCard } from './failureCard'
import type { FailureCardFields } from './failureCard'
import { parseFailureNotice } from './failureNotice'
import type { FailureNotice, FailureNoticeLine } from './failureNotice'
import { ChatEmptyState } from '../ui/EmptyState'
import { Icon } from '../ui/Icon'
import { SkeletonBubble } from '../ui/Skeleton'
import { Spinner } from '../ui/Spinner'
import { useTicker } from '../ui/useTicker'
import { useAppDispatch, useAppSelector } from '../../state/store'
import { useChatIdentity } from '../../shared/chatIdentity'
import { requestRetry, selectMessageReasoning } from '../../state/messageSlice'
import type { Message as StoreMessage, MessageAttachment } from '../../state/messageSlice'
import { ImagePreviewDialog, type ComposerAttachment } from '../composer/AttachmentList'
import { ATTACHMENT_ICON, type AttachmentKind } from '../composer/attachmentKind'
import {
  useSessionLoadSignal,
  useSessionLoadError,
  useMessagesSessionId,
  resolveMessageAreaView,
  shouldKeepMessagesOnFailure,
  describeSessionLoadError,
} from './sessionLoad'

// 工具执行块按归属消息渲染在消息内部：它是本轮提问的过程证据，不能做成
// 挂在消息列表上方的全局块 —— 那样它既不在对应提问下面，切换会话后还会
// 跟着显示。仍走动态 import：没有工具执行的消息不渲染它。
const ToolExecutionPanel = lazy(() =>
  import('./ToolExecutionPanel').then((m) => ({ default: m.ToolExecutionPanel }))
)

interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: number
  isStreaming?: boolean
  failed?: boolean
  /** 思维链全文（assistant 消息）；空 = 不渲染折叠块。 */
  reasoning?: string
  /** Canonical process evidence shared by live and resumed turns. */
  transcript?: DesktopTurnTranscript
  /** Arrival-ordered timeline items shared with the TUI (new primary render path). */
  timeline?: DesktopTimelineItem[]
  /** 思维链折叠块是否显示（settings.showReasoning；缺省 true = 显示）。 */
  showReasoning?: boolean
  error?: string
  /** 用户轮附件快照（live 内存；见 messageSlice.MessageAttachment）。 */
  attachments?: MessageAttachment[]
}

// 网关把失败包装成 success:true 的正文（如 CLI 桥接返回 "API Error: ..."），
// 只能按内容特征识别。按规则 2.2 把原始错误映射成「问题 + 识别码 + 修复建议」，
// 原文保留在详情里不丢失诊断信息。
const ERROR_PATTERNS: { re: RegExp; title: string; hint: string }[] = [
  { re: /401|incorrect api key|unauthorized|invalid[_ ]api[_ ]key|authentication/i, title: '认证失败 (401)：API key 无效或过期', hint: '请在设置中更新密钥，或运行 khy gateway config' },
  { re: /403|permission|forbidden/i, title: '权限不足 (403)：无权访问该模型', hint: '请检查订阅或更换密钥' },
  { re: /\b404\b|not found/i, title: '接口不存在 (404)：通道端点配置可能有误', hint: '请运行 khy gateway status 检查通道配置' },
  { re: /429|rate.?limit|quota/i, title: '限流 (429)：请求过多或额度不足', hint: '请稍后重试，或运行 khy gateway config 切换通道' },
  { re: /econnrefused|connection refused|econnreset|enotfound|network|socket/i, title: '网络连接失败：模型通道不可达', hint: '请检查网络与代理设置，或运行 khy gateway status' },
  { re: /已停止[:：]|已请求中断|停止生成/, title: '已停止生成', hint: '本轮请求已按你的操作中断，不是通道故障；可重新发送或点「重试」继续' },
  { re: /空闲超时|链路空闲保护|流已停滞|请求已取消|\bcancelled\b|stream stalled/i, title: '模型响应中断：上游长时间无输出', hint: '已自动重试仍失败，请稍后重试，或更换模型/通道' },
  { re: /timeout|etimedout|aborted/i, title: '请求超时：网络或服务响应慢', hint: '请稍后重试，或更换模型通道' },
  { re: /\b5\d{2}\b|internal server error|bad gateway|service unavailable/i, title: '上游异常 (5xx)：模型服务暂不可用', hint: '请稍后重试，或运行 khy gateway status 切换通道' },
]

function describeGatewayError(content: string): { title: string; hint: string } | null {
  for (const p of ERROR_PATTERNS) {
    if (p.re.test(content)) return { title: p.title, hint: p.hint }
  }
  return null
}

// 提示文案里的 `命令` 段转行内代码章（后端 hint 表带反引号，直排会被当正文）。
function renderHintText(hint: string, keyPrefix: string): ReactNode[] {
  return hint
    .split(/`([^`]+)`/g)
    .map((seg, i) =>
      i % 2 === 1 ? (
        <code
          key={`${keyPrefix}-${i}`}
          className="px-1 py-0.5 rounded bg-input font-mono text-[11px] text-foreground"
        >
          {seg}
        </code>
      ) : seg ? (
        <span key={`${keyPrefix}-${i}`}>{seg}</span>
      ) : null
    )
}

// 网关失败卡片：后端 failureCardModel 渲染的框线文本（为终端对齐设计）进聊天
// 气泡会被 Markdown 揉碎——单换行不换行、宽体字符撑歪边框。渲染层把同一张卡
// 解析回结构化字段（parseFailureCard），用真卡片呈现；解析失败走原有正文渲染。
// 冷却剩余秒数按消息落下的时刻起算、每秒刷新。后端只给快照 N，实时递减在视图层。
function CooldownHint({ seconds }: { seconds: number }) {
  const now = useTicker(true, 1000)
  const anchorRef = useRef(now)
  const remaining = Math.max(0, seconds - Math.floor((now - anchorRef.current) / 1000))
  return (
    <span className="text-xs text-warning-text leading-relaxed tabular-nums">
      该通道此前失败，处于冷却中（剩余 {remaining} 秒）——这是缓存跳过，不是新的上游拒绝
    </span>
  )
}

function FailureCardView({ card, raw, extra }: { card: FailureCardFields; raw: string; extra?: ReactNode }) {
  const dispatch = useAppDispatch()
  const lastPrompt = useAppSelector((s: { message: { lastPrompt: string } }) => s.message.lastPrompt)
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    await navigator.clipboard.writeText(raw)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }
  const canRetry = Boolean(lastPrompt)

  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 overflow-hidden">
      <div className="px-4 py-3 space-y-2.5">
        <div className="flex items-start gap-2">
          <Icon name="warning" size={14} className="text-destructive mt-0.5 shrink-0" />
          <span className="flex-1 min-w-0 text-sm font-medium text-destructive leading-relaxed break-words">
            {card.title}
          </span>
          {card.code && (
            <span className="shrink-0 px-1.5 py-0.5 rounded border border-destructive/40 font-mono text-[10px] leading-none text-destructive/80">
              {card.code}
            </span>
          )}
        </div>

        <div className="pl-6 min-w-0 space-y-1.5">
          {/* 信封可能根本没有 cause（零尝试）：此时没有通道可点名，宁可整行不出现，
              也不印「未知通道」——那是在没有事实的地方造一个事实。 */}
          {(card.channel || card.statusCode > 0 || card.virtualSkip) && (
            <div className="flex items-center gap-2 flex-wrap text-sm">
              <span className="font-mono text-destructive">{card.channel}</span>
              {card.statusCode > 0 && (
                <span className="px-1.5 rounded bg-destructive/15 font-mono text-[10px] text-destructive/80">
                  HTTP {card.statusCode}
                </span>
              )}
              {card.virtualSkip &&
                (card.cooldownSeconds > 0 ? (
                  <CooldownHint seconds={card.cooldownSeconds} />
                ) : (
                  <span className="text-xs text-warning-text leading-relaxed">
                    该通道此前失败，处于冷却中——这是缓存跳过，不是新的上游拒绝
                  </span>
                ))}
            </div>
          )}
          {card.reason && (
            <div className="text-sm text-foreground/80 leading-relaxed break-words">{card.reason}</div>
          )}
          {card.source && (card.source.pool || card.source.endpoint || card.source.model) && (
            <div className="text-xs font-mono text-foreground-muted leading-relaxed break-all">
              {[card.source.pool, card.source.endpoint, card.source.model]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
        </div>

        {card.actions.length > 0 && (
          <div className="pl-6">
            <div className="text-xs font-semibold text-foreground-muted mb-1">下一步</div>
            <ol className="space-y-1">
              {card.actions.map((a, i) => (
                <li key={i} className="flex gap-1.5 text-sm leading-relaxed break-words">
                  <span className="text-foreground-muted tabular-nums shrink-0">{i + 1}.</span>
                  <span className="min-w-0 text-foreground/80">{renderHintText(a, `action-${i}`)}</span>
                </li>
              ))}
            </ol>
          </div>
        )}

        {card.alternatives.length > 0 && (
          <div className="pl-6 flex items-start gap-1.5 flex-wrap">
            <span className="text-xs text-foreground-muted leading-5 shrink-0">可换</span>
            {card.alternatives.map((alt, i) => (
              <code
                key={i}
                className="px-1.5 py-0.5 rounded bg-input font-mono text-[11px] text-foreground/80 break-all"
              >
                {alt}
              </code>
            ))}
          </div>
        )}

        {card.noiseCount > 0 && (
          <div className="pl-6 text-xs text-foreground-muted leading-relaxed break-words">
            另有 {card.noiseCount} 个通道未安装/未启用
            {card.noiseNames.length > 0 ? `（${card.noiseNames.join(', ')}）` : ''}——与本轮失败无关
          </div>
        )}

        {card.resumable && (
          <div className="pl-6 text-xs text-foreground-muted leading-relaxed">
            本轮可恢复：重试或说「继续」即可，不必重新开始
          </div>
        )}

        {extra}

        <div className="flex items-center gap-2 pt-0.5">
          {canRetry && (
            <button
              onClick={() => dispatch(requestRetry(lastPrompt))}
              className="px-3 py-1.5 rounded-lg border border-destructive/40 text-xs text-destructive hover:bg-destructive/10 transition-colors inline-flex items-center gap-1.5"
              title="用出错前的提问重新发送"
            >
              <Icon name="rotate-ccw" size={12} />
              <span>重试</span>
            </button>
          )}
          <button
            onClick={handleCopy}
            className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors inline-flex items-center gap-1.5"
          >
            {copied && <Icon name="check" size={12} />}
            <span>{copied ? '已复制' : '复制错误信息'}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

// 无框线失败通知：信封首屏 + 「真实失败原因」墙 + 下一步指引。后端为终端排版写成
// 一行一条，直接进 Markdown 会被软换行揉成一句、并被 `- ` 那行吞成一个列表项（见
// failureNotice.ts 顶部说明）。这里把已解析出的结构按行落成卡片：首屏复用失败卡片的
// 版式（同一套边框/机器码/重试），墙与指引逐行展开，段标题自带分组。
function NoticeLines({ lines }: { lines: FailureNoticeLine[] }) {
  return (
    <div className="pl-6 space-y-1">
      {lines.map((line, i) => {
        const key = `n${i}`
        if (line.kind === 'section') {
          return (
            <div
              key={key}
              className={`text-xs font-semibold leading-relaxed pt-1 ${line.warn ? 'text-warning-text' : 'text-foreground-muted'}`}
            >
              {line.text}
            </div>
          )
        }
        if (line.kind === 'bullet' || line.kind === 'arrow') {
          return (
            <div key={key} className="flex gap-1.5 text-sm leading-relaxed">
              <span
                className={`shrink-0 select-none ${line.kind === 'arrow' ? 'text-destructive' : 'text-foreground-subtle'}`}
              >
                {line.kind === 'arrow' ? '→' : '·'}
              </span>
              <span className="min-w-0 break-words text-foreground/80">
                <MarkdownInline text={line.text} />
              </span>
            </div>
          )
        }
        return (
          <div key={key} className="text-sm leading-relaxed break-words text-foreground/80">
            <MarkdownInline text={line.text} />
          </div>
        )
      })}
    </div>
  )
}

function FailureNoticeView({ notice, raw }: { notice: FailureNotice; raw: string }) {
  const { head } = notice
  // 首屏字段映射到失败卡片的同一套形状：一个版式、一套重试/复制按钮，不再长第二张脸。
  const card: FailureCardFields = {
    title: head.title,
    code: head.code,
    channel: head.channel,
    statusCode: head.statusCode,
    reason: head.reason,
    virtualSkip: false,
    cooldownSeconds: 0,
    actions: head.hints,
    alternatives: [],
    noiseCount: 0,
    noiseNames: [],
    resumable: false,
  }

  return (
    <FailureCardView
      card={card}
      raw={raw}
      extra={
        head.routing || notice.lines.length > 0 ? (
          <>
            {head.routing && (
              <div className="pl-6 text-xs text-foreground-muted leading-relaxed break-words">
                路由：{head.routing}
              </div>
            )}
            {notice.lines.length > 0 && <NoticeLines lines={notice.lines} />}
          </>
        ) : null
      }
    />
  )
}

// 错误卡片：AI 请求失败时替代普通正文渲染。红边卡片 + 映射后的中文诊断 +
// 原始错误详情 + 重试按钮（用出错前的 prompt 原文重发，经全局 retry 信号）。
function ErrorCard({ message }: { message: Message }) {
  const dispatch = useAppDispatch()
  const lastPrompt = useAppSelector((s: { message: { lastPrompt: string } }) => s.message.lastPrompt)
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const raw = message.error || message.content
  const mapped = describeGatewayError(raw)
  const title = mapped ? mapped.title : 'AI 请求失败'
  const hint = mapped ? mapped.hint : '请重试，或运行 khy gateway status 检查通道健康'

  const canRetry = Boolean(lastPrompt)
  const handleCopy = async () => {
    await navigator.clipboard.writeText(raw)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 overflow-hidden">
      <div className="px-4 py-3">
        <div className="flex items-start gap-2">
          <Icon name="warning" size={14} className="text-destructive mt-0.5" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-destructive">{title}</div>
            <div className="text-sm text-foreground/70 mt-1 leading-relaxed">{hint}</div>
          </div>
        </div>
        <div className="flex items-center gap-2 mt-3">
          {canRetry && (
            <button
              onClick={() => dispatch(requestRetry(lastPrompt))}
              className="px-3 py-1.5 rounded-lg border border-destructive/40 text-xs text-destructive hover:bg-destructive/10 transition-colors inline-flex items-center gap-1.5"
              title="用出错前的提问重新发送"
            >
              <Icon name="rotate-ccw" size={12} />
              <span>重试</span>
            </button>
          )}
          <button
            onClick={handleCopy}
            className="px-3 py-1.5 rounded-lg border border-border text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors inline-flex items-center gap-1.5"
          >
            {copied && <Icon name="check" size={12} />}
            <span>{copied ? '已复制' : '复制错误信息'}</span>
          </button>
          <button
            onClick={() => setShowRaw(!showRaw)}
            className="px-3 py-1.5 rounded-lg text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors"
          >
            {showRaw ? '收起详情' : '查看详情'}
          </button>
        </div>
        {showRaw && (
          <pre className="mt-2 px-3 py-2 rounded-lg bg-input text-xs font-mono text-foreground-muted whitespace-pre-wrap break-all max-h-40 overflow-auto animate-slide-down">
            {raw}
          </pre>
        )}
      </div>
    </div>
  )
}

// 时间戳按北京时间展示：会话可跨机器同步，用本机时区会让同一条消息在两台
// 机器上显示成两个时刻。固定 +8 偏移（手工算 UTC 字段），不依赖 Intl 的时区
// 数据库 —— 打包产物里没有完整的 tzdata 时，带时区名的格式化会静默退回本机时区。
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

function formatBeijingTime(ts: number): string {
  const d = new Date(ts + BEIJING_OFFSET_MS)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} (UTC+8)`
}

function formatElapsedSec(sec: number): string {
  if (sec < 60) return `${sec}s`
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, '0')} 秒`
}

// ── 用户轮附件回显 ─────────────────────────────────────────────────────────
// 附件此前在发送那一刻被丢弃：既不进用户气泡（无回显）也不进 aiSend 载荷
// （模型看不到图）。现在 Composer 把快照挂到消息上，这里负责把它画出来：
// 图片是 80px 缩略图（dataUrl 优先，缺失时按路径经主进程再读一次——重载会话
// 与读取失败的兜底），点击走 AttachmentList 的同一只灯箱；非图片是纯 chip，
// 没有本地文件预览能力就不装作有。
function AttachmentThumb({ att, onOpen }: { att: MessageAttachment; onOpen: () => void }) {
  const [src, setSrc] = useState<string | undefined>(att.dataUrl)
  useEffect(() => {
    if (src) return
    const api = (window as unknown as {
      __KHYOS__?: { readImageDataUrl?: (p: string) => Promise<{ ok: boolean; dataUrl?: string; error?: string }> }
    }).__KHYOS__
    if (!api?.readImageDataUrl) return
    let cancelled = false
    void api.readImageDataUrl(att.path)
      .then((res) => {
        if (!cancelled && res?.ok && res.dataUrl) setSrc(res.dataUrl)
      })
      .catch(() => { /* 读不出来就保持无图状态，chip 已诚实标注 */ })
    return () => { cancelled = true }
  }, [att.path, src])
  if (!src) {
    return (
      <span className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface text-xs text-foreground-muted">
        <Icon name="image" size={12} />
        <span>{att.name}</span>
      </span>
    )
  }
  return (
    <button
      onClick={onOpen}
      className="rounded-lg overflow-hidden border border-border hover:border-input-border-focused transition-colors"
      title={`查看 ${att.name}`}
    >
      <img src={src} alt={att.name} className="h-20 w-20 object-cover" />
    </button>
  )
}

function UserAttachmentStrip({ attachments }: { attachments: MessageAttachment[] }) {
  const [preview, setPreview] = useState<ComposerAttachment | null>(null)
  return (
    <>
      <div className="pl-10 mt-2 flex flex-wrap gap-2 justify-end">
        {attachments.map((att) =>
          att.kind === 'image' ? (
            <AttachmentThumb
              key={att.id}
              att={att}
              onOpen={() => setPreview({ id: att.id, name: att.name, path: att.path, size: 0, kind: 'image' })}
            />
          ) : (
            <span
              key={att.id}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-surface text-xs text-foreground-muted"
              title={att.path}
            >
              <Icon
                name={ATTACHMENT_ICON[att.kind as AttachmentKind] ?? 'file'}
                size={12}
                className="shrink-0"
              />
              <span>{att.name}</span>
            </span>
          )
        )}
      </div>
      {preview && <ImagePreviewDialog attachment={preview} onClose={() => setPreview(null)} />}
    </>
  )
}

// 首字未到时的等待卡：请求已发出，模型还没吐出第一个字（也还没有思维链 /
// 工具动作），消息区此前是一片空白 —— 用户分不清「在跑」还是「卡死」。
// 时间从消息落下的时刻算起，秒数每秒刷新；不定长进度条只表达「仍在前推」。
// label 来自 message.turnPhase（后端 turnPhaseTracker 的单一真源），
// [DESIGN-ARCH-225] S1 之前这里写死「等待模型响应」——网关重试、视觉模型识图、
// 压缩全都显示成同一句话，用户无从判断到底卡在哪一步。
function WaitingCard({ startedAt, label }: { startedAt: number; label?: string }) {
  const now = useTicker(true, 1000)
  const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000))

  return (
    <div className="rounded-xl border border-card-border bg-card overflow-hidden animate-fade-in">
      <div className="flex items-center gap-2 px-3 py-2.5 text-sm text-foreground-muted">
        <Spinner size="sm" className="shrink-0 text-brand" />
        <span className="text-foreground">{label || '等待模型响应'}</span>
        <span className="text-xs tabular-nums">已等 {formatElapsedSec(elapsed)}</span>
        <span className="inline-flex items-center gap-1" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="w-1 h-1 rounded-full bg-current animate-pulse"
              style={{ animationDelay: `${i * 160}ms` }}
            />
          ))}
        </span>
        {elapsed >= 60 && (
          <span className="text-xs text-warning-text ml-auto">耗时较长，可点「停止」中断</span>
        )}
      </div>
      <div className="relative h-0.5 overflow-hidden bg-brand/15">
        <span className="absolute inset-y-0 left-0 w-1/3 rounded-full bg-brand/60 khy-indeterminate" />
      </div>
    </div>
  )
}

export function MessageBubble({ message, segmentContinuation = false }: { message: Message; segmentContinuation?: boolean }) {
  const [expanded, setExpanded] = useState(true)
  const [copied, setCopied] = useState(false)
  // 只订阅「本条消息有没有工具执行」这个布尔量：若直接订阅 executions 数组，
  // 任何一条消息的工具事件都会让整串消息重渲染。
  const hasToolExecutions = useAppSelector((s) =>
    s.toolExecution.executions.some((e) => e.messageId === message.id)
  )
  // 当前回合阶段标签（单一真源，见 state/messageSlice 的 turnPhase）。
  const turnPhaseLabel = useAppSelector(
    (s: { message: { turnPhase: { label: string } | null } }) => s.message.turnPhase?.label
  )

  const handleCopy = async () => {
    await navigator.clipboard.writeText(message.content)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const isUser = message.role === 'user'
  const timelineItems = !isUser && Array.isArray(message.timeline) && message.timeline.length > 0
    ? message.timeline
    : null
  const timelineProjection = timelineItems && message.transcript
    ? projectDesktopTranscript(message.transcript)
    : null
  const noProcessNote = Boolean(timelineItems) && isLightModelTier(
    String(timelineProjection?.context?.tier || '').trim().toLowerCase()
  )
  // 首字未到：请求在途，正文 / 思维链 / 工具动作全都还没有 —— 此时正文区
  // 只有一枚流式光标，看起来像空壳。用等待卡替它表达「确实在等」。
  const waitingFirstToken = !isUser
    && Boolean(message.isStreaming)
    && !message.content
    && !message.reasoning
    && !hasToolExecutions
    && !timelineItems
  // 已有思考卡 / 工具卡在显示时，正文仍是空的 —— 那些卡片已经承担了「在推进」
  // 的表达，这里不能再落一枚孤零零的流式光标（屏幕上会是一个悬浮的色块）。
  const hideEmptyStreamingBody = !isUser
    && Boolean(message.isStreaming)
    && !message.content
    && !waitingFirstToken
    && !timelineItems
  // 两个名字都来自 settings.json（见 shared/chatIdentity）：用户轮显示账号名，
  // 助手轮显示桌宠名 —— 「助手」是产品内角色词，用户认的是他自己那只桌宠。
  const { userName, assistantName } = useChatIdentity()

  // 网关失败卡片：正文里带框线卡片块时改走结构化卡片渲染（解析不出走原路，
  // 模型自己画的 ASCII 框不会被劫持——判据见 parseFailureCard 的标题签名）。
  const parsedCard = !isUser ? parseFailureCard(message.content) : null
  // 没有框线的失败通知（信封首屏 + 失败墙 + 指引）走同一套卡片，只是正文逐行展开。
  const parsedNotice = !isUser && !parsedCard ? parseFailureNotice(message.content) : null

  return (
    // 消息流去表格化：此前每条消息一条通栏分隔线（border-b），读感像表格行
    // 而非对话。改为靠 py-4 的垂直间距分隔，层级由间距与用户轮的底板承担。
    <div className={`group px-5 animate-fade-in ${segmentContinuation ? 'py-1' : 'py-4'}`}>
      {/* 头部 — 首段可见；被工具卡片拆开的后续助手段隐藏头部，保持同一发言人的连续感。 */}
      {!segmentContinuation ? (
      <div className="flex items-center gap-3 mb-3">
        <span
          className={`font-mono text-sm leading-none select-none ${
            isUser ? 'text-trajectory-user ml-auto' : 'text-trajectory-assistant'
          }`}
        >
          {isUser ? '❯' : '●'}
        </span>
        <span className="text-sm font-semibold text-foreground">
          {isUser ? userName : assistantName}
        </span>
        <span className="text-xs text-foreground-muted">
          {formatBeijingTime(message.timestamp)}
        </span>
        {!isUser && <div className="flex-1" />}
        <div className="flex items-center gap-1">
          <button
            onClick={() => setExpanded(!expanded)}
            className="px-2.5 py-1 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors"
          >
            {expanded ? '收起' : '展开'}
          </button>
          <button
            onClick={handleCopy}
            className="px-2.5 py-1 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors inline-flex items-center gap-1.5"
          >
            {copied && <Icon name="check" size={12} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>
      ) : null}

      {message.role === 'assistant' && message.transcript ? (
        <MessageProcess transcript={message.transcript} showNarration={!timelineItems} />
      ) : null}

      {/* 旧路径的聚合思考块保留给没有 timeline 的历史消息；新时间线路径由
          TimelineView 逐项渲染（最近 3 行实时追加 + 展开全部）。 */}
      {!timelineItems && message.role === 'assistant' && message.reasoning ? (
        <ThinkingBlock
          text={message.reasoning}
          isStreaming={message.isStreaming}
          enabled={message.showReasoning !== false}
          productText={message.content}
        />
      ) : null}

      {/* 工具执行（思考 → 动作 → 答复，与轨迹/调用的阅读序一致） */}
      {hasToolExecutions && !timelineItems && (
        <Suspense fallback={null}>
          <ToolExecutionPanel messageId={message.id} />
        </Suspense>
      )}

      {/* 消息内容 — 助手轮是终端正文（左对齐、无底板），用户轮是聊天气泡
          （右对齐、限宽、轻底板）：两轮不能只靠颜色区分，「我说的在右边」
          本身就是最强的非色彩锚点。气泡作为 flex 子项按内容收缩，短句是
          小气泡，长文最多占 85% 宽（与 SelectionChatPane 同档）。
          气泡类挂在消息体根节点上，对齐由父级 flex 承担，不新增 DOM 节点。
          失败消息（status==='error'，或网关把错误包装成正文的 "API Error:..."）
          渲染为错误卡片而不是普通正文。 */}
      {expanded && (
        <>
          <div className={`text-sm text-foreground pl-10 ${isUser ? 'flex justify-end' : ''}`}>
            {waitingFirstToken ? (
              <WaitingCard startedAt={message.timestamp} label={turnPhaseLabel} />
            ) : hideEmptyStreamingBody ? null : timelineItems && message.role === 'assistant' && !parsedCard && !parsedNotice && !(message.failed || /^API Error:/i.test(message.content)) ? (
              <TimelineView
                items={timelineItems}
                isStreaming={Boolean(message.isStreaming)}
                noProcessNote={noProcessNote}
              />
            ) : message.role === 'assistant' && parsedCard ? (
              <div className="space-y-2 max-w-[85%]">
                <FailureCardView card={parsedCard.card} raw={message.content} />
                {parsedCard.rest ? (
                  <MarkdownRenderer content={parsedCard.rest} isStreaming={message.isStreaming} />
                ) : null}
              </div>
            ) : message.role === 'assistant' && parsedNotice ? (
              <div className="max-w-[85%]">
                <FailureNoticeView notice={parsedNotice} raw={message.content} />
              </div>
            ) : message.role === 'assistant' && (message.failed || /^API Error:/i.test(message.content)) ? (
              <ErrorCard message={message} />
            ) : (
              <MarkdownRenderer
                content={message.content}
                isStreaming={message.isStreaming}
                className={isUser ? 'khy-user-bubble max-w-[85%] rounded-xl bg-surface px-4 py-2.5 break-words' : ''}
              />
            )}
          </div>
          {/* 附件回显挂在正文块下面（仅用户轮）：正文为空、只有图片的消息也要能显示。 */}
          {isUser && message.attachments && message.attachments.length > 0 && (
            <UserAttachmentStrip attachments={message.attachments} />
          )}
        </>
      )}
    </div>
  )
}

// 长会话流式更新时，messages 数组每来一个 chunk 就变一次；未变化的行不应
// 跟着重新解析 Markdown / 重排 transcript / 重画工具面板。按字段比较：
// 正在流式的那条 content 在变，仍会重渲染；其余行直接跳过。
const MessageBubbleRow = memo(MessageBubble, (prev, next) => {
  const a = prev.message
  const b = next.message
  return a.id === b.id
    && prev.segmentContinuation === next.segmentContinuation
    && a.content === b.content
    && a.role === b.role
    && a.timestamp === b.timestamp
    && a.isStreaming === b.isStreaming
    && a.failed === b.failed
    && a.error === b.error
    && a.reasoning === b.reasoning
    && a.transcript === b.transcript
    && a.timeline === b.timeline
    && a.showReasoning === b.showReasoning
    && a.attachments === b.attachments
})

export function MessageList({ onQuickAction, composer, onRetryLoad, showReasoning = true, controlCard, controlPending = false }: {
  onQuickAction?: (prompt: string) => void
  // 空态首页把居中悬浮 composer 卡片嵌入问候语下方（ZC-ALIGN-005 E3）；
  // 非空态走底部固定 composer，此时传 undefined。
  composer?: ReactNode
  // 会话加载失败时的「重试」回调（App 层持有 currentSessionId 与加载逻辑）。
  onRetryLoad?: () => void
  // 「显示思考过程」设置（settings.showReasoning，缺省 true）。经 App 层挂载 /
  // 离开设置页时重读主进程 settings.json 后下传；缺省 true 与设置开关的
  // `showReasoning !== false` 同口径，读不到设置时一律显示。
  showReasoning?: boolean
  // 阻塞式「人在环」卡（审批 / 提问，App 层持有队列与 IPC）。渲染在消息流末尾 ——
  // 那正是被它挂起的那次工具调用所在的位置；不放在列表上方：那个位置会先从内容区
  // 扣掉一块高度，正文轨迹被挤成一条（2026-11-30 人报障）。toolExecutionPlacement
  // 回归测试对「过程块不得压在列表最上方」的断言是同一个缺陷形态。
  controlCard?: ReactNode
  // 卡是否正在等待应答。只在它出现的瞬间把视图带到流末尾：轮次被它挂起，
  // 卡片在视口外等于「看起来卡死了」；用户之后往上翻着读轨迹不被打断。
  controlPending?: boolean
}) {
  // Live messages from Redux — Composer dispatches addMessage / updateMessage,
  // App.tsx feeds host ai:chunk streams via appendMessageContent. The previous
  // static quicksort demo violated "state transparency" (fake chat content).
  const messages = useAppSelector((s: { message: { messages: StoreMessage[] } }) => s.message.messages)
  // 滚动容器：审批/提问卡出现时把视图带到它面前（见下方 effect）。
  const scrollRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scrollRef.current
    if (controlPending && el) el.scrollTop = el.scrollHeight
  }, [controlPending])
  // 会话加载状态：唯一真源在 messageSlice（发起置位、成功/失败都复位）。
  // 加载中 → 骨架；加载失败 → 显式错误态；都优先于空态判断。
  const sessionLoading = useSessionLoadSignal()
  const sessionError = useSessionLoadError()
  const messagesSessionId = useMessagesSessionId()
  const view = resolveMessageAreaView({
    isLoading: sessionLoading,
    error: sessionError,
    messageCount: messages.length,
  })
  // 消息行（正常列表与「重载失败但内容仍属本会话」的失败态共用一份渲染）
  // 助手消息的 timeline 按 item 到达顺序拆成多行：非工具 item 留在助手段，
  // 每个工具 item 单独成为一条消息卡片行（工具卡片 = 独立信息）。
  const messageRows: ReactNode[] = messages
    .filter((msg) => msg.role !== 'system')
    .flatMap((msg): ReactNode[] => {
      const base = {
        id: msg.id,
        role: msg.role,
        content: msg.content,
        timestamp: msg.timestamp,
        isStreaming: msg.status === 'streaming' || msg.status === 'sending',
        failed: msg.status === 'error',
        error: msg.error,
        reasoning: selectMessageReasoning({ message: { messages } }, msg.id),
        transcript: msg.transcript,
        timeline: msg.timeline,
        showReasoning,
        attachments: msg.attachments,
      } as Message
      const timeline = Array.isArray(msg.timeline) ? msg.timeline : null
      if (msg.role !== 'assistant' || !timeline || timeline.length === 0 || base.failed) {
        return [<MessageBubbleRow key={msg.id} message={base} />]
      }
      const rows: ReactNode[] = []
      let buffer: NonNullable<typeof msg.timeline> = []
      let firstSegment = true
      const flush = () => {
        if (buffer.length === 0) return
        const items = buffer
        buffer = []
        rows.push(
          <MessageBubbleRow
            key={`${msg.id}:seg:${rows.length}`}
            segmentContinuation={!firstSegment}
            message={{
              ...base,
              timeline: items,
              transcript: firstSegment ? base.transcript : undefined,
            }}
          />
        )
        firstSegment = false
      }
      timeline.forEach((item, index) => {
        if (item && item.kind === 'tool') {
          flush()
          rows.push(
            <ToolCardMessage
              key={`${msg.id}:tool:${item.toolCallId || item.id || index}`}
              item={item}
            />
          )
          firstSegment = false
        } else {
          buffer.push(item)
        }
      })
      flush()
      if (rows.length === 0) return [<MessageBubbleRow key={msg.id} message={base} />]
      return rows
    })

  // 分支优先级：加载态必须先于空态判断 —— 加载历史会话时
  // setMessages([]) + 加载中会先撞 empty 分支，闪一下首页问候再切骨架。
  // 骨架与错误分支都必须保留 composer 插槽：否则「加载失败 + 屏幕上没有消息」时
  // 界面上一个输入框都没有（底部 composer 只在有消息时渲染），用户只能重试或换会话。
  if (view === 'loading') {
    return (
      <div className="flex-1 overflow-auto khy-tui khy-scroll-col">
        <div className="khy-content-col py-4 space-y-4">
          <SkeletonBubble />
          <SkeletonBubble />
          <SkeletonBubble />
          {composer && <div className="pt-2">{composer}</div>}
        </div>
      </div>
    )
  }

  // 失败态：加载失败时不能只剩空态（那等于「什么都没发生」）。这里给出
  // 失败原因 + 重试入口；重试由 App 层重新发起一次加载。
  // 屏幕上的内容是否保留：重载本会话失败 → 内容仍属于本会话（留下有用）；
  // 切换会话失败 → 内容是上一个会话的陈旧数据（必须隐藏）。
  if (view === 'error') {
    const described = describeSessionLoadError(sessionError?.reason ?? null)
    const keepContent = shouldKeepMessagesOnFailure(sessionError, messagesSessionId)
    return (
      <div className="flex-1 overflow-auto khy-tui khy-scroll-col">
        <div className="khy-content-col py-4 space-y-4">
          <div className="rounded-xl border border-destructive/40 bg-destructive/5 overflow-hidden">
            <div className="px-4 py-3">
              <div className="flex items-start gap-2">
                <Icon name="warning" size={14} className="text-destructive mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-destructive">
                    {described?.title || '会话内容加载失败'}
                  </div>
                  <div className="text-sm text-foreground/70 mt-1 leading-relaxed break-words">
                    {described?.detail}
                  </div>
                  {described?.hint && (
                    <div className="text-xs text-foreground-muted mt-1 leading-relaxed">
                      {described.hint}
                    </div>
                  )}
                </div>
              </div>
              {onRetryLoad && (
                <div className="flex items-center gap-2 mt-3">
                  <button
                    onClick={onRetryLoad}
                    className="px-3 py-1.5 rounded-lg border border-destructive/40 text-xs text-destructive hover:bg-destructive/10 transition-colors inline-flex items-center gap-1.5"
                    title="重新加载该会话内容"
                  >
                    <Icon name="rotate-ccw" size={12} />
                    <span>重试</span>
                  </button>
                </div>
              )}
            </div>
          </div>
          {keepContent && (
            <div className="space-y-1">
              {messageRows}
            </div>
          )}
          {/* 加载失败且屏幕上没有消息（切换会话失败）时，App 只会把卡片版 composer
              传进来 —— 这里必须渲染，否则输入区整个消失（见本分支顶部注释）。 */}
          {composer && <div className="pt-2">{composer}</div>}
        </div>
      </div>
    )
  }

  if (view === 'empty') {
    // 空态 = ZCode 新任务首页（问候 + 快捷卡片，ZC-ALIGN-002 E1），
    // 卡片动作经 onQuickAction 填入 composer（App 层持有 prefill 状态）。
    return <ChatEmptyState onQuickAction={onQuickAction} composer={composer} />
  }

  return (
    <div className="flex-1 overflow-auto khy-tui khy-scroll-col" ref={scrollRef}>
      {/* 行宽约束：滚动容器保持全宽（终端底色整条贯通），正文行收进居中内容列 */}
      <div className="khy-content-col space-y-1">
        {messageRows}
        {/* 阻塞式审批/提问卡：跟在本轮轨迹之后，即在被它挂起的那次工具调用后面。
            包一层 px-5 与消息行同槽：卡片自带的 khy-content-col 会再收 32px，
            宽出来正好与同轮工具执行面板齐宽。 */}
        {controlCard && <div className="px-5">{controlCard}</div>}
      </div>
    </div>
  )
}
