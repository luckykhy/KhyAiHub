import { storage } from '@/shared/lib/storage'

import { errorCodeOf, requestJson } from './http'

export type MarketKind = 'skill' | 'mcp' | 'plugin'

export interface MarketSource {
  id: string
  title: string
  adapter: string
  baseUrls: string[]
  builtin: boolean
  browseOnly: boolean
  note: string
  rawBaseUrl?: string
  token?: string
}

export interface MarketEntry {
  id: string
  sourceId: string
  sourceTitle: string
  title: string
  description: string
  kind: MarketKind
  supported: boolean
  version: string
  upstreamUrl: string
  capabilities: string[]
  config?: Record<string, unknown>
  unsupportedReason: string
  prompt?: string
}

export interface MarketSourceResult {
  source: MarketSource
  entries: MarketEntry[]
  error: string
  fetchedAt: number
}

export interface InstalledMarketEntry {
  id: string
  sourceId: string
  title: string
  description: string
  kind: MarketKind
  version: string
  prompt?: string
  config?: Record<string, unknown>
  installedAt: number
}

const CUSTOM_SOURCES_KEY = 'khy-os.market.sources.v1'
const INSTALLED_KEY = 'khy-os.market.installed.v1'
export const MARKET_CHANGED_EVENT = 'khy-os:market-changed'
const JSON_SUFFIX = '.json'

export const BUILTIN_MARKET_SOURCES: MarketSource[] = [
  {
    id: 'stepfun-openclaw',
    title: '阶跃水产市场',
    adapter: 'stepfun',
    baseUrls: ['https://openclawmp.stepfun.com'],
    builtin: true,
    browseOnly: false,
    note: '公开 Connect RPC；Skill 包可安装，其余形态按兼容性显示。',
  },
  {
    id: 'open-vsx',
    title: 'Open VSX 扩展市场',
    adapter: 'open-vsx',
    baseUrls: ['https://open-vsx.org'],
    builtin: true,
    browseOnly: true,
    note: '手机没有 VS Code 宿主，仅浏览。',
  },
  {
    id: 'kimi-code',
    title: 'Kimi Code 公开插件市场',
    adapter: 'kimi',
    baseUrls: [
      `https://opencharly.github.io/marketplace/kimi${JSON_SUFFIX}`,
      `https://raw.githubusercontent.com/shidesheng0218/kimi-boost/main/marketplace${JSON_SUFFIX}`,
    ],
    builtin: true,
    browseOnly: false,
    rawBaseUrl: 'https://raw.githubusercontent.com',
    note: '公开 marketplace JSON v2；技能按固定 GitHub commit 安装。',
  },
  {
    id: 'mcp-registry',
    title: '官方 MCP Registry',
    adapter: 'mcp-registry',
    baseUrls: ['https://registry.modelcontextprotocol.io'],
    builtin: true,
    browseOnly: false,
    note: '远程 HTTP/SSE 配置可保存；stdio/npm/pypi/oci 在手机端不支持。',
  },
]

export const LOCAL_MARKET_SOURCE: MarketSource = {
  id: 'khy-local',
  title: '本机精选技能',
  adapter: 'local',
  baseUrls: [],
  builtin: true,
  browseOnly: false,
  note: '应用内置的快捷技能包，安装后可在能力页与聊天中直接使用。',
}

