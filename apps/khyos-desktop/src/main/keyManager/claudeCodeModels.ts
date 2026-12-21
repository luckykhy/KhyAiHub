// khy-canary: Khy-20261207-CC4-2Q8B6VNJ
// claudeCodeModels — 「Claude Code 模型」设置页的主进程侧（只服务 Claude Code）。
//
// 模型清单随仓库分发：apps/khyos-desktop/resources/model-catalog/commandcode.json
// （由 claude-code 侧的 registry.json 复制而来，无任何密钥）。运行时：
//   • 清单来源优先级：KHY_CC_MODELS_DIR 显式覆盖 → 仓内 resources → CLAUDE_CONFIG_DIR 旧布局
//   • 端点/密钥/目标目录：读外部 provider.json（绝不进仓库，R2 密钥红线）
//   • 写入目标：provider.claudeConfigDir → 外部清单目录的 ../../settings.json →
//     CLAUDE_CONFIG_DIR/~/.claude 的 settings.json
//
// 槽位：ANTHROPIC_MODEL（主）、ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL、
// CLAUDE_CODE_SUBAGENT_MODEL（子智能体）。可以整组改，也可以只改某一个。
//
// 多端点槽位（2026-12-07）：Claude Code 只读一对 ANTHROPIC_BASE_URL/AUTH_TOKEN，
// 因此「每个槽位不同 endpoint+key」把 base URL 指到 khy 本地网关，槽位写可路由
// 三名 api:<池>:<模型>。每次应用前按需把 provider.json 默认端点落成一张卡片；
// 网关按模型名把请求分流到各卡片的 endpoint+key，OpenAI 线自动翻译成 Anthropic
// 线（流式/工具调用由网关协议管线处理）。「切回直连」恢复单端点裸名。
//
// 备份：每次写入前自动备份；也支持显式「备份当前」与从列表恢复（恢复前先备份现状，
// 所以恢复本身可回滚）。备份里含 key，属于用户数据，永不进仓库；IPC 返回值不含 key。
import path from 'node:path'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import {
  resolveRepoRoot,
  getDataHome,
  loadCcDoc,
  addCard,
  addKey,
  updateCard,
  listPoolEntriesPlain,
  listPool,
  keyIdFor,
  resolvePoolKeyForCard,
  routableModelName
} from './keyStore.ts'
import { ensureProxyRunning, readProxyToken, proxyStatus } from './proxyStatus.ts'
import {
  ZCODE_PROVIDER_PREFIX,
  readZcodeProviders,
  summarizeZcodeProviders,
  type ZcodeProvider,
  type ZcodeProviderSummary
} from './zcodeProviders.ts'
import type { Card, ProviderView } from './types.ts'

const CATALOG_HINT =
  '未找到模型清单：仓内 resources/model-catalog/commandcode.json 缺失，且外部 registry.json 也不存在。'

interface RegistryModel {
  id: string
  name: string
  group: string
  context: number | null
  contextLabel: string
  efforts: string[]
  price: string
  minPlan: string
  minPlanLabel: string
  available: boolean
  vision: boolean
  description: string
  order?: number
}

interface RegistryDoc {
  provider: string
  displayName: string
  /** 仓库内的清单刻意不含端点（no-hardcoded-endpoint）；端点只来自外部 provider.json */
  baseUrl?: string
  upstream?: string
  catalogVersion?: string
  fetchedAt?: string
  accountPlan?: string
  models: RegistryModel[]
}

interface ProviderDoc {
  baseUrl: string
  upstream?: string
  apiKey?: string
  accountPlan?: string
  /** Claude Code 配置目录（含 settings.json）；外部配置，不进仓库 */
  claudeConfigDir?: string
}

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

/** Claude Code 的模型槽位（settings.json 的 env 里） */
export interface CcSlots {
  main: string
  opus: string
  sonnet: string
  haiku: string
  fable: string
  subagent: string
}

/**
 * 槽位 → 端点卡片 + 上游模型。cardId 为空表示走 provider.json 的默认端点
 * （settings.json 里是裸模型名）；非空表示设置页为这个槽位单独指定了端点，
 * settings.json 里写的是可路由三名 api:<池>:<模型>。
 */
export interface CcSlotRoute {
  cardId: string
  model: string
  /** settings.json 里实际写的值（裸名或三名） */
  routed: string
  /** 目标协议（anthropic | openai | responses | gemini；'' = 未知） */
  protocol: string
  /** true = 槽位显式指定了目标协议（cc_slot_protocols.json），false = 跟随端点 */
  protocolExplicit: boolean
}

/** 「端点」下拉的一行（凭据只暴露 keyId 指针，永不返回明文） */
export interface CcEndpointCard {
  id: string
  name: string
  baseUrl: string
  protocol: string
  /** 自动识别到的实际出口线（anthropic | openai | responses | gemini；'' = 还没探测过） */
  detectedProtocol: string
  models: string[]
  defaultModel: string
  keyBound: boolean
}

/**
 * 「订阅」= 一个可用的 endpoint + key 来源（默认端点 / 端点卡片 / 密钥池里的
 * provider / ZCode 里已配好的 provider）。槽位模型选择器把它们的模型聚合成一个
 * 列表：选中模型即自动绑定来源。
 */
export interface CcSubscriptionEntry {
  /** '' = 默认端点；cardId；provider:<id>（池里还没有对应卡片）；zcode:<id>（ZCode 配置） */
  key: string
  label: string
  endpoint: string
  /** 端点声明的出口线（anthropic | openai | responses | gemini；'' = 未知/未探测） */
  protocol: string
  /** 端点免费档（如 OpenCode Zen 匿名免费档 / 名称含 free、zen、免费） */
  free: boolean
  cardId: string
  provider: string
  models: string[]
}

export interface CcSlotRoutingState {
  /** 任一槽位已是可路由三名（= 请求会经 khy 网关） */
  active: boolean
  gateway: { running: boolean; endpoint: string; tokenPresent: boolean }
  slots: Record<keyof CcSlots, CcSlotRoute>
}

export interface CcBackupEntry {
  /** 备份文件名（仅 basename，恢复时只接受 backups/ 下的 settings.*.json） */
  file: string
  /** 展示用时间（文件 mtime，ISO） */
  ts: string
  model: string
  baseUrl: string
}

export interface CcModelsListResult {
  providerName: string
  baseUrl: string
  upstream: string
  accountPlan: string
  catalogVersion: string
  catalogSource: 'repo' | 'external' | 'claude-dir'
  modelsDir: string
  settingsPath: string
  current: { model: string; baseUrl: string }
  slots: CcSlots
  /** 掩码后的外部 provider key（永不返回明文）；未配置时为空串 */
  keyMasked: string
  keyPresent: boolean
  shim: { endpoint: string; running: boolean }
  /** 端点卡片（槽位可逐项绑定不同 endpoint+key） */
  cards: CcEndpointCard[]
  /** 聚合的订阅端点（默认端点 / 卡片 / 密钥池 provider / ZCode），模型选择器用它做单列表 */
  subscriptions: CcSubscriptionEntry[]
  /** ZCode 里已配好的 provider 概况（不含密钥）：解释订阅里那几条 ZCode 行从哪来 */
  zcode: {
    file: string
    ok: boolean
    error?: string
    providers: ZcodeProviderSummary[]
    skipped: Array<{ id: string; reason: string }>
  }
  /** 槽位当前实际路由（从 settings.json 的 env 反解） */
  routing: CcSlotRoutingState
  /** provider.json 默认端点最近一次拉取到的模型（cc_endpoint_models.json 缓存） */
  defaultModels: string[]
  /** settings.json 里出现过的模型名（槽位 / 自定义模型选项 / 模型菜单） */
  knownModels: string[]
  models: CcModelEntry[]
  backups: CcBackupEntry[]
}

export type CcTarget = 'all' | 'main' | 'opus' | 'sonnet' | 'haiku' | 'fable' | 'subagent'

export interface CcApplyResult {
  detail: string
  targetPath: string
  model: string
  target: CcTarget
}

function expandHome(p: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  if (p === '~') return home
  if (p.startsWith('~/')) return path.join(home, p.slice(2))
  return p
}

// 仓内随包分发的清单（out/main/index.js → ../../resources/model-catalog）
function bundledCatalogPath(): string {
  return path.join(__dirname, '..', '..', 'resources', 'model-catalog', 'commandcode.json')
}

// 外部目录候选（provider.json / 显式覆盖的 registry.json 用）
function externalDirCandidates(): string[] {
  const out: string[] = []
  if (process.env.KHY_CC_MODELS_DIR) out.push(path.resolve(expandHome(process.env.KHY_CC_MODELS_DIR)))
  const repo = resolveRepoRoot()
  if (repo) {
    out.push(path.resolve(repo, '..', '..', '2-tools', 'agent', 'claude-code', 'config', 'models', 'commandcode'))
  }
  const cc = process.env.CLAUDE_CONFIG_DIR || '~/.claude'
  out.push(path.resolve(expandHome(cc), 'models', 'commandcode'))
  return out
}

interface CatalogSource {
  registry: RegistryDoc
  source: 'repo' | 'external' | 'claude-dir'
  /** 外部清单目录（有 registry.json 的那份）；仓内清单时可能仍有一个只放 provider.json 的目录 */
  externalDir: string | null
}

async function readJson<T>(file: string): Promise<T> {
  const raw = await readFile(file, 'utf8')
  return JSON.parse(raw.replace(/^\uFEFF/, '')) as T
}

async function readJsonSafe(file: string): Promise<Record<string, unknown>> {
  try {
    return (await readJson<Record<string, unknown>>(file)) || {}
  } catch {
    return {}
  }
}

async function loadCatalog(): Promise<CatalogSource> {
  const dirs = externalDirCandidates()
  // 显式覆盖优先：只有 KHY_CC_MODELS_DIR 指向的目录可以盖过仓内清单
  const override = process.env.KHY_CC_MODELS_DIR ? path.resolve(expandHome(process.env.KHY_CC_MODELS_DIR)) : ''
  if (override) {
    const f = path.join(override, 'registry.json')
    if (existsSync(f)) return { registry: await readJson<RegistryDoc>(f), source: 'external', externalDir: override }
  }
  const bundled = bundledCatalogPath()
  if (existsSync(bundled)) {
    const externalDir = dirs.find((d) => existsSync(path.join(d, 'registry.json'))) || null
    return { registry: await readJson<RegistryDoc>(bundled), source: 'repo', externalDir }
  }
  for (const dir of dirs) {
    const f = path.join(dir, 'registry.json')
    if (existsSync(f)) {
      const source = dir === dirs[dirs.length - 1] ? 'claude-dir' : 'external'
      return { registry: await readJson<RegistryDoc>(f), source, externalDir: dir }
    }
  }
  throw new Error(CATALOG_HINT)
}

async function loadProvider(): Promise<ProviderDoc | null> {
  for (const dir of externalDirCandidates()) {
    const f = path.join(dir, 'provider.json')
    if (!existsSync(f)) continue
    try {
      return await readJson<ProviderDoc>(f)
    } catch {
      /* 下一个候选 */
    }
  }
  return null
}

function resolveSettingsPath(catalog: CatalogSource, provider: ProviderDoc | null): string {
  // 1. provider.json 显式指定（外部配置，最可靠）
  if (provider?.claudeConfigDir) {
    return path.join(expandHome(provider.claudeConfigDir), 'settings.json')
  }
  // 2. 外部清单目录 = <config>/models/commandcode → 两级上跳
  if (catalog.externalDir) {
    return path.join(path.resolve(catalog.externalDir, '..', '..'), 'settings.json')
  }
  // 3. 环境变量 / 默认 home
  const dir = process.env.CLAUDE_CONFIG_DIR || '~/.claude'
  return path.join(expandHome(dir), 'settings.json')
}

function probePort(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port })
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

