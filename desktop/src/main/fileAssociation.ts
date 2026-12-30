// fileAssociation — .md 文件关联的桌面端控制面（主进程侧）。
//
// 为什么不在这里 execFile('reg') 自己写注册表：注册语义（ProgID 键名、四个扩展名、
// 默认值判定、node 启动器探测）的唯一真源是后端 services/mdAssociation.js，CLI 与
// 网页都调它。桌面端再抄一份 reg 命令就是第三份实现——本仓刚修掉过「两份键名互相
// 不认识」的事故（探测键 KhyOS.Markdown 对着空气查了三个月，注册成功也永不被承认）。
// 故这里只做三件事：require 后端服务、包成 IPC 形状、把「加载不到」翻译成诚实报错。
//
// 依赖经参数注入（nodeRequire / repoRoot），不 import electron——
// 可用 node --experimental-strip-types 直接单测（同 amoon/index.ts 的结构）。

import path from 'node:path'
import type {
  MdAssociationActionResult,
  MdAssociationSnapshot,
  MdAssociationStatus,
} from '../shared/fileAssociation'

export type {
  MdAssociationActionResult,
  MdAssociationSnapshot,
  MdAssociationStatus,
} from '../shared/fileAssociation'

export type FileAssociationDeps = {
  nodeRequire?: (id: string) => unknown
  repoRoot?: string
}

// 后端共享服务相对仓库根的位置（与 git:branchList 的 nodeRequire 同一约定）。
const SERVICE_REL_PATH = ['core', 'runtime', 'node', 'backend', 'src', 'services', 'mdAssociation.js']

type AssociationService = {
  getStatus?: () => MdAssociationStatus
  register?: () => Promise<{ ok: boolean; exitCode?: number | null; reason?: string; output?: string }>
  unregister?: () => Promise<{ ok: boolean; exitCode?: number | null; reason?: string; output?: string }>
  describeFailure?: (action: string, out: unknown) => string
}

/** 后端服务不可用（打包态未随附源码 / 模块被裁剪）时的诚实快照。 */
function unavailable(error: string): MdAssociationSnapshot {
  return { ok: false, error }
}

function loadService(deps: FileAssociationDeps): AssociationService | null {
  const req = deps.nodeRequire
  const root = deps.repoRoot
  if (!req || !root) return null
  try {
    return req(path.join(root, ...SERVICE_REL_PATH)) as AssociationService
  } catch {
    return null
  }
}

/** 权威状态快照。绝不抛——加载失败也以 { ok:false, error } 返回，UI 有话可说。 */
export async function queryMdAssociation(deps: FileAssociationDeps = {}): Promise<MdAssociationSnapshot> {
  const svc = loadService(deps)
  if (!svc || typeof svc.getStatus !== 'function') {
    return unavailable('后端 md 关联服务不可用（打包形态可能未随附后端源码）')
  }
  try {
    return { ok: true, status: svc.getStatus() }
  } catch (err) {
    return unavailable(`状态探测失败：${String((err as Error)?.message || err)}`)
  }
}

/**
 * 注册 / 注销。成功后回拉一次状态，UI 不漂移（与 HTTP 路由同构图）；
 * 失败消息用服务层的 describeFailure——措辞三端一份，不在这里另写一套。
 */
export async function applyMdAssociation(
  action: 'register' | 'unregister',
  deps: FileAssociationDeps = {},
): Promise<MdAssociationActionResult> {
  const svc = loadService(deps)
  if (!svc || typeof svc[action] !== 'function') {
    return { ok: false, error: '后端 md 关联服务不可用（打包形态可能未随附后端源码）' }
  }
  let out: { ok: boolean; exitCode?: number | null; reason?: string; output?: string }
  try {
    out = (await svc[action]!()) as typeof out
  } catch (err) {
    return { ok: false, error: `${action === 'register' ? '注册' : '注销'}失败：${String((err as Error)?.message || err)}` }
  }
  if (!out || !out.ok) {
    const error =
      typeof svc.describeFailure === 'function'
        ? svc.describeFailure(action, out)
        : `${action === 'register' ? '注册' : '注销'}失败（${out?.reason || 'unknown'}）`
    return { ok: false, error, reason: out?.reason, output: out?.output }
  }
  const snap = await queryMdAssociation(deps)
  return snap.ok ? { ok: true, status: snap.status } : { ok: true, error: snap.error }
}
