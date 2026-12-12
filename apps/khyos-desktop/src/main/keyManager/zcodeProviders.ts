// zcodeProviders — 读 ZCode 桌面端「已配好的 provider」，作为 Claude Code 槽位的订阅来源。
//
// 为什么要有这一层：槽位下拉只认 khy 自己的两份账（api_keys.json 的池 + cc_switch.json
// 的卡片）。ZCode 里配的 TierFlow / APIGOTO / Amoo / StepX / Command Code 从来没进过
// 这两份账，于是首页模型选择器能看见它们（网关侧另有采集），Claude Code 的六个槽位
// 却一个都选不到。这里把 ZCode 的 provider 直接读成槽位可用的订阅行，选中时再由
// claudeCodeModels 懒建一张 cc_switch 卡片 + 绑定 ZCode 自己的 key。
//
// 只读：本模块绝不写 ZCode 的任何文件。密钥只在主进程内流转，投影给渲染层的
// summaries 不含明文（与 keyStore 的「凭据不过 IPC」同一条红线）。
//
// 位置与后端 services/domain/network/phone/zcodeAmooProvider 同口径：
// ZCODE_PROVIDER_CONFIG_FILE 覆盖，否则 ~/.zcode/v2/provider_config.json。
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 槽位下拉里区分 ZCode 来源的前缀；applyClaudeCodeSlot 据此走懒建卡分支。 */
export const ZCODE_PROVIDER_PREFIX = 'zcode:'

export interface ZcodeProvider {
  /** 规整成 poolKey 形态的 id（registrar 只认 /^[a-z0-9][-a-z0-9]*$/） */
  id: string
  /** ZCode 里的原始 providerId，报错文案用，便于用户回 ZCode 里找 */
  rawId: string
  label: string
  endpoint: string
  protocol: 'anthropic' | 'openai'
  models: string[]
  /** 明文 key：只在主进程内使用，绝不出现在 summaries 里 */
  key: string
}

export interface ZcodeProviderSummary {
  id: string
  label: string
  endpoint: string
  protocol: 'anthropic' | 'openai'
  models: string[]
  hasKey: boolean
}

export interface ZcodeProviderReadResult {
  ok: boolean
  file: string
  providers: ZcodeProvider[]
  /** 没进列表的条目与原因；UI 折叠展示，避免用户以为漏读了 */
  skipped: Array<{ id: string; reason: string }>
  error?: string
}

/** ZCode 的 wire 类型 → 卡片协议。openai-responses 仍按 openai 走（网关侧再细分）。 */
const API_TYPE_PROTOCOL: Record<string, 'anthropic' | 'openai'> = {
  'anthropic-messages': 'anthropic',
  'openai-chat-completions': 'openai',
  'openai-responses': 'openai'
}

/** 账号套餐类条目没有独立 API Key，转不进 khy 的池。 */
const ACCOUNT_ACCESS_TYPES = new Set(['zhipu-account'])

function expandHome(p: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir()
  if (p === '~') return home
  if (p.startsWith('~/')) return path.join(home, p.slice(2))
  return p
}

export function zcodeProviderConfigPath(env = process.env): string {
  const explicit = String(env.ZCODE_PROVIDER_CONFIG_FILE || '').trim()
  if (explicit) return path.resolve(expandHome(explicit))
  const home = String(env.USERPROFILE || env.HOME || '').trim() || os.homedir()
  return path.join(home, '.zcode', 'v2', 'provider_config.json')
}

/** 与 customProviderRegistrar 的 poolKey 约束同一条规则：不合规就跳过，不替用户改名。 */
function sanitizePoolKey(raw: unknown): string {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return /^[a-z0-9][-a-z0-9]*$/.test(s) ? s : ''
}

/** personalModelIds 是用户勾选的，modelOrder 是界面排序，取并集保序。 */
function modelIdsOf(config: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const field of ['personalModelIds', 'modelOrder']) {
    const arr = Array.isArray(config[field]) ? (config[field] as unknown[]) : []
    for (const m of arr) {
      const s = String(m || '').trim()
      if (s && !out.includes(s)) out.push(s)
    }
  }
  return out
}

function normalizeEndpoint(raw: unknown): string {
  return String(raw || '').trim().replace(/\/+$/, '')
}

