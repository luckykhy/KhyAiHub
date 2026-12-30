// khy-canary: Khy-20261102-355-HKC1P7TG
import { useEffect, useSyncExternalStore } from 'react'

// 模型/provider 选项（后端终端同源采集叶 collectModelEntries，采集为空时
// 回退 providerPresets.getProviderPresets() 静态目录，经 host CH-2 桥转发，
// P3-7）。provider 级选项
// format 同 apiFormat；模型级选项 id 形如 `<provider>/<model>`。channel 的口径
// 按生产者分：采集路径填的是适配器类型（entry.value.adapter，'api'），presets
// 兜底路径才填后端池 key；channelKnown=false 时（聚合网关等未注册池）不应钉
// preferredAdapter。
export interface ModelOption {
  id: string
  label: string
  format: string
  channel?: string
  channelKnown?: boolean
  // 网关适配器类型与模型 id（终端选中后传给网关的同一对值）。
  adapter?: string
  model?: string
  // 分组依据 = 上游提供商名（终端 composeModelDisplay().group 同口径）。
  group?: string
  // 该条目来自上游真实 /models。false = providerPresets 静态目录兜底。
  fromUpstream?: boolean
  // 能力徽章（视觉 / 图像 / 视频 / 音频），判定在后端做。
  tags?: string[]
  // 列出来但选不了：仅用于「读得出模型、但 khy 调不通」的外部应用（WorkBuddy）与
  // 池占位行（有 key 但拿不到清单）。采集叶打 disabled，这里原样带到渲染层，
  // 绝不让它变成可点入口。
  disabled?: boolean
  // 该行走本地/外部智能体（cli 委派，发送要过审批）。同名模型在 API 池里也有一份，
  // 渲染层靠它打标区分——否则用户会把 CLI 行当成 API 行（2026-12-14）。
  agent?: boolean
  // 该 API 池行替代的旧本地 CLI 行 id（采集叶同源去重时挂上）。旧持久化选中
  // 命中别名时直接对到这一行，用户不必重选、也不会继续走 CLI 委派（2026-12-15）。
  aliases?: string[]
  // 模型身份单一真源（采集叶 modelIdentity）：resolvedModel = 实际路由送上游的模型，
  // tier = 能力档（strong/medium/flash/weak）。UI 四处展示与降级判定只读这组字段；
  // 别名解析失败（resolvedModel 为空）的条目按「不可用」置灰，不回退默认模型。
  resolvedModel?: string
  tier?: string
  identity?: {
    alias: string
    displayName: string
    resolvedModel: string
    provider: string
    tier: string
    contextWindow: number
    updatedAt: number
  }
  // 不可选的原因（采集叶原话），渲染层当 tooltip。
  description?: string
}

// 选中模型持久化键（settingsStore，主进程 settings.json 原子写，P3-7②）。
// 存选项 id（`<provider>` 或 `<provider>/<model>`）。跨重启恢复时若该 id 已不在
// 当前选项表里，保留原值等下一次采集（见 reconcileModelSelection），不回退到
// 首项——那会把「探测抖动」误判成「用户改选」。
const SETTING_KEY = 'selectedModel'

// 按 id 找选项：精确命中优先；否则看该行是否声明 aliases（API 池行替代的旧
// 本地 CLI 行 id）。别名只用于「旧选中自动归位到直连池行」，不参与猜测模型名。
function findModelOption(id: string, options: ModelOption[]): ModelOption | undefined {
  const exact = options.find((o) => o.id === id)
  if (exact) return exact
  return options.find((o) => Array.isArray(o.aliases) && o.aliases.includes(id))
}

// 从全量选项表（终端同源采集叶，或采集为空时的 presets 静态目录）解析某
// id 的展示标签；未知 id 返回 null（调用方自行兜底为 '选择模型'）。
// P3-7④ 起 App/ModelSelector 共用，替代 App.tsx 里已删除的 GLM 静态默认名。
export function getModelOptionLabel(id: string, options: ModelOption[]): string | null {
  if (!id) return null
  const hit = findModelOption(id, options)
  if (hit) return hit.label
  // provider 级 `<provider>/<model>`：未知 model（动态拉取结果不在表里）→
  // 退化为 provider 标签，避免裸 id 字符串泄漏到 UI。
  if (id.includes('/')) {
    const provider = options.find((o) => o.id === id.slice(0, id.indexOf('/')))
    if (provider) return provider.label
  }
  return null
}

