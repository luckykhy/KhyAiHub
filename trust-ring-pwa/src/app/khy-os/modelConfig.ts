import { storage } from '@/shared/lib/storage'

import { errorCodeOf, requestJson } from './http'

export interface ProviderPreset {
  name: string
  baseUrl: string
  apiKey: string
  models: string[]
  defaultModel: string
  note: string
}

export interface ModelConfig {
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
}

export interface ApiProfile {
  id: string
  name: string
  baseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
}

export interface ChatTextPart {
  type: 'text'
  text: string
}

export interface ChatImagePart {
  type: 'image_url'
  image_url: { url: string }
}

export type ChatTurnContent = string | Array<ChatTextPart | ChatImagePart>

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: ChatTurnContent
}

export class ModelError extends Error {
  readonly status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'ModelError'
    this.status = status
  }
}

export const MODEL_CONFIG_KEY = 'khy-os.model.config.v1'
export const MODEL_PROFILES_KEY = 'khy-os.model.profiles.v1'
export const MODEL_ACTIVE_PROFILE_KEY = 'khy-os.model.active-profile.v1'
export const MODEL_CHANGED_EVENT = 'khy-os:model-config-changed'

export const LOCAL_AMOO_PRESET: ProviderPreset = {
  name: '本机 Amoo',
  baseUrl: 'http://127.0.0.1:8899/v1',
  apiKey: '',
  models: ['amoo'],
  defaultModel: 'amoo',
  note: '本机 Amoo 兼容端点；设备本地令牌由原生侧提供，无需远程 API Key。',
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    name: 'Command Code',
    baseUrl: 'https://api.commandcode.ai/v1',
    apiKey: '',
    models: ['deepseek-v3', 'deepseek-r1', 'claude-sonnet-4-20250514', 'gpt-4o'],
    defaultModel: 'deepseek-v3',
    note: 'OpenAI 兼容接口，需要服务商 API Key。',
  },
  {
    name: 'OpenCode Go',
    baseUrl: 'https://api.opencodego.com/v1',
    apiKey: '',
    models: ['gpt-4o', 'claude-sonnet-4-20250514', 'deepseek-v3'],
    defaultModel: 'gpt-4o',
    note: 'OpenAI 兼容接口，需要服务商 API Key。',
  },
  {
    name: 'OpenCode Zen',
    baseUrl: 'https://opencode.ai/zen/v1',
    apiKey: 'public',
    models: ['gpt-4o', 'claude-sonnet-4-20250514', 'deepseek-v3'],
    defaultModel: 'gpt-4o',
    note: 'OpenCode Zen 免费档公开 Key（public），可直接选择模型；账号 Key 可在 opencode.ai/auth 生成。',
  },
  {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: '',
    models: ['openai/gpt-4o', 'anthropic/claude-sonnet-4-20250514', 'deepseek/deepseek-chat', 'google/gemini-2.5-flash'],
    defaultModel: 'deepseek/deepseek-chat',
    note: 'OpenAI 兼容接口，需要 OpenRouter API Key。',
  },
  {
    name: '智谱GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: '',
    models: ['glm-4-flash', 'glm-4-plus', 'glm-4-0520'],
    defaultModel: 'glm-4-flash',
    note: '智谱开放平台 OpenAI 兼容接口，需要 API Key。',
  },
  {
    name: 'Agnes',
    baseUrl: 'https://api.agnes.ai/v1',
    apiKey: '',
    models: ['deepseek-v3', 'gpt-4o'],
    defaultModel: 'deepseek-v3',
    note: 'OpenAI 兼容接口，需要服务商 API Key。',
  },
  {
    name: 'SupXH',
    baseUrl: 'https://api.supxh.com/v1',
    apiKey: '',
    models: ['deepseek-v3', 'gpt-4o'],
    defaultModel: 'deepseek-v3',
    note: 'OpenAI 兼容接口，需要服务商 API Key。',
  },
  {
    name: 'Sense Nova',
    baseUrl: 'https://token.sensenova.cn/v1',
    apiKey: '',
    models: ['nova-3', 'nova-ptc-xl'],
    defaultModel: 'nova-3',
    note: '商汤日日新 OpenAI 兼容接口，需要服务商 API Key。',
  },
]

const EMPTY_CONFIG: ModelConfig = { baseUrl: '', apiKey: '', model: '', systemPrompt: '' }

export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function loadModelConfig(): ModelConfig {
  const raw = storage.get<Partial<ModelConfig>>(MODEL_CONFIG_KEY, {})
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : '',
    systemPrompt: typeof raw.systemPrompt === 'string' ? raw.systemPrompt : '',
  }
}

export function saveModelConfig(config: ModelConfig): void {
  const next: ModelConfig = {
    baseUrl: normalizeBaseUrl(config.baseUrl),
    apiKey: config.apiKey.trim(),
    model: config.model.trim(),
    systemPrompt: config.systemPrompt.trim(),
  }
  storage.set(MODEL_CONFIG_KEY, next)
  window.dispatchEvent(new Event(MODEL_CHANGED_EVENT))
}

export function clearStoredModelConfig(): void {
  storage.remove(MODEL_CONFIG_KEY)
  window.dispatchEvent(new Event(MODEL_CHANGED_EVENT))
}