export const LOCAL_MARKET_ENTRIES: MarketEntry[] = [
  {
    id: 'local-content-brief',
    sourceId: 'khy-local',
    sourceTitle: '本机精选技能',
    title: '内容摘要',
    description: '把长文、聊天记录或公告整理成要点与下一步建议。',
    kind: 'skill',
    supported: true,
    version: '1.0.0',
    upstreamUrl: '',
    capabilities: ['要点提炼', '行动建议'],
    unsupportedReason: '',
    prompt: '请用要点总结下面内容，并给出下一步建议：\n',
  },
  {
    id: 'local-calc-explain',
    sourceId: 'khy-local',
    sourceTitle: '本机精选技能',
    title: '算式讲解',
    description: '计算算式并给出清晰的计算过程。',
    kind: 'skill',
    supported: true,
    version: '1.0.0',
    upstreamUrl: '',
    capabilities: ['四则运算', '过程说明'],
    unsupportedReason: '',
    prompt: '帮我一步步计算这个算式：',
  },
  {
    id: 'local-device-check',
    sourceId: 'khy-local',
    sourceTitle: '本机精选技能',
    title: '设备与桥检查',
    description: '检查设备、信任环与助手桥状态，给出下一步操作建议。',
    kind: 'skill',
    supported: true,
    version: '1.0.0',
    upstreamUrl: '',
    capabilities: ['设备状态', '桥状态', '排查建议'],
    unsupportedReason: '',
    prompt: '请检查当前设备、信任环与助手桥状态，并告诉我下一步该做什么。',
  },
  {
    id: 'local-trust-ring',
    sourceId: 'khy-local',
    sourceTitle: '本机精选技能',
    title: '信任环流转',
    description: '整理内容并通过信任环流转到另一台设备。',
    kind: 'skill',
    supported: true,
    version: '1.0.0',
    upstreamUrl: '',
    capabilities: ['内容整理', '跨端流转'],
    unsupportedReason: '',
    prompt: '帮我把下面的内容整理后通过信任环流转到另一台设备：\n',
  },
  {
    id: 'local-file-plan',
    sourceId: 'khy-local',
    sourceTitle: '本机精选技能',
    title: '文件整理计划',
    description: '为工作区里的文件生成一套清晰的整理步骤。',
    kind: 'skill',
    supported: true,
    version: '1.0.0',
    upstreamUrl: '',
    capabilities: ['文件归类', '步骤规划'],
    unsupportedReason: '',
    prompt: '请给我一个整理本机工作区文件的操作步骤：',
  },
]

export function loadCustomSources(): MarketSource[] {
  return storage.get<MarketSource[]>(CUSTOM_SOURCES_KEY, []).filter((item) => item && !item.builtin)
}

export function listMarketSources(): MarketSource[] {
  return [LOCAL_MARKET_SOURCE, ...BUILTIN_MARKET_SOURCES, ...loadCustomSources()]
}

export function addCustomSource(url: string, title: string, token: string): { ok: boolean; message: string; source?: MarketSource } {
  const clean = url.trim()
  if (!clean) return { ok: false, message: '请填写自定义插件源 JSON 地址' }
  let parsed: URL
  try {
    parsed = new URL(clean)
  } catch {
    return { ok: false, message: '插件源地址格式有误' }
  }
  if (parsed.protocol !== 'https:') return { ok: false, message: '自定义插件源必须使用 HTTPS' }
  if (!parsed.pathname.endsWith('.json')) return { ok: false, message: '自定义插件源地址必须指向 JSON 清单（.json）' }
  const id = `custom-${btoa(clean).replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)}`
  const existing = loadCustomSources()
  if (existing.some((item) => item.id === id)) return { ok: false, message: '这个插件源已经添加过了' }
  const source: MarketSource = {
    id,
    title: title.trim() || parsed.host,
    adapter: 'custom',
    baseUrls: [clean],
    builtin: false,
    browseOnly: false,
    note: '用户添加的自定义插件源',
    token: token.trim(),
  }
  storage.set(CUSTOM_SOURCES_KEY, [...existing, source])
  return { ok: true, message: '已添加插件源', source }
}

export function removeCustomSource(id: string): void {
  storage.set(
    CUSTOM_SOURCES_KEY,
    loadCustomSources().filter((item) => item.id !== id),
  )
}

export function loadInstalledMarket(): InstalledMarketEntry[] {
  return storage.get<InstalledMarketEntry[]>(INSTALLED_KEY, [])
}

export function installMarketEntry(entry: MarketEntry): void {
  const current = loadInstalledMarket()
  const next: InstalledMarketEntry = {
    id: entry.id,
    sourceId: entry.sourceId,
    title: entry.title,
    description: entry.description,
    kind: entry.kind,
    version: entry.version,
    ...(entry.prompt ? { prompt: entry.prompt } : {}),
    ...(entry.config ? { config: entry.config } : {}),
    installedAt: Date.now(),
  }
  const merged = [next, ...current.filter((item) => item.id !== entry.id)]
  storage.set(INSTALLED_KEY, merged)
  window.dispatchEvent(new Event(MARKET_CHANGED_EVENT))
}

