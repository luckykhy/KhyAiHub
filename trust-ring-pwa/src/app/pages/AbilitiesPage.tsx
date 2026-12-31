import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Calculator,
  Camera,
  ChevronRight,
  ClipboardCopy,
  Folder,
  FolderKanban,
  Plug,
  Puzzle,
  Search,
  Smartphone,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

import { evaluateMath } from '@/app/khy-os/calc'
import { KhyBrandTile } from '@/app/components/brand/KhyBrandMark'
import { loadInstalledMarket, MARKET_CHANGED_EVENT, type InstalledMarketEntry } from '@/app/khy-os/market'
import { CONNECTORS } from '@/app/connectors/catalog'
import { cn } from '@/shared/lib/cn'
import { invokeNative } from '@/shared/bridge'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { FIELD_BASE } from '@/shared/ui/fieldStyles'
import { Input } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface SkillCard {
  id: string
  title: string
  description: string
  actionLabel: string
  icon: LucideIcon
  tone: string
}

const SKILLS: SkillCard[] = [
  {
    id: 'screen',
    title: '截屏分析',
    description: '把截屏需求发给 khy-os 助手',
    actionLabel: '执行',
    icon: Camera,
    tone: 'bg-warning/15 text-warning',
  },
  {
    id: 'calc',
    title: '计算',
    description: '本机快速完成四则运算',
    actionLabel: '执行',
    icon: Calculator,
    tone: 'bg-primary/15 text-primary',
  },
  {
    id: 'clipboard',
    title: '读取剪贴板',
    description: '查看当前剪贴板里的文本',
    actionLabel: '读取',
    icon: ClipboardCopy,
    tone: 'bg-success/15 text-success',
  },
  {
    id: 'files',
    title: '文件管理',
    description: '浏览、导入与整理本机工作区',
    actionLabel: '打开',
    icon: Folder,
    tone: 'bg-primary/15 text-primary',
  },
  {
    id: 'device',
    title: '设备能力',
    description: '扫码、定位、选图与系统信息',
    actionLabel: '打开',
    icon: Smartphone,
    tone: 'bg-warning/15 text-warning',
  },
  {
    id: 'connectors',
    title: '连接器',
    description: '10 项能力，首次使用时再连接',
    actionLabel: '查看',
    icon: Plug,
    tone: 'bg-success/15 text-success',
  },
]

const AGENTS = [
  { name: 'amoo', role: '手机内置助手', note: '连接 Khy-OS 主机后，可把任务交给主机上的 Amoo 执行。' },
  { name: '读取', role: '只观察不改状态', note: '一次最多 8 个工具调用、64KB 证据，每步都带回原始结果。' },
  { name: '写入', role: '只写工作空间内', note: '路径越界一律拒绝，单次上限 256KB；删除只走临时目录。' },
  { name: '检查', role: '核对声明与证据', note: '没证据视为无法验证，证据说失败视为被推翻，分开显示。' },
  { name: '规划', role: '一次最多 12 步', note: '计划里每个工具名必须真实注册过，模型编出的名字会被挡住。' },
]

