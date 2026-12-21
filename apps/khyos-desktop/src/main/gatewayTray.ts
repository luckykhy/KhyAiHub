// khy-canary: Khy-20261208-TR2-7M4Q9XWK
// gatewayTray — 系统托盘常驻图标 + 网关开/关/重启菜单 + 自愈气泡通知。
//
// 为什么存在（2026-12-08 用户裁定）：窗口关掉后 khyaihub 不能连托盘一起消失——
// 网关（脱离式进程）还在服务终端里的 Claude Code，用户需要随时看到它活着，
// 并且能**明确地**打开/关闭/重启它。设计：
//   · 关窗 = 隐藏到托盘（见 main/index.ts 的 close 处理），左键单击托盘 = 打开窗口；
//   · 菜单两行状态（不可点）：网关（运行中 + 端点 / 未运行）、Claude Code 形态
//     （直连 / 经网关，需要转换时后者才对）；
//   · 动作：打开 khyaihub / 启动网关 / 停止网关 / 重启网关（专治挂起遗留的坏
//     进程状态）/ 复制网关端点 / 退出；
//   · 自愈事件（拉起/重启成功、自愈暂停）经 displayBalloon 弹气泡（文案在
//     trayNotify.ts，纯函数可单测）；
//   · 状态每 refreshMs 刷新一次（菜单重建 + tooltip），动作执行后立即刷新。
// 本模块只做壳：启动/停止/重启/状态全部注入，失败只记录不抛。

import { Menu, Tray, clipboard, nativeImage } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'

export type GatewayTrayState = {
  running: boolean
  endpoint: string
  /** Claude Code 当前形态：true = 槽位是路由名（经网关），false = 直连 */
  claudeRouted: boolean
  claudeEndpoint: string
}

export type GatewayTrayDeps = {
  getStatus: () => Promise<GatewayTrayState>
  startGateway: () => Promise<{ ok: boolean; detail?: string; error?: string }>
  stopGateway: () => Promise<{ ok: boolean; detail?: string; error?: string }>
  /** 停止 → 重新拉起；挂起过的进程内部状态已坏，只能重启（2026-12-08 实证） */
  restartGateway: () => Promise<{ ok: boolean; detail?: string; error?: string }>
  openWindow: () => void
  quit: () => void
  /** 桌宠分组（2026-12-14）。可选：没有它就不画这一组，托盘其余功能不受影响
   *  （tests/trayNotify.test.mjs 之类只测文案的单测因此不用改）。 */
  pet?: {
    isVisible: () => boolean
    /** 显示 ↔ 隐藏 */
    toggle: () => void
    /** 让桌宠跑向鼠标位置（等价于 Alt+P） */
    runToCursor: () => void
    /** 点名一个表演；睡着/坐着会被先叫醒 */
    perform: (action: 'stretch' | 'hop' | 'spin' | 'dance' | 'sit' | 'sleep' | 'wake') => void
    /** 关掉桌宠本体（不是隐藏）；重新打开走「显示桌宠」或设置页 */
    quit: () => void
  }
  /** 图标候选路径（按序尝试）；缺省用 resources/icon/icon.ico 的相对解析 */
  iconCandidates?: string[]
  refreshMs?: number
  log?: (line: string) => void
}

export type GatewayTray = {
  destroy: () => void
  refresh: () => Promise<void>
  /** 自愈等事件的气泡通知（Windows 托盘气泡；失败静默） */
  balloon: (title: string, body: string) => void
}

const DEFAULT_REFRESH_MS = 5000

function resolveIcon(candidates: string[]): Electron.NativeImage | null {
  for (const candidate of candidates) {
    try {
      if (!candidate || !existsSync(candidate)) continue
      const image = nativeImage.createFromPath(candidate)
      if (!image.isEmpty()) return image
    } catch {
      /* try next */
    }
  }
  return null
}