export function uninstallMarketEntry(id: string): void {
  storage.set(
    INSTALLED_KEY,
    loadInstalledMarket().filter((item) => item.id !== id),
  )
  window.dispatchEvent(new Event(MARKET_CHANGED_EVENT))
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function textOf(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function normalizeKind(value: unknown, supported: boolean): MarketKind {
  if (value === 'skill' || value === 'mcp' || value === 'plugin') return value
  return supported ? 'skill' : 'plugin'
}

function customEntryFromRecord(row: Record<string, unknown>, source: MarketSource): MarketEntry | null {
  const id = textOf(row.id, 160) || textOf(row.marketId, 160)
  if (!id) return null
  const kind = normalizeKind(row.kind ?? row.type, row.kind === 'skill' || row.type === 'skill')
  const supported = row.supported === true || kind === 'skill'
  const config = asRecord(row.mcpConfig ?? row.config)
  return {
    id,
    sourceId: source.id,
    sourceTitle: source.title,
    title: textOf(row.title ?? row.displayName ?? row.name, 120) || id,
    description: textOf(row.description ?? row.what, 800),
    kind,
    supported,
    version: textOf(row.version, 60),
    upstreamUrl: textOf(row.upstreamUrl ?? row.source, 400),
    capabilities: Array.isArray(row.capabilities) ? row.capabilities.map((item) => textOf(item, 40)).filter(Boolean) : [],
    ...(config ? { config } : {}),
    unsupportedReason: supported ? '' : textOf(row.unsupportedReason, 300) || '该条目在当前环境不可直接安装。',
    ...(textOf(row.prompt, 2000) ? { prompt: textOf(row.prompt, 2000) } : {}),
  }
}

function authHeaders(source: MarketSource): Record<string, string> {
  return source.token?.trim() ? { authorization: `Bearer ${source.token.trim()}` } : {}
}

async function fetchStepfun(source: MarketSource): Promise<MarketEntry[]> {
  const base = source.baseUrls[0].replace(/\/+$/, '')
  const entries: MarketEntry[] = []
  const seen = new Set<string>()
  const types = [2, 3, 6, 1, 4, 5]
  for (const assetType of types) {
    const response = await requestJson(`${base}/api/step.seafood.catalog.CatalogService/SearchAssets`, {
      method: 'POST',
      headers: { 'connect-protocol-version': '1', ...authHeaders(source) },
      body: { assetType, pageSize: 20 },
      timeoutMs: 12000,
    })
    if (response.status >= 400) continue
    const record = asRecord(response.data)
    const items = Array.isArray(record?.items) ? record.items : []
    for (const item of items) {
      const row = asRecord(item)
      if (!row) continue
      const assetId = textOf(row.assetId, 160)
      if (!assetId || seen.has(assetId)) continue
      seen.add(assetId)
      const supported = assetType === 2
      const name = textOf(row.name, 120) || textOf(row.displayName, 120) || assetId
      entries.push({
        id: assetId,
        sourceId: source.id,
        sourceTitle: source.title,
        title: name,
        description: textOf(row.longDescription, 800) || textOf(row.description, 800),
        kind: supported ? 'skill' : 'plugin',
        supported,
        version: textOf(row.latestSemver, 60),
        upstreamUrl: `${base}/asset/${encodeURIComponent(assetId)}`,
        capabilities: [],
        unsupportedReason: supported ? '' : '该阶跃资产不是 Skill；手机端暂不执行 OpenClaw 插件/agent/触发器/通信器。',
      })
    }
  }
  return entries
}

async function fetchOpenVsx(source: MarketSource): Promise<MarketEntry[]> {
  const base = source.baseUrls[0].replace(/\/+$/, '')
  const seen = new Set<string>()
  const entries: MarketEntry[] = []
  for (const query of ['mcp', 'agent']) {
    const response = await requestJson(
      `${base}/api/-/search?query=${encodeURIComponent(query)}&size=12&sortBy=downloadCount&sortOrder=desc`,
      { headers: authHeaders(source), timeoutMs: 12000 },
    )
    if (response.status >= 400) continue
    const record = asRecord(response.data)
    const extensions = Array.isArray(record?.extensions) ? record.extensions : []
    for (const item of extensions) {
      const row = asRecord(item)
      if (!row) continue
      const namespace = textOf(row.namespace, 80)
      const name = textOf(row.name, 80)
      const id = `${namespace}.${name}`
      if (!namespace || !name || seen.has(id)) continue
      seen.add(id)
      entries.push({
        id,
        sourceId: source.id,
        sourceTitle: source.title,
        title: textOf(row.displayName, 120) || id,
        description: textOf(row.description, 800),
        kind: 'plugin',
        supported: false,
        version: textOf(row.version, 60),
        upstreamUrl: `${base}/${namespace}/${name}`,
        capabilities: [],
        unsupportedReason: 'Open VSX 扩展需要 VS Code 宿主，手机端仅浏览。',
      })
    }
  }
  return entries
}

function parseGitHubSource(raw: string): { owner: string; repo: string; ref: string; subdir: string } | null {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.hostname.toLowerCase() !== 'github.com') return null
  const parts = parsed.pathname.split('/').filter(Boolean)
  if (parts.length < 2) return null
  let ref = ''
  let subdir = ''
  if (parts.length >= 4 && parts[2] === 'tree') {
    ref = parts[3]
    subdir = parts.slice(4).join('/')
  }
  return { owner: parts[0], repo: parts[1].replace(/\.git$/, ''), ref, subdir }
}

async function fetchKimi(source: MarketSource): Promise<MarketEntry[]> {
  const entries: MarketEntry[] = []
  for (const marketUrl of source.baseUrls) {
    const response = await requestJson(marketUrl, { timeoutMs: 12000 })
    if (response.status >= 400) continue
    const market = asRecord(response.data)
    const plugins = Array.isArray(market?.plugins) ? market.plugins : []
    for (const item of plugins.slice(0, 24)) {
      const plugin = asRecord(item)
      if (!plugin) continue
      const sourceUrl = textOf(plugin.source, 400)
      if (!sourceUrl) continue
      const id = textOf(plugin.id, 160) || sourceUrl
      const title = textOf(plugin.displayName, 120) || id
      const inlineSkills = Array.isArray(plugin.skills)
        ? plugin.skills.map((skill) => textOf(skill, 40)).filter(Boolean)
        : textOf(plugin.skills, 40)
          ? [textOf(plugin.skills, 40)]
          : []
      let manifest: Record<string, unknown> | null = null
      const github = parseGitHubSource(sourceUrl)
      if (github && source.rawBaseUrl) {
        const ref = github.ref || 'HEAD'
        const roots = [
          github.subdir
            ? `${source.rawBaseUrl}/${github.owner}/${github.repo}/${ref}/${github.subdir}`
            : '',
          `${source.rawBaseUrl}/${github.owner}/${github.repo}/${ref}`,
        ].filter(Boolean)
        for (const root of roots) {
          for (const candidate of ['kimi.plugin.json', '.kimi-plugin/plugin.json']) {
            try {
              const manifestRes = await requestJson(`${root}/${candidate}`, { timeoutMs: 8000 })
              if (manifestRes.status < 400) {
                manifest = asRecord(manifestRes.data)
                if (manifest) break
              }
            } catch {
              // 尝试下一个清单路径
            }
          }
          if (manifest) break
        }
      }
      const manifestSkillsRaw = manifest?.skills
      const manifestSkills = Array.isArray(manifestSkillsRaw)
        ? manifestSkillsRaw.map((skill) => textOf(skill, 40)).filter(Boolean)
        : textOf(manifestSkillsRaw, 40)
          ? [textOf(manifestSkillsRaw, 40)]
          : []
      const skills = manifestSkills.length > 0 ? manifestSkills : inlineSkills
      const supported = skills.length > 0
      entries.push({
        id,
        sourceId: source.id,
        sourceTitle: source.title,
        title: textOf(manifest?.name, 120) || title,
        description: textOf(manifest?.description, 800) || textOf(plugin.description, 800),
        kind: supported ? 'skill' : 'plugin',
        supported,
        version: textOf(manifest?.version, 60) || textOf(plugin.version, 60),
        upstreamUrl: sourceUrl,
        capabilities: skills,
        unsupportedReason: supported ? '' : '该 Kimi 插件没有可移植的 skills 目录；命令/hooks/agent 形态手机端暂不支持。',
      })
    }
  }
  return entries
}

async function fetchMcpRegistry(source: MarketSource): Promise<MarketEntry[]> {
  const base = source.baseUrls[0].replace(/\/+$/, '')
  const queries = ['github', 'browser', 'search', 'filesystem', 'memory']
  const entries: MarketEntry[] = []
  const seen = new Set<string>()
  for (const query of queries) {
    const response = await requestJson(
      `${base}/v0/servers?search=${encodeURIComponent(query)}&limit=10&version=latest`,
      { headers: authHeaders(source), timeoutMs: 12000 },
    )
    if (response.status >= 400) continue
    const record = asRecord(response.data)
    const servers = Array.isArray(record?.servers) ? record.servers : []
    for (const item of servers) {
      const wrapper = asRecord(item)
      const server = asRecord(wrapper?.server)
      if (!server) continue
      const name = textOf(server.name, 160)
      if (!name || seen.has(name)) continue
      seen.add(name)
      const remotes = Array.isArray(server.remotes) ? server.remotes : []
      let remote: Record<string, unknown> | null = null
      for (const remoteItem of remotes) {
        const candidate = asRecord(remoteItem)
        if (!candidate) continue
        const type = textOf(candidate.type, 40).toLowerCase()
        const url = textOf(candidate.url, 400)
        if ((type === 'streamable-http' || type === 'http' || type === 'sse') && url.startsWith('https://')) {
          remote = candidate
          break
        }
      }
      const remoteType = textOf(remote?.type, 40).toLowerCase()
      const supported = !!remote
      const repository = asRecord(server.repository)
      entries.push({
        id: name,
        sourceId: source.id,
        sourceTitle: source.title,
        title: textOf(server.title, 120) || name.split('/').pop() || name,
        description: textOf(server.description, 800),
        kind: 'mcp',
        supported,
        version: textOf(server.version, 60),
        upstreamUrl: textOf(repository?.url, 400),
        capabilities: supported ? ['远程 MCP'] : [],
        ...(remote ? { config: { type: remoteType === 'sse' ? 'sse' : 'http', url: textOf(remote.url, 400) } } : {}),
        unsupportedReason: supported ? '' : '该 MCP 仅提供 stdio/npm/pypi/oci 启动方式；手机端没有对应运行时。',
      })
    }
  }
  return entries
}

async function fetchCustom(source: MarketSource): Promise<MarketEntry[]> {
  const response = await requestJson(source.baseUrls[0], { headers: authHeaders(source), timeoutMs: 12000 })
  if (response.status >= 400) throw new Error(`HTTP ${response.status}`)
  const record = asRecord(response.data)
  if (!record || record.schema !== 'khy-market-source/v1') throw new Error('自定义源格式不符合 khy-market-source/v1')
  const rows = Array.isArray(record.entries) ? record.entries : []
  const entries: MarketEntry[] = []
  for (const row of rows) {
    const item = asRecord(row)
    if (!item) continue
    const entry = customEntryFromRecord(item, source)
    if (entry) entries.push(entry)
  }
  return entries
}

export async function fetchMarketSource(source: MarketSource): Promise<MarketSourceResult> {
  const fetchedAt = Date.now()
  try {
    let entries: MarketEntry[] = []
    if (source.adapter === 'local') entries = LOCAL_MARKET_ENTRIES
    else if (source.adapter === 'stepfun') entries = await fetchStepfun(source)
    else if (source.adapter === 'open-vsx') entries = await fetchOpenVsx(source)
    else if (source.adapter === 'kimi') entries = await fetchKimi(source)
    else if (source.adapter === 'mcp-registry') entries = await fetchMcpRegistry(source)
    else if (source.adapter === 'custom') entries = await fetchCustom(source)
    else throw new Error(`不认识的插件源适配器：${source.adapter}`)
    return { source, entries, error: '', fetchedAt }
  } catch (error) {
    const code = errorCodeOf(error)
    const message =
      code === 'TIMEOUT'
        ? '读取超时，请检查网络后重试'
        : code === 'NETWORK'
          ? '无法连接该来源，请检查网络或稍后重试'
          : code || '读取插件源失败'
    return { source, entries: [], error: message, fetchedAt }
  }
}

export async function fetchMarketCatalog(): Promise<MarketSourceResult[]> {
  const sources = listMarketSources()
  return await Promise.all(sources.map((source) => fetchMarketSource(source)))
}
