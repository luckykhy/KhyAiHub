import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  ChevronDown,
  ChevronUp,
  Code,
  Download,
  Info,
  KeyRound,
  List as ListIcon,
  MessageCircle,
  Play,
  Send,
  Sparkles,
  Star,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'

import { evaluateMath } from '@/app/khy-os/calc'
import { chatCompletion, loadModelConfig, modelConfigReady } from '@/app/khy-os/modelConfig'
import { KhyBrandTile } from '@/app/components/brand/KhyBrandMark'
import { CONNECTORS } from '@/app/connectors/catalog'
import { khyHostStatusLabel } from '@/app/trust-ring/khyHost'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { cn } from '@/shared/lib/cn'
import { formatDateTime } from '@/shared/lib/format'
import { storage } from '@/shared/lib/storage'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { useToast } from '@/shared/ui/Toast'

type EntryKind = 'ok' | 'invalid' | 'unavailable' | 'error'
type BadgeTone = 'success' | 'warning' | 'danger' | 'neutral'

interface ConsoleEntry {
  id: string
  command: string
  ok: boolean
  output: string
  at: number
  kind?: EntryKind
}

interface ConsoleFavorite {
  id: string
  label: string
  json: string
}

interface AiRecord {
  question: string
  answer: string
  at: number
}

interface AiSuggestion {
  title: string
  reason: string
  sample: string
}

const HISTORY_KEY = 'khy-os.console.history.v1'
const FAVORITES_KEY = 'khy-os.console.favorites.v1'
const AI_RECORD_KEY = 'khy-os.console.ai.v1'
const COMMAND_HINT = '{"tool":"ls","args":{"path":"/sdcard"}}'
const AI_HINT = '问 AI，或点「诊断当前视野」'

const TOOL_GROUPS: Array<{ title: string; tools: string[] }> = [
  { title: '基础', tools: ['help', 'time', 'echo', 'clear'] },
  { title: '设备', tools: ['devices', 'apps', 'host'] },
  { title: '连接器', tools: ['connectors'] },
  { title: '计算', tools: ['calc'] },
  { title: '导航', tools: ['open', 'ring'] },
]

const TOOLS: Array<{ tool: string; desc: string; sample: string }> = [
  { tool: 'help', desc: '列出可用工具与示例', sample: '{"tool":"help"}' },
  { tool: 'time', desc: '显示当前本机时间', sample: '{"tool":"time"}' },
  { tool: 'echo', desc: '原样输出文本参数', sample: '{"tool":"echo","args":{"text":"hello"}}' },
  { tool: 'clear', desc: '清空控制台记录', sample: '{"tool":"clear"}' },
  { tool: 'devices', desc: '查看信任环里的在线设备', sample: '{"tool":"devices"}' },
  { tool: 'apps', desc: '查看本机已识别的应用清单', sample: '{"tool":"apps"}' },
  { tool: 'host', desc: '查看 Khy-OS 主机探测状态', sample: '{"tool":"host"}' },
  { tool: 'connectors', desc: '查看按需连接器与连接方式', sample: '{"tool":"connectors"}' },
  { tool: 'calc', desc: '计算四则运算表达式', sample: '{"tool":"calc","args":{"expression":"358*27"}}' },
  { tool: 'open', desc: '打开一个应用内页面', sample: '{"tool":"open","args":{"page":"/device"}}' },
  { tool: 'ring', desc: '进入信任环', sample: '{"tool":"ring"}' },
]