// 选中态对账：选项表是本次实时采集结果，持久化 id 来自上一次运行，两者可能
// 对不上——上游改名/下架，或本次采集为空而 host 回退到 providerPresets 静态
// 目录（两套 id 命名空间互不相交：采集是 `<adapter>/<model>`，静态目录是
// `<presetId>[/<model>]`）。
//
// 这里只回答「还在不在」，**绝不替用户改选**。自动落到 options[0] 会把选中态
// 钉在一个「碰巧排第一」的条目上（静态目录首项是 openai，采集首项常是未配置
// 的 Claude Code / CLI 桥接），并写回 settings.json；下一次启动若采集结果又
// 变了，就再跳一次。用户的抱怨「下次跳到其他不可用的模型」正是这条链。
export interface ModelSelectionState {
  id: string
  known: boolean
  // 旧 id 经 aliases 归位到 API 池行时带上原 id（仅这种等价迁移会改 id）。
  migratedFrom?: string
}

export function reconcileModelSelection(
  persistedId: string,
  options: ModelOption[]
): ModelSelectionState {
  if (!persistedId) return { id: '', known: false }
  if (options.some((o) => o.id === persistedId)) return { id: persistedId, known: true }
  const aliasHit = options.find((o) => Array.isArray(o.aliases) && o.aliases.includes(persistedId))
  if (aliasHit) return { id: aliasHit.id, known: true, migratedFrom: persistedId }
  return { id: persistedId, known: false }
}

// 把选中态翻译成网关钉选参数。只在选项表里查得到时才钉：持久化 id 属于上一次
// 运行，本次采集可能已经没有它，从 id 字符串反推 model 会把一个已消失的模型钉
// 进请求（网关报 model_not_found），界面却只显示「选择模型」。
export interface ModelPins {
  preferredAdapter?: string
  preferredModel?: string
  strictPreferred?: boolean
  userPinnedAdapter?: boolean
  _pinSource?: 'caller'
}

export function resolveModelPins(selectionId: string, options: ModelOption[]): ModelPins {
  if (!selectionId) return {}
  // Auto 是「让网关按任务选」的哨兵，不是具体模型：只钉通道，绝不带 model。
  // 带上 model='auto' 会被网关当成真实模型名发给上游（model_not_found）。
  if (selectionId === 'auto') return { preferredAdapter: 'auto' }
  const current = findModelOption(selectionId, options)
  const slash = selectionId.indexOf('/')
  // A stale or malformed model-level selection must not degrade into a
  // provider-only pin. That combination sends model=auto to a strict adapter
  // and can stall until the desktop request deadline. Provider-only selections
  // have no slash and keep the legacy behavior below.
  if (slash > 0 && !current?.model) return {}
  const providerId = slash > 0 ? selectionId.slice(0, slash) : ''
  // 模型级 id 的 provider 级条目还在时，至少钉住通道；模型名只认选项表里的
  // model 字段，不从 id 里切。
  const provider = current ?? (providerId ? options.find((o) => o.id === providerId) : undefined)
  const pins: ModelPins = {}
  if (provider?.channel && provider.channelKnown !== false) {
    pins.preferredAdapter = provider.channel
    pins.strictPreferred = true
    pins.userPinnedAdapter = true
    pins._pinSource = 'caller'
  }
  if (current?.model) pins.preferredModel = current.model
  return pins
}

// 持久化模型选中态（P3-7②）：经 settingsStore（main 进程 settings.json）
// 落盘。不再纯 fail-soft：失败原因返回给调用方（重启后选中态丢失是用户
// 可感知的坏状态，必须说出来），但仍不抛——选中失败不阻断当轮会话。
export function persistModelSelection(id: string): Promise<{ ok: boolean; error?: string }> {
  const api = (window as unknown as {
    __KHYOS__?: { setSetting?: (k: string, v: unknown) => Promise<void> } }
  ).__KHYOS__
  if (!api?.setSetting) {
    const error = 'preload 未注入 setSetting：模型选择无法保存，请重启应用'
    console.warn(`[modelSelection] ${error}`)
    return Promise.resolve({ ok: false, error })
  }
  return api.setSetting(SETTING_KEY, id)
    .then(() => ({ ok: true }))
    .catch((err: unknown) => {
      const error = `模型选择保存失败：${String((err as Error)?.message || err)}；重启后可能回到上一次的模型`
      console.warn(`[modelSelection] ${error}`)
      return { ok: false, error }
    })
}

// 启动时恢复模型选中态（P3-7②）；settingsStore 不可用时返回 null。
export async function loadPersistedModelSelection(): Promise<string | null> {
  const api = (window as unknown as {
    __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } }
  ).__KHYOS__
  if (!api?.getSettings) return null
  try {
    const s = await api.getSettings()
    const v = s?.[SETTING_KEY]
    return typeof v === 'string' && v ? v : null
  } catch {
    return null
  }
}

