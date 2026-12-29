// khy-canary: Khy-20261102-275-8ES7T4ZF
import { useState, useEffect, useCallback, useRef, Suspense, lazy } from 'react'
import { AppLayout } from './components/layout/AppLayout'
import { MessageList } from './components/message/MessageBubble'
import { Composer } from './components/composer/Composer'
import { WorkspacePicker } from './components/workspace/WorkspacePicker'
import { GoalBanner } from './components/message/GoalBanner'
import { AppHeader } from './components/message/AppHeader'
import { ToastContainer } from './components/ui/ToastContainer'
import { ErrorBoundary } from './components/ui/ErrorBoundary'
import { store, useAppSelector } from './state/store'
import {
  clearMessages, setMessages, setCurrentSession,
  applyDesktopTranscriptEvent, setDesktopTranscriptSessionId,
  setMessageTimeline,
  sessionLoadStarted, sessionLoadSucceeded, sessionLoadFailed,
  setTurnPhase,
  type Message, type TurnPhase,
} from './state/messageSlice'
import { addToast } from './state/toastSlice'
import { startToolExecution, updateToolExecution, recordAffectedFiles, cancelToolExecution, clearExecutions, hydrateToolExecutions } from './state/toolExecutionSlice'
import type { ToolExecution } from './state/toolExecutionSlice'
import { sanitizeToolDiff, type ToolDiff } from '../shared/toolDiff'
import {
  normalizeDesktopChunk,
  projectDesktopTranscript,
} from '../shared/desktopTranscript'
import type { DesktopTimelineItem, DesktopTurnTranscript } from '../shared/desktopTranscript'
import {
  sanitizeDesktopMessageForDisplay,
  sanitizeDesktopToolInput,
  sanitizeDesktopToolResultText,
  sanitizeSessionTitle,
} from '../shared/desktopDisplaySafety'
import { loadTheme, subscribeToTheme, loadMessageFontSize } from './theme/theme'
import { loadBackground } from './theme/background'
import { getModelOptionLabel, loadPersistedModelSelection, reconcileModelSelection, useModelCatalog, chooseModel, pickDefaultModelId, selectModel, useSelectedModel, getModelIdentityView, ensureModelIdentityBaseline, recordModelIdentityBaseline } from './utils/useModelCatalog'
import { buildControlEcho } from './utils/controlEcho'
import { AGENT_MODES, DEFAULT_AGENT_MODE } from './components/composer/ModeSelector'
import { openWorkspace } from './utils/openWorkspace'
import { resolveDesktopAction } from './shared/keymap'
import { SESSION_LOAD_TIMEOUT_MS } from './components/message/sessionLoad'
import {
  denyCollaborationRequest,
  isCanonicalCollaborationRequest,
  parseControlResponseAck,
  type CollaborationRequest,
  type ControlRequestPayload,
  type ControlResponseAck,
} from '../shared/collaboration'

// 文件路径比对：host 给的是写盘后回读的绝对路径，工具参数里可能是相对路径。
// 统一分隔符后按「完全相等或后缀相等」认同一文件 —— 不做 basename 模糊匹配，
// 同名不同目录的文件不能互相顶替。
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  return x === y || x.endsWith('/' + y) || y.endsWith('/' + x)
}

// 剥洋葱 · 视觉侧第一刀：低频全屏页面按需加载。
//
// 【为什么】这三页是「全屏替换分支」——只在特定路由（#/settings、#/automations、
// #/key-manager）下渲染，一天可能开不了一次。此前静态 import，用户不进去，
// 它们的代码照样进首屏 bundle。这是逻辑侧「能力放错层导致重量前置」的同构病例。
//
// 【实测收益】App.tsx 首屏冷闭包 73 文件 / 19385 行 → 见守卫
// `core/scripts/ci/check-core-layers.js` 的 visual-budget 读数。
// 三个页面共 26 文件 / 7710 行（占冷闭包 39.8%）已移出首屏路径。
//
// 【行为不变】每个分支原本就在命中时才渲染；改为 lazy 后首次进入该路由会多
// 一次异步加载，由 Suspense 的 fallback 承接（与既有 ErrorBoundary 并列，
// 加载失败仍由 ErrorBoundary 兜底）。
const KeyManagerPage = lazy(() =>
  import('./components/keyManager/KeyManagerPage').then((m) => ({ default: m.KeyManagerPage }))
)
const SettingsPage = lazy(() =>
  import('./components/settings/SettingsPage').then((m) => ({ default: m.SettingsPage }))
)
const AutomationsPage = lazy(() =>
  import('./components/automations/AutomationsPage').then((m) => ({ default: m.AutomationsPage }))
)
const EnvironmentsPage = lazy(() =>
  import('./components/environments/EnvironmentsPage').then((m) => ({ default: m.EnvironmentsPage }))
)
// 模型管理页（#/model-manager）：受管模型列表（Card.models[]/defaultModel 的
// 派生视图）+ 一键应用到 Claude Code。同属「全屏替换分支」低频页，按需加载；
// 侧栏入口走主窗整屏渲染，独立窗口入口（Ctrl+Shift+M / 窗口菜单）由 main 的
// models:openWindow 创建。导出名 ModelsPage 与路由名 model-manager 按
// pinnedContract 钉的接；页面文件由页面 track 建在 components/modelManager/。
const ModelsPage = lazy(() =>
  import('./components/modelManager/ModelsPage').then((m) => ({ default: m.ModelsPage }))
)
// API 测试记录（#/api-tests）：独立管理面，测试记录与会话物理分离。
// 同属「全屏替换分支」低频页，按需加载；侧栏入口见 WorkspaceSidebar。
const ApiTestsPage = lazy(() =>
  import('./components/apiTests/ApiTestsPage').then((m) => ({ default: m.ApiTestsPage }))
)
// 智能整理中心（#/organizer）：本地规则扫描历史会话，零 AI / 零 Token。
const ChatOrganizerPage = lazy(() =>
  import('./components/organizer/ChatOrganizerPage').then((m) => ({ default: m.ChatOrganizerPage }))
)
// Agent Hive（#/agent-hive）：多会话房间聚合视图（dsh-go 方案阶段 3）。
const AgentHivePage = lazy(() =>
  import('./components/agentHive/AgentHivePage').then((m) => ({ default: m.AgentHivePage }))
)

// 剥洋葱 · 视觉侧第四刀：ToolExecutionPanel 曾在本层按需加载。
// 2026-11-04 挪进 MessageBubble —— 它此前是挂在消息列表上方的全局块，与提问
// 不对应、切换会话还会跟着显示；现在按归属消息渲染在对应回复内部，仍由
// MessageBubble 动态 import（不在首屏冷闭包内）。
//
// 2026-11-01：同刀切过的 ContextUsagePanel（月配额「Token 用量（本月配额）」
// 面板）已按用户要求**整体删除** —— 该面板是复刻端自造的展示件（ZCode 原版
// 没有独立的月配额面板，用量只在 Composer「上下文已用/总量」按钮与设置页
// 「使用统计」里），长期挂在消息流底部纯属视觉噪音。

// 剥洋葱 · 视觉侧第五刀：两个「有内容才显示」的浮层按需加载。
//
// 扫出全部 `{cond && <Comp/>}` 形态的条件渲染组件后逐个量传递重量：
//   DiffSummary      2 文件 / 493 行  · 无副作用  → 切
//   ElicitationPanel 1 文件 / 151 行  · 无副作用  → 切
//   MessageBubble   14 文件 / 2602 行 · 无副作用  → **不切**（它是消息列表主体，
//                                                 拆它等于把首屏主体拆掉）
//   ModeSelector / TitleBar                        → **不切**（第三条判据不过：
//                                                 有 useEffect / addEventListener /
//                                                 window.*，条件挂载会漏订阅）
const DiffSummary = lazy(() =>
  import('./components/message/DiffViewer').then((m) => ({ default: m.DiffSummary }))
)
const ElicitationPanel = lazy(() =>
  import('./components/message/ElicitationPanel').then((m) => ({ default: m.ElicitationPanel }))
)