export function loadApiProfiles(): ApiProfile[] {
  return storage.get<ApiProfile[]>(MODEL_PROFILES_KEY, [])
}

export function saveApiProfiles(profiles: ApiProfile[]): void {
  storage.set(MODEL_PROFILES_KEY, profiles)
}

export function loadActiveProfileId(): string {
  return storage.get<string>(MODEL_ACTIVE_PROFILE_KEY, '')
}

export function saveActiveProfileId(id: string): void {
  storage.set(MODEL_ACTIVE_PROFILE_KEY, id)
}

export function maskApiKey(key: string): string {
  const clean = key.trim()
  if (!clean) return '未填写'
  if (clean.length <= 6) return '••••••'
  return `${clean.slice(0, 2)}••••${clean.slice(-2)}`
}

export function modelConfigReady(config: ModelConfig): boolean {
  return !!normalizeBaseUrl(config.baseUrl) && !!config.model.trim()
}

export type { ModelConfig as ModelSettings }

export function defaultConfig(): ModelConfig {
  return { ...EMPTY_CONFIG }
}

function modelErrorMessage(status: number, data: unknown, forModels: boolean): string {
  if (status === 401 || status === 403) return 'API Key 无效、过期或没有权限'
  if (status === 404) return forModels ? '模型列表路径不存在，请检查 Base URL' : '模型或接口路径不存在，请检查 Base URL 与模型名'
  if (status === 429) return '模型接口限流或额度不足，请稍后重试'
  if (status >= 500) return '模型服务暂时异常，请稍后重试'
  const detail =
    data && typeof data === 'object' && 'error' in data
      ? (data as { error?: unknown }).error
      : undefined
  if (typeof detail === 'string' && detail.trim()) return detail.trim().slice(0, 160)
  return `模型请求未成功（HTTP ${status}），请检查配置后重试`
}

export async function fetchModelList(config: ModelConfig): Promise<string[]> {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) throw new ModelError('请先填写 Base URL')
  const headers: Record<string, string> = {}
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`
  let response: { status: number; data: unknown }
  try {
    response = await requestJson(`${baseUrl}/models`, { headers, timeoutMs: 12000 })
  } catch (error) {
    throw new ModelError(errorCodeOf(error) === 'TIMEOUT' ? '请求模型列表超时，请检查 Base URL 与网络' : '无法连接模型端点，请检查 Base URL 与网络')
  }
  if (response.status >= 400) throw new ModelError(modelErrorMessage(response.status, response.data, true), response.status)
  const record = response.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : null
  const list = Array.isArray(record?.data) ? record.data : Array.isArray(record?.models) ? record.models : Array.isArray(response.data) ? response.data : []
  const ids: string[] = []
  for (const item of list) {
    if (typeof item === 'string') {
      if (item.trim()) ids.push(item.trim())
      continue
    }
    if (item && typeof item === 'object') {
      const id = (item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name
      if (typeof id === 'string' && id.trim()) ids.push(id.trim())
    }
  }
  return Array.from(new Set(ids))
}

export async function testModelConnection(config: ModelConfig): Promise<string> {
  const ids = await fetchModelList(config)
  return ids.length > 0 ? `连接成功，发现 ${ids.length} 个模型` : '连接成功，但模型列表为空，可直接手动填写模型名'
}

export async function chatCompletion(config: ModelConfig, turns: ChatTurn[]): Promise<string> {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const model = config.model.trim()
  if (!baseUrl || !model) {
    throw new ModelError('尚未配置模型：请到「设置 → 模型与 API 配置」填写 Base URL 与模型')
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey.trim()) headers.Authorization = `Bearer ${config.apiKey.trim()}`
  const messages: Array<{ role: string; content: ChatTurnContent }> = []
  if (config.systemPrompt.trim()) messages.push({ role: 'system', content: config.systemPrompt.trim() })
  for (const turn of turns.slice(-20)) messages.push({ role: turn.role, content: turn.content })

  let response: { status: number; data: unknown }
  try {
    response = await requestJson(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: { model, messages, stream: false },
      timeoutMs: 45000,
    })
  } catch (error) {
    throw new ModelError(errorCodeOf(error) === 'TIMEOUT' ? '模型响应超时，请稍后重试' : '无法连接模型端点，请检查 Base URL 与网络')
  }
  if (response.status >= 400) throw new ModelError(modelErrorMessage(response.status, response.data, false), response.status)

  const record = response.data && typeof response.data === 'object' ? (response.data as Record<string, unknown>) : null
  const choices = Array.isArray(record?.choices) ? record.choices : []
  const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : null
  const message = first?.message && typeof first.message === 'object' ? (first.message as Record<string, unknown>) : null
  const content = message?.content ?? record?.message
  if (typeof content === 'string' && content.trim()) return content.trim()
  if (Array.isArray(content)) {
    const text = content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          const item = part as Record<string, unknown>
          if (typeof item.text === 'string') return item.text
          if (typeof item.content === 'string') return item.content
        }
        return ''
      })
      .join('')
      .trim()
    if (text) return text
  }
  throw new ModelError('模型返回了空内容，请重试')
}
