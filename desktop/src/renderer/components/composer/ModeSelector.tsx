// khy-canary: Khy-20261102-282-PAQZ668H
import { useState, useEffect, useRef } from 'react'
import { Icon } from '../ui/Icon'
import { useAppDispatch } from '../../state/store'
import { addToast } from '../../state/toastSlice'
import { isAgentModeElevation } from '../../state/permissionSlice'

// 模式选择器 — 对齐 ZCode Composer 工具行的「切换模式」combobox
// （ZC-ALIGN-002 G0b 实测 + 092 §7.3）。真源四项取自 i18n
// `mode.label.glm.*`：「变更前确认 / 自动编辑 / 计划模式 / 完全访问」，
// 每项带 `mode.description.glm.*` 一句话说明。当前选中态由 App 层持久化到
// settings.desktopAgentMode。
//
// P3-9①（第十六轮）：默认项对齐 ZCode 实测「完全访问」
// （i18n `mode.label.glm.yolo`，ZCode s-2 a56 combobox 实测值
// 「切换模式 = 完全访问」）。此前刻意取保守「变更前确认」，导致首屏
// 与 ZCode 的可见文案不一致（P1 失真）；用户显式切换后仍会经
// settings.desktopAgentMode 持久化覆盖默认值，行为不变。
export const AGENT_MODES: { id: string; label: string; description: string }[] = [
  { id: 'confirm', label: '变更前确认', description: '改文件前先问我。' },
  { id: 'autoEdit', label: '自动编辑', description: '自动编辑文件。' },
  { id: 'plan', label: '计划模式', description: '编辑前先出计划。' },
  { id: 'fullAccess', label: '完全访问', description: '任务内仓库修改与常见命令高自动化；删除、越界、安装、外发、提交、推送仍确认' },
]

// 每一档切换后的真实后果（P1-4 确认弹层与 toast 的影响说明真源）——
// 必须说清这一档下 agent 不再做什么，不许含糊。
const AGENT_MODE_IMPACT: Record<string, string> = {
  confirm: '每次修改文件前都会先征求你的同意，不会自动写入磁盘。',
  plan: '先给出整体计划，你批准后才会按计划执行修改。',
  autoEdit: '文件修改不再逐次征求同意，将直接写入磁盘。',
  fullAccess: '任务内仓库修改与常见命令高自动化；删除、越界、安装、外发、提交、推送仍确认。',
}

// 对齐 ZCode 实测默认「完全访问」（i18n mode.label.glm.yolo，P3-9①）。
export const DEFAULT_AGENT_MODE = 'fullAccess'

function modeLabel(id: string): string {
  return AGENT_MODES.find((m) => m.id === id)?.label ?? id
}

// P1-4：权限提升确认弹层。复用仓库既有浮层形态与语义令牌（与
// CheckpointRewindDialog 同款：fixed inset-0 遮罩 + bg-popover 卡片 +
// warning 语义色），不新造视觉体系。Esc / 点遮罩 / 「取消」都按取消处理。
function AgentModeConfirmOverlay({ target, current, onConfirm, onCancel }: {
  target: string
  current: string
  onConfirm: () => void
  onCancel: () => void
}) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onCancel])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={onCancel} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`确认切换到${modeLabel(target)}`}
        className="relative w-full max-w-md bg-popover border border-popover-border rounded-2xl shadow-2xl overflow-hidden animate-slide-down"
      >
        <div className="px-6 py-4 border-b border-popover-border">
          <h3 className="text-lg font-semibold text-popover-foreground">切换到「{modeLabel(target)}」？</h3>
          <p className="text-sm text-foreground-muted mt-1">
            当前为「{modeLabel(current)}」，提升权限前请确认以下影响
          </p>
        </div>
        <div className="px-6 py-4 space-y-3">
          <div className="p-3 bg-warning/10 rounded-xl border border-warning/20">
            <div className="flex items-center gap-2 mb-1">
              <Icon name="warning" size={14} className="shrink-0 text-warning-text" />
              <span className="text-sm font-medium text-warning-text">切换后的变化</span>
            </div>
            <div className="text-xs text-foreground-muted">{AGENT_MODE_IMPACT[target]}</div>
          </div>
          <p className="text-xs text-foreground-muted">切换到更保守的档位不需要确认，可随时切回。</p>
        </div>
        <div className="px-6 py-4 border-t border-popover-border flex items-center justify-end gap-3">
          <button
            onClick={onCancel}
            className="px-4 py-2 text-sm text-foreground-muted hover:text-foreground rounded-lg hover:bg-surface-hover transition-colors"
          >
            取消
          </button>
          <button
            onClick={onConfirm}
            className="px-4 py-2 bg-warning text-warning-foreground rounded-lg text-sm font-medium hover:opacity-90 transition-opacity"
          >
            确认切换
          </button>
        </div>
      </div>
    </div>
  )
}