// 当前选中模型的展示名不再有静态字面量兜底（P3-7④ 移除 GLM-5.3-Flash 品牌
// 残留）：经 useModelCatalog 的全量选项表（静态 presets + 动态 adapter 模型）
// 解析 label；未选择或选项未就绪时显示占位符「选择模型」（ZCode 同源 i18n
// chat.toolbar.model.label 语义）。

// 人在环请求（P1）：toolUseLoop 的 onControlRequest 经 main 中继而来。
type ControlRequest = {
  id: string
  requestId: string
  request: ControlRequestPayload
  /** 旧宿主形状保留，供兼容卡片与回显解码。 */
  legacyRequest?: ControlRequestPayload
  /** 审批卡的写前红绿 diff（host 计算，仅展示用，不进 canonical 协议）。 */
  previewDiff?: ToolDiff
}

type PendingControl = {
  request: ControlRequest
  status: 'pending' | 'submitting' | 'rejected' | 'expired'
  response?: unknown
  error?: string
}

type ControlCard = {
  kind: 'approval' | 'question'
  questions: { id: string; question: string; options: string[]; allowCustom: boolean }[]
}

// 把 control_request 归一成 ElicitationPanel 的 questions 形状。两类请求：
// - AskUserQuestion：问题卡，答案经 updatedInput.answers 回传给工具；
// - 审批（guardApproval 软守卫 / Stage 7 requestPermission / shell 审批）：
//   三选一映射 behavior（allow / allow-always / deny，后端 _decisionFromControl 解码）。
function buildControlCard(req: ControlRequest): ControlCard {
  const legacy = req.legacyRequest && !isCanonicalCollaborationRequest(req.legacyRequest)
    ? req.legacyRequest
    : !isCanonicalCollaborationRequest(req.request)
      ? req.request
      : { tool_name: '', input: {} }
  const toolName = String(legacy.tool_name || '')
  const input = legacy.input || {}
  if (toolName === 'AskUserQuestion' && Array.isArray(input.questions)) {
    return {
      kind: 'question',
      questions: (input.questions as { question?: unknown; options?: unknown }[]).map((q) => ({
        id: String(q.question || ''),
        question: String(q.question || ''),
        options: Array.isArray(q.options) ? (q.options as unknown[]).map(String) : [],
        allowCustom: true,
      })),
    }
  }
  const reason = String(input._guardReason || input.reason || '')
  const detail =
    typeof input.command === 'string' ? String(input.command) : JSON.stringify(input).slice(0, 200)
  // 外部智能体委派（tool_name='external_delegation'）自带一句完整中文问句
  // （delegationGate 的 input.question，含渠道名与费用/权限后果）；直接用它，
  // 否则卡片会退化成「允许 Agent 执行 external_delegation？」，用户看不出在批什么。
  const askSentence =
    typeof (input as { question?: unknown }).question === 'string'
      ? String((input as { question?: unknown }).question).trim()
      : ''
  return {
    kind: 'approval',
    questions: [
      {
        id: 'decision',
        question:
          askSentence ||
          `允许 Agent 执行 ${toolName || '未知工具'}？${reason ? `（${reason}）` : ''} 目标：${detail}`,
        options: ['允许本次', '始终允许', '拒绝'],
        allowCustom: false,
      },
    ],
  }
}

// ZCode has no login/welcome gate: the app boots straight into the IDE layout
// (ZC-ALIGN-002 E 区). Login lives in Settings → 账号 (login.* namespace) —
// LoginPage stays in components/auth for that future entry point.

