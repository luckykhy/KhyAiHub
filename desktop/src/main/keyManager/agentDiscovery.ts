// agentDiscovery — 本机 Agent 安装检测。
//
// 只回答两个问题：这台机器上装了哪些 Agent、它们的配置在哪。能不能「管理
// 模型」由 support 字段如实标注：只有 agentWriters 里真有 writer 的
// claude-code / opencode / qodercli 标 model-config；其余（ZCode / StepCode /
// mCode / WorkBuddy / RouterCode / Command Code）标 detected-only，绝不写
// 我们并不知道格式的配置文件。
//
// 安装目录用 KHY_PORTABLE_ROOT 推 Portable 根，再从 2-tools/agent 下找；
// 绝不硬编码盘符或用户名。二进制探测用 where/which 的短 probe 超时。

import { existsSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { resolveRepoRoot } from './keyStore.ts'
import { agentTargetPath } from './agentWriters.ts'

export interface AgentInstall {
  id: string
  label: string
  installed: boolean
  /** model-config = 有 writer 可写模型；detected-only = 只检测，不承诺写入 */
  support: 'model-config' | 'detected-only'
  installPath: string
  configPath: string
  model: string
  baseUrl: string
  detail: string
}

interface AgentSpec {
  id: string
  label: string
  bins: string[]
  /** Portable 2-tools/agent 下的候选目录名（Windows 不区分大小写） */
  dirs: string[]
  support: AgentInstall['support']
  configCandidates?: () => string[]
}

function appdata(): string {
  return String(process.env.APPDATA || '')
}

/** Portable 根：优先 env，其次从仓库根向上找带 2-tools 的目录。找不到返回 ''。 */
function portableRoot(): string {
  const env = process.env.KHY_PORTABLE_ROOT || process.env.KHYQUANT_PORTABLE_ROOT
  if (env && existsSync(env)) return env
  let cur = resolveRepoRoot()
  for (let i = 0; cur && i < 4; i += 1) {
    if (existsSync(path.join(cur, '2-tools'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return ''
}

function readJson(file: string): Promise<Record<string, unknown>> {
  return fs
    .readFile(file, 'utf-8')
    .then((raw) => {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    })
    .catch(() => ({}))
}

async function readClaudeCode(file: string): Promise<{ model: string; baseUrl: string }> {
  const doc = await readJson(file)
  const env = (doc.env && typeof doc.env === 'object' ? doc.env : {}) as Record<string, unknown>
  return {
    model: String(env.ANTHROPIC_MODEL || env.CLAUDE_CODE_SUBAGENT_MODEL || ''),
    baseUrl: String(env.ANTHROPIC_BASE_URL || '')
  }
}

async function readOpencode(file: string): Promise<{ model: string; baseUrl: string }> {
  const doc = await readJson(file)
  const model = String(doc.model || '')
  const providerId = model.includes('/') ? model.split('/')[0] : ''
  const providers = (doc.provider && typeof doc.provider === 'object' ? doc.provider : {}) as Record<
    string,
    { options?: { baseURL?: unknown } }
  >
  return { model, baseUrl: String(providers[providerId]?.options?.baseURL || '') }
}

async function readQoder(file: string): Promise<{ model: string; baseUrl: string }> {
  try {
    const raw = await fs.readFile(file, 'utf-8')
    const enabled = /^KHY_QODER_PROXY\s*=\s*true\s*$/m.test(raw)
    const endpoint = (raw.match(/^QODER_PROXY_ENDPOINT\s*=\s*(.+)$/m) || [])[1] || ''
    return { model: enabled ? 'qoder-proxy' : '', baseUrl: endpoint.trim() }
  } catch {
    return { model: '', baseUrl: '' }
  }
}

const SPECS: AgentSpec[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    bins: ['claude'],
    dirs: ['claude-code'],
    support: 'model-config',
    configCandidates: () => [agentTargetPath('claude-code')]
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bins: ['opencode'],
    dirs: ['opencode'],
    support: 'model-config',
    configCandidates: () => [agentTargetPath('opencode')]
  },
  {
    id: 'qodercli',
    label: 'Qoder CLI',
    bins: ['qoder', 'qodercli'],
    dirs: ['qoder', 'qodercli'],
    support: 'model-config',
    configCandidates: () => [agentTargetPath('qodercli')]
  },
  {
    id: 'zcode',
    label: 'ZCode',
    bins: ['zcode', 'ZCode'],
    dirs: ['zcode'],
    support: 'detected-only',
    configCandidates: () => [appdata() ? path.join(appdata(), 'zcode') : '', appdata() ? path.join(appdata(), 'ZCode') : '']
  },
  {
    id: 'stepcode',
    label: 'StepCode',
    bins: ['stepcode'],
    dirs: ['stepcode'],
    support: 'detected-only'
  },
  {
    id: 'minimax-code',
    label: 'mCode（MiniMax Code）',
    bins: ['minimax-code', 'minimax'],
    dirs: ['minimax-code', 'MiniMax-Code'],
    support: 'detected-only',
    configCandidates: () => [
      String(process.env.MINIMAX_DATA_DIR || ''),
      appdata() ? path.join(appdata(), 'MiniMax Code') : '',
      appdata() ? path.join(appdata(), 'minimax-code') : ''
    ]
  },
  {
    id: 'routercode',
    label: 'RouterCode',
    bins: ['routercode'],
    dirs: ['routercode'],
    support: 'detected-only'
  },
  {
    id: 'commandcode',
    label: 'Command Code',
    bins: ['commandcode'],
    dirs: ['commandcode'],
    support: 'detected-only'
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    bins: ['workbuddy', 'WorkBuddy', 'WorkBuddyAI'],
    // 便携包按发行区分成两个目录，都不叫 workbuddy —— 只认 workbuddy 会让
    // 「本机装了但在用」的机器报未检测到。
    dirs: ['workbuddy-cn', 'workbuddy-intl', 'workbuddy', 'WorkBuddy'],
    support: 'detected-only',
    // 桌面版没有 CLI 进 PATH，用户配置目录才是可靠的安装证据
    configCandidates: () => [path.join(homedir(), '.workbuddy')]
  }
]

/** where / which 探测：1.5s 短 probe 超时（<10s 握手类例外），失败即视为没装。 */
function which(bin: string): Promise<string> {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which'
    execFile(cmd, [bin], { timeout: 1500, windowsHide: true }, (e, stdout) => {
      if (e) {
        resolve('')
        return
      }
      const first = String(stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)[0]
      resolve(first || '')
    })
  })
}

function firstExisting(candidates: string[]): string {
  return candidates.find((p) => p && existsSync(p)) || ''
}

function findPortableDir(spec: AgentSpec): string {
  const root = portableRoot()
  if (!root) return ''
  const candidates: string[] = []
  for (const d of spec.dirs) {
    candidates.push(path.join(root, '2-tools', 'agent', d))
    candidates.push(path.join(root, '2-tools', d))
  }
  return firstExisting(candidates)
}

export async function discoverAgents(): Promise<{ agents: AgentInstall[]; scanned: number }> {
  const binHits = await Promise.all(SPECS.map((s) => Promise.all(s.bins.map(which))))
  const agents: AgentInstall[] = SPECS.map((spec, i) => {
    const binPath = binHits[i].find(Boolean) || ''
    const installPath = findPortableDir(spec) || (binPath ? path.dirname(binPath) : '')
    const configPath = firstExisting(spec.configCandidates?.() || []) || (installPath && !binPath ? installPath : '')
    const installed = Boolean(installPath || configPath || binPath)
    return {
      id: spec.id,
      label: spec.label,
      installed,
      support: spec.support,
      installPath,
      configPath,
      model: '',
      baseUrl: '',
      detail: installed
        ? spec.support === 'model-config'
          ? '支持写入模型配置'
          : '已检测到；该 Agent 的模型配置格式未接入，仅展示'
        : '未检测到安装'
    }
  })

  // 读当前模型（只读已知格式）
  await Promise.all(
    agents.map(async (agent) => {
      if (!agent.installed || !agent.configPath) return
      try {
        if (agent.id === 'claude-code') Object.assign(agent, await readClaudeCode(agent.configPath))
        else if (agent.id === 'opencode') Object.assign(agent, await readOpencode(agent.configPath))
        else if (agent.id === 'qodercli') Object.assign(agent, await readQoder(agent.configPath))
      } catch {
        /* 配置读不到时留空，不假装知道 */
      }
    })
  )

  return { agents, scanned: agents.length }
}