async function shimState(baseUrl: string): Promise<{ endpoint: string; running: boolean }> {
  try {
    const u = new URL(baseUrl)
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return { endpoint: baseUrl, running: await probePort(u.hostname, port) }
  } catch {
    return { endpoint: baseUrl, running: false }
  }
}

function slotsFromEnv(env: Record<string, unknown>, fallbackModel: string): CcSlots {
  const s = (k: string) => (typeof env[k] === 'string' ? String(env[k]) : '')
  return {
    main: s('ANTHROPIC_MODEL') || fallbackModel,
    opus: s('ANTHROPIC_DEFAULT_OPUS_MODEL'),
    sonnet: s('ANTHROPIC_DEFAULT_SONNET_MODEL'),
    haiku: s('ANTHROPIC_DEFAULT_HAIKU_MODEL'),
    fable: s('ANTHROPIC_DEFAULT_FABLE_MODEL'),
    subagent: s('CLAUDE_CODE_SUBAGENT_MODEL')
  }
}

// ── 每槽位独立 endpoint+key（khy 网关分流）──────────────────────────────────
//
// Claude Code 的 settings.json 只有一对 ANTHROPIC_BASE_URL / AUTH_TOKEN，所以
// 「每个槽位不同端点」必须把 base URL 指到 khy 本地网关，并给槽位写可路由三名
// api:<池>:<模型>。网关按模型名把请求分流到卡片自己的 endpoint+key，OpenAI 线
// 由网关翻译成 Anthropic 线（含流式与工具调用）。
const SLOT_ENV: Record<keyof CcSlots, string> = {
  main: 'ANTHROPIC_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
  subagent: 'CLAUDE_CODE_SUBAGENT_MODEL'
}
const SLOT_LABEL: Record<keyof CcSlots, string> = {
  main: '主模型',
  opus: 'Opus 档',
  sonnet: 'Sonnet 档',
  haiku: 'Haiku 档',
  fable: 'Fable 档',
  subagent: '子智能体'
}
const SLOT_KEYS = Object.keys(SLOT_ENV) as Array<keyof CcSlots>
const ROUTED_RE = /^api:([a-z0-9_-]+):(.+)$/i
/** provider.json 默认端点自动落成的那张卡片（槽位选「默认端点」时用它） */
const DEFAULT_CARD_NAME = 'Command Code（默认）'

// ── 目标协议（三协议互转）────────────────────────────────────────────────────
// Claude Code 入站永远是 Anthropic；槽位可指定端点上游的目标协议：
//   anthropic        Anthropic Messages（/v1/messages）
//   openai           OpenAI Chat Completions（/v1/chat/completions）
//   responses        OpenAI Responses（/v1/responses）
// 未指定 = 跟随端点卡片的协议（openai_responses 归为 responses）。
const SLOT_PROTOCOLS = ['anthropic', 'openai', 'responses'] as const
export type CcWireProtocol = (typeof SLOT_PROTOCOLS)[number]
/** 直连 provider.json 时 Claude Code 说的就是 Anthropic 线（无需转换） */
const DIRECT_PROTOCOL = 'anthropic'
const SLOT_PROTOCOLS_FILE = 'cc_slot_protocols.json'

function normalizeWire(raw: unknown): string {
  const p = String(raw || '').trim().toLowerCase()
  if (p === 'openai_responses' || p === 'openai-responses') return 'responses'
  if (p === 'openai_chat' || p === 'chat') return 'openai'
  if (p === 'anthropic' || p === 'openai' || p === 'responses' || p === 'gemini') return p
  return ''
}

/** 归一化出口线 → 卡片声明的协议字面量（卡片 schema 用 openai_responses） */
function toCardProtocol(wire: string): Card['protocol'] {
  const p = normalizeWire(wire)
  return (p === 'responses' ? 'openai_responses' : p || 'openai') as Card['protocol']
}

function slotProtocolsFile(): string {
  return path.join(getDataHome(), SLOT_PROTOCOLS_FILE)
}

async function readSlotProtocols(): Promise<Record<string, string>> {
  try {
    const doc = JSON.parse((await readFile(slotProtocolsFile(), 'utf8')).replace(/^﻿/, '')) as Record<
      string,
      unknown
    >
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(doc || {})) {
      if (!key || key.startsWith('_')) continue
      const proto = normalizeWire(value)
      if (proto) out[key] = proto
    }
    return out
  } catch {
    return {}
  }
}

async function writeSlotProtocols(map: Record<string, string>): Promise<void> {
  const file = slotProtocolsFile()
  const entries = Object.entries(map).filter(([k, v]) => k && normalizeWire(v))
  if (entries.length === 0) {
    await unlink(file).catch(() => {})
    return
  }
  const doc: Record<string, string> = {}
  for (const [k, v] of entries) doc[k] = normalizeWire(v)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(doc, null, 2), 'utf8')
  await rename(tmp, file)
}

// ── 端点出口线自动识别（协议是端点级属性，不是模型级）────────────────────────
// Claude Code 入站永远是 Anthropic；端点的实际出口线由探测决定：
//   1) 槽位显式指定目标协议 → 用显式值（不探测）
//   2) 否则探测端点（缓存 12h）→ 自动把 Anthropic 映射/转换到该出口线
//   3) 探测不可用 → 回退卡片声明；仍无则直连 Anthropic
// 结果按卡片 id 缓存，只存协议名，不含任何密钥。
const ENDPOINT_PROTOCOLS_FILE = 'cc_endpoint_protocols.json'
const PROTOCOL_TTL_MS = 12 * 60 * 60 * 1000

interface DetectedWire {
  protocol: string
  ts: string
  model: string
  baseUrl: string
}

async function readDetectedWires(): Promise<Record<string, DetectedWire>> {
  try {
    const doc = JSON.parse(
      (await readFile(path.join(getDataHome(), ENDPOINT_PROTOCOLS_FILE), 'utf8')).replace(/^﻿/, '')
    ) as Record<string, unknown>
    const out: Record<string, DetectedWire> = {}
    for (const [cardId, value] of Object.entries(doc || {})) {
      if (!cardId || !value || typeof value !== 'object') continue
      const v = value as Record<string, unknown>
      const protocol = normalizeWire(v.protocol)
      if (!protocol) continue
      out[cardId] = {
        protocol,
        ts: typeof v.ts === 'string' ? v.ts : '',
        model: typeof v.model === 'string' ? v.model : '',
        baseUrl: typeof v.baseUrl === 'string' ? v.baseUrl : ''
      }
    }
    return out
  } catch {
    return {}
  }
}

async function writeDetectedWire(
  cardId: string,
  protocol: string,
  model: string,
  baseUrl: string
): Promise<void> {
  const file = path.join(getDataHome(), ENDPOINT_PROTOCOLS_FILE)
  const map = await readDetectedWires()
  const proto = normalizeWire(protocol)
  if (!cardId || !proto) return
  map[cardId] = {
    protocol: proto,
    ts: new Date().toISOString(),
    model: String(model || ''),
    baseUrl: String(baseUrl || '')
  }
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8')
  await rename(tmp, file)
}

/** 卡片绑定的明文 key（只在主进程内部用于探测，绝不返回渲染层） */
async function cardPlainKey(card: Card): Promise<string> {
  const keyId = String(card?.keyId || '')
  if (!keyId) return ''
  const plain = await listPoolEntriesPlain()
  const hit = plain.find((e) => !e.disabled && e.key && keyIdFor(e.provider, e.key) === keyId)
  return hit?.key || ''
}

export interface WireTarget {
  /** 生效的目标协议（已含回退） */
  protocol: string
  /** detected = 本次探测；cached = 缓存命中；declared = 探测不可用按卡片声明；none = 无声明 */
  source: 'detected' | 'cached' | 'declared' | 'none'
  detail?: string
}

/**
 * 识别端点实际出口线。用本次要应用的模型名探测（部分网关对未知模型回 404，
 * 会被误判成「路径不存在」）。探测失败不阻断应用：回退卡片声明。
 */
async function detectCardWire(card: Card, model = '', force = false): Promise<WireTarget> {
  const declared = normalizeWire(card.protocol)
  const fallback: WireTarget = declared
    ? { protocol: declared, source: 'declared' }
    : { protocol: '', source: 'none' }
  if (!force) {
    const cache = (await readDetectedWires())[card.id]
    const ts = cache ? Date.parse(cache.ts) : NaN
    const sameEndpoint = cache ? normEndpoint(cache.baseUrl) === normEndpoint(card.baseUrl) : false
    if (cache && sameEndpoint && Number.isFinite(ts) && Date.now() - ts < PROTOCOL_TTL_MS) {
      return { protocol: normalizeWire(cache.protocol), source: 'cached' }
    }
  }
  const endpoint = String(card.baseUrl || '').trim()
  if (!/^https?:\/\//i.test(endpoint)) return fallback
  const key = await cardPlainKey(card)
  const r = await detectEndpointProtocol(endpoint, key, model, 4000)
  if (r.protocol) {
    await writeDetectedWire(card.id, r.protocol, model, endpoint)
    return { protocol: r.protocol, source: 'detected', detail: r.detail }
  }
  return { ...fallback, detail: r.detail }
}

/**
 * 把自动识别到的出口线写回卡片声明：网关桥按卡片协议决定是否转换。
 * 返回 true = 卡片声明被改写（网关进程可能缓存了旧协议，调用方需同时写槽位覆盖）。
 */
async function rememberCardWire(card: Card, wire: WireTarget): Promise<boolean> {
  if (wire.source !== 'detected' || !wire.protocol) return false
  if (normalizeWire(card.protocol) === wire.protocol) return false
  await updateCard(card.id, { protocol: toCardProtocol(wire.protocol) })
  return true
}

// ── 端点模型列表（同 key 同 endpoint 下的可选模型）──────────────────────────
// 本地清单只知道内置供应商的模型；自定义端点（如 TierFlow）需要直接问端点：
// GET <base>/v1/models（base 已带 /v1 时用 <base>/models），用端点自己的 key。
// 结果按 endpoint 缓存；卡片端点同时回写卡片 models，页面刷新后仍可选。
const ENDPOINT_MODELS_FILE = 'cc_endpoint_models.json'

interface CachedModelList {
  endpoint: string
  models: string[]
  ts: string
}

async function readEndpointModelsCache(): Promise<Record<string, CachedModelList>> {
  try {
    const doc = JSON.parse(
      (await readFile(path.join(getDataHome(), ENDPOINT_MODELS_FILE), 'utf8')).replace(/^﻿/, '')
    ) as Record<string, unknown>
    const out: Record<string, CachedModelList> = {}
    for (const [key, value] of Object.entries(doc || {})) {
      if (!key || !value || typeof value !== 'object') continue
      const v = value as Record<string, unknown>
      const models = Array.isArray(v.models) ? v.models.map((m) => String(m).trim()).filter(Boolean) : []
      if (!models.length) continue
      out[key] = {
        endpoint: typeof v.endpoint === 'string' ? v.endpoint : key,
        models,
        ts: typeof v.ts === 'string' ? v.ts : ''
      }
    }
    return out
  } catch {
    return {}
  }
}

async function writeEndpointModelsCache(endpoint: string, models: string[]): Promise<void> {
  const key = normEndpoint(endpoint)
  const list = Array.from(new Set(models.map((m) => String(m).trim()).filter(Boolean))).slice(0, 1000)
  if (!key || !list.length) return
  const file = path.join(getDataHome(), ENDPOINT_MODELS_FILE)
  const map = await readEndpointModelsCache()
  map[key] = { endpoint, models: list, ts: new Date().toISOString() }
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8')
  await rename(tmp, file)
}

function modelListUrls(baseUrl: string): string[] {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) return []
  const urls = /\/v\d+$/.test(base) ? [`${base}/models`] : [`${base}/v1/models`, `${base}/models`]
  return Array.from(new Set(urls))
}

