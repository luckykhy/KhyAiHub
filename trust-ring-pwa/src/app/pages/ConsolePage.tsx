import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ChevronDown,
  ChevronUp,
  MessageCircle,
  Play,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'

import { evaluateMath } from '@/app/khy-os/calc'
import { CONNECTORS } from '@/app/connectors/catalog'
import { khyHostStatusLabel } from '@/app/trust-ring/khyHost'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { cn } from '@/shared/lib/cn'
import { formatDateTime } from '@/shared/lib/format'
import { storage } from '@/shared/lib/storage'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'

interface ConsoleEntry {
  id: string
  command: string
  ok: boolean
  output: string
  at: number
}

const HISTORY_KEY = 'khy-os.console.history.v1'

const TOOLS: Array<{ tool: string; desc: string; sample: string }> = [
  { tool: 'help', desc: '列出可用工具与示例', sample: '{"tool":"help"}' },
  { tool: 'devices', desc: '查看信任环里的在线设备', sample: '{"tool":"devices"}' },
  { tool: 'apps', desc: '查看本机已识别的应用清单', sample: '{"tool":"apps"}' },
  { tool: 'host', desc: '查看 Khy-OS 主机探测状态', sample: '{"tool":"host"}' },
  { tool: 'connectors', desc: '查看按需连接器与连接方式', sample: '{"tool":"connectors"}' },
  { tool: 'calc', desc: '计算四则运算表达式', sample: '{"tool":"calc","args":{"expression":"358*27"}}' },
  { tool: 'time', desc: '显示当前本机时间', sample: '{"tool":"time"}' },
  { tool: 'open', desc: '打开一个应用内页面', sample: '{"tool":"open","args":{"page":"/device"}}' },
  { tool: 'ring', desc: '进入信任环', sample: '{"tool":"ring"}' },
  { tool: 'clear', desc: '清空控制台记录', sample: '{"tool":"clear"}' },
]

