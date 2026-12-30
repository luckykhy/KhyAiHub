/**
 * petWindow —— 独立桌宠窗：透明、置顶、不抢焦点、能穿透到桌面，位置由主进程持有。
 *
 * 为什么位置必须在主进程：窗口本身是那个 176×200 的实体，跑动、被拖、落地都是
 * **窗**在动，不是角色在画布里动。渲染层只负责画（状态机 + 变换），一像素位移
 * 都不归它管 —— 否则「窗在哪」与「角色在哪」会有两个真源。
 *
 * 三条容易踩的硬约束（每条都有代价，写在这里免得后人优化掉）：
 *   1. `focusable: false` —— 点桌宠绝不能把焦点从编辑器抢走。没有它，用户点一下
 *      宠物，正在输入的终端/输入框就失焦了。
 *   2. `backgroundThrottling: false` —— 窗一失焦，Chromium 默认把 rAF 降到 1fps，
 *      「60fps 动画」当场作废。
 *   3. 穿透默认开着（`setIgnoreMouseEvents(true,{forward:true})`），只有渲染层
 *      的**像素级命中测试**判定指针真的压在角色身上时才关掉。`forward: true`
 *      是这套机制成立的前提：穿透态下 mousemove 仍然转发给页面，页面才有机会
 *      发现「指针进来了」。
 */

import { BrowserWindow, globalShortcut, screen } from 'electron'
import path from 'node:path'
import { getSettingsStore, setSetting } from '../settingsStore.ts'
import {
  PET_WINDOW_HEIGHT,
  PET_WINDOW_WIDTH,
  clampIntoWorkArea,
  ensureVisible,
  groundYOf,
  isFullyOffscreen,
  pickWorkArea,
  planLanding,
  randomRunTarget,
  restorePosition,
  type Box,
  type Point,
} from './petPlacement'
import {
  BOUNCE_MS,
  bounceOffsetY,
  evaluateFall,
  evaluateRun,
  planFall,
  planRun,
  resolveFacing,
  type Facing,
  type FallPlan,
  type RunPlan,
} from './petMotion'

/** 位置真源：settings.json，不是 localStorage —— 开发态是 http://localhost，
 *  打包态是 file://，两者的 localStorage 不同源，dev 里拖好的位置 prod 读不到。 */
export const PET_POSITION_SETTING = 'desktopPetPosition'
/** 'desktop' = 独立桌宠窗（默认）；'window' = 旧的主窗口内悬浮卡片。 */
export const PET_MODE_SETTING = 'desktopPetMode'
export const PET_ENABLED_SETTING = 'desktopPetEnabled'
export const PET_MODE_DESKTOP = 'desktop'

/** 位移循环的步长。60fps 是需求下限，16ms 的定时器在 Windows 上约 62fps。 */
const TICK_MS = 16
/** 位置落盘去抖：拖拽过程中每帧都写 settings.json 会把磁盘打满。 */
const PERSIST_DEBOUNCE_MS = 500
/** 主进程 → 渲染层的单向广播（声明在这里，petIpc 与 preload 各自引用同一个名字）。 */
export const PET_MOTION_CHANNEL = 'pet:motion'
/** 托盘菜单点名的表演：只发动作名，怎么演归渲染层的状态机。 */
export const PET_ACT_CHANNEL = 'pet:act'

/** 桌宠能演的节目。`random` 由渲染层自己挑一个自发动作。 */
export type PetAct = 'stretch' | 'hop' | 'spin' | 'dance' | 'shy' | 'sit' | 'sleep' | 'wake' | 'random'

/** 「跑向鼠标位置」的全局快捷键（D3=B 的无原生依赖替代方案）。 */
export const PET_RUN_TO_CURSOR_ACCELERATOR = 'Alt+P'

export type PetMotionKind = 'idle' | 'run' | 'drag' | 'fall'

type Motion =
  | { kind: 'idle' }
  | { kind: 'run'; plan: RunPlan }
  | { kind: 'fall'; plan: FallPlan; bounceAt: number | null }
  | { kind: 'drag'; offsetX: number; offsetY: number; moved: boolean }

export interface PetHost {
  /** 渲染层首帧后问一次「我在哪、该是什么状态」 */
  sync: () => { x: number; y: number; size: { width: number; height: number }; state: PetMotionKind; facing: Facing }
  setInteractive: (interactive: boolean) => void
  beginDrag: () => void
  endDrag: () => void
  runRandom: () => void
  runToCursor: () => void
  /** 托盘菜单点名的表演。窗口没起来时是空操作。 */
  perform: (action: PetAct) => void
  /** 显示/隐藏（托盘菜单） */
  setVisible: (visible: boolean) => void
  isVisible: () => boolean
  destroy: () => void
}