async function fetchEndpointModelIds(
  baseUrl: string,
  key: string
): Promise<{ ids: string[]; detail: string }> {
  const headers: Record<string, string> = key
    ? { authorization: `Bearer ${key}`, 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : {}
  const ids: string[] = []
  const tried: string[] = []
  for (const url of modelListUrls(baseUrl)) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 6000)
    try {
      const res = await fetch(url, { method: 'GET', signal: ctrl.signal, headers })
      tried.push(`${url}=${res.status}`)
      if (!res.ok) continue
      const body = (await res.json().catch(() => null)) as unknown
      const rows = Array.isArray(body)
        ? body
        : Array.isArray((body as { data?: unknown })?.data)
          ? ((body as { data: unknown[] }).data)
          : Array.isArray((body as { models?: unknown })?.models)
            ? ((body as { models: unknown[] }).models)
            : []
      for (const row of rows) {
        const id =
          typeof row === 'string'
            ? row.trim()
            : String((row as { id?: unknown; name?: unknown; model?: unknown })?.id ?? (row as { name?: unknown })?.name ?? (row as { model?: unknown })?.model ?? '').trim()
        if (id && !ids.includes(id)) ids.push(id)
      }
      if (ids.length) return { ids, detail: `端点返回 ${ids.length} 个模型（${tried.join('，')}）` }
    } catch (e) {
      tried.push(`${url}=${e instanceof Error ? e.name : 'error'}`)
    } finally {
      clearTimeout(timer)
    }
  }
  return { ids: [], detail: `端点未返回模型列表（${tried.join('，') || '无可用路径'}）` }
}

export interface CcEndpointModelsResult {
  /** 同 key 同 endpoint 下可选的模型（已知 ∪ 端点返回） */
  models: string[]
  source: 'endpoint' | 'known'
  detail: string
  cardId?: string
  /** 按密钥池 provider 拉取时回传（用于自动建卡） */
  provider?: string
}

/** 把某个端点的模型列表写进缓存（密钥池页拉取后也让模型选择器可见） */
export async function rememberEndpointModels(endpoint: string, models: string[]): Promise<void> {
  if (models?.length) await writeEndpointModelsCache(endpoint, models)
}

/**
 * 拉取某个端点（卡片 / 密钥池 provider / provider.json 默认端点）的模型列表。
 * 显式动作：只有用户点「拉取模型」时才发这次 GET，不会在列清单时偷偷联网。
 */
export async function listEndpointModels(
  input: { cardId?: string; provider?: string } = {}
): Promise<CcEndpointModelsResult> {
  const providerDoc = await loadProvider()
  const providerId = String(input.provider || '').trim()
  let card: Card | null = null
  let endpoint = ''
  let key = ''
  /** ZCode 来源的已知清单：它自带模型目录，不必等端点回包 */
  let knownOverride: string[] | null = null
  const zcodeId = providerId.startsWith(ZCODE_PROVIDER_PREFIX)
    ? providerId.slice(ZCODE_PROVIDER_PREFIX.length)
    : ''
  if (zcodeId) {
    const p = readZcodeProviders().providers.find((x) => x.id === zcodeId)
    if (!p) throw new Error(`ZCode 里没有可用 provider「${zcodeId}」（配置可能已改，刷新后重试）`)
    endpoint = p.endpoint
    key = p.key
    knownOverride = p.models
  } else if (providerId) {
    const view = (await listPool()).providers.find((p) => p.id === providerId)
    const k = view?.keys.find((x) => x.enabled && x.endpoint)
    if (!view || !k) throw new Error(`provider ${providerId} 没有可用密钥（先在「端点与密钥」页添加）`)
    const plain = (await listPoolEntriesPlain()).find(
      (e) => e.provider === providerId && !e.disabled && keyIdFor(e.provider, e.key) === k.keyId
    )
    endpoint = String(k.endpoint || '').trim()
    key = plain?.key || ''
  } else {
    const cardId = String(input.cardId || '').trim()
    card = cardId ? (await loadCcDoc()).cards.find((c) => c.id === cardId) || null : null
    if (cardId && !card) throw new Error('端点卡片不存在：cardId 已失效')
    endpoint = card ? String(card.baseUrl || '').trim() : defaultEndpoint(providerDoc)
    key = card ? await cardPlainKey(card) : String(providerDoc?.apiKey || '')
  }
  if (!endpoint) throw new Error('默认端点未配置：provider.json 缺 upstream/baseUrl')
  const known = knownOverride
    ? knownOverride
    : card
      ? Array.isArray(card.models)
        ? card.models
        : []
      : (await readEndpointModelsCache())[normEndpoint(endpoint)]?.models || []
  const fetched = await fetchEndpointModelIds(endpoint, key)
  const models = Array.from(new Set([...known, ...fetched.ids].map((m) => String(m).trim()).filter(Boolean)))
  if (models.length) {
    if (card) await updateCard(card.id, { models, defaultModel: card.defaultModel || models[0] })
    else await writeEndpointModelsCache(endpoint, models)
  }
  return {
    models,
    source: fetched.ids.length ? 'endpoint' : 'known',
    detail: fetched.ids.length
      ? fetched.detail
      : `${fetched.detail}；先列出现有 ${models.length} 个模型，可继续手动填写`,
    cardId: card?.id,
    provider: providerId || undefined
  }
}

/** 免费档判定：按端点/订阅自身的标记（OpenCode Zen 匿名免费档、名称含 free/zen/免费）。 */
const FREE_TIER_RE = /(^|[-_:])zen([-_:]|$)|(^|[-_:])free([-_:]|$)|免费/i

export function isFreeTierProvider(id: string, label = ''): boolean {
  return FREE_TIER_RE.test(String(id || '')) || FREE_TIER_RE.test(String(label || ''))
}

/**
 * 聚合所有「订阅端点」的模型：默认端点 + 端点卡片 + 密钥池里还没有卡片的
 * provider（如 OpenCode Zen 免费档）+ ZCode 里已配好的 provider。同一 endpoint
 * 只出现一次并取模型并集；免费档用 free 标记，渲染层把它们标成「免费」。
 *
 * ZCode 那几家刻意**不**参与同端点合并：它们的 key 属于 ZCode 自己的账号，
 * 与 khy 池里同端点的 key 不是一回事，合并后用户选了也说不清用的是哪把钥匙。
 */
async function buildSubscriptions(
  provider: ProviderDoc | null,
  reg: RegistryDoc,
  doc: { cards: Card[] },
  cache: Record<string, CachedModelList>,
  zcodeProviders: ReadonlyArray<ZcodeProvider> = []
): Promise<CcSubscriptionEntry[]> {
  const out: CcSubscriptionEntry[] = []
  const byEndpoint = new Map<string, CcSubscriptionEntry>()
  const add = (entry: CcSubscriptionEntry): void => {
    const ep = normEndpoint(entry.endpoint)
    if (!ep) return
    const existing = byEndpoint.get(ep)
    if (existing) {
      existing.free = existing.free || entry.free
      existing.models = Array.from(new Set([...existing.models, ...entry.models]))
      return
    }
    byEndpoint.set(ep, entry)
    out.push(entry)
  }

  const defaultEp = defaultEndpoint(provider)
  if (defaultEp) {
    add({
      key: '',
      label: `${reg.displayName || '默认'}（默认）`,
      endpoint: defaultEp,
      protocol: 'anthropic',
      free: isFreeTierProvider(reg.provider || '', reg.displayName || ''),
      cardId: '',
      provider: '',
      models: (reg.models || []).map((m) => m.id).filter(Boolean)
    })
  }

  let providers: ProviderView[] = []
  try {
    providers = (await listPool()).providers || []
  } catch {
    providers = []
  }
  // 免费档端点集合：卡片按同一个 endpoint 继承
  const freeEndpoints = new Set<string>()
  for (const p of providers) {
    const free = isFreeTierProvider(p.id, (p.keys || []).map((k) => k.label || '').join(' '))
    if (!free) continue
    for (const k of p.keys || []) if (k.enabled && k.endpoint) freeEndpoints.add(normEndpoint(k.endpoint))
  }

  for (const card of doc.cards || []) {
    const cached = cache[normEndpoint(card.baseUrl)]?.models || []
    add({
      key: card.id,
      label: card.name,
      endpoint: card.baseUrl,
      protocol: normalizeWire(card.protocol),
      free: isFreeTierProvider(card.name) || freeEndpoints.has(normEndpoint(card.baseUrl)),
      cardId: card.id,
      provider: '',
      models: Array.from(new Set([...(Array.isArray(card.models) ? card.models : []), ...cached]))
    })
  }

  for (const p of providers) {
    const key = (p.keys || []).find((k) => k.enabled && k.endpoint)
    if (!key) continue
    const ep = normEndpoint(key.endpoint)
    if (byEndpoint.has(ep)) continue
    add({
      key: `provider:${p.id}`,
      label: p.id,
      endpoint: key.endpoint,
      protocol: '',
      free: freeEndpoints.has(ep),
      cardId: '',
      provider: p.id,
      models: cache[ep]?.models || []
    })
  }

  // ZCode 里已配好的那几家：只收有模型、有密钥的（无 key 的选中也用不了，
  // 与其让用户点完报错，不如不进列表 —— 缺 key 的条目在 zcode.providers 里如实可见）。
  for (const p of zcodeProviders) {
    if (!p.key || p.models.length === 0) continue
    out.push({
      key: `provider:${ZCODE_PROVIDER_PREFIX}${p.id}`,
      label: `${p.label}（ZCode）`,
      endpoint: p.endpoint,
      protocol: p.protocol,
      free: isFreeTierProvider(p.id, p.label),
      cardId: '',
      provider: `${ZCODE_PROVIDER_PREFIX}${p.id}`,
      models: p.models.slice()
    })
  }
  return out
}

function parseRoutedModel(raw: unknown): { pool: string; model: string } | null {
  const s = typeof raw === 'string' ? raw.trim() : ''
  const m = ROUTED_RE.exec(s)
  return m ? { pool: m[1], model: m[2] } : null
}

// Claude Code 2.1.3xx rejects auth config when both AUTH_TOKEN and API_KEY are set.
// Keep exactly one credential: gateway relay uses AUTH_TOKEN; direct provider uses API_KEY.
function setAnthropicCredential(
  env: Record<string, unknown>,
  key: string,
  kind: 'gateway' | 'direct'
): void {
  if (kind === 'gateway') {
    env.ANTHROPIC_AUTH_TOKEN = key
    delete env.ANTHROPIC_API_KEY
  } else {
    env.ANTHROPIC_API_KEY = key
    delete env.ANTHROPIC_AUTH_TOKEN
  }
}

async function poolIndex(cards: Card[]): Promise<{ byCard: Map<string, string>; byPool: Map<string, Card> }> {
  const byCard = new Map<string, string>()
  const byPool = new Map<string, Card>()
  for (const card of cards) {
    const pk = await resolvePoolKeyForCard(card)
    byCard.set(card.id, pk)
    if (pk && !byPool.has(pk)) byPool.set(pk, card)
  }
  return { byCard, byPool }
}

async function slotRoutesFromEnv(
  env: Record<string, unknown>,
  cards: Card[],
  detected: Record<string, DetectedWire> = {}
): Promise<{ active: boolean; slots: Record<keyof CcSlots, CcSlotRoute> }> {
  const { byPool } = await poolIndex(cards)
  const protocols = await readSlotProtocols()
  const slots = {} as Record<keyof CcSlots, CcSlotRoute>
  let active = false
  for (const key of SLOT_KEYS) {
    const raw = typeof env[SLOT_ENV[key]] === 'string' ? String(env[SLOT_ENV[key]]).trim() : ''
    const parsed = parseRoutedModel(raw)
    if (parsed) active = true
    const card = parsed ? byPool.get(parsed.pool) : undefined
    const explicit = normalizeWire(raw ? protocols[raw] : '')
    // 端点实际出口线优先（自动探测缓存），其次才是卡片声明；裸名直连恒为 Anthropic。
    const cardProto = card
      ? normalizeWire(detected[card.id]?.protocol || '') || normalizeWire(card.protocol)
      : ''
    const protocol = explicit || cardProto || (parsed || !raw ? '' : DIRECT_PROTOCOL)
    slots[key] = {
      cardId: card ? card.id : '',
      model: parsed ? parsed.model : raw,
      routed: raw,
      protocol,
      protocolExplicit: Boolean(explicit)
    }
  }
  return { active, slots }
}