function entryId(): string {
  return `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function toolOf(command: string): string {
  try {
    const parsed = JSON.parse(command) as { tool?: unknown }
    return typeof parsed.tool === 'string' ? parsed.tool.trim() : ''
  } catch {
    return ''
  }
}

function statusOf(entry: ConsoleEntry): { label: string; tone: BadgeTone; remedy: string } {
  const kind = entry.kind ?? (entry.ok ? 'ok' : 'error')
  if (kind === 'invalid') {
    return { label: '参数不合法', tone: 'danger', remedy: '修改命令后重试；输入 {"tool":"help"} 查看示例。' }
  }
  if (kind === 'unavailable') {
    return { label: '工具不可用', tone: 'warning', remedy: '确认工具名或授权状态；输入 {"tool":"help"} 查看可用工具。' }
  }
  if (kind === 'error') {
    return { label: '执行失败', tone: 'danger', remedy: '查看错误详情后重试，或导出历史排查。' }
  }
  return { label: '成功', tone: 'success', remedy: '' }
}

export function ConsolePage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const [entries, setEntries] = useState<ConsoleEntry[]>(() => storage.get<ConsoleEntry[]>(HISTORY_KEY, []))
  const [favorites, setFavorites] = useState<ConsoleFavorite[]>(() => storage.get<ConsoleFavorite[]>(FAVORITES_KEY, []))
  const [aiRecords, setAiRecords] = useState<AiRecord[]>(() => storage.get<AiRecord[]>(AI_RECORD_KEY, []))
  const [input, setInput] = useState('')
  const [panelOpen, setPanelOpen] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)
  const [historyIndex, setHistoryIndex] = useState<number | null>(null)
  const [rawView, setRawView] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [aiMode, setAiMode] = useState(false)
  const [aiBusy, setAiBusy] = useState(false)
  const [aiError, setAiError] = useState('')
  const [aiAnswer, setAiAnswer] = useState('')
  const [aiSuggestions, setAiSuggestions] = useState<AiSuggestion[]>([])

  useEffect(() => {
    storage.set(HISTORY_KEY, entries.slice(-40))
  }, [entries])

  useEffect(() => {
    storage.set(FAVORITES_KEY, favorites.slice(-12))
  }, [favorites])

  useEffect(() => {
    storage.set(AI_RECORD_KEY, aiRecords.slice(0, 10))
  }, [aiRecords])

  const commandHistory = useMemo(() => entries.map((entry) => entry.command), [entries])

  const toolsByGroup = useMemo(
    () =>
      TOOL_GROUPS.map((group) => ({
        title: group.title,
        tools: group.tools
          .map((name) => TOOLS.find((item) => item.tool === name))
          .filter((item): item is { tool: string; desc: string; sample: string } => Boolean(item)),
      })).filter((group) => group.tools.length > 0),
    [],
  )

  const pushEntry = (command: string, ok: boolean, output: string, kind: EntryKind) => {
    setEntries((current) => [...current, { id: entryId(), command, ok, output, at: Date.now(), kind }].slice(-40))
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
      pushEntry(command, false, '命令不是合法的 JSON。示例：{"tool":"help"}', 'invalid')
      return
    }

    const tool = typeof payload.tool === 'string' ? payload.tool.trim() : ''
    const args =
      payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)
        ? (payload.args as Record<string, unknown>)
        : {}
    if (!tool) {
      pushEntry(command, false, '缺少 tool 字段。示例：{"tool":"help"}', 'invalid')
      return
    }

    if (tool === 'clear') {
      setEntries([])
      return
    }

    if (tool === 'help') {
      const lines = TOOLS.map((item) => `${item.tool.padEnd(11)}${item.desc}\n  ${item.sample}`)
      pushEntry(command, true, `可用工具：\n${lines.join('\n')}`, 'ok')
      return
    }

    if (tool === 'time') {
      pushEntry(command, true, new Date().toLocaleString('zh-CN', { hour12: false }), 'ok')
      return
    }

    if (tool === 'echo') {
      pushEntry(command, true, String(args.text ?? ''), 'ok')
      return
    }

    if (tool === 'calc') {
      const expression = String(args.expression ?? '')
      const result = evaluateMath(expression)
      if (result === null) pushEntry(command, false, '表达式无效，仅支持数字与 + - * / ( ) 四则运算。', 'invalid')
      else pushEntry(command, true, `${expression} = ${result}`, 'ok')
      return
    }

    if (tool === 'open') {
      const allowed = ['/chat', '/files', '/console', '/abilities', '/abilities/connectors', '/device', '/settings', '/trust-ring']
      const page = String(args.page ?? '')
      if (!allowed.includes(page)) {
        pushEntry(command, false, `page 只能是：${allowed.join('、')}`, 'invalid')
        return
      }
      navigate(page)
      pushEntry(command, true, `已打开 ${page}`, 'ok')
      return
    }

    if (tool === 'ring') {
      navigate('/trust-ring')
      pushEntry(command, true, '正在进入信任环。', 'ok')
      return
    }

    if (tool === 'devices') {
      const lines = [
        tr.selfDevice ? `本机  ${tr.selfDevice.name} · ${tr.selfDevice.type}${tr.selfDevice.os ? ` · ${tr.selfDevice.os}` : ''}` : '本机信息尚未就绪',
        ...tr.peers.map((peer) => `${peer.online ? '在线' : '离线'}  ${peer.name} · ${peer.transport} · ${peer.type}`),
      ]
      pushEntry(command, true, lines.join('\n'), 'ok')
      return
    }

    if (tool === 'apps') {
      if (tr.localApps.length === 0) {
        pushEntry(command, true, '本机应用清单为空。可以到「设置 → 本机应用」识别或手动添加。', 'ok')
      } else {
        pushEntry(command, true, tr.localApps.map((app) => `${app.name} · ${app.packageName}`).join('\n'), 'ok')
      }
      return
    }

    if (tool === 'host') {
      pushEntry(
        command,
        true,
        `Khy-OS 主机：${khyHostStatusLabel(tr.khyHostInfo.status)}\n${tr.khyHostInfo.detail || '请到设置 → KhyAiHub 主机配置地址'}`,
        'ok',
      )
      return
    }

    if (tool === 'connectors') {
      pushEntry(
        command,
        true,
        CONNECTORS.map((item) => `${item.ready ? '可用' : '未连接'}  ${item.name} · ${item.accessLabel} · ${item.statusLabel}`).join('\n'),
        'ok',
      )
      return
    }

    pushEntry(command, false, `当前运行环境没有名为「${tool}」的工具。输入 {"tool":"help"} 查看可用工具。`, 'unavailable')
  }

  const saveFavorite = () => {
    const command = input.trim()
    if (!command) {
      toast({ title: '先输入命令再存为常用' })
      return
    }
    if (favorites.some((item) => item.json === command)) {
      toast({ title: '已在常用指令中' })
      return
    }
    const tool = toolOf(command)
    setFavorites((current) => [...current, { id: entryId(), label: tool || command.slice(0, 14), json: command }])
    toast({ title: '已存为常用指令' })
  }

  const removeFavorite = (id: string) => {
    setFavorites((current) => current.filter((item) => item.id !== id))
    toast({ title: '已删除常用指令' })
  }

  const exportHistory = () => {
    if (entries.length === 0) {
      toast({ title: '还没有可导出的历史记录' })
      return
    }
    const payload = JSON.stringify({ exportedAt: new Date().toISOString(), entries }, null, 2)
    const blob = new Blob([payload], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `khy-console-history-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    toast({ title: `已导出 ${entries.length} 条历史记录` })
  }

  const resetToken = () => {
    toast({ title: '需要 Khy 客户端宿主才能重置访问令牌' })
  }

  const toggleAiPanel = () => {
    if (aiOpen) {
      setAiOpen(false)
      setAiMode(false)
      return
    }
    setAiOpen(true)
    setAiMode(true)
    setAiError('')
  }

  const askAi = async (questionOverride?: string) => {
    if (aiBusy) return
    const question = (questionOverride ?? input).trim()
    if (!question) {
      setAiError('先输入要问 AI 的问题，或点「诊断当前视野」。')
      return
    }
    setAiBusy(true)
    setAiError('')
    try {
      const config = loadModelConfig()
      if (!modelConfigReady(config)) {
        setAiError('尚未配置模型。请到「设置 → 模型与 API 配置」填写 Base URL、API Key 与模型。')
        return
      }
      const recent = entries.slice(-8)
      const context = recent.length
        ? recent.map((entry) => `> ${entry.command}\n${entry.output.slice(0, 400)}`).join('\n')
        : '（暂无命令记录）'
      const systemPrompt =
        '你是 Khy-OS 控制台助手，只做只读问答与诊断。请用简洁中文回答，不要假设命令已经执行；需要时给出可执行的 JSON 命令示例（格式 {"tool":"..."}）。'
      const answer = await chatCompletion(
        { ...config, systemPrompt: config.systemPrompt.trim() ? `${config.systemPrompt.trim()}\n\n${systemPrompt}` : systemPrompt },
        [{ role: 'user', content: `当前控制台有 ${entries.length} 条记录。最近记录：\n${context}\n\n问题：${question}` }],
      )
      setAiAnswer(answer)
      setAiSuggestions([])
      setAiRecords((current) => [{ question, answer, at: Date.now() }, ...current].slice(0, 10))
      setInput('')
    } catch (error) {
      setAiError(error instanceof Error && error.message ? error.message : 'AI 请求失败，请检查模型配置。')
    } finally {
      setAiBusy(false)
    }
  }

  const diagnose = () => {
    if (aiBusy) return
    setAiOpen(true)
    setAiError('')
    const failed = entries.filter((entry) => !entry.ok)
    const last = entries[entries.length - 1]
    const lines = ['控制台视野诊断（本地只读）', `共 ${entries.length} 条记录，成功 ${entries.length - failed.length} 条，失败 ${failed.length} 条。`]
    if (last) {
      lines.push(`最近一条：${toolOf(last.command) || '自定义'} · ${last.ok ? '成功' : '失败'}`)
      if (!last.ok) lines.push(`最近失败原因：${last.output.slice(0, 120)}`)
    }
    const suggestions: AiSuggestion[] = []
    if (entries.length === 0) {
      suggestions.push(
        { title: '先看工具清单', reason: '从 help 开始了解可用工具与示例。', sample: '{"tool":"help"}' },
        { title: '查看在线设备', reason: '确认信任环里有哪些设备在线。', sample: '{"tool":"devices"}' },
      )
    } else if (failed.length > 0) {
      suggestions.push(
        { title: '查看可用工具', reason: '失败项可能来自工具名或参数错误。', sample: '{"tool":"help"}' },
      )
    }
    if (suggestions.length > 0) lines.push('建议：按下方建议填入命令后手动执行。')
    setAiAnswer(lines.join('\n'))
    setAiSuggestions(suggestions)
  }

  const fillSuggestion = (sample: string) => {
    setInput(sample)
    setAiMode(false)
    inputRef.current?.focus()
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!aiMode && event.key === 'ArrowUp' && commandHistory.length > 0) {
      event.preventDefault()
      const nextIndex = historyIndex === null ? commandHistory.length - 1 : Math.max(0, historyIndex - 1)
      setHistoryIndex(nextIndex)
      setInput(commandHistory[nextIndex] ?? '')
      return
    }
    if (!aiMode && event.key === 'ArrowDown' && historyIndex !== null) {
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
      if (aiMode) void askAi()
      else void execute()
    }
  }

  const runPrimary = () => {
    if (aiMode) void askAi()
    else void execute()
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/95 backdrop-blur">
        <div className="flex items-center gap-2 border-b border-border px-4 py-1.5">
          <span className="text-body font-semibold text-foreground">工作台</span>
          <div className="ml-auto flex items-center gap-1 rounded-full border border-border bg-surface-muted p-1" role="tablist" aria-label="控制台模式">
            <span className="flex min-h-8 items-center gap-1.5 rounded-full bg-gradient-to-r from-primary to-warning px-3 text-caption font-medium text-primary-foreground">
              <Terminal className="size-3.5" aria-hidden />
              命令
            </span>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              onClick={() => navigate('/chat')}
              className="flex min-h-8 items-center gap-1.5 rounded-full px-3 text-caption text-muted-foreground active:bg-accent"
            >
              <MessageCircle className="size-3.5" aria-hidden />
              对话
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 px-4 py-1.5">
          <KhyBrandTile size={28} />
          <h1 className="min-w-0 flex-1 truncate pl-1 text-title font-semibold text-foreground">控制台</h1>
          <button
            type="button"
            aria-label={rawView ? '切换到格式化视图' : '原始 JSON（显示已中性化）'}
            onClick={() => setRawView((value) => !value)}
            className={cn(
              'flex size-9 shrink-0 items-center justify-center rounded-md active:bg-accent',
              rawView ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            {rawView ? <ListIcon className="size-5" aria-hidden /> : <Code className="size-5" aria-hidden />}
          </button>
          <button
            type="button"
            aria-label="导出历史"
            onClick={exportHistory}
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Download className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="清空历史"
            disabled={entries.length === 0}
            onClick={() => setClearOpen(true)}
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground disabled:opacity-30 active:bg-accent"
          >
            <Trash2 className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={aiOpen ? '收起 AI 面板' : '打开 AI 面板'}
            onClick={toggleAiPanel}
            className={cn(
              'flex size-9 shrink-0 items-center justify-center rounded-md active:bg-accent',
              aiOpen ? 'text-primary' : 'text-muted-foreground',
            )}
          >
            <Sparkles className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="重置访问令牌"
            onClick={resetToken}
            className="flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <KeyRound className="size-5" aria-hidden />
          </button>
        </div>
      </header>

      <div className="flex items-start gap-2 border-b border-border bg-danger/10 px-4 py-2">
        <Info className="size-4 shrink-0 text-danger" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="text-caption text-foreground">未使用共享存储：命令记录只存在本 App 内，协作端读不到</p>
          <p className="mt-0.5 text-caption text-muted-foreground">授予「所有文件访问」后即可恢复与协作端共用同一份记录</p>
        </div>
        <button
          type="button"
          onClick={() => navigate('/device/permissions')}
          className="shrink-0 rounded-md px-2 py-1 text-caption text-primary active:bg-accent"
        >
          去授权
        </button>
      </div>

      {favorites.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto border-b border-border bg-surface px-4 py-2">
          {favorites.map((favorite) => (
            <span key={favorite.id} className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-surface-muted pl-3 pr-1">
              <button
                type="button"
                onClick={() => {
                  setInput(favorite.json)
                  inputRef.current?.focus()
                }}
                className="py-1 text-caption text-foreground"
              >
                {favorite.label}
              </button>
              <button
                type="button"
                aria-label={`删除常用指令 ${favorite.label}`}
                onClick={() => removeFavorite(favorite.id)}
                className="flex size-7 items-center justify-center rounded-full text-muted-foreground active:bg-accent"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex-1 px-4 py-4">
        {entries.length === 0 ? (
          <div>
            <p className="text-body font-medium text-foreground">这里输入一条 JSON 命令，本地解析、执行、显示结果。</p>
            <p className="mt-2 rounded-md border border-border bg-surface-muted px-3 py-2.5 font-mono text-caption text-muted-foreground">
              {COMMAND_HINT}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setPanelOpen((value) => !value)}>
                <Wrench className="size-4" aria-hidden />
                看工具面板（点工具填模板）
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
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {entries.map((entry) => {
              const status = statusOf(entry)
              const tool = toolOf(entry.command)
              const displayOutput = rawView
                ? JSON.stringify(
                    {
                      id: entry.id,
                      command: entry.command,
                      kind: entry.kind ?? (entry.ok ? 'ok' : 'error'),
                      output: entry.output,
                      at: new Date(entry.at).toISOString(),
                    },
                    null,
                    2,
                  )
                : entry.output
              return (
                <article
                  key={entry.id}
                  className={cn(
                    'rounded-lg border bg-surface p-3',
                    status.tone === 'success'
                      ? 'border-success/30'
                      : status.tone === 'warning'
                        ? 'border-warning/30'
                        : 'border-danger/30',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-caption text-muted-foreground">
                      {formatDateTime(new Date(entry.at).toISOString())}
                    </span>
                    <Badge tone="primary">手动</Badge>
                    <span className="min-w-0 flex-1 truncate font-mono text-caption text-foreground">{tool || '（无工具名）'}</span>
                    <Badge tone={status.tone}>{status.label}</Badge>
                  </div>
                  <p className="mt-1.5 break-all font-mono text-caption text-muted-foreground">{entry.command}</p>
                  {!entry.ok && status.remedy && <p className="mt-1 text-caption text-muted-foreground">{status.remedy}</p>}
                  <pre
                    className={cn(
                      'mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md p-2.5 font-mono text-caption',
                      entry.ok ? 'bg-surface-muted text-foreground' : 'bg-danger/10 text-danger',
                    )}
                  >
                    {displayOutput}
                  </pre>
                </article>
              )
            })}
          </div>
        )}
      </div>

      <div className="sticky bottom-0 z-20 border-t border-border bg-surface/95 backdrop-blur">
        {aiOpen && (
          <section className="max-h-[36dvh] overflow-y-auto border-b border-border bg-surface">
            <div className="flex items-center gap-2 px-4 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-foreground">AI 面板</p>
                <p className="text-caption text-muted-foreground">只读问答与诊断；建议需你手动执行</p>
              </div>
              <button
                type="button"
                aria-label="关闭 AI 面板"
                onClick={() => {
                  setAiOpen(false)
                  setAiMode(false)
                }}
                className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <div className="px-4 pb-2">
              {aiError && <p className="text-caption text-danger">{aiError}</p>}
              {aiBusy && <p className="text-caption text-muted-foreground">正在分析…</p>}
              {!aiBusy && !aiAnswer && aiRecords.length === 0 && (
                <p className="text-caption text-muted-foreground">提问时自动带上当前会话、选中对象和可见输出。</p>
              )}
              {aiAnswer && <p className="whitespace-pre-wrap break-words text-body text-foreground">{aiAnswer}</p>}
              {aiSuggestions.map((suggestion) => (
                <div key={suggestion.title} className="mt-2 rounded-md border border-border bg-surface-muted p-2.5">
                  <p className="text-body font-medium text-foreground">{suggestion.title}</p>
                  <p className="mt-0.5 text-caption text-muted-foreground">{suggestion.reason}</p>
                  <div className="mt-2 flex justify-end">
                    <Button variant="secondary" onClick={() => fillSuggestion(suggestion.sample)}>
                      填入命令
                    </Button>
                  </div>
                </div>
              ))}
              {!aiAnswer &&
                aiRecords.slice(0, 5).map((record) => (
                  <div key={`${record.at}-${record.question}`} className="mt-2">
                    <p className="text-caption font-semibold text-foreground">{record.question}</p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-caption text-muted-foreground">{record.answer}</p>
                  </div>
                ))}
            </div>
            <div className="flex justify-end px-4 pb-2">
              <Button variant="secondary" loading={aiBusy} onClick={diagnose}>
                诊断当前视野
              </Button>
            </div>
          </section>
        )}

        {panelOpen && (
          <section className="max-h-[30dvh] overflow-y-auto border-b border-border bg-surface">
            <div className="flex items-center gap-2 px-4 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-foreground">工具面板</p>
                <p className="text-caption text-muted-foreground">点工具填示例命令到输入框；灰=不可用</p>
              </div>
              <button
                type="button"
                aria-label={panelOpen ? '收起工具面板' : '展开工具面板'}
                onClick={() => setPanelOpen(false)}
                className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
              >
                <ChevronUp className="size-4" aria-hidden />
              </button>
            </div>
            <div className="divide-y divide-border">
              {toolsByGroup.map((group) => (
                <div key={group.title}>
                  <p className="px-4 pb-1 pt-2 text-caption font-semibold text-muted-foreground">{group.title}</p>
                  {group.tools.map((item) => (
                    <button
                      key={item.tool}
                      type="button"
                      className="flex min-h-tap w-full items-center gap-3 px-4 py-2 text-left active:bg-accent"
                      onClick={() => {
                        setInput(item.sample)
                        setAiMode(false)
                        inputRef.current?.focus()
                      }}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block font-mono text-caption text-primary">{item.tool}</span>
                        <span className="mt-0.5 block text-caption text-muted-foreground">{item.desc}</span>
                      </span>
                      <span className="shrink-0 rounded-full border border-border px-2.5 py-1 text-caption text-muted-foreground">填入</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </section>
        )}

        {!panelOpen && (
          <button
            type="button"
            onClick={() => setPanelOpen(true)}
            className="flex min-h-8 w-full items-center justify-center gap-1.5 border-b border-border bg-surface text-caption text-muted-foreground active:bg-accent"
          >
            <ChevronDown className="size-3.5" aria-hidden />
            展开工具面板
          </button>
        )}

        <div className="px-3 py-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={aiMode ? '切换到命令模式' : '切换到 AI 模式'}
              onClick={() => {
                if (aiMode) {
                  setAiMode(false)
                  return
                }
                setAiMode(true)
                setAiOpen(true)
              }}
              className={cn(
                'flex size-10 shrink-0 items-center justify-center rounded-md active:bg-accent',
                aiMode ? 'text-primary' : 'text-muted-foreground',
              )}
            >
              <Sparkles className="size-5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label={panelOpen ? '收起工具面板' : '展开工具面板'}
              onClick={() => setPanelOpen((value) => !value)}
              className={cn(
                'flex size-10 shrink-0 items-center justify-center rounded-md active:bg-accent',
                panelOpen ? 'text-primary' : 'text-muted-foreground',
              )}
            >
              <Wrench className="size-5" aria-hidden />
            </button>
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={aiMode ? AI_HINT : COMMAND_HINT}
              aria-label={aiMode ? '向 AI 提问' : '输入 JSON 命令'}
              className="min-h-tap min-w-0 flex-1 resize-none rounded-md border border-input bg-surface px-3 py-2 font-mono text-caption text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
            <button
              type="button"
              aria-label={aiMode ? '发送给 AI' : '执行命令'}
              disabled={!input.trim() || aiBusy}
              onClick={runPrimary}
              className="flex size-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-warning text-primary-foreground shadow-md disabled:opacity-40"
            >
              {aiMode ? <Send className="size-5" aria-hidden /> : <Play className="size-5" aria-hidden />}
            </button>
            <button
              type="button"
              aria-label="存为常用"
              onClick={saveFavorite}
              className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
            >
              <Star className="size-5" aria-hidden />
            </button>
          </div>
          <p className="mt-1 text-caption text-muted-foreground">
            {aiMode ? 'AI 面板：只读问答与诊断，回车发送' : '回车执行 · 上下键翻阅历史 · Shift+回车换行'}
          </p>
        </div>
      </div>

      <Dialog
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        title="清空历史记录"
        description="会清空命令记录；AI 对话、执行回执和审计记录会保留。"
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
                toast({ title: '已清空历史记录' })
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