export default function App() {
  const [goal, setGoal] = useState<string | undefined>()
  const [commandCenterOpen, setCommandCenterOpen] = useState(false)
  const [thoughtLevel, setThoughtLevel] = useState('max')
  // P3-7：当前选中模型（providerPresets 真源选项 id，如 `agnes` / `agnes/<model>`）。
  // P3-7②：启动时经 settingsStore 恢复持久化选中态，未持久化时为空
  // （不再静态兜底品牌模型名）。
  // P0-2：真源上移到 useModelCatalog 的模块级存储（useSelectedModel）——
  // composer 的模型下拉与空态引导的主行动按钮共用同一份选中态，任一侧
  // 改选另一侧立刻可见；不再在 App 里持有第二份 useState。
  const selectedModel = useSelectedModel()
  // 模式选择器（ZCode G0b「切换模式」）：启动时从 settings 恢复，切换即落盘。
  const [agentMode, setAgentMode] = useState(DEFAULT_AGENT_MODE)
  // 空态（新任务首页）快捷卡片填入 composer 的预置 prompt；
  // composer 消费后置 null 复位，保证同一 prompt 可重复触发（ZCode 首页卡片语义）。
  const [composerPrefill, setComposerPrefill] = useState<string | null>(null)
  // Real workspace root from main (replaces hardcoded demo path, Rule 1)
  const [workspacePath, setWorkspacePath] = useState('')

  // P3-7②：启动时恢复持久化的模型选中态（settingsStore）。旧 id 对应的
  // provider 已不存在时保留该 id——AppHeader/Composer 的 label 解析（
  // getModelOptionLabel）会退化到占位符，不会出现裸 id 或品牌残留。
  // P0-2：恢复结果同时进 persistedIdRef / persistedModelLoaded——首屏自动
  // 选择要等它落地，否则会在持久化恢复前抢先选中清单首项，把用户的旧偏好
  // 冲掉（竞态：选项表采集与 settings 恢复是两条独立的异步链）。
  const persistedIdRef = useRef<string | null>(null)
  const [persistedModelLoaded, setPersistedModelLoaded] = useState(false)
  useEffect(() => {
    void loadPersistedModelSelection().then((id) => {
      persistedIdRef.current = id
      setPersistedModelLoaded(true)
      // 只置状态不回写：值本来就在 settings.json 里（selectModel 不落盘）
      if (id) selectModel(id)
    })
    // 模式恢复（settings.desktopAgentMode）——P3-9① 兼容性：旧落盘值
    // 'default'（表外 id，渲染时退化首项「变更前确认」）与当前 4 项表
    // 不一致，回退到新默认值「完全访问」（ZCode 同源 i18n 实测值）。
    const api = (window as unknown as { __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } }).__KHYOS__
    void api?.getSettings?.().then((s) => {
      const m = s?.desktopAgentMode
      const valid = typeof m === 'string' && AGENT_MODES.some((x) => x.id === m)
      setAgentMode(valid ? m : DEFAULT_AGENT_MODE)
    }).catch(() => {})
  }, [])

  const catalog = useModelCatalog()
  // 选项表就绪后只做对账，**不改选**。miss 的原因可能是上游改名/下架，也可能
  // 只是本次探测没返回它（采集叶会跑后台深测，且采集为空时 host 回退静态目录，
  // 两套 id 互不相交）。这两种情况都不是用户改主意的证据：自动落到 options[0]
  // 并写回 settings，会把选中态永久钉在一个碰巧排第一、且往往没配好的模型上——
  // 下次启动再跳一次，正是「每次选好下次就跳到其他不可用模型」的成因。
  // 保留原 id 后，Composer 只在选项表查得到时才钉网关（resolveModelPins），
  // 查不到就走网关默认通道，不会把已消失的模型钉进请求。
  const staleNotifiedRef = useRef('')
  useEffect(() => {
    if (catalog.loading || !selectedModel || catalog.options.length === 0) return
    const state = reconcileModelSelection(selectedModel, catalog.options)
    if (state.known) {
      staleNotifiedRef.current = ''
      // 旧选中钉在本地 CLI 行上（如 commandcode/reflection/beam-contributor:free），
      // 同源去重后该模型由 HTTP 池行直连提供。沿用等价迁移到池行并落盘，否则旧 id
      // 变成未知项、用户重选前发请求又可能落回 CLI 委派（2026-12-15）。
      if (state.migratedFrom) {
        const targetLabel = getModelOptionLabel(state.id, catalog.options) || state.id
        void chooseModel(state.id).then((res) => {
          store.dispatch(
            addToast({
              type: res.ok ? 'info' : 'error',
              title: res.ok
                ? `已把「${targetLabel}」从本地 CLI 行切到 API 池直连`
                : `已切到 API 池直连，但保存选择失败：${res.error || '未知错误'}`,
              description: '该模型由同端点的 HTTP 池提供，发送不再走外部智能体委派审批。',
            })
          )
        })
      }
      return
    }
    if (staleNotifiedRef.current === state.id) return
    staleNotifiedRef.current = state.id
    store.dispatch(addToast({
      type: 'info',
      title: `上次选中的模型 ${state.id} 当前不可用（未自动切换）`,
      description: '上游可能改名或下架，或本次探测未返回它。请点底部模型按钮重新选择；原选择已保留，不会写入其他模型。',
    }))
  }, [catalog.loading, catalog.options, selectedModel])
  // P0-2：首屏自动选择。持久化已恢复 + 选项表就绪 + **从未选中**时，选一个
  // 默认模型并落盘——首屏不再停在「选择模型」占位、面对一个不能用的输入框。
  // 只补「未选中」这一态：持久化 id 失效（上游改名/下架）时 selectedModel 非空，
  // 走上面的 stale 对账（保留原值 + toast 说明），不自动改选——自动落到首项
  // 正是「下次跳到其他不可用模型」的成因。选择依据见 pickDefaultModelId：
  // 已存偏好优先，否则清单第一项；落盘走 chooseModel（settingsStore 既有通道，
  // fail-soft）。toast 只提示一次（info，自洽成句）。
  const autoSelectNotifiedRef = useRef(false)
  useEffect(() => {
    if (autoSelectNotifiedRef.current) return
    if (!persistedModelLoaded || catalog.loading || selectedModel || catalog.options.length === 0) return
    const id = pickDefaultModelId(persistedIdRef.current, catalog.options)
    if (!id) return
    autoSelectNotifiedRef.current = true
    const label = getModelOptionLabel(id, catalog.options) || id
    chooseModel(id)
    store.dispatch(addToast({
      type: 'info',
      title: `已自动选择模型「${label}」，可随时点击模型按钮更换`,
    }))
  }, [persistedModelLoaded, catalog.loading, catalog.options, selectedModel])
  // P3-7④：选中模型展示名 = 选项表 label 解析；未选中时退化为占位符。
  const modelDisplayName = getModelOptionLabel(selectedModel, catalog.options) || '选择模型'
  // 模型身份单一真源（阶段 2）：顶栏/输入区都展示「别名 + 真实模型 + tier」。
  const modelIdentity = getModelIdentityView(selectedModel, catalog.options)
  useEffect(() => {
    if (!selectedModel || catalog.options.length === 0) return
    ensureModelIdentityBaseline(selectedModel, catalog.options)
  }, [selectedModel, catalog.options])

  // 选中模型变更：chooseModel = 模块存储状态 + 持久化（P3-7②，settingsStore
  // 原子写）。落盘失败不再静默——否则重启后回到旧模型，用户只会以为
  // 「选中的和实际用的不是一个」，却没有任何线索（2026-12-10 实测）。
  const handleModelChange = useCallback((id: string) => {
    // 选中的那一刻记下映射基线：发送前用它检测「解析目标变了/档位降了」并要求确认。
    recordModelIdentityBaseline(id, catalog.options)
    void chooseModel(id).then((res) => {
      if (!res.ok && res.error) {
        store.dispatch(addToast({ type: 'error', title: res.error }))
      }
    })
  }, [catalog.options])

  // 模式变更：状态 + 持久化（settings.desktopAgentMode）
  const handleModeChange = useCallback((mode: string) => {
    setAgentMode(mode)
    const api = (window as unknown as { __KHYOS__?: { setSetting?: (k: string, v: unknown) => Promise<void> } }).__KHYOS__
    void api?.setSetting?.('desktopAgentMode', mode).catch(() => {})
  }, [])

  // 会话消息数（Redux）——用于决定 Token 用量面板是否渲染（P3-6：ZCode 空态
  // 不显示用量区段）；currentSessionId 替换 AppHeader 的硬编码会话 ID。
  const messageCount = useAppSelector((s: { message: { messages: unknown[] } }) => s.message.messages.length)
  const currentSessionId = useAppSelector((s: { message: { currentSessionId: string | null } }) => s.message.currentSessionId)
  // 选中会话的标题（TitleBar 会话 tab 头，ZCode D5）；空 = 「新任务」。
  const [sessionTitle, setSessionTitle] = useState('')
  // 选中会话的真实落盘路径（AppHeader 复制路径/复制 JSONL 路径用，来自后端
  // sessionPersistence.jsonlPathFor，不是前端拼造的路径）。
  const [sessionJsonlPath, setSessionJsonlPath] = useState('')

  // 会话加载请求令牌：只有**最近一次**发起的加载允许写回状态。点 A 立刻点 B
  // 时，A 的迟到响应不能把 B 的消息区覆盖成 A 的内容；「新建任务」也要作废
  // 在途请求，否则旧会话的内容会掉进新任务首页。
  const loadTokenRef = useRef(0)
  // 桌面端自身回合收尾时记一笔（id + 时间），文件监听稍后到达时据此跳过
  // 「外部续写」静默重载，避免每轮结束都重复拉一次。
  const lastLocalWriteRef = useRef<{ id: string; at: number }>({ id: '', at: 0 })

  // 会话内容加载：点侧栏任务 / 「重载会话」都走这里。此前 onTaskSelect 只把
  // 高亮和 sessionId 换掉、消息流不动，点会话等于没反应（ZC-ALIGN-001 §2 A2）。
  //
  // 加载态的唯一真源是 messageSlice：发起时置位，成功与失败**都**复位。
  // 失败必须留下可见痕迹（错误态 + toast），不能只剩空态。
  // opts.silent：终端/其他进程改了当前会话时的后台刷新 —— 不显示加载骨架、
  // 不清空工具面板、成功不弹 toast；失败只提示一次。
  const loadSessionMessages = useCallback((sessionId: string, opts: { silent?: boolean } = {}) => {
    const silent = opts.silent === true
    const api = (window as unknown as {
      __KHYOS__?: { loadSession?: (id: string) => Promise<{ ok: boolean; title?: string; jsonlPath?: string; messages?: { role?: string; content?: unknown; timestamp?: number; reasoning?: string; transcript?: DesktopTurnTranscript; timeline?: DesktopTimelineItem[]; tools?: { name?: string; input?: Record<string, unknown>; status?: string; result?: string; error?: string }[] }[]; error?: string }> }
    }).__KHYOS__
    const token = ++loadTokenRef.current
    // 工具执行 / 文件改动属于会话，不属于屏幕：换会话必须一起清掉，否则
    // 上一个会话的过程块会挂在新会话的消息区下面。静默刷新同一个会话时保留。
    if (!silent) {
      store.dispatch(clearExecutions())
      store.dispatch(sessionLoadStarted())
    }

    // 安全网（正常路径不依赖）：preload 的 IPC 没有自带超时，host 挂死时
    // promise 永不 settle。成功/失败两条路径都会走 finish() 清掉它；只有
    // 「什么都没回来」时它才兜底，且兜底是**显式失败**而不是无声收起骨架。
    let settled = false
    const timer = window.setTimeout(() => {
      if (settled || token !== loadTokenRef.current) return
      settled = true
      if (silent) return
      const reason = `会话内容加载超时（${Math.round(SESSION_LOAD_TIMEOUT_MS / 1000)} 秒无响应），host 进程可能已失去响应`
      store.dispatch(sessionLoadFailed({ sessionId, reason }))
      store.dispatch(addToast({ type: 'error', title: '会话内容加载超时，请重试' }))
    }, SESSION_LOAD_TIMEOUT_MS)
    const finish = () => {
      settled = true
      window.clearTimeout(timer)
    }
    // 失败：置错误态（消息区渲染显式错误面板）+ toast 提示，两条都是用户可见的。
    const fail = (reason: string) => {
      if (token !== loadTokenRef.current) return
      if (silent) {
        store.dispatch(addToast({ type: 'error', title: `会话外部更新同步失败：${reason}` }))
        return
      }
      store.dispatch(sessionLoadFailed({ sessionId, reason }))
      store.dispatch(addToast({ type: 'error', title: reason }))
    }

    if (!api?.loadSession) {
      finish()
      fail('会话加载不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    api.loadSession(sessionId).then((res) => {
      finish()
      if (token !== loadTokenRef.current) return
      if (!res?.ok) {
        fail(res?.error || '会话内容读取失败：host 进程无响应，请重启应用')
        return
      }
      // 系统提示词泄漏修复:持久化 transcript 里的用户轮是后端编排层增强过的
      // `currentMessage`(工具循环把 [SYSTEM: …] 转向块拼进去后才入历史)。
      // 渲染层只应显示用户真正说的话 —— 剥掉注入块;整条都是注入的合成用户轮
      // (如任务收尾催办)直接丢弃,不留空泡。模型上下文不受影响(那只读原始历史)。

      // 存档里的工具过程（host 按 tool_use/tool_result 配对后随消息返回）灌回
      // 执行面板：重开旧会话时，动作过程仍挂在产生它的那条助手消息下面。
      const restoredTools: ToolExecution[] = []
      const loaded: Message[] = (res.messages || [])
        .map((m, i): Message | null => {
          const safe = sanitizeDesktopMessageForDisplay(m)
          const transcript = m.transcript && typeof m.transcript === 'object'
            ? m.transcript as DesktopTurnTranscript
            : undefined
          const projection = transcript ? projectDesktopTranscript(transcript) : null
          // 转录投影优先：它是唯一带红绿 diff 的存档形态（diff 随 tool 事件持久化）。
          // 只有完全没有转录的回合（网页/旧客户端写入的存档）才退回 JSONL 的扁平 tools。
          const projectedTools = projection?.tools || []
          const restoredMessageTools = projectedTools.length > 0
            ? projectedTools
            : (m.tools || []).map((tool) => ({
                name: tool.name,
                input: tool.input && typeof tool.input === 'object' ? tool.input : {},
                status: tool.status,
                result: tool.result,
                error: tool.error,
                diff: undefined,
              }))
          if (safe.hidden && !transcript && restoredMessageTools.length === 0) return null
          for (const [k, t] of restoredMessageTools.entries()) {
            const safeInput = sanitizeDesktopToolInput(t.name || '', t.input)
            restoredTools.push({
              id: `h_${sessionId}_${i}_tool_${k}`,
              name: t.name || '工具',
              input: (safeInput && typeof safeInput === 'object' ? safeInput : {}) as Record<string, unknown>,
              status: t.status === 'error' ? 'error' : t.status === 'cancelled' || t.status === 'running' ? 'cancelled' : 'success',
              result: t.result !== undefined ? sanitizeDesktopToolResultText(t.result) : undefined,
              error: t.error !== undefined ? sanitizeDesktopToolResultText(t.error) : undefined,
              diff: t.diff,
              startedAt: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
              requiresConfirmation: false,
              messageId: `h_${sessionId}_${i}`,
            })
          }
          return {
            id: `h_${sessionId}_${i}`,
            role: safe.role === 'assistant' ? 'assistant' : 'user',
            content: projection?.content ?? safe.content,
            timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
            status: 'complete' as const,
            reasoning: projection?.reasoning ?? safe.reasoning,
            ...(transcript ? { transcript } : {}),
            ...(Array.isArray(m.timeline) ? { timeline: m.timeline } : {}),
          }
        })
        .filter((m): m is Message => m !== null && (m.role !== 'user' || m.content !== ''))
      store.dispatch(setMessages({ sessionId, messages: loaded }))
      store.dispatch(hydrateToolExecutions(restoredTools))
      store.dispatch(sessionLoadSucceeded())
      setSessionTitle(res.title ? sanitizeSessionTitle(res.title, '') : '')
      setSessionJsonlPath(res.jsonlPath || '')
      if (!silent) store.dispatch(addToast({ type: 'info', title: `已加载会话内容：${loaded.length} 条消息` }))
    }).catch((err: unknown) => {
      finish()
      fail(`会话内容读取失败：${String(err)}，请重启应用后重试`)
    })
  }, [])

  const handleTaskSelect = useCallback((id: string) => {
    loadSessionMessages(id)
  }, [loadSessionMessages])

  // Hash routing: #/key-manager (standalone window), #/settings[/<page>]
  // (full-screen settings), #/automations.
  const [route, setRoute] = useState(() => window.location.hash.replace(/^#\/?/, ''))
  useEffect(() => {
    const onHash = () => setRoute(window.location.hash.replace(/^#\/?/, ''))
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const keyManager = route === 'key-manager'
  // Prefix match: the sidebar 插件市场 button deep-links to #/settings/plugins,
  // and SettingsPage reads the suffix to pick its start page. An exact
  // `=== 'settings'` test silently dropped that deep link back to the
  // workspace, so the button looked dead (ZC-ALIGN-001 §2 A2).
  const settings = route === 'settings' || route.startsWith('settings/')
  const automations = route === 'automations'
  const environments = route === 'environments'
  // 模型管理（受管模型列表）。路由名刻意不叫 'models'：设置页 nav id
  // 'models' 与深链 #/settings/models 已被 KeyManagerPage 内嵌态占用。
  // 前缀匹配而非全等：独立管理窗（frame:false）加载的是
  // `#/model-manager?window=models`（modelsWindow.ts MODELS_WINDOW_QUERY），
  // 查询段不进 route 名但必须仍命中本分支。
  const models = route === 'model-manager' || route.startsWith('model-manager?')
  // API 测试记录页（#/api-tests）。独立数据面，不参与会话/分组导航。
  const apiTests = route === 'api-tests'
  // 智能整理中心（#/organizer）。本地规则扫描 + 归档/撤销，零 AI。
  const organizer = route === 'organizer'
  // Agent Hive（#/agent-hive）：多会话房间聚合视图（阶段 3）。
  const agentHive = route === 'agent-hive'
  // 本窗是不是那个独立的无框模型管理窗。侧栏入口在主窗走同一 hash 的整屏分支，
  // 那边有 TitleBar/侧栏可返回；独立窗两者都没有且 frame:false 连系统关闭钮都没，
  // 所以 ModelsPage 的 ✕ / 「返回工作区」要不要渲染，全看这个标志是不是真的。
  const modelsStandalone = (() => {
    const q = window.location.hash.replace(/^#\/?/, '').split('?')[1] || ''
    return new URLSearchParams(q).get('window') === 'models'
  })()

  // 侧栏「搜索」按钮派发的事件 → 打开命令中心（与 Ctrl+K 同一入口）
  useEffect(() => {
    const onOpen = () => setCommandCenterOpen(true)
    window.addEventListener('khy:open-command-center', onOpen)
    return () => window.removeEventListener('khy:open-command-center', onOpen)
  }, [])

  // 主题 + 消息字体大小 + 品牌背景：启动时从主进程加载持久化值并应用到 <html>
  useEffect(() => {
    loadTheme()
    void loadMessageFontSize()
    void loadBackground()
    return subscribeToTheme()
  }, [])

  // Workspace root: 单一真源是 main 的 getWorkspaceRoot()（settings.desktopWorkspacePath
  // → process.cwd() 回落）。挂载拉一次，并订阅 khy:workspace-changed 重拉 ——
  // 此前只在挂载时拉（deps 为空数组），切工作空间后 AppHeader 仍显示旧根：TitleBar
  // 与 AppLayout 各自刷新，唯独 App 层没订阅（[DESIGN-ARCH-125] §9 待核实项 #1）。
  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: { getWorkspacePath?: () => Promise<string> }
    }).__KHYOS__
    const load = () => {
      api?.getWorkspacePath?.().then((p) => {
        if (typeof p === 'string' && p) setWorkspacePath(p)
      }).catch(() => {})
    }
    load()
    window.addEventListener('khy:workspace-changed', load)
    return () => window.removeEventListener('khy:workspace-changed', load)
  }, [])

  // 「显示思考过程」（settings.showReasoning）：聊天视图里思维链折叠块的显隐。
  //
  // 单一真源在主进程 settings.json（renderer 侧不放第二份持久化状态），这里只在
  // 挂载时、以及从设置页返回时重读 —— 设置页是本函数体内的整屏提前 return，
  // 进入时消息区整棵子树卸载、离开时重挂载，所以把路由布尔作为唯一 dep 即可
  // 在返回时拿到新值。settings:set 之后没有广播事件（main 侧只对 CUA_GATE_KEYS
  // 做写后副作用），故不追求设置页打开期间的实时刷新。
  //
  // 缺省 true：读不到设置（preload 未注入 / IPC 失败）时一律显示，与
  // GeneralSettings 的 `settings.showReasoning !== false` 同一口径。
  const [showReasoning, setShowReasoning] = useState(true)
  useEffect(() => {
    // 设置页打开期间不读：那是 SettingsPage 自己的职责，且此时消息区未挂载。
    if (settings) return
    const api = (window as unknown as {
      __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> }
    }).__KHYOS__
    api?.getSettings?.()
      .then((s) => setShowReasoning(s?.showReasoning !== false))
      .catch(() => {})
  }, [settings])

  const handleReload = useCallback(() => {
    if (!currentSessionId) {
      store.dispatch(addToast({ type: 'info', title: '当前没有选中的会话：请先在左侧任务列表中选择一个会话' }))
      return
    }
    loadSessionMessages(currentSessionId)
  }, [currentSessionId, loadSessionMessages])

  // 空态卡片快捷动作：填入 composer 预置 prompt（用户补充细节后发送）
  const handleQuickAction = useCallback((prompt: string) => {
    setComposerPrefill(prompt)
  }, [])

  // 侧栏「新建任务」/ 会话切换时的新会话复位：清消息回到启动卡片页
  const handleNewTask = useCallback(() => {
    // 作废在途的会话加载：旧会话的迟到响应不能掉进新任务首页
    loadTokenRef.current++
    store.dispatch(clearMessages())
    // 新任务不留上一个会话的工具过程与改动文件（它们没有归属消息可挂）
    store.dispatch(clearExecutions())
    setGoal(undefined)
    setSessionTitle('')
    setSessionJsonlPath('')
  }, [])

  // 桌面端自身回合收尾时 Composer 会派发带 sessionId 的 khy:sessions-changed；
  // 记下时间戳，文件监听稍后到达时跳过「外部续写」静默重载。
  useEffect(() => {
    const onLocal = (e: Event) => {
      const id = String((e as CustomEvent).detail || '')
      if (id) lastLocalWriteRef.current = { id, at: Date.now() }
    }
    window.addEventListener('khy:sessions-changed', onLocal)
    return () => window.removeEventListener('khy:sessions-changed', onLocal)
  }, [])

  // 终端或其他进程改动会话真源 → 同步当前打开会话（侧栏列表由 AppLayout 刷新）。
  // 改名只更新标题；删除当前会话则退回新任务；文件变化且不是本机刚写完的，
  // 静默重读消息流。
  useEffect(() => {
    const onSync = (e: Event) => {
      const payload = ((e as CustomEvent).detail || {}) as {
        sessionIds?: unknown
        kind?: string
        title?: string
      }
      const ids = Array.isArray(payload.sessionIds)
        ? payload.sessionIds.map((x) => String(x))
        : []
      const state = (store.getState() as { message?: { currentSessionId?: string | null; isStreaming?: boolean } }).message || {}
      const currentId = String(state.currentSessionId || '')
      if (payload.kind === 'delete') {
        if (currentId && ids.includes(currentId)) {
          handleNewTask()
          store.dispatch(setCurrentSession(''))
          store.dispatch(addToast({ type: 'info', title: '当前会话已在另一处删除，已切回新任务' }))
        }
        return
      }
      if (!currentId || !ids.includes(currentId)) return
      if (payload.kind === 'rename') {
        if (typeof payload.title === 'string') {
          setSessionTitle(payload.title ? sanitizeSessionTitle(payload.title, '') : '')
          // 同一次改名落盘随后还会触发文件监听（kind:fs）；记下本机写入，
          // 避免对当前会话多做一次静默重载。
          lastLocalWriteRef.current = { id: currentId, at: Date.now() }
        }
        return
      }
      if (state.isStreaming) return
      const last = lastLocalWriteRef.current
      if (last.id === currentId && Date.now() - last.at < 2500) return
      loadSessionMessages(currentId, { silent: true })
    }
    window.addEventListener('khy:session-sync', onSync)
    return () => window.removeEventListener('khy:session-sync', onSync)
  }, [handleNewTask, loadSessionMessages])

  // 全局快捷键（主界面；settings / key-manager 路由下不接管）。
  //
  // 键位一律查 shared/keymap.ts 的单一真源（[DESIGN-ARCH-125] P-03）：此前这里
  // 只硬挂了 Ctrl+K / Ctrl+T 两个 if，而命令面板和窗口菜单都在展示 Ctrl+N /
  // Ctrl+O —— 用户按下去没有任何反应。现在三者共用同一张表，展示即事实。
  //
  // 副作用留在本层（薄壳）：命令面板开合、模型/强度状态都在 App。
  // 面板类快捷键（Ctrl+Alt+B / Ctrl+J）的副作用在 AppLayout，那边用自己的监听。
  useEffect(() => {
    if (keyManager || settings || models || apiTests || organizer || agentHive) return
    const THOUGHT_LEVELS = ['off', 'low', 'high', 'max']
    const handler = (e: KeyboardEvent) => {
      const action = resolveDesktopAction(e)
      if (action === 'commandCenter') {
        e.preventDefault()
        setCommandCenterOpen((v) => !v)
        return
      }
      if (action === 'newTask') {
        e.preventDefault()
        handleNewTask()
        return
      }
      if (action === 'openWorkspace') {
        e.preventDefault()
        void openWorkspace()
        return
      }
      if (action === 'openSettings') {
        e.preventDefault()
        window.location.hash = '#/settings'
        return
      }
      if (action === 'openKeyManager') {
        // [DESIGN-ARCH-091] §5.1 入口①：开独立管理窗口（入口② 设置页内嵌已在
        // SettingsPage 里常驻）。窗口本体由 main 的 keymanager:openWindow 创建。
        e.preventDefault()
        const api = (window as unknown as { __KHYOS__?: { openKeyManagerWindow?: () => Promise<void> } }).__KHYOS__
        void api?.openKeyManagerWindow?.()
        return
      }
      if (action === 'openModels') {
        // 模型管理独立窗口：与 openKeyManager 同形态，窗口本体由 main 的
        // models:openWindow 创建（页面 hash #/model-manager）。主窗内的整屏
        // 模型管理路由走侧栏入口（window.location.hash = '#/model-manager'）。
        e.preventDefault()
        const api = (window as unknown as { __KHYOS__?: { openModelsWindow?: () => Promise<void> } }).__KHYOS__
        void api?.openModelsWindow?.()
        return
      }
      if (action === 'cycleThoughtLevel') {
        e.preventDefault()
        // 用函数式更新，免得把 thoughtLevel 塞进依赖数组导致每次切换强度都重订阅
        setThoughtLevel((prev) => THOUGHT_LEVELS[(THOUGHT_LEVELS.indexOf(prev) + 1) % THOUGHT_LEVELS.length])
        return
      }
      if (e.key === 'Escape') {
        setCommandCenterOpen(false)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [keyManager, settings, models, apiTests, organizer, agentHive, handleNewTask])

  // 窗口级键位（F11 全屏 / F12 开发者工具）：与路由无关 —— 设置页、密钥管理页、
  // 自动化页上同样要能按。刻意与上面那段分开注册，否则会被 `keyManager || settings`
  // 的早退连坐（那段的目的是不抢占主界面的动作键，窗口级键位不在其列）。
  // 副作用是 main 侧的窗口操作（window:toggleFullScreen / devtools:toggle），渲染层只发起。
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const action = resolveDesktopAction(e)
      const api = (window as unknown as {
        __KHYOS__?: { toggleFullScreen?: () => Promise<boolean>; toggleDevTools?: () => Promise<void> }
      }).__KHYOS__
      if (action === 'toggleFullScreen') {
        e.preventDefault()
        void api?.toggleFullScreen?.()
        return
      }
      if (action === 'toggleDevTools') {
        e.preventDefault()
        void api?.toggleDevTools?.()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  // host 流式 chunk → canonical transcript事件。正文/思考是投影，过程证据独立保留。
  useEffect(() => {
    const api = (window as unknown as { __KHYOS__?: { onAiChunk?: (cb: (d: unknown) => void) => () => void } }).__KHYOS__
    if (!api?.onAiChunk) return
    let legacySeq = 0
    return api.onAiChunk((data: unknown) => {
      const d = data as { id?: string; turnId?: string; sessionId?: string; seq?: number; chunk?: unknown; timeline?: DesktopTimelineItem[] }
      const { messages } = store.getState().message
      const streaming = d?.turnId
        ? messages.find((m) => m.id === d.turnId && m.status === 'streaming')
        : [...messages].reverse().find((m) => m.status === 'streaming')
      if (!streaming) return
      // host already coalesces timeline snapshots to ≤16ms; apply immediately so
      // the rendered timeline never waits an extra renderer-side frame.
      if (Array.isArray(d?.timeline)) {
        store.dispatch(setMessageTimeline({ id: streaming.id, timeline: d.timeline }))
      }
      if (d?.chunk && (d.chunk as { type?: string }).type === 'timeline_sync') return
      const event = normalizeDesktopChunk(d?.chunk, {
        turnId: streaming.id,
        seq: Number.isFinite(d?.seq) ? Number(d?.seq) : ++legacySeq,
        at: Date.now(),
      })
      if (!event) return
      store.dispatch(applyDesktopTranscriptEvent({
        id: streaming.id,
        event,
        sessionId: d?.sessionId,
      }))
    })
  }, [])

  // 工具循环事件 → 工具执行面板。
  // 控制队列只属于 renderer 的当前回合；不放 permissionSlice（后者已收敛为模式偏好）。
  const [controlQueue, setControlQueue] = useState<Map<string, PendingControl>>(() => new Map())
  // host 的 runToolUseLoop 回调经 main 中继到这里，是「agent 真的在读写文件」的
  // 唯一证据来源。在此之前 startToolExecution 零调用方，ToolExecutionPanel 因
  // 数据源恒空而永不显形（activeExecutions.length === 0 时它 return null）。
  // callId 由 host 侧按同名 FIFO 配对（循环回调不带 id），据此精确收敛结果，
  // 不按工具名找 —— 并行同名工具会张冠李戴。
  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: {
        onAiToolCall?: (cb: (d: unknown) => void) => () => void
        onAiToolResult?: (cb: (d: unknown) => void) => () => void
        onAiResult?: (cb: (d: unknown) => void) => () => void
        onAiTurn?: (cb: (d: unknown) => void) => () => void
      }
    }).__KHYOS__
    if (!api?.onAiToolCall || !api?.onAiToolResult) return

    // 回合阶段（[DESIGN-ARCH-225] S1）→ message.turnPhase。这是六处「在跑」表达的
    // 单一真源；整包替换，不做字段 merge（半新半旧的阶段比没有阶段更糟）。
    // 缺 onAiTurn（旧 preload）时静默跳过，其余通道不受影响。
    const offTurn = api.onAiTurn
      ? api.onAiTurn((data: unknown) => {
          const d = data as {
            phase?: string
            label?: string
            iteration?: number
            maxIterations?: number
            toolCalls?: number
            toolResults?: number
          }
          if (!d?.phase || !d?.label) return
          store.dispatch(
            setTurnPhase({
              phase: d.phase,
              label: d.label,
              iteration: Number(d.iteration) || 0,
              maxIterations: Number(d.maxIterations) || 0,
              toolCalls: Number(d.toolCalls) || 0,
              toolResults: Number(d.toolResults) || 0,
            })
          )
        })
      : () => {}

    const offCall = api.onAiToolCall((data: unknown) => {
      const d = data as { callId?: string; tool?: string; input?: Record<string, unknown> }
      const callId = String(d?.callId || '').trim()
      const toolName = String(d?.tool || '').trim()
      if (!callId || !toolName) return
      const safeInput = sanitizeDesktopToolInput(toolName, d?.input || {})
      store.dispatch(
        startToolExecution({
          id: callId,
          name: toolName,
          input: safeInput && typeof safeInput === 'object' ? safeInput as Record<string, unknown> : {},
          requiresConfirmation: false,
        })
      )
      const messageId = store.getState().toolExecution.turnMessageId
      if (messageId) {
        const event = normalizeDesktopChunk(
          { type: 'tool_use', id: callId, name: toolName, input: d?.input || {} },
          { turnId: messageId, seq: Date.now(), at: Date.now(), authoritativeTool: true },
        )
        if (event) store.dispatch(applyDesktopTranscriptEvent({ id: messageId, event }))
      }
    })

    const offResult = api.onAiToolResult((data: unknown) => {
      const d = data as { callId?: string; tool?: string; input?: Record<string, unknown>; result?: unknown; diff?: ToolDiff }
      const callId = String(d?.callId || '').trim()
      if (!callId) return
      const raw = d?.result
      // 工具自身报错时 loop 会把错误塞进结果对象；据此区分成功/失败，
      // 不一律判成功 —— 失败被显示成「完成」比不显示更糟。
      const failed =
        (raw && typeof raw === 'object' && ((raw as { isError?: boolean }).isError === true ||
          (raw as { success?: boolean }).success === false)) ||
        (typeof raw === 'string' && /^\s*error[:：]/i.test(raw))
      // _khyWriteDiff 带着整份文件前后内容，只用于红绿视图；混进结果文本会把
      // 卡片里的纯文本结果挤掉（4000 字上限内全是文件正文）。
      let viewable = raw
      if (raw && typeof raw === 'object' && '_khyWriteDiff' in (raw as Record<string, unknown>)) {
        const copy = { ...(raw as Record<string, unknown>) }
        delete copy._khyWriteDiff
        viewable = copy
      }
      const resultText = sanitizeDesktopToolResultText(viewable)
      const diff = sanitizeToolDiff(d?.diff, { keepContent: true })
      store.dispatch(
        updateToolExecution({
          id: callId,
          status: failed ? 'error' : 'success',
          result: resultText.slice(0, 4000),
          error: failed ? resultText.slice(0, 600) : undefined,
          diff,
        })
      )
      const messageId = store.getState().toolExecution.turnMessageId
      if (messageId) {
        const event = normalizeDesktopChunk(
          {
            type: 'tool_result',
            id: callId,
            name: d?.tool || '',
            input: d?.input || {},
            result: failed ? { success: false, error: resultText.slice(0, 600) } : resultText.slice(0, 4000),
          },
          { turnId: messageId, seq: Date.now(), at: Date.now(), authoritativeTool: true },
        )
        if (event) store.dispatch(applyDesktopTranscriptEvent({ id: messageId, event }))
      }
      const affected = (data as { affectedFiles?: string[] }).affectedFiles
      if (Array.isArray(affected) && affected.length > 0) {
        store.dispatch(recordAffectedFiles(affected))
      }
    })

    // 本轮收尾（正常结束 / 用户中断 / 出错都会发 ai.result）：仍在「运行中」的
    // 卡片收敛成已取消。中断发生在流式预执行已经播报之后时，循环可能永远不会
    // 再回结果——不收敛的话那张卡片会一直转圈到下一次发送。
    const offEnd = api.onAiResult
      ? api.onAiResult((data: unknown) => {
          const finishedId = (data as { id?: string } | null)?.id
          const finishedTimeline = (data as { turnId?: string; timeline?: DesktopTimelineItem[] } | null)
          if (finishedTimeline?.turnId && Array.isArray(finishedTimeline.timeline)) {
            const { messages } = store.getState().message
            const target = messages.find((m) => m.id === finishedTimeline.turnId)
            if (target) {
              store.dispatch(setMessageTimeline({ id: target.id, timeline: finishedTimeline.timeline }))
            }
          }
          if (finishedId) setControlQueue((previous) => {
            const next = new Map(previous)
            for (const [requestId, entry] of previous) {
              if (entry.request.id === finishedId) next.delete(requestId)
            }
            return next
          })
          const { activeIds } = store.getState().toolExecution
          for (const id of activeIds) store.dispatch(cancelToolExecution(id))
          // 桌宠「留意」反应：回合收尾广播，pet 短暂切 emote 再回 ambient（阶段 4）
          window.dispatchEvent(new CustomEvent('khy:turn-settled'))
        })
      : () => {}

    return () => {
      offCall()
      offResult()
      offEnd()
      offTurn()
    }
  }, [])

  const writeControlEcho = useCallback((entry: PendingControl) => {
    if (!entry.response) return
    // 回显只在宿主确认 accepted/duplicate 后写，避免把未受理的决定伪装成已执行。
    try {
      const echo = buildControlEcho(entry.request.request, entry.response as never)
      const current = store.getState().toolExecution.executions
      const target = [...current].reverse().find((e) => e.name === echo.toolName)
      if (target) {
        store.dispatch(
          updateToolExecution({
            id: target.id,
            status: target.status,
            result: echo.lines.join('\n'),
          })
        )
      }
    } catch {
      /* 回显是增益，绝不因它挡住真正的应答下行 */
    }
  }, [])

  // 人在环（P1）：审批 / 澄清 / 批次队列。requestId 是去重真源；提交后保持
  // submitting，只有宿主 control_response_ack(accepted/duplicate) 才出队。
  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: {
        onAiControlRequest?: (cb: (d: unknown) => void) => () => void
        onAiCollaboration?: (cb: (d: unknown) => void) => () => void
      }
    }).__KHYOS__
    if (!api?.onAiControlRequest) return
    const off = api.onAiControlRequest((data: unknown) => {
      const d = data as ControlRequest
      if (!d?.id || !d?.requestId) return
      setControlQueue((previous) => {
        if (previous.has(d.requestId)) return previous
        const next = new Map(previous)
        next.set(d.requestId, { request: d, status: 'pending' })
        return next
      })
    })
    const offAck = api.onAiCollaboration?.((data: unknown) => {
      const event = (data as { event?: ControlResponseAck } | null)?.event
      if (event?.type !== 'control_response_ack' || !event.requestId) return
      const entry = controlQueue.get(event.requestId)
      if (!entry) return
      const canonical = isCanonicalCollaborationRequest(entry.request.request)
        ? entry.request.request as CollaborationRequest
        : undefined
      const ack = parseControlResponseAck(event, canonical)
      if (ack.status === 'accepted' || ack.status === 'duplicate') {
        writeControlEcho(entry)
        setControlQueue((previous) => {
          const next = new Map(previous)
          next.delete(event.requestId)
          return next
        })
        return
      }
      if (ack.status === 'expired') {
        setControlQueue((previous) => {
          const next = new Map(previous)
          next.set(event.requestId, {
            ...entry,
            status: 'expired',
            error: `确认已失效（${ack.code || 'EXPIRED'}），可重新提交查询状态。`,
          })
          return next
        })
        return
      }
      if (ack.status === 'rejected') {
        setControlQueue((previous) => {
          const next = new Map(previous)
          next.set(event.requestId, {
            ...entry,
            status: 'rejected',
            error: `确认提交失败（${ack.code || 'REJECTED'}）${ack.retryable ? '，可重试。' : '。'}`,
          })
          return next
        })
      }
    }) || (() => {})
    return () => {
      off()
      offAck()
    }
  }, [controlQueue, writeControlEcho])

  const resolveControl = useCallback(
    (response: unknown) => {
      const head = controlQueue.values().next().value as PendingControl | undefined
      if (!head || head.status === 'submitting') return
      const pending: PendingControl = { ...head, status: 'submitting', response, error: undefined }
      setControlQueue((previous) => {
        const next = new Map(previous)
        next.set(head.request.requestId, pending)
        return next
      })
      const api = (window as unknown as {
        __KHYOS__?: {
          aiControlResponse?: (p: { id: string; requestId: string; response: unknown }) => Promise<unknown>
        }
      }).__KHYOS__
      if (!api?.aiControlResponse) {
        setControlQueue((previous) => {
          const next = new Map(previous)
          next.set(head.request.requestId, { ...pending, status: 'rejected', error: '宿主应答通道不可用，请重试。' })
          return next
        })
        return
      }
      void api.aiControlResponse({ id: head.request.id, requestId: head.request.requestId, response })
        .then((result) => {
          const rejected = result && typeof result === 'object' && (result as { ok?: boolean }).ok === false
          if (!rejected) return
          const message = String((result as { error?: unknown }).error || '宿主未受理，请重试。')
          setControlQueue((previous) => {
            const next = new Map(previous)
            next.set(head.request.requestId, { ...pending, status: 'rejected', error: message })
            return next
          })
        })
        .catch((error: unknown) => {
          const message = `应答发送失败：${String((error as Error)?.message || error)}`
          setControlQueue((previous) => {
            const next = new Map(previous)
            next.set(head.request.requestId, { ...pending, status: 'rejected', error: message })
            return next
          })
        })
    },
    [controlQueue]
  )

  // 本轮文件改动（P2）：host 在 tool_result 事件里对编辑类工具附带目标文件，
  // 落在 toolExecutionSlice.affectedFiles（与 clearExecutions 同生命周期——发新消息即清）。
  // 行数与红绿行来自同一条执行记录上的 diff；拿不到 diff 的文件显示 0（不渲染数字），
  // 不按「改了文件」猜行数。
  const affectedFiles = useAppSelector((state) => state.toolExecution.affectedFiles)
  const executions = useAppSelector((state) => state.toolExecution.executions)
  const changedFiles = affectedFiles.map((path) => {
    const owner = [...executions].reverse().find((e) => e.diff && samePath(e.diff.filePath, path))
    return {
      path,
      status: owner?.diff?.created ? ('added' as const) : ('modified' as const),
      additions: owner?.diff?.added ?? 0,
      deletions: owner?.diff?.removed ?? 0,
      diff: owner?.diff,
    }
  })

  // 「撤销文件改动」：复用既有的编辑器写通道（main 侧自带三重约束：工作区、
  // 文件须存在、mtime 基线）。先读当前全文与 mtime，只有磁盘内容仍等于本次改动后
  // 的内容才回滚；否则跳过 —— 宁可少撤，也不覆盖用户后来的修改。
  const handleUndoChanges = useCallback(async () => {
    const api = (window as unknown as {
      __KHYOS__?: {
        codeViewerRead?: (p: string) => Promise<{ ok: boolean; content?: string; mtimeMs?: number }>
        codeEditorWrite?: (p: string, content: string, baseMtimeMs?: number) => Promise<{ ok: boolean; state?: string; error?: string }>
      }
    }).__KHYOS__
    const undoable = changedFiles.filter(
      (file) => file.diff?.beforeContent !== undefined && file.diff?.afterContent !== undefined,
    )
    if (!api?.codeViewerRead || !api?.codeEditorWrite) {
      addToast({ type: 'error', title: '当前宿主不支持撤销文件改动' })
      return
    }
    if (undoable.length === 0) {
      addToast({ type: 'info', title: '本轮改动没有可撤销的完整内容' })
      return
    }
    if (!window.confirm(`将把 ${undoable.length} 个文件恢复为本次改动前的内容，确定？`)) return
    let undone = 0
    let skipped = 0
    let failed = 0
    for (const file of undoable) {
      const diff = file.diff!
      try {
        const read = await api.codeViewerRead(file.path)
        if (!read?.ok || read.content !== diff.afterContent) {
          skipped += 1
          continue
        }
        const res = await api.codeEditorWrite(file.path, diff.beforeContent!, read.mtimeMs)
        if (res?.ok) undone += 1
        else failed += 1
      } catch {
        failed += 1
      }
    }
    addToast({
      type: failed > 0 ? 'error' : 'info',
      title: `撤销完成：${undone} 个已恢复${skipped > 0 ? `，${skipped} 个因文件已变化跳过` : ''}${failed > 0 ? `，${failed} 个失败` : ''}`,
    })
  }, [changedFiles])

  if (keyManager) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <KeyManagerPage standalone />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // Settings page (full-screen replacement, ZC-ALIGN-003 §1 D1)
  if (settings) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <SettingsPage />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // Automations page (定时任务, ZC-ALIGN-003 对齐 ZCode 自动化页)
  if (automations) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <AutomationsPage />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // 开发环境页（盘点 / 一键安装 / 清单导出导入，数据经 host 桥走后端 dependency 门面）
  if (environments) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <EnvironmentsPage />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // 模型管理页（受管模型列表 + 应用到 Claude Code）。侧栏入口走这里：整屏替换，
  // 不渲染 AppLayout/侧栏/TitleBar —— 所以页面顶栏自带无条件「返回工作区」出口
  // （ModelsPage 块0，P0 级卡死修复）。独立窗口入口见 openModels 键位消费。
  // standalone 只对**真正的独立无框窗**为真（URL 带 ?window=models）：那个窗
  // 没有 TitleBar、frame:false 也没有系统关闭钮，✕ 必须由页面自己画。
  if (models) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <ModelsPage standalone={modelsStandalone} />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // API 测试记录页：独立管理面（测试记录不进入会话列表）。
  if (apiTests) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <ApiTestsPage />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // 智能整理中心：本地规则扫描历史会话（零 AI / 零 Token），独立全屏页。
  if (organizer) {
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <ChatOrganizerPage />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // Agent Hive 房间页（#/agent-hive）：多会话聚合视图。审批队列聚合当前会话待决项（只读）。
  if (agentHive) {
    const pendingControls = Array.from(controlQueue.values())
      .filter((entry) => entry.status === 'pending')
      .map((entry) => {
        // legacyRequest 的 tool_name 与 canonical subject.tool 同口径（buildControlCard 同款转换）
        const legacy = entry.request.legacyRequest as { tool_name?: unknown } | undefined
        const canonical = entry.request.request as { subject?: { tool?: unknown } } | undefined
        const header = String(legacy?.tool_name || canonical?.subject?.tool || '待决审批')
        return { requestId: entry.request.requestId, header }
      })
    return (
      <>
        <ErrorBoundary>
          <Suspense fallback={<div className="flex items-center justify-center py-16 text-sm text-foreground-muted" role="status">正在打开页面（加载本地组件）…</div>}>
            <AgentHivePage pendingControls={pendingControls} />
          </Suspense>
        </ErrorBoundary>
        <ToastContainer />
      </>
    )
  }

  // 主界面（无登录闸门，与 ZCode 一致）
  const activeControlEntry = controlQueue.values().next().value as PendingControl | undefined
  const activeControl = activeControlEntry?.request
  const activeControlCanonical = activeControl
    ? isCanonicalCollaborationRequest(activeControl.request)
    : false
  return (
    <AppLayout
      commandCenterOpen={commandCenterOpen}
      onCommandCenterClose={() => setCommandCenterOpen(false)}
      onNewTask={handleNewTask}
      onTaskSelect={handleTaskSelect}
      sessionTitle={sessionTitle}
      onReloadSession={handleReload}
    >
      {/* 工作区内容区兜底：用 section 变体，崩了只替换内容区，标题栏与侧栏保持可用
          （ErrorBoundary 的 section 文案就是为此写的：「错误已经限制在当前区域」）。 */}
      <ErrorBoundary section>
      <div className="flex flex-col h-full">
        {/* 会话头部 */}
        <AppHeader
          sessionId={currentSessionId || ''}
          sessionTitle={sessionTitle}
          sessionJsonlPath={sessionJsonlPath}
          workspacePath={workspacePath}
          modelIdentity={modelIdentity}
          onReload={handleReload}
        />
        {/* Goal 横幅 */}
        <GoalBanner
          goal={goal}
          status={goal ? 'running' : 'idle'}
          onSetGoal={setGoal}
          onCancel={() => setGoal(undefined)}
        />

        {/* 消息列表（空态 = ZCode 首页居中卡片 + 嵌入 composer；有消息 = 正常列表 + 底部 composer） */}
        <MessageList
          onQuickAction={handleQuickAction}
          onRetryLoad={handleReload}
          showReasoning={showReasoning}
          // 人在环：canonical approval / batch / clarification 与旧三态卡共用同一落位。
          // 列表上方不再放独立浮层，卡片始终紧跟本轮消息与工具过程。
          controlPending={controlQueue.size > 0}
          controlCard={activeControl ? (
            <Suspense fallback={null}>
              {activeControlCanonical ? (
                <ElicitationPanel
                  request={activeControl.request as CollaborationRequest}
                  previewDiff={activeControl.previewDiff}
                  onRespond={(response) => resolveControl(response)}
                  onDismiss={() => resolveControl(denyCollaborationRequest(activeControl.request as CollaborationRequest))}
                  submitting={activeControlEntry?.status === 'submitting'}
                  expired={activeControlEntry?.status === 'expired'}
                  submitError={activeControlEntry?.error}
                />
              ) : (
                <ElicitationPanel
                  questions={buildControlCard(activeControl).questions}
                  onSubmit={(answers) => {
                    if (buildControlCard(activeControl).kind === 'question') {
                      resolveControl({ behavior: 'allow', updatedInput: { answers } })
                    } else {
                      const choice = String(answers.decision || '')
                      resolveControl({
                        behavior:
                          choice === '始终允许' ? 'allow-always' : choice === '允许本次' ? 'allow' : 'deny',
                      })
                    }
                  }}
                  onDismiss={() => resolveControl({ behavior: 'deny' })}
                  submitting={activeControlEntry?.status === 'submitting'}
                  expired={activeControlEntry?.status === 'expired'}
                  submitError={activeControlEntry?.error}
                />
              )}
            </Suspense>
          ) : undefined}
          composer={messageCount === 0 ? (
            <Composer
              modelName={modelDisplayName}
              modelId={selectedModel}
              variant="card"
              // 卡片顶端工作空间选择行（[DESIGN-ARCH-125] P-01）：空态开新对话时
              // 直接在此选定工作空间，不必先离开卡片去翻窗口菜单。
              header={<WorkspacePicker variant="card-header" />}
              prefillText={composerPrefill ?? undefined}
              onPrefillConsumed={() => setComposerPrefill(null)}
              thoughtLevel={thoughtLevel}
              onThoughtLevelChange={setThoughtLevel}
              onModelChange={handleModelChange}
              agentMode={agentMode}
              onModeChange={handleModeChange}
              workspacePath={workspacePath}
            />
          ) : undefined}
        />

        {/* 本轮文件改动（P2）：数据源 toolExecutionSlice.affectedFiles；无改动时不渲染。
            剥洋葱 · 视觉侧第五刀：按需加载（lazy + 条件挂载）。 */}
        {changedFiles.length > 0 && (
          <Suspense fallback={null}>
            <DiffSummary
              files={changedFiles}
              onUndo={handleUndoChanges}
              onViewDiff={(p) => {
                // AppLayout 持有 side-pane 标签状态机，用与 khy:workspace-changed
                // 同一模式的窗口事件把「查看文件」交给它开 codeViewer 标签
                window.dispatchEvent(new CustomEvent('khy:open-file', { detail: p }))
              }}
            />
          </Suspense>
        )}

        {/* 底部区域 — 仅在进入对话（有消息）后显示；空态首页 composer 嵌入居中卡片。
            P3-8：模式/推理强度选择器已并入 Composer 工具行右下角同簇（对齐 ZCode
            实测 a48/a51 形态），不再在 Composer 上方单独成行。
            P2-11：messageCount 0→1 时卡片版卸载、本底部版挂载 —— 两个实例跨
            不同父容器（卡片在 MessageList 空态内，本区在 App flex-col 底部），
            保留同一实例做 FLIP 需改 MessageBubble/EmptyState 的挂载点（归属
            外），故选「换实例 + 位置过渡」路线：位移动画、prefers-reduced-motion
            分支与发送后焦点交接都在 Composer.tsx 的 variant='bottom' 分支里，
            此处只做条件切换。 */}
        {messageCount > 0 && (
        <div className="border-t border-border bg-panel">
          {/* 内容列：与消息行、上面几张面板同一档口，宽屏下居中不铺满 */}
          <div className="khy-content-col">
            <Composer
              modelName={modelDisplayName}
              modelId={selectedModel}
              prefillText={composerPrefill ?? undefined}
              onPrefillConsumed={() => setComposerPrefill(null)}
              thoughtLevel={thoughtLevel}
              onThoughtLevelChange={setThoughtLevel}
              onModelChange={handleModelChange}
              agentMode={agentMode}
              onModeChange={handleModeChange}
              workspacePath={workspacePath}
            />
          </div>
        </div>
        )}
      </div>
      </ErrorBoundary>

      {/* Toast 通知 */}
      <ToastContainer />
    </AppLayout>
  )
}
