// khy-canary: Khy-20261102-339-R7ZWCS5P
// Typed access to the __KHYOS__ preload surface (KeyManager extension,
// DESIGN-ARCH-091 §6). The preload exposes plain invoke wrappers; this module
// adds the result contracts so renderer code stays type-safe.

export interface MaskedKey {
  keyId: string
  label: string
  endpoint: string
  priority: number
  enabled: boolean
  source: 'pool' | 'env'
  mask: string
  fingerprint: string
}

export interface ProviderView {
  id: string
  keys: MaskedKey[]
}

export interface EnvOverlayView {
  provider: string
  envName: string
  set: boolean
}

export interface Card {
  id: string
  name: string
  baseUrl: string
  keyId: string
  protocol: string
  wireApi?: string
  models: string[]
  defaultModel: string
  apps: string[]
  enabled: boolean
}

export interface Preset {
  id: string
  label: string
  baseUrl: string
  apiFormat: string
  defaultModel: string
  keyField: string
  source: 'backend' | 'builtin-fallback'
}

export interface MatrixRow {
  app: string
  label: string
  writer: string
  mode: 'none' | 'proxy' | 'direct'
  cardId: string
  targetPath: string
  lastApplied: string
  hint: string
}

/** 本机 Agent 检测结果（agents:discover；只读，不含凭据）。 */
export interface AgentInstall {
  id: string
  label: string
  installed: boolean
  support: 'model-config' | 'detected-only'
  installPath: string
  configPath: string
  model: string
  baseUrl: string
  detail: string
}

export interface ProxyState {
  running: boolean
  endpoint: string
  host: string
  port: number | null
  relayFingerprint: string | null
  detail: string
}

export type UpstreamTarget = 'local' | 'phone' | 'gateway' | 'all'

export interface UpstreamStatus {
  ok: boolean
  checkedAt: string
  localProxy: { running: boolean; forwardHealthy: boolean; port: number; baseUrl: string; detail: string }
  phoneBridge: {
    running: boolean
    port: number
    serial?: string
    backend?: string | null
    forwardError?: string | null
    lastError?: string | null
    lastSuccessAt?: number
    lastModel?: string | null
    detail: string
  }
  gateway: { running: boolean; port: number; detail: string }
  modelUpstream: {
    configuredUrl: string | null
    reachable: boolean
    httpStatus?: number
    models?: string[]
    detail: string
  }
}

export interface UpstreamActionResult {
  ok: boolean
  target: UpstreamTarget
  actions: Record<string, unknown>
  status: UpstreamStatus
}

// ── models（受管模型列表，DESIGN-ARCH-091 §8b）──────────────────────────────
// 这些契约与 main/keyManager/models.ts 的同名接口逐字对应（该文件顶部注释即
// 要求「mirrored verbatim in renderer/keyManager/api.ts」）：main 侧改形状，
// 这里必须同改，否则渲染层又会退化成 unknown。
// 数据来源是 Card.models[]/defaultModel 的派生视图（不新建存储）。

export interface ManagedModel {
  /** stable key `${cardId}::${model}` */
  id: string
  cardId: string
  cardName: string
  /** card protocol (Card.protocol) */
  protocol: Card['protocol']
  /** upstream wire model id, e.g. gpt-4o-mini */
  model: string
  /** routable three-part name api:<poolKey>:<model> */
  routableName: string
  /** whether card.defaultModel points at this entry */
  isDefault: boolean
  /** card key reference (Card.keyId — a pointer, not a credential) */
  keyId: string
  /** card endpoint (Card.baseUrl) */
  baseUrl: string
  /** Claude Code active state (agentMode['claude-code']) */
  ccActive: boolean
}

export interface ManagedModelsResult {
  models: ManagedModel[]
  cc: {
    mode: 'none' | 'proxy' | 'direct'
    cardId: string
    cardName: string
    model: string
    routableName: string
    lastApplied: string
  }
}

export interface ModelsProbeResult {
  status: 'ok' | 'auth' | 'rate' | 'upstream' | 'timeout' | 'empty'
  latencyMs: number
  detail: string
  sample?: string
}

export interface ModelsCatalogResult {
  verified: boolean
  models: string[]
  error?: string
}

// ccmodels：Claude Code 外部模型清单（Command Code）。字段与主进程
// main/keyManager/claudeCodeModels.ts 的返回逐字对应；不含任何明文 key。
export interface CcModelEntry {
  id: string
  name: string
  group: string
  contextLabel: string
  price: string
  minPlanLabel: string
  available: boolean
  vision: boolean
  description: string
}

export interface CcSlots {
  main: string
  opus: string
  sonnet: string
  haiku: string
  fable: string
  subagent: string
}

