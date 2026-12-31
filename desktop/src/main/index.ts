// khy-canary: Khy-20261102-259-GYN5NSGG
import { app, BrowserWindow, ipcMain, dialog, Menu, shell, type IpcMain } from 'electron'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFile, execSync, fork, spawn } from 'child_process'
import { openKeyManagerWindow } from './keyManagerWindow'
import { openModelsWindow } from './modelsWindow'
import { registerKeyManagerIpc } from './keyManager/ipc'
import { registerFamilyVaultIpc } from './familyVault'
import type { FamilyVaultRequest } from '../host/familyVaultService'
import type { FamilyVaultResult } from '../shared/familyVault'
import { registerEditorIpc, type EditorIpcHandle } from './editor/ipc'
import { MAX_INDEX_DEPTH, MAX_INDEX_FILES, SKIP_DIRS, TEXT_EXTS } from './editor/workspaceRules'
import { ptyCreate, ptyWrite, ptyResize, ptyKill, disposeAllPtys } from './ptyHost'
import { createRemoteHub, type RemoteHub } from './remote/index'
import { deviceLinkNotifications, deviceLinkRead, deviceLinkDismiss } from './deviceLinkNotifications'
import { startDeviceDesktopMirror, type DesktopMirrorController } from './deviceDesktopMirror'
import { createDesktopCaptureProvider } from './desktopCaptureWindow'
import { createPairingScanWatcher, type PairingScanWatcher } from './pairingScanWatcher'
import {
  generateDesktopPairingQr,
  isPairingQrPopupEnabled,
  resolveDesktopBackendSrc,
  resolvePairingAdbExecutable,
  stopOwnedDeviceLinkHost,
} from './pairingQrPopup'
import { closePairingQrWindow, showPairingQrWindow } from './pairingQrWindow'
import { createAiRequestLifecycle, type AiRequestSettlement } from './aiRequestLifecycle'
import { createAiStallWatchdog, stallErrorCode, stallErrorMessage } from './aiStallWatchdog'
import { createHostSupervisor, type HostSupervisor } from './hostSupervisor'
import { createGatewayTray, type GatewayTray } from './gatewayTray'
import {
  PET_ENABLED_SETTING,
  PET_MODE_SETTING,
  createPetHost,
  isPetWindow,
  type PetHost,
} from './pet/petWindow'
import { registerPetIpc } from './pet/petIpc'
import { proxyStatus, stopProxy, ensureProxyRunning } from './keyManager/proxyStatus'
import {
  createGatewayWatchdog,
  registerGatewayWatchdog,
  type GatewayWatchdog,
} from './keyManager/gatewayWatchdog'
import { claudeSlotsNeedGateway, readClaudeTransport } from './keyManager/claudeCodeModels'
import { classifyWatchdogEvent } from './trayNotify'
import { createAmoonHub, resolveBridgeRoot, type AmoonHub } from './amoon/index'
import { handleAmooSecretaryHostMessage, installAmooSecretaryBridge, releaseAmooSecretary } from './amooSecretaryBridge'
import { createAgentbusHub, type AgentbusHub } from './agentbus/index'
import { installAgentbusBridge } from './agentbusBridge'
import { getSettingsStore, setSetting, getTheme, setTheme, getFreshSetting, compareAndSetUsageMonthlyTokenLimit } from './settingsStore.ts'
import { applyLoginAtLoginSetting, isLoginItemSupported } from './loginItem.ts'
import { createUsageThresholdTransactions } from './usageThresholdTransactions'
import { getDataHome, baseHomeFile, dataHomeFile, _resetDataHomeCache } from './keyManager/keyStore'
import {
  getAutomations,
  createAutomation,
  updateAutomation,
  deleteAutomation,
  recordRunStart,
  recordRunSkipped,
  recordRunEnd,
  type Automation,
} from './automationStore'
import {
  getPlugins,
  installPlugin,
  setPluginEnabled,
  uninstallPlugin,
  checkPluginUpdates,
  getEcoMarketCatalog,
  installEcoMarketEntry,
  uninstallEcoMarketEntry,
} from './pluginStore'
import {
  getMcpServers,
  createMcpServer,
  setMcpServerEnabled,
  deleteMcpServer,
  importMcpServers,
} from './mcpStore'
import {
  listItems,
  createItem,
  setItemEnabled,
  deleteItem,
  importItems,
  scanMigrations,
  importMigration,
  migrationDataHome,
} from './agentItemStore'
import {
  listSlashCommands,
  runSlashCommand,
  warmSlashCommandSources,
} from './slashCommandSources'
import {
  listIndexes,
  createIndex,
  rebuildIndex,
  setIndexEnabled,
  deleteIndex,
} from './indexStore'
import { queryMdAssociation, applyMdAssociation } from './fileAssociation'
import {
  listSessionsDirect,
  warmSessionCatalog,
  renameSessionDirect,
  deleteSessionDirect,
  startSessionWatcher,
} from './sessionCatalog'
import { registerApiTestHandlers, startApiTestAutoCleanup } from './apiTests'
import { registerChatOrganizerHandlers, startChatOrganizerAutoScan } from './chatOrganizer'
import { APP_BRAND_NAME } from '../shared/brand.ts'

// ZCode has a frameless window with NO native menu bar: all actions live in a
// custom top-right "窗口菜单" dropdown (ZC-ALIGN-002 L 区实测 12 项). The native
// application menu is therefore unset; accelerators (Ctrl+N/O) move to renderer.
const nodeRequire = createRequire(import.meta.url)
const usageThresholdTransactions = createUsageThresholdTransactions({
  getCurrent: () => getFreshSetting('usageMonthlyTokenLimit'),
  compareAndSet: compareAndSetUsageMonthlyTokenLimit,
})

// 桌面端调后端模块（serviceDefaults / downloadsCatalog）时的仓库根。
// 2026-12 目录结构迁移后桌面位于 <repo>/desktop，打包产物在
// dist/win-unpacked，不能再靠固定层级；由 KHY_OS_DIR 指定或从 cwd /
// 可执行文件 / resources 逐级上溯，找到含 core/runtime/node/backend 的目录即停。
const resolveKhyOsRoot = (): string => {
  if (process.env.KHY_OS_DIR) return path.resolve(process.env.KHY_OS_DIR)
  const starts: string[] = [process.cwd(), path.dirname(process.execPath)]
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resources) starts.push(resources)
  for (const start of starts) {
    let dir = path.resolve(start)
    for (let i = 0; i < 12; i += 1) {
      try {
        if (fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend'))) return dir
      } catch {
        /* unreadable → continue upward */
      }
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return path.resolve(__dirname, '../../..')
}

// Terminal CLI modules (slash commands, terminal sources) are loaded directly
// by the main process; their npm deps stay in backend/node_modules. Expose
// that root through NODE_PATH + Node global lookup paths up front.
try {
  const Module = nodeRequire("module") as { _initPaths?: () => void }
  const depsDir = path.join(resolveKhyOsRoot(), "core", "runtime", "node", "backend", "node_modules")
  const cur = process.env.NODE_PATH || ""
  if (!cur.split(path.delimiter).includes(depsDir)) {
    process.env.NODE_PATH = cur ? depsDir + path.delimiter + cur : depsDir
    if (typeof Module._initPaths === "function") Module._initPaths()
  }
} catch {
  /* fail-soft: missing deps surface through the normal require error */
}

// Terminal/desktop startup self-heal: repair broken workspace links and
// enable layout-aware module resolution after repository moves.
try {
  const repo = resolveKhyOsRoot()
  const bootstrapDir = path.join(repo, 'core', 'runtime', 'node', 'backend', 'src', 'bootstrap')
  nodeRequire(path.join(bootstrapDir, 'workspaceLinkSelfHeal.js')).repairKnownWorkspaceLinks(repo)
  nodeRequire(path.join(bootstrapDir, 'moduleSelfHeal.js')).install()
} catch {
  /* fail-soft: missing modules surface through normal require errors */
}

// Child terminal shells inherit PATH: in a source checkout, put the repo root
// (which holds khy.bat) first so typing `khy` inside a desktop terminal never
// falls through to a stale pip-installed khy.exe just because the app was
// launched from dist/win-unpacked instead of the repo root.
try {
  const repoForChildren = resolveKhyOsRoot()
  if (fs.existsSync(path.join(repoForChildren, 'khy.bat')) && fs.existsSync(path.join(repoForChildren, 'terminal', 'bin', 'khy.js'))) {
    process.env.KHY_OS_DIR = process.env.KHY_OS_DIR || repoForChildren
    const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH'
    const cur = process.env[pathKey] || ''
    const parts = cur.split(path.delimiter).filter(Boolean)
    if (!parts.includes(repoForChildren)) process.env[pathKey] = [repoForChildren, ...parts].join(path.delimiter)
  }
} catch {
  /* fail-soft: terminal still falls back to its inherited PATH */
}

// 允许从桌面端用 http 打开的主机名（只放回环）。URL#hostname 对 IPv6 带方括号。
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

// 外链白名单：https 一律放行；http 只放回环（网页版默认同源后端地址就是
// http://127.0.0.1）。放开整个 http 等于给任意 http 页面一个从桌面端被打开的
// 入口，仍然只放回环。app:openExternal 与各窗 setWindowOpenHandler 共用这一份，
// 两类外开入口不许各写一套口径；file:/javascript:/vbscript: 等其余协议不在此列，
// 走到窗口 open-handler 时一律就地拒绝。
const isAllowedExternalUrl = (raw: string): boolean => {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') return LOOPBACK_HOSTNAMES.has(parsed.hostname)
  return false
}

// ── GPU / WebGL ────────────────────────────────────────────────────────────
//
// 桌宠的 3D 形态（真 3D Q 版模型、立绘浮雕、写实真人模型）需要 **WebGL 上下文**。
// 这里原先显式关掉了 `disableHardwareAcceleration` + `disable-gpu` +
// `disable-software-rasterizer`，代价是**整个进程没有任何 WebGL**：3D 桌宠
// 只能退回 PNG 或转盘序列，「立绘浮雕」也只剩一张平面图（没有厚度、没有转角）。
//
// 现在的口径：**有显卡走硬件，没显卡走 SwiftShader 软件渲染**，WebGL 至少能用。
//   · `enable-unsafe-swiftshader` —— 允许用软件光栅化兜底。较新的 Chromium
//     默认禁用 SwiftShader，没有这条，没显卡的机器直接没有 WebGL。
//   · `ignore-gpu-blocklist` —— 允许在驱动被列入黑名单的机器上启用 GPU。
//   · `in-process-gpu` —— GPU 进程并入主进程，少一层 IPC，Windows 上更稳。
//   · `disable-gpu-sandbox` —— 为了消掉 gpu_channel_manager 的 "Failed to
//     create shared context" 噪音。这两条**默认不再开启**（见下方 SECURITY），
//     仅 KHY_GPU_UNSAFE=1 时回退。
//   · `disable-gpu-compositing` —— **保留**：只关合成器路径，不牵涉进程隔离。
//   · `disk-cache-dir` —— 指向可写的临时目录，避免 GPUCache ACCESS_DENIED。
//
// ⚠ 不要加 `use-angle=swiftshader`：那会把**所有**渲染强行拉到软件光栅化，
// 有显卡的机器也要走 SwiftShader，白白慢一截。这里只放开兜底，不强制降级。
//
// SECURITY: in-process-gpu + disable-gpu-sandbox remove Chromium 的进程隔离边界
// （webview/渲染层漏洞会直接落到主进程特权上下文）。默认恢复隔离；只有确实被
// "Failed to create shared context" 噪音卡住的机器才需要显式设 KHY_GPU_UNSAFE=1
// 回到旧行为。
app.commandLine.appendSwitch('enable-unsafe-swiftshader')
app.commandLine.appendSwitch('ignore-gpu-blocklist')
if (String(process.env.KHY_GPU_UNSAFE || '') === '1') {
  app.commandLine.appendSwitch('in-process-gpu')
  app.commandLine.appendSwitch('disable-gpu-sandbox')
}
app.commandLine.appendSwitch('disable-gpu-compositing')
// CacheDir default is the user profile; when running from a read-only / portable
// drive the cache files can be locked → GPUCache ACCESS_DENIED. Point the disk
// cache at a per-app dir under OS temp (always writable, no lock-on-open risk).
// os/path already imported at module top as node:fs/node:path — reuse via import.meta.
app.commandLine.appendSwitch('disk-cache-dir', path.join(os.tmpdir(), 'KhyOS-Desktop', 'GPUCache'))

// ── 旧打包产物自愈 ────────────────────────────────────────────────────────
// A packaged desktop exe in a source checkout can lag behind src/out after the
// repository changes. Before taking the single-instance lock, detect that
// packaged app.asar (and unpacked host) are older than desktop/src or out/ and
// relaunch through the source launcher, which rebuilds out/ and starts Electron
// from the fresh build. Guarded to packaged runs inside the repo with the
// launcher + local electron present; fail-soft.
function _latestMtimeMs(dir, skipNames) {
  let max = 0;
  const skip = skipNames || new Set(['node_modules', '.git', 'out', 'dist', 'dist-next', 'dist-electron', '.vite', 'coverage', 'tests', 'docs', 'works']);
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue
      const full = path.join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else {
        try {
          const st = fs.statSync(full)
          if (st.isFile() && st.mtimeMs > max) max = st.mtimeMs
        } catch {
          /* unreadable file - skip */
        }
      }
    }
  }
  return max
}

function _maybeSelfHealStalePackagedDesktop() {
  try {
    if (!app.isPackaged) return false
    if (process.env.KHY_DESKTOP_SELF_HEAL === '0' || process.env.KHY_DESKTOP_SELF_HEAL_RELAUNCH === '1') return false
    const repo = resolveKhyOsRoot()
    const desktopDir = path.join(repo, 'desktop')
    const launcher = path.join(desktopDir, 'launcher', 'start-khyos.cmd')
    const electronExe = path.join(desktopDir, 'node_modules', 'electron', 'dist', 'electron.exe')
    if (!fs.existsSync(launcher) || !fs.existsSync(path.join(desktopDir, 'package.json')) || !fs.existsSync(electronExe)) {
      return false
    }
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || ''
    let packagedTime = 0
    for (const file of [
      path.join(resources, 'app.asar'),
      path.join(resources, 'app.asar.unpacked', 'out', 'host', 'index.js'),
    ]) {
      try {
        packagedTime = Math.max(packagedTime, fs.statSync(file).mtimeMs)
      } catch {
        /* try next packaged marker */
      }
    }
    if (!packagedTime) return false
    let srcTime = _latestMtimeMs(path.join(desktopDir, 'src'))
    let outTime = 0
    for (const file of [
      path.join(desktopDir, 'out', 'main', 'index.js'),
      path.join(desktopDir, 'out', 'host', 'index.js'),
    ]) {
      try {
        outTime = Math.max(outTime, fs.statSync(file).mtimeMs)
      } catch {
        /* out may not be built */
      }
    }
    if (srcTime <= packagedTime + 1000 && outTime <= packagedTime + 1000) return false
    console.log('[desktop self-heal] packaged build stale vs source; relaunching via source launcher')
    const command = `ping -n 2 127.0.0.1 >nul & call "${launcher}"`
    const child = spawn('cmd.exe', ['/c', command], {
      cwd: desktopDir,
      env: { ...process.env, KHY_DESKTOP_SELF_HEAL_RELAUNCH: '1', KHY_OS_DIR: repo },
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    })
    child.unref()
    return true
  } catch {
    return false
  }
}

const _selfHealRelaunching = _maybeSelfHealStalePackagedDesktop()
if (_selfHealRelaunching) {
  app.exit(0)
}

// ── 单实例闸门 ────────────────────────────────────────────────────────────
// 桌面端是「一个工作区一个窗口」的形态。此前重复双击快捷方式会起第二个完整
// 实例：第二个主窗 + 第二套 host/scheduler 子进程 + 第二个 remote hub（两个
// 进程抢同一个监听端口）。锁必须在任何初始化副作用之前拿到 —— whenReady 里的
// startHostProcess / startSchedulerProcess 一旦跑起来就晚了。
// 拿不到锁的进程只做一件事：退出。把「用户想看到窗口」交给持有锁那一侧的
// second-instance 事件（见下方 handler），不在这里建窗。
const hasSingleInstanceLock = !_selfHealRelaunching && app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
}

// ── webview guest 边界 ──────────────────────────────────────────────────────
// BrowserPane / KhyosBackground 的 <webview> guest 调 window.open / 点
// target=_blank 时，主进程默认会真的长出一个新 BrowserWindow——guest 内容
// 从此有一条无边界开窗通道。这里在 web-contents-created 一次性封死：guest
// 一律 deny 开新窗。guest 自身的导航不加 will-navigate 边界：BrowserPane 的
// 功能就是加载任意站点（src/renderer/components/browser/BrowserPane.tsx），
// 越界拦截等于砍掉浏览器面板；guest 无 preload、无 nodeIntegration，
// 不继承宿主 webPreferences。
app.on('web-contents-created', (_event, contents) => {
  if (contents.getType() === 'webview') {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  }
  // guest 的「出生参数」边界：渲染层若被 XSS，动态插入
  // <webview nodeintegration preload=…> 能把 guest 提到 Node 权限——那是导航
  // 边界管不到的一条提权路。will-attach-webview 是 webContents 事件（不是
  // app 事件），每个 contents 出生时在这里逐条注册；一律拒绝带特权属性的
  // 附加（sync 事件，preventDefault 即取消本次附加）。
  // 仓内两个静态 guest（BrowserPane 的浏览面板、KhyosBackground 的桌宠背景）
  // 都不带下列任何属性，见各自组件的 <webview> 声明，因此本拦截对现有功能
  // 零影响；params 的值来自标签属性（Record<string, string>）。
  contents.on('will-attach-webview', (attachEvent, _webPreferences, params) => {
    const wantsPrivilege =
      Boolean(params.nodeintegration) ||
      Boolean(params.nodeintegrationinsubframes) ||
      Boolean(params.plugins) ||
      Boolean(params.disablewebsecurity) ||
      Boolean(params.preload) ||
      Boolean(params.webpreferences)
    if (wantsPrivilege) attachEvent.preventDefault()
  })
})

// Phase 0a + 0b + 0c: 最小主进程 + IPC handler + host 进程
// KeyManager (DESIGN-ARCH-091 P1): standalone key/endpoint manager window

let hostProcess: ReturnType<typeof fork> | null = null
// host 冷启动看护（P1-4）：异常退出后按 1s→2s→4s→8s→16s→30s 退避重启，
// 连续失败 5 次 park（只有用户显式动作解 park）；应用退出/窗口全关时不重启。
let hostSupervisor: HostSupervisor | null = null
let gatewayWatchdog: GatewayWatchdog | null = null
let gatewayTray: GatewayTray | null = null
let appQuitting = false
// 主窗是否曾经创建过：区分「还没开窗」与「窗口全关了」（后者不许重启 host）。
let windowCreatedOnce = false
// scheduler 子进程（四进程架构的第四位，见 startSchedulerProcess）
let schedulerProcess: ReturnType<typeof fork> | null = null
// 移动端远程控制（ZC-ALIGN-002 M3）：协议与监听都在后端 src/webRemoteControl/，
// 这里只持有接线实例，退出时显式 stop。
let remoteHub: RemoteHub | null = null
// F-11 电脑桌面投屏到手机：主进程轮询后端会话、desktopCapturer 采帧并注入输入。
let desktopMirrorController: DesktopMirrorController | null = null
// 手机扫码页 → 电脑配对二维码弹窗：仅无线电调试连接存在时轮询手机桥状态。
let pairingScanWatcher: PairingScanWatcher | null = null
// amoo 桥接：HTTP/operator token 全在主进程，渲染层只经 amoon:* 通道拿脱敏状态。
let amoonHub: AmoonHub | null = null
// 「电脑端 AI」车道（AgentBus 直连）：进程级单例，理由同 amoonHub——一轮的生命比任何
// 单个窗口都长，窗口全关也不收起进行中的轮次。整条车道在 ./agentbus，installAgentbusBridge
// 自己 removeHandler 四通道，createWindow 二次调用不抛。laneLog 是两条 amoo 车道共用的
// 诊断出口：只写主进程控制台，不回传 IPC（src/main/amoon/index.ts:104 同款口径）。
let agentbusHub: AgentbusHub | null = null
const laneLog = (line: string) => console.log(line)
// The serial fallback has exactly one narrow door: both env vars must be blank.
// resolveAgentbusConfig lets KHY_AGENTBUS_SERIAL win over KHY_PHONE_BRIDGE_SERIAL
// (agentbusProtocol.ts:146-154), so injecting the settings value while either env
// is set would let a stored setting quietly override what the user exported.
function agentbusLaneEnv(serialFromSettings: unknown): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const explicit = typeof env.KHY_AGENTBUS_SERIAL === 'string' ? env.KHY_AGENTBUS_SERIAL.trim() : ''
  const fallback = typeof env.KHY_PHONE_BRIDGE_SERIAL === 'string' ? env.KHY_PHONE_BRIDGE_SERIAL.trim() : ''
  const fromSettings = typeof serialFromSettings === 'string' ? serialFromSettings.trim() : ''
  if (!explicit && !fallback && fromSettings) env.KHY_AGENTBUS_SERIAL = fromSettings
  return env
}
function installAgentbusLane(ipc: IpcMain, serialFromSettings: unknown): void {
  const env = agentbusLaneEnv(serialFromSettings)
  agentbusHub = createAgentbusHub({ logger: laneLog, env })
  installAgentbusBridge({ ipc, hub: agentbusHub })
}
// 主窗引用。second-instance（用户重复点图标）要把它恢复/置前，而不是新建一个 ——
// createWindow 返回的 win 原先没人保存，所以重复启动除了再建一个窗口别无选择。
let mainWindow: BrowserWindow | null = null

// 桌宠宿主（独立透明置顶窗）。null = 当前没开（被托盘/设置关掉，或模式是窗内卡片）。
let petHost: PetHost | null = null

/**
 * 「应用窗口」= 除桌宠以外的所有窗口。
 *
 * 为什么必须过滤：桌宠是常驻窗 —— 主窗关掉后它还在。所有以
 * `BrowserWindow.getAllWindows().length === 0` 表达「用户已经没有界面了」的判断，
 * 在桌宠活着时会永远为假，于是关主窗后：Amoo 车道继续轮询、host 崩溃后无限重启、
 * 再点一次图标只把 176×200 的宠物业拿到前台。这些语义都要排掉桌宠。
 */
function isDesktopCaptureWindow(win: BrowserWindow): boolean {
  return (win as BrowserWindow & { _khyUtilityWindow?: string })._khyUtilityWindow === 'desktop-capture'
}

function appWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && !isPetWindow(win) && !isDesktopCaptureWindow(win))
}

type SessionsChangedPayload = {
  sessionIds?: string[]
  kind?: 'fs' | 'rename' | 'delete'
  title?: string
  at?: number
}