function defaultEndpoint(provider: ProviderDoc | null): string {
  return String(provider?.upstream || provider?.baseUrl || '').trim().replace(/\/+$/, '')
}

function normEndpoint(value: string): string {
  return String(value || '').trim().replace(/\/+$/, '').toLowerCase()
}

/** 把 provider.json 的 key 同步到默认卡片自己的池命名空间（cc_switch_<id>）。 */
async function ensureCardKey(
  cardId: string,
  endpoint: string,
  key: string,
  label = DEFAULT_CARD_NAME
): Promise<void> {
  const pool = `cc_switch_${cardId}`
  const expected = keyIdFor(pool, key)
  const card = (await loadCcDoc()).cards.find((c) => c.id === cardId)
  if (card && card.keyId === expected) return
  await addKey({ provider: pool, key, endpoint, label })
  await updateCard(cardId, { keyId: expected })
}

/**
 * Lazily materialize the provider.json endpoint as a ccSwitch card so every
 * routed slot has a pool the gateway can resolve. Returns the fresh card.
 */
async function ensureDefaultCard(provider: ProviderDoc | null, reg: RegistryDoc): Promise<Card> {
  const endpoint = defaultEndpoint(provider)
  if (!endpoint) throw new Error('默认端点未配置：provider.json 缺 upstream/baseUrl')
  const ids = (reg.models || [])
    .filter((m) => m.available)
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
    .map((m) => m.id)
  let doc = await loadCcDoc()
  let card =
    doc.cards.find((c) => c.name === DEFAULT_CARD_NAME) ||
    doc.cards.find((c) => c.protocol === 'anthropic' && normEndpoint(c.baseUrl) === normEndpoint(endpoint))
  if (!card) {
    const r = await addCard({
      name: DEFAULT_CARD_NAME,
      baseUrl: endpoint,
      keyId: '',
      protocol: 'anthropic',
      models: ids,
      defaultModel: ids[0] || ''
    })
    if (!r.ok || !r.cardId) throw new Error(r.error || '创建默认端点卡片失败')
  } else {
    const patch: { baseUrl?: string; models?: string[]; defaultModel?: string } = {}
    if (normEndpoint(card.baseUrl) !== normEndpoint(endpoint)) patch.baseUrl = endpoint
    if (ids.length && (!Array.isArray(card.models) || card.models.length === 0)) patch.models = ids
    if (!card.defaultModel && ids[0]) patch.defaultModel = ids[0]
    if (Object.keys(patch).length) await updateCard(card.id, patch)
  }
  doc = await loadCcDoc()
  card =
    doc.cards.find((c) => c.name === DEFAULT_CARD_NAME) ||
    doc.cards.find((c) => c.protocol === 'anthropic' && normEndpoint(c.baseUrl) === normEndpoint(endpoint))
  if (!card) throw new Error('默认端点卡片创建后不可读')
  if (provider?.apiKey) await ensureCardKey(card.id, endpoint, provider.apiKey)
  return (await loadCcDoc()).cards.find((c) => c.id === card.id) || card
}

/**
 * 把密钥池里的一个 provider（如 OpenCode Zen 免费档）落成端点卡片，
 * 让槽位可以绑定它：模型选择器里选中池 provider 的模型时自动调用。
 */
async function ensureProviderCard(providerId: string): Promise<Card> {
  const view = (await listPool()).providers.find((p) => p.id === providerId)
  const key = view?.keys.find((k) => k.enabled && k.endpoint)
  if (!view || !key) throw new Error(`provider ${providerId} 没有可用密钥（先在「端点与密钥」页添加）`)
  const plain = (await listPoolEntriesPlain()).find(
    (e) => e.provider === providerId && !e.disabled && e.key && keyIdFor(e.provider, e.key) === key.keyId
  )
  if (!plain) throw new Error(`解不出 provider ${providerId} 的明文密钥`)
  const endpoint = String(key.endpoint || '').trim()
  const cached = (await readEndpointModelsCache())[normEndpoint(endpoint)]?.models || []
  let doc = await loadCcDoc()
  let card = doc.cards.find((c) => c.name === providerId && normEndpoint(c.baseUrl) === normEndpoint(endpoint))
  if (!card) {
    const r = await addCard({
      name: providerId,
      baseUrl: endpoint,
      keyId: '',
      protocol: 'openai',
      models: cached,
      defaultModel: cached[0] || ''
    })
    if (!r.ok || !r.cardId) throw new Error(r.error || `为 provider ${providerId} 创建端点卡片失败`)
    doc = await loadCcDoc()
    card = doc.cards.find((c) => c.id === r.cardId)
  }
  if (!card) throw new Error('端点卡片创建后不可读')
  await ensureCardKey(card.id, endpoint, plain.key, providerId)
  return (await loadCcDoc()).cards.find((c) => c.id === card.id) || card
}

/**
 * 把 ZCode 的一个 provider 落成端点卡片（懒建：槽位里第一次选中它时才建）。
 *
 * 为什么必须落成卡片而不是直接引用 ZCode 的配置：Claude Code 的槽位写的是
 * api:<池>:<模型>，网关只能从 khy 自己的池里取 key —— ZCode 的配置文件不在网关
 * 的视野里。卡片 + 卡片自己的池命名空间（cc_switch_<cardId>）让这条链路与手工
 * 卡片完全一致：网关能路由、首页按卡片名分组、之后还能在密钥页里换 key。
 * 卡片按「名字 + 端点」幂等复用，重复应用不会堆出一堆同名卡。
 */
async function ensureZcodeCard(zcodeId: string): Promise<Card> {
  const snapshot = readZcodeProviders()
  const p = snapshot.providers.find((x) => x.id === zcodeId)
  if (!p) {
    throw new Error(`ZCode 里没有可用 provider「${zcodeId}」：刷新一次再看，或在 ZCode 里重新配置`)
  }
  if (!p.key) {
    throw new Error(`ZCode 的 provider「${p.rawId}」没有 API Key：先在 ZCode 里填好密钥`)
  }
  const name = `${p.label}（ZCode）`
  let doc = await loadCcDoc()
  let card = doc.cards.find(
    (c) => c.name === name && normEndpoint(c.baseUrl) === normEndpoint(p.endpoint)
  )
  if (!card) {
    const r = await addCard({
      name,
      baseUrl: p.endpoint,
      keyId: '',
      protocol: toCardProtocol(p.protocol),
      models: p.models,
      defaultModel: p.models[0] || ''
    })
    if (!r.ok || !r.cardId) throw new Error(r.error || `为 ZCode provider ${zcodeId} 创建端点卡片失败`)
    doc = await loadCcDoc()
    card = doc.cards.find((c) => c.id === r.cardId)
  } else if (!(card.models || []).length && p.models.length) {
    // 老卡片（早先手工建的空清单）遇到 ZCode 有清单时补一次，不去覆盖用户已有的清单
    await updateCard(card.id, { models: p.models, defaultModel: card.defaultModel || p.models[0] })
  }
  if (!card) throw new Error('端点卡片创建后不可读（刷新后重试）')
  await ensureCardKey(card.id, p.endpoint, p.key, name)
  return (await loadCcDoc()).cards.find((c) => c.id === card.id) || card
}

interface RoutedWriteInput {
  plan: Record<keyof CcSlots, CcSlotRoute>
  cards: Card[]
  reg: RegistryDoc
  settingsPath: string
  settings: Record<string, unknown>
  gateway: { endpoint: string; token: string }
  /** 裸名槽位统一落到这张卡片（provider.json 默认端点） */
  defaultCardId: string
  /** 显式目标协议（'' = 清除该槽位的覆盖，跟随端点）；未出现的槽位保留原覆盖 */
  protocolOverrides?: Partial<Record<keyof CcSlots, string>>
}

async function writeRoutedPlan(input: RoutedWriteInput): Promise<{ detail: string; targetPath: string }> {
  const { plan, cards, reg, settingsPath, settings, gateway } = input
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
  if (existsSync(settingsPath)) await backupCurrent(settingsPath)

  const base = gateway.endpoint.replace(/\/v1\/?$/, '').replace(/\/+$/, '')
  env.ANTHROPIC_BASE_URL = base
  setAnthropicCredential(env, gateway.token, 'gateway')

  const { byCard } = await poolIndex(cards)
  // 网关模式下不允许裸名（会掉进 builtin-family 级联被 IDE 适配器截走）：
  // 任何还没绑定端点的槽位统一改写成默认端点卡片的三名。
  for (const key of SLOT_KEYS) {
    const route = plan[key]
    if (!route?.model || route.cardId || route.routed.startsWith('api:')) continue
    const pool = byCard.get(input.defaultCardId) || ''
    plan[key] = {
      cardId: input.defaultCardId,
      model: route.model,
      routed: pool ? routableModelName(pool, route.model) : '',
      protocol: normalizeWire(route.protocol),
      protocolExplicit: route.protocolExplicit
    }
  }
  const routedBySlot: Partial<Record<keyof CcSlots, string>> = {}
  for (const key of SLOT_KEYS) {
    const route = plan[key]
    let value = ''
    if (route?.routed && route.routed.startsWith('api:')) {
      // 解不出卡片的既有三名：保留原值，不做静默改写
      value = route.routed
    } else if (route?.model && route.cardId) {
      const pool = byCard.get(route.cardId) || ''
      value = pool ? routableModelName(pool, route.model) : ''
    }
    if (value) {
      env[SLOT_ENV[key]] = value
      routedBySlot[key] = value
    } else {
      delete env[SLOT_ENV[key]]
    }
  }
  const mainValue = routedBySlot.main || ''
  if (mainValue) settings.model = mainValue

  const bareMain = mainValue ? parseRoutedModel(mainValue)?.model || mainValue : ''
  const mainMeta = (reg.models || []).find((m) => m.id === bareMain)
  if (mainMeta?.context && mainMeta.context > 0) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(mainMeta.context)
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(mainMeta.context)
  }

  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.DISABLE_AUTOUPDATER = '1'
  delete env.ANTHROPIC_CUSTOM_MODEL_OPTION
  delete env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME
  delete env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION
  settings.env = env

  // /model 菜单：槽位已绑定的名字 + 各卡片模型的可路由三名
  const options: Array<{ model: string; label: string; description: string }> = []
  const seen = new Set<string>()
  const pushOption = (model: string, label: string, description: string) => {
    if (!model || seen.has(model)) return
    seen.add(model)
    options.push({ model, label, description })
  }
  for (const key of SLOT_KEYS) {
    const value = routedBySlot[key]
    if (value) pushOption(value, `${SLOT_LABEL[key]} · ${plan[key]?.model || ''}`, '槽位已绑定端点')
  }
  for (const card of cards) {
    const pool = byCard.get(card.id) || ''
    if (!pool) continue
    for (const model of (card.models || []).slice(0, 60)) {
      pushOption(routableModelName(pool, model), `${card.name} · ${model}`, `${card.protocol} · 经网关`)
    }
  }
  if (options.length) {
    settings.modelPicker = { replaceBuiltInOptions: false, options: options.slice(0, 200) }
  } else {
    delete settings.modelPicker
  }

  const json = JSON.stringify(settings, null, 2)
  const tmp = `${settingsPath}.tmp-${process.pid}`
  await mkdir(path.dirname(settingsPath), { recursive: true })
  await writeFile(tmp, json, 'utf8')
  await rename(tmp, settingsPath)

  // 槽位目标协议（与 settings.json 的模型名一一对应；不含凭据）
  const existingProtocols = await readSlotProtocols()
  const nextProtocols: Record<string, string> = {}
  for (const key of SLOT_KEYS) {
    const routed = routedBySlot[key]
    if (!routed) continue
    const override = input.protocolOverrides?.[key]
    if (override !== undefined) {
      const proto = normalizeWire(override)
      if (proto) nextProtocols[routed] = proto
    } else if (existingProtocols[routed]) {
      nextProtocols[routed] = existingProtocols[routed]
    }
  }
  await writeSlotProtocols(nextProtocols)

  return {
    detail: `已写入 ${settingsPath}（网关 ${base}；主模型 ${mainValue || '(未设置)'}）`,
    targetPath: settingsPath
  }
}

