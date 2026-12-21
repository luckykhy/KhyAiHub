// khy-canary: Khy-20261102-273-JS10BV0E
// settingsStore — file-backed settings persistence for the main process.
//
// Stores all app settings (locale, theme, data path, toggles, proxy, terminal,
// etc.) in a single settings.json under the BASE dataHome (env/portable/repo/
// homedir chain from keyStore — never the dataPath-diverted effective home:
// settings.json holds the dataPath pointer itself, so it must stay findable at
// boot before the effective home is known). Atomic write + defaults merge; read
// is cached in-memory after first load and invalidated on write.
//
// This replaces the stub handlers in index.ts (ZC-ALIGN-003: "backend wired").

import { promises as fs, existsSync, readFileSync as fsReadFileSync } from 'node:fs'
import path from 'node:path'
import { baseHomeFile, SETTINGS_FILE } from './keyManager/keyStore.ts'

function settingsPath(): string {
  // Base home, NOT the dataPath-diverted effective home (see file header):
  // settings.json holds the dataPath pointer itself, so it must stay findable
  // at boot before the effective home is known.
  return baseHomeFile(SETTINGS_FILE)
}

async function ensureDir(): Promise<void> {
  const dir = path.dirname(settingsPath())
  if (!existsSync(dir)) {
    await fs.mkdir(dir, { recursive: true })
  }
}

