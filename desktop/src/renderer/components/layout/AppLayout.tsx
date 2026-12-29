// khy-canary: Khy-20261102-286-HRB86W5S
import { useState, useCallback, useEffect, useMemo, useRef, Suspense, lazy } from 'react'
import { TitleBar } from './TitleBar'
import { WorkspaceSidebar } from './WorkspaceSidebar'
import { SidePane } from './SidePane'
import type { PaneTab, PaneTabKind } from './SidePane'
import { usePanelWidth } from './usePanelWidth'
import { KhyosBackground } from '../khyos/KhyosBackground'
// 桌宠的 3D 资产（GLB/转盘图，base64 内联 ~13MB）是渲染层首屏最大的同步
// 负担。拆成独立 chunk 并延后到应用可交互后再挂载：首屏不再为它付解析成本。
const KhyPet = lazy(() => import('../pet/KhyPet').then((m) => ({ default: m.KhyPet })))
import {
  SESSION_LIST_TIMEOUT_MS,
  SESSION_LIST_RETRY_DELAYS_MS,
  nextRetryDelay,
  resolveSessionTitle,
  buildInFlightTask,
} from './sessionListLoad'
import { useAppDispatch, useAppSelector } from '../../state/store'
import { setCurrentSession } from '../../state/messageSlice'
import { resolveDesktopAction } from '../../shared/keymap'

// Shape of a persisted REPL session as returned by the host bridge
// (sessionPersistence.listPersistedSessions, CH-2).
interface RealSession {
  sessionId: string
  title: string
  model: string
  messageCount: number
  createdAt: number
  updatedAt: number
  projectDir: string
  cwd: string
  firstUserMessage: string
}

interface AppLayoutProps {
  children: React.ReactNode
  // Command center (Ctrl+K) lives at layout level so its panel commands can
  // drive the side-pane tab state machine (moved up from App, ZC-ALIGN-003).
  commandCenterOpen: boolean
  onCommandCenterClose: () => void
  // 新建任务（侧栏 Ctrl+N / 底部「新建任务」）→ App 层清会话回启动卡片页
  onNewTask?: () => void
  // 选中历史会话 → App 层加载该会话的真实消息流（session:messages 桥）
  onTaskSelect?: (id: string) => void
  // 选中会话的标题（TitleBar 会话 tab 头，ZCode D5 实测）
  sessionTitle?: string
  // 「重载会话」按钮 → App 层重新拉取当前会话消息
  onReloadSession?: () => void
}

const TAB_TITLES: Record<PaneTabKind, string> = {
  selectionChat: '辅助对话',
  review: '审查',
  terminal: '终端',
  browser: '浏览器',
  openFile: '打开文件',
  // 'file' tabs show the opened file name as title (set in openFileTab)
  file: '代码查看',
  amoon: 'amoo 投递',
  amooSecretary: 'amoo 秘书',
}

let paneTabSeq = 0

// Panel width ranges (px) — ZCode clamps sidebar ~220–600 and side pane
// ~240–800; persisted via settings.json desktopSidebarWidth /
// desktopSidePaneWidth (usePanelWidth).
const SIDEBAR_WIDTH = { default: 260, min: 200, max: 480 }
const SIDEPANE_WIDTH = { default: 300, min: 220, max: 640 }

// 内容列宽度档位（工作区密度整改 P0）：标准 860 与历史口径一致，宽屏档放宽到 1080，
// 全宽档 fluid（铺满主区）。档位持久化到 settings.json 的 desktopContentColTier。
// 取值是「行宽可读性」与「宽屏可用面积」的折中，默认仍标准，不替用户改默认。
type ContentColTier = 'standard' | 'wide' | 'full'
const CONTENT_COL_TIERS: ContentColTier[] = ['standard', 'wide', 'full']

// 剥洋葱 · 视觉侧第三刀：命令面板（Ctrl+K）按需加载。
//
// 归因实测：CommandCenter 是 AppLayout 的第三大直接依赖（可达 1,230 行 / 10 模块），
// 而它**只在 Ctrl+K 时可见** —— CommandCenter.tsx 自身第 181 行 `if (!visible) return null`，
// 不可见时不渲染任何东西。此前静态 import，于是它一直在首屏 bundle 里。
//
// 与前两刀同型（React.lazy + Suspense），语义等价：
// 原先组件常驻挂载、靠 visible 返回 null；现在父层做条件渲染，
// 首次 Ctrl+K 时才挂载 —— 不可见时本来就不渲染任何东西，故行为不变。
const CommandCenter = lazy(() => import('../message/CommandCenter').then((m) => ({ default: m.CommandCenter })))

// 代码编辑器工作台（DESIGN-ARCH-210）：Monaco 与整棵编辑器树只在首次打开时
// 加载。CORE-LAYERS 对 App.tsx / AppLayout 的文件数零容差 —— 这里只能是
// 内联 lazy（同 CommandCenter 形态），不得改成顶层静态 import，也不得新增
// Redux slice（store.ts 在本文件的可达闭包内，加一个 slice 文件数 +1 即判红）。
const EditorWorkbench = lazy(() =>
  import('../editor/EditorWorkbench').then((m) => ({ default: m.EditorWorkbench }))
)