function entryId(): string {
  return `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

export function ConsolePage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [entries, setEntries] = useState<ConsoleEntry[]>(() => storage.get<ConsoleEntry[]>(HISTORY_KEY, []))
  const [input, setInput] = useState('')
  const [panelOpen, setPanelOpen] = useState(true)
  const [clearOpen, setClearOpen] = useState(false)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)

  useEffect(() => {
    storage.set(HISTORY_KEY, entries.slice(-40))
  }, [entries])

  const commandHistory = useMemo(() => entries.map((entry) => entry.command), [entries])

  const pushEntry = (command: string, ok: boolean, output: string) => {
    setEntries((current) => [...current, { id: entryId(), command, ok, output, at: Date.now() }].slice(-40))
  }

  const execute = async (raw?: string) => {
    const command = (raw ?? input).trim()
    if (!command) return
    setInput('')
    setHistoryIndex(null)

    let payload: { tool?: unknown; args?: unknown }
    try {
      const parsed = JSON.parse(command) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object')
      payload = parsed as { tool?: unknown; args?: unknown }
    } catch {
      pushEntry(command, false, '命令不是合法的 JSON。示例：{"tool":"help"}')
      return
    }

    const tool = typeof payload.tool === 'string' ? payload.tool.trim() : ''
    const args =
      payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)
        ? (payload.args as Record<string, unknown>)
        : {}
    if (!tool) {
      pushEntry(command, false, '缺少 tool 字段。示例：{"tool":"help"}')
      return
    }

    if (tool === 'clear') {
      setEntries([])
      return
    }

    if (tool === 'help') {
      const lines = TOOLS.map((item) => `${item.tool.padEnd(11)}${item.desc}\n  ${item.sample}`)
      pushEntry(command, true, `可用工具：\n${lines.join('\n')}`)
      return
    }

    if (tool === 'time') {
      pushEntry(command, true, new Date().toLocaleString('zh-CN', { hour12: false }))
      return
    }

    if (tool === 'echo') {
      pushEntry(command, true, String(args.text ?? ''))
      return
    }

    if (tool === 'calc') {
      const expression = String(args.expression ?? '')
      const result = evaluateMath(expression)
      if (result === null) pushEntry(command, false, '表达式无效，仅支持数字与 + - * / ( ) 四则运算。')
      else pushEntry(command, true, `${expression} = ${result}`)
      return
    }

    if (tool === 'open') {
      const allowed = ['/chat', '/files', '/console', '/abilities', '/abilities/connectors', '/device', '/settings', '/trust-ring']
      const page = String(args.page ?? '')
      if (!allowed.includes(page)) {
        pushEntry(command, false, `page 只能是：${allowed.join('、')}`)
        return
      }
      navigate(page)
      pushEntry(command, true, `已打开 ${page}`)
      return
    }

    if (tool === 'ring') {
      navigate('/trust-ring')
      pushEntry(command, true, '正在进入信任环。')
      return
    }

    if (tool === 'devices') {
      const lines = [
        tr.selfDevice ? `本机  ${tr.selfDevice.name} · ${tr.selfDevice.type}${tr.selfDevice.os ? ` · ${tr.selfDevice.os}` : ''}` : '本机信息尚未就绪',
        ...tr.peers.map(
          (peer) => `${peer.online ? '在线' : '离线'}  ${peer.name} · ${peer.transport} · ${peer.type}`,
        ),
      ]
      pushEntry(command, true, lines.join('\n'))
      return
    }

    if (tool === 'apps') {
      if (tr.localApps.length === 0) {
        pushEntry(command, true, '本机应用清单为空。可以到「设置 → 本机应用」识别或手动添加。')
      } else {
        pushEntry(command, true, tr.localApps.map((app) => `${app.name} · ${app.packageName}`).join('\n'))
      }
      return
    }

    if (tool === 'host') {
      pushEntry(
        command,
        true,
        `Khy-OS 主机：${khyHostStatusLabel(tr.khyHostInfo.status)}\n${tr.khyHostInfo.detail || '请到设置 → KhyAiHub 主机配置地址'}`,
      )
      return
    }

    if (tool === 'connectors') {
      pushEntry(
        command,
        true,
        CONNECTORS.map((item) => `${item.ready ? '可用' : '未连接'}  ${item.name} · ${item.accessLabel} · ${item.statusLabel}`).join('\n'),
      )
      return
    }

    pushEntry(command, false, `当前运行环境没有名为「${tool}」的工具。输入 {"tool":"help"} 查看可用工具。`)
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'ArrowUp' && commandHistory.length > 0) {
      event.preventDefault()
      const nextIndex = historyIndex === null ? commandHistory.length - 1 : Math.max(0, historyIndex - 1)
      setHistoryIndex(nextIndex)
      setInput(commandHistory[nextIndex] ?? '')
      return
    }
    if (event.key === 'ArrowDown' && historyIndex !== null) {
      event.preventDefault()
      if (historyIndex >= commandHistory.length - 1) {
        setHistoryIndex(null)
        setInput('')
      } else {
        const nextIndex = historyIndex + 1
        setHistoryIndex(nextIndex)
        setInput(commandHistory[nextIndex] ?? '')
      }
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void execute()
    }
  }

  const openAiPanel = () => {
    const last = entries[entries.length - 1]
    const context = last
      ? `请分析这条控制台记录：\n> ${last.command}\n${last.output}`
      : input.trim()
        ? `请把这条命令转换成可执行的 Khy 任务：\n${input.trim()}`
        : '请说明控制台能做什么，并给出一个 JSON 命令示例。'
    navigate(`/chat?draft=${encodeURIComponent(context)}`)
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/85 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-warning text-primary-foreground shadow-md">
            <Terminal className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-semibold text-foreground">控制台</h1>
            <p className="truncate text-caption text-muted-foreground">khy-os 本地命令与工具</p>
          </div>
          <button
            type="button"
            aria-label="AI 面板"
            onClick={openAiPanel}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Sparkles className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="清空历史"
            disabled={entries.length === 0}
            onClick={() => setClearOpen(true)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground disabled:opacity-30 active:bg-accent"
          >
            <Trash2 className="size-5" aria-hidden />
          </button>
        </div>

        <div className="mt-2 flex items-center gap-1 rounded-full border border-border bg-surface-muted p-1" role="tablist" aria-label="控制台模式">
          <span className="flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-full bg-gradient-to-r from-primary to-warning text-caption font-medium text-primary-foreground">
            <Terminal className="size-3.5" aria-hidden />
            命令
          </span>
          <button
            type="button"
            role="tab"
            aria-selected={false}
            onClick={() => navigate('/chat')}
            className="flex min-h-8 flex-1 items-center justify-center gap-1.5 rounded-full text-caption text-muted-foreground active:bg-accent"
          >
            <MessageCircle className="size-3.5" aria-hidden />
            对话
          </button>
        </div>
      </header>

      <div className="flex-1 space-y-3 px-4 py-4">
        {entries.length === 0 ? (
          <section className="rounded-lg border border-border bg-surface p-4">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Wrench className="size-5" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-foreground">命令工作台</p>
                <p className="mt-1 text-caption text-muted-foreground">
                  输入一条 JSON 命令，本地解析、校验、执行并显示结果。支持设备、应用、主机、连接器与计算等工具。
                </p>
              </div>
            </div>
            <div className="mt-3 rounded-md border border-border bg-surface-muted p-3 font-mono text-caption text-primary">
              {'{"tool":"help"}'}
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setPanelOpen((value) => !value)}>
                <Wrench className="size-4" aria-hidden />
                工具面板
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setInput('{"tool":"help"}')
                  inputRef.current?.focus()
                }}
              >
                填入 help
              </Button>
              <Button variant="ghost" onClick={openAiPanel}>
                <Sparkles className="size-4" aria-hidden />
                问 AI
              </Button>
            </div>
          </section>
        ) : (
          <div className="space-y-3">
            {entries.map((entry) => (
              <article key={entry.id} className="rounded-lg border border-border bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-caption text-foreground">{entry.command}</code>
                  <Badge tone={entry.ok ? 'success' : 'danger'}>{entry.ok ? '成功' : '失败'}</Badge>
                </div>
                <pre
                  className={cn(
                    'mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md p-2.5 font-mono text-caption',
                    entry.ok ? 'bg-surface-muted text-foreground' : 'bg-danger/10 text-danger',
                  )}
                >
                  {entry.output}
                </pre>
                <p className="mt-1.5 text-right text-caption text-muted-foreground">
                  {formatDateTime(new Date(entry.at).toISOString())}
                </p>
              </article>
            ))}
          </div>
        )}

        {panelOpen && (
          <section className="rounded-lg border border-border bg-surface">
            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
              <div>
                <p className="text-body font-medium text-foreground">工具面板</p>
                <p className="text-caption text-muted-foreground">点工具把示例命令填入输入框</p>
              </div>
              <button
                type="button"
                aria-label={panelOpen ? '收起工具面板' : '展开工具面板'}
                onClick={() => setPanelOpen(false)}
                className="flex size-9 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
              >
                <ChevronUp className="size-4" aria-hidden />
              </button>
            </div>
            <div className="divide-y divide-border">
              {TOOLS.map((item) => (
                <button
                  key={item.tool}
                  type="button"
                  className="flex min-h-tap w-full items-center gap-3 px-3 py-2.5 text-left active:bg-accent"
                  onClick={() => {
                    setInput(item.sample)
                    inputRef.current?.focus()
                  }}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block font-mono text-caption text-primary">{item.tool}</span>
                    <span className="mt-0.5 block text-caption text-muted-foreground">{item.desc}</span>
                  </span>
                  <span className="shrink-0 rounded-full border border-border px-2.5 py-1 text-caption text-muted-foreground">
                    填入
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>

      <div className="sticky bottom-0 z-20 border-t border-border bg-surface/85 px-3 pb-2 pt-2 backdrop-blur">
        {!panelOpen && (
          <button
            type="button"
            onClick={() => setPanelOpen(true)}
            className="mb-2 flex min-h-8 w-full items-center justify-center gap-1.5 rounded-full border border-border bg-surface text-caption text-muted-foreground active:bg-accent"
          >
            <ChevronDown className="size-3.5" aria-hidden />
            展开工具面板
          </button>
        )}
        <div className="flex items-end gap-2 rounded-lg border border-border bg-surface-muted p-2">
          <textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder='输入 JSON 命令，例如 {"tool":"help"}'
            className="min-h-tap min-w-0 flex-1 resize-none rounded-md border border-input bg-surface px-3 py-2.5 font-mono text-caption text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
          />
          <button
            type="button"
            aria-label="执行命令"
            disabled={!input.trim()}
            onClick={() => void execute()}
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-warning text-primary-foreground shadow-md disabled:opacity-40"
          >
            <Play className="size-5" aria-hidden />
          </button>
        </div>
        <p className="mt-1.5 text-caption text-muted-foreground">回车执行 · 上下键翻阅历史 · Shift+回车换行</p>
      </div>

      <Dialog
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="清空历史记录"
        description="会清空控制台里的命令记录；聊天对话与信任环记录会保留。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setClearOpen(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setEntries([])
                setClearOpen(false)
              }}
            >
              清空
            </Button>
          </>
        }
      />
    </div>
  )
}