/**
 * 会话集合变化 → 通知所有窗口刷新列表/当前会话。终端与桌面共用同一份
 * sessionPersistence 真源，文件监听与桌面自身操作都走这一条广播。
 */
function broadcastSessionsChanged(payload: SessionsChangedPayload = {}): void {
  for (const w of appWindows()) {
    if (w.isDestroyed()) continue
    try {
      w.webContents.send('khy:sessions-changed', payload)
    } catch {
      /* 窗口正在关闭：事件丢失不影响真源 */
    }
  }
}

/** 会话真源文件监听的停止句柄（will-quit 时释放）。 */
let sessionWatcherStop: (() => void) | null = null

/**
 * 按设置起停桌宠窗。真源是 settings.json 的两个键：
 *   desktopPetMode   'desktop'（默认）|'window'
 *   desktopPetEnabled false = 彻底关掉（与窗内卡片的 × 同一个键）
 * 幂等：设置页来回切、托盘开关反复点，都只在这里收口。
 */
async function applyPetWindowFromSettings(): Promise<void> {
  const settings = await getSettingsStore()
  const wantsDesktop =
    settings[PET_MODE_SETTING] !== 'window' && settings[PET_ENABLED_SETTING] !== false
  if (wantsDesktop) {
    if (!petHost) {
      petHost = createPetHost()
      registerPetIpc(() => petHost)
    } else {
      petHost.setVisible(true)
    }
    return
  }
  if (petHost) {
    petHost.destroy()
    petHost = null
  }
}

// Single workspace-root resolver. 打开工作区 / 添加项目 persist the chosen
// directory to settings.desktopWorkspacePath; every workspace-scoped channel
// (app:workspacePath, workspace:listFiles, workspace:readTree default) reads
// through here so the chip, the file tree and the file index can never
// disagree. Unset or no-longer-existing path falls back to process.cwd().
async function getWorkspaceRoot(): Promise<string> {
  try {
    const settings = await getSettingsStore()
    const configured = settings.desktopWorkspacePath
    if (typeof configured === 'string' && configured.trim()) {
      const resolved = path.resolve(configured.trim())
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return resolved
    }
  } catch {
    /* fail-soft: settings unreadable → cwd */
  }
  return process.cwd()
}

// git 面板 cwd 模式的真源是 backend/.env 的 KHY_GIT_PANEL_WORKSPACE_CWD（与 CLI 同一
// 文件）——不能信本进程内存副本：CLI 改 .env 后，桌面下一次读取就要看见，否则同一个
// 开关两个答案。canonical 路径经后端 resolveGatewayEnvPaths 解析（KHY_ENV_FILE 可
// 覆盖），不硬编码。未设 / 读不动 = 默认开（flagRegistry 登记为 default-on）。
function gitPanelFollowsWorkspace(): boolean {
  try {
    const resolved = nodeRequire(
      path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'utils', 'resolveGatewayEnvPaths.js')
    )()
    const content = fs.readFileSync(resolved.canonicalPath, 'utf-8')
    const m = content.match(/^\s*KHY_GIT_PANEL_WORKSPACE_CWD\s*=\s*(.*)$/m)
    if (!m) return true
    const raw = m[1].replace(/^["']|["']$/g, '').trim().toLowerCase()
    return !(raw === 'false' || raw === '0' || raw === 'off' || raw === 'no')
  } catch {
    return true
  }
}

// 编辑器写通道的根白名单 = 已登记工作区（当前 / MRU / 项目登记）∪ 本会话
// 文件树合法展开过的根。会话级工作区（task.workspacePath）可能落在登记集合
// 之外，但用户要能在文件树里看到它才打得开 —— readTree 顺手登记，写通道据此
// 放行；消息引用一个从没展开过的仓外路径，仍然只读、不可写。
const browsedTreeRoots = new Set<string>()

// 本会话经系统对话框**由用户亲手选择**的根目录。渲染层提交的任意字符串不在此
// 集合内 —— 它是「用户意图」的唯一可信来源，文件树与写通道据此放行。
const dialogPickedRoots = new Set<string>()
// 本会话经系统文件选择框选过的单个文件（图片灯箱允许预览它们，即便在工作区外）。
const dialogPickedFiles = new Set<string>()

/** 词法包含判断（win32 下 path.relative 大小写不敏感）。 */
function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

/**
 * 特权 IPC 的调用方必须是主窗口渲染进程。webview / 其它 webContents 一律拒绝，
 * 避免「被嵌入的页面 → 任意文件读写」这条放大链。
 */
function isMainWindowSender(event: { sender: { id: number } }): boolean {
  try {
    return mainWindow !== null && !mainWindow.isDestroyed() && event.sender.id === mainWindow.webContents.id
  } catch {
    return false
  }
}

/**
 * 可信工作区根：当前工作区 ∪ 设置里的 MRU/项目 ∪ 本会话对话框选择的目录。
 * 与 editorWritableRoots 的差别是**不包含 browsedTreeRoots** —— 后者由渲染层
 * 的 readTree 参数驱动，不能用来证明自己的可信度。
 */
async function trustedWorkspaceRoots(): Promise<Set<string>> {
  const roots = new Set<string>([await getWorkspaceRoot()])
  try {
    const settings = await getSettingsStore()
    const recent = settings.desktopRecentWorkspaces
    if (Array.isArray(recent)) {
      for (const entry of recent) {
        if (typeof entry === 'string' && entry.trim()) roots.add(path.resolve(entry.trim()))
      }
    }
    const projects = settings.desktopProjects
    if (Array.isArray(projects)) {
      for (const entry of projects) {
        const p = (entry as { path?: unknown } | null)?.path
        if (typeof p === 'string' && p.trim()) roots.add(path.resolve(p.trim()))
      }
    }
  } catch {
    /* fail-soft: 至少还有当前工作区与对话框选择过的根 */
  }
  for (const picked of dialogPickedRoots) roots.add(picked)
  return roots
}

/** Composer 粘贴落盘的 spool 目录（与 GPUCache 同族，放在系统临时目录）。 */
function clipboardSpoolDir(): string {
  return path.join(os.tmpdir(), 'KhyOS-Desktop', 'clipboard')
}

/** realpath 版包含判断：词法前缀拦不住 junction/symlink 指向外部。 */
async function isInsideTrustedRoots(realTarget: string, roots: Set<string>): Promise<boolean> {
  for (const root of roots) {
    let realRoot = root
    try {
      realRoot = await fs.promises.realpath(root)
    } catch {
      /* 根不存在：退回词法值 */
    }
    if (isPathInside(realTarget, realRoot)) return true
  }
  return false
}

async function editorWritableRoots(): Promise<Set<string>> {
  const roots = new Set<string>([await getWorkspaceRoot(), ...browsedTreeRoots])
  try {
    const settings = await getSettingsStore()
    const recent = settings.desktopRecentWorkspaces
    if (Array.isArray(recent)) {
      for (const entry of recent) {
        if (typeof entry === 'string' && entry.trim()) roots.add(path.resolve(entry.trim()))
      }
    }
    const projects = settings.desktopProjects
    if (Array.isArray(projects)) {
      for (const entry of projects) {
        const p = (entry as { path?: unknown } | null)?.path
        if (typeof p === 'string' && p.trim()) roots.add(path.resolve(p.trim()))
      }
    }
  } catch {
    /* fail-soft: 至少还有当前工作区与本会话展开过的根 */
  }
  return roots
}

// ── 工作空间候选集（[DESIGN-ARCH-125] P-02）──
// MRU 上限。列表项要能真的切过去，所以读取侧先过滤已不存在的路径 ——
// 诚实红线：宁可列表为空（选择器只渲染兜底项），也不返回切不过去的死链。
const RECENT_WORKSPACES_MAX = 8

async function readRecentWorkspaces(): Promise<{ path: string; name: string }[]> {
  try {
    const settings = await getSettingsStore()
    const raw = settings.desktopRecentWorkspaces
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: { path: string; name: string }[] = []
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.trim()) continue
      const resolved = path.resolve(entry.trim())
      if (seen.has(resolved)) continue
      seen.add(resolved)
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue
      } catch {
        continue
      }
      out.push({ path: resolved, name: path.basename(resolved) || resolved })
    }
    return out
  } catch {
    /* fail-soft: settings unreadable → 空列表，选择器退化为只有「打开其他文件夹…」 */
    return []
  }
}

// 切换工作空间根：校验 → 写 desktopWorkspacePath（唯一真源）→ 更新 MRU。
// 校验失败即返回错误且**不动任何持久化状态**，避免把坏路径写进真源后
// getWorkspaceRoot 静默回落到 cwd、UI 却显示已切换。
async function switchWorkspace(rawPath: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const resolved = path.resolve(rawPath)
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return { ok: false, error: `该路径不是可用目录：${resolved}` }
    }
  } catch (err) {
    return { ok: false, error: `无法访问该路径：${String(err)}` }
  }
  await setSetting('desktopWorkspacePath', resolved)
  const settings = await getSettingsStore()
  const prev = Array.isArray(settings.desktopRecentWorkspaces) ? settings.desktopRecentWorkspaces : []
  const next = [resolved, ...prev.filter((p) => typeof p === 'string' && path.resolve(p) !== resolved)]
    .slice(0, RECENT_WORKSPACES_MAX)
  await setSetting('desktopRecentWorkspaces', next)
  return { ok: true, path: resolved }
}

// Desktop ai.generate requests are owned by the lifecycle: one per window,
// with timer/abort/settlement kept in one place so late host events cannot
// clear a newer request's lock.
const aiRequests = createAiRequestLifecycle<BrowserWindow>()
const AI_REQUEST_TIMEOUT_MS = 300_000
// 活动超时（KHY_DESKTOP_ACTIVITY_TIMEOUT，默认开）：timeoutMs 只计「无活动」
// 时长——流事件 renew、等待人类决策 hold、决策收口 resume；再用 2× 绝对封顶兜住
// 「一直吐字节但永远不结束」的病态回合。默认开的原因：纯墙钟会把「agent 循环仍在
// 正常产出」的回合在第 300s 掐死（会话 c919b164 实测：模型已完成一轮工具调用并
// 发起提问，仍被报成「AI 请求超时：已请求中断」）。显式设 0/false/off/no 关闭，
// 回到旧墙钟行为。
const ACTIVITY_TIMEOUT_DISABLED = /^(0|false|off|no)$/i.test(
  String(process.env.KHY_DESKTOP_ACTIVITY_TIMEOUT || '').trim(),
)
const ACTIVITY_TIMEOUT_ENABLED = !ACTIVITY_TIMEOUT_DISABLED
const AI_REQUEST_ABSOLUTE_MS = AI_REQUEST_TIMEOUT_MS * 2

// 静默看门狗（默认开）：上面两条时限（墙钟 300s / 网关首包 300s）之间**一次事件
// 都没有**，用户在 5 分钟里只看到「已等 Ns」，这就是「模型总是没响应」的体感。
// 这里按阶段给静默定上限——首 token 120s、已开始输出后空闲 180s，到点立刻
// abort 上游并结算成一次可重试的失败（文案见 stallErrorMessage）。
// 阈值可用 KHY_DESKTOP_FIRST_TOKEN_TIMEOUT_MS / KHY_DESKTOP_STREAM_IDLE_TIMEOUT_MS
// 调，KHY_DESKTOP_STALL_WATCHDOG=0 关掉整条机制。
const aiStallWatchdog = createAiStallWatchdog({
  onStall: (fire) => {
    // 墙钟超时 / 窗口关闭 / host 退出都可能先一步把请求结算掉，而看门狗的计时器
    // 未必来得及摘 —— 这里的在途判定是最后一道闸：请求已结束就只当无事发生，
    // 不再朝 host 发一次多余的 abort（host 侧虽然幂等，但会污染「用户主动停止」的日志）。
    if (!aiRequests.has(fire.id)) return
    // 结算前先 abort：host 收到 ai.abort 才会真的掐掉上游连接；顺序反了会留下
    // 一个「界面已失败、模型还在跑」的幽灵回合（与 aiRequestLifecycle.expire 同一条纪律）。
    abortHostAiRequest(fire.id)
    const settled = aiRequests.settle(fire.id, {
      ok: false,
      code: stallErrorCode(fire),
      error: stallErrorMessage(fire),
    })
    if (!settled) return
    // 渲染层不需要额外通知：错误文案就是这次 invoke 的结算结果，会落在
    // 那条助手消息的错误态上（错误卡自带「重试」按钮）。
  },
})

function abortHostAiRequest(id: string): void {
  if (!hostProcess?.connected) return
  try {
    hostProcess.send({ type: 'ai.abort', id })
  } catch {
    /* host 已断开：生命周期仍会在本地结算 */
  }
}
// Pending session.list requests: id → resolver.
const pendingSessionList = new Map<string, { resolve: (v: unknown) => void }>()

// 会话列表的 host 往返超时（单次，**不含重试**）。
//
// 这个值必须严格小于渲染层安全网（sessionListLoad.ts 的 SESSION_LIST_TIMEOUT_MS），
// 且 main 绝不能在超时后再串行跑一遍：此前 main 是「20s 超时 + 再跑一遍」，
// 于是 IPC 要 40s 才 settle，而渲染层 25s 就判「host 无响应」并开始自己的
// 退避重试 —— 上一笔还卡在 main 里，新一笔又进来，请求越堆越深，侧栏永远转圈
// （2026-12-09 实测：host 工作集被系统整段换出到 16KB，唤醒本身就要十几秒）。
//
// 现在：main 只做一次转发，12s 不响就如实失败；重试节奏只有渲染层一个真源，
// 换出场景下第一次失败后 1.2s 的第二次请求通常已经打醒 host，毫秒级返回。
const SESSION_LIST_TIMEOUT_MS = 12_000

// 会话列表单飞槽：同一时刻只允许一笔 host 往返（见 session:list 的注释）。
// 记 startedAt 是为了在主进程被同步活卡住、旧 promise 迟迟不 settle 时，
// 超过 2× 预算就当僵死换掉 —— 否则一个僵尸槽会粘死后续每一次重试。
let sessionListInFlight: {
  promise: Promise<{ ok: boolean; sessions?: unknown[]; error?: string }>
  startedAt: number
} | null = null

/** 一次 host 往返。失败一律如实返回，不在这里重试 —— 重试真源在渲染层。 */
function runSessionListOnce(
  limit?: number,
): Promise<{ ok: boolean; sessions?: unknown[]; error?: string }> {
  if (!hostProcess || !hostProcess.connected) {
    return Promise.resolve({
      ok: false,
      sessions: [],
      error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试`,
    })
  }
  const id = `sess_list_${Date.now()}_${++aiSeq}`
  const hostPid = hostProcess.pid
  const timeoutSec = Math.round(SESSION_LIST_TIMEOUT_MS / 1000)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingSessionList.delete(id)
      // 规则 2.2：问题 + 原因 + 建议。刻意点出「可能被系统换出」——
      // 这正是本机实测到的形态（host 工作集 16KB / 页面文件 137MB），
      // 此时第二笔请求几乎必然打醒它，所以建议是「立刻重试」而不是「重启」。
      resolve({
        ok: false,
        sessions: [],
        error:
          `会话列表读取超时：host 进程（pid ${hostPid}）${timeoutSec} 秒内没有响应，` +
          '常见原因是它被系统换出到磁盘后正在调页。请点「重试」再发一次；' +
          `连续失败再重启 ${APP_BRAND_NAME} Desktop`,
      })
    }, SESSION_LIST_TIMEOUT_MS)
    pendingSessionList.set(id, {
      resolve: (v: unknown) => {
        clearTimeout(timer)
        resolve(v as { ok: boolean; sessions?: unknown[]; error?: string })
      },
    })
    try {
      hostProcess!.send({ type: 'session.list', id, limit: typeof limit === 'number' ? limit : 50 })
    } catch (error) {
      clearTimeout(timer)
      pendingSessionList.delete(id)
      resolve({
        ok: false,
        sessions: [],
        error: `转发会话列表请求失败：${String((error as Error)?.message || error)}，请点「重试」`,
      })
    }
  })
}
const pendingFamilyVault = new Map<string, { resolve: (v: FamilyVaultResult) => void; timer: NodeJS.Timeout }>()
let familyVaultSeq = 0

function requestFamilyVault(payload: FamilyVaultRequest): Promise<FamilyVaultResult> {
  if (!hostProcess || !hostProcess.connected) {
    return Promise.resolve({ ok: false, error: 'host 进程未启动：请重启 KhyOS Desktop 后重试' })
  }
  const id = `familyVault_${Date.now()}_${++familyVaultSeq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingFamilyVault.delete(id)
      resolve({ ok: false, error: '家庭保险库响应超时，请重试' })
    }, 30_000)
    pendingFamilyVault.set(id, { resolve, timer })
    hostProcess!.send({ type: 'familyVault.request', id, request: payload })
  })
}
// Pending sessionGroup.* requests: id → resolver（分组操作共用一张表）。
const pendingSessionGroup = new Map<string, { resolve: (v: unknown) => void }>()

// 分组是纯本地 SQLite 操作，应当毫秒级返回 —— 10s 超时足够宽松。
const SESSION_GROUP_TIMEOUT_MS = 10_000
// Pending session.create requests: id → resolver.
const pendingSessionCreate = new Map<string, { resolve: (v: unknown) => void }>()
// Pending session.messages requests: id → resolver.
const pendingSessionMessages = new Map<string, { resolve: (v: unknown) => void }>()
// Pending apiTest.run requests: id → resolver（测试记录本身由 apiTests.ts 落盘，
// 这里只负责把「跑一次测试」转发给持有网关的 host）。
const pendingApiTest = new Map<string, { resolve: (v: unknown) => void }>()
// Pending token.usage requests: id → resolver.
const pendingTokenUsage = new Map<string, { resolve: (v: unknown) => void }>()
// Pending usage.history requests: id → resolver.
const pendingUsageHistory = new Map<string, { resolve: (v: unknown) => void }>()
// Pending context.size requests: id → resolver.
const pendingContextSize = new Map<string, { resolve: (v: unknown) => void }>()
// Pending models.list requests: id → resolver.
const pendingModelList = new Map<string, { resolve: (v: unknown) => void }>()

// 上次成功采集的模型表（首屏水合，2026-12-10 P1）。落 T4-transient：这是可重建
// 的缓存层，删掉只是下次冷启慢一点。路径在调用时才算——dataHome 的解析依赖
// app 状态，模块加载期取值可能拿到开发态的错路径。
function modelCatalogCacheFile(): string {
  return dataHomeFile(path.join('T4-transient', 'models', 'catalog-last-good.json'))
}

async function rememberModelCatalog(result: unknown): Promise<void> {
  const r = result as { ok?: boolean; models?: unknown[]; diagnostics?: unknown } | null
  // 只记「真拿到了表」的成功回包：失败/空表不落盘，否则一次超时会把上次的好表
  // 覆盖成空，下次冷启照样空屏。
  if (!r?.ok || !Array.isArray(r.models) || r.models.length === 0) return
  const file = modelCatalogCacheFile()
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    await fs.promises.writeFile(
      file,
      JSON.stringify({ at: Date.now(), models: r.models, diagnostics: r.diagnostics ?? null }),
      'utf-8'
    )
  } catch (error) {
    console.log('[models] 上次好表落盘失败:', String((error as Error)?.message || error))
  }
}
// models.list 的 IPC 超时。host 侧这条链路走的是「全量采集 + 逐适配器探测」
// （collectModelEntries）：gateway.init() 最长 15s + 探测 30s + 抖动重试 + 逐适配器
// listModels，最坏合计约 60s。原来的 15s 远小于它 → 采集还在跑，IPC 先超时，
// host 回 {ok:false}，模型选择器于是永远空（useModelCatalog 走 error 分支）。
// 终端侧对同一采集有 45s 的构建预算（KHY_MODEL_BUILD_TIMEOUT_MS），桌面侧与之对齐。
const MODELS_LIST_TIMEOUT_MS = 45000
// Pending desktopGate requests: id → resolver.
const pendingDesktopGate = new Map<string, { resolve: (v: unknown) => void }>()
// Pending sandbox state requests: id → resolver, answered by host sandboxGate.getResult.
// 写侧（sandbox:set）不需要回执——main 落 .env 后推 host 活进程 env，fire-and-forget。
const pendingSandbox = new Map<string, { resolve: (v: unknown) => void }>()
// Pending background.status requests: id → resolver.
const pendingBackgroundStatus = new Map<string, { resolve: (v: unknown) => void }>()
// Pending taskMonitor.snapshot requests: id → resolver.
const pendingTaskMonitor = new Map<string, { resolve: (v: unknown) => void }>()
// Pending env.* requests（开发环境页）：id → resolver。catalog/scan/install/
// importPreview/importApply/export 六组经 host（结果以 env.*Result settle）；
// env:lastScan 由 main 直读数据家快照文件，不经 host。
const pendingEnvCatalog = new Map<string, { resolve: (v: unknown) => void }>()
const pendingEnvScan = new Map<string, { resolve: (v: unknown) => void }>()
const pendingEnvInstall = new Map<string, { resolve: (v: unknown) => void }>()
const pendingEnvImportPreview = new Map<string, { resolve: (v: unknown) => void }>()
const pendingEnvImportApply = new Map<string, { resolve: (v: unknown) => void }>()
const pendingEnvExport = new Map<string, { resolve: (v: unknown) => void }>()
// env.* 的回包类型 → pending 表。认领与超时兜底共用这一张查找表。
const ENV_PENDING_BY_RESULT_TYPE: Record<string, Map<string, { resolve: (v: unknown) => void }>> = {
  'env.catalogResult': pendingEnvCatalog,
  'env.scanResult': pendingEnvScan,
  'env.installResult': pendingEnvInstall,
  'env.importPreviewResult': pendingEnvImportPreview,
  'env.importApplyResult': pendingEnvImportApply,
  'env.exportResult': pendingEnvExport,
}
// env.* 往返超时只**放弃等待**（诚实超时兜底），绝不 kill host 侧任务（Rule 3）：
// 盘点/安装由子进程退出与结果事件 settle，超时后任务继续跑完，进度仍会经
// env.progress / env.jobDone 广播。安装/导入可能逐项 winget，给宽到 15 分钟。
const ENV_CATALOG_TIMEOUT_MS = 20_000
const ENV_SCAN_TIMEOUT_MS = 120_000
const ENV_LONG_TIMEOUT_MS = 900_000