export interface CcSlotApplyInput {
  slot: CcTarget
  /** '' / 省略 = provider.json 默认端点卡片 */
  cardId?: string
  /** 密钥池 provider（如 OpenCode Zen）：还没有卡片时自动建卡并绑定 */
  provider?: string
  model?: string
  /** 目标协议：anthropic | openai | responses；'' / 'auto' = 跟随端点；undefined = 保留原设置 */
  protocol?: string
}

export type CcEnsureProxy = () => Promise<{
  ok: boolean
  endpoint?: string
  token?: string
  detail?: string
  error?: string
}>

export interface CcSlotApplyDeps {
  /** test seam: skip the real gateway spawn/probe */
  ensureProxy?: CcEnsureProxy
}

function asSlotName(target: CcTarget): keyof CcSlots {
  if (target === 'all') throw new Error('槽位应用必须指定具体槽位（all 走「应用 ▾」的整组写入）')
  if (!(target in SLOT_ENV)) throw new Error(`未知槽位：${target}`)
  return target as keyof CcSlots
}

/**
 * 给单个槽位绑定「端点卡片 + 模型」，并把整套槽位规格写成网关可路由的形式。
 * 未显式配置的槽位保持原值（裸名会被自动改写成默认端点卡片的三名，保证
 * 整个 settings.json 在网关模式下没有会掉进 builtin-family 的裸模型名）。
 */
export async function applyClaudeCodeSlot(
  input: CcSlotApplyInput,
  deps: CcSlotApplyDeps = {}
): Promise<CcApplyResult & { routed: boolean }> {
  const slot = asSlotName(input.slot)
  const model = String(input.model || '').trim()
  if (!model) throw new Error('模型 id 为空：请先选择一个模型')
  const catalog = await loadCatalog()
  const reg = catalog.registry
  const provider = await loadProvider()
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>

  const defCard = await ensureDefaultCard(provider, reg)
  let cards = (await loadCcDoc()).cards
  const providerId = String(input.provider || '').trim()
  // 选中「密钥池 provider」（如 OpenCode Zen 免费档）的模型 = 自动把它落成卡片再绑定；
  // zcode: 前缀 = ZCode 里配好的那家，同样懒建卡片，但 key 取 ZCode 自己的。
  const zcodeId = providerId.startsWith(ZCODE_PROVIDER_PREFIX)
    ? providerId.slice(ZCODE_PROVIDER_PREFIX.length)
    : ''
  const card = zcodeId
    ? await ensureZcodeCard(zcodeId)
    : providerId
      ? await ensureProviderCard(providerId)
      : input.cardId
        ? cards.find((c) => c.id === input.cardId)
        : defCard
  if (!card) throw new Error('端点卡片不存在：cardId 已失效（刷新后重试）')
  cards = (await loadCcDoc()).cards
  const detectedWires = await readDetectedWires()
  const routes = await slotRoutesFromEnv(env, cards, detectedWires)
  const plan = { ...routes.slots }

  const pool = (await poolIndex(cards)).byCard.get(card.id) || ''
  if (!pool) throw new Error('解不出端点卡片的密钥池：请重新绑定该卡片的密钥')
  const explicitProto = normalizeWire(input.protocol)
  // 没有显式目标协议 = 自动识别这个端点实际说的是哪条线，并自动映射转换；
  // 直连 Anthropic 端点时结果就是「无需转换」。
  const auto = explicitProto ? null : await detectCardWire(card, model)
  const autoChanged = auto ? await rememberCardWire(card, auto) : false
  const slotProtocol = explicitProto || auto?.protocol || normalizeWire(card.protocol)
  plan[slot] = {
    cardId: card.id,
    model,
    routed: routableModelName(pool, model),
    protocol: slotProtocol,
    protocolExplicit: Boolean(explicitProto)
  }

  let mainAutoChanged = false
  if (!plan.main.model) {
    const defPool = (await poolIndex(cards)).byCard.get(defCard.id) || ''
    const fallback = (defCard.defaultModel || (reg.models || []).find((m) => m.available)?.id || '').trim()
    if (!fallback || !defPool) throw new Error('主模型未设置，且默认端点卡片没有默认模型：请先为主模型选一个模型')
    const mainAuto = await detectCardWire(defCard, fallback)
    mainAutoChanged = await rememberCardWire(defCard, mainAuto)
    plan.main = {
      cardId: defCard.id,
      model: fallback,
      routed: routableModelName(defPool, fallback),
      protocol: mainAuto.protocol || normalizeWire(defCard.protocol),
      protocolExplicit: false
    }
  }
  if (plan.main.cardId === defCard.id && !defCard.keyId) {
    throw new Error('默认端点缺少密钥：请在 provider.json 配置 key，或为本机默认端点卡片绑定密钥')
  }

  const ensure = deps.ensureProxy || ensureProxyRunning
  const gw = await ensure()
  if (!gw.ok || !gw.endpoint || !gw.token) {
    throw new Error(gw.error || '本地网关不可用：多端点槽位需要 khy 网关分流（动作: 启动网关 目标: 127.0.0.1）')
  }
  // 自动识别的目标协议按槽位落盘：网关热加载这份覆盖，避免长驻网关缓存旧卡片协议。
  // 用户没给显式协议时，auto 结果即该槽位的实际出口线。
  // 只有「探测到」的出口线才写成槽位覆盖（网关热加载需要）；回退到卡片声明时
  // 不写覆盖，否则 UI 会把「跟随端点」误标成「已指定」。
  const confident = auto?.source === 'detected' || auto?.source === 'cached'
  const overrides: Partial<Record<keyof CcSlots, string>> = {}
  if (input.protocol !== undefined || autoChanged) {
    overrides[slot] = explicitProto || (confident ? auto?.protocol || '' : '')
  }
  if (autoChanged) {
    for (const key of SLOT_KEYS) {
      if (key === slot || overrides[key] !== undefined) continue
      const r = plan[key]
      if (r?.cardId === card.id && !r.protocolExplicit) overrides[key] = auto?.protocol || ''
    }
  }
  if (mainAutoChanged) {
    for (const key of SLOT_KEYS) {
      const r = plan[key]
      if (overrides[key] === undefined && r?.cardId === defCard.id && !r.protocolExplicit) {
        overrides[key] = r.protocol || ''
      }
    }
  }
  const written = await writeRoutedPlan({
    plan,
    cards,
    reg,
    settingsPath,
    settings,
    gateway: { endpoint: gw.endpoint, token: gw.token },
    defaultCardId: defCard.id,
    protocolOverrides: Object.keys(overrides).length ? overrides : undefined
  })
  const sourceLabel = explicitProto
    ? '手动指定'
    : auto?.source === 'detected'
      ? '自动识别端点'
      : auto?.source === 'cached'
        ? '自动识别（缓存）'
        : auto?.source === 'declared'
          ? '跟随端点声明'
          : ''
  const protoNote = slotProtocol
    ? `目标协议 ${slotProtocol}（${
        slotProtocol === 'anthropic' ? '无需转换，可直接使用' : `需要转换 Anthropic → ${slotProtocol}`
      }${sourceLabel ? `；${sourceLabel}` : ''}）`
    : ''
  return {
    detail: `${written.detail}（${SLOT_LABEL[slot]} → ${card.name} · ${model}${
      protoNote ? `，${protoNote}` : ''
    }）`,
    targetPath: written.targetPath,
    model,
    target: slot,
    routed: true
  }
}

/**
 * 切回单端点直连：base URL / key 用 provider.json，槽位恢复裸模型名。
 * 这是多端点路由的可逆出口（备份仍可回滚）。
 */
export async function applyClaudeCodeDirect(): Promise<CcApplyResult & { routed: boolean }> {
  const catalog = await loadCatalog()
  const reg = catalog.registry
  const provider = await loadProvider()
  const baseUrl = provider?.baseUrl || reg.baseUrl || ''
  if (!baseUrl) throw new Error('未找到 provider.json：无法确定直连端点')
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>

  for (const key of SLOT_KEYS) {
    const raw = typeof env[SLOT_ENV[key]] === 'string' ? String(env[SLOT_ENV[key]]).trim() : ''
    const parsed = parseRoutedModel(raw)
    if (parsed) env[SLOT_ENV[key]] = parsed.model
  }
  if (!env.ANTHROPIC_MODEL) {
    const fallback = settings.model || (reg.models || []).find((m) => m.available)?.id || ''
    if (!fallback) throw new Error('主模型未设置：请先应用一个模型')
    env.ANTHROPIC_MODEL = String(fallback)
  }
  settings.model = String(env.ANTHROPIC_MODEL)

  if (existsSync(settingsPath)) await backupCurrent(settingsPath)
  env.ANTHROPIC_BASE_URL = baseUrl
  if (provider?.apiKey) {
    setAnthropicCredential(env, provider.apiKey, 'direct')
  } else {
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.DISABLE_AUTOUPDATER = '1'
  const directMain = String(env.ANTHROPIC_MODEL || '')
  const directMeta = (reg.models || []).find((m) => m.id === directMain)
  if (directMeta?.context && directMeta.context > 0) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(directMeta.context)
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(directMeta.context)
  } else {
    delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  }
  const ids = (reg.models || [])
    .filter((m) => m.available)
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
    .map((m) => ({
      model: m.id,
      label: m.name,
      description: `${m.group} · ${m.contextLabel} · ${m.price}/1M · 最低 ${m.minPlanLabel}`
    }))
  if (ids.length) settings.modelPicker = { replaceBuiltInOptions: false, options: ids }
  else delete settings.modelPicker
  settings.env = env

  const json = JSON.stringify(settings, null, 2)
  const tmp = `${settingsPath}.tmp-${process.pid}`
  await mkdir(path.dirname(settingsPath), { recursive: true })
  await writeFile(tmp, json, 'utf8')
  await rename(tmp, settingsPath)
  await writeSlotProtocols({})
  return {
    detail: `已切回直连 ${baseUrl}（槽位使用裸模型名）`,
    targetPath: settingsPath,
    model: String(env.ANTHROPIC_MODEL || ''),
    target: 'all',
    routed: false
  }
}


function keysIn(value: string | undefined): { masked: string; present: boolean } {
  const k = String(value || '').trim()
  if (!k) return { masked: '', present: false }
  const tail = k.slice(-4)
  if (k.length <= 12) return { masked: `••••${tail}`, present: true }
  return { masked: `${k.slice(0, 6)}…${tail}`, present: true }
}

/** provider.json 的落点：优先已存在的那份，否则第一个候选目录 */
function providerFilePath(): string {
  const dirs = externalDirCandidates()
  for (const dir of dirs) {
    const f = path.join(dir, 'provider.json')
    if (existsSync(f)) return f
  }
  return path.join(dirs[0], 'provider.json')
}

function backupsDirFor(settingsPath: string): string {
  return path.join(path.dirname(settingsPath), 'backups')
}