export interface CcBackupEntry {
  file: string
  ts: string
  model: string
  baseUrl: string
}

/** 槽位 → 端点卡片 + 上游模型（cardId 为空 = provider.json 默认端点） */
export interface CcSlotRoute {
  cardId: string
  model: string
  /** settings.json 里实际写的值（裸名或可路由三名） */
  routed: string
  /** 目标协议（anthropic | openai | responses | gemini） */
  protocol: string
  /** true = 槽位显式指定目标协议；false = 跟随端点 */
  protocolExplicit: boolean
}

/** 端点下拉的一行；凭据只有 keyId 指针，无明文 */
export interface CcEndpointCard {
  id: string
  name: string
  baseUrl: string
  protocol: string
  /** 自动识别到的实际出口线（'' = 还没探测过） */
  detectedProtocol: string
  models: string[]
  defaultModel: string
  keyBound: boolean
}

export interface CcSlotRoutingState {
  active: boolean
  gateway: {
    running: boolean
    endpoint: string
    tokenPresent: boolean
    /** 自愈看护计数（本次 app 会话内；0 = 尚未触发过自愈） */
    selfHeal?: { count: number; last: string | null }
  }
  slots: Record<keyof CcSlots, CcSlotRoute>
}

/** 聚合的「订阅端点」：默认端点 / 卡片 / 密钥池 provider（如 OpenCode Zen 免费档） */
export interface CcSubscriptionEntry {
  /** '' = 默认端点；cardId；provider:<id>；provider:zcode:<id> */
  key: string
  label: string
  endpoint: string
  /** 端点声明的出口线（anthropic | openai | responses | gemini；'' = 未知） */
  protocol: string
  free: boolean
  cardId: string
  provider: string
  models: string[]
}

/** ZCode 已配置 provider 的只读概况（main/zcodeProviders 的脱敏投影）。 */
export interface CcZcodeSummary {
  file: string
  ok: boolean
  error?: string
  providers: Array<{
    id: string
    label: string
    endpoint: string
    protocol: string
    models: string[]
    hasKey: boolean
  }>
  skipped: Array<{ id: string; reason: string }>
}

export interface CcModelsListResult {
  providerName: string
  baseUrl: string
  upstream: string
  accountPlan: string
  catalogVersion: string
  /** 清单来源：repo = 仓内 resources/model-catalog；external = KHY_CC_MODELS_DIR；claude-dir = 旧布局 */
  catalogSource: 'repo' | 'external' | 'claude-dir'
  modelsDir: string
  settingsPath: string
  /** settings.env 里当前生效的 CLAUDE_CODE_MAX_CONTEXT_TOKENS（'' = 未设置） */
  contextCap: string
  current: { model: string; baseUrl: string }
  slots: CcSlots
  /** 掩码后的外部 provider key（永不返回明文）；未配置时为空串 */
  keyMasked: string
  keyPresent: boolean
  shim: { endpoint: string; running: boolean }
  cards: CcEndpointCard[]
  routing: CcSlotRoutingState
  /** 聚合的订阅端点（默认端点 / 卡片 / 密钥池 provider / ZCode），模型选择器用它做单列表 */
  subscriptions: CcSubscriptionEntry[]
  /** ZCode 里已配好的 provider 概况（不含密钥）：解释订阅里 ZCode 那几行的来源 */
  zcode?: CcZcodeSummary
  /** provider.json 默认端点最近一次拉取到的模型 */
  defaultModels: string[]
  /** settings.json 里出现过的模型名（槽位 / 自定义模型选项 / 模型菜单） */
  knownModels: string[]
  models: CcModelEntry[]
  backups: CcBackupEntry[]
}

// 六个 input 载荷：与 main/keyManager/models.ts 的同名接口逐字对应。此前这里
// 只镜像了 4 个 result 类型、input 全部内联在方法签名里 —— 结果「双侧同名类型」
// 清单对不上（main 侧导出 ModelsProbeInput / ModelsCatalogInput，渲染侧没有），
// 按清单落地就会缺导出。现在补齐，方法签名直接引用它们。
export interface ModelsAddInput {
  cardId: string
  model: string
  makeDefault?: boolean
}

export interface ModelsUpdateInput {
  cardId: string
  from: string
  to?: string
  makeDefault?: boolean
}

export interface ModelsRemoveInput {
  cardId: string
  model: string
}

export interface ModelsApplyInput {
  app: 'claude-code'
  cardId: string
  model: string
  mode: 'proxy' | 'direct'
}

export interface ModelsProbeInput {
  cardId: string
  model: string
}

export interface ModelsCatalogInput {
  cardId: string
}

export interface HealthResult {
  keyId: string
  provider: string
  endpoint: string
  status: string
  detail: string
  latencyMs: number
}