// P0-2：选中模型的 renderer 模块级真源（App 与空态 ChatEmptyState 共用）。
//
// 为什么是模块存储而不是又一处 useState：选中态有两个写入口（composer 工具栏的
// ModelSelector、空态引导里的主行动按钮）和两个读点（App 的展示名解析/对账、
// 空态的「是否需要引导」判定）。此前选中态只是 App 的一个 useState，空态拿不到
// 实时值；在两侧各放一份又会漂移（空态里改选后 composer 的模型钮不更新）。
// 写入口统一收窄到 selectModel / chooseModel，读点经 useSelectedModel() 订阅。
let selectionMirror = ''
const selectionListeners = new Set<() => void>()

// 只改状态不落盘：启动恢复用（值本来就在 settings.json 里，无需回写）。
export function selectModel(id: string): void {
  if (selectionMirror === id) return
  selectionMirror = id
  for (const listener of selectionListeners) listener()
}

export function subscribeModelSelection(listener: () => void): () => void {
  selectionListeners.add(listener)
  return () => { selectionListeners.delete(listener) }
}

export function getModelSelection(): string {
  return selectionMirror
}

// 用户选择 / 首屏自动选择的统一入口：状态 + 既有持久化通道
// （persistModelSelection → settingsStore 原子写）。返回落盘结果：
// 此前 fail-soft 是纯静默——写入失败时 UI 显示已选中、重启却回到旧模型，
// 「选中的模型」变成装饰（2026-12-10 实测 settings.json 三天没落过盘）。
// 失败不再吞掉，交调用方决定怎么说（App/EmptyState 弹 toast）。
export function chooseModel(id: string): Promise<{ ok: boolean; error?: string }> {
  selectModel(id)
  return persistModelSelection(id)
}

export function useSelectedModel(): string {
  return useSyncExternalStore(subscribeModelSelection, getModelSelection)
}

// P0-2：无选中模型时的默认选中项（首屏自动选择；纯函数，便于单测）。
//
// 选择依据（评审用，顺序即优先级）：
//   ① 设置里已存的偏好（loadPersistedModelSelection 的恢复值）仍在当前选项表
//      → 用它。正常路径里恢复 effect 已先落座，这里是竞态兜底：持久化恢复
//      晚于选项表就绪时，自动选择不得把用户的旧偏好覆盖成清单首项。
//   ② 否则取清单第一项（host 采集顺序；采集为空回退 providerPresets 静态
//      目录时是内置目录首项）。
// 返回 '' = 清单为空：调用方不得把空串当合法选中态落盘或提示。
export function pickDefaultModelId(persistedId: string | null, options: ModelOption[]): string {
  const eligible = options.filter(
    (o) => !o.disabled && !(o.identity && !String(o.identity.resolvedModel || '').trim())
  )
  if (persistedId && eligible.some((o) => o.id === persistedId)) return persistedId
  return eligible.length > 0 ? eligible[0].id : options.length > 0 ? options[0].id : ''
}

// ── 模型身份展示（阶段 2/3）：四处 UI 只读这一组派生，不各自拼字符串 ──────────
// 「别名（大） / 真实模型 + tier 标签（小）」；解析失败 = 不可用，绝不回退默认模型。
export const LIGHT_MODEL_HINT = '轻量模型，多步任务可能不稳定'

const TIER_RANK: Record<string, number> = { weak: 0, flash: 1, medium: 2, strong: 3 }

export function modelTierLabel(tier: string | undefined): string {
  switch (String(tier || '').trim().toLowerCase()) {
    case 'strong':
      return '强'
    case 'medium':
      return '中'
    case 'flash':
      return 'flash'
    case 'weak':
      return '弱'
    default:
      return ''
  }
}

export function isLightModelTier(tier: string | undefined): boolean {
  const t = String(tier || '').trim().toLowerCase()
  return t === 'flash' || t === 'weak'
}

export interface ModelIdentityView {
  id: string
  alias: string
  displayName: string
  resolvedModel: string
  tier: string
  tierLabel: string
  light: boolean
  available: boolean
  /** 第一行（大）：别名/展示名 */
  headline: string
  /** 第二行（小）：真实模型 + tier 标签 */
  subtitle: string
  /** 轻量模型时的橙色提示（非轻量为空串） */
  hint: string
  /** hover/title 全文 */
  title: string
}