export function createGatewayTray(deps: GatewayTrayDeps): GatewayTray {
  const log = deps.log ?? ((line: string) => console.log(line))
  const refreshMs = deps.refreshMs ?? DEFAULT_REFRESH_MS
  const iconCandidates =
    deps.iconCandidates ??
    [
      // 开发态（electron-vite）：out/main → ../../resources/icon/icon.ico
      path.resolve(__dirname, '../../resources/icon/icon.ico'),
      // 打包态：extraResources 常见落点
      path.join(process.resourcesPath || '', 'icon', 'icon.ico'),
      path.join(process.resourcesPath || '', 'icon.ico'),
    ]

  const icon = resolveIcon(iconCandidates)
  if (!icon) {
    log('[gateway-tray] 托盘图标未找到，使用空图标（菜单功能不受影响）')
  }
  const tray = new Tray(icon ?? nativeImage.createEmpty())

  let state: GatewayTrayState = { running: false, endpoint: '', claudeRouted: false, claudeEndpoint: '' }
  let busy = false
  let destroyed = false

  function gatewayLabel(): string {
    return state.running ? `khy 网关：运行中（${state.endpoint || '端点未就绪'}）` : 'khy 网关：未运行'
  }

  function claudeLabel(): string {
    if (!state.claudeEndpoint) return 'Claude Code：未配置'
    return state.claudeRouted
      ? `Claude Code：经网关（${state.claudeEndpoint}）`
      : `Claude Code：直连（${state.claudeEndpoint}）`
  }

  function balloon(title: string, body: string): void {
    try {
      tray.displayBalloon({ title, content: body })
    } catch {
      /* 气泡失败不影响菜单 */
    }
  }

  function rebuild(): void {
    if (destroyed) return
    const menu = Menu.buildFromTemplate([
      { label: gatewayLabel(), enabled: false },
      { label: claudeLabel(), enabled: false },
      { type: 'separator' },
      { label: '打开 khyaihub', click: () => deps.openWindow() },
      { type: 'separator' },
      {
        label: busy ? '执行中…' : '启动网关',
        enabled: !state.running && !busy,
        click: () => void run(deps.startGateway, '启动'),
      },
      {
        label: busy ? '执行中…' : '停止网关',
        enabled: state.running && !busy,
        click: () => void run(deps.stopGateway, '停止'),
      },
      {
        label: busy ? '执行中…' : '重启网关',
        enabled: state.running && !busy,
        click: () => void run(deps.restartGateway, '重启'),
      },
      {
        label: '复制网关端点',
        enabled: Boolean(state.endpoint),
        click: () => {
          try {
            clipboard.writeText(state.endpoint)
            balloon('已复制网关端点', state.endpoint)
          } catch {
            /* ignore */
          }
        },
      },
      { type: 'separator' },
      ...(deps.pet
        ? [
            {
              label: '桌宠',
              submenu: [
                {
                  label: deps.pet.isVisible() ? '隐藏桌宠' : '显示桌宠',
                  click: () => {
                    deps.pet?.toggle()
                    rebuild()
                  },
                },
                { label: '让桌宠跑向鼠标位置（Alt+P）', click: () => deps.pet?.runToCursor() },
                {
                  label: '让她表演',
                  submenu: [
                    { label: '伸个懒腰', click: () => deps.pet?.perform('stretch') },
                    { label: '蹦一下', click: () => deps.pet?.perform('hop') },
                    { label: '转个圈', click: () => deps.pet?.perform('spin') },
                    { label: '跳个舞', click: () => deps.pet?.perform('dance') },
                  ],
                },
                { type: 'separator' as const },
                { label: '坐下歇会儿', click: () => deps.pet?.perform('sit') },
                { label: '睡一觉', click: () => deps.pet?.perform('sleep') },
                { label: '叫醒她', click: () => deps.pet?.perform('wake') },
                { type: 'separator' as const },
                { label: '退出桌宠', click: () => deps.pet?.quit() },
              ],
            },
          ]
        : []),
      { label: '退出 khyaihub', click: () => deps.quit() },
    ])
    tray.setContextMenu(menu)
    tray.setToolTip(gatewayLabel())
  }

  async function run(
    action: () => Promise<{ ok: boolean; detail?: string; error?: string }>,
    name: string,
  ): Promise<void> {
    if (busy) return
    busy = true
    rebuild()
    try {
      const result = await action()
      if (!result?.ok) log(`[gateway-tray] ${name}网关失败: ${result?.error || 'unknown'}`)
      else log(`[gateway-tray] ${name}网关: ${result?.detail || 'ok'}`)
    } catch (error) {
      log(`[gateway-tray] ${name}网关异常: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      busy = false
      await refresh()
    }
  }

  async function refresh(): Promise<void> {
    if (destroyed) return
    try {
      state = await deps.getStatus()
    } catch {
      state = { running: false, endpoint: '', claudeRouted: false, claudeEndpoint: '' }
    }
    rebuild()
  }

  // 左键单击直接开窗（Windows 托盘惯例；右键出菜单）
  tray.on('click', () => deps.openWindow())

  rebuild()
  const timer = setInterval(() => void refresh(), refreshMs)
  // 托盘是常驻壳，不应单独阻止进程退出（真正退出由 app.quit 驱动）
  if (typeof timer.unref === 'function') timer.unref()
  void refresh()

  return {
    destroy: () => {
      if (destroyed) return
      destroyed = true
      clearInterval(timer)
      try {
        tray.destroy()
      } catch {
        /* already gone */
      }
    },
    refresh,
    balloon,
  }
}