// Default settings — mirrors the stub return + ZCode v3.11.2 a11y defaults
const DEFAULTS: Record<string, unknown> = {
  locale: 'system',
  theme: 'dark',
  dataPath: '',
  archiveRetention: '7d',
  autoArchive: true,
  // API 测试记录保留策略（独立于聊天会话的归档设置）。
  // 'off' = 永久保留；'1d' / '3d' / '7d' / '30d' = 自动清理早于该时长的测试记录。
  // 默认 7 天（任务书建议值）。只作用于 kind==='api_test' 的独立记录文件，
  // 物理上不包含普通聊天 —— 见 services/apiTest/apiTestStore.js。
  apiTestRetention: '7d',
  // 自动清理总开关。false = 不自动清理（仍可手动清理）。
  apiTestAutoCleanup: true,
  groupFileChanges: true,
  groupTerminalCommands: true,
  groupExploreTools: true,
  showTodo: false,
  showReasoning: true,
  keepFullModelIO: false,
  autoContinueQuestions: true,
  interactionBehavior: 'queue',
  preventIdleSleep: false,
  hideToTray: false,
  openAtLogin: false,
  notificationSound: true,
  taskNotifications: true,
  autoUpdate: false,
  prereleaseUpdates: false,
  hardwareAcceleration: true,
  customCert: '',
  noProxy: '',
  httpProxy: '',
  enhancedFindGrep: false,
  terminalShell: 'auto',
  terminalFont: '',
  // 内置终端的启动目录（设置 → 终端 → 终端工作目录）。「终端开在哪」的真源在
  // 这里，不在渲染层：新建 PTY 时由 main 侧读它（ptyHost.ts 的 resolveCwd），
  // 渲染层不再传工作区路径 —— 否则同一个问题会有两个答案，改一处另一处不认。
  // 默认留空 = 回落到主进程 process.cwd()（应用从哪启动就从哪开）——不把
  // 任何一台机器的目录树写进源码（RUNTIME-001），要固定开局目录用户在设置里填。
  // 只影响**新**终端会话：已开的 shell 改不了自己的 cwd，不会热切换。
  terminalCwd: '',
  inheritTerminalProfile: true,
  optInExperience: false,
  // Appearance: message body font size consumed via --khy-message-font-size
  // CSS var on <html> (MarkdownRenderer); CUA dispatch interval in ms.
  messageFontSize: '14',
  cuaActionInterval: '500',
  // 品牌背景（外观 → 背景）：内置预设 id / 自定义图片或 GIF 的绝对路径。
  // 渲染层 theme/background.ts 是唯一的读取与写入 DOM 变量处；这里只存选择。
  // 深浅各一套选中项，切主题不会把另一套顶掉；自定义图两套共用同一个路径。
  // 默认「khyos 活场景」：3D 世界实时渲染在桌面背后（webview 托管成品页），
  // 静态预设仍在 theme/background.ts 的预设表里可选。
  desktopBackground: 'khyos-live',
  desktopBackgroundLight: 'khyos-live',
  desktopBackgroundImage: '',
  // Model selection (P3-7②): option id (`<provider>` or `<provider>/<model>`)
  // persisted by the renderer via setSetting; empty string = no selection yet.
  selectedModel: '',
  // Device-local family profile selection. Empty = legacy gateway behavior;
  // only the non-secret profileId crosses IPC (credentials stay in host vault).
  familyProfileId: '',
  // Workspace root chosen via 窗口菜单 → 打开工作区 / 侧栏 添加项目. Empty
  // string = no explicit choice yet, main falls back to process.cwd()
  // (getWorkspaceRoot in index.ts). Single source for the workspace chip, the
  // file tree and workspace:listFiles — one value, no divergent copies.
  desktopWorkspacePath: '',
  // 最近打开的工作空间（[DESIGN-ARCH-125] P-02）：MRU 候选集，上限 8。
  // 它**不是**第二个真源 —— 「当前是哪个工作空间」仍只由 desktopWorkspacePath
  // 回答，本字段只回答「可以切到哪几个」，供卡片/标题栏的选择器列出最近目录，
  // 免去每次切换都弹系统目录框。读取侧（workspace:list）会过滤掉已不存在的
  // 路径：列出来的项必须真的能切过去，不做死链陈列。
  desktopRecentWorkspaces: [],
  // 项目登记（[DESIGN-ARCH-177] §3.1）：数组，每项 { path, name, icon?, color? }。
  // 解决侧栏「项目」tab 的可辨识性崩塌 —— 旧实现拿会话 workspacePath 的**路径末段**
  // 当项目名，于是父目录（D:\Portable → "Portable"）与仓外临时目录
  // （khy-durable-transcript-*）都冒充项目，且同名项目无法区分。
  // path 是分桶键（**精确匹配，非前缀**：登记 D:\a\b 不会让 D:\a\b\c 继承身份）。
  // name 是用户可写的显示名，允许与目录名不同 —— 这是「显示名 ≠ 目录名」的关键。
  // icon / color 可选，缺省即不渲染标识（不给假数据）。
  // ⚠ 消费方是渲染层 shared/sidebarProjectClassify.ts 的三态判定；**不参与**
  // 「当前工作空间是谁」—— 那仍只由 desktopWorkspacePath 回答。
  desktopProjects: [],
  // Agent 模式（Composer 工具行「切换模式」选择器，i18n mode.label.glm.*）：
  // 'confirm' | 'autoEdit' | 'plan' | 'fullAccess'
  // P3-9①：默认对齐 ZCode 实测「完全访问」（mode.label.glm.yolo）；
  // 用户显式切换后经 setSetting 落盘覆盖此默认值。
  desktopAgentMode: 'fullAccess',
  // 桌宠总开关（设置 → 常规 → 桌宠 → 显示桌宠）：false = 桌宠从界面彻底消失，
  // **不再留角标**——2026-11-27 起 × 从「收成 32px 角标」改为完全关闭，角标那套
  // 只有半个「隐藏」，用户要的是「让它没有」。卡片上的 × 与设置页开关写同一个键，
  // 两边永远不会各说各话。位置记忆仍在 localStorage（khy_pet_pos）：重新打开后
  // 桌宠回到上次停留的位置，不会跳回默认锚点。
  desktopPetEnabled: true,
  // 桌宠角色（设置 → 常规 → 桌宠 的三选一）：'female' | 'male' | 'koi'。
  // 真源在这里，不在渲染层的 localStorage —— 否则设置页与桌宠各存一份，
  // 就是 settingsStore 文件头警告的「第二个真源」。
  // 消费方：renderer/components/pet/KhyPet.tsx（角色图、台词、抽签内容）。
  desktopPetCharacter: 'female',
  // 账号用户名（本地模式下没有登录，就是用户自报的名字）。空串 = 用渲染层
  // 的默认名「本地用户」。消费方：消息头用户轮、侧栏与设置页的账号块
  // （renderer/shared/chatIdentity.ts 是唯一的读取层）。
  desktopAccountName: '',
  // 账号头像：原文件的绝对路径（空串 = 侧栏用名字首字母的默认圈）。
  // 渲染层不存副本，只按路径经 fs:readImageDataUrl 取 data URL —— 换头像
  // 只改这一个文件即可；文件被移走时回落到首字母圈，不静默空白。
  // 消费方：renderer/shared/accountAvatar.ts（唯一的读取层）。
  desktopAccountAvatar: '',
  // 自定义桌宠名：填了就用它当消息头里的助手名字（自建桌宠/DIY 命名），
  // 空串 = 按 desktopPetCharacter 从角色表派生「khy · 澪 · 引导者」。
  desktopPetName: '',
  // 桌宠形态：'relief' = 立绘浮雕（定妆照烘出的带厚度浮雕，最像，默认）
  // / 'model' = 真 3D Q 版模型 / 'realistic' = 写实真人 3D 模型（外部 AI 3D 服务出模）。
  // 消费方：renderer/components/pet/KhyPet.tsx（卡片上的形态切换按钮）。
  desktopPetForm: 'relief',
  // 桌宠住在哪：'desktop' = 独立透明置顶窗（默认，能跨窗口跑、能被拖到主窗之外）；
  // 'window' = 主窗口内的悬浮卡片（旧形态，仍在，但不再是默认）。
  // 消费方：main/pet/petWindow.ts（决定起不起独立窗）、AppLayout（决定挂不挂窗内卡片）。
  desktopPetMode: 'desktop',
  // 独立桌宠窗的记忆位置（DIP 左上角）。null = 从未记过，落到主屏右下角的地面上。
  // 真源是 settings.json 而不是 localStorage —— dev 是 http://localhost，
  // 打包态是 file://，两者 localStorage 不同源，dev 拖好的位置 prod 读不到。
  desktopPetPosition: null,
  // Editor binary for 在编辑器中打开 (e.g. "code"). Empty = fall back to
  // KHY_EDITOR env; both empty → the action reports how to configure it.
  desktopEditor: '',
  // Phone serial (adb serial) for the desktop-AI lane. Empty = unset. main fills
  // it into the lane env only when both KHY_AGENTBUS_SERIAL and
  // KHY_PHONE_BRIDGE_SERIAL are blank (env wins; see the dual-env precedence in
  // agentbusProtocol.ts). The hub resolves its config when the window is created,
  // so a new value lands only after the desktop app restarts.
  agentbusSerial: '',
  // 网页版地址（窗口菜单 → 打开网页版）。空 = 本机后端同源地址，端口取自
  // backend serviceDefaults，不在渲染层写死。
  webVersionUrl: '',
  // 干净仓库也显示分支切换入口（设置 → 常规 → 分支）：审查面板头部的
  // BranchSwitcher 原本只在有改动（phase==='ready'）时渲染，干净工作树里用户
  // 看得见分支名却换不了。true = empty 态也渲染（非 git 目录仍只显示空态，
  // 不假装能切）。纯渲染层开关，真源就在本文件；git 面板的 cwd 跟随是另一个
  // 开关（KHY_GIT_PANEL_WORKSPACE_CWD，真源 backend/.env），不在这里。
  gitBranchSwitcherAlwaysVisible: true,
  // Window geometry
  desktopWindowSize: { width: 1216, height: 808, maximized: false },
}