interface ProviderRule {
  providerId?: unknown
  providerName?: unknown
  config?: Record<string, unknown>
}

function mapRule(rule: ProviderRule, skipped: ZcodeProviderReadResult['skipped']): ZcodeProvider | null {
  const config = (rule && rule.config) || {}
  const access = (config.access && typeof config.access === 'object' ? config.access : {}) as Record<string, unknown>
  const api = (config.api && typeof config.api === 'object' ? config.api : {}) as Record<string, unknown>
  const rawId = String((rule && rule.providerId) || '').trim()
  const id = sanitizePoolKey(rawId)
  const accessType = String(access.type || '').trim()
  const apiType = String(api.type || '').trim()
  const endpoint = normalizeEndpoint(api.baseUrl)
  const models = modelIdsOf(config)

  const skip = (reason: string): null => {
    skipped.push({ id: rawId || '(unnamed)', reason })
    return null
  }
  if (!id) return skip(`providerId 不合规: ${rawId || '(空)'}`)
  if (ACCOUNT_ACCESS_TYPES.has(accessType)) return skip('账号套餐（无独立 API Key）')
  if (accessType && accessType !== 'api-key') return skip(`未知凭据类型: ${accessType}`)
  // 没写 api 块的条目（如阶跃的 step-plan）端点由 ZCode 自己的模板接管，
  // 本机推不出来就不猜 —— 与后端 zcodeCatalogImporter 的取舍一致。
  if (!apiType && !endpoint) return skip('ZCode 里没有端点（由 ZCode 模板接管）')
  const protocol = API_TYPE_PROTOCOL[apiType]
  if (!protocol) return skip(`未知 api 类型: ${apiType || '(空)'}`)
  if (!endpoint) return skip('缺 baseUrl')
  if (models.length === 0) return skip('没有模型')

  return {
    id,
    rawId: rawId || id,
    label: String((rule && rule.providerName) || rawId || id).trim(),
    endpoint,
    protocol,
    models,
    key: String(access.apiKey || '').trim()
  }
}

/**
 * 读一次 ZCode 的 provider 配置。fail-soft：文件缺失/坏 JSON 都返回 ok:false + error，
 * 调用方据此把「ZCode 不可用」如实呈现，而不是让槽位页整块崩掉。
 */
export function readZcodeProviders(env = process.env): ZcodeProviderReadResult {
  const file = zcodeProviderConfigPath(env)
  if (!existsSync(file)) {
    return { ok: false, file, providers: [], skipped: [], error: `本机没有 ZCode 配置（${file}）` }
  }
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>
  } catch (e) {
    return {
      ok: false,
      file,
      providers: [],
      skipped: [],
      error: `ZCode 配置读不出（${e instanceof Error ? e.message : String(e)}）`
    }
  }
  const rulesRoot = (doc.config && typeof doc.config === 'object' ? doc.config : {}) as Record<string, unknown>
  const holder = (rulesRoot.providerConfigRules && typeof rulesRoot.providerConfigRules === 'object'
    ? rulesRoot.providerConfigRules
    : {}) as Record<string, unknown>
  const rules = Array.isArray(holder.providerRules) ? (holder.providerRules as ProviderRule[]) : []

  const providers: ZcodeProvider[] = []
  const skipped: ZcodeProviderReadResult['skipped'] = []
  const seen = new Set<string>()
  for (const rule of rules) {
    const mapped = mapRule(rule, skipped)
    if (!mapped) continue
    // 同名 providerId 在 ZCode 里被重复配置时后者覆盖前者（用户最后一次改的那份才算数）
    const dup = providers.findIndex((p) => p.id === mapped.id)
    if (dup >= 0) {
      providers[dup] = mapped
      continue
    }
    if (seen.has(mapped.id)) continue
    seen.add(mapped.id)
    providers.push(mapped)
  }
  return { ok: true, file, providers, skipped }
}

/** 脱敏投影：给渲染层的唯一形状，绝不含 key。 */
export function summarizeZcodeProviders(result: ZcodeProviderReadResult): ZcodeProviderSummary[] {
  return result.providers.map((p) => ({
    id: p.id,
    label: p.label,
    endpoint: p.endpoint,
    protocol: p.protocol,
    models: p.models.slice(),
    hasKey: Boolean(p.key)
  }))
}