export interface PetHostOptions {
  log?: (line: string) => void
  /** 打包态与开发态的页面来源；缺省由 env 推导（与 modelsWindow 同口径）。 */
  devServerUrl?: string | null
}

let petWindow: BrowserWindow | null = null
let petWindowId = -1

/** 这个窗是不是桌宠窗。主进程里所有「还有几个应用窗口」的判断都要排掉它。 */
export function isPetWindow(win: BrowserWindow | null | undefined): boolean {
  if (!win) return false
  if (petWindow && !petWindow.isDestroyed() && win === petWindow) return true
  return win.id === petWindowId
}

export function hasPetWindow(): boolean {
  return Boolean(petWindow && !petWindow.isDestroyed())
}

/** 屏幕上所有工作区（排除任务栏/坞）。用 workArea 而不是 workAreaSize：
 *  后者没有原点，副屏原点为负时会把桌宠拽回主屏。
 *
 *  缓存起来是因为 `screen.*` 全是同步 IPC：位置在 60fps 上逐帧过一遍守卫，
 *  每帧再问一次屏列表，代价白给。显示器事件（增/删/度量变化）里清空。 */
let areasCache: Box[] | null = null
let primaryCache: Box | null = null

function workAreas(): Box[] {
  if (!areasCache) areasCache = screen.getAllDisplays().map((display) => display.workArea)
  return areasCache
}

function primaryArea(): Box {
  if (!primaryCache) primaryCache = screen.getPrimaryDisplay().workArea
  return primaryCache
}

function refreshScreenCache(): void {
  areasCache = null
  primaryCache = null
}

function areaFor(point: Point): Box {
  return pickWorkArea(workAreas(), point, primaryArea())
}