function listBackups(settingsPath: string): CcBackupEntry[] {
  const dir = backupsDirFor(settingsPath)
  if (!existsSync(dir)) return []
  const out: CcBackupEntry[] = []
  for (const name of readdirSync(dir)) {
    if (!/^settings\..+\.json$/.test(name)) continue
    const full = path.join(dir, name)
    try {
      const st = statSync(full)
      const doc = JSON.parse(readFileSync(full, 'utf8').replace(/^\uFEFF/, ''))
      const env = (doc.env && typeof doc.env === 'object' ? doc.env : {}) as Record<string, unknown>
      out.push({
        file: name,
        ts: st.mtime.toISOString(),
        model: typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL : String(doc.model || ''),
        baseUrl: typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : ''
      })
    } catch {
      /* 坏备份不入场，留给人工处理 */
    }
  }
  return out.sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(0, 50)
}

async function backupCurrent(settingsPath: string): Promise<CcBackupEntry> {
  if (!existsSync(settingsPath)) throw new Error(`当前没有 settings.json 可备份：${settingsPath}`)
  const dir = backupsDirFor(settingsPath)
  await mkdir(dir, { recursive: true })
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `settings.${ts}.json`
  await copyFile(settingsPath, path.join(dir, name))
  const doc = await readJsonSafe(settingsPath)
  const env = (doc.env && typeof doc.env === 'object' ? doc.env : {}) as Record<string, unknown>
  return {
    file: name,
    ts: new Date().toISOString(),
    model: typeof env.ANTHROPIC_MODEL === 'string' ? env.ANTHROPIC_MODEL : String(doc.model || ''),
    baseUrl: typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : ''
  }
}

/**
 * /model 菜单选项：已绑槽位模型 + 免费卡（名字含 free/zen）上 `:free` 后缀的模型。
 *
 * 规则来自 2026-12-08 用户裁定「claude code 中只用这 6 个模型（tierflow/tierflow_pro
 * + 免费档），其他模型在 khyaihub 手动添加与替换」：只认 `:free` 后缀 —— Command Code
 * 自己的免费档命名（tinsel/beam/glyph/flint）；opencode-zen 的 `-free` 连字符形态不匹配，
 * 付费卡的完整目录不再倾倒。槽位条目在前且去重（换模型/加槽位即时生效）。
 */
export function buildPickerOptions(
  routedBySlot: Partial<Record<string, string>>,
  cards: ReadonlyArray<{ id: string; name: string; protocol?: string; models?: string[] }>,
  byCard: ReadonlyMap<string, string>,
  extraModels: ReadonlyArray<string> = [],
  preferCardId = '',
): Array<{ model: string; label: string; description: string }> {
  const options: Array<{ model: string; label: string; description: string }> = []
  const seen = new Set<string>()
  const pushOption = (model: string, label: string, description: string) => {
    if (!model || seen.has(model)) return
    seen.add(model)
    options.push({ model, label, description })
  }
  for (const key of SLOT_KEYS) {
    const value = routedBySlot[key]
    if (value) {
      pushOption(value, `${SLOT_LABEL[key]} · ${parseRoutedModel(value)?.model || value}`, '槽位已绑定端点')
    }
  }
  // 免费卡判据刻意不用全局的 isFreeTierProvider：它的边界字符集不认括号
  // （「Command Code (Free)」不匹配），而放宽全局规则会让同端点的付费卡经
  // freeEndpoints 继承免费标记 —— 端点共享（两张卡都指 api.commandcode.ai）。
  const pickerFreeCard = (name: string): boolean => /free|zen/i.test(String(name || ''))
  for (const card of cards) {
    if (!pickerFreeCard(card.name)) continue
    const pool = byCard.get(card.id) || ''
    if (!pool) continue
    for (const model of card.models || []) {
      if (!/:free$/i.test(String(model))) continue
      pushOption(routableModelName(pool, model), `${card.name} · ${model}`, '免费 · 经网关')
    }
  }
  // 手动追加清单（cc_picker_extras.json）：按卡片归属解析成可路由三名，
  // 优先默认端点的池（用户点名加进来的模型，如 gpt-6-luna / deepseek 4.1 flash）。
  for (const model of extraModels) {
    const id = String(model || '').trim()
    if (!id) continue
    const owners = cards.filter((c) => (c.models || []).includes(id) && byCard.get(c.id))
    if (owners.length === 0) continue
    const owner = owners.find((c) => c.id === preferCardId) || owners[0]
    pushOption(routableModelName(byCard.get(owner.id) as string, id), `${owner.name} · ${id}`, '手动添加 · 经网关')
  }
  return options
}

export type SlotTransport = {
  mode: 'direct' | 'gateway'
  reason: string
  /** direct 时的唯一目标端点（任何单端点卡片，不限默认端点：2026-12-08 用户裁定
   *  「tierflow 是双线端点，不需要翻译，直连自然是可行的」） */
  targetCardId?: string
  targetBaseUrl?: string
}

/**
 * 直连 / 网关的判定。
 *
 * 由来（2026-12-08 用户裁定）：「不需要翻译的，断开 khyaihub 网关依然要能直连」。
 * 已绑槽位全落在同一个端点、且出口线都是 Anthropic（无协议转换）时，网关没有存在
 * 价值 —— 直接写该端点 + 裸模型名（用卡片自己的密钥），Claude Code 断开网关也能用。
 * 不限默认端点：tierflow 这类双线端点同样可以直连。
 *
 * 任一条件不满足（有 OpenAI/Responses/Gemini 线要转换、跨多个端点分流、协议未知）
 * 就继续走网关。保守优先：未知一律按需要网关处理。
 */
export function decideSlotTransport(
  plan: Partial<Record<string, { model?: string; cardId?: string; protocol?: string }>>,
  cards: ReadonlyArray<{ id: string; baseUrl?: string }>,
  defaultCardId: string,
): SlotTransport {
  const bound = Object.values(plan).filter(
    (r): r is { model?: string; cardId?: string; protocol?: string } => Boolean(r && r.model),
  )
  if (bound.length === 0) return { mode: 'gateway', reason: '没有已绑槽位' }
  const cardById = new Map(cards.map((c) => [c.id, c]))
  const norm = (u: string): string => String(u || '').trim().replace(/\/+$/, '')
  let endpoint = ''
  let targetCardId = ''
  for (const route of bound) {
    const card = route.cardId ? cardById.get(route.cardId) : null
    if (!card) return { mode: 'gateway', reason: '存在未绑定端点的槽位' }
    const cardEndpoint = norm(card.baseUrl || '')
    if (!cardEndpoint) return { mode: 'gateway', reason: '端点未知' }
    if (!endpoint) {
      endpoint = cardEndpoint
      // 主槽卡片优先作为直连目标（同端点多卡时密钥等价，取最稳定的那张）
      targetCardId = plan.main?.cardId || route.cardId || card.id
    } else if (cardEndpoint !== endpoint) {
      return { mode: 'gateway', reason: '槽位跨多个端点，需要网关分流' }
    }
    if (normalizeWire(route.protocol || '') !== 'anthropic') {
      return { mode: 'gateway', reason: '存在需要协议转换的槽位（非 Anthropic 线）' }
    }
  }
  // 目标卡必须仍在名单里（跨卡同端点时以主槽卡为准）
  const targetCard = cardById.get(targetCardId) || cardById.get(bound[0].cardId || '')
  if (!targetCard) return { mode: 'gateway', reason: '端点卡片不可用' }
  return {
    mode: 'direct',
    reason: '已绑槽位都在同一个端点且为 Anthropic 线：直连（无需协议转换，网关可关闭）',
    targetCardId: targetCard.id,
    targetBaseUrl: norm(targetCard.baseUrl || ''),
  }
}

/**
 * 直连模式的 /model 菜单：槽位里写的裸名 + 清单里的 :free 模型。
 * 付费目录不倾倒（直连菜单是给「已经决定直连」的人收紧选项用的），
 * 手动追加的模型只在清单里存在时才收（端点认得的才写得出可用配置）。
 */
export function buildDirectPickerOptions(
  slotModels: ReadonlyArray<string>,
  catalogModels: ReadonlyArray<{ id?: unknown; name?: unknown; contextLabel?: unknown }>,
  extraModels: ReadonlyArray<string> = [],
): Array<{ model: string; label: string; description: string }> {
  const options: Array<{ model: string; label: string; description: string }> = []
  const seen = new Set<string>()
  const push = (model: string, label: string, description: string): void => {
    if (!model || seen.has(model)) return
    seen.add(model)
    options.push({ model, label, description })
  }
  for (const model of slotModels) {
    const id = String(model || '').trim()
    if (id) push(id, `槽位 · ${id}`, '已绑定槽位')
  }
  for (const meta of catalogModels) {
    const id = String(meta?.id || '')
    if (!/:free$/i.test(id)) continue
    push(id, String(meta?.name || id), `免费 · ${String(meta?.contextLabel || '')}`.replace(/ · $/, ''))
  }
  const known = new Set(catalogModels.map((m) => String(m?.id || '')))
  for (const model of extraModels) {
    const id = String(model || '').trim()
    if (!id || !known.has(id)) continue // 直连菜单只放清单里存在的模型（端点认得）
    push(id, id, '手动添加')
  }
  return options
}

/**
 * 裸名槽位切回网关模式时该落哪张卡：sidecar 里记过的那张（且模型确实属于它）优先，
 * 否则落默认端点卡。纯函数，测试直接覆盖。
 */
export function pickBareSlotCardId(
  bindings: Record<string, string>,
  slotKey: string,
  model: string,
  cards: ReadonlyArray<{ id: string; models?: string[] }>,
  defaultCardId: string,
): string {
  const recorded = bindings[slotKey]
  if (recorded) {
    const card = cards.find((c) => c.id === recorded)
    if (card && (card.models || []).includes(model)) return recorded
  }
  return defaultCardId
}

/**
 * 已绑槽位里已知 context 的最小值；全无数据 → null（调用方不写 cap，保留用户手设值）。
 * routed 名先解出裸模型 id 再查清单（api:<线>:<模型> → <模型>）。
 */
export function computeSlotContextCap(
  regModels: ReadonlyArray<{ id?: unknown; context?: unknown }>,
  routedBySlot: Partial<Record<string, string>>,
): number | null {
  const contexts: number[] = []
  for (const routed of Object.values(routedBySlot)) {
    const bare = parseRoutedModel(routed || '')?.model || String(routed || '')
    const meta = regModels.find((m) => String(m?.id || '') === bare)
    const context = Number(meta?.context)
    if (Number.isFinite(context) && context > 0) contexts.push(context)
  }
  if (contexts.length === 0) return null
  return Math.min(...contexts)
}

/** 任一 Claude 槽位 env 写的是可路由三名（api:<线>:<模型>）→ 这些槽位的请求必须经
 *  khy 网关分流，网关自愈看护才允许自动拉起；全直连说明用户主动脱离网关，看护不得
 *  抢回。只读 settings.json，不碰卡片与密钥；读不到（外部文件被移走、坏 JSON）一律
 *  返回 false —— 看护宁可不动作，也不做意外重启。 */
export async function claudeSlotsNeedGateway(): Promise<boolean> {
  try {
    const catalog = await loadCatalog()
    const provider = await loadProvider()
    const settingsPath = resolveSettingsPath(catalog, provider)
    if (!existsSync(settingsPath)) return false
    const doc = await readJsonSafe(settingsPath)
    const env = (doc.env && typeof doc.env === 'object' ? doc.env : {}) as Record<string, unknown>
    for (const envName of Object.values(SLOT_ENV)) {
      const value = env[envName]
      if (typeof value === 'string' && /^api:/i.test(value.trim())) return true
    }
    return false
  } catch {
    return false
  }
}

/** Claude Code 当前传输形态（托盘状态行用）：任一槽位是路由名 → 经网关；否则直连
 *  provider 端点。只读 settings.json，失败按「未配置」返回。 */
export async function readClaudeTransport(): Promise<{ routed: boolean; endpoint: string }> {
  try {
    const catalog = await loadCatalog()
    const provider = await loadProvider()
    const settingsPath = resolveSettingsPath(catalog, provider)
    const settings = await readJsonSafe(settingsPath)
    const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
    const endpoint = typeof env.ANTHROPIC_BASE_URL === 'string' ? String(env.ANTHROPIC_BASE_URL).trim() : ''
    const routed = SLOT_KEYS.some((key) => /^api:/i.test(String(env[SLOT_ENV[key]] || '').trim()))
    return { routed, endpoint }
  } catch {
    return { routed: false, endpoint: '' }
  }
}

