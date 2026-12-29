// khy-canary: Khy-20261102-281-3FDNJAHB
import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAppDispatch, useAppSelector } from '../../state/store'
import { store } from '../../state/store'
import { addMessage, updateMessage, setMessageStatus, setStreaming, recordLastPrompt, clearSessionLoadError, setCurrentSession, finalizeDesktopTranscriptTurn, setDesktopTranscriptSessionId, setMessageTimeline } from '../../state/messageSlice'
import { createDesktopTurnTranscript } from '../../../shared/desktopTranscript'
import type { DesktopTimelineItem } from '../../../shared/desktopTranscript'
import { beginToolTurn } from '../../state/toolExecutionSlice'
import { addToast } from '../../state/toastSlice'
import { useModelCatalog, groupByProvider, getModelOptionLabel, resolveModelPins, refreshModelCatalog, syncModelCatalog, describeModelListDiagnostics, getModelIdentityView, modelIdentityViewOfOption, checkModelIdentityDowngrade, LIGHT_MODEL_HINT, type ModelOption } from '../../utils/useModelCatalog'
import { ModeSelector, DEFAULT_AGENT_MODE } from './ModeSelector'
import { Icon } from '../ui/Icon'
import { pickPlaceholder, resolveTimeSlot } from '../ui/welcomeCopy'
import { ATTACHMENT_ICON, attachmentKind, attachmentTint, extensionsOf, type AttachmentKind } from './attachmentKind'
import { AttachmentList, type ComposerAttachment } from './AttachmentList'
import { preparePastedImage } from './imagePaste'
import { Spinner } from '../ui/Spinner'
import { formatCompactNumber } from '../../shared/compactNumber'
import {
  CTX_LIMIT_SLIDER_MIN,
  CTX_LIMIT_STORAGE_KEY,
  effectiveContextLimit,
  parseStoredContextLimit,
  reconcileContextLimitWithMaxKnown,
  sliderDisplayLimit,
} from '../../shared/aiChatContextLimit'
import { APP_BRAND_NAME } from '../../../shared/brand'
import {
  runSlashToSession,
  callSlashRun,
  callSlashList,
  type SlashRunOutcome,
  type SlashMenuRowPayload,
} from '../../utils/slashRun'

type MentionType = '@' | '#' | '$' | '/' | null

// 附件以绝对路径进来；chip 只显示文件名，完整路径留给 title（Windows 路径一行
// 可达 80+ 字符，多个附件叠起来会撑掉输入区上方的两三行）。
const baseName = (p: string) => p.split(/[\\/]/).pop() || p

// 上下文上限滑杆的持久化（renderer localStorage —— 该值唯一真源，无第二份）。
// 读原始串交给 parseStoredContextLimit 校验，写 null 即移除键；localStorage
// 不可用（隐私模式等）时滑杆退化为会话内记忆，不发请求带坏值。
const readStoredCtxLimitRaw = (): string | null => {
  try {
    return window.localStorage.getItem(CTX_LIMIT_STORAGE_KEY)
  } catch {
    return null
  }
}
const persistCtxLimit = (v: number | null) => {
  try {
    if (v == null) window.localStorage.removeItem(CTX_LIMIT_STORAGE_KEY)
    else window.localStorage.setItem(CTX_LIMIT_STORAGE_KEY, String(v))
  } catch {
    /* localStorage 写失败：保留内存态即可，下次会话回到默认 */
  }
}

// 附件模型与列表渲染在 ./AttachmentList.tsx（ComposerAttachment 从那里导出）：
// 格式判定在 ./attachmentKind.ts，纯叶、可单测，chip、@ 上下文列表、文件选择
// 对话框三处共用同一份真源。

// 推理强度档位 — 对齐 i18n chat.toolbar.thoughtLevel.value.* 真源
const THOUGHT_LEVELS: { id: string; label: string }[] = [
  { id: 'off', label: '不思考' },
  { id: 'low', label: '低' },
  { id: 'high', label: '高' },
  { id: 'max', label: '最高' },
]