interface ModeSelectorProps {
  mode: string
  onModeChange: (mode: string) => void
}

export function ModeSelector({ mode, onModeChange }: ModeSelectorProps) {
  const [open, setOpen] = useState(false)
  // P1-4：待确认的提升目标；null 表示没有待决提升。
  const [pending, setPending] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const dispatch = useAppDispatch()
  const current = AGENT_MODES.find((m) => m.id === mode) ?? AGENT_MODES[0]

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // P1-4：任何切换都先过 requestModeChange 这道闸 —— 提升（更少逐步
  // 确认）弹确认、确认后才调 onModeChange（App 层随之落盘
  // settings.desktopAgentMode）；降级与同级直接生效。
  const commitModeChange = (next: string) => {
    setPending(null)
    onModeChange(next)
    dispatch(addToast({
      type: 'success',
      title: `已切换到「${modeLabel(next)}」`,
      description: AGENT_MODE_IMPACT[next],
    }))
  }

  const requestModeChange = (next: string) => {
    if (next === mode) return
    if (isAgentModeElevation(mode, next)) {
      setOpen(false)
      setPending(next)
      return
    }
    commitModeChange(next)
  }

  const cancelModeConfirm = () => {
    const target = pending
    setPending(null)
    if (!target) return
    dispatch(addToast({
      type: 'warning',
      title: `已取消切换到「${modeLabel(target)}」`,
      description: `权限模式保持不变，仍为「${modeLabel(mode)}」。`,
    }))
  }

  // Shift+Tab 循环切换模式（ZCode 模式快捷键）——与菜单点击同走确认闸；
  // 弹层打开时忽略循环，把决定权交给弹层。onModeChange 在 App 层是
  // useCallback 稳定引用，这里只依赖 mode / pending。
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.key !== 'Tab') return
      if (pending) return
      e.preventDefault()
      const idx = AGENT_MODES.findIndex((m) => m.id === mode)
      requestModeChange(AGENT_MODES[(idx + 1) % AGENT_MODES.length].id)
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [mode, pending])

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center h-7 px-2 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors gap-1 whitespace-nowrap"
        title={`切换模式（当前：${current.label}，Shift+Tab 循环切换）`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span>{current.label}</span>
        <Icon name="chevron-down" size={12} className="shrink-0 opacity-70" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full mb-2 right-0 w-60 bg-popover border border-popover-border rounded-lg shadow-xl overflow-hidden z-50"
        >
          <div className="px-3 py-2 text-xs font-semibold text-foreground-muted border-b border-popover-border">
            切换模式
          </div>
          {AGENT_MODES.map((m) => {
            // 会被判为提升的档位在菜单里就标出「需确认」，不与只读读数等权。
            const elevated = isAgentModeElevation(mode, m.id)
            return (
              <button
                key={m.id}
                role="menuitemradio"
                aria-checked={mode === m.id}
                onClick={() => { setOpen(false); requestModeChange(m.id) }}
                className={`w-full text-left px-3 py-2 transition-colors ${
                  mode === m.id ? 'bg-selected' : 'hover:bg-surface-hover'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-sm font-medium text-popover-foreground">{m.label}</span>
                  {elevated && <span className="text-xs font-normal text-warning-text">需确认</span>}
                  {mode === m.id && <Icon name="check" size={14} className="ml-auto text-brand" />}
                </div>
                <div className="text-xs text-foreground-muted mt-0.5">{m.description}</div>
              </button>
            )
          })}
        </div>
      )}
      {pending && (
        <AgentModeConfirmOverlay
          target={pending}
          current={mode}
          onConfirm={() => commitModeChange(pending)}
          onCancel={cancelModeConfirm}
        />
      )}
    </div>
  )
}