export function modelIdentityViewOfOption(o: ModelOption): ModelIdentityView {
  const identity = o.identity
  const alias = String(identity?.alias || o.id || '').trim()
  // identity 在场时以其 resolvedModel 为准（含空串 = 解析失败）；只有无 identity 的
  // presets/兜底条目才退回 model 字段。
  const resolvedModel = String(
    identity ? identity.resolvedModel || '' : o.resolvedModel || o.model || ''
  ).trim()
  const tier = String(identity?.tier || o.tier || '').trim().toLowerCase()
  const displayName = String(identity?.displayName || o.label || resolvedModel || alias).trim()
  const unavailable = o.disabled === true || (!!identity && !resolvedModel)
  const tl = modelTierLabel(tier)
  const light = !unavailable && isLightModelTier(tier)
  const headline = displayName || alias || o.id
  const subtitle = [
    resolvedModel || (unavailable ? '未解析' : alias),
    tl,
    unavailable ? '不可用' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const titleParts = [headline]
  if (resolvedModel && resolvedModel.toLowerCase() !== headline.toLowerCase()) {
    titleParts[0] = `${headline} (${resolvedModel})`
  } else if (alias && alias.toLowerCase() !== headline.toLowerCase()) {
    titleParts[0] = `${headline} (${alias})`
  }
  if (tl) titleParts.push(`档位：${tl}`)
  if (light) titleParts.push(LIGHT_MODEL_HINT)
  if (unavailable) titleParts.push('不可用：别名无法解析到实际模型')
  return {
    id: o.id,
    alias,
    displayName: headline,
    resolvedModel,
    tier,
    tierLabel: tl,
    light,
    available: !unavailable,
    headline,
    subtitle,
    hint: light ? LIGHT_MODEL_HINT : '',
    title: titleParts.join(' · '),
  }
}

export function getModelIdentityView(
  id: string,
  options: ModelOption[]
): ModelIdentityView | null {
  if (!id) return null
  const hit = findModelOption(id, options)
  return hit ? modelIdentityViewOfOption(hit) : null
}

// 选中时缓存的别名映射基线（阶段 3「与 /models 缓存映射不一致」的渲染侧口径）：
// 用户选择那一刻看到的是哪条 resolvedModel / tier，发送前再拿当前目录对一遍，
// 不一致或档位降低就要求确认，禁止静默切换。
export interface ModelIdentityBaseline {
  id: string
  resolvedModel: string
  tier: string
  at: number
}

const identityBaselines = new Map<string, ModelIdentityBaseline>()

export function recordModelIdentityBaseline(id: string, options: ModelOption[]): void {
  if (!id) return
  const view = getModelIdentityView(id, options)
  if (!view || !view.available || !view.resolvedModel) return
  identityBaselines.set(id, {
    id,
    resolvedModel: view.resolvedModel,
    tier: view.tier,
    at: Date.now(),
  })
}

/** 基线缺省时先用当前目录补录（首屏恢复/自动选择没有「点选」动作）。 */
export function ensureModelIdentityBaseline(id: string, options: ModelOption[]): void {
  if (!id || identityBaselines.has(id)) return
  recordModelIdentityBaseline(id, options)
}

export interface ModelDowngradeVerdict {
  downgrade: boolean
  tierDropped: boolean
  mappingMismatch: boolean
  from: string
  to: string
  message: string
}

export function checkModelIdentityDowngrade(
  id: string,
  options: ModelOption[]
): ModelDowngradeVerdict {
  const empty: ModelDowngradeVerdict = {
    downgrade: false,
    tierDropped: false,
    mappingMismatch: false,
    from: '',
    to: '',
    message: '',
  }
  if (!id) return empty
  const baseline = identityBaselines.get(id)
  const view = getModelIdentityView(id, options)
  if (!baseline || !view) return empty
  const fromRank = TIER_RANK[baseline.tier] ?? -1
  const toRank = TIER_RANK[view.tier] ?? -1
  const tierDropped = fromRank >= 0 && toRank >= 0 && toRank < fromRank
  const mappingMismatch =
    !!baseline.resolvedModel &&
    !!view.resolvedModel &&
    baseline.resolvedModel.toLowerCase() !== view.resolvedModel.toLowerCase()
  if (!tierDropped && !mappingMismatch) return empty
  const from = baseline.resolvedModel
  const to = view.resolvedModel || '未解析'
  const reasons: string[] = []
  if (mappingMismatch) reasons.push(`映射已从 ${from} 变为 ${to}`)
  if (tierDropped) {
    reasons.push(
      `能力档从 ${modelTierLabel(baseline.tier) || baseline.tier} 降到 ${modelTierLabel(view.tier) || view.tier}`
    )
  }
  return {
    downgrade: true,
    tierDropped,
    mappingMismatch,
    from,
    to,
    message: `模型「${view.headline}」的解析目标发生变化：${reasons.join('，')}。继续发送将按当前解析结果（${to}）回答。`,
  }
}

export function resetModelIdentityBaselinesForTests(): void {
  identityBaselines.clear()
}

// 模型选项表：模块级存储 + useSyncExternalStore，一次拉取共享给所有
// useModelCatalog() 实例。
//
// 没有「按通道补拉」的第二条路径：host 侧的 listModels 一次性返回终端同源的
// 全量采集结果（或 presets 静态兜底），传通道名也只会拿回同一份全量 ——
// 早前的 fetchDynamicModels 因此是空转，还要为此在渲染侧加一层订阅才「看起来」
// 会更新。
//
// T-053 缓存失效三件套（此前模块缓存 `cached` 无失效无重试：首屏采集失败 →
// error 分支常驻；首屏采到一个旧表 → 永不再刷新）：
//   ① invalidateModelCatalog()：丢缓存，已挂载订阅者自动重取（下次挂载亦会拉取）；
//   ② refreshModelCatalog()：强制重取并广播（用户可点的刷新路径，采集要 30-60s，
//      调用方自行呈现 loading）；
//   ③ 失败自动重试一次：没有可用缓存时失败不判死刑——2.5s 后自动重取一次，
//      仍失败则落 error 分支并保留重试路径（cached 不被写成空表，不会把
//      「一次失败」冻结成「永久空表」）。
const CATALOG_RETRY_DELAY_MS = 2500

export interface ModelCatalogState {
  options: ModelOption[]
  loading: boolean
  error: string
  // T-053：本次列表的诊断回传（host models.listResult.diagnostics）。null = 还没
  // 取到过（或旧版 host 不回传）。渲染位见 describeModelListDiagnostics。
  diagnostics: ModelListDiagnostics | null
}

// host models.listResult.diagnostics 的形状（T-053 透传，字段与 host 侧
// ModelListDiagnostics 逐一对齐；旧版 host 不发时整体为 undefined）。
export interface ModelListDiagnostics {
  source?: 'gateway' | 'presets'
  notices?: string[]
  errors?: string[]
  hiddenAdapters?: Array<{ name?: string; type?: string; reason?: string }>
  skippedUnavailableAdapters?: number
  generationWarnCount?: number
  filteredModelCount?: number
  filteredModelReasonCount?: Record<string, number>
  debounceRetried?: number
  debounceRecovered?: number
  backgroundDeepProbeStarted?: number
  collectError?: string
  duplicateIds?: string[]
  auto?: {
    kind?: string
    previewModel?: string
    modes?: Array<{ key?: string; label?: string; current?: boolean }>
  } | null
  pathInjected?: string[]
}

let catalogOptions: ModelOption[] | null = null
let catalogDiagnostics: ModelListDiagnostics | null = null
let catalogLoading = false
let catalogError = ''
let catalogAttempted = false
let catalogRetryTimer: ReturnType<typeof setTimeout> | null = null
let catalogRetryLeft = 1
let catalogFetchSeq = 0
// 只引用当前代在途请求；失效后解除引用，旧请求仅靠 seq 隔离，不再阻塞新请求。
let catalogFetchPromise: Promise<ModelCatalogState> | null = null
const catalogListeners = new Set<() => void>()

// useSyncExternalStore 的 getSnapshot 必须返回**缓存值**。
//
// 这里原先每次调用都 `return {...}` 新建一个对象，React 的 is() 比较于是恒为
// false：每次渲染都判定「快照变了」→ 当场安排下一次渲染 → 嵌套超过 50 层就抛
// "Maximum update depth exceeded"（React #185）。2026-11-24 实测：Composer 一挂载
// 即触发，componentStack 栈底是调用 useModelCatalog() 的 Composer；App 与
// ChatEmptyState 同样调它，所以根边界还会再捕到一条短栈。
//
// 修法：快照对象只在四个真源字段按值变化时重建。注意 `catalogOptions ?? []`
// 里的 `[]` 也是每次新建——空表必须走下面这个共享常量，否则对象重建这条路
// 照样每次都命中。
const EMPTY_MODEL_OPTIONS: ModelOption[] = []
let catalogSnapshotCache: ModelCatalogState | null = null

function catalogSnapshot(): ModelCatalogState {
  const options = catalogOptions ?? EMPTY_MODEL_OPTIONS
  if (
    catalogSnapshotCache !== null &&
    catalogSnapshotCache.options === options &&
    catalogSnapshotCache.loading === catalogLoading &&
    catalogSnapshotCache.error === catalogError &&
    catalogSnapshotCache.diagnostics === catalogDiagnostics
  ) {
    return catalogSnapshotCache
  }
  catalogSnapshotCache = {
    options,
    loading: catalogLoading,
    error: catalogError,
    diagnostics: catalogDiagnostics,
  }
  return catalogSnapshotCache
}

function emitCatalog(): void {
  for (const listener of catalogListeners) listener()
}

function subscribeCatalog(listener: () => void): () => void {
  catalogListeners.add(listener)
  return () => { catalogListeners.delete(listener) }
}

function getCatalogSnapshot(): ModelCatalogState {
  return catalogSnapshot()
}

/** 当前选项表状态的只读快照（不触发拉取）：React 外的读点（刷新按钮 / 测试）用。 */
export function getModelCatalogState(): ModelCatalogState {
  return catalogSnapshot()
}

type ListModelsApi = () => Promise<{
  ok: boolean
  models?: ModelOption[]
  diagnostics?: ModelListDiagnostics
  error?: string
}>

function catalogApi(): ListModelsApi | null {
  const api = (window as unknown as {
    __KHYOS__?: { listModels?: ListModelsApi }
  }).__KHYOS__
  return typeof api?.listModels === 'function' ? api.listModels : null
}

// 上次好表（main 落盘的那一份）：只在冷启动首帧用，最大 24h 内有效——再旧的表
// 比「没有表」更容易误导（模型改名/下架后用户点了个不存在的条目）。
type CachedModelsApi = () => Promise<{
  ok: boolean
  models?: ModelOption[]
  diagnostics?: ModelListDiagnostics
  at?: number
}>
const STALE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000

function cachedModelsApi(): CachedModelsApi | null {
  const api = (window as unknown as { __KHYOS__?: { cachedModels?: CachedModelsApi } }).__KHYOS__
  return typeof api?.cachedModels === 'function' ? api.cachedModels : null
}

// 首屏水合：把上次成功采集的表先画出来（loading 仍为 true，随后被本次采集替换）。
// 失败/过期/空表一律静默跳过——缓存只是加速件，不参与正确性判断。
async function hydrateCatalogFromDisk(seq: number): Promise<void> {
  if (catalogOptions !== null) return
  const api = cachedModelsApi()
  if (!api) return
  try {
    const res = await api()
    if (seq !== catalogFetchSeq) return // 更新的请求已接手，旧表不得回写
    if (catalogOptions !== null) return // 本次采集已经先到了，别用旧表盖回去
    if (!res?.ok || !Array.isArray(res.models) || res.models.length === 0) return
    const at = Number(res.at) || 0
    if (at > 0 && Date.now() - at > STALE_CACHE_MAX_AGE_MS) return
    catalogOptions = res.models
    catalogDiagnostics = res.diagnostics ?? null
    emitCatalog()
  } catch {
    /* 缓存读不出：下次启动再试 */
  }
}

function scheduleCatalogRetry(): void {
  if (catalogRetryLeft <= 0 || catalogRetryTimer) return
  catalogRetryLeft -= 1
  catalogRetryTimer = setTimeout(() => {
    catalogRetryTimer = null
    void fetchModelCatalog()
  }, CATALOG_RETRY_DELAY_MS)
}

// 拉取模型选项表。force=true 时无视缓存重取（刷新路径）。绝不在失败时把缓存
// 写成空表——上一次的好表要比「这次没取到」更接近真相。
function fetchModelCatalog(force = false): Promise<ModelCatalogState> {
  // 多个 useModelCatalog() 的 effect 共用一次在途拉取（强制刷新也复用，避免重复探测）。
  if (catalogFetchPromise) return catalogFetchPromise
  const api = catalogApi()
  if (!api) {
    catalogLoading = false
    catalogError = '模型列表不可用：preload 未注入 __KHYOS__，请重启应用'
    catalogAttempted = true
    emitCatalog()
    return Promise.resolve(catalogSnapshot())
  }
  if (!force && catalogOptions !== null) {
    catalogLoading = false
    catalogError = ''
    emitCatalog()
    return Promise.resolve(catalogSnapshot())
  }
  const seq = ++catalogFetchSeq
  catalogLoading = true
  catalogAttempted = false
  emitCatalog()
  const request = (async (): Promise<ModelCatalogState> => {
    // 首屏水合与真采集**并发**起：旧表先画（选择器不再空屏等一轮全量探测），
    // 本次采集到了就替换。force（用户主动刷新）不水合——他已经在看表了。
    if (!force) void hydrateCatalogFromDisk(seq)
    try {
      const res = await api()
      if (seq !== catalogFetchSeq) return catalogSnapshot() // 更新的请求已接手
      if (res?.ok && Array.isArray(res.models)) {
        catalogOptions = res.models
        catalogDiagnostics = res.diagnostics ?? null
        catalogLoading = false
        catalogError = ''
        catalogRetryLeft = 1
        catalogAttempted = true
      } else {
        catalogLoading = false
        catalogError = res?.error || '模型列表读取失败：host 进程无响应，请重启应用'
        catalogAttempted = true
        if (!force) scheduleCatalogRetry()
      }
    } catch {
      if (seq !== catalogFetchSeq) return catalogSnapshot()
      catalogLoading = false
      catalogError = '模型列表读取失败：host 进程无响应，请重启应用'
      catalogAttempted = true
      if (!force) scheduleCatalogRetry()
    }
    emitCatalog()
    return catalogSnapshot()
  })()
  catalogFetchPromise = request
  const release = (): void => {
    if (catalogFetchPromise === request) catalogFetchPromise = null
  }
  void request.then(release, release)
  return request
}

/**
 * 确保有一张选项表（T-053）：没有缓存就去拉；失败自动重试一次（2.5s），
 * 仍失败落 error 分支但保留重试路径。返回落地后的状态快照。
 */
export function ensureModelCatalog(): Promise<ModelCatalogState> {
  return fetchModelCatalog(false)
}

/**
 * 轻量同步：打开模型选择器时调用。不强制 host 失效（host 按 model_overrides /
 * custom_providers / cc_switch / api_keys 的 mtime+size 签名自行判断是否重采），
 * 来源未变时命中 host 缓存立即返回，变了则立刻反映另一端新增/隐藏的模型。
 */
export function syncModelCatalog(): Promise<ModelCatalogState> {
  return fetchModelCatalog(true)
}

/** 刷新路径（T-053）：强制重取模型选项表并广播给所有订阅者。 */
export function refreshModelCatalog(): Promise<ModelCatalogState> {
  // 已有一轮采集在跑：join 它（T-053 的并发契约，探测不白跑）。这一路也**不需要**
  // 让 host 失效 —— 在途请求根本不读缓存。
  if (catalogFetchPromise) return catalogFetchPromise
  // 「重新采集」必须是**真请求**：只丢渲染层缓存不够 —— host 侧还有 90s TTL
  // （2026-12-10 P1，host/index.ts listModelOptionsCached），紧接着的重取会原样
  // 把同一份旧表回给你，「重新采集」于是看起来毫无反应（2026-12-14 实测：
  // 同一张表连点三次）。先显式让 host 失效，再重取。
  const pending = (
    window as unknown as { __KHYOS__?: { invalidateModels?: (reason?: string) => Promise<unknown> } }
  ).__KHYOS__?.invalidateModels?.('refreshModelCatalog')
  if (!pending || typeof pending.then !== 'function') return fetchModelCatalog(true)
  // 失效失败（host 不在 / preload 未注入）也照常重取：缓存随进程消失，没东西可失效。
  return Promise.resolve(pending)
    .catch(() => {})
    .then(() => fetchModelCatalog(true))
}

/** 失效路径（T-053）：丢弃缓存与诊断；已挂载订阅者接手新请求，未挂载则下次 ensure 重取。 */
export function invalidateModelCatalog(): void {
  // host 侧也有 90s TTL 缓存（2026-12-10 P1）：只丢渲染层缓存的话，紧接着的
  // 重取会拿回同一份旧表——「刚配好的 key 不生效」比慢更难解释。两边同一个口径。
  try {
    void (window as unknown as { __KHYOS__?: { invalidateModels?: (reason?: string) => Promise<unknown> } })
      .__KHYOS__?.invalidateModels?.('invalidateModelCatalog')
  } catch {
    /* preload 未注入：渲染层缓存照旧失效即可 */
  }
  if (catalogRetryTimer) {
    clearTimeout(catalogRetryTimer)
    catalogRetryTimer = null
  }
  const hasSubscribers = catalogListeners.size > 0
  catalogOptions = null
  catalogDiagnostics = null
  catalogError = ''
  catalogRetryLeft = 1
  catalogAttempted = false
  catalogFetchSeq += 1
  catalogFetchPromise = null
  // 失效即进入待加载态：有订阅者时立即接手，保持 loading=true，不产生闪烁；
  // 无订阅者时由下次挂载/ensure 接手（空表快照引用不变，仅靠 options 依赖不够）。
  catalogLoading = true
  emitCatalog()
  if (hasSubscribers) void ensureModelCatalog()
}

export function useModelCatalog(): ModelCatalogState {
  const state = useSyncExternalStore(subscribeCatalog, getCatalogSnapshot)
  useEffect(() => {
    // 没有可用表、这一代还没尝试过 → 拉一次。catalogFetchPromise 合并多个组件
    // 的并发 effect；catalogAttempted 挡住失败后的无循环重试，自动重试只走
    // scheduleCatalogRetry 的那一次（2.5s）。失效会先把 loading 置 true，即使
    // options 仍是同一个空数组，也能重新进入 effect（fetch 内部按在途 promise 去重）。
    if (catalogOptions === null && !catalogAttempted) void ensureModelCatalog()
  }, [state.options, state.loading])
  return state
}

// T-053 渲染位：把 diagnostics 翻成给用户看的人话行（空数组 = 没什么要解释的）。
// 纯函数，便于单测；UI 想怎么摆这些行（脚注 / 折叠面板 / tooltip）自理。
// 优先级：host 的 notices 原文（emitDiagnostics 同一批文案）是权威人话，有它就不
// 再从结构化字段重排一遍——两处都渲染会出现同一句「已隐藏 N 个通道」说两遍。
export function describeModelListDiagnostics(d: ModelListDiagnostics | null | undefined): string[] {
  if (!d) return []
  const lines: string[] = []
  if (d.collectError) {
    lines.push(`模型采集失败：${d.collectError}（已回退内置静态目录，条目可能过期）`)
  }
  if (d.source === 'presets') {
    lines.push('当前显示的是内置静态目录（未经上游确认），不是实时采集结果')
  }
  // 原文透传不 trim：采集叶的缩进行（'  - Kiro IDE (kiro): …'）靠缩进表达层级，
  // trim 掉会把「通道明细行」拍成顶级行。只丢空行。
  //
  // 另丢**进度旁白**——它们是终端边采边播的流水，不是采完后的结论：
  //   · 逐通道探测行 `  [10/18 55.6%] ✗ kiro (257ms)`：一次采集 18 行，是音量主体；
  //   · 阶段叙述 `正在初始化网关…` 与 `检测各通道连通性（N 通道，总超时 Ns）…`。
  // 整包渲染会把选择器脚注撑到几百像素、把模型行顶出窗口（2026-11-30 实测：
  // 用户看到半屏 `[n/18 …]` 而选不到模型）。结论行（已隐藏 N 个…/已启动 N 个
  // 后台深测…/探测告警…）一律保留——那正是「列表为什么不全」的答案。
  const notices = (Array.isArray(d.notices) ? d.notices : [])
    .filter((n) => {
      const s = String(n || '')
      if (s.trim().length === 0) return false
      if (/^\s*\[\d+\s*\/\s*\d+/.test(s)) return false
      const head = s.trim()
      if (head.startsWith('正在')) return false
      if (head.startsWith('检测各通道连通性')) return false
      return true
    })
    .map((n) => String(n))
  const errors = (Array.isArray(d.errors) ? d.errors : [])
    .filter((e) => String(e || '').trim().length > 0)
    .map((e) => String(e))
  if (notices.length > 0) {
    lines.push(...notices)
  } else {
    // 旧版 host 不回 notices 时的结构化兜底（判据与 emitDiagnostics 同源）。
    const hidden = Array.isArray(d.hiddenAdapters) ? d.hiddenAdapters : []
    if (d.skippedUnavailableAdapters && d.skippedUnavailableAdapters > 0) {
      lines.push(`已隐藏 ${d.skippedUnavailableAdapters} 个未通过实测的通道（可用 khy gateway status 查看详情）`)
      for (const item of hidden.slice(0, 3)) {
        const name = item.name || item.type || '未知通道'
        lines.push(`  - ${name}${item.type ? ` (${item.type})` : ''}${item.reason ? `: ${item.reason}` : ''}`)
      }
      if (hidden.length > 3) {
        lines.push(`  - 其余 ${hidden.length - 3} 个通道请用 khy gateway status 查看完整原因`)
      }
    }
    if (d.generationWarnCount && d.generationWarnCount > 0) {
      lines.push(`探测告警 ${d.generationWarnCount} 项：为快速健康探测结果，不等同于运行时必然失败`)
    }
    if (d.filteredModelCount && d.filteredModelCount > 0) {
      lines.push(`已过滤 ${d.filteredModelCount} 个低置信模型`)
    }
    if (d.debounceRetried && d.debounceRetried > 0) {
      lines.push(`防抖复检：已复检 ${d.debounceRetried} 个抖动通道，恢复 ${d.debounceRecovered || 0} 个`)
    }
  }
  if (Array.isArray(d.duplicateIds) && d.duplicateIds.length > 0) {
    lines.push(`合并了 ${d.duplicateIds.length} 个重复条目：${d.duplicateIds.slice(0, 5).join('、')}`)
  }
  lines.push(...errors)
  return lines
}

// 按**提供商**分组模型选项（两级选择器的第一级）。
//
// 分组依据是 ModelOption.group —— 后端 composeModelDisplay().group 给出的上游
// 提供商名，与终端 `/model` 的分组同一口径。刻意不用 id 前缀：所有中转站走的
// 都是 api 适配器，按前缀分会把它们塌成「api」一组，用户加了几个中转站就分不清。
//
// 组内上游真实模型排前面，静态目录兜底的排后面 —— 前者是「这家现在真的在售」，
// 后者是「可能卖过」，两者混排会让人选到早已改版的模型。
export interface ProviderGroup {
  key: string
  label: string
  options: ModelOption[]
}

export function groupByProvider(options: ModelOption[]): ProviderGroup[] {
  const groups = new Map<string, ProviderGroup>()
  for (const o of options) {
    const key = o.group || o.id.split('/')[0] || o.id
    let g = groups.get(key)
    if (!g) {
      g = { key, label: o.group || key, options: [] }
      groups.set(key, g)
    }
    g.options.push(o)
  }
  return Array.from(groups.values()).map((g) => ({
    ...g,
    options: g.options.sort(
      (a, b) => Number(Boolean(b.fromUpstream)) - Number(Boolean(a.fromUpstream))
    ),
  }))
}