// env.* host 往返封装（token:usage 同款）：pending 登记 + 诚实超时兜底，回包整条
// 原样透传 —— 字段级 typeof 兜底在 host 侧做，main 不重复校验。
function askEnvHost(
  payload: Record<string, unknown>,
  timeoutMs: number,
  timeoutError: string,
): Promise<{ ok?: boolean; error?: string; [k: string]: unknown }> {
  if (!hostProcess || !hostProcess.connected) {
    return Promise.resolve({ ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` })
  }
  const resultMap = ENV_PENDING_BY_RESULT_TYPE[`${payload.type}Result`]
  if (!resultMap) {
    // 六组消息都有表；缺表说明新增消息忘了登记 —— 如实报错而不是静默悬空。
    return Promise.resolve({ ok: false, error: `未登记的消息类型 ${String(payload.type)}：请查看导出日志排查` })
  }
  const id = `env_${Date.now()}_${++aiSeq}`
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resultMap.delete(id)
      resolve({ ok: false, error: timeoutError })
    }, timeoutMs)
    resultMap.set(id, {
      resolve: (v: unknown) => { clearTimeout(timer); resolve(v as { ok?: boolean; error?: string }) },
    })
    hostProcess!.send({ ...payload, id })
  })
}
// In-flight automation runs: host request id → { automationId, startedAt }.
// A run settles only on ai.result or host process exit — no wall-clock kill
// (Rule 3: the gateway owns its own HTTP timeouts).
const pendingAutomationRuns = new Map<string, { automationId: string; startedAt: number }>()
// One run per automation at a time (ZCode: runNowAlreadyRunning)
const runningAutomationIds = new Set<string>()
let aiSeq = 0

const AUTOMATION_HOST_PREFIX = 'auto_'

// host 消息类型（点号）→ renderer 事件通道（冒号）。preload 的 onAi* 监听
// 冒号通道（见 src/preload/index.ts），host 的 type 字段是点号风格 —— 单一
// 映射点，新增流事件类型时两边同步登记。
const HOST_EVENT_TO_RENDERER_CHANNEL: Record<string, string> = {
  'ai.chunk': 'ai:chunk',
  'ai.toolCall': 'ai:toolCall',
  'ai.toolResult': 'ai:toolResult',
  'ai.controlRequest': 'ai:controlRequest', 'ai.collaboration': 'ai:collaboration',
  'ai.result': 'ai:result',
  // 回合阶段广播（[DESIGN-ARCH-225] S1）：phase/label 出自后端 turnPhaseTracker。
  'ai.turn': 'ai:turn',
  // 会话状态机（活动超时，默认关）：idle|running|requires_action。
  'ai.sessionState': 'ai:sessionState',
  // 开发环境任务流（盘点/安装/导入的进度与收尾，无 id 广播）
  'env.progress': 'env:progress',
  'env.jobDone': 'env:jobDone',
  // amooSecretary.event 不在此表：秘书接线（含它的无主事件广播）整体在
  // ./amooSecretaryBridge，通道映射随接线走。
}

// Parse `git status --porcelain=v1 -z --branch` output into the review panel's
// change model. -z uses NUL separators so paths with spaces/newlines survive.
// Branch header lines: `## main...origin/main [ahead 1, behind 2]` (possibly
// `## No commits yet on main`, or `## HEAD (no branch)` for detached HEAD).
export interface GitStatusResult {
  ok: boolean
  state?: 'ok' | 'notRepository' | 'gitUnavailable' | 'error'
  branch?: string
  upstream?: string
  ahead?: number
  behind?: number
  changes?: { path: string; status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'; staged: boolean }[]
  error?: string
}

function parseGitStatus(stdout: string): GitStatusResult {
  const entries = stdout.split('\0').filter((s) => s.length > 0)
  const branchEntry = entries.find((s) => s.startsWith('## '))
  const changes: GitStatusResult['changes'] = []
  let branch: string | undefined
  let upstream: string | undefined
  let ahead: number | undefined
  let behind: number | undefined
  if (branchEntry) {
    const header = branchEntry.slice(3)
    const m = header.match(/^([^.\s]+(?:\/[^.\s]+)?)?(\.{2,3}(\S+))?\s*(\[ahead (\d+)(?:, )?(?:behind (\d+))?\]|\[behind (\d+)\])?/)
    branch = m?.[1] || (header.includes('HEAD') ? 'HEAD' : header.split(/\s|\.{2,3}/)[0] || undefined)
    upstream = m?.[3]
    const aheadStr = m?.[5]
    const behindStr = m?.[6] || m?.[7]
    if (aheadStr) ahead = Number(aheadStr)
    if (behindStr) behind = Number(behindStr)
  }
  // XY status codes → panel kind. X = staged, Y = worktree. Rename entries end
  // with \0<oldPath> in -z mode (handled below via the 2-entry peek).
  const entriesNoBranch = entries.filter((s) => !s.startsWith('## '))
  for (let i = 0; i < entriesNoBranch.length; i++) {
    const entry = entriesNoBranch[i]
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const rawPath = entry.slice(3)
    let status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'
    if (xy === '??') {
      status = 'untracked'
    } else if (xy[0] === 'R' || xy[1] === 'R') {
      // -z rename format: `XY new\0old` — the next NUL entry holds the old path
      if (i + 1 < entriesNoBranch.length) i++
      status = 'renamed'
    } else if (xy[0] === 'A' || xy[1] === 'A') {
      status = 'added'
    } else if (xy[0] === 'D' || xy[1] === 'D') {
      status = 'deleted'
    } else {
      status = 'modified'
    }
    // X (staged column) non-blank = staged; '?'/'untracked' never staged
    const staged = xy !== '??' && xy[0] !== ' '
    changes.push({ path: rawPath, status, staged })
  }
  return { ok: true, state: 'ok', branch, upstream, ahead, behind, changes }
}

// After 'ready', detach host-side sockets from the main event loop: a
// long-lived in-flight AI call must not block app exit (sockets unref'd).
function unrefSockets(proc: { stdout?: unknown; stderr?: unknown } | null): void {
  try {
    for (const s of [proc?.stdout, proc?.stderr]) {
      const unref = (s as { unref?: () => void } | null | undefined)?.unref
      if (typeof unref === 'function') unref.call(s)
    }
  } catch {
    /* best effort */
  }
}

// 编辑器待审车道的桥（whenReady 时装配）；host 消息与窗口关闭都要用到它。
let editorIpcHandle: EditorIpcHandle | null = null

function handleHostMessage(msg: unknown): void {
  const m = msg as { type?: string; id?: string; [k: string]: unknown }
  if (!m || typeof m !== 'object') return
  if (m.type === 'familyVault.result' && m.id) {
    const entry = pendingFamilyVault.get(m.id)
    if (entry) {
      clearTimeout(entry.timer)
      pendingFamilyVault.delete(m.id)
      entry.resolve(m as unknown as FamilyVaultResult)
    }
    return
  }
  // 远程控制的 RPC 使用 remote_* 前缀；流事件继续转发给渲染层。
  remoteHub?.consume(m)
  if (m.type === 'session.listResult' && m.id) {
    const entry = pendingSessionList.get(m.id)
    if (entry) {
      pendingSessionList.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  // 会话分组（[DESIGN-ARCH-183]）：所有分组操作共用一个 result 类型 + 一张
  // pending 表 —— 分组有 7 个操作，逐个开 result 类型只会让路由表变成噪音。
  if (m.type === 'sessionGroup.result' && m.id) {
    const entry = pendingSessionGroup.get(m.id)
    if (entry) {
      pendingSessionGroup.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'session.createResult' && m.id) {
    const entry = pendingSessionCreate.get(m.id)
    if (entry) {
      pendingSessionCreate.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'session.messagesResult' && m.id) {
    const entry = pendingSessionMessages.get(m.id)
    if (entry) {
      pendingSessionMessages.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'apiTest.runResult' && m.id) {
    const entry = pendingApiTest.get(m.id)
    if (entry) {
      pendingApiTest.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'token.usageResult' && m.id) {
    const entry = pendingTokenUsage.get(m.id)
    if (entry) {
      pendingTokenUsage.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'usage.historyResult' && m.id) {
    const entry = pendingUsageHistory.get(m.id)
    if (entry) {
      pendingUsageHistory.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'context.sizeResult' && m.id) {
    const entry = pendingContextSize.get(m.id)
    if (entry) {
      pendingContextSize.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'models.listResult' && m.id) {
    const entry = pendingModelList.get(m.id)
    if (entry) {
      pendingModelList.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if ((m.type === 'desktopGate.setResult' || m.type === 'desktopGate.getResult') && m.id) {
    const entry = pendingDesktopGate.get(m.id)
    if (entry) {
      pendingDesktopGate.delete(m.id)
      entry.resolve(m)
      return
    }
    // settings:set 的 fire-and-forget 推送没有等待方——落到日志供导出排查。
    console.log('[host] desktopGate:', JSON.stringify(m))
    return
  }
  if (m.type === 'sandboxGate.getResult' && m.id) {
    const entry = pendingSandbox.get(m.id)
    if (entry) {
      pendingSandbox.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'sandboxGate.setResult' && m.id) {
    console.log('[host] sandboxGate.set:', JSON.stringify(m))
    return
  }
  if (m.type === 'background.statusResult' && m.id) {
    const entry = pendingBackgroundStatus.get(m.id)
    if (entry) {
      pendingBackgroundStatus.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  if (m.type === 'taskMonitor.snapshotResult' && m.id) {
    const entry = pendingTaskMonitor.get(m.id)
    if (entry) {
      pendingTaskMonitor.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  // env.*Result 认领（开发环境页六组共用一张查找表）：超时已放弃等待的迟到回包
  // 认领不到就落到日志 —— host 侧任务照常继续，结果经 env.jobDone 广播兜底。
  if (m.type && m.id && ENV_PENDING_BY_RESULT_TYPE[m.type]) {
    const resultMap = ENV_PENDING_BY_RESULT_TYPE[m.type]
    const entry = resultMap.get(m.id)
    if (entry) {
      resultMap.delete(m.id)
      entry.resolve(m)
    }
    return
  }
  // AI 改动待审（DESIGN-ARCH-210 M3）：host 报告一笔待批准写盘 / 一处待审结束。
  // 主进程只装配 diff 行、镜像与转发；接受与否由 host 那个 await 决定。
  if (m.type === 'editor.pendingRequest') {
    editorIpcHandle?.handleHostPendingRequest(m as unknown as Parameters<EditorIpcHandle['handleHostPendingRequest']>[0])
    return
  }
  if (m.type === 'editor.pendingSettled') {
    editorIpcHandle?.handleHostPendingSettled(m)
    return
  }
  // amooSecretary 的 result 认领与 event 广播都在 ./amooSecretaryBridge，这里只留挂钩。
  if (handleAmooSecretaryHostMessage(m)) return
  // Automation runs ride the same host ai.generate channel; results settle the
  // run history entry instead of being forwarded to a renderer window.
  if (m.type === 'ai.result' && m.id && String(m.id).startsWith(AUTOMATION_HOST_PREFIX)) {
    void settleAutomationRun(m.id, m as { ok?: boolean; error?: string; text?: string })
    return
  }
  // 流事件中继：文本/思考 chunk、工具调用与结果、终局 result 都发回发起窗口。
  // toolCall / toolResult 来自 runToolUseLoop 的循环级回调（不是 chat 的 onChunk），
  // 桌面端靠它们把「agent 真的在干活」渲染出来 —— 缺这两条通道时它们会被静默丢弃。
  // host 消息类型是点号风格（'ai.chunk'），preload 监听的是冒号风格（'ai:chunk'）——
  // 此前直接 send(m.type) 导致两条命名从未对上，渲染层收不到任何流事件
  // （无流式正文、无工具卡片、无审批弹窗）。这里统一映射到 preload 契约通道。
  if (
    (m.type === 'ai.chunk' ||
      m.type === 'ai.toolCall' ||
      m.type === 'ai.toolResult' ||
      m.type === 'ai.controlRequest' || m.type === 'ai.collaboration' ||
      m.type === 'ai.result' ||
      m.type === 'ai.sessionState' ||
      m.type === 'ai.turn') &&
    m.id
  ) {
    const rendererChannel = HOST_EVENT_TO_RENDERER_CHANNEL[m.type]
    const entry = aiRequests.get(m.id)
    // Remote-owned generations are consumed above. A desktop event with no
    // current owner is late (timeout/abort/close/host exit) and must not paint.
    if (!entry) return
    if (ACTIVITY_TIMEOUT_ENABLED) {
      // 状态机是「人类决策」的唯一真源：requires_action 停表，running 复表。
      // 其余流事件都算活动 —— main 不需要 host 每个 chunk 再单发心跳。
      if (m.type === 'ai.sessionState') {
        if (m.state === 'requires_action') aiRequests.hold(m.id)
        else if (m.state === 'running') aiRequests.resume(m.id)
      } else if (
        m.type === 'ai.chunk' || m.type === 'ai.toolCall' ||
        m.type === 'ai.toolResult' || m.type === 'ai.turn'
      ) {
        aiRequests.renew(m.id)
      }
    }
    // 静默看门狗吃同一批事件，但**刻意不含 ai.turn**：turn 是工具循环自己发的
    // 阶段提示（起手就会发一帧「等待模型响应」），拿它重置等于把「首 token 预算」
    // 提前换成「流空闲预算」——上游一个字节都没吐也能续命。只认三种真实交付：
    // 正文/思考 chunk、工具调用、工具结果。等用户决策时 hold，running 时 resume。
    // （与上面 activity 超时同源判据但相互独立：activity 默认关，看门狗默认开。）
    if (m.type === 'ai.sessionState') {
      if (m.state === 'requires_action') aiStallWatchdog.hold(m.id)
      else if (m.state === 'running') aiStallWatchdog.resume(m.id)
    } else if (m.type === 'ai.chunk' || m.type === 'ai.toolCall' || m.type === 'ai.toolResult') {
      aiStallWatchdog.touch(m.id)
    }
    // Guard every hop: the sender window may be gone before the reply lands.
    const wc = entry.window
    try {
      if (!wc.isDestroyed()) wc.webContents.send(rendererChannel, m)
    } catch (err) {
      console.log('[host] send to renderer failed:', String(err))
    } finally {
      if (m.type === 'ai.result') {
        // 终局必须先摘看门狗，再结算：反序会让迟到的计时器在一次已经结束的
        // 请求上再 abort 一遍。
        aiStallWatchdog.disarm(m.id)
        aiRequests.settle(m.id, m as AiRequestSettlement)
      }
    }
    return
  }
  // 开发环境任务流事件（无 id 广播）：盘点/安装/导入的进度与收尾。广播给所有
  // 窗口 —— 页面不在前台时事件自然丢失，重进页面以 env:lastScan 快照兜底，
  // 无须排队补发。
  if (m.type === 'env.progress' || m.type === 'env.jobDone') {
    const rendererChannel = HOST_EVENT_TO_RENDERER_CHANNEL[m.type]
    for (const w of appWindows()) {
      if (w.isDestroyed()) continue
      try {
        w.webContents.send(rendererChannel, m)
      } catch (err) {
        console.log('[host] env 事件推送失败:', String(err))
      }
    }
    return
  }
  // Detach host sockets from the event loop on ready: a long-lived in-flight
  // AI call must not block app exit. Runs settle via ai.result / host exit /
  // app quit — not via the pipe.
  if (m.type === 'ready') {
    console.log('[host] ready:', JSON.stringify(m))
    if (hostProcess) unrefSockets(hostProcess)
    void applyDesktopGateFromSettings()
    return
  }
  // 走不到上面的都是「没有等待方」的消息：大多是超时后已放弃等待的迟到回包。
  // 这里只留类型 / id / ok 与条数 —— 整包 JSON.stringify 会在主进程同步序列化
  // 几十 KB 的会话正文，正好和「侧栏要列表」抢同一个 event loop。
  const lateCount = Array.isArray((m as { sessions?: unknown[] }).sessions)
    ? (m as { sessions?: unknown[] }).sessions!.length
    : null
  console.log(
    '[host] 迟到消息（无等待方）:',
    String(m.type),
    m.id ? `id=${m.id}` : 'no-id',
    `ok=${String(m.ok)}${lateCount === null ? '' : ` sessions=${lateCount}`}`,
  )
}

// ── 电脑控制安全闸（backend desktopControl/safetyGate）联动 ──
// safetyGate 每次授权调用都重读 host 进程的 process.env
// （KHY_DESKTOP_CONTROL / KHY_DESKTOP_MAX_ACTUATIONS /
// KHY_COMPUTER_USE_ALLOWED_APPS），所以设置页写入这三个设置键后由 main
// 转发 host 改写自己的 env，下一次操作立即生效；host 就绪时也用持久化
// 设置初始化一遍。fail-closed：缺省不写 = off（总闸关闭）。
const CUA_GATE_KEYS = ['cuaDesktopControlMode', 'cuaMaxActuations', 'cuaAllowedApps']

async function desktopGatePatchFromSettings(): Promise<{
  mode?: string
  budget?: string
  allowedApps?: string
}> {
  const settings = await getSettingsStore()
  const patch: { mode?: string; budget?: string; allowedApps?: string } = {}
  const mode = String(settings.cuaDesktopControlMode || '').trim().toLowerCase()
  if (['off', 'ask', 'on', 'strict'].includes(mode)) patch.mode = mode
  const budget = String(settings.cuaMaxActuations ?? '').trim()
  if (/^\d+$/.test(budget) && Number(budget) > 0) patch.budget = budget
  if (typeof settings.cuaAllowedApps === 'string') patch.allowedApps = settings.cuaAllowedApps.trim()
  return patch
}

async function applyDesktopGateFromSettings(): Promise<void> {
  if (!hostProcess || !hostProcess.connected) return
  try {
    const patch = await desktopGatePatchFromSettings()
    if (Object.keys(patch).length === 0) return
    const id = `desktop_gate_${Date.now()}_${++aiSeq}`
    hostProcess.send({ type: 'desktopGate.set', id, ...patch })
  } catch (err) {
    console.log('[host] desktopGate 初始化失败:', String(err))
  }
}

const KEY_MANAGER_STANDALONE = process.argv.includes('--key-manager')

// Fire one automation run through the host bridge (CH-2). One run per
// automation at a time; manual triggers while busy fail with ZCode's copy,
// schedule triggers while busy record a skipped history entry.
// skipped：调度触发撞上「上一条还在跑」时置 true（下面 runningAutomationIds 分支
// 会记 skipped 历史并回这个标记）。原返回类型漏了它，导致渲染层读 res.skipped
// 报类型错 —— 运行时本就返回，是契约没写全。
async function fireAutomation(id: string, trigger: 'manual' | 'schedule'): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  if (!hostProcess || !hostProcess.connected) {
    return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
  }
  const list = await getAutomations()
  const a = list.find((x) => x.id === id)
  if (!a) {
    return { ok: false, error: '未找到该定时任务，可能已被删除' }
  }
  if (runningAutomationIds.has(id)) {
    if (trigger === 'manual') {
      return { ok: false, error: '上一条正在运行中，请稍后再试' }
    }
    await recordRunSkipped(id)
    return { ok: true, skipped: true }
  }
  const started = await recordRunStart(id, trigger)
  if (!started.ok || !started.automation) {
    return { ok: false, error: started.error || '触发运行失败' }
  }
  const hostReqId = `${AUTOMATION_HOST_PREFIX}${Date.now().toString(36)}_${++aiSeq}`
  runningAutomationIds.add(id)
  pendingAutomationRuns.set(hostReqId, {
    automationId: id,
    startedAt: started.automation.runs[0].startedAt,
  })
  // 来源标记（[DESIGN-ARCH-183] §4）：定时任务产生的会话落盘时带 source，
  // 侧栏「分组」视图自动归入「定时任务」组 —— 不靠标题前缀辨认。
  hostProcess.send({
    type: 'ai.generate',
    id: hostReqId,
    prompt: a.prompt,
    options: { source: { type: 'automation', id } },
  })
  return { ok: true }
}

async function settleAutomationRun(hostReqId: string, result: { ok?: boolean; error?: string; text?: string }): Promise<void> {
  const entry = pendingAutomationRuns.get(hostReqId)
  pendingAutomationRuns.delete(hostReqId)
  if (!entry) return
  runningAutomationIds.delete(entry.automationId)
  const durationMs = Date.now() - entry.startedAt
  const okFlag = result.ok !== false && typeof result.text === 'string' && result.text.length > 0
  await recordRunEnd(entry.automationId, entry.startedAt, okFlag ? 'succeeded' : 'failed', {
    durationMs,
    error: okFlag ? undefined : (result.error || '模型无输出：可能端点错误/模型名无效/额度不足，运行 khy gateway status 检查'),
    resultPreview: okFlag && typeof result.text === 'string' ? result.text.slice(0, 400) : undefined,
  }).catch((e: unknown) => {
    console.log(`[automation] 运行记录落盘失败: ${e instanceof Error ? e.message : String(e)}`)
  })
}

// Scheduler tick: fire every enabled automation whose nextRunAt is due.
// Periodic poll, not a task deadline — Rule 3 compliant (no kill path; runs
// settle on ai.result or host exit only).
const AUTOMATION_TICK_MS = 30_000
let automationTimer: NodeJS.Timeout | null = null

async function runDueAutomations(): Promise<void> {
  const list = await getAutomations()
  for (const a of list) {
    if (a.enabled && a.nextRunAt !== null && a.nextRunAt <= Date.now()) {
      const r = await fireAutomation(a.id, 'schedule')
      if (!r.ok) console.log(`[automation] 调度触发失败 (${a.title}): ${r.error}`)
    }
  }
}

function startAutomationScheduler(): void {
  if (automationTimer) return
  automationTimer = setInterval(() => {
    void runDueAutomations()
  }, AUTOMATION_TICK_MS)
  automationTimer.unref?.()
}

// Host died mid-run: settle every in-flight automation run as failed so the
// history never shows a forever-进行中 entry.
function failAllAutomationRuns(reason: string): void {
  for (const [hostReqId, entry] of pendingAutomationRuns) {
    pendingAutomationRuns.delete(hostReqId)
    runningAutomationIds.delete(entry.automationId)
    void recordRunEnd(entry.automationId, entry.startedAt, 'failed', {
      durationMs: Date.now() - entry.startedAt,
      error: reason,
    }).catch((e: unknown) => {
      console.log(`[automation] 运行记录落盘失败: ${e instanceof Error ? e.message : String(e)}`)
    })
  }
}

// App quitting (window-all-closed / tray exit) while a run is in flight:
// settle as failed so a restart never inherits a dangling 进行中 entry.
function settleAutomationRunsOnQuit(): void {
  if (pendingAutomationRuns.size === 0) return
  failAllAutomationRuns('应用已退出，运行中断')
  // recordRunEnd is async fs — give it a beat before the event loop can end
  setTimeout(() => {}, 500)
}

function startHostProcess() {
  // 打包态：host 落在 app.asar 里，而 fork 出来的子进程是 Electron-as-Node ——
  // asar 支持只在主/渲染进程生效，子进程读不到 asar 里的文件（报 Cannot find module）。
  // 所以优先指向 asar.unpacked 里的实体副本（package.json 的 asarUnpack 已包含 out/host/**）。
  const hostPath = path.join(__dirname, '../host/index.js')
  const unpackedHostPath = hostPath.replace(
    `${path.sep}app.asar${path.sep}`,
    `${path.sep}app.asar.unpacked${path.sep}`,
  )
  const finalHostPath = fs.existsSync(unpackedHostPath) ? unpackedHostPath : hostPath
  hostProcess = fork(finalHostPath, [], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
  // EPIPE guard: writing to a closed stdout/stderr pipe throws EPIPE
  // (uncaught in the main process = crash). Wrap every relayed line so a
  // host exit mid-stream degrades to a logged note instead of a kill.
  const logSafe = (tag: string, write: (s: string) => void) => (data: Buffer) => {
    const text = data.toString()
    try {
      write(text)
    } catch (err) {
      console.log(`[host] ${tag} 输出管道已关闭，停止转发: ${String(err)}`)
    }
  }
  hostProcess.stdout?.on('data', logSafe('stdout', (s) => console.log(`[host] ${s}`)))
  hostProcess.stderr?.on('data', logSafe('stderr', (s) => console.error(`[host] ${s}`)))
  hostProcess.on('message', handleHostMessage)
  hostProcess.on('exit', (code) => {
    console.log(`[host] 进程退出, code=${code}`)
    hostProcess = null
    aiRequests.failAll({
      ok: false,
      code: 'host_exit',
      error: `host 进程退出 (code=${code})，请求已中断`,
    })
    // 已在途的看门狗条目一并摘掉：host 都没了，再让计时器到点去 abort 一次只是噪声。
    aiStallWatchdog.retainOnly((id) => aiRequests.has(id))

    remoteHub?.failActive(`host 进程退出 (code=${code})，请求已中断`)
    failAllAutomationRuns(`host 进程退出 (code=${code})，运行中断`)
    // 顺序契约（P1-4）：先把在途请求如实失败（上方三个 fail*），再把退出交给
    // 冷启动看护。重启永远发生在请求结算之后，绝不会带着旧请求复活。
    hostSupervisor?.noteExit(code)
  })
}

// 四进程架构（092 Phase 0d / CLAUDE.md「四进程 + 五 preload」）：main 拉起
// host（Agent 运行时）与 scheduler（定时任务/闲时算力）。scheduler 的业务逻辑
// 仍在 Phase 10，这里只保证进程存活 + IPC 通道可达，进程监视器据此显示真实 pid。
function startSchedulerProcess() {
  const schedulerPath = path.join(__dirname, '../scheduler/index.js')
  try {
    schedulerProcess = fork(schedulerPath, [], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
  } catch (err) {
    console.log(`[scheduler] 进程启动失败: ${String(err)}`)
    schedulerProcess = null
    return
  }
  const logSafe = (tag: string, write: (s: string) => void) => (data: Buffer) => {
    const text = data.toString()
    try {
      write(text)
    } catch {
      console.log(`[scheduler] ${tag} 输出管道已关闭，停止转发`)
    }
  }
  schedulerProcess.stdout?.on('data', logSafe('stdout', (s) => console.log(`[scheduler] ${s}`)))
  schedulerProcess.stderr?.on('data', logSafe('stderr', (s) => console.error(`[scheduler] ${s}`)))
  schedulerProcess.on('message', (msg: unknown) => {
    const m = msg as { type?: string; pid?: number } | null
    if (m?.type === 'ready') console.log(`[scheduler] ready: pid=${m.pid}`)
  })
  schedulerProcess.on('exit', (code) => {
    console.log(`[scheduler] 进程退出, code=${code}`)
    schedulerProcess = null
  })
}

// Resolve the refined app icon (deep-space blue rounded square + white K) for
// the taskbar / window chrome. The .ico ships in several places depending on
// how the app is launched (repo source tree vs electron-builder packaged run),
// so probe known locations and use the first that exists; if none, start
// without a custom icon rather than break launch.
function resolveAppIcon(): string | undefined {
  const candidates = [
    // electron-builder packaged resources (win.icon in package.json build block)
    path.join(process.resourcesPath, 'icon', 'icon.ico'),
    path.join(process.resourcesPath, 'icon.ico'),
    // Repo / portable source tree (public dir next to the main entry's out/)
    path.join(__dirname, '../../public/icon.ico'),
    path.join(__dirname, '../renderer/icon.ico'),
  ]
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* ignore */
    }
  }
  return undefined
}

// createWindow 里的 ipcMain.handle 注册必须在多次开窗间幂等：托盘/second-instance/
// activate 的零窗口分支会再次调用 createWindow()，而 ipcMain.handle 对同一通道重复
// 注册会抛 "Attempted to register a second handler" —— 且 throw 发生在第一个 handler
// 上，后面上百个注册全部被跳过，重开的窗口缺半数 IPC 通道（生产 stderr 已实测）。
// ipcHandleOnce 以通道名幂等：首次注册生效，重复调用直接跳过；引用模块级变量
// （remoteHub / amoonHub 等）的 handler 天然跟随最新实例。
const ipcOnceRegistered = new Set<string>()
function ipcHandleOnce(channel: string, fn: Parameters<typeof ipcMain.handle>[1]): void {
  if (ipcOnceRegistered.has(channel)) return
  ipcOnceRegistered.add(channel)
  ipcMain.handle(channel, fn)
}

async function createWindow() {
  // Restore last window geometry from settings.json (desktopWindowSize,
  // ZC-ALIGN-003 backend wiring) — falls back to ZCode's 1216×808 default.
  const settings = await getSettingsStore()
  const size = (settings.desktopWindowSize as {
    width?: number; height?: number; maximized?: boolean
  }) || {}
  const width = typeof size.width === 'number' && size.width >= 800 ? size.width : 1216
  const height = typeof size.height === 'number' && size.height >= 600 ? size.height : 808

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    show: false,
    // Refined KhyOS app icon on the taskbar / window chrome (deep-space blue
    // rounded square + white K). Resolved from known locations; undefined when
    // none exist so launch never breaks.
    ...(resolveAppIcon() ? { icon: resolveAppIcon() } : {}),
    webPreferences: {
      // Preload is built as CJS (electron.vite.config.ts forces format:'cjs')
      // because sandboxed preloads cannot be ESM — see P0-6 in ZC-ALIGN-001.
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Browser tab (BrowserPane) embeds live pages via <webview> — ZCode uses
      // a guest view for its side-panel browser; webview is the Electron
      // equivalent (back/forward/reload + did-navigate/did-fail-load events).
      webviewTag: true
    }
  })
  // 记下主窗：second-instance 与 activate 都靠它判断「已经有一个了」。
  mainWindow = win
  windowCreatedOnce = true
  // 点 X = 真正关闭并销毁 UI 窗口（2026-12-09 用户裁定：只留后台必需，不再隐藏整个
  // 渲染器常驻）。旧实现 preventDefault()+win.hide() 会让进程/渲染器/轮询全部活着，
  // 关窗再开只是 second-instance→show 同一个常驻数天、可能已卡死的旧页面。
  // 现在不拦截 close：窗口正常销毁，下面的 'closed' 收束在途请求与 Amoo 车道、
  // mainWindow=null；window-all-closed 在 !appQuitting 时不退出 app —— detached 的
  // khy 网关/daemon（终端 Claude Code 共用，见 ensureProxyRunning/stopProxy，daemon
  // 脱离窗口存活）与托盘 gatewayTray、网关看护继续在后台运行。
  // 重开：托盘 openWindow / second-instance / activate 的零窗口分支会 createWindow()
  // 全新建窗。真正退出：托盘「退出 khyaihub」→ will-quit 置 appQuitting。
  // persistGeometry / cancelAllPending 是另外两个 close 监听，照常执行。
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    aiRequests.abortWindow(win, abortHostAiRequest, {
      ok: false,
      code: 'cancelled',
      error: '窗口已关闭：本轮请求已中断',
    })
    // 窗口关了，它的看门狗条目也一并摘（别的窗口在途请求保留）。
    aiStallWatchdog.retainOnly((id) => aiRequests.has(id))

    // 最后一个窗口也没了：没有人再看 Amoo 的轮询进度，车道停推（手机侧任务
    // 不动——中止是用户显式那一下，这里不代劳）。还有窗口开着时照常轮询。
    if (appWindows().length === 0) releaseAmooSecretary(hostProcess)
  })

  // Persist window geometry on close so the next launch restores it.
  const persistGeometry = () => {
    if (win.isDestroyed()) return
    // getNormalBounds returns the restored size even while maximized
    const bounds = win.getNormalBounds()
    setSetting('desktopWindowSize', {
      width: bounds.width,
      height: bounds.height,
      maximized: win.isMaximized(),
    }).catch((e: unknown) => {
      console.log(`[settings] 窗口尺寸保存失败: ${e instanceof Error ? e.message : String(e)}`)
    })
  }
  win.on('close', persistGeometry)
  // 关窗把 host 的待审 promise 全部按拒绝收束：文件从未落盘、无需回滚，
  // 挂着的工具循环也不用等 120s 超时。用户下次打开会看到工具如实返回未批准。
  win.on('close', () => {
    editorIpcHandle?.cancelAllPending()
  })

  // dev-server URL from env (electron-vite injects VITE_DEV_SERVER_URL); the
  // port falls back to a variable (zero-hardcoding exemption class)
  const devPort = process.env.VITE_DEV_PORT || '5173'
  const devServerUrl = process.env.VITE_DEV_SERVER_URL || `http://localhost:${devPort}/`
  // ── 导航边界（绑定先于 loadURL/loadFile，首个文档加载即受约束）──
  // will-navigate 只放行应用自身页面：dev 是 vite server 的 origin，打包态是
  // file:// 产物页（比 protocol+hostname+pathname，hash/query 不参与；hostname
  // 必须为空——file://evil.com/D:/…/index.html 的 pathname 与自页逐字相同，
  // 只比 pathname 会把它放进来）。渲染层路由全走 hash——同文档导航不触发本
  // 事件——正常使用零拦截，跨源文档导航一律拦下。
  // window.open / target=_blank 默认拒绝开新窗：http/https 过外链白名单后转
  // 系统浏览器，file:/javascript:/vbscript: 等其余协议一律就地拒绝。
  const parseUrl = (raw: string): URL | null => {
    try {
      return new URL(raw)
    } catch {
      return null
    }
  }
  const useDev = Boolean(process.env.VITE_DEV_SERVER_URL) || process.env.NODE_ENV === 'development'
  // selfDocOrigin 为空（dev 模式但 devServerUrl 不可解析）时退回打包态判据，
  // 宁可误拦也不放行未知 origin。
  const selfDocOrigin = useDev ? parseUrl(devServerUrl)?.origin ?? '' : ''
  const selfPagePathname = pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).pathname
  win.webContents.on('will-navigate', (e, url) => {
    const target = parseUrl(url)
    const isSelfPage =
      target !== null &&
      (selfDocOrigin !== ''
        ? target.origin === selfDocOrigin
        : target.protocol === 'file:' && target.hostname === '' && target.pathname === selfPagePathname)
    if (!isSelfPage) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      shell.openExternal(url).catch(() => {})
    }
    return { action: 'deny' }
  })
  if (useDev) {
    win.loadURL(devServerUrl)
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  win.once('ready-to-show', () => {
    // 启动计时：ready-to-show = 渲染层首帧可用（启动壳已画出）。留给
    // 用户/后续诊断对照；不影响任何行为。
    console.info(`[Boot] window shown at ${Math.round(process.uptime() * 1000)}ms`)
    win.show()
    // Re-maximize if the last session closed while maximized
    if (size.maximized === true) win.maximize()
    // 预热 khy 斜杠命令注册表：首次 require commandRegistry 会触发
    // commandAutoRegistry 全量 prescan（自记 100-290ms）。拖到窗口出现之后再付，
    // 用户第一次敲 / 不吃这笔卡顿；失败静默（列表路径自己会再试）。
    setTimeout(() => {
      try {
        warmSlashCommandSources()
      } catch {
        /* fail-soft */
      }
    }, 2000)
  })

  // 窗口控制（minimize/maximize/close）不在此注册：见 whenReady 里「窗口级键位」一节。

  ipcHandleOnce('app:version', () => app.getVersion())
  // Real workspace root: the cwd the app was launched from (the open
  // workspace), replacing the previous hardcoded demo path (Rule 1).
  ipcHandleOnce('app:workspacePath', () => getWorkspaceRoot())

  // ── 移动端远程控制（ZC-ALIGN-002 M3 / [DESIGN-ARCH-092] §7.21）──
  // 面板要的五件事：开关、状态、二维码刷新、配对确认、设备撤销。
  remoteHub = createRemoteHub({
    sendToHost: (m) => {
      if (hostProcess?.connected) hostProcess.send(m as never)
    },
    hostAlive: () => Boolean(hostProcess && hostProcess.connected),
    getWorkspaceRoot,
    onEvent: (payload) => {
      if (win.isDestroyed()) return
      try {
        win.webContents.send('remote:event', payload)
      } catch (err) {
        console.log('[remote] 事件推送失败:', String(err))
      }
    },
    logger: (line) => console.log(line),
  })
  const readLanFlag = async (): Promise<boolean> => {
    try {
      const s = (await getSettingsStore()) as unknown as Record<string, unknown>
      return s.webRemoteLanEnabled === true
    } catch {
      return false
    }
  }
  ipcHandleOnce('remote:start', async (_e, opts?: { lanEnabled?: boolean }) => {
    const requested = typeof opts?.lanEnabled === 'boolean' ? opts.lanEnabled : null
    if (requested !== null) {
      try {
        await setSetting('webRemoteLanEnabled', requested)
      } catch (err) {
        console.log('[remote] 局域网开关持久化失败:', String(err))
      }
    }
    return remoteHub!.start({ lanEnabled: requested ?? (await readLanFlag()) })
  })
  ipcHandleOnce('remote:stop', () => remoteHub!.stop())
  ipcHandleOnce('remote:status', () => remoteHub!.status())
  ipcHandleOnce('remote:refreshQr', () => remoteHub!.refreshQr())
  ipcHandleOnce('remote:approve', (_e, pairingId: string, role: string) =>
    remoteHub!.approve(String(pairingId || ''), String(role || 'viewer')),
  )
  ipcHandleOnce('remote:reject', (_e, pairingId: string) => remoteHub!.reject(String(pairingId || '')))
  ipcHandleOnce('remote:revoke', (_e, deviceId: string) => remoteHub!.revoke(String(deviceId || '')))
  // F-10 终端/会话接管：桌面端显式授予/撤销终端写入（输入/中断），默认拒绝；
  // 授权只存在 server 内存与审计，不下发给手机（手机仍受 operator 角色校验）。
  ipcHandleOnce('remote:grantTerminalWrite', (_e, sessionId?: string, allowWrite?: boolean) => {
    const ok = remoteHub?.grantTerminalWrite(sessionId || undefined, allowWrite === true) ?? false
    return { ok }
  })
  ipcHandleOnce('remote:probeBridge', () => remoteHub!.probeBridge())

  // ── 通知镜像（F-06）：主进程读 device-link-runtime 的 adminToken + adminPort，
  // 只打 127.0.0.1 loopback admin 的 /notifications*（不走 REST authMiddleware，无 JWT）。
  ipcHandleOnce('deviceLink:notifications', (_e, query?: { limit?: number; unread?: boolean }) =>
    deviceLinkNotifications({ query, logger: laneLog }),
  )
  ipcHandleOnce('deviceLink:read', (_e, input?: { id?: string; ids?: string[]; all?: boolean }) =>
    deviceLinkRead(input || {}, { logger: laneLog }),
  )
  ipcHandleOnce('deviceLink:dismiss', (_e, input?: { id?: string; ids?: string[]; all?: boolean }) =>
    deviceLinkDismiss(input || {}, { logger: laneLog }),
  )

  // ── .md 文件关联（设置页「文件关联」页；与 CLI / 网页共用后端 mdAssociation 服务）──
  // 注册语义不在这里实现（reg add 的第三份拷贝是本仓刚修掉的事故形态），
  // 这里只 require 后端服务并包成 IPC 形状，见 fileAssociation.ts 文件头。
  const mdAssocDeps = () => ({ nodeRequire, repoRoot: resolveKhyOsRoot() })
  ipcHandleOnce('mdAssoc:status', async () => queryMdAssociation(mdAssocDeps()))
  ipcHandleOnce('mdAssoc:register', async () => applyMdAssociation('register', mdAssocDeps()))
  ipcHandleOnce('mdAssoc:unregister', async () => applyMdAssociation('unregister', mdAssocDeps()))

  // ── KhyOS Desktop 文件关联（.json/.yaml/.yml/.toml）──
  // 便携图形化管理：通过 KhyOS Desktop 设置页注册/注销默认打开方式。
  // 注册语义与 CLI khy file-assoc 共用（reg add），这里包成 IPC 形状。
  const khyFileExts = ['.json', '.yaml', '.yml', '.toml']
  const khyFileAssocStatus = () => {
    const out = {}
    for (const ext of khyFileExts) {
      try {
        const r = execSync(`reg query "HKCU\\Software\\Classes\\${ext}" /ve`, { encoding: 'utf8', windowsHide: true })
        out[ext] = /KhyJsonFile/.test(r)
      } catch { out[ext] = false }
    }
    return { ok: true, status: { exts: khyFileExts, registered: Object.values(out).some(Boolean), defaultFor: out } }
  }
  const khyFileAssocRegister = () => {
    const exe = path.join(resolveKhyOsRoot(), 'desktop', 'dist', 'win-unpacked', 'KhyOS Desktop.exe')
    const ico = path.join(resolveKhyOsRoot(), 'core', 'works', 'brand', 'icon', 'khy-os.ico')
    for (const ext of khyFileExts) {
      try { execSync(`reg add "HKCU\\Software\\Classes\\${ext}\\OpenWithProgids" /v KhyJsonFile /t REG_NONE /d "" /f`, { windowsHide: true }) } catch {}
      try { execSync(`reg add "HKCU\\Software\\Classes\\${ext}\\DefaultIcon" /ve /d "${ico}" /f`, { windowsHide: true }) } catch {}
    }
    try { execSync(`reg add "HKCU\\Software\\Classes\\KhyJsonFile\\shell\\open\\command" /ve /d "\\"${exe}\\" \\"%1\\"" /f`, { windowsHide: true }) } catch {}
    try { execSync(`reg add "HKCU\\Software\\Classes\\KhyJsonFile\\DefaultIcon" /ve /d "${ico}" /f`, { windowsHide: true }) } catch {}
    return khyFileAssocStatus()
  }
  const khyFileAssocUnregister = () => {
    for (const ext of khyFileExts) {
      try { execSync(`reg delete "HKCU\\Software\\Classes\\${ext}\\OpenWithProgids" /v KhyJsonFile /f`, { windowsHide: true }) } catch {}
    }
    return khyFileAssocStatus()
  }
  ipcHandleOnce('khyFileAssoc:status', async () => khyFileAssocStatus())
  ipcHandleOnce('khyFileAssoc:register', async () => khyFileAssocRegister())
  ipcHandleOnce('khyFileAssoc:unregister', async () => khyFileAssocUnregister())

  // ── amoo 桥接（桌面端主入口：SidePane 的 amoo 标签）──
  // 与 remote 同一注册点。状态/发送/回执全部在主进程完成：渲染层拿不到 token，
  // 也不自己 fetch（bridge 会 403 任何带 Origin 的请求）。
  // 注意：桌面端退出不 stop daemon —— daemon 是 detached 的，CLI 与桌面端共用。
  // 从 out/main 上溯到仓库根找桥源码；打包后找不到时 cliFound=false，UI 给提示。
  amoonHub = createAmoonHub({
    bridgeRoot: resolveBridgeRoot(process.env, __dirname),
    logger: laneLog,
  })
  const amoonSafe = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await fn()
    } catch (err) {
      const message = String((err as Error)?.message || err)
      console.log('[amoon] 未处理错误:', message)
      return { ok: false, error: { code: 'internal_error', message } }
    }
  }
  ipcHandleOnce('amoon:status', () => amoonSafe(() => amoonHub!.status()))
  ipcHandleOnce('amoon:send', (_e, input?: { text?: unknown; openChat?: unknown }) =>
    amoonSafe(() => amoonHub!.send({ text: String(input?.text ?? ''), openChat: input?.openChat === true })),
  )
  ipcHandleOnce('amoon:inbox', (_e, limit?: unknown) =>
    amoonSafe(() => amoonHub!.inbox(typeof limit === 'number' ? limit : 20)),
  )
  ipcHandleOnce('amoon:start', () => amoonSafe(() => amoonHub!.start()))
  ipcHandleOnce('amoon:stop', () => amoonSafe(() => amoonHub!.stop()))

  // ── Amoo 秘书（桌面端问 Amoo 一句 + 中止 + 共享记忆 + 循环状态）─────────
  // 六个渲染层通道、pending 表与无主事件广播整体在 ./amooSecretaryBridge（错误形状的
  // 归一也在那里：normalizeAmooReply 只在 pending 认领这一处包）；这里只留一次安装，
  // host fork 句柄每次调用现取——这些通道在 startHostProcess 之前就已注册。
  installAmooSecretaryBridge(ipcMain, () => hostProcess)
  installAgentbusLane(ipcMain, settings.agentbusSerial)

  // ── 工作空间选择（[DESIGN-ARCH-125] P-01/P-02）──
  // 读：当前根 + 最近打开候选集 + 项目登记。当前值一律经 getWorkspaceRoot() 的唯一真源
  // 给出；desktopRecentWorkspaces 只回答「可切到哪几个」，不参与「当前是谁」。
  // projects（[DESIGN-ARCH-177]）是**扩展既有返回值**而非新增通道 —— 另开
  // workspace:projects 就是第二个真源，正是 settingsStore 注释反复警告的那件事。
  ipcHandleOnce('workspace:list', async () => {
    const settings = await getSettingsStore()
    return {
      ok: true,
      current: await getWorkspaceRoot(),
      recents: await readRecentWorkspaces(),
      projects: Array.isArray(settings.desktopProjects) ? settings.desktopProjects : [],
      // 系统临时目录根：侧栏判定层据此把 Temp 下的会话归入「未归属」。
      // 这是**环境事实**（不是按目录名猜形状），所以不违反 177 §3.2 的反模式。
      // 主进程唯一一处知道 os.tmpdir()，渲染层不自己拼路径。
      tempRoots: [os.tmpdir()],
    }
  })
  // 切：带 target 就切到它（选择器点「最近打开」），不带就弹系统目录框
  // （「打开其他文件夹…」）。取消不算失败，用 canceled 区分，调用方不报错。
  ipcHandleOnce('workspace:open', async (e, target?: string) => {
    if (!isMainWindowSender(e)) return { ok: false, canceled: true, error: '拒绝：该通道仅限主窗口调用' }
    const requested = typeof target === 'string' ? target.trim() : ''
    let chosen = requested
    if (chosen) {
      // 只允许切到已经是可信根（当前/最近/项目/对话框选择）的目录。否则一个
      // 渲染层可控的路径就能把自己写进 MRU，从而被 trustedWorkspaceRoots 认可，
      // 绕过 readTree/写通道的白名单（XSS → 任意文件写）。
      const resolvedRequested = path.resolve(chosen)
      const trusted = await trustedWorkspaceRoots()
      let realRequested = resolvedRequested
      try {
        realRequested = await fs.promises.realpath(resolvedRequested)
      } catch {
        /* 不存在下面 switchWorkspace 会如实报错 */
      }
      const ok =
        [...trusted].some((t) => isPathInside(resolvedRequested, t)) ||
        (await isInsideTrustedRoots(realRequested, trusted))
      if (!ok) {
        return {
          ok: false,
          canceled: false,
          error: `拒绝切换到 ${resolvedRequested}：它不在当前工作区/最近列表/项目登记内。请用「打开其他文件夹…」经系统对话框选择`,
        }
      }
    }
    if (!chosen) {
      const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true }
      chosen = result.filePaths[0]
      dialogPickedRoots.add(path.resolve(chosen))
    }
    return switchWorkspace(chosen)
  })

  // 设置读写（持久化到 baseHome/settings.json）
  ipcHandleOnce('settings:get', async () => {
    return getSettingsStore()
  })
  ipcHandleOnce('settings:set', async (_e, key: string, value: unknown) => {
    if (key === 'openAtLogin') {
      if (!isLoginItemSupported()) {
        throw new Error('登录启动目前仅支持 Windows')
      }
      if (typeof value !== 'boolean') throw new Error('登录启动设置必须为布尔值')
      await applyLoginAtLoginSetting(
        { setOpenAtLogin: (v) => app.setLoginItemSettings({ openAtLogin: v }) },
        value,
        async () => (await getFreshSetting(key)) === true,
        (v) => setSetting(key, v)
      )
      return true
    }
    // 该键只能经用量页的预览-应用事务修改：通用写入会绕过预览、比较交换与撤销，
    // 让「改了但没确认」的阈值静默落盘。拒绝时抛错，调用方的 catch 会把原因显示给用户。
    if (key === 'usageMonthlyTokenLimit') {
      throw new Error('月 token 阈值不能在通用设置中直接写入：请在用量页先预览再应用（usageThreshold:preview/apply/undo）')
    }
    await setSetting(key, value)
    if (typeof key === 'string' && CUA_GATE_KEYS.includes(key)) {
      await applyDesktopGateFromSettings()
    }
    // 桌宠停在哪由这两个键决定：设置页/托盘改完立刻生效，不必等重启。
    if (key === PET_MODE_SETTING || key === PET_ENABLED_SETTING) {
      await applyPetWindowFromSettings()
    }
    return true
  })
  ipcHandleOnce('usageThreshold:preview', (_e, next: unknown) => usageThresholdTransactions.preview(next))
  ipcHandleOnce('usageThreshold:apply', (_e, id: unknown) => usageThresholdTransactions.apply(id))
  ipcHandleOnce('usageThreshold:undo', (_e, id: unknown) => usageThresholdTransactions.undo(id))

  // 数据存储路径变更：复制现有数据到 <newPath>/.khy，然后写指针。
  // 迁移采用「复制而非移动」——base home 的 settings.json（存指针的文件）
  // 不迁移，旧数据保留，用户可手动清理（可逆、零数据丢失）。
  ipcHandleOnce('settings:setDataPath', async (_e, newPath: string) => {
    if (typeof newPath !== 'string' || !newPath.trim()) {
      return { ok: false, error: '路径为空：请选择或输入有效的数据存储路径' }
    }
    const target = path.resolve(newPath.trim())
    const baseSettings = baseHomeFile('settings.json')
    const currentHome = getDataHome()
    const newHome = path.join(target, '.khy')
    if (newHome === currentHome) {
      return { ok: true, moved: false, home: newHome }
    }
    try {
      const fs = await import('node:fs')
      // fs.cp recursive copy of the current data home (skips settings.json
      // via filter — the pointer file stays in the base home)
      await fs.promises.cp(currentHome, newHome, {
        recursive: true,
        force: true,
        filter: (src) => path.resolve(src) !== path.resolve(baseSettings),
      })
      await setSetting('dataPath', target)
      // Switch the running process to the new home immediately
      _resetDataHomeCache()
      return { ok: true, moved: true, home: newHome }
    } catch (err) {
      return {
        ok: false,
        error: `数据迁移失败：${err instanceof Error ? err.message : String(err)}，已保留原路径，请检查目标磁盘可写后重试`,
      }
    }
  })

  // 主题（持久化到 settings.json 的 theme 字段）
  ipcHandleOnce('theme:get', async () => {
    return getTheme()
  })
  ipcHandleOnce('theme:set', async (_e, mode: string) => {
    await setTheme(mode)
    // 通知所有渲染窗口更新主题 class
    for (const win of appWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send('theme:changed', mode)
      }
    }
    return true
  })

  // 界面缩放：clamped 0.5–2.0, applied to the sender window only (ZCode
  // account-menu 界面缩放 submenu: 放大/缩小/实际大小). Returns the applied
  // factor so callers can update any local UI state.
  ipcHandleOnce('zoom:set', async (e, factor: number) => {
    const clamped = Math.min(2, Math.max(0.5, Number(factor)))
    const wc = e.sender
    if (!Number.isFinite(clamped)) {
      throw new Error('缩放值无效：请传入 0.5–2.0 之间的数字')
    }
    wc.setZoomFactor(clamped)
    return clamped
  })

  // 文件系统
  ipcHandleOnce('fs:openDirectory', async () => {
    const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      if (result.canceled || !result.filePaths[0]) return null
      // 用户亲手选的目录是可信根：登记后文件树/编辑器/打开目录可用它
      dialogPickedRoots.add(path.resolve(result.filePaths[0]))
      return result.filePaths[0]
  })
  // 附件/图片选择（Composer 添加上下文 → 添加附件 / 上传图片）。filters 由
  // 调用方给出（按格式桶分组），multiSelections 允许一次多个 —— 返回值是真实
  // 路径 + 字节数，取消返回空数组（不再自造 file_N.tsx 假名）。
  // 大小一并带回来是因为附件列表要显示它；在 main 侧 stat 比让渲染层再开一条
  // 通道省一次 IPC 往返，渲染层也不必碰文件系统。stat 失败按 0 处理（文件可能
  // 在选中后立刻被移走，不该因此让整个选择失败）。
  ipcHandleOnce('fs:selectFiles', async (_e, filters?: { name: string; extensions: string[] }[]) => {
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: Array.isArray(filters) && filters.length > 0 ? filters : undefined,
    })
    if (result.canceled) return []
    for (const p of result.filePaths) {
      try {
        dialogPickedFiles.add(path.resolve(p))
      } catch {
        /* ignore */
      }
    }
    return Promise.all(
      result.filePaths.map(async (filePath) => {
        let size = 0
        try {
          size = (await fs.promises.stat(filePath)).size
        } catch {
          size = 0
        }
        return { path: filePath, size }
      })
    )
  })
  // 附件图片放大预览（AttachmentList 的灯箱）。不能复用 fs:readFile —— 那条通道
  // 是 utf-8，二进制图片会被解码破坏；也不注册 file:// 协议，dev 下渲染层是
  // http://localhost，file:// 会被当成跨源。这里按扩展名定 MIME、整体编码成
  // data URL，20MB 上限防止一张大图把渲染进程的内存打满。
  ipcHandleOnce('fs:readImageDataUrl', async (e, filePath: string) => {
    const IMAGE_PREVIEW_LIMIT = 20 * 1024 * 1024
    const MIME_BY_EXT: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      bmp: 'image/bmp',
      svg: 'image/svg+xml',
      ico: 'image/x-icon',
      avif: 'image/avif',
      heic: 'image/heic',
    }
    try {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { ok: false, error: '缺少文件路径' }
      }
      const ext = path.extname(filePath).slice(1).toLowerCase()
      const mime = MIME_BY_EXT[ext]
      if (!mime) {
        return { ok: false, error: `不是可预览的图片格式（.${ext || '无扩展名'}）：请用系统看图工具打开 ${filePath}` }
      }
      // 允许的范围：可信工作区内 / 本会话对话框选过的文件 / 剪贴板临时目录。
      // 否则它是「任意路径的图片读取」通道（扩展名白名单阻止不了指向任意 .png）。
      if (!isMainWindowSender(e)) {
        return { ok: false, error: '拒绝：该通道仅限主窗口调用' }
      }
      const resolvedImage = path.resolve(filePath)
      let realImage = resolvedImage
      try {
        realImage = await fs.promises.realpath(resolvedImage)
      } catch {
        /* stat 在下面会如实报错 */
      }
      const imageRoots = await trustedWorkspaceRoots()
      // 本应用自己的临时目录（粘贴 spool / GPU 缓存）也放行：历史会话里恢复的
      // 粘贴图片仍要能开灯箱。文件名会经下面 20MB/图片扩展名两道闸。
      const appTempRoot = path.dirname(clipboardSpoolDir())
      const imageAllowed =
        dialogPickedFiles.has(resolvedImage) ||
        isPathInside(resolvedImage, appTempRoot) ||
        (await isInsideTrustedRoots(realImage, imageRoots))
      if (!imageAllowed) {
        return { ok: false, error: `拒绝预览 ${filePath}：不在工作区内（请通过文件选择框或工作区文件打开）` }
      }
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) {
        return { ok: false, error: `${filePath} 不是文件，无法预览` }
      }
      if (stat.size > IMAGE_PREVIEW_LIMIT) {
        return {
          ok: false,
          error: `图片 ${(stat.size / (1024 * 1024)).toFixed(1)} MB，超过 20 MB 预览上限：请用系统看图工具打开 ${filePath}`,
        }
      }
      const buf = await fs.promises.readFile(filePath)
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
    } catch (err) {
      return { ok: false, error: `读取图片 ${filePath} 失败：${String(err)}，请确认文件仍存在` }
    }
  })
  // ── 粘贴附件落盘（Composer 的 Ctrl+V）────────────────────────────────
  // 渲染层把剪贴板里的文件/图片读成 base64 送过来，这里落盘成临时文件并返回
  // 真实路径 —— 附件要的是路径（后续由后端按路径读），不是 dataURL。
  // 落点：系统临时目录下的 KhyOS-Desktop/clipboard（与 GPUCache 同族目录，
  // 见文件头「缓存目录」注释：放系统临时目录，避免锁与权限问题）。
  // 文件名做净化（只保留 [A-Za-z0-9._-]），防路径穿越。
  // 32MB 上限：渲染层已把图片压到 1568 长边，走到这里还超限的多半是误粘贴的
  // 大文件；先在 base64 长度上拦（约 4/3 膨胀），避免先解码出一份大 Buffer。
  ipcHandleOnce('fs:saveClipboardFile', async (_e, fileName: string, base64: string) => {
    const CLIPBOARD_MAX_BYTES = 32 * 1024 * 1024
    try {
      if (typeof fileName !== 'string' || !fileName.trim()) {
        return { ok: false, error: '缺少文件名' }
      }
      if (typeof base64 !== 'string' || !base64.length) {
        return { ok: false, error: '内容为空' }
      }
      if (base64.length > Math.ceil((CLIPBOARD_MAX_BYTES * 4) / 3) + 4) {
        return {
          ok: false,
          error: `粘贴内容超过 32 MB 上限：请改用「添加上下文 → 添加附件」按文件选择`,
        }
      }
      const dir = clipboardSpoolDir()
      await fs.promises.mkdir(dir, { recursive: true })
      const safe = path.basename(fileName).replace(/[^\w.\-]+/g, '_').slice(0, 80) || 'pasted'
      const target = path.join(dir, `${Date.now()}-${safe}`)
      const bytes = Buffer.from(base64, 'base64')
      if (bytes.length > CLIPBOARD_MAX_BYTES) {
        return {
          ok: false,
          error: `粘贴内容 ${(bytes.length / (1024 * 1024)).toFixed(1)} MB，超过 32 MB 上限：请改用「添加上下文 → 添加附件」按文件选择`,
        }
      }
      await fs.promises.writeFile(target, bytes)
      // 粘贴是用户动作，产出的临时文件登记进本次会话可信集，供图片灯箱预览。
      dialogPickedFiles.add(path.resolve(target))
      // size 直接取写入的字节数，不用再 stat 一次。
      return { ok: true, path: target, size: bytes.length }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  // ── 代码查看（codeViewer.* 文案）— 只读预览通道，四态契约 ──
  // ok（文本内容）/ tooLarge（>256KB 预览上限）/ binary（NUL 字节检测）/
  // missing / empty。只读短 I/O，无长任务截止，Rule 3 无涉。
  ipcHandleOnce('codeViewer:read', async (e, filePath: string) => {
    const PREVIEW_LIMIT = 256 * 1024
    try {
      if (!isMainWindowSender(e)) {
        return { ok: false, state: 'missing' as const }
      }
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { ok: false, state: 'missing' as const }
      }
      const stat = await fs.promises.stat(filePath)
      if (!stat.isFile()) {
        return { ok: false, state: 'missing' as const }
      }
      // 只读预览同样限制在可信工作区内：否则它是工作区外任意文本的读取通道，
      // 与写通道共用同一份根白名单（含 realpath 校验）。
      // 属性用 'outsideWorkspace' 会落到渲染层未登记的态，故复用 missing 态。
      let realFile = path.resolve(filePath)
      try {
        realFile = await fs.promises.realpath(filePath)
      } catch {
        /* 不存在时按 lexical 处理，stat 已保证存在 */
      }
      const roots = await trustedWorkspaceRoots()
      if (!(await isInsideTrustedRoots(realFile, roots))) {
        return { ok: false, state: 'missing' as const, error: `拒绝读取 ${filePath}：不在已登记工作区内` }
      }
      if (stat.size > PREVIEW_LIMIT) {
        return { ok: false, state: 'tooLarge' as const, size: stat.size }
      }
      const buf = await fs.promises.readFile(filePath)
      if (buf.length === 0) {
        return { ok: false, state: 'empty' as const }
      }
      // Binary heuristic: a NUL byte in the first 8KB means not previewable text
      const probe = buf.subarray(0, Math.min(buf.length, 8192))
      if (probe.includes(0)) {
        return { ok: false, state: 'binary' as const }
      }
      return { ok: true, state: 'ok' as const, content: buf.toString('utf-8'), size: buf.length, mtimeMs: Math.round(stat.mtimeMs) }
    } catch {
      return { ok: false, state: 'missing' as const }
    }
  })

  // ── 内置代码编辑器写通道（viewer 编辑态 Ctrl+S）────────────────────
  // 与 fs:writeFile（渲染层任意路径直写的孤儿 stub，usage:exportCsv 注释
  // 点名的反面先例）划清界限，三重约束：
  //   1. 目标必须是**已存在**的常规文件（v1 只改不建）；
  //   2. 路径必须落在已登记工作区根（当前/MRU/项目）或本会话用文件树合法
  //      展开过的目录内 —— 消息引用一个仓外路径就能盲写是不被允许的；
  //   3. 渲染层带打开时的 mtime 作基线，磁盘上已被外部改动就拒写（conflict），
  //      由用户明示覆盖还是重载，不静默丢对方的改动。
  // 写入走 tmp + rename 原子替换（同 settingsStore.setSetting 模式），半截
  // 文件不会留在原路径上。
  ipcHandleOnce('codeEditor:write', async (e, filePath: string, content: string, baseMtimeMs?: number) => {
    try {
      if (!isMainWindowSender(e)) {
        return { ok: false, state: 'error' as const, error: '拒绝：该通道仅限主窗口调用' }
      }
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { ok: false, state: 'missing' as const, error: '文件路径为空：请先打开一个文件再保存' }
      }
      if (typeof content !== 'string') {
        return { ok: false, state: 'error' as const, error: '保存内容不是文本：已拒绝写入' }
      }
      const resolved = path.resolve(filePath.trim())
      const roots = await editorWritableRoots()
      const inside = [...roots].some((root) => resolved === root || resolved.startsWith(root + path.sep))
      if (!inside) {
        return {
          ok: false,
          state: 'outsideWorkspace' as const,
          error: `拒绝写入 ${resolved}：该文件不在已登记的工作区或本会话打开过的文件树内，请先用「打开工作区」登记它的目录`,
        }
      }
      // 词法前缀能被工作区里的 junction/symlink 骗过：再用真实路径做一次包含检查。
      // 目标是已存在的文件（下面 stat 会验），realpath 可用。
      let realTarget = resolved
      try {
        realTarget = await fs.promises.realpath(resolved)
      } catch {
        /* stat 失败会在下面如实报 missing */
      }
      if (!(await isInsideTrustedRoots(realTarget, roots))) {
        return {
          ok: false,
          state: 'outsideWorkspace' as const,
          error: `拒绝写入 ${resolved}：其真实路径（${realTarget}）不在任何已登记工作区内，疑似符号链接/联接点指向外部`,
        }
      }
      const stat = await fs.promises.stat(resolved)
      if (!stat.isFile()) {
        return { ok: false, state: 'missing' as const, error: `目标不是已存在的文件：${resolved}` }
      }
      if (typeof baseMtimeMs === 'number' && Number.isFinite(baseMtimeMs) && Math.round(stat.mtimeMs) !== Math.round(baseMtimeMs)) {
        return {
          ok: false,
          state: 'conflict' as const,
          diskMtimeMs: Math.round(stat.mtimeMs),
          error: `文件已在磁盘上被修改（打开后磁盘又变了）：直接覆盖会丢掉对方的改动，请选择「覆盖写入」或「重新加载」`,
        }
      }
      const tmp = `${resolved}.khyos-editor-tmp`
      await fs.promises.writeFile(tmp, content, 'utf-8')
      await fs.promises.rename(tmp, resolved)
      const after = await fs.promises.stat(resolved)
      return { ok: true, mtimeMs: Math.round(after.mtimeMs) }
    } catch (err) {
      return { ok: false, state: 'error' as const, error: `保存失败：${String((err as Error)?.message || err)}，请检查文件是否被其他程序占用` }
    }
  })

  // ── 打开文件（sidePane.openFile）：workspace 文件索引，仅返回文本类文件 ──
  // 深度/数量有界（Rule 3 精神：单次遍历，无长任务）；忽略 node_modules 等噪声目录。
  ipcHandleOnce('workspace:listFiles', async (_e, query: string) => {
    const root = await getWorkspaceRoot()
    // 忽略目录 / 文本扩展名 / 索引上限已收敛到 ./editor/workspaceRules：
    // 文件树、文件索引、全局搜索必须看到同一批文件，否则会出现
    // 「树里没有、搜索能搜到」的口径分裂。
    const results: { path: string; name: string }[] = []
    const q = (query || '').trim().toLowerCase()
    try {
      const walk = (dir: string, depth: number) => {
        if (results.length >= MAX_INDEX_FILES || depth > MAX_INDEX_DEPTH) return
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
          return // unreadable subdir: skip, don't fail the whole index
        }
        for (const ent of entries) {
          if (results.length >= MAX_INDEX_FILES) return
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) {
            if (!SKIP_DIRS.has(ent.name.toLowerCase()) && !ent.name.startsWith('.')) {
              walk(full, depth + 1)
            }
          } else if (ent.isFile()) {
            const ext = path.extname(ent.name).toLowerCase()
            if (!TEXT_EXTS.has(ext)) continue
            if (q && !full.toLowerCase().includes(q)) continue
            results.push({ path: full, name: ent.name })
          }
        }
      }
      walk(root, 0)
      return { ok: true, root, files: results }
    } catch (err) {
      return { ok: false, error: `工作区文件索引失败：${err instanceof Error ? err.message : String(err)}，请检查工作区目录权限` }
    }
  })

  // ── 工作区文件树（侧栏 fileTree 视图，workspaceFileTree.* 文案）：单目录懒加载 ──
  // 每次只读一层（readdir withFileTypes），展开目录时再拉取子层，避免一次性
  // 深遍历大工作区（Rule 3 精神：按需短 I/O，无长任务）。隐藏项与噪声目录
  // （node_modules/.git 等，与 workspace:listFiles 的 SKIP_DIRS 一致）默认折叠
  // 为 "pruned" 条目并计入，由渲染层按需懒加载展开。query 提供子串过滤。
  ipcHandleOnce('workspace:readTree', async (e, dirPath: string, query: string) => {
    if (!isMainWindowSender(e)) {
      return { ok: false, error: '拒绝：该通道仅限主窗口调用' }
    }
    const root = (typeof dirPath === 'string' && dirPath.trim()) ? path.resolve(dirPath.trim()) : await getWorkspaceRoot()
    // SECURITY: readTree 的入参来自渲染层，不能凭它自己「自注册」成可写根。
    // 只有落在可信根（工作区/MRU/项目/本会话对话框选择）内的目录才登记。
    let rootReal = root
    try {
      rootReal = await fs.promises.realpath(root)
    } catch {
      /* 目录不存在时退回词法路径，下面 readdir 会如实报错 */
    }
    const trusted = await trustedWorkspaceRoots()
    const allowed = [...trusted].some((t) => isPathInside(root, t)) ||
      (await isInsideTrustedRoots(rootReal, trusted))
    if (!allowed) {
      return {
        ok: false,
        error: `拒绝读取 ${root}：该目录不在已登记的工作区内。请先用「打开工作区」或系统对话框选择它`,
      }
    }
    // 登记合法展开过的根：编辑器写通道的白名单据此纳入会话级工作区
    browsedTreeRoots.add(root)
    const q = (query || '').trim().toLowerCase()
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true })
      const items = entries
        .map((ent) => ({
          name: ent.name,
          path: path.join(root, ent.name),
          kind: ent.isDirectory() ? 'directory' as const
            : ent.isFile() ? 'file' as const
            : 'other' as const,
        }))
        // .name files/dirs (dotfiles) stay visible like any IDE tree; only
        // dependency-cache and build-output dirs are pruned as noise.
        .filter((it) => it.kind !== 'other')
        .filter((it) => !(it.kind === 'directory' && SKIP_DIRS.has(it.name.toLowerCase())))
        .filter((it) => !q || it.name.toLowerCase().includes(q))
        // Directories first, then files; each bucket alphabetical (case-insensitive)
        .sort((a, b) =>
          a.kind === b.kind
            ? a.name.toLowerCase().localeCompare(b.name.toLowerCase())
            : a.kind === 'directory' ? -1 : 1
        )
      return { ok: true, root, items }
    } catch (err) {
      return { ok: false, error: `读取目录失败：${err instanceof Error ? err.message : String(err)}，请检查目录权限后重试` }
    }
  })

  // AI 网关 — 转发给 host 进程，host 动态 require KhyOS 后端 AI 入口（CH-2）。
  // 工作区根在这里注入（单一真源 getWorkspaceRoot）：agent 的读写 / 命令都以它为
  // 执行根，不注入则 host 会拿 desktop 当根目录 —— 能跑通但改错地方。
  ipcHandleOnce('ai:send', async (e, payload: { prompt?: string; options?: Record<string, unknown> }) => {
    const prompt = payload?.prompt
    if (typeof prompt !== 'string' || !prompt.trim()) {
      return { ok: false, error: '请求缺少 prompt：请输入要发送的内容后重试' }
    }
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `ai_${Date.now()}_${++aiSeq}`
    const senderWin = BrowserWindow.fromWebContents(e.sender)
    if (!senderWin || senderWin.isDestroyed()) {
      return { ok: false, error: '发送窗口已关闭：请重试' }
    }
    // Register before the first await: workspace/settings resolution is async,
    // and a second send from the same window must see the in-flight owner.
    const started = aiRequests.begin({
      id,
      window: senderWin,
      timeoutMs: AI_REQUEST_TIMEOUT_MS,
      abort: abortHostAiRequest,
      timeoutResult: {
        ok: false,
        code: 'timeout',
        error: 'AI 请求超时：已请求中断，请稍后重试',
      },
      ...(ACTIVITY_TIMEOUT_ENABLED ? { absoluteMs: AI_REQUEST_ABSOLUTE_MS } : {}),
    })
    if (!started.ok) {
      return {
        ok: false,
        code: 'request_busy',
        error: '当前窗口已有请求正在处理：请等待当前请求结束后重试',
      }
    }
    try {
      const workspaceRoot = await getWorkspaceRoot()
      const settings = await getSettingsStore()
      const selectedProfileId = typeof settings.familyProfileId === 'string' ? settings.familyProfileId : ''
      const options: Record<string, unknown> = {
        ...(payload?.options || {}), cwd: workspaceRoot,
        ...(!payload?.options?.profileId && selectedProfileId ? { profileId: selectedProfileId } : {}),
      }
      // Timeout/close/host exit may have settled while the awaits above ran.
      if (!aiRequests.has(id)) return started.promise
      if (!hostProcess || !hostProcess.connected) {
        aiRequests.settle(id, {
          ok: false,
          code: 'host_exit',
          error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试`,
        })
        return started.promise
      }
      hostProcess.send({ type: 'ai.generate', id, prompt, options })
      // 起手到第一个真实流事件之间没有任何活动可观测 —— 看门狗从这一刻开始计
      // 「首 token 预算」。放在 send 之后：本地工作区/设置解析耗时不该算在
      // 上游头上（那段时间由墙钟 300s 兜）。
      // 钉选通道一并登记：userPinnedAdapter=true 时网关「绝不级联到其它通道」，
      // 通道一坏就只能干等——到点文案要把这条说给用户（见 stallErrorMessage）。
      aiStallWatchdog.arm(id, {
        pinnedAdapter:
          typeof options.preferredAdapter === 'string' && options.userPinnedAdapter === true
            ? options.preferredAdapter
            : undefined,
      })

    } catch (error) {
      aiRequests.settle(id, {
        ok: false,
        code: 'request_failed',
        error: `发送 AI 请求失败：${String((error as Error)?.message || error)}`,
      })
    }
    return started.promise
  })
  ipcHandleOnce('ai:stream', async (e, payload: unknown) => {
    console.log('[ai] stream (streaming flows through ai:send + ai:chunk)', payload)
    return { ok: true }
  })

  // 会话 — 读本地 .khy/sessions 真源（与 `khy` CLI 同源）。
  //
  // 三条纪律：
  //   · **快路径直读，不经过 host。** 会话列表是一次本地磁盘读，main 直接 require
  //     同一个 sessionPersistence.js（见 ./sessionCatalog）。host 是会被 Windows
  //     整段换出的子进程（2026-12-09 实测工作集 16KB / 页面文件 137MB），把它挡在
  //     首屏前面等于每次开窗都在赌它醒着。
  //   · **host 仍是兜底通路（CH-2）。** 直读抛错（模块加载不了 / 数据目录不可读）
  //     才转发 session.list，并且把直读的真实原因拼进失败文案。
  //   · **单次超时 + 单飞。** 重试真源只有渲染层一个（sessionListLoad.ts 的退避
  //     节奏）；main 以前超时后再串行跑一遍，把 IPC 的 settle 推到 2×超时，渲染层
  //     安全网必然先开火，它的重试又压在没结束的上一笔后面 —— 堆到永远加载不出来。
  ipcHandleOnce('session:list', async (e, limit?: number) => {
    const direct = listSessionsDirect(resolveKhyOsRoot(), limit)
    if (direct.ok) return direct

    if (!hostProcess || !hostProcess.connected) {
      return {
        ok: false,
        sessions: [],
        error: `${direct.error}；host 进程也未启动，请重启 ${APP_BRAND_NAME} Desktop 后重试`,
      }
    }
    const now = Date.now()
    if (sessionListInFlight && now - sessionListInFlight.startedAt < SESSION_LIST_TIMEOUT_MS * 2) {
      return sessionListInFlight.promise
    }
    const entry = {
      // 兜底也失败时把直读的真实原因一并给出：只说「host 无响应」会让人去重启，
      // 而真正的问题可能是数据目录不可读。
      promise: runSessionListOnce(limit).then((viaHost) =>
        viaHost.ok
          ? viaHost
          : {
              ...viaHost,
              error: `${String(viaHost.error || 'host 进程无响应')}（直读失败：${direct.error}）`,
            },
      ),
      startedAt: now,
    }
    sessionListInFlight = entry
    void entry.promise.finally(() => {
      // 身份比较：僵死槽被替换后，旧 promise 的 finally 不能把新槽清掉。
      if (sessionListInFlight === entry) sessionListInFlight = null
    })
    return entry.promise
  })

  // 统一会话管理：重命名 / 删除直接调 sessionPersistence（与 `khy session rename|delete`
  // 同源同实现），成功后广播变更；终端侧随后读盘即看到同一结果。
  ipcHandleOnce('session:rename', async (_e, sessionId: string, title: string) => {
    const res = renameSessionDirect(resolveKhyOsRoot(), sessionId, title)
    if (res.ok) {
      broadcastSessionsChanged({
        sessionIds: res.sessionId ? [res.sessionId] : [],
        kind: 'rename',
        title: res.title,
      })
    }
    return res
  })

  ipcHandleOnce('session:delete', async (_e, sessionId: string) => {
    const res = deleteSessionDirect(resolveKhyOsRoot(), sessionId)
    if (res.ok) {
      broadcastSessionsChanged({
        sessionIds: res.sessionId ? [res.sessionId] : [],
        kind: 'delete',
      })
    }
    return res
  })

  // ── 会话分组（[DESIGN-ARCH-183]）────────────────────────────────────
  // 分组的唯一所有者是后端 SQLite（sessionGroupService）；main 只做转发，
  // 不缓存第二份真源。超时比会话列表短：分组是纯本地 DB 操作，应当毫秒级返回。
  const askSessionGroup = async (
    payload: Record<string, unknown>,
    timeoutMs = SESSION_GROUP_TIMEOUT_MS,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `sess_group_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSessionGroup.delete(id)
        resolve({ ok: false, error: '会话分组读取超时：请查看导出日志排查 host 状态' })
      }, timeoutMs)
      pendingSessionGroup.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v as { ok: boolean; result?: unknown; error?: string }) },
      })
      hostProcess!.send({ type: 'sessionGroup.request', id, ...payload })
    })
  }

  ipcHandleOnce('sessionGroup:list', async (_e, limit?: number) =>
    askSessionGroup({ op: 'list', limit: typeof limit === 'number' ? limit : 50 }))
  ipcHandleOnce('sessionGroup:create', async (_e, title: string, color?: string) =>
    askSessionGroup({ op: 'create', title, color }))
  ipcHandleOnce('sessionGroup:update', async (_e, groupId: string, patch: { title?: string; color?: string }) =>
    askSessionGroup({ op: 'update', groupId, patch }))
  ipcHandleOnce('sessionGroup:delete', async (_e, groupId: string) =>
    askSessionGroup({ op: 'delete', groupId }))
  ipcHandleOnce('sessionGroup:move', async (_e, sessionId: string, groupId: string | null, projectKey?: string) =>
    askSessionGroup({ op: 'move', sessionId, groupId, projectKey }))
  ipcHandleOnce('sessionGroup:reorder', async (_e, order: string[]) =>
    askSessionGroup({ op: 'reorder', order }))
  ipcHandleOnce('sessionGroup:import', async (_e, groups: unknown[], assignments: Record<string, string>) =>
    askSessionGroup({ op: 'import', groups, assignments }))

  // 新建会话 — 同 session:list 链路：host 直调 sessionPersistence.persistSession
  // （CH-2），空消息 + cwd/projectDir 元数据落盘，返回新 sessionId。
  ipcHandleOnce('session:create', async (e, workspacePath?: string) => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `sess_create_${Date.now()}_${++aiSeq}`
    const cwd = typeof workspacePath === 'string' && workspacePath ? workspacePath : process.cwd()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSessionCreate.delete(id)
        resolve({ ok: false, error: '会话创建超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingSessionCreate.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'session.create', id, cwd })
    })
  })

  // 会话消息 — 点击侧栏任务 / 「重载会话」时加载该会话的真实消息流。
  // 同 session:list 链路：host 直调 sessionPersistence.restoreSession（CH-2），
  // 返回 { sessionId, title, model, messages[] }。没有这条通道时点会话只换高亮
  // 不换内容（复刻端侧栏「跳转」形同虚设）。
  // messages 元素形如 { role, content, timestamp, reasoning }：content 是拍平后的
  // 正文字符串，reasoning 是思维链全文字符串（host 侧独立字段，不并进 content）。
  // 这里 resolve 的是整个 host 消息对象，不做字段裁剪，renderer 原样收到。
  ipcHandleOnce('session:messages', async (e, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, messages: [], error: '会话 ID 为空：请先在左侧任务列表中选择一个会话' }
    }
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, messages: [], error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `sess_msgs_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSessionMessages.delete(id)
        resolve({ ok: false, messages: [], error: '会话内容读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingSessionMessages.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'session.messages', id, sessionId })
    })
  })

  // host 进程状态
  ipcHandleOnce('host:status', async () => {
    return { running: !!hostProcess, pid: hostProcess?.pid }
  })

  // ── API 测试记录（独立数据面，不碰普通聊天）────────────────────────────
  // 记录存储 / 清理在 main 直读后端（apiTests.ts）；真正发请求必须经 host 的
  // 既有 AI Gateway —— 这里只做一次转发，不新建任何请求系统。
  const runApiTestOnHost = (
    payload: { provider: string; model: string; testType: string; timeoutMs: number },
    timeoutMs: number,
  ): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }> => {
    if (!hostProcess || !hostProcess.connected) {
      return Promise.resolve({
        ok: false,
        error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试`,
      })
    }
    const id = `api_test_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingApiTest.delete(id)
        resolve({ ok: false, error: 'API 测试超时：host 未在预算内返回结果' })
      }, timeoutMs)
      pendingApiTest.set(id, {
        resolve: (v: unknown) => {
          clearTimeout(timer)
          resolve(v as { ok: boolean; result?: Record<string, unknown>; error?: string })
        },
      })
      hostProcess!.send({ type: 'apiTest.run', id, ...payload })
    })
  }

  const broadcastApiTestsChanged = (): void => {
    for (const w of appWindows()) {
      if (w.isDestroyed()) continue
      try {
        w.webContents.send('khy:api-tests-changed')
      } catch {
        /* 窗口正在关闭：事件丢失不影响真源 */
      }
    }
  }

  registerApiTestHandlers({
    repoRoot: resolveKhyOsRoot,
    runOnHost: runApiTestOnHost,
    getSettings: () => getSettingsStore(),
    setSetting: (key, value) => setSetting(key, value),
    broadcastChanged: broadcastApiTestsChanged,
  })
  // 自动清理：启动后一次 + 每 6 小时一次；关闭条件与保留档位读 settings。
  // 多窗口/多进程不重复执行由后端 store 的清理锁保证。
  startApiTestAutoCleanup({
    repoRoot: resolveKhyOsRoot,
    getSettings: () => getSettingsStore(),
    onCleaned: (deleted) => {
      console.log('[apiTest] 自动清理测试记录:', deleted, '条')
      broadcastApiTestsChanged()
    },
  })

  // 智能整理中心：本地规则扫描 + 归档/撤销。扫描纯本地、零 AI、零外部请求；
  // 自动扫描只产出建议（settings.organizerAutoScan = off/daily/weekly），
  // 绝不自动归档或删除。
  const broadcastOrganizer = (channel: string, payload: unknown): void => {
    for (const w of appWindows()) {
      if (w.isDestroyed()) continue
      try {
        w.webContents.send(channel, payload)
      } catch {
        /* 窗口正在关闭：事件丢失不影响真源 */
      }
    }
  }
  registerChatOrganizerHandlers({
    repoRoot: resolveKhyOsRoot,
    getSettings: () => getSettingsStore(),
    setSetting: (key, value) => setSetting(key, value),
    broadcast: broadcastOrganizer,
    broadcastChanged: () => broadcastApiTestsChanged(),
  })
  startChatOrganizerAutoScan({
    repoRoot: resolveKhyOsRoot,
    getSettings: () => getSettingsStore(),
    setSetting: (key, value) => setSetting(key, value),
    broadcast: broadcastOrganizer,
    broadcastChanged: () => broadcastApiTestsChanged(),
  })

  // Token 用量 — 转发给 host 进程，host 动态 require KhyOS 后端
  // tokenUsageService（CH-2），替代 UI 侧的自造假数据（ZC-ALIGN-001 P3-3）。
  ipcHandleOnce('token:usage', async (e) => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, usage: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `token_usage_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingTokenUsage.delete(id)
        resolve({ ok: false, usage: null, error: 'Token 用量读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingTokenUsage.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'token.usage', id })
    })
  })

  // 用量历史（近 N 日 + 按模型分桶）—转发给 host，host 读后端
  // tokenUsageService.getUsageHistory/getModelUsage/getCostCoverage/getUsageFileStamp（CH-2）。
  // 后端真源已兑现这四个导出；host 侧对后端新增导出一律有 typeof 兜底，
  // 所以本 handler 不做字段白名单（entry.resolve(m) 是整条原样透传）。
  ipcHandleOnce('usage:history', async (_e, days?: number) => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, history: null, models: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `usage_history_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingUsageHistory.delete(id)
        resolve({ ok: false, history: null, models: null, error: '用量历史读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingUsageHistory.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'usage.history', id, days: typeof days === 'number' && days > 0 ? Math.floor(days) : 30 })
    })
  })

  // 用量历史导出 CSV。CSV 字符串由渲染层拼（数据已在它内存里），本侧只负责落盘。
  //
  // **文件名完全由 main 自拼**（usage-YYYYMMDD-HHmm.csv），忽略渲染层传来的任何内容：
  // 渲染层能给的只是路径，而 dataHomeFile(name) 只是 path.join(getDataHome(), name)
  // —— '../../' 会原样出去。health:audit-export(dest) 更宽（path.resolve + mkdir -p
  // + writeFile 的任意路径写入，见 keyManager/audit.ts:55-64），那是反面先例：
  // 只抄「main 落盘」这个形状，不抄「渲染层给路径」。
  ipcHandleOnce('usage:exportCsv', async (_e, csv: string) => {
    if (typeof csv !== 'string' || !csv.trim()) {
      return { ok: false, error: '导出失败：CSV 内容为空，请先加载用量数据后重试' }
    }
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const fileName = `usage-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.csv`
    const dest = path.join(getDataHome(), fileName)
    try {
      await fs.promises.mkdir(getDataHome(), { recursive: true })
      await fs.promises.writeFile(dest, csv, 'utf-8')
      return { ok: true, fileName, path: dest }
    } catch (e) {
      return { ok: false, error: `导出失败（${e instanceof Error ? e.message : String(e)}）：请检查数据目录 ${getDataHome()} 是否可写` }
    }
  })

  // 运行中后台任务计数（P3-6①）— 转发给 host，host 统计在途 ai.generate
  // （含自动化运行，其 hostReqId 也落在 host 侧 activeGenerations 集合）。
  // Composer「打开运行中的后台任务」按钮数据源；count=0 时 UI 隐藏按钮，
  // 与 ZCode 实测空态行为一致（i18n chat.composer.backgroundWorks 模板）。
  ipcHandleOnce('background:status', async () => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, status: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `bg_status_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingBackgroundStatus.delete(id)
        resolve({ ok: false, status: null, error: '后台任务计数读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingBackgroundStatus.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'background.status', id })
    })
  })

  // 任务监控快照（窗口菜单 → 任务监控）：host 进程内登记 + 文件真源队列。
  ipcHandleOnce('taskMonitor:snapshot', async () => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, snapshot: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `task_monitor_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingTaskMonitor.delete(id)
        resolve({ ok: false, snapshot: null, error: '任务监控快照读取超时：请查看导出日志排查 host 状态' })
      }, 10000)
      pendingTaskMonitor.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'taskMonitor.snapshot', id })
    })
  })

  // 电脑控制安全闸生效状态 — 从 host 读回当前真实 env（设置页展示后端
  // 实际生效的 mode/预算/白名单，而非渲染进程自报的写入值）。
  ipcHandleOnce('desktopGate:get', async () => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, gate: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `desktop_gate_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingDesktopGate.delete(id)
        resolve({ ok: false, gate: null, error: '安全闸状态读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingDesktopGate.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'desktopGate.get', id })
    })
  })

  // 命令沙箱生效状态 — host 实读消费侧 toolSandbox.isOsSandboxEnabled()。刻意不读
  // 规划叶 resolveSandboxState：它在 win32+auto 一格与真正门控执行的判定相反（把
  // 「Job Object 后端存在」当成「生效」），回显用它就是说谎（RUNTIME-002 禁止的
  // 宣称与控制面偏差）。
  ipcHandleOnce('sandbox:state', async () => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, sandbox: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `sandbox_gate_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSandbox.delete(id)
        resolve({ ok: false, sandbox: null, error: '沙箱状态读取超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingSandbox.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'sandboxGate.get', id })
    })
  })

  // 命令沙箱写入 — 真源是 backend/.env（与 CLI /sandbox-toggle 同一文件，经
  // gatewayEnvFile 补写），写完再推 host 活进程 env：loadGatewayEnvFile 每轮 AI
  // 重读 .env 但不覆盖已有 env，host 若从带 KHY_OS_SANDBOX 的环境启动过，只写
  // 文件对活进程无效——这一推就是活进程覆盖（D-6 推荐项 a）。
  ipcHandleOnce('sandbox:set', async (_e, patch: { mode?: unknown; vmFallback?: unknown }) => {
    const mode = typeof patch?.mode === 'string' ? patch.mode.trim().toLowerCase() : ''
    if (mode && !['auto', 'on', 'off'].includes(mode)) {
      return { ok: false, error: '沙箱模式只支持 auto / on / off' }
    }
    const vmFallback = typeof patch?.vmFallback === 'boolean' ? patch.vmFallback : null
    try {
      const envFile = nodeRequire(
        path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gatewayEnvFile.js')
      )
      // auto = 删键回默认（default auto）；on/off 显式落值——「显式」本身就是
      // toolSandbox.js:277-279 要的操作者决定。
      if (mode === 'auto') envFile.unsetEnvKeys(['KHY_OS_SANDBOX'])
      else if (mode === 'on') envFile.writeEnvMap({ KHY_OS_SANDBOX: 'true' })
      else if (mode === 'off') envFile.writeEnvMap({ KHY_OS_SANDBOX: 'false' })
      if (vmFallback === true) envFile.writeEnvMap({ KHY_VM_FALLBACK: 'true' })
      else if (vmFallback === false) envFile.unsetEnvKeys(['KHY_VM_FALLBACK'])
    } catch (err) {
      return { ok: false, error: `写入 .env 失败：${String((err as Error)?.message || err)}` }
    }
    if (hostProcess && hostProcess.connected) {
      hostProcess.send({
        type: 'sandboxGate.set',
        id: `sandbox_gate_${Date.now()}_${++aiSeq}`,
        mode: mode || undefined,
        vmFallback,
      })
    }
    return { ok: true }
  })

  // ── 开发环境（khy devenv 同一条后端链）：六组经 host 桥（CH-2），lastScan 直读快照 ──
  // handle 字面量留在本文件（desktopUiContract D6 扫描面）；实现委派 askEnvHost / host。
  ipcHandleOnce('env:catalog', () =>
    askEnvHost({ type: 'env.catalog' }, ENV_CATALOG_TIMEOUT_MS, '开发环境目录读取超时：请重试'))
  ipcHandleOnce('env:scan', () =>
    askEnvHost({ type: 'env.scan' }, ENV_SCAN_TIMEOUT_MS, '环境盘点等待超时：host 侧盘点可能仍在进行，请稍后重新打开本页查看结果'))
  ipcHandleOnce('env:install', (_e, input?: { depId?: unknown; version?: unknown }) => {
    const depId = typeof input?.depId === 'string' ? input.depId.trim() : ''
    if (!depId) {
      return Promise.resolve({ ok: false, error: '缺少 depId：请指定要安装的工具链后重试' })
    }
    const version = typeof input?.version === 'string' && input.version.trim() ? input.version.trim() : undefined
    return askEnvHost(
      { type: 'env.install', depId, version },
      ENV_LONG_TIMEOUT_MS,
      `安装 ${depId} 等待超时：host 侧安装可能仍在进行，请稍后重新盘点查看结果`,
    )
  })
  ipcHandleOnce('env:importPreview', (_e, manifestJson?: unknown) => {
    if (typeof manifestJson !== 'string' || !manifestJson.trim()) {
      return Promise.resolve({ ok: false, error: '清单内容为空：请先选择导出的环境清单 JSON 文件' })
    }
    return askEnvHost({ type: 'env.importPreview', manifestJson }, ENV_CATALOG_TIMEOUT_MS, '导入预览超时：请重试')
  })
  ipcHandleOnce('env:importApply', (_e, manifestJson?: unknown) => {
    if (typeof manifestJson !== 'string' || !manifestJson.trim()) {
      return Promise.resolve({ ok: false, error: '清单内容为空：请先选择导出的环境清单 JSON 文件' })
    }
    return askEnvHost({ type: 'env.importApply', manifestJson }, ENV_LONG_TIMEOUT_MS, '导入安装等待超时：host 侧任务可能仍在进行，请稍后重新盘点查看结果')
  })
  // 导出：manifest 由 host 生成（单一真源），main 只负责弹保存框 + 落盘。
  // 渲染层不传路径（usage:exportCsv 的安全形状：路径注入防线留在 main）。
  ipcHandleOnce('env:export', async (e) => {
    const gen = await askEnvHost({ type: 'env.export' }, ENV_SCAN_TIMEOUT_MS, '环境清单生成超时：请重试')
    if (!gen?.ok || typeof gen.manifestJson !== 'string') {
      return { ok: false, error: gen?.error || '环境清单生成失败：请先盘点后重试' }
    }
    const senderWin = BrowserWindow.fromWebContents(e.sender) || win
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const fileName = `khy-dev-env-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.json`
    const result = await dialog.showSaveDialog(senderWin, {
      defaultPath: fileName,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (result.canceled || !result.filePath) return { ok: false, canceled: true }
    try {
      await fs.promises.writeFile(result.filePath, gen.manifestJson, 'utf-8')
      return { ok: true, fileName: path.basename(result.filePath), path: result.filePath }
    } catch (err) {
      return { ok: false, error: `导出失败（${err instanceof Error ? err.message : String(err)}）：请检查所选目录是否可写` }
    }
  })
  // 上次盘点快照：main 直读数据家文件（可再生缓存），不经 host —— 丢了就重扫，
  // 不值得为它排 host 的队。落点 T1-domains/tools/env/scan-latest.json 与后端
  // dataHome 的 devEnv 逻辑名同径。
  ipcHandleOnce('env:lastScan', async () => {
    const file = dataHomeFile(path.join('T1-domains', 'tools', 'env', 'scan-latest.json'))
    try {
      const raw = await fs.promises.readFile(file, 'utf-8')
      return { ok: true, snapshot: JSON.parse(raw), path: file }
    } catch {
      return { ok: false, missing: true, error: '尚未盘点：请先运行扫描' }
    }
  })

  // 上下文窗口估算 — 转发给 host，host 用后端 tokenUsageService.estimateTokens
  // （与 /cost 同源启发式）估算当前会话 token 数 + 上下文窗口上限（ZC-ALIGN-001 P3-5/P3-6）。
  ipcHandleOnce('context:size', async (_e, text?: string, model?: string) => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, estimate: null, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `ctx_size_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingContextSize.delete(id)
        resolve({ ok: false, estimate: null, error: '上下文估算超时：请查看导出日志排查 host 状态' })
      }, 15000)
      pendingContextSize.set(id, {
        resolve: (v: unknown) => { clearTimeout(timer); resolve(v) },
      })
      hostProcess!.send({ type: 'context.size', id, text: typeof text === 'string' ? text : '', model: typeof model === 'string' ? model : '' })
    })
  })

  // 模型/provider 列表 — 转发给 host，host 用后端 providerPresets.getProviderPresets()
  // （模型选择器真源，CH-2，ZC-ALIGN-001 P3-7）。
  //
  // 2026-12-10（P1）：成功结果落盘一份（上次好表），渲染层启动时先用它水合首屏
  // （`models:cached`，见 useModelCatalog 的 stale-while-revalidate），再等本次
  // 采集替换。写盘失败不影响回包——缓存是加速件，不是真源。
  ipcHandleOnce('models:list', async () => {
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, models: [], error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    const id = `models_list_${Date.now()}_${++aiSeq}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingModelList.delete(id)
        resolve({ ok: false, models: [], error: '模型列表读取超时：请查看导出日志排查 host 状态' })
      }, MODELS_LIST_TIMEOUT_MS)
      pendingModelList.set(id, {
        resolve: (v: unknown) => {
          clearTimeout(timer)
          void rememberModelCatalog(v)
          resolve(v)
        },
      })
      hostProcess!.send({ type: 'models.list', id })
    })
  })

  // 上次成功采集的模型表（首屏水合用，见 models:list 注释）。没有/读不出就回
  // ok:false，渲染层照常走真采集，不把「没有缓存」当失败。
  ipcHandleOnce('models:cached', async () => {
    try {
      const raw = await fs.promises.readFile(modelCatalogCacheFile(), 'utf-8')
      const parsed = JSON.parse(raw) as { at?: number; models?: unknown[]; diagnostics?: unknown }
      if (!Array.isArray(parsed.models)) return { ok: false }
      return { ok: true, models: parsed.models, diagnostics: parsed.diagnostics ?? null, at: Number(parsed.at) || 0 }
    } catch {
      return { ok: false }
    }
  })

  // 缓存失效：改 key / 切通道 / 用户刷新后，host 的 TTL 缓存也必须有同一个口径，
  // 否则「刚配好的 key 90s 内看不到」——那是比慢更难解释的错。
  ipcHandleOnce('models:invalidate', async (_e, reason?: string) => {
    try {
      if (hostProcess && hostProcess.connected) {
        hostProcess.send({ type: 'models.invalidate', reason: typeof reason === 'string' ? reason : 'renderer' })
      }
    } catch {
      /* host 不在时无需转发：它的缓存随进程一起消失 */
    }
    return { ok: true }
  })

  // ── 自动化（定时任务）— store 落盘 + 调度 tick + 经 host ai.generate 执行 ──
  ipcHandleOnce('automation:list', async () => {
    return { ok: true, automations: await getAutomations() }
  })
  ipcHandleOnce('automation:create', (_e, input: Parameters<typeof createAutomation>[0]) => createAutomation(input || {}))
  ipcHandleOnce('automation:update', (_e, id: string, patch: Parameters<typeof updateAutomation>[1]) =>
    updateAutomation(id, patch || {})
  )
  ipcHandleOnce('automation:delete', (_e, id: string) => deleteAutomation(id))
  ipcHandleOnce('automation:runNow', (_e, id: string) => fireAutomation(id, 'manual'))

  // ── 插件设置页 — pluginStore 落盘（registry + 启用态 + 卸载 + 检查更新）──
  ipcHandleOnce('plugin:list', async () => {
    return { ok: true, plugins: await getPlugins() }
  })
  ipcHandleOnce('plugin:install', (_e, input: Parameters<typeof installPlugin>[0]) =>
    installPlugin(input || {})
  )
  ipcHandleOnce('plugin:setEnabled', (_e, id: string, enabled: boolean) => setPluginEnabled(id, enabled))
  ipcHandleOnce('plugin:uninstall', (_e, id: string) => uninstallPlugin(id))
  ipcHandleOnce('plugin:checkUpdates', async () => checkPluginUpdates())
  // 发现 tab — 多生态勘察编目（core/works/market，只读）。force 跳过服务端 TTL。
  ipcHandleOnce('plugin:ecoMarket', async (_e, force?: boolean) => getEcoMarketCatalog(!!force))
  // 发现 tab — 条目安装/卸载（技能目录与 mcp.json 由后端服务写入，台账记住产物）
  ipcHandleOnce('plugin:marketInstall', async (_e, entry: Record<string, unknown>, values?: Record<string, unknown>) =>
    installEcoMarketEntry(entry || {}, values)
  )
  ipcHandleOnce('plugin:marketUninstall', async (_e, entry: Record<string, unknown>) =>
    uninstallEcoMarketEntry(entry || {})
  )

  // ── MCP 设置页 — mcpStore 落盘（用户自建服务器：新建/启用/删除/导入）──
  // 插件宿主区不在此列：宿主服务器由 plugin:list 按 components.mcp>0 派生（只读）。
  ipcHandleOnce('mcp:list', async () => {
    return { ok: true, servers: await getMcpServers() }
  })
  ipcHandleOnce('mcp:create', (_e, input: Parameters<typeof createMcpServer>[0]) => createMcpServer(input || {}))
  ipcHandleOnce('mcp:setEnabled', (_e, id: string, enabled: boolean) => setMcpServerEnabled(id, enabled))
  ipcHandleOnce('mcp:delete', (_e, id: string) => deleteMcpServer(id))
  ipcHandleOnce('mcp:import', (_e, rows: unknown) => importMcpServers(rows))

  // ── Agent 扩展条目（命令/钩子/技能/子智能体/记忆）— agentItemStore 正门 ──
  // 列表页 Pattern-B 六页的 CRUD + 导入；kind 由 preload 传入（command/hook/
  // skill/subagent/memory），store 侧白名单校验。
  ipcHandleOnce('agent:list', (_e, kind: string) => listItems(kind))
  // ── khy 斜杠命令面（slashCommandSources 正门）──
  // handle 字面量必须留在本文件：desktopUiContract D6 只扫 index.ts 的
  // ipcMain.handle 做 preload↔main 配对（ptyHost.ts 顶部同款约束）。
  ipcHandleOnce('slash:list', () => listSlashCommands())
  ipcHandleOnce('slash:run', (_e, cmd: unknown, args?: unknown) =>
    runSlashCommand(cmd, typeof args === 'string' ? args : ''))
  ipcHandleOnce('agent:create', (_e, kind: string, input: unknown) => createItem(kind, input))
  ipcHandleOnce('agent:setEnabled', (_e, kind: string, id: string, enabled: boolean) =>
    setItemEnabled(kind, id, enabled))
  ipcHandleOnce('agent:delete', (_e, kind: string, id: string) => deleteItem(kind, id))
  ipcHandleOnce('agent:import', (_e, kind: string, rows: unknown) => importItems(kind, rows))

  // ── 索引库页 — indexStore（真实磁盘扫描统计）──
  ipcHandleOnce('index:list', async () => listIndexes())
  ipcHandleOnce('index:create', (_e, input: unknown) => createIndex(input))
  ipcHandleOnce('index:rebuild', (_e, id: string) => rebuildIndex(id))
  ipcHandleOnce('index:setEnabled', (_e, id: string, enabled: boolean) => setIndexEnabled(id, enabled))
  ipcHandleOnce('index:delete', (_e, id: string) => deleteIndex(id))

  // ── 外部 Agent 迁移（引导弹窗「数据迁移向导」，D5/s-8）— 只读扫描 +
  //    导入到 agent_items.json；数据根路径只读查询（Rule 1：不硬编码路径）──
  ipcHandleOnce('migration:scan', async () => scanMigrations())
  ipcHandleOnce('migration:import', (_e, sourceId: string) => importMigration(sourceId))
  ipcHandleOnce('app:dataHome', () => migrationDataHome())

  // ── 审查面板（Git 状态）— 只读 git status -z --branch，作用于当前工作区 cwd ──
  // 结果四态：ok（含改动）/ notRepository / gitUnavailable（本机无 git.exe，
  // 诚实呈现 git.empty.gitUnavailable* 文案）/ error。只读短 I/O 超时属 Rule 3
  // 合法例外（防挂死的探测调用，非长任务截止）。
  ipcHandleOnce('git:status', async () => {
    const cwd = (await gitPanelFollowsWorkspace()) ? await getWorkspaceRoot() : process.cwd()
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile('git', ['status', '--porcelain=v1', '-z', '--branch'], { cwd, timeout: 10000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
          if (err) reject(err)
          else resolve(out)
        })
      })
      return parseGitStatus(stdout)
    } catch (err) {
      const e = err as { code?: string; stderr?: string; message?: string }
      // spawn ENOENT: no git binary on this machine — distinct from not-a-repo
      if (e.code === 'ENOENT') {
        return { ok: false, state: 'gitUnavailable' as const }
      }
      // fatal: not a git repository (or any of the parent directories)
      if (typeof e.stderr === 'string' && /not a git repository/i.test(e.stderr)) {
        return { ok: false, state: 'notRepository' as const }
      }
      // 128 with the repo detection phrase is the same not-a-repo outcome
      if (e.code === '128' && typeof e.message === 'string' && /not a git repository/i.test(e.message)) {
        return { ok: false, state: 'notRepository' as const }
      }
      return { ok: false, state: 'error' as const, error: e.stderr?.trim() || e.message || 'git status 执行失败' }
    }
  })

  // ── Git 分支（列表 / 切换）— 走后端分支领域服务（判据单一真源）──
  // 前端**不做第二套判定**：分支名合法性、会不会覆盖本地改动、有无冲突等
  // 全部由 backend services/domain/git/branchGuard.js 判定，回传错误码
  // （对应 i18n git.branchSwitcher.error.*），渲染层只负责呈现。
  // 写操作（切换/新建分支）在本进程执行——它改的是工作树，必须与人确认
  // 的那一步由渲染层的确认弹窗承担。
  ipcHandleOnce('git:branchList', async () => {
    const cwd = (await gitPanelFollowsWorkspace()) ? await getWorkspaceRoot() : process.cwd()
    try {
      const svc = nodeRequire(
        path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'domain', 'git', 'gitBranchService.js')
      )
      const res = svc.listBranches(cwd)
      if (!res.ok) {
        return {
          ok: false,
          state: res.code === 'notRepository' ? ('notRepository' as const) : ('error' as const),
          error: res.message,
        }
      }
      return { ok: true, branches: res.branches }
    } catch (err) {
      return { ok: false, state: 'error' as const, error: `分支服务不可用：${String((err as Error)?.message || err)}` }
    }
  })

  ipcHandleOnce('git:branchSwitch', async (_e, branch: string, opts?: { create?: boolean; force?: boolean }) => {
    const cwd = (await gitPanelFollowsWorkspace()) ? await getWorkspaceRoot() : process.cwd()
    const name = typeof branch === 'string' ? branch.trim() : ''
    if (!name) {
      return { ok: false, code: 'invalidBranchName', message: '请指定要切换到的分支名。' }
    }
    try {
      const svc = nodeRequire(
        path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'domain', 'git', 'gitBranchService.js')
      )
      const res = opts?.create
        ? svc.createBranch(cwd, name)
        : svc.switchBranch(cwd, name, { force: !!opts?.force })
      if (!res.ok) {
        return { ok: false, code: res.code, message: res.message, detail: res.detail }
      }
      return { ok: true, branch: res.branch }
    } catch (err) {
      return { ok: false, code: 'unknown', message: `分支服务不可用：${String((err as Error)?.message || err)}` }
    }
  })

  // ── git 面板跟随工作区（B2）：真源 = backend/.env 的 KHY_GIT_PANEL_WORKSPACE_CWD ──
  // 桌面设置页与 CLI 经 gatewayEnvFile 读写同一个 .env，不落 settings.json —— 否则
  // 「CLI 改了 env、设置页还显示旧值」会变成两个答案。effectiveCwd 回显三通道实际
  // 作用的目录，让这个开关不止是个字面。
  ipcHandleOnce('gitPanel:state', async () => {
    const follow = gitPanelFollowsWorkspace()
    return { ok: true, follow, cwd: follow ? await getWorkspaceRoot() : process.cwd() }
  })
  ipcHandleOnce('gitPanel:set', async (_e, follow: unknown) => {
    if (typeof follow !== 'boolean') {
      return { ok: false, error: '参数必须是布尔值：true = 跟随工作区，false = 用应用启动目录' }
    }
    try {
      const envFile = nodeRequire(
        path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'gatewayEnvFile.js')
      )
      // flag 是 default-on：关必须显式写 false，不能 unset（unset = 回默认开）。
      envFile.writeEnvMap({ KHY_GIT_PANEL_WORKSPACE_CWD: follow ? 'true' : 'false' })
      return { ok: true, follow }
    } catch (err) {
      return { ok: false, error: `写入 .env 失败：${String((err as Error)?.message || err)}` }
    }
  })

  // ── 窗口菜单动作（L 区对齐：自绘下拉，替代原生菜单栏）──
  // 外链白名单见模块级 isAllowedExternalUrl（与窗口 open-handler 共用）。
  ipcHandleOnce('app:openExternal', async (_e, url: string) => {
    if (typeof url !== 'string' || !isAllowedExternalUrl(url)) {
      return {
        ok: false,
        error: '仅允许 https 链接与本机回环 http：已拒绝其它协议的打开请求',
      }
    }
    await shell.openExternal(url)
    return { ok: true }
  })
  // 网页版地址：设置里填了就用设置（那可能是远端/另一台机器，本机栈起没起与它无关，
  // 原样返回、不探测不启动）；否则**确保本机网页版服务在跑**，再把真实地址交出去。
  //
  // 网页 UI 不在后端端口上 —— 它由 ai-manage daemon 托管
  // web/ai-frontend/dist 并反代 API；后端 3000 只服务 API。
  // 端口经 serviceDefaults 解析，不写死。
  //
  // 过去这里只返回 URL、从不探测也从不启动，于是服务栈没在跑时用户拿到的是浏览器的
  // ERR_CONNECTION_REFUSED（实测 2026-11-26：8090/9090/3000 三个口全无监听，两个
  // runtime 文件的 pid 分别死于 11-16 与 11-23）。「找到它，找不到就起它」的全部逻辑
  // 在 ./webStack，那里有自己的单测（本文件顶部 import 了 electron，无法被
  // node --experimental-strip-types 导入，逻辑写在里面等于没有单测）。
  //
  // 为什么用动态 import 而不是文件头 import：tsconfig.node-baseline.json 按
  // (file, line, code) 钉了本文件 620/679 两条既有类型错误，在头部插入任何一行都会
  // 让它们移位、被 typecheck 门禁判成「新增错误」而翻红。动态 import 还把模块加载
  // 推迟到用户真点的那一刻；模块系统会缓存首次结果，后续点击零成本。
  let webStackService: { ensure: () => Promise<import('./webStack').WebVersionResult> } | null = null
  ipcHandleOnce('app:webVersion', async () => {
    let configured = ''
    try {
      const settings = (await getSettingsStore()) as unknown as Record<string, unknown>
      if (typeof settings.webVersionUrl === 'string') configured = settings.webVersionUrl.trim()
    } catch {
      /* fail-soft：读不到设置就退默认地址 */
    }
    if (configured) return { ok: true, url: configured, source: 'settings' as const }
    if (!webStackService) {
      const { createWebStackService } = await import('./webStack')
      webStackService = createWebStackService({ nodeRequire, repoRoot: resolveKhyOsRoot() })
    }
    return webStackService.ensure()
  })
  // 下载入口：本机有产物就直接把文件亮出来（不执行安装器），没有产物就打开
  // 发布页；两样都没有就如实说清楚缺什么、怎么补。绝不打开一个假地址。
  ipcHandleOnce('app:downloadArtifact', async (_e, platform: string) => {
    if (platform !== 'android' && platform !== 'windows') {
      return { ok: false, error: `未知下载目标「${String(platform)}」：只支持 android / windows` }
    }
    const label = platform === 'android' ? 'Android 安装包（APK）' : 'Windows 安装包'
    let catalog: { latestArtifact: (p: string) => { fileName: string; fullPath: string } | null; releasePageUrl: (env: unknown) => string | null }
    try {
      catalog = nodeRequire(
        path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'services', 'downloadsCatalog.js')
      )
    } catch (err) {
      return { ok: false, error: `下载清单不可用：${String((err as Error)?.message || err)}` }
    }
    const artifact = catalog.latestArtifact(platform)
    if (artifact) {
      shell.showItemInFolder(artifact.fullPath)
      return { ok: true, state: 'local' as const, fileName: artifact.fileName, filePath: artifact.fullPath }
    }
    const releasePage = catalog.releasePageUrl(process.env)
    // 发布页同样过外链白名单（与 app:openExternal、各窗 setWindowOpenHandler
    // 共用 isAllowedExternalUrl 这一份口径）：KHY_DOWNLOAD_* 配置里填进非
    // https / 非回环地址时不打开，如实报错而不是放行。
    if (releasePage && !isAllowedExternalUrl(releasePage)) {
      return {
        ok: false,
        state: 'missing' as const,
        error: `发布页地址不在外链白名单内（仅 https 与本机回环 http），已拒绝打开：${releasePage}`,
      }
    }
    if (releasePage) {
      await shell.openExternal(releasePage)
      return { ok: true, state: 'release' as const, url: releasePage }
    }
    return {
      ok: false,
      state: 'missing' as const,
      error: `本机没有${label}，也没有配置发布页：先构建该端，或设置 KHY_DOWNLOAD_GITHUB_REPOSITORY / KHY_DOWNLOAD_${platform.toUpperCase()}_DIR 后重试`,
    }
  })
  ipcHandleOnce('app:openPath', async (e, dir: string) => {
    if (!isMainWindowSender(e)) return { ok: false, error: '拒绝：该通道仅限主窗口调用' }
    if (typeof dir !== 'string' || !dir.trim()) {
      return { ok: false, error: '路径为空：请先选择工作区' }
    }
    // 只允许打开「已登记工作区内的目录」。渲染层传入的任意文件路径若交给
    // shell.openPath，会被系统的默认关联直接执行（.exe/.lnk/.bat）。
    const resolved = path.resolve(dir.trim())
    let stat
    try {
      stat = await fs.promises.stat(resolved)
    } catch {
      return { ok: false, error: `目录不存在：${resolved}` }
    }
    if (!stat.isDirectory()) {
      return { ok: false, error: `拒绝打开 ${resolved}：不是目录（不会用系统默认程序执行文件）` }
    }
    let realDir = resolved
    try {
      realDir = await fs.promises.realpath(resolved)
    } catch {
      /* stat 已成功，realpath 失败极少见：退回词法值 */
    }
    const roots = await trustedWorkspaceRoots()
    if (!(await isInsideTrustedRoots(realDir, roots))) {
      return { ok: false, error: `拒绝打开 ${resolved}：不在已登记工作区内` }
    }
    const err = shell.openPath(resolved)
    return err ? { ok: false, error: `无法打开目录 ${dir}：${err}` } : { ok: true }
  })
  // 「在编辑器中打开」（appHeader D6 / D9）。编辑器来自 settings.desktopEditor
  // 或 KHY_EDITOR env（零硬编码：源码里没有字面量编辑器名/路径）。两者都未
  // 配置时如实说明怎么配，而不是静默无响应或改开资源管理器。
  ipcHandleOnce('app:openInEditor', async (e, target?: string) => {
    if (!isMainWindowSender(e)) return { ok: false, error: '拒绝：该通道仅限主窗口调用' }
    let editor = ''
    try {
      const settings = await getSettingsStore()
      if (typeof settings.desktopEditor === 'string') editor = settings.desktopEditor.trim()
    } catch {
      /* fail-soft */
    }
    if (!editor) editor = (process.env.KHY_EDITOR || '').trim()
    if (!editor) {
      return {
        ok: false,
        state: 'unconfigured' as const,
        error: '未配置编辑器：请在「设置 → 常规」填写编辑器命令，或设置 KHY_EDITOR 环境变量（例如 code），然后重试',
      }
    }
    if (editor.startsWith('-')) {
      return { ok: false, state: 'invalid' as const, error: '编辑器命令不能以 - 开头（防止被当作命令行选项注入）' }
    }
    const rawTarget = typeof target === 'string' ? target.trim() : ''
    if (rawTarget.startsWith('-')) {
      return {
        ok: false,
        state: 'invalid' as const,
        error: '拒绝：目标不能是命令行选项（--install-extension 一类参数注入会被编辑器执行）',
      }
    }
    const dir = rawTarget || await getWorkspaceRoot()
    const resolvedDir = path.resolve(dir)
    try {
      const st = await fs.promises.stat(resolvedDir)
      if (!st.isDirectory()) throw new Error('not a directory')
    } catch {
      return { ok: false, state: 'missing' as const, error: `目录不存在：${resolvedDir}` }
    }
    const roots = await trustedWorkspaceRoots()
    if (!(await isInsideTrustedRoots(resolvedDir, roots))) {
      return {
        ok: false,
        state: 'outsideWorkspace' as const,
        error: `拒绝在编辑器中打开 ${resolvedDir}：不在已登记工作区内`,
      }
    }
    return new Promise((resolve) => {
      try {
        const child = execFile(editor, [dir], { windowsHide: true }, (err) => {
          if (err) resolve({ ok: false, error: `编辑器 "${editor}" 启动失败：${err.message}` })
        })
        child.unref()
        // execFile 的 error 回调只在启动失败时触发；resolve 成功路径用一次性定时器
        // 兜底（短 I/O 探针，非长任务截止 —— Rule 3 合规）
        setTimeout(() => resolve({ ok: true, editor, target: dir }), 600)
      } catch (err) {
        resolve({ ok: false, error: `编辑器 "${editor}" 启动失败：${String((err as Error)?.message || err)}` })
      }
    })
  })
  // 进程监视器（窗口菜单 → 进程监视器，ZCode M1）。返回 main/host/scheduler
  // 的真实 pid 与存活状态，供 renderer 的监视器弹窗渲染（不再是 disabled 死项）。
  ipcHandleOnce('app:processInfo', async () => {
    const mem = process.memoryUsage()
    return {
      ok: true,
      main: { pid: process.pid, rssBytes: mem.rss, uptimeMs: Math.round(process.uptime() * 1000) },
      host: { pid: hostProcess?.pid ?? null, alive: Boolean(hostProcess?.connected) },
      scheduler: { pid: schedulerProcess?.pid ?? null, alive: Boolean(schedulerProcess?.connected) },
      rendererCount: BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !isDesktopCaptureWindow(w)).length,
      platform: `${os.platform()} ${os.release()}`,
      versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
    }
  })
  // First-party URLs come from servicesDefaults (single truth source); main
  // resolves it via KHY_OS_DIR / relative fallback, same as the host bridge.
  // 相对回退的基准是 out/main（`__dirname`），到仓库根要**上溯 4 级**
  // （out/main → out → khyos-desktop → apps → <repo>）；此前写 3 级会停在
  // `<repo>/apps`，叠加迁移前的旧路径段后整行恒不可达。
  ipcHandleOnce('app:brandingLinks', async () => {
    try {
      const sd = nodeRequire(path.join(resolveKhyOsRoot(), 'core', 'runtime', 'node', 'backend', 'src', 'constants', 'serviceDefaults.js'))
      const host = sd.CLOUD_DEFAULT_HOST || ''
      return {
        ok: true,
        cloudHost: host,
        feedback: host ? `https://${host}/feedback` : '',
        docs: host ? `https://${host}/docs` : '',
        community: host ? `https://${host}/community` : '',
        issues: host ? `https://${host}/issues` : '',
      }
    } catch (err) {
      return { ok: false, error: `品牌链接真源不可用：${String((err as Error)?.message || err)}` }
    }
  })
  // 停止等待：放弃 pending 请求（底层 HTTP 无法中断，UI 立即恢复并如实说明）
  // 人在环应答（P1）：renderer 的审批 / 提问回答 → host → toolUseLoop 的
  // onControlRequest promise。这里只做透传，不做语义校验 —— {behavior} 三态
  // 解码在后端解码器、超时 fail-closed 在 host 侧，两层兜底不在 main 重复造。
  ipcHandleOnce('ai:controlResponse', (_e, payload: { id?: string; requestId?: string; response?: unknown }) => {
    const id = payload?.id
    const requestId = payload?.requestId
    if (typeof id !== 'string' || !id || typeof requestId !== 'string' || !requestId) {
      return { ok: false, error: '应答缺少 id 或 requestId：请重试' }
    }
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    hostProcess.send({ type: 'ai.controlResponse', id, requestId, response: payload?.response })
    return { ok: true }
  })

  ipcHandleOnce('ai:interject', async (e, payload: { text?: string }) => {
    const text = typeof payload?.text === 'string' ? payload.text.trim() : ''
    if (!text) return { ok: false, code: 'empty', error: '插话内容不能为空' }
    const senderWin = BrowserWindow.fromWebContents(e.sender)
    if (!senderWin) return { ok: false, code: 'no_active_turn', error: '发送窗口已关闭：请重试' }
    const activeId = aiRequests.activeIdForWindow(senderWin)
    if (!activeId) {
      return { ok: false, code: 'no_active_turn', error: '当前没有进行中的回复：请直接发送' }
    }
    if (!hostProcess || !hostProcess.connected) {
      return { ok: false, error: `host 进程未启动：请重启 ${APP_BRAND_NAME} Desktop 后重试` }
    }
    hostProcess.send({ type: 'ai.interject', id: activeId, text })
    return { ok: true, id: activeId, text }
  })

  ipcHandleOnce('ai:abort', async (e) => {
    const senderWin = BrowserWindow.fromWebContents(e.sender)
    if (!senderWin) return { ok: true, aborted: 0 }
    const aborted = aiRequests.abortWindow(senderWin, abortHostAiRequest, {
      ok: false,
      code: 'cancelled',
      error: '已停止：本轮工具执行已请求中断，已产生的中间结果将被丢弃',
    })
    aiStallWatchdog.retainOnly((id) => aiRequests.has(id))
    return { ok: true, aborted }
  })

  return win
}