// 「添加上下文」按钮 — 对齐 ZCode G0 实测（s-22）的四项菜单：
// 添加附件 / 使用 @ 添加上下文 / 使用 / 选择能力 / 使用 $ 选择技能。
// 附件走真实文件选择对话框（fs:selectFiles），不再自造 file_N.tsx 假名；
// @ / $ 三项把触发字符插进输入框并拉起对应的提及面板。
function AddContextButton({
  onAttach,
  onInsertTrigger,
}: {
  onAttach: (kind: 'file' | 'image') => void
  onInsertTrigger: (trigger: '@' | '$' | '/') => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const items: { id: string; label: string; run: () => void }[] = [
    { id: 'attach', label: '添加附件', run: () => onAttach('file') },
    { id: 'image', label: '上传图片', run: () => onAttach('image') },
    { id: 'at', label: '使用 @ 添加上下文', run: () => onInsertTrigger('@') },
    { id: 'slash', label: '使用 / 选择能力', run: () => onInsertTrigger('/') },
    { id: 'dollar', label: '使用 $ 选择技能', run: () => onInsertTrigger('$') },
  ]

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen(!open)}
        className="p-2 rounded-lg text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors"
        title="添加上下文"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Icon name="plus" size={18} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full mb-2 left-0 w-52 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden z-50"
        >
          <div className="px-3 py-2 text-xs font-semibold text-foreground-muted border-b border-popover-border">
            添加上下文
          </div>
          {items.map((it) => (
            <button
              key={it.id}
              role="menuitem"
              onClick={() => { setOpen(false); it.run() }}
              className="w-full text-left px-3 py-2 text-sm text-popover-foreground hover:bg-surface-hover transition-colors"
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// 「上下文已用 X / 总量 Y」按钮 + 用量弹窗 — 对齐 ZCode 实测 a57 的 pressable
// 统计按钮与 G0d 的上下文容量弹窗。数字来自 host 的 estimateTokens 真源启发式
// （tokenUsageService）。ZCode 弹窗里的「分类明细（消息/MCP 工具/系统提示词…）
// + 缓存命中率」需要后端分类统计，本端只有总量估算 —— 弹窗如实说明这一点，
// 不给造出来的百分比。
function ContextUsageButton({
  used,
  total,
  error,
  maxKnown,
  limit,
  onLimitChange,
}: {
  used: number
  total: number
  error: string
  maxKnown: number
  limit: number | null
  onLimitChange: (v: number | null) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const pct = total > 0 ? (used / total) * 100 : 0
  const pctLabel = pct >= 10 ? `${pct.toFixed(0)}%` : `${pct.toFixed(1)}%`

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center h-7 px-2 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors tabular-nums whitespace-nowrap"
        title={error || `当前会话上下文已用 ${formatCompactNumber(used)} tokens`}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        上下文已用 {formatCompactNumber(used)} / 总量 {formatCompactNumber(total)}
      </button>
      {open && (
        <div className="absolute bottom-full mb-2 right-0 w-72 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden z-50">
          <div className="px-3 py-2 text-xs font-semibold text-foreground-muted border-b border-popover-border">
            上下文容量
          </div>
          <div className="px-3 py-2.5">
            <div className="flex items-baseline justify-between text-sm text-popover-foreground">
              <span className="tabular-nums">{pctLabel}</span>
              <span className="text-xs text-foreground-muted tabular-nums">
                {formatCompactNumber(used)} / {formatCompactNumber(total)} tokens
              </span>
            </div>
            <div className="mt-2 h-1.5 rounded-full bg-input overflow-hidden">
              <div
                className={`h-full rounded-full ${pct > 90 ? 'bg-destructive' : 'bg-brand'}`}
                style={{ width: `${Math.min(100, pct)}%` }}
              />
            </div>
            {/* 上下文上限滑杆（分母手动挡）。整块钉死在 maxKnown 就绪上：天花板
                未就绪时无从谈起，硬渲染只会得到非法的 min>max 区间。步长 4096
                让提交值保持可读刻度（下限 32768 与目录天花板都是 4096 的整倍数）。
                持久化钉在 pointerup/keyup 提交而非 onChange——拖动中高频 setItem
                会抖；恢复默认与上界复检各自显式持久化。 */}
            {maxKnown >= CTX_LIMIT_SLIDER_MIN && (
              <div className="mt-3 pt-2 border-t border-popover-border">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-foreground-muted">上下文上限</span>
                  {limit != null && (
                    <button
                      onClick={() => {
                        onLimitChange(null)
                        persistCtxLimit(null)
                      }}
                      className="text-xs text-foreground-muted hover:text-foreground transition-colors"
                    >
                      恢复默认
                    </button>
                  )}
                </div>
                <input
                  type="range"
                  min={CTX_LIMIT_SLIDER_MIN}
                  max={maxKnown}
                  step={4096}
                  value={sliderDisplayLimit(limit, total, maxKnown)}
                  aria-label="上下文上限"
                  className="mt-2 w-full accent-brand"
                  onChange={(e) => onLimitChange(Number(e.target.value))}
                  onPointerUp={() => persistCtxLimit(limit)}
                  onKeyUp={() => persistCtxLimit(limit)}
                />
                <p className="mt-1.5 text-xs text-foreground-muted leading-relaxed">
                  {(() => {
                    const eff = effectiveContextLimit(limit, total)
                    if (limit == null) return '拖动设置对话上下文上限，下一条消息生效；实际不超过当前模型窗口。'
                    if (eff != null && eff < limit)
                      return `已设 ${formatCompactNumber(limit)}，生效上限 ${formatCompactNumber(eff)}（当前模型窗口是硬顶）。`
                    return `已设 ${formatCompactNumber(limit)}，下一条消息生效。`
                  })()}
                </p>
              </div>
            )}
            {error ? (
              <p className="mt-2 text-xs text-destructive">{error}</p>
            ) : (
              <p className="mt-2 text-xs text-foreground-muted leading-relaxed">
                分类明细（消息 / 工具 / 系统提示词）与缓存命中率需后端分类统计，当前未接线，因此只显示总量估算。
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// 「打开运行中的后台任务」按钮（P3-6①）— 对齐 ZCode i18n
// chat.composer.backgroundWorks.ariaLabel「Bash {n} 个，子智能体 {n} 个，
// 共 {n} 个」；count=0 时隐藏（ZCode 实测空态无此按钮）。数据经
// host → background.status（在途 ai.generate 集合，含自动化运行）。
// 点击展开面板列出在途任务 id（host 真值）；bash/subagent 计数事件流仍待接，
// 面板里如实标注恒 0，不给假数。
function BackgroundTasksButton() {
  const [count, setCount] = useState(0)
  const [bashCount, setBashCount] = useState(0)
  const [subagentCount, setSubagentCount] = useState(0)
  const [taskIds, setTaskIds] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  const refresh = useCallback(() => {
    const api = (window as unknown as {
      __KHYOS__?: {
        backgroundStatus?: () => Promise<{
          ok: boolean
          status?: { count: number; bash: number; subagents: number; taskIds?: string[] }
          error?: string
        }>
      }
    }).__KHYOS__
    if (!api?.backgroundStatus) return
    api.backgroundStatus().then((res) => {
      if (res?.ok && res.status) {
        setCount(res.status.count)
        setBashCount(res.status.bash)
        setSubagentCount(res.status.subagents)
        setTaskIds(res.status.taskIds || [])
      }
    }).catch(() => {
      /* fail-soft：host 不可用时按钮保持隐藏 */
    })
  }, [])

  // 3s 轮询（纯 UI 计数刷新，非任务截止——规则 3 合规）
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 3000)
    return () => clearInterval(t)
  }, [refresh])

  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  if (count === 0) return null
  const label = `Bash ${bashCount} 个，子智能体 ${subagentCount} 个，共 ${count} 个`
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center h-7 px-2 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors gap-1.5 tabular-nums whitespace-nowrap"
        title={`打开运行中的后台任务：${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <path d="M4.5 4.5l3.5 2.5-3.5 2.5" stroke="currentColor" strokeWidth="0.93" strokeLinecap="round" strokeLinejoin="round" />
          <rect x="1.5" y="1.5" width="11" height="11" rx="2" stroke="currentColor" strokeWidth="0.93" />
        </svg>
        <span>{label}</span>
      </button>
      {open && (
        <div className="absolute bottom-full mb-2 right-0 w-72 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden z-50">
          <div className="px-3 py-2 text-xs font-semibold text-foreground-muted border-b border-popover-border">
            运行中的后台任务
          </div>
          <div className="max-h-56 overflow-auto py-1">
            {taskIds.length === 0 ? (
              <div className="px-3 py-2 text-xs text-foreground-muted">没有在途任务。</div>
            ) : (
              taskIds.map((id) => (
                <div key={id} className="px-3 py-1.5 text-xs text-popover-foreground font-mono truncate" title={id}>
                  {id.startsWith('auto_') ? `定时任务运行 ${id}` : `AI 生成 ${id}`}
                </div>
              ))
            )}
          </div>
          <div className="px-3 py-2 border-t border-popover-border text-xs text-foreground-muted leading-relaxed">
            Bash 子进程与子智能体计数需后端执行事件流（bash.start/stop），当前恒 0 —— 不计为已连接。
          </div>
        </div>
      )}
    </div>
  )
}

// 模型选择器 — **两级**：顶部选提供商，下面列这家提供商的模型。
//
// 数据源与终端 `/model` 同一份（host 侧走 collectModelEntries 采集叶），所以
// 「终端里选得到的这里也有、反之亦然」是构造保证的，不是两套清单对齐出来的。
// 之前是一屏混列所有提供商的模型，加了几个中转站就找不到自己要的那家。
function ModelSelector({ current, currentLabel, error, onChange, options }: {
  // current 是选项表主键（选项 id），不是展示标签：拿标签去比 o.id 恒 miss，
  // 打勾、光标、一级展开会全部落空。currentLabel 只用于折叠态按钮文案。
  current: string
  currentLabel?: string
  error?: string
  onChange: (id: string) => void
  options: ModelOption[]
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [providerKey, setProviderKey] = useState('')
  const [cursor, setCursor] = useState(0)
  const [diagExpanded, setDiagExpanded] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // 就地订阅同一份模块级目录：catalogOptions 是 useModelCatalog 的模块级单例，
  // 由 Composer 与首屏面板共享，所以这里再订阅一次不产生第二次采集，只是多一个
  // 订阅者。重试按钮要的是 loading 态——父组件把 options/error 当 props 传下来，
  // 但 loading 不在其中，而按钮必须在采集中禁用，否则连点会打出并发采集。
  const catalog = useModelCatalog()
  // 采集诊断的渲染位（T-053 回传）：终端 /model 把「隐藏了哪些通道、为什么、过滤了
  // 几个模型」当脚注打出来，桌面此前整包吞掉——兜底态（静态目录）与正常态长得
  // 一模一样，用户没有任何线索。这里与终端同一批文案（进度旁白已在渲染函数滤掉）。
  const diagLines = describeModelListDiagnostics(catalog.diagnostics)

  // 弹层锚点（2026-12-10 第二轮）：上一版用「maxHeight = 触发钮顶 - 主区顶」估空间，
  // 弹层仍然被裁——用户截图里弹层顶边是一条直线，紧接着就是「提供商」行，搜索框
  // 整个不见了。根因不是数值算错，而是**它是 main 的后代**：`<main>` 带 overflow-auto，
  // 祖先的裁剪会吃掉任何向上溢出的绝对定位子元素，maxHeight 只要估大一点点（布局
  // 抖动、DIAG 行出现、窗口高度变化都会），搜索框就整块落到裁切线之上。
  //
  // 所以不再跟祖先的裁剪较劲：portal 到 document.body + position: fixed，
  // 几何只由视口决定，任何祖先都裁不到。定位用 bottom 而非 top —— 弹层向上生长，
  // bottom 钉在触发钮上方 8px，高度由 maxHeight 约束，顶边因此永远 ≥ 12px：
  // 搜索框在弹层最顶上，也就永远可见。
  const [anchor, setAnchor] = useState<{
    bottom: number
    right: number
    width: number
    maxH: number
  } | null>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  // 右栏模型列表的滚动容器：打开时归零（换家 / 重开都从第一条看起）。
  const popupScrollRef = useRef<HTMLDivElement>(null)
  const anchorKeyRef = useRef('')
  useEffect(() => {
    if (!open) return
    const EDGE = 12 // 视口上下左右的最小留白
    const GAP = 8 // 与触发钮的间距（原 mb-2）
    const measure = () => {
      const rect = ref.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(560, window.innerWidth - EDGE * 2)
      // 可用高按视口算：触发钮贴在窗口底部，空间不够时只是弹层变矮（两栏各自
      // 滚动），绝不向上顶出视口。200px 是下限，再矮就没有可用性了。
      const maxH = Math.max(200, Math.min(520, rect.top - GAP - EDGE))
      // 右缘与触发钮右缘对齐，再夹进视口（窄窗口里不至于左右溢出）。
      const right = Math.min(
        Math.max(EDGE, window.innerWidth - rect.right),
        Math.max(EDGE, window.innerWidth - width - EDGE)
      )
      const bottom = window.innerHeight - rect.top + GAP
      const key = `${bottom}|${right}|${width}|${maxH}`
      if (key === anchorKeyRef.current) return // 弹层内部滚动也会触发 scroll，值没变就别重渲染
      anchorKeyRef.current = key
      setAnchor({ bottom, right, width, maxH })
    }
    measure()
    window.addEventListener('resize', measure)
    // 聊天区滚动同样会让 fixed 锚点脱位：跟着重量，不关闭面板（用户正在挑模型时
    // 面板被滚一下关掉，比位置偏 20px 更难受）。
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [open])

  // 关闭即清 providerKey：activeKey 把 providerKey 排在当前选中模型之前，
  // 不清的话重开面板停在上次点过的那家，而不是当前选中模型所在家。
  const close = () => {
    setOpen(false)
    setProviderKey('')
    setDiagExpanded(false)
  }

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node
      // 弹层已 portal 到 body，不再是 ref 的后代：只判 ref 的话，点弹层内部
      // 任何一处都会被当成「点了外面」立刻关掉。
      if (ref.current?.contains(target)) return
      if (popupRef.current?.contains(target)) return
      close()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  const groups = groupByProvider(options)
  const currentOption = options.find((o) => o.id === current)
  const currentView = currentOption ? modelIdentityViewOfOption(currentOption) : null

  // 当前展开哪家：优先用户点过的那家，否则跟着当前选中模型走，再否则第一家。
  const activeKey = providerKey || currentOption?.group || groups[0]?.key || ''
  const activeGroup = groups.find((g) => g.key === activeKey) || groups[0]

  // 搜索命中集即候选集（空搜索词命中全部）。
  const q = query.trim().toLowerCase()
  const matchOption = (o: ModelOption) =>
    o.label.toLowerCase().includes(q) ||
    (o.model || '').toLowerCase().includes(q) ||
    (o.resolvedModel || '').toLowerCase().includes(q) ||
    (o.identity?.resolvedModel || '').toLowerCase().includes(q) ||
    (o.identity?.alias || o.id || '').toLowerCase().includes(q)
  const hitGroups = groups.filter(
    (g) => g.label.toLowerCase().includes(q) || g.options.some(matchOption)
  )
  // 二级栏、标题与一级打勾共用这一个组：命中集里优先当前家，否则第一家。
  // 各算各的会出现「上面列 A、下面列 B 家的模型」，用户无从判断自己在选谁。
  const shownGroup = hitGroups.find((x) => x.key === activeGroup?.key) || hitGroups[0]

  // 第二级要显示的条目 = 该提供商的模型 + 当前搜索词下的那批。
  const rows = useMemo(() => {
    const g = shownGroup
    if (!g) return []
    if (!q) return g.options
    return g.options.filter((o) => g.label.toLowerCase().includes(q) || matchOption(o))
  }, [shownGroup, q]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return
    const at = rows.findIndex((r) => r.id === current)
    setCursor(at >= 0 ? at : 0)
  }, [open, activeKey, q]) // eslint-disable-line react-hooks/exhaustive-deps

  // 选中即给回执：这一版之前点行是「弹层关掉、界面看不出发生了什么」——
  // 点中的恰好是当前模型时更是完全无变化，用户只能得出「选不了」的结论。
  const pick = (id: string) => {
    const opt = options.find((o) => o.id === id)
    const view = opt ? modelIdentityViewOfOption(opt) : null
    const label = view ? view.subtitle ? `${view.headline}（${view.subtitle}）` : view.headline : id
    if (id === current) {
      store.dispatch(addToast({ type: 'info', title: `当前已经是「${label}」，换一个模型再点` }))
      close()
      return
    }
    onChange(id)
    store.dispatch(addToast({ type: 'info', title: `已切换模型：${label}` }))
    close()
  }

  // 标灰行不吞点击：disabled 的按钮在浏览器里连事件都不派发，点下去连
  // 「为什么不行」都没机会说，看起来和界面卡死一样。改成 aria-disabled，
  // 点击回一条带原因的气泡。
  const explainDisabled = (m: ModelOption) => {
    const view = modelIdentityViewOfOption(m)
    store.dispatch(addToast({
      type: 'info',
      title: `${m.label} 现在选不了`,
      description: !view.available
        ? '该别名的映射为空或解析失败，已置灰不可用（不会回退到默认模型）'
        : m.description || 'khy 调不通这家，只列出来让你看见',
    }))
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      close()
      return
    }
    // 两栏后的方向键语义：上下在右栏模型里走，左右在左栏提供商里切。
    // 单列版只有上下；两栏不给左右就等于让键盘用户没法换提供商（点鼠标才
    // 能换），而这正是选择器最高频的动作。
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const pool = q ? hitGroups : groups
      if (pool.length < 2) return
      e.preventDefault()
      const at = pool.findIndex((x) => x.key === shownGroup?.key)
      const delta = e.key === 'ArrowRight' ? 1 : -1
      const next = pool[(Math.max(0, at) + delta + pool.length) % pool.length]
      if (next) {
        setProviderKey(next.key)
        setCursor(0)
      }
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!rows.length) return
      const delta = e.key === 'ArrowDown' ? 1 : -1
      setCursor((c) => (c + delta + rows.length) % rows.length)
      return
    }
    if (e.key === 'Enter' && rows[cursor]) {
      e.preventDefault()
      if (rows[cursor].disabled) explainDisabled(rows[cursor])
      else pick(rows[cursor].id)
    }
  }

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => { if (open) close(); else { setOpen(true); setQuery(''); void syncModelCatalog() } }}
        className="inline-flex items-center min-h-7 px-2 py-0.5 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors gap-1 max-w-[220px]"
        title={currentView?.title || (currentOption?.group ? `${currentOption.label}（${currentOption.group}）` : (currentLabel || '选择模型'))}
        aria-label="选择模型"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {/* 阶段 2：两行展示 —— 别名/展示名（大）/ 真实模型 + tier 标签（小）。 */}
        <span className="flex flex-col items-start min-w-0 leading-tight">
          <span className="truncate text-xs text-foreground/90">
            {currentView ? currentView.headline : (currentLabel || '选择模型')}
          </span>
          {currentView?.subtitle ? (
            <span
              className={`truncate text-[10px] font-mono ${
                !currentView.available || currentView.light
                  ? 'text-orange-500'
                  : 'text-foreground-muted'
              }`}
            >
              {currentView.subtitle}
            </span>
          ) : null}
        </span>
        {/* 本地智能体行与 API 池行同名同显（`commandcode/…` vs `api:commandcode-free:…`），
            芯片上不加标就分不出走哪条——选中后才发现要过委派审批（2026-12-14）。 */}
        {currentOption?.agent ? (
          <span className="shrink-0 rounded border border-border/60 px-1 py-px text-[10px] text-foreground-muted">
            本地智能体
          </span>
        ) : null}
        <Icon name="chevron-down" size={12} className="shrink-0 opacity-70" />
      </button>
      {open && anchor && createPortal(
        <div
          ref={popupRef}
          className="fixed z-50 w-[560px] max-w-[calc(100vw-32px)] bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden animate-slide-down flex flex-col"
          style={{
            bottom: anchor.bottom,
            right: anchor.right,
            width: anchor.width,
            maxHeight: anchor.maxH
          }}
          onKeyDown={onKeyDown}
        >
          {/* 两栏形态（对齐 ZCode 选择器）：搜索通栏在顶、左提供商右模型。
              外层不再滚动（overflow-hidden），两列各自滚动，输入框天然常驻——
              上一版「搜索框被滚出可视区」的根因是输入框与列表同处一个滚动容器。 */}
          <div className="shrink-0 bg-popover px-3 py-2 border-b border-popover-border">
            <input
              value={query}
              onChange={(e) => { setQuery(e.target.value); setCursor(0) }}
              placeholder="搜索提供商或模型…"
              autoFocus
              className="w-full bg-input border border-input-border rounded-lg px-2 py-1.5 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused"
            />
          </div>

          {/* 主体两栏：min-h-0 是必须的——flex 子项默认 min-height 为内容高，
              少了它两列会把弹层顶穿，maxHeight 形同虚设、底部条被挤出可视区。 */}
          <div className="flex min-h-0 flex-1">
            {/* ── 左栏：提供商 ─────────────────────────────────── */}
            <div className="w-[216px] shrink-0 border-r border-popover-border flex flex-col min-h-0">
              {/* 组数必须露出来：16 家塞进一个滚动区时，没有任何提示用户会以为
                  只有可见的那几家（2026-12-09 实测：Command Code 116 条模型排在第 7 位，
                  用户报「看不见这家」，其实是没滚到）。 */}
              <div className="shrink-0 flex items-center justify-between px-3 pt-2 pb-1 text-[10px] text-foreground">
                <span>提供商</span>
                <span className="text-foreground-muted">
                  {hitGroups.length}
                  {hitGroups.length !== groups.length ? ` / ${groups.length}` : ''} 家
                </span>
              </div>
              <div className="flex-1 min-h-0 overflow-y-auto pb-1">
                {(q ? hitGroups : groups).map((g) => (
                  <button
                    key={g.key}
                    onClick={() => { setProviderKey(g.key); setQuery(''); setCursor(0) }}
                    className={`w-full text-left px-3 py-1.5 text-sm flex items-center gap-2 transition-colors ${
                      g.key === shownGroup?.key ? 'bg-surface-hover text-foreground' : 'text-popover-foreground'
                    }`}
                  >
                    <span className="w-3 shrink-0 text-brand text-xs">
                      {g.key === shownGroup?.key ? <Icon name="check" size={12} className="text-brand" /> : null}
                    </span>
                    <span className="truncate flex-1">{g.label}</span>
                    <span className="shrink-0 rounded border border-popover-border px-1 py-px text-[10px] text-foreground-muted">
                      {credentialBadge(g.options[0]?.adapter || g.key)}
                    </span>
                    <span className="shrink-0 text-[10px] text-foreground">{g.options.length}</span>
                  </button>
                ))}
                {groups.length === 0 && (
                  <div className="px-3 py-2 text-xs text-foreground-muted">{error || '加载中…'}</div>
                )}
              </div>
            </div>

            {/* ── 右栏：该提供商的模型 ────────────────────────── */}
            <div className="flex-1 min-w-0 flex flex-col min-h-0">
              <div className="shrink-0 px-3 pt-2 pb-1 text-[10px] text-foreground">
                {shownGroup ? `${shownGroup.label} 的模型（${rows.length}）` : '模型'}
              </div>
              <div ref={popupScrollRef} className="flex-1 min-h-0 overflow-y-auto pb-1">
                {rows.map((m, index) => {
                  const active = current === m.id
                  const view = modelIdentityViewOfOption(m)
                  const unavailable = !view.available
                  return (
                    <button
                      key={m.id}
                      aria-disabled={unavailable}
                      title={view.title || (unavailable ? m.description || '别名解析失败，不可用' : undefined)}
                      onMouseEnter={() => setCursor(index)}
                      onClick={() => {
                        if (unavailable) explainDisabled(m)
                        else pick(m.id)
                      }}
                      className={`w-full text-left px-3 py-1.5 text-sm text-popover-foreground transition-colors flex items-center gap-2 ${
                        cursor === index ? 'bg-surface-hover' : ''
                      } ${active ? 'text-brand' : ''} ${m.fromUpstream ? '' : 'opacity-60'} ${
                        unavailable ? 'opacity-50 cursor-not-allowed' : ''
                      }`}
                    >
                      <span className="w-3 shrink-0 text-brand text-xs">
                        {active ? <Icon name="check" size={12} className="text-brand" /> : null}
                      </span>
                      {/* 阶段 2：每行两行式 —— 别名/名称（大）/ resolvedModel + tier（小）。 */}
                      <span className="flex min-w-0 flex-1 flex-col leading-tight">
                        <span className="truncate">{m.label}</span>
                        <span
                          className={`truncate text-[10px] font-mono ${
                            !view.available || view.light
                              ? 'text-orange-500'
                              : 'text-foreground-muted'
                          }`}
                        >
                          {view.subtitle}
                        </span>
                      </span>
                      {view.tierLabel ? (
                        <span
                          className={`shrink-0 rounded border px-1 py-px text-[10px] ${
                            view.light
                              ? 'border-orange-400/60 text-orange-500'
                              : 'border-popover-border text-foreground-muted'
                          }`}
                        >
                          {view.tierLabel}
                        </span>
                      ) : null}
                      {unavailable ? (
                        <span className="shrink-0 rounded border border-orange-400/60 px-1 py-px text-[10px] text-orange-500">
                          不可用
                        </span>
                      ) : null}
                      {m.agent ? (
                        <span className="shrink-0 rounded border border-popover-border px-1 py-px text-[10px] text-foreground-muted">
                          本地智能体
                        </span>
                      ) : null}
                      {(m.tags ?? []).map((t) => (
                        <span
                          key={t}
                          className="shrink-0 rounded border border-popover-border px-1 py-px text-[10px] text-foreground-muted"
                        >
                          {t}
                        </span>
                      ))}
                    </button>
                  )
                })}
                {options.length > 0 && rows.length === 0 && (
                  <div className="px-3 py-3 text-xs text-foreground-muted">没有匹配的模型</div>
                )}
                {groups.length === 0 && (
                  <div className="flex items-center gap-2 px-3 py-2 text-xs text-foreground-muted">
                    <span className="flex-1 break-words">
                      {error || '正在采集模型列表…'}
                    </span>
                    {/* 逃生舱本来就有（refreshModelCatalog，useModelCatalog.ts:373，
                        注释 :191-193 明写「用户可点的刷新路径」），但一直没有 UI 调用方。
                        于是首次采集失败（host 冷启慢于 45s IPC 超时）后，这个错误态会被
                        catalogAttempted 冻住整个运行周期——host 早恢复了，界面仍说
                        「host 进程无响应，请重启应用」，而重启并不是真的必要。 */}
                    <button
                      type="button"
                      disabled={catalog.loading}
                      onClick={() => void refreshModelCatalog()}
                      className="shrink-0 rounded border border-popover-border px-1.5 py-0.5 text-[11px] text-foreground disabled:text-foreground-muted disabled:cursor-not-allowed"
                    >
                      {catalog.loading ? '重试中…' : '重试'}
                    </button>
                  </div>
                )}
              </div>
              {/* 静态目录兜底的条目没经上游确认，标出来而不是混在真实模型里。 */}
              {rows.some((m) => !m.fromUpstream) && (
                <div className="shrink-0 px-3 pb-1 text-[10px] text-foreground-muted">
                  调暗项来自内置目录，未经该上游确认
                </div>
              )}
            </div>
          </div>

          {/* ── 采集诊断脚注 ──────────────────────────────────── */}
          {/* 为什么单开一块：兜底态 groups.length>0，上面「空态才显示重试」的分支
              永远不出现，静态目录态没有任何自救路径；采集 notice（隐藏通道/过滤
              计数）同理。终端把这些当脚注打，桌面这里同源展示。
              默认只露第一行结论、其余收进「查看全部」：两栏后高度预算更紧，
              全量渲染会把模型行压没。进度旁白已在 describeModelListDiagnostics 滤掉。 */}
          {diagLines.length > 0 && (
            <div className="shrink-0 border-t border-popover-border px-3 py-1.5 space-y-1">
              <div className="text-[10px] text-foreground-muted leading-relaxed break-words">{diagLines[0]}</div>
              {diagLines.length > 1 && !diagExpanded && (
                <button
                  type="button"
                  onClick={() => setDiagExpanded(true)}
                  className="text-[10px] text-foreground-muted underline hover:text-foreground"
                >
                  查看全部 {diagLines.length} 条诊断
                </button>
              )}
              {diagExpanded && (
                <div className="max-h-32 overflow-auto space-y-1">
                  {diagLines.map((line, i) => (
                    <div key={i} className="text-[10px] text-foreground-muted leading-relaxed break-words">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ── 底部常驻操作条 ────────────────────────────────────────
              对齐 ZCode 选择器底部的「管理模型」入口：这里只负责「这一轮用哪个
              模型」，增删模型 / 设默认值 / 看凭据来源都在模型管理页
              （#/model-manager）。两栏后外层不滚动，此条恒在弹层最底部。 */}
          <div className="shrink-0 bg-popover border-t border-popover-border px-2 py-1.5 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                close()
                window.location.hash = '#/model-manager'
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-popover-foreground hover:bg-surface-hover transition-colors"
              title="打开模型管理页：增删模型、设默认值、查看凭据来源"
            >
              <Icon name="models" size={12} />
              管理模型
            </button>
            <button
              type="button"
              disabled={catalog.loading}
              onClick={() => void refreshModelCatalog()}
              className="rounded border border-popover-border px-1.5 py-0.5 text-[11px] text-popover-foreground disabled:text-foreground-muted disabled:cursor-not-allowed"
            >
              {catalog.loading ? '重新采集中…' : '重新采集'}
            </button>
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}

// provider 行的凭据形态徽章，与 host 侧 credentialBadgeOf 同一套判定词表
// （两侧都对齐 ZCode 的 provider 标签语义；桌面拿不到 host 的映射表，按
// channel 名再判一次，认不出的归 API —— 中转站本来就是 API key）。
function credentialBadge(channel: string): string {
  const key = String(channel || '').toLowerCase()
  // Auto 不是凭据形态（它会在运行时落到任意已配置通道），别把「API」贴到它头上。
  if (key === 'auto') return '自动'
  if (['ollama', 'lmstudio', 'local'].includes(key)) return '本地'
  if (['claude', 'codex', 'kiro', 'cursor', 'cursor2api', 'trae', 'qoder', 'gemini-cli'].includes(key)) return '订阅'
  return 'API'
}

// 推理强度按钮（对齐 i18n chat.toolbar.thoughtLevel.*，Ctrl+T 循环切换）
function ThoughtLevelButton({ level, onChange }: { level: string; onChange: (l: string) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const current = THOUGHT_LEVELS.find((l) => l.id === level) ?? THOUGHT_LEVELS[0]

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="inline-flex items-center h-7 px-2 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors gap-1"
        title="推理强度 (Ctrl+T)"
      >
        <span>{current.label}</span>
        <Icon name="chevron-down" size={12} className="shrink-0 opacity-70" />
      </button>
      {open && (
        <div className="absolute bottom-full mb-2 right-0 w-36 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden animate-slide-down z-50">
          {THOUGHT_LEVELS.map((l) => (
            <button
              key={l.id}
              onClick={() => { onChange(l.id); setOpen(false) }}
              className={`w-full text-left px-3 py-2 text-sm hover:bg-surface-hover transition-colors ${
                level === l.id ? 'bg-selected text-foreground' : 'text-popover-foreground'
              }`}
            >
              {l.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

interface MentionItem {
  id: string
  label: string
  description?: string
  icon?: string
  /** '@' 的文件条目带上桶名，列表里按格式给图标（与附件 chip 同一张映射表）。 */
  kind?: AttachmentKind
  /** '/' 分类：slash:list 同源的命令 token（'/model'；插件名无 / 前缀），用于搜索与发送拦截。 */
  cmd?: string
  /** '/' 分类：经 aliasTermsForRow 连接上的别名键（如 项目→/project），参与菜单搜索。 */
  aliases?: string[]
  /** '/' 分类：main 侧分好的执行通道（见 slashCommandMerge.classifySlashRunnable）。 */
  runnable?: 'routed' | 'prompt' | 'cc' | 'none'
}

// '/' 菜单搜索：label 之外还匹配命令 token 与别名键。别名 join 不上的键
// （实测 模型→models list 无对应 route）本来就不在 aliases 里，不产生假命中。
function matchesMention(item: MentionItem, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (item.label.toLowerCase().includes(q)) return true
  if (item.cmd && item.cmd.toLowerCase().includes(q)) return true
  return (item.aliases || []).some((a) => a.toLowerCase().includes(q))
}

// slash:list 载荷 → 菜单条目。菜单懒加载与发送拦截的「先补清单」两处共用同一映射，
// 避免两处字段漂移。
function slashRowsToMentionItems(commands: SlashMenuRowPayload[] | undefined): MentionItem[] {
  return (commands || []).map((row) => ({
    id: row.id,
    label: row.label,
    description: row.description,
    cmd: row.cmd,
    aliases: row.aliases || [],
    runnable: row.runnable,
  }))
}

// 提及分类的静态框架（ZCode chat.mention.category 六分类中的四项；画板/插件
// 入口尚未实现）。条目本身不再写死 mock —— 会话来自 host session.list（真实
// .khy/sessions）、技能/命令来自 agentItemStore（agent:list），在 Composer 内
// 按需拉取。拉不到就显示空态提示，不拿假数据充数（P3-1/P3-4 同类问题）。
const MENTION_META: Record<string, { label: string }> = {
  '@': { label: '添加上下文' },
  '#': { label: '插入会话' },
  '$': { label: '选择技能' },
  '/': { label: '选择能力' },
}

// 提及空态：问题 + 原因 + 补救入口（规则 2.2 错误/空态模板）。四类数据各有各的
// 「为什么是空的」，此前共用一句「数据来自本地会话/技能/命令索引，可在设置中补齐」——
// 对 @（来自当前工作区索引，与设置无关）与 #（来自历史会话）都是误导，且「可在设置中
// 补齐」说了地方却没给路。settingsPage 只在该分类确实在设置页有管理入口时给出
// （设置页 id 见 SettingsPage 的 navGroups），否则不渲染跳转按钮 —— 不给假入口。
const MENTION_EMPTY: Record<string, { hint: string; settingsPage?: string; settingsLabel?: string }> = {
  '@': { hint: '没有匹配的文件：数据来自当前工作区索引，可先按 Ctrl+O 打开工作区。' },
  '#': { hint: '还没有已保存的会话：发过消息之后，这里会列出近期记录。' },
  '$': { hint: '还没有技能：技能来自本机技能目录（如 .claude/skills、.cursor/rules）。', settingsPage: 'skills', settingsLabel: '技能' },
  '/': { hint: '还没有可用命令：命令来自 khy 终端命令注册表与本机命令目录（如 .claude/commands、.codex/prompts）。', settingsPage: 'commands', settingsLabel: '命令' },
}

// 语音输入按钮（dsh-go 方案阶段 4）：浏览器 SpeechRecognition（zh-CN），
// 转写文本经 onTranscript 交给 Composer 的输入 state，走既有发送/插话管线。
// Electron 内 Chromium 提供 webkitSpeechRecognition；不可用时按钮隐藏——
// 不渲染点了没反应的假入口（诚实红线）。
interface VoiceInputButtonProps {
  listening?: boolean
  onTranscript: (text: string) => void
}

function VoiceInputButton({ listening = false, onTranscript }: VoiceInputButtonProps) {
  const [supported, setSupported] = useState<boolean | null>(null)
  const [active, setActive] = useState(false)
  const recognitionRef = useRef<unknown>(null)

  useEffect(() => {
    const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown }
    setSupported(!!w.SpeechRecognition || !!w.webkitSpeechRecognition)
  }, [])

  if (supported === false) return null

  const Ctor = (window as unknown as {
    SpeechRecognition?: new () => unknown
    webkitSpeechRecognition?: new () => unknown
  }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition

  const toggle = () => {
    if (active) {
      const rec = recognitionRef.current as { stop?: () => void } | null
      rec?.stop?.()
      setActive(false)
      return
    }
    const rec = new (Ctor as new () => unknown)() as {
      lang: string
      continuous: boolean
      interimResults: boolean
      onresult: ((event: unknown) => void) | null
      onend: (() => void) | null
      start: () => void
      abort: () => void
    }
    recognitionRef.current = rec
    rec.lang = 'zh-CN'
    rec.continuous = false
    rec.interimResults = false
    rec.onresult = (event) => {
      const e = event as { results?: Array<Array<{ transcript?: string }>> }
      const text = String(e.results?.[0]?.[0]?.transcript ?? '').trim()
      if (text) onTranscript(text)
    }
    rec.onend = () => setActive(false)
    try {
      rec.start()
      setActive(true)
    } catch {
      setActive(false)
    }
  }

  return (
    <button
      onClick={toggle}
      title={active ? '结束语音输入' : '语音输入（中文）'}
      aria-label={active ? '结束语音输入' : '语音输入'}
      aria-pressed={active}
      className={`inline-flex items-center h-7 px-2 rounded-md transition-colors gap-1.5 whitespace-nowrap ${
        active
          ? 'bg-primary/15 text-primary'
          : 'text-foreground/70 hover:text-foreground hover:bg-surface-hover'
      }`}
    >
      <Icon name={active ? 'stop' : 'file-audio'} size={11} className="shrink-0" />
      <span>{active ? '结束' : '语音'}</span>
    </button>
  )
}

export function Composer({
  modelName,
  modelId,
  prefillText,
  onPrefillConsumed,
  header,
  variant = 'bottom',
  thoughtLevel = 'max',
  onThoughtLevelChange,
  onModelChange,
  agentMode = DEFAULT_AGENT_MODE,
  onModeChange,
  workspacePath = '',
}: {
  // 当前选中模型的展示名（App 用 getModelOptionLabel 解析后传入）。此前这个 prop
  // 被解构并使用，却没写进类型里 —— App.tsx 传它时一直是类型错误。
  modelName?: string
  /** 选中的模型**选项 id**（如 `agnes/agnes-2.0-flash`）。modelName 是显示标签，
   *  含 `provider · model` 前缀，拿它查上下文窗口会 miss，故分母走这个。 */
  modelId?: string
  prefillText?: string
  onPrefillConsumed?: () => void
  // 卡片顶端的可选槽位（[DESIGN-ARCH-125] P-01）：空态首页传入工作空间选择行；
  // 日常会话不传。Composer 不关心槽位里是什么，只负责版式位置与分隔线。
  header?: ReactNode
  // 'bottom' = 钉在页面底部的会话输入条（有消息时）；
  // 'card'   = 居中悬浮输入卡片（空态首页，ZC-ALIGN-005 E3）。
  variant?: 'bottom' | 'card'
  // P3-8：推理强度 / 模型 选择器 props（与 ZCode Composer 右下角整簇对齐）
  thoughtLevel?: string
  onThoughtLevelChange?: (level: string) => void
  onModelChange?: (modelId: string) => void
  // 模式选择器（ZCode G0b「切换模式」combobox）
  agentMode?: string
  onModeChange?: (mode: string) => void
  // 工作区与稳定任务 id 必须进入 aiSend.options；只存 UI state 会让宿主
  // 无法构造会话级权限模式与 collaboration trace context。
  workspacePath?: string
}) {
  const [input, setInput] = useState('')
  // 欢迎页占位符：挂载时按本地时段抽一条，避免每次按键重渲染时文案跳动。
  // 操作提示（@ / ）不再塞进占位符，改由卡片下方的 11px 次要文字承担。
  const [placeholder] = useState(() => pickPlaceholder(resolveTimeSlot()))
  const [mentionType, setMentionType] = useState<MentionType>(null)
  const [mentionQuery, setMentionQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  // 生成中按回车/发送不再静默丢弃：纯文本作为中途插话注入当前回合（流式中会
  // 立即抢占模型请求并原地重发），带附件/旧 preload/回合已收尾时回落为队列。
  // 这是「人懒」设计：用户不必等回复结束再回来重打一遍。
  const [queued, setQueued] = useState<Array<{ text: string; attachments: ComposerAttachment[] }>>([])
  // 拖拽文件到输入区：高亮整个框，松开即添加为附件。
  const [dragActive, setDragActive] = useState(false)
  const [sending, setSending] = useState(false)
  // 请求生命周期对全部 Composer 实例透明：流式状态来自全局 messageSlice
  // （此前 sending 是局部 state —— 空态卡片发出的请求在切换到会话视图后，
  // 底部输入条看不到在途请求，导致无横幅、无停止按钮的无限等待）。
  const globalStreaming = useAppSelector((s) => s.message.isStreaming)
  const streamingSince = useAppSelector((s) => s.message.streamingSince)
  // 当前回合阶段标签（[DESIGN-ARCH-225] S1 单一真源）。在途条此前写死
  // 「等待 KhyOS 网关回复」，模型已经在跑工具时这句话是错的。
  const turnPhaseLabel = useAppSelector(
    (s: { message: { turnPhase: { label: string } | null } }) => s.message.turnPhase?.label
  )
  const retryRequest = useAppSelector((s) => s.message.retry)
  const inFlight = sending || globalStreaming
  // 发送按钮禁用态单一真源：disabled 与 aria-disabled 共用同一个表达式，
  // 避免两处各写一份、日后只改一处导致语义漂移。
  // 生成中**不再**整颗禁用：有内容时按钮变成「插话」（无附件）或「加入队列」
  // （带附件），由 handleSend 的在途分支处理（重复发送仍由该分支挡掉）。空输入时才禁用。
  const sendDisabled = !input.trim() && attachments.length === 0
  // 已等待秒数（纯 UI 计时器，1s 心跳，非任务截止 —— 规则 3 合规）
  const [elapsedSec, setElapsedSec] = useState(0)
  useEffect(() => {
    if (!streamingSince) {
      setElapsedSec(0)
      return
    }
    const tick = () => setElapsedSec(Math.floor((Date.now() - streamingSince) / 1000))
    tick()
    const t = setInterval(tick, 1000)
    return () => clearInterval(t)
  }, [streamingSince])
  // 提及条目按触发字符懒加载（真实数据源，见 loadMentionItems）
  const [mentionItems, setMentionItems] = useState<Record<string, MentionItem[]>>({})
  // 上下文窗口估算（P3-5/P3-6：对齐 ZCode「上下文已用 X / 总量 Y」按钮，
  // 数据经 host → tokenUsageService.estimateTokens 真源启发式，非自造）
  const [ctxUsed, setCtxUsed] = useState(0)
  const [ctxTotal, setCtxTotal] = useState(0)
  const [ctxError, setCtxError] = useState('')
  // 上下文上限手动挡：null = 未手动设置（跟随后端预算默认），数值经 chatOpts
  // 送后端 _resolveContextBudget 钳位（模型真实窗口是硬顶，只降不升）。
  const [ctxLimit, setCtxLimit] = useState<number | null>(() => parseStoredContextLimit(readStoredCtxLimitRaw()))
  const [ctxMaxKnown, setCtxMaxKnown] = useState(0)
  // P3-7③：模型选项表（host 采集的终端同源选项 + presets 静态目录兜底，
  // 经模块级缓存共享）——handleSend 用它把选中 provider 的 channel 钉进
  // options.preferredAdapter。
  const catalog = useModelCatalog()
  const catalogOptions = catalog.options
  // 阶段 2/3：底部状态区与发送前校验共用的当前模型身份视图。
  const selectedModelView = getModelIdentityView(modelId ?? '', catalogOptions)
  const [familyProfileId, setFamilyProfileId] = useState('')
  useEffect(() => {
    const api = (window as unknown as { __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } }).__KHYOS__
    api?.getSettings?.().then((settings) => {
      setFamilyProfileId(typeof settings.familyProfileId === 'string' ? settings.familyProfileId : '')
    }).catch(() => { /* main also applies the persisted selection as a fallback */ })
  }, [])
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mentionRef = useRef<HTMLDivElement>(null)
  // 斜杠拦截的在途闭锁：拦截等待清单往返期间，同一条 / 输入可能被再次回车。
  const slashInterceptBusy = useRef(false)
  const dispatch = useAppDispatch()

  // 估算当前会话上下文 token 数：汇总消息流文本 + 当前输入，经 host 真源启发式。
  // model 一并透传：分母按所选模型的真实窗口算（host 侧解析链见 host/index.ts
  // contextWindowLimit），否则会恒显示 128000。
  const refreshContextEstimate = useCallback((currentInput: string, currentModel?: string) => {
    const api = (window as unknown as {
      __KHYOS__?: { estimateContextSize?: (text?: string, model?: string) => Promise<{ ok: boolean; estimate?: { used: number; total: number; maxKnown?: number }; error?: string }> }
    }).__KHYOS__
    if (!api?.estimateContextSize) {
      setCtxError('上下文估算不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    const { messages } = store.getState().message
    const text = [...messages.map((m) => m.content), currentInput].join('\n').slice(0, 400_000)
    api.estimateContextSize(text, currentModel).then((res) => {
      if (res?.ok && res.estimate) {
        setCtxUsed(res.estimate.used)
        setCtxTotal(res.estimate.total)
        setCtxError('')
        // maxKnown 就绪后的上界复检：真源表缩水时钳回并回写，保住「我要顶格」的意图
        const maxKnown = Number(res.estimate.maxKnown) || 0
        setCtxMaxKnown(maxKnown)
        setCtxLimit((prev) => {
          const reconciled = reconcileContextLimitWithMaxKnown(prev, maxKnown)
          if (reconciled !== prev) persistCtxLimit(reconciled)
          return reconciled
        })
      } else {
        setCtxError(res?.error || '上下文估算失败：host 进程无响应，请重启应用')
      }
    }).catch(() => {
      setCtxError('上下文估算失败：host 进程无响应，请重启应用')
    })
  }, [])

  // 会话内容、输入或所选模型变化时刷新估算（输入侧 300ms 防抖，避免逐字符打 host）
  useEffect(() => {
    const t = setTimeout(() => refreshContextEstimate(input, modelId), 300)
    return () => clearTimeout(t)
  }, [input, modelId, refreshContextEstimate])

  // 消息流追加（ai:chunk 经 appendMessageContent 更新 store）时同步刷新
  useEffect(() => {
    return store.subscribe(() => {
      const { isStreaming } = store.getState().message
      if (isStreaming) refreshContextEstimate('', modelId)
    })
  }, [modelId, refreshContextEstimate])

  // 「添加上下文」菜单 → 添加附件 / 上传图片：走真实文件选择对话框
  // （fs:selectFiles），加入的是用户挑中的真实路径；取消则不动。
  const handleAttach = useCallback((kind: 'file' | 'image') => {
    const api = (window as unknown as {
      __KHYOS__?: {
        selectFiles?: (filters?: { name: string; extensions: string[] }[]) => Promise<{ path: string; size: number }[]>
      }
    }).__KHYOS__
    if (!api?.selectFiles) {
      dispatch(addToast({ type: 'error', title: '附件选择不可用：preload 未注入 __KHYOS__，请重启应用' }))
      return
    }
    // 筛选器按桶分组给出（原先只有「图片 / 文本与代码」两组，pdf、docx、mp4
    // 在对话框里根本选不到 —— 图标做得再细，用户选不中也白搭）。末组放开
    // 所有文件：格式认不出来也能加，chip 退回通用 file 字形。
    const filters = kind === 'image'
      ? [{ name: '图片', extensions: extensionsOf('image') }]
      : [
          { name: '文档', extensions: extensionsOf('pdf', 'doc', 'sheet', 'slide') },
          { name: '图片与音视频', extensions: extensionsOf('image', 'video', 'audio') },
          { name: '文本与代码', extensions: extensionsOf('text', 'code') },
          { name: '压缩包', extensions: extensionsOf('archive') },
          { name: '所有文件', extensions: ['*'] },
        ]
    void api.selectFiles(filters).then((picked) => {
      if (!picked || picked.length === 0) return
      setAttachments((prev) => {
        const known = new Set(prev.map((a) => a.path))
        const added = picked
          .filter((f) => !known.has(f.path))
          .map((f, i) => ({
            id: `att_${Date.now()}_${i}`,
            name: baseName(f.path),
            path: f.path,
            size: f.size,
            kind: attachmentKind(f.path),
          }))
        return [...prev, ...added]
      })
    }).catch((err: unknown) => {
      dispatch(addToast({ type: 'error', title: `选择文件失败：${String(err)}，请重试` }))
    })
  }, [dispatch])

  // ── 粘贴附件（Ctrl+V）────────────────────────────────────────────────────
  // 剪贴板里带文件/图片时（截图工具复制、网页图片复制、资源管理器复制文件），
  // 这些内容落盘成临时文件后作为附件入列，chip 用 SVG 图标区分类型。
  // 落盘走主进程：渲染层不碰文件系统，路径也必须是真实路径（后续要交给后端读）。
  // 图片先经 preparePastedImage 缩放 + 重编码：整屏截图原样 base64 会撑大 IPC
  // 载荷，也超出视觉模型的长边上限（原因见 imagePaste.ts 文件头）。
  const addPastedFiles = useCallback(async (files: File[]) => {
    const api = (window as unknown as {
      __KHYOS__?: {
        saveClipboardFile?: (name: string, base64: string) => Promise<{ ok: boolean; path?: string; size?: number; error?: string }>
      }
    }).__KHYOS__
    if (!api?.saveClipboardFile) {
      dispatch(addToast({ type: 'error', title: '粘贴附件不可用：preload 未注入 __KHYOS__，请重启应用' }))
      return
    }
    // 拖拽/粘贴走 base64 IPC（内容要复制一份）。主进程 fs:saveClipboardFile
    // 的硬上限是 32MB，这里先按同一口径拦下并给出可操作提示，避免先编码再被拒。
    // 超大文件引导用户用「添加上下文」的路径选择（按真实路径引用，不复制内容）。
    const DROP_MAX_BYTES = 32 * 1024 * 1024
    const oversized = files.filter((file) => file.size > DROP_MAX_BYTES)
    if (oversized.length > 0) {
      dispatch(addToast({
        type: 'error',
        title: `${oversized.map((file) => file.name || '该文件').join('、')} 超过 32MB：请用「添加上下文」选择（按路径引用，不复制内容）`,
      }))
    }
    const accepted = files.filter((file) => file.size <= DROP_MAX_BYTES)
    if (accepted.length === 0) return
    const added: ComposerAttachment[] = []
    const scaled: string[] = []
    for (const file of accepted) {
      const fallback = file.name || (file.type.startsWith('image/') ? '粘贴图片' : '粘贴文件')
      try {
        const prepared = await preparePastedImage(file)
        const res = await api.saveClipboardFile(prepared.fileName, prepared.base64)
        if (!res?.ok || !res.path) {
          dispatch(addToast({ type: 'error', title: `粘贴「${fallback}」失败：${res?.error || '未知错误'}` }))
          continue
        }
        const dims = prepared.width && prepared.height ? `${prepared.width}×${prepared.height}` : ''
        const name = prepared.scaled && dims ? `粘贴图片 ${dims}` : fallback
        if (prepared.scaled) scaled.push(dims)
        added.push({
          id: `att_${Date.now()}_${added.length}`,
          name,
          path: res.path,
          size: res.size ?? prepared.size,
          kind: attachmentKind(prepared.fileName, prepared.mime),
        })
      } catch (err: unknown) {
        dispatch(addToast({ type: 'error', title: `粘贴「${fallback}」失败：${String(err)}` }))
      }
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added])
      const detail = scaled.length > 0 ? `，其中 ${scaled.length} 张压缩到 ${scaled.join('、')}` : ''
      dispatch(addToast({ type: 'info', title: `已添加 ${added.length} 个粘贴附件${detail}` }))
    }
  }, [dispatch])

  // paste 事件：只有确实带文件时才拦下默认粘贴 —— 纯文本粘贴必须原样进正文，
  // 拦了就等于吞掉用户复制的内容。
  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData
    if (!dt) return
    const files = Array.from(dt.files ?? [])
    if (files.length === 0) return
    e.preventDefault()
    void addPastedFiles(files)
  }, [addPastedFiles])

  // 把 @ / $ / / 触发字符插入光标处并拉起对应提及面板（添加上下文菜单的三个入口）
  const handleInsertTrigger = useCallback((trigger: '@' | '$' | '/') => {
    const t = textareaRef.current
    const s = t?.selectionStart ?? input.length
    const e = t?.selectionEnd ?? s
    setInput(input.slice(0, s) + trigger + input.slice(e))
    requestAnimationFrame(() => {
      t?.focus()
      t?.setSelectionRange(s + 1, s + 1)
    })
    setMentionType(trigger)
    setMentionQuery('')
    setSelectedIndex(0)
  }, [input])

  const handleInput = useCallback((value: string) => {
    setInput(value)
    const lastChar = value.slice(-1)
    if (['@', '#', '$', '/'].includes(lastChar)) {
      setMentionType(lastChar as MentionType)
      setMentionQuery('')
      setSelectedIndex(0)
    } else if (mentionType) {
      const triggerIndex = value.lastIndexOf(mentionType)
      if (triggerIndex < 0) {
        // 触发字符被删掉了（退格删 /、整段重打）—— 面板必须跟着关：
        // 再留着它就只剩一个空查询列表，输入框里却已经没有那个触发字符了。
        setMentionType(null)
      } else {
        const after = value.slice(triggerIndex + 1)
        if (after.includes(' ')) {
          setMentionType(null)
        } else {
          setMentionQuery(after)
        }
      }
    }
  }, [mentionType])

  // runnable 'none'（终端 REPL 闭包命令）不渲染成可点项 —— 诚实边界：不留点了
  // 没反应的假按钮。它们仍留在 mentionItems 里，发送拦截靠它给出诚实报错。
  const filteredItems = mentionType
    ? (mentionItems[mentionType] ?? [])
        .filter(item => item.runnable !== 'none')
        .filter(item => matchesMention(item, mentionQuery))
    : []
  // 空态文案与补救入口（见 MENTION_EMPTY 注释）。抽成变量而非在 JSX 里查表：
  // 跳转按钮的回调是闭包，闭包里 TS 无法保持 mentionType 的非空收窄。
  const mentionEmpty = mentionType ? MENTION_EMPTY[mentionType] : undefined

  // 提及条目的真实数据源：'#' 会话（host session.list）/'$' 技能（agentItemStore）、
  // '/' 命令（slash:list —— khy 注册表 + CC 桥/插件在 main 侧合并后的同一份清单，
  // 不在渲染层再并一次表）。首次打开该分类时拉取，失败置空并记错误（不造数据）。
  const loadMentionItems = useCallback((trigger: MentionType) => {
    if (!trigger || mentionItems[trigger]) return
    const api = (window as unknown as {
      __KHYOS__?: {
        listSessions?: (limit?: number) => Promise<{ ok: boolean; sessions?: { sessionId: string; title: string; firstUserMessage?: string; updatedAt: number }[] }>
        agentList?: (kind: string) => Promise<{ ok: boolean; items?: { id: string; name: string; description?: string }[] }>
        slashList?: () => Promise<{ ok: boolean; commands?: SlashMenuRowPayload[]; error?: string }>
      }
    }).__KHYOS__
    const setItems = (items: MentionItem[]) => setMentionItems((prev) => ({ ...prev, [trigger]: items }))
    if (trigger === '#') {
      void api?.listSessions?.(20).then((res) => {
        setItems((res?.sessions || []).map((s) => ({
          id: `sess:${s.sessionId}`,
          label: s.title === '(untitled)' && s.firstUserMessage ? `${s.firstUserMessage.slice(0, 30)}${s.firstUserMessage.length > 30 ? '…' : ''}` : (s.title || s.sessionId.slice(0, 12)),
          description: new Date(s.updatedAt).toLocaleString(),
        })))
      }).catch(() => setItems([]))
      return
    }
    if (trigger === '$') {
      void api?.agentList?.('skill').then((res) => {
        setItems((res?.items || []).map((it) => ({
          id: `skill:${it.id}`,
          label: it.name,
          description: it.description || '技能',
        })))
      }).catch(() => setItems([]))
      return
    }
    if (trigger === '/') {
      void api?.slashList?.().then((res) => {
        setItems(slashRowsToMentionItems(res?.commands))
      }).catch(() => setItems([]))
      return
    }
    // '@'：工作区文件（workspace 文件索引，有界）
    const wapi = (window as unknown as { __KHYOS__?: { workspaceListFiles?: (q?: string) => Promise<{ ok: boolean; files?: { path: string; name: string }[] }> } }).__KHYOS__
    void wapi?.workspaceListFiles?.('').then((res) => {
      setItems((res?.files || []).slice(0, 200).map((f) => ({
        id: `file:${f.path}`,
        label: f.name,
        description: f.path,
        kind: attachmentKind(f.name),
      })))
    }).catch(() => setItems([]))
  }, [mentionItems])

  useEffect(() => {
    loadMentionItems(mentionType)
  }, [mentionType, loadMentionItems])

  // 菜单选中（键盘 Enter/Tab 与点击共用）：统一插「/token 」，token 归一到单斜杠。
  // CC 命令名自带 '/'，原先 mentionType + label 的拼法会插出 '//' —— 这里顺手修掉。
  // 只插文本不立即执行：带参数的命令（/msg send x）要留位置；执行分叉在 handleSend。
  const applyMentionSelection = useCallback((item: MentionItem) => {
    if (!mentionType) return
    const triggerIndex = input.lastIndexOf(mentionType)
    const before = triggerIndex >= 0 ? input.slice(0, triggerIndex) : input
    const token = (item.cmd || item.label).replace(/^\//, '')
    setInput(`${before}${mentionType}${token} `)
    setMentionType(null)
  }, [input, mentionType])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // Esc 先于「有没有条目」判定：列表为空或筛到 0 条时同样要能关，
    // 否则菜单只能靠删掉触发字符或选中一条才消失。
    if (mentionType && e.key === 'Escape') {
      e.preventDefault()
      setMentionType(null)
      return
    }
    // 生成中按 Esc = 停止（与工具栏「停止」同通道）。不必把鼠标移回按钮；
    // 输入框有焦点时这是最快的中断方式。
    if (e.key === 'Escape' && inFlight) {
      e.preventDefault()
      const api = (window as unknown as { __KHYOS__?: { aiAbort?: () => Promise<{ ok: boolean; aborted?: number }> } }).__KHYOS__
      void api?.aiAbort?.()
      return
    }
    if (mentionType && filteredItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedIndex(i => (i + 1) % filteredItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedIndex(i => (i - 1 + filteredItems.length) % filteredItems.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const item = filteredItems[selectedIndex]
        if (item) applyMentionSelection(item)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }, [mentionType, filteredItems, selectedIndex, input, applyMentionSelection, inFlight])

  // ── 斜杠命令发送拦截 ─────────────────────────────────────────────────
  // 输入以 / 开头且首 token 命中 khy 命令面（slash:list 载荷）时，发送按 main
  // 侧分好的通道分流，不再把命令原文当普通文本发给模型：
  //   routed → slash:run 执行，输出回填会话（runSlashToSession）
  //   prompt → slash:run 拼好的提示词经 aiSend 发送，界面显示命令原文
  //   none   → 诚实报错（执行体在终端 REPL 内），不发 AI
  // 'cc'（CC 桥/插件，维持插文本现状）与未知命令保持原行为：原文发给模型。
  // 带附件时不拦截：附件是给 AI 的上下文，用户此时要的是对话不是命令。
  //
  // 清单是懒加载的（只在敲下 / 触发字符时拉取），两条可达路径会绕过它：粘贴
  // 「/model …」不触发 onChange 的末字符分支；菜单 IPC 未返回就回车。所以拦截前
  // 若缓存未就绪（未拉取过，或上次拉取失败/为空）先 await 一次清单再查——否则
  // 已知 routed 命令查不到行，原文被当聊天文本发给模型，用户看到的是静默假成功。
  // 拉取仍失败/仍为空时才回落原文（此时 slash:run 同样不可用，报「未找到命令」
  // 反而是谎报）。
  const reportSlashFailure = (display: string, res: SlashRunOutcome | undefined) => {
    dispatch(addMessage({
      id: `a_${Date.now()}`,
      role: 'assistant' as const,
      content: String(res?.error || `命令 ${display} 执行失败：未知原因，请重试`),
      timestamp: Date.now(),
      status: 'error' as const,
      error: res?.error,
    }))
  }

  const interceptSlashSend = async (text: string): Promise<boolean> => {
    if (attachments.length > 0) return false
    if (!text.startsWith('/') || text.length < 2) return false
    let rows = mentionItems['/']
    if (!rows || rows.length === 0) {
      try {
        const res = await callSlashList()
        const mapped = slashRowsToMentionItems(res?.commands)
        if (res?.ok && mapped.length > 0) {
          rows = mapped
          setMentionItems((prev) => ({ ...prev, '/': mapped }))
        }
      } catch {
        /* 拉取失败 → 行查不到，回落原文现状 */
      }
    }
    const token = '/' + text.slice(1).split(/\s+/)[0].toLowerCase()
    const rest = text.slice(token.length).trim()
    const row = (rows || []).find((it) => (it.cmd || '').toLowerCase() === token)
    if (!row || !row.runnable || row.runnable === 'cc') return false
    const display = `${row.cmd}${rest ? ` ${rest}` : ''}`
    if (row.runnable === 'routed') {
      void runSlashToSession(row.cmd!, rest)
      return true
    }
    if (row.runnable === 'prompt') {
      void (async () => {
        let res: SlashRunOutcome
        try {
          res = await callSlashRun(row.cmd!, rest)
        } catch (err) {
          reportSlashFailure(display, { ok: false, error: String(err) })
          return
        }
        if (res?.ok && res.action === 'prompt' && res.prompt) {
          // 等 slash:run 往返的间隙里用户可能已发出另一条消息：在途守卫重查一次，
          // 避免技能提示词与那条消息并发进网关。
          if (store.getState().message.isStreaming) {
            reportSlashFailure(display, { ok: false, error: '已有消息在发送中：技能提示词未发出，请重试该命令' })
            return
          }
          sendPrompt(display, res.prompt)
        } else {
          reportSlashFailure(display, res)
        }
      })()
      return true
    }
    dispatch(addMessage({
      id: `u_${Date.now()}`,
      role: 'user' as const,
      content: display,
      timestamp: Date.now(),
      status: 'complete' as const,
    }))
    reportSlashFailure(display, {
      ok: false,
      error: `桌面端无法执行 ${row.cmd}：它的执行体在 khy 终端 REPL 内（会话状态/交互面板），主进程调不到。请打开终端面板运行 khy 后输入该命令`,
    })
    return true
  }

  const handleSend = (overrideText?: string) => {
    // 全局在途守卫：任一 Composer 实例已有请求在飞（含错误卡片触发的重试）
    // 时不再直接发，改为入队 —— 用户不必等回复结束再回来重打一遍。
    // 重复发送仍被这里挡掉；slash 命令不排队（它要走拦截/回填链路，交回输入框更稳）。
    if (sending || store.getState().message.isStreaming) {
      const text = (overrideText ?? input).trim()
      if (!text && attachments.length === 0) return
      if (text.startsWith('/')) {
        dispatch(addToast({ type: 'info', title: '回复生成中：命令请等结束后再发送' }))
        return
      }
      // 中途插话：纯文本先注入当前在途回合（流式中立即抢占模型请求并原地重发，
      // 工具执行中则等当前工具结束立即注入），不再一律拖到回合结束才发。
      // 没有在途回合（刚好收尾）/ 旧 preload 缺通道 / 带附件时回落到原有队列。
      const interjectApi = (window as unknown as {
        __KHYOS__?: { aiInterject?: (p: { text: string }) => Promise<{ ok: boolean; code?: string; error?: string }> }
      }).__KHYOS__
      if (interjectApi?.aiInterject && attachments.length === 0 && text) {
        setInput('')
        setAttachments([])
        setMentionType(null)
        const preview = text.length > 24 ? `${text.slice(0, 24)}…` : text
        void interjectApi.aiInterject({ text }).then((res) => {
          if (res?.ok) {
            dispatch(addToast({ type: 'info', title: `已插话：当前回合会立即消费「${preview}」` }))
            return
          }
          setQueued((previous) => [...previous, { text, attachments: [] }])
          dispatch(addToast({
            type: res?.code === 'no_active_turn' ? 'info' : 'error',
            title: res?.code === 'no_active_turn'
              ? `当前回合已结束，已加入队列等待发送：${preview}`
              : `${res?.error || '插话未送达'}，已回落为队列：${preview}`,
          }))
        }).catch((err) => {
          setQueued((previous) => [...previous, { text, attachments: [] }])
          dispatch(addToast({ type: 'error', title: `插话失败，已回落为队列：${String(err)}` }))
        })
        return
      }
      setQueued((previous) => [...previous, { text, attachments }])
      setInput('')
      setAttachments([])
      setMentionType(null)
      dispatch(addToast({ type: 'info', title: `已加入队列（第 ${queued.length + 1} 条）：回复结束后自动发送` }))
      return
    }
    const text = (overrideText ?? input).trim()
    if (!text && attachments.length === 0) return
    if (!text.startsWith('/')) {
      void sendPrompt(text, text)
      return
    }
    // 拦截现在是异步的（缓存未就绪要先补清单）：同一输入在 await 窗口内可能
    // 被回车第二次，闭锁挡掉双发；结果回来后再重查一次全局在途守卫。
    if (slashInterceptBusy.current) return
    slashInterceptBusy.current = true
    void interceptSlashSend(text)
      .then((intercepted) => {
        slashInterceptBusy.current = false
        if (store.getState().message.isStreaming) return
        if (intercepted) {
          setInput('')
          return
        }
        void sendPrompt(text, text)
      })
      .catch(() => {
        slashInterceptBusy.current = false
      })
  }

  // 附件进请求的组装：图片读成 data URL 再拆 {base64,mimeType}（网关 images 载荷
  // 形状见 aiGatewayGenerateMethod.js @param 注释；host index.ts 原样透传
  // chatOpts.images）；非图片附件拼成本地路径清单进提示词，让 agent 用文件工具
  // 自己读。读取失败的图片如实跳过并汇报，不悄悄降级成纯文本。
  const buildAttachmentPayload = async (turnAttachments: ComposerAttachment[]) => {
    const api = (window as unknown as {
      __KHYOS__?: { readImageDataUrl?: (p: string) => Promise<{ ok: boolean; dataUrl?: string; error?: string }> }
    }).__KHYOS__
    const images: { base64: string; mimeType: string }[] = []
    const dataUrlById = new Map<string, string>()
    const fileLines: string[] = []
    const failed: string[] = []
    for (const att of turnAttachments) {
      if (att.kind === 'image') {
        if (!api?.readImageDataUrl) {
          failed.push(`${att.name}（preload 未注入 readImageDataUrl，请重启应用）`)
          continue
        }
        try {
          const res = await api.readImageDataUrl(att.path)
          const m = res?.ok && res.dataUrl ? /^data:([^;]+);base64,(.+)$/.exec(res.dataUrl) : null
          if (!m) {
            failed.push(`${att.name}（${res?.error || '读取返回为空'}）`)
            continue
          }
          images.push({ mimeType: m[1], base64: m[2] })
          dataUrlById.set(att.id, res.dataUrl as string)
        } catch (err) {
          failed.push(`${att.name}（${String(err)}）`)
        }
      } else {
        fileLines.push(`- ${att.path}`)
      }
    }
    return { images, dataUrlById, fileLines, failed }
  }

  // 显示文案与实际载荷分离的唯一发送路径：普通发送两者相同；斜杠技能命令
  // （prompt 通道）显示命令原文，载荷是 main 拼好的提示词正文。
  // 改为 async：附件要先经主进程读成 base64 才能进载荷，读图窗口内的第二次
  // 回车由 sendBusyRef 同步拦下（React state 的 sending 更新赶不上这一帧）。
  const sendBusyRef = useRef(false)
  const sendPrompt = async (
    displayText: string,
    payloadPrompt: string,
    // 队列补发时附件已不在 state 里（入队时快照过），用显式参数带回来。
    attachmentsOverride?: ComposerAttachment[],
  ) => {
    if (sendBusyRef.current) return
    sendBusyRef.current = true
    // 阶段 3：别名解析失败 → 禁止静默回退默认模型；解析目标降级/映射漂移 → 发送前确认。
    if (selectedModelView && !selectedModelView.available) {
      dispatch(addToast({
        type: 'error',
        title: `当前模型「${selectedModelView.headline}」不可用：别名映射为空或解析失败`,
        description: '请重新选择一个能解析到实际模型的条目（不会自动回退到默认模型）。',
      }))
      sendBusyRef.current = false
      return
    }
    const downgradeVerdict = checkModelIdentityDowngrade(modelId ?? '', catalogOptions)
    if (downgradeVerdict.downgrade) {
      const proceed = typeof window.confirm === 'function'
        ? window.confirm(`${downgradeVerdict.message}\n\n仍要按当前解析结果发送吗？`)
        : true
      if (!proceed) {
        sendBusyRef.current = false
        return
      }
    }
    // 附件快照先拍下来：末尾 setAttachments([]) 之后 state 就没了。
    const turnAttachments = attachmentsOverride ?? attachments
    let built = { images: [] as { base64: string; mimeType: string }[], dataUrlById: new Map<string, string>(), fileLines: [] as string[], failed: [] as string[] }
    if (turnAttachments.length > 0) {
      built = await buildAttachmentPayload(turnAttachments)
      if (built.failed.length > 0) {
        dispatch(addToast({ type: 'error', title: `以下附件未随消息发送：${built.failed.join('、')}` }))
      }
      if (built.images.length === 0 && built.fileLines.length === 0 && !displayText.trim()) {
        sendBusyRef.current = false
        return
      }
    }
    const userMsg = {
      id: `u_${Date.now()}`,
      role: 'user' as const,
      content: displayText,
      timestamp: Date.now(),
      status: 'complete' as const,
      // 回显快照（仅 live 内存；会话重载后无附件回显，见 MessageAttachment 注释）。
      // 失败的图片也在快照里（无 dataUrl）——缩略图组件会按路径兜底再读一次。
      ...(turnAttachments.length > 0
        ? {
            attachments: turnAttachments.map((a) => ({
              id: a.id,
              name: a.name,
              path: a.path,
              kind: a.kind as string,
              ...(built.dataUrlById.get(a.id) ? { dataUrl: built.dataUrlById.get(a.id) } : {}),
            })),
          }
        : {}),
    }
    // 续写的前提是「屏幕上这批消息确实属于这个会话」。消息区是空的（启动页 /
    // 刚点新建任务）时 currentSessionId 仍可能挂着列表默认选中的旧 id，照着它
    // 续写会把这句话塞进十几小时前的旧会话：侧栏把那条旧行点亮「生成中」，新
    // 会话反而不出现（2026-12-11 人报障的截图正是这个形态）。空消息区 = 新任务，
    // id 置空交给 host 自铸，回帧再认领。
    const beforeSend = store.getState().message
    const hintedSessionId = beforeSend.currentSessionId || ''
    const conversationOnScreen = beforeSend.messages.length > 0
      && (!beforeSend.messagesSessionId || beforeSend.messagesSessionId === hintedSessionId)
    const activeSessionId = conversationOnScreen ? hintedSessionId : ''
    if (hintedSessionId && !activeSessionId) dispatch(setCurrentSession(''))
    // 用户已开始新动作 → 上一次会话加载失败的原因作废（错误态优先级高于列表，
    // 不清除的话新消息与流式回复会被永久挡在错误面板后面）。
    dispatch(clearSessionLoadError())
    dispatch(addMessage(userMsg))
    const assistantId = `a_${Date.now()}`
    const assistantTranscript = createDesktopTurnTranscript({
      turnId: assistantId,
      sessionId: activeSessionId,
    })
    // 本轮工具执行归属这条助手消息：渲染层据此把过程挂回本轮的提问下面，
    // 而不是挂成一个全局块（那会跟着会话一起漂移）。
    dispatch(beginToolTurn({ messageId: assistantId }))
    dispatch(addMessage({
      id: assistantId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      status: 'streaming',
      transcript: assistantTranscript,
    }))
    dispatch(setStreaming(true))
    dispatch(recordLastPrompt(displayText))
    setSending(true)
    setInput('')
    setAttachments([])
    setMentionType(null)

    // CH-2: renderer → main IPC → host fork → KhyOS 后端 agent 工具循环。
    // 返回字段与 host 的 ai.result 对齐：empty 只在「既无正文也无工具执行」时为真，
    // 纯工具轮次（模型只用工具回答）不算空回复。
    const api = (window as unknown as {
      __KHYOS__?: {
        aiSend: (p: unknown) => Promise<{
          ok: boolean
          code?: string
          text?: string
          empty?: boolean
          error?: string
          provider?: string
          actualAdapter?: string
          fallbackReason?: string
          errorType?: string
          toolCallCount?: number
          sessionId?: string
          turnId?: string
          terminalNotice?: string
          model?: string
          adapter?: string
          timeline?: DesktopTimelineItem[]
        }>
      }
    }).__KHYOS__
    if (!api?.aiSend) {
      dispatch(updateMessage({ id: assistantId, updates: { content: '', status: 'error', error: 'preload 未注入：__KHYOS__ 不可用，请重启应用' } }))
      dispatch(setStreaming(false))
      setSending(false)
      sendBusyRef.current = false
      return
    }
    // P3-7：把当前选中的 provider 透传给 aiGateway（options.preferredAdapter，
    // 与 CLI `khy gateway` 的通道选择同契约）。
    //
    // 模型级选项 id 形如 `provider/model`，channel 字段按生产者分：采集路径是
    // 适配器类型（entry.value.adapter，'api'），presets 兜底路径才是后端池 key；
    // channelKnown=false 时（聚合网关等未注册池）不钉 preferredAdapter，走网关
    // 默认通道级联。
    //
    // **modelId 而非 modelName**：modelName 是展示标签（含 `provider · model`
    // 前缀），拿它查选项表必然 miss —— 那样选中的模型压根传不到网关，桌面只
    // 换通道不换模型。modelId 是选项表主键，查得到才钉网关参数；查不到 = 该
    // 选中态是上一次运行留下的、本次采集已没有它，绝不能从 id 字符串反推出
    // 模型名继续钉（会请求一个已消失的模型），交给网关默认通道。
    const sendOptions: Record<string, unknown> = { ...resolveModelPins(modelId ?? '', catalogOptions) }
    // 图片随本轮请求进网关（视觉路由按通道能力决定原生识图或 OCR 兜底）。
    if (built.images.length > 0) sendOptions.images = built.images
    // 非图片附件：桌面端附件是本地路径，模型在 agent 循环里有文件工具，把路径
    // 如实列进提示词让它自己读。retry（recordLastPrompt 只存正文）不带回附件，
    // 这是已知边界——重试按钮的语义是「重发这句话」，不带旧附件。
    const effectivePrompt = built.fileLines.length > 0
      ? `${payloadPrompt}${payloadPrompt ? '\n\n' : ''}[本轮附件（本地路径，请用文件工具读取）]\n${built.fileLines.join('\n')}`
      : payloadPrompt
    // Empty selection preserves legacy gateway behavior. Only profileId crosses
    // IPC; host resolves the vault credential in-process for this request.
    if (familyProfileId) sendOptions.profileId = familyProfileId
    // 上下文上限手动挡：null = 跟随后端预算默认；数值经 host chatOpts 进
    // _resolveContextBudget 的 Math.min 钳位（模型真实窗口是硬顶，只降不升）。
    if (ctxLimit != null) sendOptions.contextWindowLimit = ctxLimit
    // 会话续写：带上当前会话 id，host 会把这一轮追加到同一条 .khy/sessions 链上
    // （手机 9413 / TUI 读的是同一份）。空 id = 新任务，host 自铸 id 并在回帧里带回。
    if (activeSessionId) sendOptions.sessionId = activeSessionId
    sendOptions.clientTurnId = assistantId
    // 人机协作上下文：模式与工作区是宿主权限边界的输入，taskId 必须是稳定
    // 会话 id；新任务尚未落库时明确传空串，由宿主按“无 taskId”处理。
    sendOptions.agentMode = agentMode
    sendOptions.workspacePath = workspacePath
    sendOptions.taskId = activeSessionId
    api.aiSend({ prompt: effectivePrompt, options: sendOptions }).then((res) => {
      // 第一轮新建的会话：后续轮次必须落在同一 id 上，侧栏也要立刻看到这条任务。
      // 只有用户没在这轮期间切换会话/新建任务时才认领，避免把界面拽回旧会话。
      const settledSessionId = typeof res?.sessionId === 'string' ? res.sessionId : ''
      if (
        settledSessionId &&
        settledSessionId !== activeSessionId &&
        (store.getState().message.currentSessionId || '') === activeSessionId
      ) {
        dispatch(setCurrentSession(settledSessionId))
        window.dispatchEvent(new CustomEvent('khy:sessions-changed', { detail: settledSessionId }))
      }
      if (settledSessionId) {
        dispatch(setDesktopTranscriptSessionId({ id: assistantId, sessionId: settledSessionId }))
      }
      if (Array.isArray(res?.timeline)) {
        dispatch(setMessageTimeline({ id: assistantId, timeline: res.timeline }))
      }
      dispatch(finalizeDesktopTranscriptTurn({
        id: assistantId,
        sessionId: settledSessionId || activeSessionId,
        result: {
          ok: res?.ok === true,
          text: res?.text,
          terminalNotice: res?.terminalNotice,
          error: res?.ok === true ? undefined : res?.error || res?.fallbackReason,
          model: res?.model,
          provider: res?.provider,
          adapter: res?.actualAdapter || res?.adapter,
        },
      }))
      if (res?.ok) {
        dispatch(setMessageStatus({ id: assistantId, status: res.empty ? 'error' : 'complete' }))
        if (res.empty) {
          const chan = res.actualAdapter || res.provider || '未知通道'
          dispatch(updateMessage({
            id: assistantId,
            updates: {
              error: `网关通道 ${chan} 已收到模型答复但未返回正文${res.fallbackReason ? `（fallback：${res.fallbackReason}）` : ''}。请运行 khy gateway status 查看通道健康`,
            },
          }))
        }
      } else {
        // code='timeout' 是本地等模型的墙钟到期（AI_REQUEST_TIMEOUT_MS），网关本身
        // 可能完全健康——套「网关调用失败，请查 gateway status」会把人引向错的方向。
        const isLocalTimeout = res?.code === 'timeout'
        const chan = res?.actualAdapter || res?.provider || ''
        const detail = res?.error || res?.fallbackReason ||
          (isLocalTimeout ? '' : '请运行 khy gateway status 检查通道配置')
        const headline = isLocalTimeout
          ? '等待模型响应超时'
          : `AI 网关调用失败${chan ? `（通道 ${chan}）` : ''}`
        const hint = isLocalTimeout
          ? '本次等待已超时，模型或当前通道未在时限内完成回复。可换个模型/通道重试，或把问题拆小；若持续超时再用 khy gateway status 检查通道'
          : ''
        dispatch(updateMessage({
          id: assistantId,
          updates: {
            status: 'error',
            error: `${headline}：${detail}${hint ? `\n${hint}` : ''}`,
          },
        }))
      }
      dispatch(setStreaming(false))
      setSending(false)
      sendBusyRef.current = false
    }).catch((err: unknown) => {
      dispatch(finalizeDesktopTranscriptTurn({
        id: assistantId,
        sessionId: activeSessionId,
        result: { ok: false, text: '', error: String(err) },
      }))
      dispatch(updateMessage({ id: assistantId, updates: { status: 'error', error: String(err) } }))
      dispatch(setStreaming(false))
      setSending(false)
      sendBusyRef.current = false
    })
  }

  // 队列补发：在途请求结束后自动发下一条。用 ref 拿最新 sendPrompt，避免
  // 每次渲染都重建 effect；drainingRef 挡住 setQueued 触发的重入。
  // 注意不清理定时器 —— setQueued 会立刻触发一次重渲染，清理会把补发取消。
  const sendPromptRef = useRef(sendPrompt)
  sendPromptRef.current = sendPrompt
  const drainingRef = useRef(false)
  useEffect(() => {
    if (inFlight || queued.length === 0 || drainingRef.current) return
    drainingRef.current = true
    const next = queued[0]
    setQueued((previous) => previous.slice(1))
    window.setTimeout(() => {
      drainingRef.current = false
      void sendPromptRef.current(next.text, next.text, next.attachments)
    }, 80)
  }, [inFlight, queued])

  // 错误卡片「重试」消费端：监听全局 retry 信号，用出错前的 prompt 原文重发。
  // 只由底部输入条（variant='bottom'）消费 —— 重试发生时消息流必然非空，
  // 空态卡片 composer 已卸载，因此恰好一个实例响应，不会重复发送。
  const lastRetrySeqRef = useRef(0)
  useEffect(() => {
    if (!retryRequest || variant !== 'bottom') return
    if (lastRetrySeqRef.current >= retryRequest.seq) return
    lastRetrySeqRef.current = retryRequest.seq
    handleSend(retryRequest.prompt)
  }, [retryRequest, variant])

  // Quick-action cards prefill the composer: fill the text once when
  // prefillText changes (parent clears it via onPrefillConsumed), then
  // hand focus to the textarea so the user can edit before sending.
  const lastPrefillRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (prefillText === undefined || prefillText === lastPrefillRef.current) return
    lastPrefillRef.current = prefillText
    setInput(prefillText)
    textareaRef.current?.focus()
    onPrefillConsumed?.()
  }, [prefillText, onPrefillConsumed])

  // P2-11: 发送后焦点交接。底部形态挂载即聚焦 textarea —— 它只在「有消息」时
  // 存在，主要挂载时机正是发送后那一刻（卡片版 → 底部版的实例切换发生在同一
  // 提交，焦点若无人接管会掉到 document.body，用户得再点一次输入框才能接着
  // 打字）。切换到历史会话时焦点同样落进输入区，与占位符「继续输入以排队后续
  // 修改」的在途语义一致。卡片版不自动聚焦：空态首页不抢焦点，保持既有行为
  // （只有 quick-action / prefill 显式聚焦）。
  useEffect(() => {
    if (variant !== 'bottom') return
    textareaRef.current?.focus()
  }, [])

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 240) + 'px'
    }
  }, [input])

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (mentionRef.current && !mentionRef.current.contains(e.target as Node)) {
        // 弹层头部承诺「点外面 / Esc 关闭」（:1778）；点输入框本身也在这里关掉，
        // 与常见弹出层一致。setter 恒定，effect 无需加依赖。
        setMentionType(null)
        setMentionQuery('')
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // P2-11（发送后输入框硬跳变）：卡片版（variant='card'，嵌在 MessageList 的
  // 空态里）与底部版（variant='bottom'，App flex-col 底部条）是两个实例、跨
  // 不同父容器 —— 发送使 messageCount 0→1，React 必然卸载前者、挂载后者。
  // 保留同一个实例做容器位置过渡（FLIP）需要把两个挂载点统一到一个父容器，
  // 那要改 MessageBubble.tsx / EmptyState.tsx（超出本任务文件归属），故选
  // 「换实例 + 位置过渡」路线：底部版挂载时播仓库既有的 animate-slide-up
  // （globals.css 150–200ms 入场档，只动 transform/opacity，不引动画库）。
  //
  // prefers-reduced-motion 分支：该偏好下**不挂动画类、直接切换**。globals.css
  // 的全局降级（动画/过渡时长压到 0.01ms）另有时长兜底；这里在类名层面直接
  // 不挂，语义更直白，也便于契约测试在源码级断言这条分支存在。读取口径与
  // components/ui/pacedProgress.ts 的 prefersReducedMotion() 是同一 media
  // query 串；不 import 它 —— 避免给 App 首屏冷闭包新增静态边
  // （check-core-layers 的 visual-budget 管这个）。
  const [reducedMotion, setReducedMotion] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches === true
  )
  // 运行时偏好变更同步（与 AppearanceSettings 的主题监听同一模式）：用户在
  // 系统设置里改「减少动态效果」不必重启应用即生效。
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = () => setReducedMotion(mq.matches)
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  // 两种形态：'bottom' 钉在会话底部的输入条（顶部分隔线由外层容器给）；'card' 居中悬浮
  // 输入卡片（ZCode 空态首页，圆角卡片 + 阴影，无顶部分隔线）——对齐 ZC-ALIGN-005 E3 实测。
  // card 形态用 bg-card（比 bg-panel 亮一档）配 ring-1 + shadow-2xl，在暗底上真正浮起；
  // bottom 形态沿用 bg-panel 承托输入区，与消息区（--color-background）拉开明度差。
  //
  // **单框原则（2026-10-26 人定，两轮）**：输入区有且只有**一个框**，框里**没有分隔线**。
  //   · card 形态：这个框就是外层卡片本身（ring-1）。输入框自己再套一层圆角描边
  //     就是「框中框」（回字形），已删。
  //   · bottom 形态：外层只是面板条，真正的框是内容容器（rounded-xl + 边框）。
  // 两形态的框内都只有「正文 + 工具栏」，中间不再画横线。
  const isCard = variant === 'card'
  const outerClass = isCard
    ? 'relative bg-card rounded-[20px] ring-1 ring-card-border shadow-[0_8px_30px_var(--color-welcome-card-shadow)] px-4 py-2.5 focus-within:ring-input-border-focused transition-colors'
    // P2-11：底部形态挂载即入场（reduced-motion 分支见上方注释）—— 输入区从
    // 空态卡片位「落位」到底部条，而不是瞬间跳变。
    : `relative bg-panel px-4 py-3${reducedMotion ? '' : ' animate-slide-up'}`
  // 框内留白：card 的框自带 px-4/py-2.5，内容不再各留一层；bottom 的框是内容容器，
  // 正文与工具栏自己留内边距（与改前一致）。
  const frameClass = isCard
    ? ''
    : 'rounded-xl border border-input-border bg-input focus-within:border-input-border-focused transition-colors'
  const textPadClass = isCard ? 'px-0 pt-2' : 'px-4 pt-3'
  const barPadClass = isCard ? 'pt-1.5' : 'px-3 pb-2.5 pt-1.5'
  // 加号按钮自带 p-2；card 形态下负边距把图标拉回与正文同一列。
  const leftGroupClass = isCard ? '-ml-2' : ''

  return (
    <div
      className={outerClass}
      onDragOver={(event) => {
        // 只接管文件拖拽；文本拖拽仍走浏览器默认行为。
        if (!event.dataTransfer?.types?.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        if (!dragActive) setDragActive(true)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return
        setDragActive(false)
      }}
      onDrop={(event) => {
        if (!event.dataTransfer?.types?.includes('Files')) return
        event.preventDefault()
        setDragActive(false)
        const files = Array.from(event.dataTransfer.files)
        if (files.length > 0) void addPastedFiles(files)
      }}
    >
      {/* 拖拽落区：整框高亮 + 一句「松开以添加为附件」。指针事件穿透，
          松开时由外层 onDrop 接管。 */}
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-brand bg-brand/10 text-sm font-medium text-brand">
          松开以添加为附件
        </div>
      )}
      {/* header 槽位（[DESIGN-ARCH-125] P-01）：空态卡片顶端的「工作空间选择行」。
          日常会话（bottom 形态）不传，即为无 header。
          **这里不画分隔线**（2026-10-26 人定）：输入区只保留一个框，框里零线条，
          header 与正文之间用留白隔开。 */}
      {header && <div className="mb-2">{header}</div>}
      {/* 提及弹出层 — 条目来自真实数据源；拉不到时显示空态行而不是静默关闭 */}
      {mentionType && (
        <div
          ref={mentionRef}
          className="mb-2 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden animate-slide-down"
        >
          <div className="px-3 py-2 border-b border-popover-border">
            <span className="text-xs font-semibold text-foreground-muted">{MENTION_META[mentionType]?.label}</span>
            <span className="text-xs text-foreground-muted ml-2">↑↓ 选择 · ↵ 确认 · Esc 关闭</span>
          </div>
          <div className="max-h-48 overflow-auto py-1">
            {filteredItems.length === 0 && (
              <div className="px-3 py-2.5 text-xs text-foreground-muted">
                {mentionQuery ? (
                  '没有匹配的条目：换个关键词，或清空搜索看全部。'
                ) : (
                  <>
                    <div>{mentionEmpty?.hint ?? '暂无可选条目。'}</div>
                    {mentionEmpty?.settingsPage && (
                      <button
                        onClick={() => {
                          setMentionType(null)
                          window.location.hash = `#/settings/${mentionEmpty.settingsPage}`
                        }}
                        className="mt-1.5 text-brand hover:underline"
                      >
                        去设置里管理{mentionEmpty.settingsLabel ?? '条目'} ›
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {filteredItems.map((item, index) => (
              <button
                key={item.id}
                onClick={() => applyMentionSelection(item)}
                className={`w-full text-left px-3 py-2.5 flex items-center gap-3 transition-colors ${
                  index === selectedIndex ? 'bg-selected' : 'hover:bg-surface-hover'
                }`}
              >
                {item.kind ? (
                  <Icon
                    name={ATTACHMENT_ICON[item.kind]}
                    size={16}
                    className={`shrink-0 ${attachmentTint(item.kind)}`}
                  />
                ) : item.icon ? (
                  <span className="text-base">{item.icon}</span>
                ) : null}
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-popover-foreground">{item.label}</div>
                  {item.description && (
                    <div className="text-xs text-foreground-muted mt-0.5 truncate">{item.description}</div>
                  )}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 附件预览 — 交给 AttachmentList：一枚 chip 一个附件，图标按**格式**取
          （pdf / word / 表格 / 演示 / 视频 / 音频 / 压缩包 / Markdown / 文本 /
          代码 / 图片 / 兜底），并带上文件大小。粘贴进来的附件与对话框选的附件
          同列同形 —— 用户不该分得出两者来历。 */}
      <AttachmentList
        attachments={attachments}
        onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
      />

      {/* 队列条：生成中回车/点发送不再静默丢弃，而是入队并在回复结束后自动发。
          给出一条可撤销的可见状态（清空），避免「我明明打了字却没了」。 */}
      {queued.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-brand/30 bg-brand/5 px-2.5 py-1.5 text-xs"
        >
          <Icon name="clock" size={12} className="shrink-0 text-brand" />
          <span className="text-foreground/80">队列 {queued.length} 条 · 回复结束后自动发送</span>
          <button
            type="button"
            onClick={() => setQueued([])}
            className="ml-auto text-brand hover:underline"
          >
            清空
          </button>
        </div>
      )}

      {/* 输入区 — **单框、无内线**（2026-10-26 人定，两轮）：
          输入区有且只有一个框（card 形态=卡片本身；bottom 形态=下面这层容器），
          框里没有分隔线 —— 正文与工具栏之间那条横线已删（此前是「框中框 + 一条线」，
          正文下方空出一块没用的地）。
          min-height 从 80px 收到 44px（一行文字的高度），随输入自动长高。

          焦点提示没跟着框一起丢：内框描边变白 → card 形态改为卡片描边（ring）
          变 --color-input-border-focused，bottom 形态仍是容器描边变白。
          relative 只给在途细条当包含块；这里不能加 overflow-hidden ——
          底部工具栏六个向上展开的面板（模型 / 模式 / 推理强度 / 上下文用量 /
          添加上下文 / 后台任务）全是它的后代，会被裁到容器上沿。 */}
      <div className={frameClass}>
        <div className="relative">
          {inFlight && (
            <>
              {/* 在途细条：贴在正文区上沿的一小段品牌色。框内不再有别的线，
                  这条只在请求在途时出现，是进度指示不是分隔线。
                  用 khy-indeterminate 的横向扫动而不是整条呼吸 —— 有方向感，
                  读起来是「仍在推进」而不是「卡住了」。 */}
              <div className="mb-1.5 h-0.5 overflow-hidden rounded-full bg-brand/15">
                <span className="block h-full w-1/3 rounded-full bg-brand/70 khy-indeterminate" />
              </div>
              <div className="pb-1 text-xs text-foreground-muted flex items-center gap-2">
                <Spinner size="sm" className="shrink-0 text-brand" />
                <span>
                  {turnPhaseLabel || `等待 ${APP_BRAND_NAME} 网关回复`} · 已等待 {elapsedSec}s
                  {/* 静默提示与 main 侧看门狗同阈值（首 token 120s）：让「一直转圈」
                      在用户眼里有明确的到期时间，而不是无限期。文案只报事实与到期行为，
                      不承诺具体原因（原因由到点后的错误卡给出）。字数收在一条之内 ——
                      原先连上「也可点停止立即中断」要占满整行，比正文还抢眼。 */}
                  {elapsedSec >= 30 ? '；120s 无响应将自动中止' : ''}
                  {elapsedSec >= 60 ? '，可点「停止」' : ''}
                </span>
              </div>
            </>
          )}
          <textarea
            ref={textareaRef}
            value={input}
            onChange={e => handleInput(e.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={inFlight ? '回复生成中：回车加入队列，结束后自动发送' : isCard ? placeholder : `向 ${APP_BRAND_NAME} 提问，使用 @ 添加上下文，使用 / 选择命令或能力`}
            className={`w-full bg-transparent text-foreground placeholder:text-foreground-muted resize-none focus:outline-none text-sm leading-relaxed pb-2 ${textPadClass}`}
            style={{ minHeight: '44px', maxHeight: '240px' }}
            rows={1}
          />

          {/* 操作提示从占位符里移出：占位符只留按时段的对话式引导，
              「@ 添加上下文 / / 选择命令」作为 11px 次要文字放在输入框下方，
              空输入时显示，开始输入后隐藏（card 形态专属，底部输入条不重复）。 */}
          {isCard && !inFlight && input.length === 0 && (
            <div className="pb-1 text-[11px] text-foreground-muted">@ 添加上下文 · / 选择命令</div>
          )}

          {/* 底部工具栏 — 左：添加上下文（ZCode G0 四项菜单）；右：ZCode E5b
              整簇（上下文用量 / 后台任务 / 模式 / 推理强度 / 模型 / 停止 / 发送）。
              **这里不画分隔线**（2026-10-26 人定）：框内零线条，工具栏与正文靠
              留白隔开。
              右侧拆成两个子簇，分层**不靠色阶**（P1-3 修正轮，2026-11-23）：
                · 状态簇（字数 / 上下文用量 / 后台任务）是读数 —— 只反映当前状态、
                  不改变任何设置。读数是**信息性文字**（「上下文已用 X / 总量 Y」
                  「Bash N 个」），按 globals.css 自己的文字阶梯（信息性文字门槛
                  4.5:1；装饰级 subtle 的 3:1 只给纯图形 / 纯标点，占位符都按 muted
                  不给豁免 —— 见 theme/globals.css 的文字阶梯注释与
                  works/ui-beautify/specs/text-contrast-spec.md §1）走
                  --color-foreground-muted。上一轮曾把读数降到 foreground-subtle，
                  用 check-contrast.mjs 同一套公式实测：input 底 暗 4.03 / 浅 3.63、
                  card 底 暗 3.67 / 浅 4.03，全部低于 4.5:1，故改回 muted
                  （同些底色实算 5.92~6.63:1，全部达标）。读数带 tabular-nums 防
                  数字刷新跳动、不带 chevron；其中上下文用量 / 后台任务本身可点开
                  弹窗，保留 hover 提亮的可点 affordance，常态仍按读数渲染。
                · 动作簇（模式 / 强度 / 模型 / 停止 / 发送）是可点控件 —— 同样用
                  --color-foreground-muted（信息性文字同档，4.5:1），带 chevron
                  揭示下拉属性。两簇的区分**不靠对比度**，靠：簇间距 gap-3 vs
                  簇内 gap-1、读数 tabular-nums、读数无 chevron（可点读数的可点性
                  由 hover 提亮揭示）。
              簇间 gap-3（12px）、簇内 gap-1，动作簇 shrink-0 —— 窄窗换行时状态
              簇整体让位到上一行，发送按钮不会被拆散混排。各项 whitespace-nowrap，
              窄窗口下换行而不是把发送按钮挤出卡片（此前无 nowrap 导致提示文字
              竖排、发送被裁切）。 */}
          <div className={`flex items-center justify-between gap-2 ${barPadClass}`}>
            <div className={`flex items-center gap-0.5 shrink-0 ${leftGroupClass}`}>
            <AddContextButton
              onAttach={handleAttach}
              onInsertTrigger={handleInsertTrigger}
            />
          </div>

            <div className="flex items-center gap-3 flex-wrap justify-end min-w-0">
              {/* 状态簇 — 读数：信息性文字，与动作簇同用 foreground-muted（4.5:1 档；
                  判据与实测见上方工具栏注释）。层次靠间距 / tabular-nums / 无
                  chevron，不靠降对比度。 */}
              <div className="flex items-center gap-1 min-w-0">
                {/* 字数最先让位：窗口 <900px 时隐藏（最小窗宽 800，见 desktopUiContract） */}
                {input.length > 0 && (
                  <span className="hidden min-[900px]:inline text-xs text-foreground-muted tabular-nums">{input.length} 字</span>
                )}
                {/* P3-6: 上下文已用/总量 按钮 — 对齐 ZCode 实测 a57
                    「上下文已用 X / 总量 Y」+ G0d 用量弹窗（点开看容量与占比） */}
                {ctxTotal > 0 && (
                  <ContextUsageButton
                    used={ctxUsed}
                    total={ctxTotal}
                    error={ctxError}
                    maxKnown={ctxMaxKnown}
                    limit={ctxLimit}
                    onLimitChange={setCtxLimit}
                  />
                )}
                {/* P3-6①: 运行中后台任务计数按钮（i18n chat.composer.backgroundWorks；
                    count=0 时隐藏，与 ZCode 空态行为一致） */}
                <BackgroundTasksButton />
              </div>

              {/* 动作簇 — 可点控件：foreground-muted，整体不换行、不压缩。 */}
              <div className="flex items-center gap-1 shrink-0">
                {/* 模式选择器（ZCode G0b「切换模式」combobox，四项 mode.description.*） */}
                {onModeChange && <ModeSelector mode={agentMode} onModeChange={onModeChange} />}
                {/* P3-8: 推理强度 选择器（对齐 ZCode a259 combobox 高） */}
                {onThoughtLevelChange && (
                  <ThoughtLevelButton level={thoughtLevel} onChange={onThoughtLevelChange} />
                )}
                {/* P3-7: 模型选择器 — 接后端 providerPresets 真源（useModelCatalog），
                    对齐 ZCode「选择模型」combobox；无 onChange 时退化为只读 chip */}
                {onModelChange ? (
                  <ModelSelector
                    current={modelId ?? ''}
                    currentLabel={modelName}
                    error={catalog.error}
                    onChange={onModelChange}
                    options={catalogOptions}
                  />
                ) : modelName ? (
                  <button
                    className="inline-flex items-center h-7 px-2 rounded-md text-xs text-foreground-muted transition-colors gap-1 whitespace-nowrap"
                    title={selectedModelView?.title || `当前模型 ${modelName}（只读）`}
                    disabled
                  >
                    <span>{modelName}</span>
                  </button>
                ) : null}
                {/* 阶段 2：轻量档（flash/弱）橙色提示（底部状态区）。 */}
                {selectedModelView?.light ? (
                  <span
                    className="text-[10px] text-orange-500 whitespace-nowrap"
                    title={selectedModelView.title}
                    data-testid="composer-light-model-hint"
                  >
                    {LIGHT_MODEL_HINT}
                  </span>
                ) : null}
                {selectedModelView && !selectedModelView.available ? (
                  <span
                    className="text-[10px] text-orange-500 whitespace-nowrap"
                    title={selectedModelView.title}
                  >
                    模型不可用
                  </span>
                ) : null}
                {/* 语音输入（dsh-go 方案阶段 4）：浏览器 SpeechRecognition（zh-CN），
                    转写文本进既有输入管线（handleSend/queued 插话机制复用）。Electron
                    内 Chromium 支持 webkitSpeechRecognition；不可用时按钮隐藏不显示假入口。 */}
                <VoiceInputButton
                  onTranscript={(text) => setInput((current) => (current ? `${current} ${text}` : text))}
                />
                {inFlight && (
                  <button
                    onClick={() => {
                      const api = (window as unknown as { __KHYOS__?: { aiAbort?: () => Promise<{ ok: boolean; aborted?: number }> } }).__KHYOS__
                      void api?.aiAbort?.()
                    }}
                    className="inline-flex items-center h-7 px-2.5 rounded-md border border-border text-xs text-foreground/70 hover:text-foreground hover:bg-surface-hover transition-colors gap-1.5 whitespace-nowrap"
                    title="停止等待回复"
                  >
                    <Icon name="stop" size={11} className="shrink-0" />
                    <span>停止</span>
                  </button>
                )}
                <button
                  onClick={() => handleSend()}
                  disabled={sendDisabled}
                  aria-disabled={sendDisabled}
                  className="khy-composer-send bg-primary text-primary-foreground px-4 py-2 rounded-lg text-sm font-medium hover:bg-primary-hover active:bg-primary-active disabled:bg-primary-disabled-bg disabled:text-primary-disabled-fg disabled:hover:bg-primary-disabled-bg disabled:cursor-not-allowed transition-colors flex items-center gap-2 shrink-0 whitespace-nowrap"
                >
                  <span>{inFlight && (input.trim() || attachments.length > 0) ? (attachments.length > 0 ? '加入队列' : '插话') : '发送'}</span>
                  <Icon name="send" size={14} className="shrink-0" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