let cache: Record<string, unknown> | null = null
let writeQueue: Promise<void> = Promise.resolve()
let diskRevision: string | null = null

function serializeWrite<T>(operation: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(operation)
  writeQueue = result.then(() => undefined, () => undefined)
  return result
}

// writeQueue 只串行化本进程；两个 KhyOS 实例（或其它进程）同时读-改-写
// settings.json 时仍会丢掉其中一次修改。锁文件用 'wx'（O_EXCL）原子抢占，
// 覆盖所有走本模块的写入者。外部编辑器不认这把锁，见 compareAndSet 的说明。
const LOCK_RETRY_MS = 25
const LOCK_TIMEOUT_MS = 2000
const LOCK_STALE_MS = 10_000

function lockPath(): string {
  return settingsPath() + '.lock'
}

async function acquireSettingsLock(): Promise<Awaited<ReturnType<typeof fs.open>>> {
  const started = Date.now()
  for (;;) {
    try {
      return await fs.open(lockPath(), 'wx')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      // 崩溃的写入者会留下锁文件：够旧就接管。两个等待者可能同时删除，
      // 但 'wx' 仍只放一个进去，另一个继续等。
      try {
        const stat = await fs.stat(lockPath())
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.unlink(lockPath()).catch(() => {})
      } catch {}
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`settings.json 正被另一个进程写入（锁 ${lockPath()} 超过 ${LOCK_TIMEOUT_MS / 1000}s 未释放）：请稍后重试；确认没有其它实例运行时删掉该锁文件`)
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
}

async function withSettingsLock<T>(operation: () => Promise<T>): Promise<T> {
  await ensureDir()
  const handle = await acquireSettingsLock()
  try {
    return await operation()
  } finally {
    await handle.close()
    await fs.unlink(lockPath()).catch(() => {})
  }
}

async function settingsRevision(): Promise<string | null> {
  try {
    return await fs.readFile(settingsPath(), 'utf-8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeSettings(current: Record<string, unknown>): Promise<void> {
  await ensureDir()
  // 临时名带 pid 与时间戳：固定 `.tmp` 会被并发写入者互相踩掉。
  const tmpPath = `${settingsPath()}.${process.pid}.${Date.now()}.tmp`
  const serialized = JSON.stringify(current, null, 2)
  await fs.writeFile(tmpPath, serialized, 'utf-8')
  try {
    await fs.rename(tmpPath, settingsPath())
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {})
    throw error
  }
  cache = current
  try {
    diskRevision = await settingsRevision()
  } catch {
    diskRevision = serialized
  }
}

// Corrupt settings.json must not brick the app: a malformed file used to fall
// back to defaults silently. Keep that lenience for plain reads, but set a
// flag so the first write repairs the file instead of preserving the garbage,
// and surface it once in the console instead of swallowing it.
let corruptSettingsSeen = false

function diskSettings(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fsReadFileSync(settingsPath(), 'utf-8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json 格式无效')
    return { ...DEFAULTS, ...parsed }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS }
    if (!corruptSettingsSeen) {
      corruptSettingsSeen = true
      console.warn(
        `settings.json 无法解析（${(error as Error)?.message || error}），暂用默认值；下次写入会以默认值为底重建该文件`
      )
    }
    return { ...DEFAULTS }
  }
}