app.whenReady().then(() => {
  // 没拿到单实例锁的进程已经在上面 app.quit()；这里再挡一道，保证它连
  // host/scheduler 子进程都不会起（quit 是异步的，不能假设 ready 一定不触发）。
  if (!hasSingleInstanceLock) return

  // Key/Endpoint Manager IPC (DESIGN-ARCH-091 §6) — global, registered once
  registerKeyManagerIpc(ipcMain)
  registerFamilyVaultIpc(ipcMain, requestFamilyVault)

  // F-11：桌面投屏控制器懒启动一次；后端未启动/未有 pending 会话时它只轮询
  // 本机 loopback admin 并 fail-soft，不阻塞主窗。退出时 will-quit 显式 dispose。
  try {
    const desktopCaptureProvider = createDesktopCaptureProvider()
    desktopMirrorController = startDeviceDesktopMirror({ logger: laneLog, captureProvider: desktopCaptureProvider })
  } catch (err) {
    console.log('[desktop-mirror] 桌面投屏控制器启动失败:', String((err as Error)?.message || err).slice(0, 200))
  }

  // 手机「扫码配对电脑」页打开时电脑同步弹出配对二维码：仅当无线调试设备在线时
  // 经 adb forward 轮询手机 8896 的 scan-state，生成失败也如实弹窗提示。失败 fail-soft。
  if (isPairingQrPopupEnabled(process.env)) {
    try {
      const src = resolveDesktopBackendSrc(process.env)
      const defaults = nodeRequire(path.join(src, 'constants', 'serviceDefaults.js')) as {
        PHONE_BRIDGE_DEFAULT_PORT?: number
      }
      const httpPort = Number(defaults.PHONE_BRIDGE_DEFAULT_PORT) || 0
      if (!httpPort) throw new Error('手机桥端口常量 PHONE_BRIDGE_DEFAULT_PORT 缺失')
      pairingScanWatcher = createPairingScanWatcher({
        adbPath: resolvePairingAdbExecutable(src, process.env),
        httpPort,
        logger: laneLog,
        onOpen: async () => {
          const qr = await generateDesktopPairingQr({ src, env: process.env, logger: laneLog })
          showPairingQrWindow(qr)
        },
        onClose: () => closePairingQrWindow(),
      })
      pairingScanWatcher.start()
    } catch (err) {
      console.log('[pairing-qr] 扫码配对弹窗监听启动失败:', String((err as Error)?.message || err).slice(0, 200))
    }
  }

  // 内建代码编辑器工作台（DESIGN-ARCH-210）：读写白名单与现有 codeEditor:write
  // 共用 editorWritableRoots，不另立第二份根集合。
  editorIpcHandle = registerEditorIpc(ipcMain, {
    getWritableRoots: editorWritableRoots,
    getWorkspaceRoot,
    getWindow: () => mainWindow,
    // host 自己维护 _readTracker；人保存后不同步，AI 下一步编辑会被误判成
    // 「磁盘已变」而拒绝。只发通知、不等回执（host 未起/已断就静默丢弃）。
    notifyHostFileWritten: (filePath, mtimeMs) => {
      if (!hostProcess || !hostProcess.connected) return
      hostProcess.send({ type: 'editor.fileWritten', path: filePath, mtimeMs })
    },
    notifyHostWatchSet: (filePaths) => {
      if (!hostProcess || !hostProcess.connected) return
      hostProcess.send({ type: 'editor.watchSet', paths: filePaths })
    },
    notifyHostPendingDecision: (decision) => {
      if (!hostProcess || !hostProcess.connected) return
      hostProcess.send({
        type: 'editor.pendingDecision',
        id: decision.id,
        accept: decision.accept === true,
        acceptedHunks: decision.acceptedHunks,
      })
    },
    notifyHostCancelAllPending: () => {
      if (!hostProcess || !hostProcess.connected) return
      hostProcess.send({ type: 'editor.cancelAllPending' })
    },
  })

  // [DESIGN-ARCH-091] §5.1 入口①「主窗菜单 → 密钥与端点管理」：打开独立管理窗口。
  // 此前该入口只存在于 src/main/menu.ts 的菜单项里，而那份菜单从未接线 —— 独立
  // 管理窗口除 `--key-manager` 启动（入口③）外无路可入。入口②（设置页内嵌）一直是
  // 通的，缺的是这个独立窗口入口。键位 Ctrl+Shift+K 沿用 091/旧菜单的既有值。
  ipcMain.handle('keymanager:openWindow', () => {
    openKeyManagerWindow()
  })

  // [DESIGN-ARCH-091] 同址同形态：模型管理独立窗口（#/model-manager）。页面
  // 本体由 src/main/modelsWindow.ts 创建；主窗内的整屏 #/model-manager 路由
  // 走侧栏入口，本通道服务 Ctrl+Shift+M / 窗口菜单入口。不新增 --models
  // 独立启动分支（入口③ 只属于密钥管理）。
  ipcMain.handle('models:openWindow', () => {
    openModelsWindow()
  })

  // 窗口级键位（F11 全屏 / F12 开发者工具）：原先只写在 src/main/menu.ts 的菜单项里，
  // 而那份菜单从未被 import、又被 Menu.setApplicationMenu(null) 摘掉 —— 两个键在整个
  // 应用里都没有第二条实现路径，等于不存在（[DESIGN-ARCH-125] §5.2 step 4 删除分支，
  // 现状迁到这里）。注册点选在 whenReady 而非 createWindow：这样 `--key-manager`
  // 独立启动（入口③，不建主窗）时同样可用；目标窗口一律取**发起方**窗口，
  // 而不是闭包里捕获的主窗 —— 否则在密钥管理窗按 F11 会去全屏主窗。
  // minimize/maximize/close 同此一条规矩（密钥管理窗右上角 ✕「没有用」）：原先它们
  // 注册在 createWindow 内、目标是闭包里的 win，于是 ① 独立启动时通道根本没注册，
  // ✕ 按下去是个「No handler registered」的空 reject；② 从主窗菜单打开时 ✕ 关掉的
  // 是主窗，管理窗留在原地。按钮在哪个窗，就该关哪个窗。
  const senderWindow = (e: Electron.IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender)
  ipcMain.handle('window:minimize', (e) => senderWindow(e)?.minimize())
  ipcMain.handle('window:maximize', (e) => {
    const target = senderWindow(e)
    if (!target) return false
    if (target.isMaximized()) target.unmaximize()
    else target.maximize()
    return target.isMaximized()
  })
  ipcMain.handle('window:close', (e) => senderWindow(e)?.close())
  ipcMain.handle('window:toggleFullScreen', (e) => {
    const target = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getAllWindows()[0]
    if (!target) return false
    target.setFullScreen(!target.isFullScreen())
    return target.isFullScreen()
  })
  ipcMain.handle('devtools:toggle', (e) => {
    const target = BrowserWindow.fromWebContents(e.sender)
    target?.webContents.toggleDevTools()
  })

  // ── 真终端 PTY（[DESIGN-ARCH-176] A3）：handle 必须字面写在本文件 ——
  // desktopUiContract D6 扫描本文件的 handle 字面量做 preload↔main 配对，
  // 实现体在 ./ptyHost（懒加载 @lydell/node-pty，fail-soft）。
  ipcMain.handle('pty:create', (e, opts) => ptyCreate(opts || {}, e.sender))
  ipcMain.handle('pty:write', (e, id, data) => ptyWrite(id, data, e.sender))
  ipcMain.handle('pty:resize', (e, id, cols, rows) => ptyResize(id, cols, rows, e.sender))
  ipcMain.handle('pty:kill', (e, id) => ptyKill(id, e.sender))

  if (KEY_MANAGER_STANDALONE) {
    // standalone entry: `npm run dev -- --key-manager` — only the manager
    // window is created, no main window / host process (spec §5.1 入口③)
    openKeyManagerWindow({ standalone: true })
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openKeyManagerWindow({ standalone: true })
    })
    return
  }

  // 将持久设置重新应用到 Windows 登录项；首次启动与设置变更使用同一真源。
  void getSettingsStore().then((settings) => {
    if (isLoginItemSupported()) {
      app.setLoginItemSettings({ openAtLogin: settings.openAtLogin === true })
    }
  }).catch((error) => {
    console.error(`[startup] 读取 Windows 登录启动设置失败：${error instanceof Error ? error.message : String(error)}`)
  })

  // host 冷启动看护（P1-4）：首次拉起 + 异常退出后的退避重启都走 supervisor。
  // 退出路径（host exit 分支）先 failAll 在途请求，再 noteExit；这里只负责
  // 策略与退避，不改变 host 协议或 fork 参数。窗口全关/应用退出中不重启。
  hostSupervisor = createHostSupervisor({
    spawn: () => startHostProcess(),
    onGiveUp: ({ attempts, consecutiveFailures }) => {
      console.log(
        `[host] 连续 ${consecutiveFailures} 次冷启动失败（共 ${attempts} 次尝试），已停止自动重启；需用户显式操作才恢复`,
      )
    },
    log: (line) => console.log(line),
    canRestart: () =>
      !appQuitting && (!windowCreatedOnce || appWindows().length > 0),
  })
  hostSupervisor.start()
  // 网关自愈看护：周期探测 /health，挂起/死亡两连败后杀旧 PID 脱离式拉起
  // （2026-12-08 挂起事故的落地修复；槽位全直连时不抢回）。闸门读 Claude
  // settings 的槽位 env —— 用户没配路由槽位就一切不自动。
  gatewayWatchdog = createGatewayWatchdog({
    isGatewayNeeded: () => claudeSlotsNeedGateway(),
    log: (line) => {
      console.log(line)
      // 看护事件落文件：app 由快捷方式/后台拉起时 console 无处可查，2026-12-08
      // 网关「被拉起后死亡」正是因为没有日志而无法归因。超过 1MB 直接截断（只
      // 留近期证据，不做轮转）。
      try {
        const logFile = path.join(getDataHome(), 'gateway_watchdog.log')
        try {
          if (fs.statSync(logFile).size > 1024 * 1024) fs.writeFileSync(logFile, '')
        } catch {
          /* 首次创建 */
        }
        fs.appendFileSync(logFile, line + '\n')
      } catch {
        /* 日志无关键路 */
      }
      // 自愈成功/自愈暂停转托盘气泡（用户平时不盯控制台，挂起恢复这件事必须看见）
      try {
        const notice = classifyWatchdogEvent(line)
        if (notice) gatewayTray?.balloon(notice.title, notice.body)
      } catch {
        /* 气泡无关键路 */
      }
    },
  })
  registerGatewayWatchdog(gatewayWatchdog)
  gatewayWatchdog.start()
  startSchedulerProcess()
  // 自动化调度：先算一次 nextRunAt（老数据可能缺该字段），再启动周期 tick
  void (async () => {
    const list = await getAutomations()
    for (const a of list) {
      if (a.enabled && a.nextRunAt === null) {
        await updateAutomation(a.id, {})
      }
    }
  })()
  startAutomationScheduler()
  // 托盘常驻（2026-12-08 用户裁定）：关窗只隐藏到托盘，网关（脱离式）与托盘
  // 一直陪着终端里的 Claude Code；托盘菜单可明确地启动/停止网关、重新打开窗口、
  // 真正退出。状态轮询 + 动作注入都在 gatewayTray 壳里，这里只接线。
  gatewayTray = createGatewayTray({
    getStatus: async () => {
      const st = await proxyStatus()
      const cc = await readClaudeTransport()
      return {
        running: st.running,
        endpoint: st.endpoint,
        claudeRouted: cc.routed,
        claudeEndpoint: cc.endpoint,
      }
    },
    startGateway: async () => {
      const r = await ensureProxyRunning()
      return { ok: r.ok, detail: r.detail, error: r.error }
    },
    stopGateway: () => stopProxy(),
    restartGateway: async () => {
      // 挂起过的进程恢复后内部状态已坏（生成瞬间失败 → 空 end_turn），只能重启。
      const stopped = await stopProxy()
      if (!stopped.ok && !/未运行/.test(String(stopped.error || ''))) return stopped
      const r = await ensureProxyRunning()
      return { ok: r.ok, detail: r.detail, error: r.error }
    },
    openWindow: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      } else {
        void createWindow()
      }
    },
    quit: () => app.quit(),
    pet: {
      isVisible: () => petHost?.isVisible() ?? false,
      toggle: () => {
        if (petHost?.isVisible()) {
          petHost.setVisible(false)
          return
        }
        // 上一次是「退出桌宠」关掉的（desktopPetEnabled=false）：先解掉那个键，
        // 否则 applyPetWindowFromSettings 会照着设置再拒绝一次。
        void setSetting(PET_ENABLED_SETTING, true).then(() => applyPetWindowFromSettings())
      },
      runToCursor: () => petHost?.runToCursor(),
      perform: (action) => petHost?.perform(action),
      quit: () => {
        petHost?.destroy()
        petHost = null
        void setSetting(PET_ENABLED_SETTING, false).catch(() => {})
      },
    },
  })
  void createWindow()
  // 独立桌宠窗：模式/开关都在 settings.json，起停收口在 applyPetWindowFromSettings。
  void applyPetWindowFromSettings()
  // 会话目录预热（见 ./sessionCatalog）：首次全量 stat + 解析的几百毫秒留给启动期，
  // 别让它落在侧栏第一次请求上。200ms 是给首帧让路 —— 主进程同步读会和渲染抢。
  const warmSessionsTimer = setTimeout(() => warmSessionCatalog(resolveKhyOsRoot()), 200)
  warmSessionsTimer.unref?.()
  // 会话目录实时监听：终端（`khy` / `khy resume`）新建、续写、改名、删除会话后
  // 直接触发桌面侧栏与当前会话刷新，不再要求重启应用才能看到。
  try {
    sessionWatcherStop = startSessionWatcher(resolveKhyOsRoot(), (event) => {
      broadcastSessionsChanged({ sessionIds: event.sessionIds, kind: 'fs', at: event.at })
    })
  } catch (error) {
    console.log('[session] 会话目录监听启动失败（终端变更将不会实时刷新）:', String((error as Error)?.message || error))
  }
  // Frameless, no native menu bar — actions live in the TitleBar 窗口菜单
  // dropdown (L 区对齐). Menu items fire via IPC (menu:new-task etc.) which
  // createWindow registers on every window.
  Menu.setApplicationMenu(null)
  app.on('activate', () => {
    if (appWindows().length === 0) {
      // 窗口全关期间 host 被按「不重启」挡住；重新开窗后允许再次冷启动。
      // 用户重新打开应用是对 park 的显式回应：先解 park（连败计数清零），再拉起。
      void createWindow().then(() => {
        hostSupervisor?.unpark()
        hostSupervisor?.start('activate')
      })
    }
  })
})