export function AppLayout({ children, commandCenterOpen, onCommandCenterClose, onNewTask, onTaskSelect, sessionTitle, onReloadSession }: AppLayoutProps) {
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [sidePaneVisible, setSidePaneVisible] = useState(false)
  // Side pane tab state machine: tabs[] + activeTabId (null = selector view).
  const [paneTabs, setPaneTabs] = useState<PaneTab[]>([])
  const [activePaneTabId, setActivePaneTabId] = useState<string | null>(null)
  // 未保存更改拦截：关闭/切走带脏点的文件标签前先问人（取消 / 放弃更改继续）
  const [pendingUnsaved, setPendingUnsaved] = useState<
    { kind: 'close'; tabId: string } | { kind: 'select'; tabId: string; nextId: string | null } | null
  >(null)
  const unsavedCancelRef = useRef<HTMLButtonElement>(null)
  const unsavedDialogRef = useRef<HTMLDivElement>(null)
  const unsavedReturnFocusRef = useRef<HTMLElement | null>(null)
  const cancelUnsaved = useCallback(() => {
    setPendingUnsaved(null)
    unsavedReturnFocusRef.current?.focus()
    unsavedReturnFocusRef.current = null
  }, [])
  useEffect(() => {
    if (!pendingUnsaved) return
    unsavedReturnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    unsavedCancelRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelUnsaved()
      if (e.key !== 'Tab') return
      const root = unsavedDialogRef.current
      if (!root) return
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'),
      )
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (!first || !last) return
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [pendingUnsaved, cancelUnsaved])
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
  // 会话导航历史（TitleBar 后退/前进，ZCode D1 实测）。栈里放 sessionId，
  // 空串代表「新任务」首页；索引指针即当前位置。
  const [navHistory, setNavHistory] = useState<string[]>([''])
  const [navIndex, setNavIndex] = useState(0)
  // Same value as navIndex, readable from inside setState updaters (the
  // updater closure cannot see the freshest state).
  const navIndexRef = useRef(0)
  // Workspace switch epoch: 打开工作区 成功后自增，用于重挂载文件树视图
  // （FileTree 挂载时按当前工作区根拉树，换根必须重新挂载才会重新拉取）
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0)
  // 侧栏主题是会话列表（2026-11-26 第二轮侧栏治理）：默认落在「分组」，
  // 进来先看到会话；「项目」作为第二个 tab 保留（按项目浏览）。此前默认
  // 项目视图，折叠的项目文件夹会把会话全部挡在名字后面。
  const [viewMode, setViewMode] = useState<'grouped' | 'chronological'>('grouped')
  const [searchQuery, setSearchQuery] = useState('')
  // 主区视图：聊天 / 代码编辑器工作台。工作台一旦打开就保持挂载（visible 切
  // 换只改 CSS），否则切回聊天会丢标签、未保存缓冲区与 undo 栈。
  const [centerView, setCenterView] = useState<'chat' | 'editor'>('chat')
  const [editorMounted, setEditorMounted] = useState(false)
  const [editorRequest, setEditorRequest] = useState<{ filePath: string; seq: number } | null>(null)
  const [editorDirty, setEditorDirty] = useState(false)
  const editorSeqRef = useRef(0)

  // Drag-resizable panel widths (workspaceSidebar.resizeSidebar /
  // sidePane.restoreSize), persisted to settings.json
  const sidebar = usePanelWidth({
    settingsKey: 'desktopSidebarWidth',
    defaultWidth: SIDEBAR_WIDTH.default,
    min: SIDEBAR_WIDTH.min,
    max: SIDEBAR_WIDTH.max,
  })
  const sidePaneSize = usePanelWidth({
    settingsKey: 'desktopSidePaneWidth',
    defaultWidth: SIDEPANE_WIDTH.default,
    min: SIDEPANE_WIDTH.min,
    max: SIDEPANE_WIDTH.max,
  })

  // 内容列宽度档位：启动读 settings，变更即持久化。非法值回落 standard
  // （settings.json 可能被手改 / 旧版本残留），不猜、不抛。
  const [contentColTier, setContentColTierState] = useState<ContentColTier>('standard')
  useEffect(() => {
    const api = (window as unknown as { __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } })
      .__KHYOS__
    void api?.getSettings?.().then((settings) => {
      const raw = settings?.desktopContentColTier
      if (typeof raw === 'string' && (CONTENT_COL_TIERS as string[]).includes(raw)) {
        setContentColTierState(raw as ContentColTier)
      }
    }).catch(() => {})
  }, [])
  const setContentColTier = useCallback((tier: ContentColTier) => {
    setContentColTierState(tier)
    const api = (window as unknown as { __KHYOS__?: { setSetting?: (k: string, v: unknown) => Promise<unknown> } })
      .__KHYOS__
    void api?.setSetting?.('desktopContentColTier', tier).catch(() => {})
  }, [])

  // 桌宠延后挂载：等主界面完成首次绘制、浏览器空闲后再加载它的独立 chunk。
  // 有 requestIdleCallback 就等空闲（2.5s 超时兜底），没有就 800ms 后挂。
  const [petReady, setPetReady] = useState(false)
  useEffect(() => {
    const w = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
      cancelIdleCallback?: (id: number) => void
    }
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(() => setPetReady(true), { timeout: 2500 })
      return () => w.cancelIdleCallback?.(id)
    }
    const timer = window.setTimeout(() => setPetReady(true), 800)
    return () => window.clearTimeout(timer)
  }, [])

  // 桌宠住在哪：'desktop' = 独立透明置顶窗（默认，见 main/pet/petWindow.ts），
  // 'window' = 这个工作区里的悬浮卡片。默认值必须是 desktop —— 独立窗才是验收
  // 里那只「能跑出主窗口」的宠物；卡片留在设置里当可选项，别删（它的契约测试还在）。
  const [petMode, setPetMode] = useState<'desktop' | 'window'>('desktop')
  useEffect(() => {
    const api = (window as unknown as { __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } })
      .__KHYOS__
    void api?.getSettings?.().then((settings) => {
      if (settings?.desktopPetMode === 'window') setPetMode('window')
    }).catch(() => {})
    // 设置页切换模式时广播（与 khy:pet-character / khy:pet-enabled 同一条规矩）：
    // 改完立刻换住处，不必重开应用。
    const onMode = (event: Event) => {
      setPetMode((event as CustomEvent<unknown>).detail === 'window' ? 'window' : 'desktop')
    }
    window.addEventListener('khy:pet-mode', onMode)
    return () => window.removeEventListener('khy:pet-mode', onMode)
  }, [])

  // Real REPL session list pulled from the backend via the host bridge
  // (replaces the previous static mock tasks — ZC-ALIGN-001 session wiring).
  const [tasks, setTasks] = useState<WorkspaceSidebarTask[]>([])
  const [sessionError, setSessionError] = useState('')
  // 列表加载中（用于骨架态与「正在重试」提示）。已有列表时不清空内容。
  const [sessionLoading, setSessionLoading] = useState(false)
  // 当前是第几次拉取会话列表（1 = 首拉，之后是自动/手动重试）—— 给侧栏进度文案用
  const [sessionLoadAttempt, setSessionLoadAttempt] = useState(1)
  // 自动重试的调度句柄 + 当前尝试次数。手动「重试」会把次数归零重来。
  const retryTimerRef = useRef<number | null>(null)
  // 当轮对话的活状态（messageSlice 是真源）：用来在侧栏补「正在进行的对话」一行。
  const isStreaming = useAppSelector((s: { message: { isStreaming: boolean } }) => s.message.isStreaming)
  const streamingSince = useAppSelector((s: { message: { streamingSince: number | null } }) => s.message.streamingSince)
  const lastPrompt = useAppSelector((s: { message: { lastPrompt: string } }) => s.message.lastPrompt)
  const currentSessionId = useAppSelector((s: { message: { currentSessionId: string | null } }) => s.message.currentSessionId)
  const messageCount = useAppSelector((s: { message: { messages: unknown[] } }) => s.message.messages.length)
  // 当前回合阶段（真源是后端 turnPhaseTracker，经 ai.turn 广播落到 messageSlice）。
  // 侧栏那行的「生成中」用同一个词，左右两边才不会各说各话。
  const turnPhaseLabel = useAppSelector(
    (s: { message: { turnPhase: { label?: string } | null } }) => s.message.turnPhase?.label || ''
  )
  const attemptRef = useRef(0)
  // loadTasks 自引用（重试链要能再调自己）：用 ref 打断 useCallback 的循环依赖。
  const loadTasksRef = useRef<(attempt: number) => void>(() => {})

  const toggleSidebar = useCallback(() => setSidebarVisible(v => !v), [])
  const handleSidePaneClose = useCallback(() => setSidePaneVisible(false), [])
  // 专注模式：任一栏开着 → 收起两栏进专注；两栏都收着 → 恢复。
  // 用「面板可见性」本身当专注态，不另存一份状态 —— 两处状态必然漂移。
  const toggleFocusMode = useCallback(() => {
    if (sidebarVisible || sidePaneVisible) {
      setSidebarVisible(false)
      setSidePaneVisible(false)
    } else {
      setSidebarVisible(true)
      setSidePaneVisible(true)
    }
  }, [sidebarVisible, sidePaneVisible])

  // 切换面板：无标签/已隐藏 → 打开；有标签且已显示 → 收起（quickPick.toggleSidePane）
  const toggleSidePane = useCallback(() => {
    setSidePaneVisible(v => !v)
  }, [])

  // Open (or focus the existing) side-pane tab of the given kind. Multiple
  // tabs of the same kind are allowed in ZCode; until per-tab instances
  // exist we dedupe to one live tab per kind so Ctrl+J focuses, not stacks.
  const openPaneTab = useCallback((kind: PaneTabKind) => {
    setSidePaneVisible(true)
    setPaneTabs((tabs) => {
      const existing = tabs.find((t) => t.kind === kind)
      if (existing) {
        setActivePaneTabId(existing.id)
        return tabs
      }
      const id = `pane_${kind}_${++paneTabSeq}`
      setActivePaneTabId(id)
      return [...tabs, { id, kind, title: TAB_TITLES[kind] }]
    })
  }, [])

  const handleTabSelect = useCallback((id: string) => {
    // 只渲染激活标签：带未保存更改切走 = 静默丢编辑。先拦下人。
    const leaving = paneTabs.find((t) => t.id === activePaneTabId)
    if (leaving?.dirty && leaving.id !== id) {
      setPendingUnsaved({ kind: 'select', tabId: leaving.id, nextId: id || null })
      return
    }
    setActivePaneTabId(id || null)
  }, [paneTabs, activePaneTabId])

  // 打开文件（sidePane.openFile）：同一文件已有标签 → 聚焦；否则新开 codeViewer
  // 标签，标题为文件名（codeViewer.title = 代码查看 的按文件实例）
  const openFileTab = useCallback((filePath: string) => {
    setSidePaneVisible(true)
    setPaneTabs((tabs) => {
      const existing = tabs.find((t) => t.kind === 'file' && t.filePath === filePath)
      if (existing) {
        setActivePaneTabId(existing.id)
        return tabs
      }
      const name = filePath.split(/[\\/]/).pop() || filePath
      const id = `pane_file_${++paneTabSeq}`
      setActivePaneTabId(id)
      return [...tabs, { id, kind: 'file', title: name, filePath }]
    })
  }, [])

  // 主区工作台入口（[DESIGN-ARCH-210] M1）。与 side-pane 的 openFileTab 是两条
  // 并行路径：工作台是主区的宽编辑面，sidePane 保留窄预览。请求用递增 seq 去重，
  // 同一文件连点两次不会让工作台重复读盘。
  const openFileInEditor = useCallback((filePath: string) => {
    if (!filePath) return
    editorSeqRef.current += 1
    setEditorRequest({ filePath, seq: editorSeqRef.current })
    setEditorMounted(true)
    setCenterView('editor')
  }, [])

  const toggleEditorWorkbench = useCallback(() => {
    setEditorMounted(true)
    setCenterView((v) => (v === 'editor' ? 'chat' : 'editor'))
  }, [])

  // 内置编辑器脏状态 → 打脏点（PaneTab.dirty）。按 filePath 定位标签：
  // 同一文件只开一个标签（openFileTab 去重），filePath 是稳定键。
  // 值没变时原样返回 tabs（同引用）—— 渲染层的 onDirtyChange 箭头每次渲染
  // 都是新identity，编辑器 effect 会重复触发；不幂等的话这里每次都给新数组，
  // 反过来再触发渲染，成环。
  const handleFileDirty = useCallback((filePath: string, dirty: boolean) => {
    setPaneTabs((tabs) => {
      const tab = tabs.find((t) => t.kind === 'file' && t.filePath === filePath)
      if (!tab || (tab.dirty === true) === dirty) return tabs
      return tabs.map((t) => (t.kind === 'file' && t.filePath === filePath ? { ...t, dirty } : t))
    })
  }, [])

  // 关闭标签的实体（无脏检查）。调用方负责先清脏点或已确认。
  const closeTabNow = useCallback((id: string) => {
    setPaneTabs((tabs) => {
      const idx = tabs.findIndex((t) => t.id === id)
      if (idx === -1) return tabs
      const next = tabs.filter((t) => t.id !== id)
      setActivePaneTabId((current) => {
        if (current !== id) return current
        // 关闭的是激活标签 → 聚焦相邻标签；全空则回到选择器
        const neighbor = next[Math.min(idx, next.length - 1)]
        return neighbor ? neighbor.id : null
      })
      return next
    })
  }, [])

  const handleTabClose = useCallback((id: string) => {
    const target = paneTabs.find((t) => t.id === id)
    if (target?.dirty) {
      setPendingUnsaved({ kind: 'close', tabId: id })
      return
    }
    closeTabNow(id)
  }, [paneTabs, closeTabNow])

  // 切换终端（quickPick.toggleTerminal）：有终端标签 → 聚焦/收起面板；无 → 新开
  const toggleTerminal = useCallback(() => {
    setPaneTabs((tabs) => {
      const existing = tabs.find((t) => t.kind === 'terminal')
      if (existing) {
        setActivePaneTabId(existing.id)
        setSidePaneVisible((visible) => (existing.id === activePaneTabIdRef.current && visible ? false : true))
        return tabs
      }
      const id = `pane_terminal_${++paneTabSeq}`
      setActivePaneTabId(id)
      setSidePaneVisible(true)
      return [...tabs, { id, kind: 'terminal', title: TAB_TITLES.terminal }]
    })
  }, [])

  // Track the focused tab id for toggleTerminal without re-subscribing the
  // callback (activePaneTabId read through a ref inside setState updater).
  const activePaneTabIdRef = useRef<string | null>(null)
  activePaneTabIdRef.current = activePaneTabId

  // Command-center panel actions (quickPick.command.* wiring)
  const handlePanelAction = useCallback((action: string, arg?: string) => {
    switch (action) {
      case 'toggleSidePane': toggleSidePane(); break
      case 'toggleTerminal': toggleTerminal(); break
      case 'addTerminalTab': openPaneTab('terminal'); break
      case 'addBrowserTab': openPaneTab('browser'); break
      case 'addReviewTab': openPaneTab('review'); break
      case 'addSelectionChatTab': openPaneTab('selectionChat'); break
      case 'addAmoonTab': openPaneTab('amoon'); break
      case 'openFileTab': openPaneTab('openFile'); break
      case 'openFile': if (arg) openFileInEditor(arg); break
      case 'toggleEditorWorkbench': toggleEditorWorkbench(); break
      case 'toggleFocusMode': toggleFocusMode(); break
      case 'setContentColTier':
        // 'cycle' 在命令面板里循环切换；TitleBar 菜单传具体档位
        if (arg === 'cycle') {
          const order: ContentColTier[] = ['standard', 'wide', 'full']
          const next = order[(order.indexOf(contentColTier) + 1) % order.length]
          setContentColTier(next)
        } else if (arg && (CONTENT_COL_TIERS as string[]).includes(arg)) {
          setContentColTier(arg as ContentColTier)
        }
        break
    }
  }, [toggleSidePane, toggleTerminal, openPaneTab, openFileInEditor, toggleEditorWorkbench, toggleFocusMode, contentColTier, setContentColTier])

  // 面板快捷键（Ctrl+Alt+B / Ctrl+J）：键位取自 shared/keymap.ts 的单一真源，
  // 副作用留在本组件（它是 side-pane 状态机的主人）。与 App 层的全局链共用同一
  // 张表，所以命令面板展示的键位和这里的实际行为不会脱节
  // （[DESIGN-ARCH-125] P-03）。此前这两个键只写在命令面板的展示字符串里，
  // 按下没有任何反应。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const action = resolveDesktopAction(e)
      if (action === 'toggleSidePane') {
        e.preventDefault()
        toggleSidePane()
      } else if (action === 'toggleTerminal') {
        e.preventDefault()
        toggleTerminal()
      } else if (action === 'toggleEditorWorkbench') {
        e.preventDefault()
        toggleEditorWorkbench()
      } else if (action === 'toggleFocusMode') {
        e.preventDefault()
        toggleFocusMode()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [toggleSidePane, toggleTerminal, toggleEditorWorkbench, toggleFocusMode])

  // 会话选中 → messageSlice.currentSessionId（AppHeader 显示真源）
  const dispatch = useAppDispatch()

  const handleTaskSelect = useCallback((id: string) => {
    setActiveTaskId(id)
    dispatch(setCurrentSession(id))
    onTaskSelect?.(id)
    // 压入导航历史（与当前位置相同则不重复压栈）
    setNavHistory((h) => {
      const current = h[navIndexRef.current] ?? ''
      if (current === id) return h
      const trimmed = h.slice(0, navIndexRef.current + 1)
      const next = [...trimmed, id]
      navIndexRef.current = next.length - 1
      setNavIndex(next.length - 1)
      return next
    })
  }, [dispatch, onTaskSelect])

  const handleNewTask = useCallback(() => {
    setActiveTaskId(null)
    dispatch(setCurrentSession(''))
    onNewTask?.()
    setNavHistory((h) => {
      const trimmed = h.slice(0, navIndexRef.current + 1)
      if (trimmed[trimmed.length - 1] === '') return h
      const next = [...trimmed, '']
      navIndexRef.current = next.length - 1
      setNavIndex(next.length - 1)
      return next
    })
  }, [dispatch, onNewTask])

  // 后退/前进：只移动索引指针，不产生新历史。目标为空串 → 回新任务首页。
  const goToHistory = useCallback((targetIndex: number) => {
    setNavHistory((h) => {
      if (targetIndex < 0 || targetIndex >= h.length) return h
      navIndexRef.current = targetIndex
      setNavIndex(targetIndex)
      const id = h[targetIndex]
      if (id) {
        setActiveTaskId(id)
        dispatch(setCurrentSession(id))
        onTaskSelect?.(id)
      } else {
        setActiveTaskId(null)
        dispatch(setCurrentSession(''))
        onNewTask?.()
      }
      return h
    })
  }, [dispatch, onNewTask, onTaskSelect])
  const canBack = navIndex > 0
  const canForward = navIndex < navHistory.length - 1
  const handleBack = useCallback(() => goToHistory(navIndexRef.current - 1), [goToHistory])
  const handleForward = useCallback(() => goToHistory(navIndexRef.current + 1), [goToHistory])

  // 工作区切换（窗口菜单「打开工作区」/ 侧栏「添加项目」）：picker → 持久化 →
  // 通知各消费者重新发现工作区根（getWorkspaceRoot 是唯一真源）。
  const handleWorkspaceChanged = useCallback(() => {
    setWorkspaceEpoch((e) => e + 1)
  }, [])
  useEffect(() => {
    window.addEventListener('khy:workspace-changed', handleWorkspaceChanged)
    return () => window.removeEventListener('khy:workspace-changed', handleWorkspaceChanged)
  }, [handleWorkspaceChanged])

  // 消息流内「查看文件」/ 空态快捷入口 / 侧栏文件树 → 主区工作台
  // （[DESIGN-ARCH-210] M1）。side-pane 的窄预览仍存在，但「看代码」这件事的
  // 默认落点改成有标签、能搜索、能保存的宽编辑面。
  useEffect(() => {
    const onOpenFile = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (typeof detail === 'string' && detail) openFileInEditor(detail)
    }
    window.addEventListener('khy:open-file', onOpenFile)
    return () => window.removeEventListener('khy:open-file', onOpenFile)
  }, [openFileInEditor])

  // 工作台里有未保存内容时，关窗要拦一下 —— 浏览器/Electron 的标准 beforeunload
  // 提示不接管流程，只让人有机会取消。Ctrl+R 重载同理。
  useEffect(() => {
    if (!editorDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [editorDirty])

  // 外部编辑器未配置时的回落入口（AppHeader / TitleBar 派发）→ 主区内置
  // 代码编辑器工作台。开工作台而不是侧栏窄预览：这里就是「在编辑器中打开」
  // 的内置替代，工作台自带文件树，选文件即编辑。
  useEffect(() => {
    const onOpenPicker = () => {
      setEditorMounted(true)
      setCenterView('editor')
    }
    window.addEventListener('khy:open-file-picker', onOpenPicker)
    return () => window.removeEventListener('khy:open-file-picker', onOpenPicker)
  }, [])

  // ── 会话列表加载（带自动重试 + 手动重试）─────────────────────────
  //
  // 旧实现是「挂载时拉一次，失败就摆错误态」：一次失败 = 整个侧栏死掉，
  // 没有重试、没有重试入口，用户只能重启应用（实测：总是加载失败）。
  // 现在：
  //   · 失败后按 SESSION_LIST_RETRY_DELAYS_MS 自动重试（3 次，退避递增）
  //   · 错误态给「重试」按钮（onReloadTasks → 手动重来一次）
  //   · 刷新失败时**保留上一次的好列表**，不清空已知内容
  const loadTasks = useCallback((attempt: number) => {
    const api = (window as unknown as {
      __KHYOS__?: { listSessions?: (limit?: number) => Promise<{ ok: boolean; sessions?: RealSession[]; error?: string }> }
    }).__KHYOS__
    if (!api?.listSessions) {
      setSessionError('会话列表不可用：preload 未注入 __KHYOS__，请重启应用')
      setSessionLoading(false)
      return
    }
    setSessionLoading(true)
    setSessionLoadAttempt(attempt + 1)
    let settled = false
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      window.clearTimeout(safetyTimer)
      fn()
    }
    // 安全网：preload 的 IPC 没有自带超时，host 挂死时 promise 永不 settle。
    // 文案里的秒数由常量推导，别再手写（改了预算文案不跟着变，用户看到的就是假原因）。
    const safetyTimer = window.setTimeout(() => {
      settle(() => {
        setSessionLoading(false)
        setSessionError(
          `会话列表读取超时：${Math.round(SESSION_LIST_TIMEOUT_MS / 1000)} 秒内没有拿到结果` +
            '（host 进程可能被系统换出到磁盘，正在调页），请点「重试」'
        )
        scheduleRetry(attempt)
      })
    }, SESSION_LIST_TIMEOUT_MS)

    const scheduleRetry = (failedAttempt: number) => {
      const delay = nextRetryDelay(failedAttempt)
      if (delay === null) return
      attemptRef.current = failedAttempt + 1
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null
        loadTasksRef.current(failedAttempt + 1)
      }, delay)
    }

    api.listSessions(50).then((res) => {
      settle(() => {
        setSessionLoading(false)
        const list = res?.sessions || []
        const mapped: WorkspaceSidebarTask[] = list.map((s) => ({
          id: s.sessionId,
          title: resolveSessionTitle(s),
          // cwd 缺失时**不要**退化到 projectDir：它是会话文件的桶目录
          // （sessionPersistence 里 path.dirname(file)，形如 `D--Portable-khy-os`），
          // 拿它当项目等于把存储结构显示成"项目"。空 cwd 一律进「未归属」。
          // 实测 708 个快照里 412 个没有 metadata.cwd（多为 .archive 下的 trace-chain）。
          workspacePath: s.cwd || '',
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          archived: false,
          firstUserMessage: s.firstUserMessage || '',
        }))
        if (mapped.length > 0) {
          // 只更新列表，不替用户选中某一条。默认选中会把「最新那条旧会话」的 id
          // 绑成当前会话，可它并没有被加载进消息区（启动页是空白的）—— 之后用户
          // 在这张空页里说的第一句话就会续写那条旧会话，侧栏把旧行点亮「生成中」、
          // 新会话不出现（2026-12-11 人报障）。启动页就是新任务页，选中与否交给
          // 用户点击（handleTaskSelect 会连带加载消息）。
          setTasks(mapped)
        }
        if (!res?.ok) {
          setSessionError(res?.error || '会话列表读取失败：host 进程无响应')
          scheduleRetry(attempt)
        } else {
          setSessionError('')
        }
      })
    }).catch((error: unknown) => {
      settle(() => {
        setSessionLoading(false)
        // 通道层直接抛（handler 未注册 / 主进程拒绝）也保留原因：
        // 只写「无响应」会把「preload 没对齐通道名」这类真问题藏起来。
        const reason = String((error as Error)?.message || error || '').trim()
        setSessionError(
          reason
            ? `会话列表读取失败：${reason}`
            : '会话列表读取失败：IPC 通道无响应，请点「重试」'
        )
        scheduleRetry(attempt)
      })
    })
  }, [dispatch])

  useEffect(() => {
    loadTasksRef.current = loadTasks
  }, [loadTasks])

  // ── 正在进行的对话：列表里必须看得见它 ─────────────────────────────
  //
  // 新会话的快照要等这一轮收尾（host persistTurn）才落盘。在那之前列表里没有
  // 这条会话：用户在左边搜「github」，右边聊的正是「github上自动选择模型的
  // 智能体有哪些」，结果是没有匹配的任务（2026-11-30 人报障）。
  //
  // 判定与派生都在纯叶子 sessionListLoad.buildInFlightTask 里（可单测），这里只
  // 负责把活状态喂进去；轮次收尾后 khy:sessions-changed 触发刷新，真会话进列表，
  // 这一行自然退场。
  const inFlightTask = useMemo<WorkspaceSidebarTask | null>(() => {
    const built = buildInFlightTask({
      streaming: isStreaming,
      lastPrompt,
      messageCount,
      currentSessionId: currentSessionId || '',
      knownIds: tasks.map((t) => t.id),
      streamingSince,
    })
    if (!built) return null
    return { ...built, workspacePath: '', archived: false }
  }, [isStreaming, lastPrompt, messageCount, currentSessionId, tasks, streamingSince])

  // 续写老会话时 buildInFlightTask 刻意不补行（那一行本来就在），但那一行没有
  // 任何运行状态 —— 2026-12-10 人报障「发送后侧栏状态没有显示」。把流式会话 id
  // 直接传下去，让已存在的行自己亮「生成中」。新会话（id 为空）不匹配任何真实行，
  // 由上面的置顶 inFlight 行承接，两者互不重叠。
  const streamingTaskId = isStreaming && currentSessionId ? currentSessionId : ''
  // 阶段词只在「真的在跑」时下传：一轮结束后 turnPhase 会留在终态（已完成/已中断），
  // 拿它当行状态会让已经停下的会话继续显示「已完成」并常亮。
  const streamingPhaseLabel = isStreaming ? String(turnPhaseLabel || '').trim() : ''

  // 手动重试：把尝试次数归零，立刻重来一次（不等自动退避）。
  const reloadTasks = useCallback(() => {
    attemptRef.current = 0
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
    loadTasksRef.current(0)
  }, [])

  useEffect(() => {
    loadTasksRef.current(0)
    return () => {
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current)
    }
  }, [])

  // 首轮回复带回的新会话 id（Composer 派发）：侧栏必须马上出现这条任务，否则
  // 用户接着说的第二轮虽然落在同一会话上，列表里却还是一个看不见的幽灵。
  useEffect(() => {
    const onSessionsChanged = (e: Event) => {
      const id = String((e as CustomEvent).detail || '')
      if (id) {
        setActiveTaskId(id)
        dispatch(setCurrentSession(id))
      }
      reloadTasks()
    }
    window.addEventListener('khy:sessions-changed', onSessionsChanged)
    return () => window.removeEventListener('khy:sessions-changed', onSessionsChanged)
  }, [dispatch, reloadTasks])

  // 主进程文件监听 / 终端操作推来的会话变更：转成窗口事件，列表（AppLayout）
  // 与当前会话内容（App）各自消费。主进程广播不带 detail，避免被上面的
  // onSessionsChanged 误当成「新会话 id」去切当前会话。
  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: { onSessionsChanged?: (cb: (payload: unknown) => void) => () => void }
    }).__KHYOS__
    return api?.onSessionsChanged?.((payload) => {
      window.dispatchEvent(new CustomEvent('khy:sessions-changed'))
      window.dispatchEvent(new CustomEvent('khy:session-sync', { detail: payload }))
    })
  }, [])

  // 工作台的根目录：优先当前会话的 cwd，其次列表里第一个带路径的会话，
  // 都由会话真源给出（不自造默认路径，RUNTIME-001）。
  const editorRoot =
    tasks.find((t) => t.id === activeTaskId)?.workspacePath
    || tasks.find((t) => t.workspacePath)?.workspacePath
    || ''

  return (
    <div className="flex flex-col h-screen bg-background">
      <TitleBar
        onToggleSidebar={toggleSidebar}
        sidebarVisible={sidebarVisible}
        onToggleSidePane={toggleSidePane}
        sidePaneVisible={sidePaneVisible}
        onToggleTerminal={toggleTerminal}
        onToggleEditor={toggleEditorWorkbench}
        editorVisible={centerView === 'editor'}
        editorDirty={editorDirty}
        onToggleFocusMode={toggleFocusMode}
        contentColTier={contentColTier}
        onSetContentColTier={setContentColTier}
        sessionTitle={sessionTitle}
        onNewTask={handleNewTask}
        onReloadSession={onReloadSession}
        onBack={handleBack}
        onForward={handleForward}
        canBack={canBack}
        canForward={canForward}
      />
      <div className="flex flex-1 overflow-hidden">
        {/* ZCode has no narrow icon rail: one wide task panel (330px default,
            drag resizable) + main + side pane (ZC-ALIGN-002 A2/A5). */}
        {sidebarVisible && (
          <>
            <WorkspaceSidebar
              tasks={tasks}
              sessionError={sessionError}
              sessionLoading={sessionLoading}
              sessionLoadAttempt={sessionLoadAttempt}
              sessionLoadMaxAttempts={SESSION_LIST_RETRY_DELAYS_MS.length + 1}
              onReloadTasks={reloadTasks}
              activeTaskId={activeTaskId}
              onTaskSelect={handleTaskSelect}
              onNewTask={handleNewTask}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              width={sidebar.width}
              onOpenFile={openFileInEditor}
              workspaceEpoch={workspaceEpoch}
              inFlightTask={inFlightTask}
              streamingTaskId={streamingTaskId}
              streamingPhaseLabel={streamingPhaseLabel}
            />
            {/* 右缘拖拽条（workspaceSidebar.resizeSidebar）— 4px 热区 + hover 高亮握把，
                双击恢复默认宽。加宽命中区让「悬浮选中调整」更易触发。
                常态色用 border-strong：面板分界本来只有 1px 弱边框，拖拽条
                常态可见才谈得上「可拖」。握把（grip）hover 才显形 —— 4px 竖线
                本身没有任何「这里能拖」的视觉线索。 */}
            <div
              onPointerDown={(e) => sidebar.startDrag(e, 1)}
              onDoubleClick={() => sidebar.resize(SIDEBAR_WIDTH.default)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                e.preventDefault()
                sidebar.resize(sidebar.width + (e.key === 'ArrowRight' ? 16 : -16))
              }}
              tabIndex={0}
              role="separator"
              aria-orientation="vertical"
              aria-valuemin={SIDEBAR_WIDTH.min}
              aria-valuemax={SIDEBAR_WIDTH.max}
              aria-valuenow={sidebar.width}
              className={`group relative w-[4px] shrink-0 cursor-col-resize bg-border-strong transition-colors hover:bg-brand/70 active:bg-brand focus:outline-none focus:bg-brand/70 ${sidebar.dragging ? 'bg-brand' : ''}`}
              title="拖拽或按 ←/→ 调整侧边栏宽度（双击恢复默认）"
              aria-label="调整侧边栏宽度"
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1 h-8 rounded-full bg-foreground/30 opacity-0 group-hover:opacity-100 transition-opacity"
              />
            </div>
          </>
        )}
        <main className={`khy-brand-main khy-content-tier relative flex-1 overflow-auto flex flex-col ${contentColTier === 'wide' ? 'khy-content-tier--wide' : contentColTier === 'full' ? 'khy-content-tier--full' : ''}`}>
          {/* khyos 活场景：当前壁纸预设是「khyos 活场景」时挂在 main 背后的
              实时 3D 世界（webview 托管成品页，sticky 钉在视口顶部）；静态壁纸
              下整个组件卸载，不占 GPU。 */}
          <KhyosBackground />
          {/* 聊天 children 始终挂载，只切 CSS：卸载会丢会话滚动位置与草稿。
              display:contents 让外层 div 不产生布局盒，聊天布局与改动前等价。 */}
          <div className={centerView === 'editor' ? 'hidden' : 'contents'}>{children}</div>
          {/* 工作台全 lazy：Monaco 与标签状态不进首屏 chunk（CORE-LAYERS 文件数
              零容差的硬约束下，这是唯一被允许的引入方式）。首次打开后保持挂载，
              visible 只控制 CSS。 */}
          {editorMounted && (
            <Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center text-sm text-foreground-muted">
                  装载代码编辑器（本地 Monaco chunk，不发起网络请求）…
                </div>
              }
            >
              <EditorWorkbench
                visible={centerView === 'editor'}
                request={editorRequest}
                rootPath={editorRoot}
                onDirtyChange={setEditorDirty}
                onBackToChat={() => setCenterView('chat')}
              />
            </Suspense>
          )}
        </main>
        {/* 左缘拖拽条（sidePane.restoreSize；双击恢复默认宽）。SidePane 本身
            始终挂载——其 Ctrl+Alt+B / Ctrl+J 快捷键注册在 visible 闸门之前，
            条件挂载会让隐藏态丢快捷键 */}
        {sidePaneVisible && (
          <div
            onPointerDown={(e) => sidePaneSize.startDrag(e, -1)}
            onDoubleClick={() => sidePaneSize.resize(SIDEPANE_WIDTH.default)}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
              e.preventDefault()
              sidePaneSize.resize(sidePaneSize.width + (e.key === 'ArrowLeft' ? 16 : -16))
            }}
            tabIndex={0}
            role="separator"
            aria-orientation="vertical"
            aria-valuemin={SIDEPANE_WIDTH.min}
            aria-valuemax={SIDEPANE_WIDTH.max}
            aria-valuenow={sidePaneSize.width}
            className={`group relative w-[4px] shrink-0 cursor-col-resize bg-border-strong transition-colors hover:bg-brand/70 active:bg-brand focus:outline-none focus:bg-brand/70 ${sidePaneSize.dragging ? 'bg-brand' : ''}`}
            title="拖拽或按 ←/→ 调整面板宽度（双击恢复默认）"
            aria-label="调整面板宽度"
          >
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1 h-8 rounded-full bg-foreground/30 opacity-0 group-hover:opacity-100 transition-opacity"
            />
          </div>
        )}
        <SidePane
          visible={sidePaneVisible}
          tabs={paneTabs}
          activeTabId={activePaneTabId}
          hasSessions={tasks.length > 0}
          width={sidePaneSize.width}
          onOpenTab={openPaneTab}
          onOpenFile={openFileTab}
          onTabSelect={handleTabSelect}
          onTabClose={handleTabClose}
          onFileDirty={handleFileDirty}
          onToggle={toggleSidePane}
          onClose={handleSidePaneClose}
        />
        {/* 未保存更改确认（内置编辑器）：取消 = 留在原标签；放弃更改 = 继续
            关闭/切换。Ctrl+S 的提示写在正文里 —— 拦截的目的就是让人来得及保存。 */}
        {pendingUnsaved && (
          <>
            <div className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" onClick={cancelUnsaved} />
            <div
              ref={unsavedDialogRef}
              className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-50 w-[400px] rounded-lg border border-border bg-popover shadow-2xl"
              role="dialog"
              aria-modal="true"
              aria-label="未保存更改"
            >
              <div className="px-4 py-3 border-b border-border">
                <h2 className="text-sm font-semibold text-foreground">未保存更改</h2>
              </div>
              <div className="px-4 py-4 space-y-3">
                <p className="text-sm text-foreground leading-relaxed">
                  {(() => {
                    const tab = paneTabs.find((t) => t.id === pendingUnsaved.tabId)
                    return `「${tab?.title || '当前文件'}」有未保存的更改。`
                  })()}
                </p>
                <p className="text-xs text-foreground-muted leading-relaxed">
                  按 Ctrl+S 可先保存；放弃更改将丢失自上次保存以来的修改。
                </p>
              </div>
              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border">
                <button
                  ref={unsavedCancelRef}
                  onClick={cancelUnsaved}
                  className="px-3 py-1.5 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors"
                >
                  取消
                </button>
                <button
                  onClick={() => {
                    const action = pendingUnsaved
                    setPendingUnsaved(null)
                    if (!action) return
                    // 先清脏点再执行：不清的话 closeTabNow 之后的脏检查
                    // （或编辑器卸载前的最后一次回调）会把确认框再拉起来。
                    const tab = paneTabs.find((t) => t.id === action.tabId)
                    if (tab?.filePath) handleFileDirty(tab.filePath, false)
                    if (action.kind === 'close') {
                      closeTabNow(action.tabId)
                    } else {
                      setActivePaneTabId(action.nextId)
                    }
                  }}
                  className="px-3 py-1.5 rounded-md text-xs bg-destructive/15 text-destructive hover:bg-destructive/25 transition-colors"
                >
                  放弃更改并继续
                </button>
              </div>
            </div>
          </>
        )}
      </div>
      {/* No bottom status bar: real ZCode keeps account/remote/settings in the
          sidebar footer (ZC-ALIGN-002 C 区); model/mode/usage live in the
          Composer tool row (E5b).
          剥洋葱 · 视觉侧第三刀：命令面板按需加载 —— 条件渲染 + Suspense。 */}
      {commandCenterOpen && (
        <Suspense fallback={null}>
          <CommandCenter
            visible={commandCenterOpen}
            onClose={onCommandCenterClose}
            onPanelAction={handlePanelAction}
            // 会话状态的主人是本组件：新建任务要连 activeTaskId 与导航历史一起重置，
            // 只清消息是不够的。所以面板的「新建任务」接到 handleNewTask，而不是 App
            // 层的 handleNewTask（[DESIGN-ARCH-125] P-03）。
            onNewTask={handleNewTask}
            onReloadSession={onReloadSession}
          />
        </Suspense>
      )}
      {/* 桌宠：'window' 模式下是工作区里的悬浮卡片（z-40，不抢点击）；
          默认的 'desktop' 模式由主进程起独立透明窗，这里什么都不挂 ——
          两种形态同时出现就是两只宠物，用户只该看到一只。 */}
      {petReady && petMode === 'window' && (
        <Suspense fallback={null}>
          <KhyPet />
        </Suspense>
      )}
    </div>
  )
}

/**
 * 「正在进行的对话」那一行的占位 id。新会话的 id 要等 host 收尾才铸出来，
 * 在那之前侧栏用这个 id 把当前这轮聊的内容显示出来（不可点、不可拖）。
 */
export const IN_FLIGHT_TASK_ID = '__in_flight__'

// Task shape consumed by WorkspaceSidebar (subset of the slice interface).
interface WorkspaceSidebarTask {
  id: string
  title: string
  workspacePath: string
  createdAt: number
  updatedAt: number
  archived: boolean
  /**
   * 首条用户消息。标题字段常常不是用户真正问的那句话（快照 title 为空时回退到它，
   * 但 title 是注入提示词或旧标题时就完全不沾边）—— 搜索据此多一条命中路径，
   * 否则「搜 github」找不到一条标题写着「[结构化提示词] …」的会话。
   */
  firstUserMessage?: string
  /**
   * 正在进行的对话：它的快照要等这一轮收尾才落盘，在那之前列表里没有它。
   * 侧栏据此把这行画成「进行中」，并且刷新后用真会话把它换掉。
   */
  inFlight?: boolean
}