export async function getSettingsStore(): Promise<Record<string, unknown>> {
  if (!cache) {
    cache = diskSettings()
    diskRevision = await settingsRevision()
  }
  try {
    const revision = await settingsRevision()
    if (revision !== diskRevision) {
      cache = diskSettings()
      diskRevision = revision
    }
  } catch {
    // Keep the last validated cache available if disk becomes temporarily unreadable.
  }
  return cache
}

export async function getFreshSetting(key: string): Promise<unknown> {
  return serializeWrite(async () => {
    const revision = await settingsRevision()
    if (revision !== diskRevision) {
      cache = diskSettings()
      diskRevision = revision
    }
    return cache?.[key]
  })
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  if (key === 'usageMonthlyTokenLimit' &&
    (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('月 token 阈值无效：请输入不小于 0 的安全整数')
  }
  await serializeWrite(() => withSettingsLock(async () => {
    const current = diskSettings()
    current[key] = value
    await writeSettings(current)
  }))
}

export async function compareAndSetUsageMonthlyTokenLimit(expected: unknown, next: unknown): Promise<{ ok: boolean }> {
  if (next !== undefined && (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0)) {
    throw new Error('月 token 阈值无效：请输入不小于 0 的安全整数')
  }
  return serializeWrite(() => withSettingsLock(async () => {
    const revision = await settingsRevision()
    if (revision !== diskRevision) {
      cache = diskSettings()
      diskRevision = revision
    }
    const current = diskSettings()
    const latestRevision = await settingsRevision()
    if (latestRevision !== revision) {
      return { ok: false }
    }
    if (!Object.is(current.usageMonthlyTokenLimit, expected)) {
      cache = current
      diskRevision = revision
      return { ok: false }
    }
    if (next === undefined) delete current.usageMonthlyTokenLimit
    else current.usageMonthlyTokenLimit = next
    const tmpPath = `${settingsPath()}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmpPath, JSON.stringify(current, null, 2), 'utf-8')
    // 锁只挡得住走本模块的写入者。外部编辑器（不认 .lock）仍可能恰好落在
    // 这里：最后一次比较与 rename 之间。rename 本身是原子的，但「比较磁盘
    // 内容」与「替换」是两步，无法合成一步（Windows 上 rename 会覆盖目标，
    // 也不支持按内容条件替换）。窗口已从「两次完整读 + 写临时文件」缩到一次
    // 读 + 一次 rename；万一被撞上，外部的新内容会被覆盖，这一点无法在纯
    // 文件系统接口下消除，只能尽量缩小。
    if (await settingsRevision() !== latestRevision) {
      await fs.unlink(tmpPath).catch(() => {})
      return { ok: false }
    }
    try {
      await fs.rename(tmpPath, settingsPath())
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {})
      throw error
    }
    cache = current
    diskRevision = await settingsRevision()
    return { ok: true }
  }))
}

export async function getTheme(): Promise<string> {
  const settings = await getSettingsStore()
  return (settings.theme as string) || 'dark'
}

export async function setTheme(mode: string): Promise<void> {
  await setSetting('theme', mode)
}