// 第二个实例唯一的职责：把「用户又点了一次图标」翻译成「把已有窗口拿到前面」。
// 不重建窗口、不重启 host/scheduler —— 那些只属于持有锁的那一个进程。
// 带 --key-manager 的第二次启动是「打开管理窗」的意图，不该抢主窗焦点。
if (hasSingleInstanceLock) {
  app.on('second-instance', (_event, argv) => {
    if (argv.includes('--key-manager')) {
      openKeyManagerWindow({ standalone: KEY_MANAGER_STANDALONE })
      return
    }
    const target =
      mainWindow && !mainWindow.isDestroyed() ? mainWindow : (appWindows()[0] ?? null)
    if (!target) {
      // 窗口全关了但进程还活着（macOS 语义）：补一个，等同 activate。
      // 用户再次点图标也是显式动作，同样先解 park。
      void createWindow().then(() => {
        hostSupervisor?.unpark()
        hostSupervisor?.start('second-instance')
      })
      return
    }
    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
  })
}

app.on('window-all-closed', () => {
  // 2026-12-09 起点 X 真正销毁窗口，所以这里会在关窗后触发。注册本监听器即由开发者
  // 接管退出决策：非真正退出（!appQuitting）时**故意不调用 app.quit()**，于是托盘
  // gatewayTray、detached khy 网关/daemon 与看护继续常驻（终端 Claude Code 不受影响），
  // 只是没有 UI 窗口；点托盘或再次启动走 createWindow 全新开窗。
  // 真正退出统一走托盘「退出 khyaihub」→ app.quit → will-quit 置 appQuitting，
  // 此时才收尾并在非 macOS 上退出。
  if (process.platform !== 'darwin' && appQuitting) {
    settleAutomationRunsOnQuit()
    app.quit()
  }
})

