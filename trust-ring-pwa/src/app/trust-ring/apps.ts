import { getBridgeMode, invokeNative, isNativeApiAvailable } from '@/shared/bridge'
import { APP_NAME } from '@/shared/config/app'
import { storage } from '@/shared/lib/storage'

import { newId } from './identity'
import { getClientInstalledApps, isKhyClientAvailable } from './khyClientBridge'
import type { CatalogApp } from './types'

export type AppSource = 'related' | 'host' | 'client' | 'link' | 'manual' | 'remote'

export interface AppEntry {
  id: string
  name: string
  packageName: string
  link?: string
  source: AppSource
  platform?: string
  addedAt: number
}

export interface ParsedAppInput {
  name: string
  packageName: string
  link?: string
}

export interface DetectAppsResult {
  /** 浏览器是否提供关联应用枚举（Chromium getInstalledRelatedApps） */
  browserSupported: boolean
  /** 壳内是否提供宿主应用标识 */
  hostSupported: boolean
  /** 是否在 Khy 客户端内嵌模式（可读取手机已安装应用） */
  clientSupported: boolean
  apps: AppEntry[]
}

const APPS_KEY = 'khy-ring.apps'
const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/

interface RelatedAppItem {
  id?: string
  platform?: string
  url?: string
}

type NavigatorWithRelatedApps = Navigator & {
  getInstalledRelatedApps?: () => Promise<RelatedAppItem[]>
}

export function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.toString()
  } catch {
    return ''
  }
}

function humanizeName(value: string): string {
  return value
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32)
}

/** 解析用户输入：包名或应用商店 / 官网链接 */
export function parseAppInput(input: string): ParsedAppInput | null {
  const raw = input.trim()
  if (!raw) return null
  if (PACKAGE_RE.test(raw)) {
    const parts = raw.split('.')
    return { name: humanizeName(parts[parts.length - 1] || raw), packageName: raw }
  }
  const link = normalizeHttpUrl(raw)
  if (!link) return null
  const url = new URL(link)
  const host = url.hostname.toLowerCase()
  if (host.endsWith('play.google.com')) {
    const id = url.searchParams.get('id') ?? ''
    if (PACKAGE_RE.test(id)) {
      return { name: humanizeName(id.split('.').pop() || id), packageName: id, link }
    }
  }
  if (host.endsWith('apple.com')) {
    const match = url.pathname.match(/\/app\/([^/]+)\/id(\d+)/i)
    if (match) {
      return { name: humanizeName(decodeURIComponent(match[1])), packageName: `id${match[2]}`, link }
    }
    const id = url.searchParams.get('id') ?? ''
    if (id) return { name: 'App Store 应用', packageName: `id${id}`, link }
  }
  if (host.includes('appgallery.huawei.com')) {
    const match = `${url.pathname}${url.hash}`.match(/\/app\/([A-Za-z0-9]+)/)
    const appId = match ? match[1] : ''
    return {
      name: appId ? `华为应用 ${appId}` : '华为应用',
      packageName: appId ? `huawei:${appId}` : '',
      link,
    }
  }
  return { name: humanizeName(host.replace(/^www\./, '')), packageName: '', link }
}

export function appKey(item: Pick<AppEntry, 'packageName' | 'name'>): string {
  return (item.packageName || item.name).trim().toLowerCase()
}

function sanitizeApp(raw: unknown): AppEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<AppEntry>
  const name = typeof item.name === 'string' ? item.name.trim().slice(0, 32) : ''
  const packageName = typeof item.packageName === 'string' ? item.packageName.trim().slice(0, 128) : ''
  if (!name && !packageName) return null
  const source: AppSource =
    item.source === 'related' ||
    item.source === 'host' ||
    item.source === 'client' ||
    item.source === 'link' ||
    item.source === 'remote'
      ? item.source
      : 'manual'
  const link = typeof item.link === 'string' ? normalizeHttpUrl(item.link) : ''
  return {
    id: typeof item.id === 'string' && item.id ? item.id : newId('app_', 10),
    name: name || packageName.split('.').pop() || '应用',
    packageName,
    link: link || undefined,
    source,
    platform: typeof item.platform === 'string' ? item.platform : undefined,
    addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now(),
  }
}

export function loadApps(): AppEntry[] {
  const saved = storage.get<unknown[]>(APPS_KEY, [])
  if (!Array.isArray(saved)) return []
  const result: AppEntry[] = []
  const keys = new Set<string>()
  for (const raw of saved) {
    const entry = sanitizeApp(raw)
    if (!entry) continue
    const key = appKey(entry)
    if (!key || keys.has(key)) continue
    keys.add(key)
    result.push(entry)
  }
  return result.sort((a, b) => b.addedAt - a.addedAt)
}

export function saveApps(apps: AppEntry[]): void {
  storage.set(APPS_KEY, apps.slice(0, 300))
}

export function mergeApps(existing: AppEntry[], incoming: AppEntry[]): AppEntry[] {
  const result = [...existing]
  const keys = new Set(existing.map((item) => appKey(item)))
  for (const item of incoming) {
    const key = appKey(item)
    if (!key || keys.has(key)) continue
    keys.add(key)
    result.push(item)
  }
  return result
}