export function AbilitiesPage() {
  const navigate = useNavigate()
  const { toast } = useToast()
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [calcOpen, setCalcOpen] = useState(false)
  const [calcInput, setCalcInput] = useState('')
  const [calcResult, setCalcResult] = useState('')
  const [clipboardText, setClipboardText] = useState<string | null>(null)
  const [clipboardOpen, setClipboardOpen] = useState(false)
  const [installedMarket, setInstalledMarket] = useState<InstalledMarketEntry[]>(() => loadInstalledMarket())

  useEffect(() => {
    const refresh = () => setInstalledMarket(loadInstalledMarket())
    window.addEventListener(MARKET_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(MARKET_CHANGED_EVENT, refresh)
  }, [])

  const keyword = query.trim().toLowerCase()
  const filteredSkills = useMemo(
    () =>
      keyword
        ? SKILLS.filter((skill) => `${skill.title} ${skill.description}`.toLowerCase().includes(keyword))
        : SKILLS,
    [keyword],
  )
  const filteredConnectors = useMemo(
    () =>
      keyword
        ? CONNECTORS.filter((connector) =>
            `${connector.name} ${connector.tagline} ${connector.accessLabel}`.toLowerCase().includes(keyword),
          )
        : CONNECTORS,
    [keyword],
  )
  const filteredAgents = useMemo(
    () => (keyword ? AGENTS.filter((agent) => `${agent.name} ${agent.role} ${agent.note}`.toLowerCase().includes(keyword)) : AGENTS),
    [keyword],
  )

  const readClipboard = async () => {
    try {
      const result = await invokeNative('getClipboardData')
      const text = typeof result.data === 'string' ? result.data : ''
      if (!text.trim()) {
        toast({ title: '剪贴板里没有文本' })
        return
      }
      setClipboardText(text)
      setClipboardOpen(true)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持读取剪贴板' })
      else if (code === 'denied') toast({ title: '需要剪贴板权限后才能读取' })
      else toast({ title: '读取剪贴板失败，请稍后重试' })
    }
  }

  const runSkill = (skill: SkillCard) => {
    if (skill.id === 'screen') {
      navigate('/chat?draft=' + encodeURIComponent('截屏看看这页'))
      return
    }
    if (skill.id === 'calc') {
      setCalcInput('')
      setCalcResult('')
      setCalcOpen(true)
      return
    }
    if (skill.id === 'clipboard') {
      void readClipboard()
      return
    }
    if (skill.id === 'files') {
      navigate('/files')
      return
    }
    if (skill.id === 'device') {
      navigate('/device')
      return
    }
    navigate('/abilities/connectors')
  }

  const calculate = () => {
    const result = evaluateMath(calcInput)
    setCalcResult(result === null ? '表达式无效，仅支持数字与 + - * / ( )' : `${calcInput} = ${result}`)
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/85 px-4 py-3 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <KhyBrandTile size={36} />
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-semibold text-foreground">能力</h1>
            <p className="truncate text-caption text-muted-foreground">工具、技能与智能体</p>
          </div>
          <button
            type="button"
            aria-label="搜索能力"
            onClick={() => setSearchOpen((value) => !value)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Search className="size-5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label="打开控制台"
            onClick={() => navigate('/console')}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Terminal className="size-5" aria-hidden />
          </button>
        </div>
        {searchOpen && (
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索技能、连接器、智能体"
            className={cn(FIELD_BASE, 'mt-2 min-h-tap')}
          />
        )}
      </header>

      <div className="flex-1 space-y-5 px-4 py-4">
        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">项目工作台</h2>
            <span className="text-caption text-muted-foreground">本机沙箱</span>
          </div>
          <button
            type="button"
            onClick={() => navigate('/abilities/projects')}
            className="flex w-full items-center gap-3 rounded-lg border border-primary/30 bg-primary-soft p-4 text-left active:opacity-80"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
              <FolderKanban className="size-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-body font-medium text-foreground">项目工作台</span>
              <span className="mt-0.5 block text-caption text-muted-foreground">
                在手机上创建项目、编辑文件、保存与恢复快照、隔离预览并导出 ZIP
              </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">内置技能</h2>
            <span className="text-caption text-muted-foreground">{filteredSkills.length} 个</span>
          </div>
          {filteredSkills.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface p-4 text-caption text-muted-foreground">没有匹配的技能。</p>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              {filteredSkills.map((skill) => {
                const Icon = skill.icon
                return (
                  <button
                    key={skill.id}
                    type="button"
                    onClick={() => runSkill(skill)}
                    className="flex min-h-[132px] flex-col rounded-lg border border-border bg-surface p-3.5 text-left active:bg-accent"
                  >
                    <span className={cn('flex size-10 items-center justify-center rounded-xl', skill.tone)}>
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="mt-2.5 block text-body font-medium text-foreground">{skill.title}</span>
                    <span className="mt-0.5 line-clamp-2 flex-1 text-caption text-muted-foreground">{skill.description}</span>
                    <span className="mt-2 block text-caption font-medium text-primary">{skill.actionLabel} →</span>
                  </button>
                )
              })}
            </div>
          )}
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">市场技能</h2>
            <button
              type="button"
              onClick={() => navigate('/abilities/market')}
              className="text-caption font-medium text-primary active:opacity-80"
            >
              打开插件市场 →
            </button>
          </div>
          <div className="rounded-lg border border-border bg-surface p-4">
            <button
              type="button"
              onClick={() => navigate('/abilities/market')}
              className="flex w-full items-center gap-3 text-left active:opacity-80"
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
                <Puzzle className="size-5" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body font-medium text-foreground">插件市场</span>
                <span className="mt-0.5 block text-caption text-muted-foreground">
                  手机直连 · 内置公开源与自定义 HTTPS 插件源，已安装 {installedMarket.length} 项
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </button>
            {installedMarket.length > 0 && (
              <div className="mt-3 space-y-2 border-t border-border pt-3">
                {installedMarket.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => navigate(`/chat?draft=${encodeURIComponent(entry.prompt ?? `请使用技能「${entry.title}」：`)}`)}
                    className="flex w-full items-center gap-2 rounded-md bg-surface-muted px-3 py-2 text-left active:bg-accent"
                  >
                    <Sparkles className="size-4 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-caption font-medium text-foreground">{entry.title}</span>
                      <span className="block truncate text-caption text-muted-foreground">{entry.description}</span>
                    </span>
                    <span className="shrink-0 text-caption text-primary">去聊天</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">桥的权限边界</h2>
          </div>
          <div className="rounded-lg border border-border bg-surface p-4">
            <ul className="space-y-1.5 text-caption text-muted-foreground">
              <li>· 桥可以读取设备信息、执行白名单命令、操作剪贴板与工作区文件。</li>
              <li>· 写入只允许在手机工作空间内，路径越界一律拒绝；单次写入有体积上限。</li>
              <li>· 删除只走临时目录；敏感数据默认关闭，需单独授权后才会读取。</li>
              <li>· 安装与卸载技能 / MCP 配置走电脑端 khy-os 后端台账，不在手机侧另建记录。</li>
            </ul>
          </div>
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">连接器</h2>
            <span className="text-caption text-muted-foreground">{filteredConnectors.length} 项 · 按需连接</span>
          </div>
          {filteredConnectors.length === 0 ? (
            <p className="rounded-lg border border-border bg-surface p-4 text-caption text-muted-foreground">没有匹配的连接器。</p>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border bg-surface">
              {filteredConnectors.map((connector) => {
                const Icon = connector.icon
                return (
                  <button
                    key={connector.id}
                    type="button"
                    className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                    onClick={() => navigate(`/abilities/connectors?connector=${connector.id}`)}
                  >
                    <span
                      className={cn(
                        'flex size-9 shrink-0 items-center justify-center rounded-xl',
                        connector.ready ? 'bg-primary/15 text-primary' : 'bg-surface-muted text-muted-foreground',
                      )}
                    >
                      <Icon className="size-4" aria-hidden />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-body font-medium text-foreground">{connector.name}</span>
                      <span className="mt-0.5 block truncate text-caption text-muted-foreground">
                        {connector.accessLabel} · {connector.tagline}
                      </span>
                    </span>
                    <Badge tone={connector.ready ? 'primary' : 'neutral'}>{connector.statusLabel}</Badge>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                )
              })}
            </div>
          )}
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">工具面板</h2>
            <button
              type="button"
              onClick={() => navigate('/console')}
              className="text-caption font-medium text-primary active:opacity-80"
            >
              打开控制台 →
            </button>
          </div>
          <div className="rounded-lg border border-border bg-surface p-4">
            <div className="flex items-start gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Wrench className="size-5" aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-foreground">命令工具</p>
                <p className="mt-1 text-caption text-muted-foreground">
                  由本应用直接执行，不需要额外提权。可用设备、应用、主机、连接器、计算与页面跳转等工具。
                </p>
              </div>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {['devices', 'apps', 'host', 'connectors', 'calc', 'time', 'open', 'ring'].map((tool) => (
                <button
                  key={tool}
                  type="button"
                  onClick={() => navigate(`/chat?draft=${encodeURIComponent(`请用控制台工具 ${tool} 帮我查看当前状态`)}`)}
                  className="min-h-8 rounded-full border border-border bg-surface-muted px-3 font-mono text-caption text-foreground active:bg-accent"
                >
                  {tool}
                </button>
              ))}
            </div>
          </div>
        </section>

        <section>
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">智能体</h2>
            <span className="text-caption text-muted-foreground">{filteredAgents.length} 个</span>
          </div>
          <div className="space-y-2">
            {filteredAgents.map((agent) => (
              <div key={agent.name} className="rounded-lg border border-border bg-surface p-3.5">
                <div className="flex items-center gap-2">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-primary">
                    <Sparkles className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-body font-medium text-foreground">{agent.name}</p>
                    <p className="truncate text-caption text-muted-foreground">{agent.role}</p>
                  </div>
                </div>
                <p className="mt-2 text-caption text-muted-foreground">{agent.note}</p>
              </div>
            ))}
          </div>
        </section>
      </div>

      <Dialog
        open={calcOpen}
        onClose={() => setCalcOpen(false)}
        title="计算"
        description="仅支持数字与 + - * / ( )，不会执行任何脚本"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCalcOpen(false)}>
              关闭
            </Button>
            <Button onClick={calculate}>计算</Button>
          </>
        }
      >
        <div className="space-y-3">
          <Input
            label="表达式"
            value={calcInput}
            onChange={(event) => setCalcInput(event.target.value)}
            placeholder="例如 358×27"
            onKeyDown={(event) => {
              if (event.key === 'Enter') calculate()
            }}
          />
          {calcResult && <p className="rounded-md bg-surface-muted p-3 font-mono text-body text-foreground">{calcResult}</p>}
        </div>
      </Dialog>

      <Dialog
        open={clipboardOpen}
        onClose={() => setClipboardOpen(false)}
        title="剪贴板文本"
        footer={
          <Button variant="secondary" onClick={() => setClipboardOpen(false)}>
            关闭
          </Button>
        }
      >
        <pre className="max-h-[52dvh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface-muted p-3 text-body text-foreground">
          {clipboardText}
        </pre>
      </Dialog>
    </div>
  )
}