app.on('will-quit', () => {
  // 退出闸：先告诉看护别再重启（并清掉待发的退避定时器），再清理其余资源。
  appQuitting = true
  try {
    void desktopMirrorController?.dispose()
  } catch {
    /* ignore */
  }
  desktopMirrorController = null
  try {
    pairingScanWatcher?.stop()
  } catch {
    /* ignore */
  }
  pairingScanWatcher = null
  try {
    closePairingQrWindow()
  } catch {
    /* ignore */
  }
  try {
    stopOwnedDeviceLinkHost()
  } catch {
    /* ignore */
  }
  try {
    sessionWatcherStop?.()
  } catch {
    /* ignore */
  }
  sessionWatcherStop = null
  hostSupervisor?.stop()
  gatewayWatchdog?.stop()
  gatewayTray?.destroy()
  petHost?.destroy()
  petHost = null
  settleAutomationRunsOnQuit()
  // PTY 子进程（shell）不随父进程自退，必须显式杀（ptyHost.ts 同策略）
  try {
    disposeAllPtys()
  } catch {
    /* already gone */
  }
  // 远程控制是主进程持有的监听 socket：退出前显式停，手机侧收到 KICKED 而不是悬空。
  try {
    void remoteHub?.stop()
  } catch {
    /* already stopped */
  }
  // 子进程随应用退出（scheduler 也会在 IPC disconnect 时自退，这里是双保险）
  try {
    schedulerProcess?.send?.({ type: 'shutdown' })
  } catch {
    /* already gone */
  }
})