export function createManualApp(input: { name?: string; target: string }): AppEntry | null {
  const parsed = parseAppInput(input.target)
  if (!parsed) return null
  const name = (input.name ?? '').trim() || parsed.name
  if (!name && !parsed.packageName) return null
  return {
    id: newId('app_', 10),
    name: name.slice(0, 32) || parsed.name || '应用',
    packageName: parsed.packageName,
    link: parsed.link,
    source: parsed.link ? 'link' : 'manual',
    addedAt: Date.now(),
  }
}

const MAX_CATALOG_APPS = 40

export function toCatalog(apps: AppEntry[]): CatalogApp[] {
  const result: CatalogApp[] = []
  const keys = new Set<string>()
  for (const app of apps) {
    const name = app.name.trim().slice(0, 32)
    const packageName = app.packageName.trim().slice(0, 128)
    const link = app.link ? normalizeHttpUrl(app.link) : ''
    if (!name && !packageName) continue
    const key = appKey({ name, packageName })
    if (keys.has(key)) continue
    keys.add(key)
    result.push({ name: name || packageName, packageName, ...(link ? { link } : {}) })
    if (result.length >= MAX_CATALOG_APPS) break
  }
  return result
}

/** 安全解析对端 / 主机返回的应用清单（拒绝非法字段，限制条数） */
export function sanitizeCatalog(input: unknown): CatalogApp[] {
  if (!Array.isArray(input)) return []
  const result: CatalogApp[] = []
  const keys = new Set<string>()
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 32) : ''
    const packageName =
      typeof item.packageName === 'string'
        ? item.packageName.trim().slice(0, 128)
        : typeof item.package === 'string'
          ? item.package.trim().slice(0, 128)
          : ''
    const link = typeof item.link === 'string' ? normalizeHttpUrl(item.link) : ''
    if (!name && !packageName) continue
    const key = appKey({ name, packageName })
    if (!key || keys.has(key)) continue
    keys.add(key)
    result.push({ name: name || packageName, packageName, ...(link ? { link } : {}) })
    if (result.length >= MAX_CATALOG_APPS) break
  }
  return result
}

export function catalogToEntries(catalog: CatalogApp[], source: AppSource): AppEntry[] {
  return sanitizeCatalog(catalog).map((item) => ({
    id: newId(source === 'remote' ? 'peerapp_' : 'app_', 10),
    name: item.name,
    packageName: item.packageName,
    link: item.link,
    source,
    addedAt: Date.now(),
  }))
}

function appFromRelated(item: RelatedAppItem): AppEntry | null {
  if (!item || typeof item !== 'object') return null
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  const link = normalizeHttpUrl(typeof item.url === 'string' ? item.url : '')
  if (!id && !link) return null
  const isPackage = PACKAGE_RE.test(id)
  let name = ''
  if (isPackage) name = humanizeName(id.split('.').pop() || id)
  else if (link) name = humanizeName(new URL(link).hostname.replace(/^www\./, ''))
  else name = humanizeName(id)
  return {
    id: newId('related_', 10),
    name: name || '已关联应用',
    packageName: isPackage ? id : '',
    link: link || undefined,
    source: 'related',
    platform: typeof item.platform === 'string' ? item.platform : undefined,
    addedAt: Date.now(),
  }
}

/**
 * 识别本机应用：
 * 1. 浏览器关联应用（Chromium 的 navigator.getInstalledRelatedApps，仅返回与当前 Web App 关联的应用）
 * 2. 壳内宿主应用标识（getAppBaseInfo 的 host.applicationId）
 * 壳没有系统级「已安装应用列表 / 启动其他应用」接口，其余应用请通过应用链接或包名添加。
 */
export async function detectInstalledApps(): Promise<DetectAppsResult> {
  const clientSupported = isKhyClientAvailable()
  const apps: AppEntry[] = []
  if (clientSupported) {
    const installed = await getClientInstalledApps()
    for (const item of installed) {
      apps.push({
        id: newId('client_', 10),
        name: item.name,
        packageName: item.packageName,
        link: item.link,
        source: 'client',
        platform: 'android',
        addedAt: Date.now(),
      })
    }
  }
  const nav = typeof navigator !== 'undefined' ? (navigator as NavigatorWithRelatedApps) : null
  const browserSupported = typeof nav?.getInstalledRelatedApps === 'function'
  // 浏览器 / PWA 适配层也会返回 getAppBaseInfo，但那是 Web App 身份，不是手机已安装应用；只在真机壳内取宿主应用
  const baseInfoAvailable = await isNativeApiAvailable('getAppBaseInfo')
  const hostSupported = baseInfoAvailable && getBridgeMode() === 'native'

  if (browserSupported && nav?.getInstalledRelatedApps) {
    try {
      const related = await nav.getInstalledRelatedApps()
      if (Array.isArray(related)) {
        for (const item of related) {
          const entry = appFromRelated(item)
          if (entry) apps.push(entry)
        }
      }
    } catch {
      // 权限或策略拒绝时按未识别处理
    }
  }

  if (hostSupported) {
    try {
      const info = await invokeNative('getAppBaseInfo')
      const applicationId = typeof info.host?.applicationId === 'string' ? info.host.applicationId.trim() : ''
      if (applicationId) {
        apps.push({
          id: newId('host_', 10),
          name: APP_NAME,
          packageName: applicationId,
          source: 'host',
          platform: 'native',
          addedAt: Date.now(),
        })
      }
    } catch {
      // 读不到宿主标识时忽略
    }
  }

  return { browserSupported, hostSupported, clientSupported, apps }
}