export async function listClaudeCodeModels(): Promise<CcModelsListResult> {
  const catalog = await loadCatalog()
  const reg = catalog.registry
  const provider = await loadProvider()
  const baseUrl = provider?.baseUrl || reg.baseUrl || ''
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
  const slots = slotsFromEnv(env, String(settings.model || ''))
  const currentBase = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : ''
  const keys = keysIn(provider?.apiKey)
  const doc = await loadCcDoc()
  const detectedWires = await readDetectedWires()
  const routes = await slotRoutesFromEnv(env, doc.cards, detectedWires)
  const endpointModelsCache = await readEndpointModelsCache()
  const defaultModels = endpointModelsCache[normEndpoint(defaultEndpoint(provider))]?.models || []
  const zcodeRead = readZcodeProviders()
  const subscriptions = await buildSubscriptions(
    provider,
    reg,
    doc,
    endpointModelsCache,
    zcodeRead.providers
  )
  // settings.json 里已经出现过的模型名：即使清单/端点拉取都没覆盖，也要能继续选
  const known = new Set<string>()
  for (const key of SLOT_KEYS) {
    const raw = env[SLOT_ENV[key]]
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) continue
    known.add(parseRoutedModel(text)?.model || text)
  }
  const customOpt =
    typeof env.ANTHROPIC_CUSTOM_MODEL_OPTION === 'string' ? env.ANTHROPIC_CUSTOM_MODEL_OPTION : ''
  for (const m of customOpt.split(/[,\n]/)) if (m.trim()) known.add(m.trim())
  const picker = settings.modelPicker as { options?: Array<{ model?: unknown }> } | undefined
  for (const opt of picker?.options || []) {
    const raw = String(opt?.model || '')
      .trim()
      .replace(/^api:[^:]+:/, '')
    if (raw) known.add(raw)
  }
  const gateway = await proxyStatus()
  const token = readProxyToken()
  const cards: CcEndpointCard[] = doc.cards.map((c) => ({
    id: c.id,
    name: c.name,
    baseUrl: c.baseUrl,
    protocol: c.protocol,
    /** 自动识别到的实际出口线（空 = 还没探测过） */
    detectedProtocol: normalizeWire(detectedWires[c.id]?.protocol || ''),
    models: Array.isArray(c.models) ? c.models : [],
    defaultModel: c.defaultModel || '',
    keyBound: Boolean(c.keyId)
  }))
  const models = (reg.models || []).map((m) => ({
    id: m.id,
    name: m.name,
    group: m.group,
    contextLabel: m.contextLabel,
    price: m.price,
    minPlanLabel: m.minPlanLabel,
    available: Boolean(m.available),
    vision: Boolean(m.vision),
    description: m.description || ''
  }))
  return {
    providerName: reg.displayName || 'Command Code',
    baseUrl,
    upstream: provider?.upstream || reg.upstream || '',
    accountPlan: provider?.accountPlan || reg.accountPlan || '',
    catalogVersion: reg.catalogVersion || '',
    catalogSource: catalog.source,
    modelsDir: catalog.externalDir || '',
    settingsPath,
    current: { model: slots.main, baseUrl: currentBase },
    slots,
    keyMasked: keys.masked,
    keyPresent: keys.present,
    shim: await shimState(baseUrl),
    cards,
    routing: {
      active: routes.active,
      gateway: { running: gateway.running, endpoint: gateway.endpoint, tokenPresent: Boolean(token) },
      slots: routes.slots
    },
    defaultModels,
    knownModels: Array.from(known),
    subscriptions,
    zcode: {
      file: zcodeRead.file,
      ok: zcodeRead.ok,
      error: zcodeRead.error,
      providers: summarizeZcodeProviders(zcodeRead),
      skipped: zcodeRead.skipped
    },
    models,
    backups: listBackups(settingsPath)
  }
}

const TARGET_LABEL: Record<CcTarget, string> = {
  all: '全部槽位',
  main: '主模型',
  opus: 'Opus 档',
  sonnet: 'Sonnet 档',
  haiku: 'Haiku 档',
  fable: 'Fable 档',
  subagent: '子智能体'
}

export async function applyClaudeCodeModel(
  modelId: string,
  target: CcTarget = 'all',
  deps: CcSlotApplyDeps = {}
): Promise<CcApplyResult> {
  const id = String(modelId || '').trim()
  if (!id) throw new Error('模型 id 为空')
  if (!TARGET_LABEL[target]) throw new Error(`未知槽位：${target}`)
  const catalog = await loadCatalog()
  const reg = catalog.registry
  const model = (reg.models || []).find((m) => m.id === id)
  if (!model) throw new Error(`模型不在清单中：${id}`)
  const provider = await loadProvider()
  const baseUrl = provider?.baseUrl || reg.baseUrl || ''
  if (!baseUrl) throw new Error('未找到 provider.json：无法确定端点与密钥（端点只在外部配置里，不进仓库）')
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const initialEnv = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>

  // 已处于多端点路由模式：应用清单模型 = 绑到「默认端点卡片」的三名，
  // 否则写裸名会让这个槽位绕开网关、被 builtin-family 级联截走。
  const detectedWires = await readDetectedWires()
  const current = await slotRoutesFromEnv(initialEnv, (await loadCcDoc()).cards, detectedWires)
  if (current.active) {
    const def = await ensureDefaultCard(provider, reg)
    const cards = (await loadCcDoc()).cards
    const pool = (await poolIndex(cards)).byCard.get(def.id) || ''
    if (!pool) throw new Error('解不出默认端点卡片的密钥池：请重新绑定该卡片的密钥')
    // 换模型时自动识别默认端点出口线：Anthropic → 直通；OpenAI/Responses → 自动转换
    const auto = await detectCardWire(def, id)
    const autoChanged = await rememberCardWire(def, auto)
    const targetProto = auto.protocol || normalizeWire(def.protocol)
    const entry: CcSlotRoute = {
      cardId: def.id,
      model: id,
      routed: routableModelName(pool, id),
      protocol: targetProto,
      protocolExplicit: false
    }
    const plan = { ...current.slots }
    const setSlots: Array<keyof CcSlots> =
      target === 'all' ? ['main', 'opus', 'sonnet', 'haiku', 'fable'] : [target as keyof CcSlots]
    for (const slot of setSlots) plan[slot] = entry
    if (!plan.main.model) plan.main = entry
    const ensure = deps.ensureProxy || ensureProxyRunning
    const gw = await ensure()
    if (!gw.ok || !gw.endpoint || !gw.token) {
      throw new Error(gw.error || '本地网关不可用：多端点槽位需要 khy 网关分流（动作: 启动网关 目标: 127.0.0.1）')
    }
    // 应用模型 = 跟随端点：清掉这些槽位的手动覆盖；只有探测到出口线时才写覆盖，
    // 回退到卡片声明时让网关直接读卡片（避免 UI 误标「已指定」）。
    const confident = auto.source === 'detected' || auto.source === 'cached'
    const overrides: Partial<Record<keyof CcSlots, string>> = {}
    for (const slot of setSlots) overrides[slot] = confident ? targetProto : ''
    if (autoChanged) {
      for (const key of SLOT_KEYS) {
        if (overrides[key] === undefined && plan[key]?.cardId === def.id && !plan[key]?.protocolExplicit) {
          overrides[key] = targetProto
        }
      }
    }
    const written = await writeRoutedPlan({
      plan,
      cards,
      reg,
      settingsPath,
      settings,
      gateway: { endpoint: gw.endpoint, token: gw.token },
      defaultCardId: def.id,
      protocolOverrides: overrides
    })
    const protoNote = targetProto
      ? `目标协议 ${targetProto}（${
          targetProto === 'anthropic' ? '无需转换，可直接使用' : `需要转换 Anthropic → ${targetProto}`
        }；${auto.source === 'detected' ? '自动识别端点' : auto.source === 'cached' ? '自动识别（缓存）' : '跟随端点声明'}）`
      : ''
    return {
      detail: `${written.detail}（${TARGET_LABEL[target]} = ${id}，经网关${protoNote ? `，${protoNote}` : ''}）`,
      targetPath: written.targetPath,
      model: id,
      target
    }
  }

  // 写入前备份（备份失败就不写：宁可报错，不留下不可回滚的改动）
  if (existsSync(settingsPath)) await backupCurrent(settingsPath)

  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
  env.ANTHROPIC_BASE_URL = baseUrl
  if (provider?.apiKey) {
    setAnthropicCredential(env, provider.apiKey, 'direct')
  }
  const setMain = target === 'all' || target === 'main'
  if (setMain) {
    env.ANTHROPIC_MODEL = id
    settings.model = id
    const ctxTokens = model.context && model.context > 0 ? String(model.context) : '1024000'
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = ctxTokens
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = ctxTokens
    delete env.ANTHROPIC_CUSTOM_MODEL_OPTION
    delete env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME
    delete env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION
  }
  const tierKey: Record<string, string> = {
    opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
    haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL'
  }
  for (const [slot, key] of Object.entries(tierKey)) {
    if (target === 'all' || target === slot) env[key] = id
  }
  if (target === 'subagent') env.CLAUDE_CODE_SUBAGENT_MODEL = id
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  env.DISABLE_AUTOUPDATER = '1'
  settings.env = env

  // /model 菜单里直接列出整份清单（v2.1.242+ 的 user 级 modelPicker）
  const options = (reg.models || [])
    .filter((m) => m.available)
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
    .map((m) => ({
      model: m.id,
      label: m.name,
      description: `${m.group} · ${m.contextLabel} · ${m.price}/1M · 最低 ${m.minPlanLabel}`
    }))
  if (options.length) settings.modelPicker = { replaceBuiltInOptions: false, options }

  const json = JSON.stringify(settings, null, 2)
  const tmp = `${settingsPath}.tmp-${process.pid}`
  await mkdir(path.dirname(settingsPath), { recursive: true })
  await writeFile(tmp, json, 'utf8')
  await rename(tmp, settingsPath)

  return {
    detail: `已写入 ${settingsPath}（${TARGET_LABEL[target]} = ${id}，清单 ${options.length} 条）`,
    targetPath: settingsPath,
    model: id,
    target
  }
}

export async function backupClaudeCodeSettings(): Promise<CcBackupEntry> {
  const catalog = await loadCatalog()
  const provider = await loadProvider()
  const settingsPath = resolveSettingsPath(catalog, provider)
  return backupCurrent(settingsPath)
}

export async function restoreClaudeCodeSettings(file: string): Promise<{ detail: string; targetPath: string }> {
  const name = path.basename(String(file || ''))
  if (!/^settings\..+\.json$/.test(name)) throw new Error('只接受 backups/ 下的 settings.<时间>.json')
  const catalog = await loadCatalog()
  const provider = await loadProvider()
  const settingsPath = resolveSettingsPath(catalog, provider)
  const dir = backupsDirFor(settingsPath)
  const src = path.join(dir, name)
  if (!existsSync(src)) throw new Error(`备份不存在：${name}`)
  // 恢复前先把现状备份，恢复本身可回滚
  if (existsSync(settingsPath)) await backupCurrent(settingsPath)
  const text = (await readFile(src, 'utf8')).replace(/^\uFEFF/, '')
  JSON.parse(text) // 坏 JSON 不进写入路径
  const tmp = `${settingsPath}.tmp-${process.pid}`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, settingsPath)
  return { detail: `已从备份恢复：${name}`, targetPath: settingsPath }
}

/**
 * 更换外部 provider 的 API Key。
 * 写入外部 provider.json（不进仓库，R2）；若 Claude Code 的 settings 已指向本网关，
 * 同步更新它的鉴权变量（只动本网关，别家 provider 不碰）。返回值只含掩码。
 */