export interface AuditEntry {
  ts: string
  op: string
  target?: string
  fingerprint?: string
  detail?: string
}

export type KhyOsApi = Record<string, (...args: never[]) => Promise<unknown>> & {
  // 窗口控制（preload/index.ts:13/307/310）。这三个此前只靠上面的索引签名兜底：
  // 调用点写 `api.closeWindow()` 能过（0 实参配 never[]），但实参一旦多一个就炸
  // TS2345，且返回值退化成 unknown。显式声明后 ModelsPage 的 ✕ 与「端点与密钥
  // 管理」（独立窗里改开第二个管理窗）才是类型安全的。
  closeWindow(): Promise<unknown>
  openKeyManagerWindow(): Promise<unknown>
  openModelsWindow(): Promise<unknown>
  openExternal(url: string): Promise<{ ok: boolean; error?: string }>
  keysList(): Promise<{ ok: boolean; data?: { providers: ProviderView[]; envOverlay: EnvOverlayView[] }; error?: string }>
  keysAdd(input: { provider: string; label?: string; endpoint?: string; key?: string; priority?: number }): Promise<{
    ok: boolean
    data?: { keyId: string; provider: string }
    error?: string
  }>
  keysUpdate(
    provider: string,
    keyId: string,
    patch: Record<string, unknown>
  ): Promise<{ ok: boolean; data?: { newKeyId: string; reattachedCards: number }; error?: string }>
  keysRemove(provider: string, keyId: string): Promise<{ ok: boolean; error?: string; blockedCards?: string[] }>
  keysToggle(provider: string, keyId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }>
  keysReveal(provider: string, keyId: string): Promise<{ ok: boolean; data?: { key: string }; error?: string }>
  keysImport(): Promise<{
    ok: boolean
    data?: { added: number; skipped: { name: string; reason: string }[] }
    error?: string
  }>
  providersList(): Promise<{ ok: boolean; data?: unknown[] }>
  providersAdd(p: Record<string, unknown>): Promise<{ ok: boolean }>
  providersRemove(id: string): Promise<{ ok: boolean }>
  endpointsPresets(): Promise<{ ok: boolean; data?: Preset[]; source?: string }>
  endpointsValidate(input: {
    endpoint: string
    protocol?: string
    keyId?: string
  }): Promise<{ ok: boolean; data?: { reachable: boolean; status?: number; latencyMs: number; error?: string }; error?: string }>
  modelsFetch(input: {
    endpoint: string
    protocol?: string
    key?: string
  }): Promise<{ ok: boolean; data?: { verified: boolean; models: string[]; error?: string }; error?: string }>
  // models（受管模型列表）。通道名是 models:managed 而非 models:list（后者已被
  // host 转发的模型选择器占用）；catalog 由 main 按 cardId 解析明文 key，
  // 渲染层不传凭据。
  modelsManaged(): Promise<{ ok: boolean; data?: ManagedModelsResult; error?: string }>
  modelsAdd(input: ModelsAddInput): Promise<{ ok: boolean; data?: { model?: ManagedModel }; error?: string }>
  modelsUpdate(input: ModelsUpdateInput): Promise<{ ok: boolean; data?: { model?: ManagedModel; ccWarning?: string }; error?: string }>
  modelsRemove(input: ModelsRemoveInput): Promise<{ ok: boolean; data?: { defaultModelCleared?: boolean; ccWarning?: string }; error?: string }>
  modelsApply(input: ModelsApplyInput): Promise<{
    ok: boolean
    data?: { detail?: string; targetPath?: string; model?: string; mode?: 'proxy' | 'direct' }
    error?: string
  }>
  modelsProbe(input: ModelsProbeInput): Promise<{ ok: boolean; data?: ModelsProbeResult; error?: string }>
  modelsCatalog(input: ModelsCatalogInput): Promise<{ ok: boolean; data?: ModelsCatalogResult; error?: string }>
  // ccmodels（Claude Code 外部清单：Command Code）。默认端点直连 provider.json；
  // 多端点槽位经 khy 网关路由（卡片 = endpoint+key+protocol，OpenAI 线自动翻译）。
  // 返回体不含任何明文 key。
  ccModelsList(): Promise<{ ok: boolean; data?: CcModelsListResult; error?: string }>
  ccModelsApply(input: { model: string; target?: string }): Promise<{
    ok: boolean
    data?: { detail?: string; targetPath?: string; model?: string; target?: string }
    error?: string
  }>
  ccModelsBackup(): Promise<{ ok: boolean; data?: CcBackupEntry; error?: string }>
  ccModelsRestore(input: { file: string }): Promise<{
    ok: boolean
    data?: { detail?: string; targetPath?: string }
    error?: string
  }>
  ccModelsSetKey(input: { key: string }): Promise<{ ok: boolean; data?: { masked?: string }; error?: string }>
  /** 单槽位绑定端点卡片 + 模型（写可路由三名；网关按模型名分流） */
  ccModelsApplySlot(input: { slot: string; cardId?: string; provider?: string; model?: string; protocol?: string }): Promise<{
    ok: boolean
    data?: { detail?: string; targetPath?: string; model?: string; target?: string; routed?: boolean }
    error?: string
  }>
  /** 切回单端点直连（provider.json），槽位恢复裸模型名 */
  ccModelsDirect(): Promise<{
    ok: boolean
    data?: { detail?: string; targetPath?: string; model?: string; target?: string; routed?: boolean }
    error?: string
  }>
  /** 内联新建端点（endpoint + key + wire；protocol 'auto' = 自动识别出口线）→ 卡片 + 密钥池 */
  ccModelsAddEndpoint(input: {
    name: string
    baseUrl: string
    protocol?: string
    key?: string
    models?: string[] | string
    defaultModel?: string
  }): Promise<{
    ok: boolean
    data?: { cardId: string; protocol?: string; detected?: boolean; detail?: string }
    error?: string
  }>
  /** 识别端点支持哪条出口线（Anthropic / OpenAI Chat / OpenAI Responses） */
  ccModelsDetectProtocol(input: { baseUrl: string; key?: string; keyId?: string; model?: string }): Promise<{
    ok: boolean
    data?: { protocol: '' | 'anthropic' | 'openai' | 'responses'; candidates: Record<string, number | string>; detail: string }
    error?: string
  }>
  /** 拉取某个端点（卡片 / provider.json 默认端点）同 key 下的模型列表 */
  ccModelsListEndpointModels(input: { cardId?: string; provider?: string }): Promise<{
    ok: boolean
    data?: { models: string[]; source: 'endpoint' | 'known'; detail: string; cardId?: string; provider?: string }
    error?: string
  }>
  /** 保存后确认槽位可用（最小 16-token 请求；路由槽位经网关） */
  ccModelsVerifySlot(input: { slot: string }): Promise<{
    ok: boolean
    data?: {
      ok: boolean
      status: number | 'error' | 'timeout'
      detail: string
      model: string
      endpoint: string
      routed: boolean
    }
    error?: string
  }>
  cardsList(): Promise<{
    ok: boolean
    data?: { cards: Card[]; active: Record<string, string>; agentMode?: Record<string, { mode: string; cardId: string; ts: string }> }
  }>
  cardsAdd(input: Record<string, unknown>): Promise<{ ok: boolean; data?: { cardId: string }; error?: string }>
  cardsUpdate(cardId: string, patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string }>
  cardsRemove(cardId: string): Promise<{ ok: boolean; error?: string }>
  agentsMatrix(): Promise<{ ok: boolean; data?: MatrixRow[]; apps?: string[]; labels?: Record<string, string> }>
  agentsDiscover(): Promise<{ ok: boolean; data?: { agents: AgentInstall[]; scanned: number }; error?: string }>
  agentsApply(input: {
    app: string
    cardId: string
    mode: 'proxy' | 'direct'
  }): Promise<{ ok: boolean; data?: { detail?: string; targetPath?: string }; error?: string }>
  agentsRevert(app: string): Promise<{ ok: boolean; data?: { detail?: string }; error?: string }>
  proxyStatus(): Promise<{ ok: boolean; data?: ProxyState }>
  proxyStart(): Promise<{ ok: boolean; data?: { detail?: string }; error?: string }>
  proxyStop(): Promise<{ ok: boolean; data?: { detail?: string }; error?: string }>
  upstreamStatus(): Promise<{ ok: boolean; data?: UpstreamStatus; error?: string }>
  upstreamStart(input?: { target?: UpstreamTarget }): Promise<{ ok: boolean; data?: UpstreamActionResult; error?: string }>
  upstreamStop(input?: { target?: UpstreamTarget }): Promise<{ ok: boolean; data?: UpstreamActionResult; error?: string }>
  upstreamDiagnose(): Promise<{ ok: boolean; data?: UpstreamStatus & { openClawUpstream?: unknown }; error?: string }>
  healthProbe(input?: { keyId?: string }): Promise<{
    ok: boolean
    data?: { results: HealthResult[]; fingerprints?: Record<string, string>; masks?: Record<string, string>; timeoutMs?: number }
    error?: string
  }>
  healthAuditList(limit?: number): Promise<{ ok: boolean; data?: AuditEntry[] }>
  healthAuditExport(dest: string): Promise<{ ok: boolean; data?: { count: number }; error?: string }>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function khyosApi(): KhyOsApi | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (window as any).__KHYOS__ as KhyOsApi | null
}