export function createPetHost(options: PetHostOptions = {}): PetHost {
  const log = options.log ?? ((line: string) => console.log(line))

  let position: Point = { x: 0, y: 0 }
  let facing: Facing = 1
  let motion: Motion = { kind: 'idle' }
  let timer: NodeJS.Timeout | null = null
  let persistTimer: NodeJS.Timeout | null = null
  let interactive = false
  let shortcutRegistered = false

  function send(channel: string, payload: unknown): void {
    if (!petWindow || petWindow.isDestroyed()) return
    try {
      petWindow.webContents.send(channel, payload)
    } catch {
      /* 窗正在销毁：丢弃这一帧，不抛 */
    }
  }

  function notifyMotion(): void {
    send(PET_MOTION_CHANNEL, { kind: motion.kind, facing })
    // 「落地」是 fall 的子阶段，渲染层要它来播落地压缩；kind 仍是 fall。
  }

  /** 落位置。返回 true 表示坐标被可见性守卫改过 —— 调用方据此知道
   *  「这一帧没走到算好的那个点」。 */
  function applyPosition(next: Point): boolean {
    if (!petWindow || petWindow.isDestroyed()) return false
    const guarded = ensureVisible(next, workAreas(), primaryArea())
    const blocked = guarded.x !== next.x || guarded.y !== next.y
    const x = Math.round(guarded.x)
    const y = Math.round(guarded.y)
    if (x === position.x && y === position.y) return blocked
    position = { x, y }
    try {
      petWindow.setPosition(x, y)
    } catch {
      /* 窗口正在销毁或坐标非法：下一帧再试，不抛 */
    }
    return blocked
  }

  function schedulePersist(): void {
    if (persistTimer) clearTimeout(persistTimer)
    persistTimer = setTimeout(() => {
      persistTimer = null
      void setSetting(PET_POSITION_SETTING, { x: position.x, y: position.y }).catch(() => {})
    }, PERSIST_DEBOUNCE_MS)
    persistTimer.unref?.()
  }

  function startTicking(): void {
    if (timer) return
    timer = setInterval(tick, TICK_MS)
  }

  function stopTicking(): void {
    if (!timer) return
    clearInterval(timer)
    timer = null
  }

  /** 停在一处＝回 idle，落盘，并告诉渲染层。 */
  function settle(kind: 'idle'): void {
    motion = { kind }
    stopTicking()
    schedulePersist()
    notifyMotion()
  }

  function finishRun(): void {
    settle('idle')
  }

  function tick(): void {
    if (!petWindow || petWindow.isDestroyed()) {
      stopTicking()
      return
    }
    const now = Date.now()

    if (motion.kind === 'drag') {
      const cursor = screen.getCursorScreenPoint()
      const before = position
      applyPosition(
        clampIntoWorkArea({ x: cursor.x - motion.offsetX, y: cursor.y - motion.offsetY }, areaFor(cursor)),
      )
      // 「按下去但没动」和「拖着走了 40px」要分开：前者是点一下（可能还是双击的
      // 前半下），后者才是「把她拎起来又松手」。混在一起会让每次点击都掉 40px。
      if (position.x !== before.x || position.y !== before.y) motion.moved = true
      return
    }

    if (motion.kind === 'run') {
      const step = evaluateRun(motion.plan, now)
      const blocked = applyPosition({ x: step.x, y: step.y })
      // 跨屏直线穿过没有屏幕的空洞时，人已经被守卫按在屏边上。再算下去只会
      // 每帧被按回同一个点（原地抖），不如就地收工 —— 她跑到屏边就停下。
      if (blocked || step.done) finishRun()
      return
    }

    if (motion.kind === 'fall') {
      const step = evaluateFall(motion.plan, now)
      if (!step.landed) {
        applyPosition({ x: position.x, y: step.y })
        return
      }
      if (motion.bounceAt === null) {
        motion.bounceAt = now
        send(PET_MOTION_CHANNEL, { kind: 'land', facing })
      }
      const elapsed = now - motion.bounceAt
      applyPosition({ x: position.x, y: motion.plan.landY + bounceOffsetY(elapsed) })
      if (elapsed >= BOUNCE_MS) {
        applyPosition({ x: position.x, y: motion.plan.landY })
        settle('idle')
      }
    }
  }

  function beginFall(): void {
    const area = areaFor(position)
    const { landY } = planLanding(position.y, area)
    // 落点与当前点重合（本来就贴地）也照样走 fall：drop=0 时 evaluateFall 立刻
    // 判落地，接着就是那一下弹跳。提前 settle 会让「贴地放下来」完全没有落地感。
    motion = { kind: 'fall', plan: planFall(position.y, landY, Date.now()), bounceAt: null }
    notifyMotion()
    startTicking()
  }

  function runTo(target: Point): void {
    const area = areaFor(target)
    const clamped = clampIntoWorkArea(target, area)
    const nextFacing = resolveFacing(position, clamped, facing)
    // 目标与当前点重合（连点两下同一个位置）：不播跑步，直接停在原地，
    // 否则会出现「跑 160ms 原地抖」的假动作。
    if (Math.abs(clamped.x - position.x) < 2 && Math.abs(clamped.y - position.y) < 2) {
      facing = nextFacing
      settle('idle')
      return
    }
    facing = nextFacing
    motion = { kind: 'run', plan: planRun(position, clamped, Date.now(), facing) }
    notifyMotion()
    startTicking()
  }

  const host: PetHost = {
    sync: () => ({
      x: position.x,
      y: position.y,
      size: { width: PET_WINDOW_WIDTH, height: PET_WINDOW_HEIGHT },
      state: motion.kind,
      facing,
    }),

    setInteractive: (next: boolean) => {
      if (next === interactive) return
      interactive = next
      if (!petWindow || petWindow.isDestroyed()) return
      try {
        // 命中角色 → 关掉穿透；离开角色 → 立刻恢复穿透，否则这块透明区域会
        // 把桌面/其它窗口的点击吃掉（那正是「桌宠不该抢点击」的反面）。
        petWindow.setIgnoreMouseEvents(!next, { forward: true })
      } catch {
        /* 窗口销毁中 */
      }
    },

    beginDrag: () => {
      if (!petWindow || petWindow.isDestroyed()) return
      const cursor = screen.getCursorScreenPoint()
      motion = { kind: 'drag', offsetX: cursor.x - position.x, offsetY: cursor.y - position.y, moved: false }
      notifyMotion()
      startTicking()
    },

    endDrag: () => {
      if (motion.kind !== 'drag') return
      // 按下去没挪动 = 一次点击（双击的前半下也走这条路），不该掉下来。
      if (!motion.moved) {
        settle('idle')
        return
      }
      beginFall()
    },

    runRandom: () => {
      const area = areaFor(position)
      runTo(randomRunTarget(area))
    },

    runToCursor: () => {
      const cursor = screen.getCursorScreenPoint()
      const area = areaFor(cursor)
      runTo({ x: cursor.x - PET_WINDOW_WIDTH / 2, y: groundYOf(area) })
    },

    perform: (action: PetAct) => send(PET_ACT_CHANNEL, { action }),

    setVisible: (visible: boolean) => {
      if (!petWindow || petWindow.isDestroyed()) return
      if (visible) petWindow.showInactive()
      else petWindow.hide()
    },

    isVisible: () => Boolean(petWindow && !petWindow.isDestroyed() && petWindow.isVisible()),

    destroy: () => destroyPetWindow(log),
  }

  async function boot(): Promise<void> {
    const settings = await getSettingsStore()
    const saved = settings[PET_POSITION_SETTING]
    const savedPoint =
      saved && typeof saved === 'object' && typeof (saved as Point).x === 'number' && typeof (saved as Point).y === 'number'
        ? (saved as Point)
        : null
    position = restorePosition(savedPoint, workAreas(), primaryArea())

    const devServerUrl =
      options.devServerUrl ?? (process.env.VITE_DEV_SERVER_URL ? process.env.VITE_DEV_SERVER_URL : null)

    const win = new BrowserWindow({
      x: position.x,
      y: position.y,
      width: PET_WINDOW_WIDTH,
      height: PET_WINDOW_HEIGHT,
      frame: false,
      transparent: true,
      // Windows 上不给透明背景色会留一层白底；圆角会在透明窗上画出四个暗角。
      backgroundColor: '#00000000',
      hasShadow: false,
      roundedCorners: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      show: false,
      acceptFirstMouse: true,
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        // 见文件头约束 2：不加这条，失焦即降到 1fps。
        backgroundThrottling: false,
      },
    })
    petWindow = win
    petWindowId = win.id
    win.setMenuBarVisibility(false)
    win.setIgnoreMouseEvents(true, { forward: true })
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
    } catch {
      /* 只有部分平台支持 */
    }

    win.once('ready-to-show', () => {
      win.showInactive()
      notifyMotion()
    })

    win.on('closed', () => {
      if (petWindow === win) petWindow = null
      stopTicking()
      if (globalShortcut.isRegistered(PET_RUN_TO_CURSOR_ACCELERATOR)) {
        globalShortcut.unregister(PET_RUN_TO_CURSOR_ACCELERATOR)
      }
      shortcutRegistered = false
    })

    // 显示器拔插 / 分辨率变化：桌宠可能整个落在不存在的屏上，回收回来。
    // 注意不能先写 position 再 applyPosition —— applyPosition 的比较是
    // 「新坐标 == 当前 position 就不 setPosition」，那样窗口会留在原地不动，
    // 内存里却已经算成屏内坐标：桌宠就在屏外待着，直到下次启动才回来。
    const onDisplayChange = () => {
      refreshScreenCache()
      const target = isFullyOffscreen(position, workAreas())
        ? restorePosition(null, workAreas(), primaryArea())
        : position
      applyPosition(target)
    }
    screen.on('display-added', onDisplayChange)
    screen.on('display-removed', onDisplayChange)
    screen.on('display-metrics-changed', onDisplayChange)
    win.on('closed', () => {
      screen.removeListener('display-added', onDisplayChange)
      screen.removeListener('display-removed', onDisplayChange)
      screen.removeListener('display-metrics-changed', onDisplayChange)
    })

    const url = devServerUrl ? `${devServerUrl.replace(/\/$/, '')}/pet.html` : null
    if (url) await win.loadURL(url)
    else await win.loadFile(path.join(__dirname, '../renderer/pet.html'))

    // 快捷键失败（被别的程序占用）不该影响桌宠本体。
    try {
      shortcutRegistered = globalShortcut.register(PET_RUN_TO_CURSOR_ACCELERATOR, () => host.runToCursor())
      if (!shortcutRegistered) log('[pet] Alt+P 已被占用：跑向鼠标位置只能用托盘菜单')
    } catch (error) {
      log(`[pet] 注册 Alt+P 失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  void boot().catch((error: unknown) => {
    log(`[pet] 桌宠窗创建失败: ${error instanceof Error ? error.message : String(error)}`)
  })

  return host
}

function destroyPetWindow(log: (line: string) => void): void {
  if (globalShortcut.isRegistered(PET_RUN_TO_CURSOR_ACCELERATOR)) {
    globalShortcut.unregister(PET_RUN_TO_CURSOR_ACCELERATOR)
  }
  if (!petWindow || petWindow.isDestroyed()) {
    petWindow = null
    return
  }
  const win = petWindow
  petWindow = null
  try {
    win.destroy()
  } catch (error) {
    log(`[pet] 销毁桌宠窗失败: ${error instanceof Error ? error.message : String(error)}`)
  }
}