export async function setProviderKey(raw: string): Promise<{ masked: string }> {
  const key = String(raw || '').trim()
  if (key.length < 8) throw new Error('Key 太短：至少 8 个字符')
  const file = providerFilePath()
  const doc = (await readJsonSafe(file)) as unknown as ProviderDoc
  // 多端点模式：默认端点卡片持有同一把 key（网关从密钥池取），先同步再落盘，
  // 避免 provider.json 已更新而网关仍用旧 key 的裂脑状态。
  const defCard = (await loadCcDoc()).cards.find((c) => c.name === DEFAULT_CARD_NAME)
  if (defCard) await ensureCardKey(defCard.id, defaultEndpoint(doc), key)
  const next = { ...doc, apiKey: key }
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
  await rename(tmp, file)

  // 只同步到「已经指向本网关」的配置
  const catalog = await loadCatalog()
  const current = await loadProvider()
  const provider: ProviderDoc = { ...(current || { baseUrl: '' }), apiKey: key }
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
  const base = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : ''
  if (provider.baseUrl && base === provider.baseUrl) {
    if (existsSync(settingsPath)) await backupCurrent(settingsPath)
    setAnthropicCredential(env, key, 'direct')
    settings.env = env
    const stmp = `${settingsPath}.tmp-${process.pid}`
    await writeFile(stmp, JSON.stringify(settings, null, 2), 'utf8')
    await rename(stmp, settingsPath)
  }
  return { masked: keysIn(key).masked }
}

export interface CcEndpointInput {
  name?: string
  baseUrl?: string
  /** anthropic | openai | openai_responses | gemini */
  protocol?: string
  key?: string
  models?: string[] | string
  defaultModel?: string
}

/**
 * Create an endpoint card (endpoint + key + wire) directly from the Claude
 * Code model page. The key goes to the external credential pool under the
 * card's own namespace — never into the repo, never into the renderer state
 * after submit.
 */
export async function addClaudeCodeEndpoint(
  input: CcEndpointInput
): Promise<{ cardId: string; protocol: string; detected: boolean }> {
  const name = String(input.name || '').trim()
  const baseUrl = String(input.baseUrl || '').trim()
  if (!name || !baseUrl) throw new Error('端点名称与 Base URL 必填')
  const protocolRaw = String(input.protocol || '').trim().toLowerCase()
  // 'auto' / 省略 = 建好后自动探测端点实际出口线；其余按用户声明
  const autoProtocol = !protocolRaw || protocolRaw === 'auto'
  const declared = autoProtocol ? 'anthropic' : toCardProtocol(protocolRaw)
  const list = Array.isArray(input.models) ? input.models : String(input.models || '').split(/[,\n]/)
  const models = list.map((s) => String(s).trim()).filter(Boolean)
  const defaultModel = String(input.defaultModel || '').trim() || models[0] || ''
  if (models.length === 0 && defaultModel) models.push(defaultModel)
  const r = await addCard({ name, baseUrl, keyId: '', protocol: declared, models, defaultModel })
  if (!r.ok || !r.cardId) throw new Error(r.error || '创建端点卡片失败')
  const key = String(input.key || '').trim()
  if (key) await ensureCardKey(r.cardId, baseUrl, key, name)

  let protocol = normalizeWire(declared)
  let detected = false
  if (autoProtocol) {
    const card = (await loadCcDoc()).cards.find((c) => c.id === r.cardId)
    if (card) {
      const wire = await detectCardWire(card, defaultModel)
      if (wire.protocol) protocol = wire.protocol
      if (wire.source === 'detected') {
        await rememberCardWire(card, wire)
        detected = true
      }
    }
  }
  return { cardId: r.cardId, protocol, detected }
}

export interface CcProtocolDetectResult {
  /** '' = 无法判定 */
  protocol: '' | CcWireProtocol
  /** 每个候选端点的探测结果（HTTP 状态或错误文本） */
  candidates: Record<string, number | string>
  detail: string
}

function protocolCandidateUrls(baseUrl: string): Record<CcWireProtocol, string> {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '')
  const hasVersion = /\/v\d+$/.test(base)
  return {
    anthropic: hasVersion ? `${base}/messages` : `${base}/v1/messages`,
    openai: hasVersion ? `${base}/chat/completions` : `${base}/v1/chat/completions`,
    responses: hasVersion ? `${base}/responses` : `${base}/v1/responses`
  }
}

async function probeProtocolUrl(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string>,
  timeoutMs = 6000
): Promise<number | string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body)
    })
    return res.status
  } catch (e) {
    return e instanceof Error ? e.name === 'AbortError' ? 'timeout' : 'error' : 'error'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探测外部端点实际支持哪条出口线（三协议）：Anthropic Messages /
 * OpenAI Chat Completions / OpenAI Responses。用户点「识别协议」时调用。
 *
 * 判定只用 HTTP 状态（不读响应体）：2xx / 400 / 422 / 429 说明路由存在；
 * 401 / 403 说明路径存在但鉴权被拒；404 / 405 说明路径不存在。
 * 唯一最高分才返回；并列（例如所有路径都 401）如实返回 ''，不猜。
 */
export async function detectEndpointProtocol(
  baseUrl: string,
  key = '',
  probeModel = '',
  timeoutMs = 6000
): Promise<CcProtocolDetectResult> {
  const base = String(baseUrl || '').trim()
  if (!/^https?:\/\//i.test(base)) throw new Error('Base URL 必须是 http(s) 地址')
  const urls = protocolCandidateUrls(base)
  const auth: Record<string, string> = key
    ? { authorization: `Bearer ${key}`, 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    : {}
  // 用调用方给的模型名（端点卡片上的模型）探测：部分网关对未知模型直接回 404，
  // 会被误判成「路径不存在」。没给模型名时才退回探测占位名。
  const model = String(probeModel || '').trim() || 'khy-protocol-probe'
  const common = { model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
  const responsesBody = { model, input: 'ping', max_output_tokens: 1 }
  const [anthropic, openai, responses] = await Promise.all([
    probeProtocolUrl(urls.anthropic, common, auth, timeoutMs),
    probeProtocolUrl(urls.openai, common, auth, timeoutMs),
    probeProtocolUrl(urls.responses, responsesBody, auth, timeoutMs)
  ])
  const candidates: Record<string, number | string> = { anthropic, openai, responses }
  const score = (value: number | string): number => {
    if (typeof value !== 'number') return 0
    if (value >= 200 && value < 300) return 3
    if (value === 400 || value === 422 || value === 429) return 2
    if (value === 401 || value === 403) return 2
    if (value === 404 || value === 405) return 0
    return 1
  }
  const scored = SLOT_PROTOCOLS.map((p) => ({ p, s: score(candidates[p]) }))
  const max = Math.max(...scored.map((x) => x.s))
  const winners = scored.filter((x) => x.s === max)
  const summary = SLOT_PROTOCOLS.map((p) => `${p}=${candidates[p]}`).join(', ')
  if (max === 0) {
    return { protocol: '', candidates, detail: `三条候选路径都不可达（${summary}）` }
  }
  if (winners.length !== 1) {
    const allAuth = winners.every((w) => candidates[w.p] === 401 || candidates[w.p] === 403)
    if (allAuth) {
      return {
        protocol: '',
        candidates,
        detail: `无法判定：三条路径都返回鉴权失败（401/403），端点可能在路由前就校验 key；请确认 key 有效后重试，或手动选择目标协议（${summary}）`
      }
    }
    // 多条路径都 2xx = 端点同时实现了多种线：按偏好选一条能直通/最通用的，
    // 而不是回「未识别」。anthropic 直通优先，其次 OpenAI Chat，最后 Responses。
    // 只有 2xx 才这样定夺；非 2xx 的并列仍如实返回 ''（不猜）。
    if (max >= 3) {
      const PREFERENCE: CcWireProtocol[] = ['anthropic', 'openai', 'responses']
      const chosen = PREFERENCE.find((p) => winners.some((w) => w.p === p))
      if (chosen) {
        return {
          protocol: chosen,
          candidates,
          detail:
            chosen === 'anthropic'
              ? `识别为 Anthropic Messages：可直接使用，无需协议转换（${summary}）`
              : `识别为目标协议 ${chosen}：需要转换 Anthropic → ${chosen}（${summary}）`
        }
      }
    }
    return {
      protocol: '',
      candidates,
      detail: `无法判定：${winners.map((w) => w.p).join(' / ')} 的探测结果相同（${summary}）；请手动选择`
    }
  }
  const protocol = winners[0].p
  return {
    protocol,
    candidates,
    detail:
      protocol === 'anthropic'
        ? `识别为 Anthropic Messages：可直接使用，无需协议转换（${summary}）`
        : `识别为目标协议 ${protocol}：需要转换 Anthropic → ${protocol}（${summary}）`
  }
}

export interface CcVerifyResult {
  ok: boolean
  status: number | 'error' | 'timeout'
  detail: string
  model: string
  endpoint: string
  /** true = 经 khy 网关（三名路由），false = 直连 provider.json 端点 */
  routed: boolean
}

/**
 * 保存后确认「这个槽位真的能用」：按 settings.json 里已写入的模型名发一个
 * 16-token 的最小请求。路由槽位走本地网关（顺带验证协议转换），直连槽位
 * 直接打 provider 端点。返回状态码 + 失败摘要，UI 以绿/红徽标呈现。
 */
export async function verifyClaudeCodeSlot(slotInput: string): Promise<CcVerifyResult> {
  const slot = String(slotInput || '').trim() as keyof CcSlots
  if (!(slot in SLOT_ENV)) throw new Error(`未知槽位：${slotInput}`)
  const catalog = await loadCatalog()
  const provider = await loadProvider()
  const settingsPath = resolveSettingsPath(catalog, provider)
  const settings = await readJsonSafe(settingsPath)
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, unknown>
  const model = typeof env[SLOT_ENV[slot]] === 'string' ? String(env[SLOT_ENV[slot]]).trim() : ''
  if (!model) {
    throw new Error(`槽位「${SLOT_LABEL[slot] || slot}」还没有模型：先选择并保存`)
  }
  const routed = model.startsWith('api:')
  let endpoint = ''
  let key = ''
  if (routed) {
    const gw = await ensureProxyRunning()
    if (!gw.ok || !gw.endpoint || !gw.token) {
      throw new Error(gw.error || '本地网关不可用：无法验证路由槽位')
    }
    endpoint = String(gw.endpoint).replace(/\/+$/, '')
    key = gw.token
  } else {
    endpoint = String(env.ANTHROPIC_BASE_URL || provider?.upstream || provider?.baseUrl || '')
      .trim()
      .replace(/\/+$/, '')
    key = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || provider?.apiKey || '')
  }
  if (!endpoint) throw new Error('端点未配置：settings.json 缺 ANTHROPIC_BASE_URL')
  const url = /\/v\d+$/.test(endpoint) ? `${endpoint}/messages` : `${endpoint}/v1/messages`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30000)
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-api-key': key,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'ping' }]
      })
    })
    const text = await res.text().catch(() => '')
    if (res.ok) {
      return { ok: true, status: res.status, detail: `模型可用（${res.status}）`, model, endpoint, routed }
    }
    const snippet = text.trim().slice(0, 300)
    return {
      ok: false,
      status: res.status,
      detail: `验证失败（${res.status}）${snippet ? `：${snippet}` : ''}`,
      model,
      endpoint,
      routed
    }
  } catch (e) {
    const timeout = e instanceof Error && e.name === 'AbortError'
    return {
      ok: false,
      status: timeout ? 'timeout' : 'error',
      detail: timeout ? '验证超时（30s）' : `验证请求失败：${e instanceof Error ? e.message : String(e)}`,
      model,
      endpoint,
      routed
    }
  } finally {
    clearTimeout(timer)
  }
}
