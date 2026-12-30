﻿// khy-canary: Khy-20261102-274-2KNQ50Q7
import { contextBridge, ipcRenderer } from 'electron'
import { createAmooSecretaryApi } from './amooSecretary'
import { createAgentbusApi } from './agentbus'
import { createEditorApi } from './editor'
import { createFileAssociationApi } from './fileAssociation'

// Phase 0b: 暴露首批 20 个高频 RPC 方法（stub 实现）

const api = {
  // 窗口控制
  minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window:maximize'),
  closeWindow: () => ipcRenderer.invoke('window:close'),
  // F11 / F12：菜单项已随 src/main/menu.ts 退役（[DESIGN-ARCH-125] §5.2 step 4）
  toggleFullScreen: () => ipcRenderer.invoke('window:toggleFullScreen'),
  toggleDevTools: () => ipcRenderer.invoke('devtools:toggle'),

  // 设置读写
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSetting: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
  // Family vault: passphrases/secrets are forward-only request fields. Only the
  // create/recover response can contain a one-time recovery code.
  familyVaultSnapshot: () => ipcRenderer.invoke('familyVault:snapshot'),
  familyVaultCreate: (passphrase: string) => ipcRenderer.invoke('familyVault:create', { passphrase }),
  familyVaultUnlock: (passphrase: string) => ipcRenderer.invoke('familyVault:unlock', { passphrase }),
  familyVaultRecover: (recoveryCode: string) => ipcRenderer.invoke('familyVault:recover', { recoveryCode }),
  familyVaultPersistWrap: () => ipcRenderer.invoke('familyVault:persistWrap'),
  familyVaultLock: () => ipcRenderer.invoke('familyVault:lock'),
  familyVaultSaveProfile: (profile: unknown) => ipcRenderer.invoke('familyVault:saveProfile', { profile }),
  familyVaultSaveKey: (key: unknown) => ipcRenderer.invoke('familyVault:saveKey', { key }),
  familyVaultDeleteRecord: (kind: string, id: string) => ipcRenderer.invoke('familyVault:deleteRecord', { kind, id }),
  familyVaultSetActiveProfile: (id: string) => ipcRenderer.invoke('familyVault:setActiveProfile', { id }),
  familyVaultSync: () => ipcRenderer.invoke('familyVault:sync'),
  // 数据存储路径变更（复制数据 + 写指针，见 main settings:setDataPath）
  setDataPath: (newPath: string) => ipcRenderer.invoke('settings:setDataPath', newPath),

  // 主题
  getTheme: () => ipcRenderer.invoke('theme:get'),
  setTheme: (mode: string) => ipcRenderer.invoke('theme:set', mode),
  onThemeChanged: (cb: (mode: string) => void) => {
    const listener = (_e: unknown, mode: string) => cb(mode)
    ipcRenderer.on('theme:changed', listener)
    return () => ipcRenderer.removeListener('theme:changed', listener)
  },

  // 界面缩放（main 侧 setZoomFactor + 持久化，返回实际生效值）
  setZoomFactor: (factor: number) => ipcRenderer.invoke('zoom:set', factor),

  // 文件系统
  openDirectoryPicker: () => ipcRenderer.invoke('fs:openDirectory'),
  // 附件/图片选择（Composer 添加上下文 → 添加附件 / 上传图片）：真实路径 + 字节数
  // （大小在 main 侧 stat 后带回，渲染层不碰文件系统）
  selectFiles: (filters?: { name: string; extensions: string[] }[]): Promise<{ path: string; size: number }[]> =>
    ipcRenderer.invoke('fs:selectFiles', filters),
  // POST /api/ai/chat 令牌由渲染层自己带；任意路径 fs:readFile/fs:writeFile
  // 孤儿通道已删除（推理层无调用方，且它们是 XSS→任意文件读写的放大器）。
  // 粘贴附件落盘（Composer Ctrl+V）：剪贴板里的文件/图片 → 临时文件 → 真实路径
  saveClipboardFile: (name: string, base64: string): Promise<{ ok: boolean; path?: string; size?: number; error?: string }> =>
    ipcRenderer.invoke('fs:saveClipboardFile', name, base64),
  // 附件图片放大预览：main 读字节并编码为 data URL（渲染层不碰文件系统）
  readImageDataUrl: (path: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> =>
    ipcRenderer.invoke('fs:readImageDataUrl', path),

  // ── 代码查看（codeViewer.*）：四态只读预览 + workspace 文件索引 ──
  codeViewerRead: (filePath: string) => ipcRenderer.invoke('codeViewer:read', filePath),
  // 内置编辑器写通道（viewer 编辑态 Ctrl+S）。main 侧三重约束：文件须已存在、
  // 须在已登记/已展开的工作区内、mtime 基线不符拒写；成功带回新 mtime 作
  // 下一次冲突基线。返回四态：ok / conflict / outsideWorkspace / missing / error。
  codeEditorWrite: (
    filePath: string,
    content: string,
    baseMtimeMs?: number,
  ): Promise<{ ok: boolean; mtimeMs?: number; diskMtimeMs?: number; state?: string; error?: string }> =>
    ipcRenderer.invoke('codeEditor:write', filePath, content, baseMtimeMs),
  workspaceListFiles: (query?: string) => ipcRenderer.invoke('workspace:listFiles', query || ''),
  // 工作区文件树（侧栏 fileTree 视图）：单目录懒加载
  workspaceReadTree: (dirPath?: string, query?: string) =>
    ipcRenderer.invoke('workspace:readTree', dirPath || '', query || ''),

  // AI 网关
  aiSend: (payload: unknown) => ipcRenderer.invoke('ai:send', payload),
  // Mid-turn interjection: forwarded to the host's active tool loop only; it
  // never starts a second concurrent request, so no session_busy race.
  aiInterject: (payload: { text: string }) => ipcRenderer.invoke('ai:interject', payload),
  aiStream: (payload: unknown) => ipcRenderer.invoke('ai:stream', payload),
  // host 流式回调（main → host aiGateway onChunk）
  onAiChunk: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:chunk', listener)
    return () => ipcRenderer.removeListener('ai:chunk', listener)
  },
  onAiResult: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:result', listener)
    return () => ipcRenderer.removeListener('ai:result', listener)
  },
  // 工具循环事件（main ← host runToolUseLoop 的循环级回调）。与 ai.chunk 分开：
  // chunk 是内层 LLM 的文本/思考流，这两条是工具派发与结果，缺了它们
  // 界面只能看到文字，看不到 agent 真的在读写文件。
  onAiToolCall: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:toolCall', listener)
    return () => ipcRenderer.removeListener('ai:toolCall', listener)
  },
  onAiToolResult: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:toolResult', listener)
    return () => ipcRenderer.removeListener('ai:toolResult', listener)
  },
  // 人在环（P1）：agent 请求审批 / 提问（toolUseLoop 的 onControlRequest）。
  // request 统一为 { subtype:'can_use_tool', tool_name, input }；应答按
  // { behavior:'allow' | 'allow-always' | 'deny' } 三态（提问另带 updatedInput.answers）。
  onAiControlRequest: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:controlRequest', listener)
    return () => ipcRenderer.removeListener('ai:controlRequest', listener)
  },
  // canonical collaboration 事件（plan.updated / interaction.resolved / task.completed 等）。
  // 当前只负责可靠广播；没有对应 UI 状态的事件不得被伪装成已展示。
  onAiCollaboration: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:collaboration', listener)
    return () => ipcRenderer.removeListener('ai:collaboration', listener)
  },
  // 回合阶段（[DESIGN-ARCH-225] S1）：host 把后端 turnPhaseTracker 的 snapshot 广播
  // 出来，六处「在跑」表达都读它，不再各自推断。字段
  // { id, phase, label, iteration, maxIterations, toolCalls, toolResults }；
  // 快照不变则 host 不發，渲染层不会因此多渲染。
  onAiTurn: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:turn', listener)
    return () => ipcRenderer.removeListener('ai:turn', listener)
  },
  // 会话状态机（活动超时，默认关）：{ id, state: 'idle'|'running'|'requires_action',
  // from, event }。与 onAiTurn 同型，旧 preload 缺失时调用方应静默降级。
  onAiSessionState: (cb: (data: unknown) => void) => {
    const listener = (_e: unknown, data: unknown) => cb(data)
    ipcRenderer.on('ai:sessionState', listener)
    return () => ipcRenderer.removeListener('ai:sessionState', listener)
  },
  aiControlResponse: (payload: { id: string; requestId: string; response: unknown }) =>
    ipcRenderer.invoke('ai:controlResponse', payload),
  aiAbort: () => ipcRenderer.invoke('ai:abort'),

  // ── 窗口菜单动作（L 区自绘下拉） ──
  openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
  openPath: (dir: string) => ipcRenderer.invoke('app:openPath', dir),
  // 在编辑器中打开（编辑器取 settings.desktopEditor / KHY_EDITOR）
  openInEditor: (target?: string) => ipcRenderer.invoke('app:openInEditor', target),
  // 进程监视器数据（窗口菜单 → 进程监视器）
  processInfo: () => ipcRenderer.invoke('app:processInfo'),
  getBrandingLinks: () => ipcRenderer.invoke('app:brandingLinks'),
  // 网页版地址与安装包入口（本机产物亮出文件，没有产物则开发布页）。四端互跳都走
  // 这两条，渲染层不拼地址、不读文件系统。
  //
  // source 的四种取值对应四种真实来历，渲染层据此把话说清楚（见 TitleBar.openWebVersion）：
  //   settings —— 设置里填的地址，主进程原样返回，不探测不启动（可能是远端机器）
  //   running  —— 本机服务已经在跑（运行时文件或端口身份探测发现，含 vite 漂移后的真实端口）
  //   started  —— 本机服务原本没跑，本次由主进程拉起来了
  //   default  —— 保留的旧取值，当前实现已不再产出
  webVersion: (): Promise<{
    ok: boolean
    url?: string
    source?: 'settings' | 'running' | 'started' | 'default'
    note?: string
    hint?: string
    logFile?: string
    error?: string
  }> => ipcRenderer.invoke('app:webVersion'),
  downloadArtifact: (
    platform: 'android' | 'windows'
  ): Promise<{ ok: boolean; state?: 'local' | 'release' | 'missing'; fileName?: string; filePath?: string; url?: string; error?: string }> =>
    ipcRenderer.invoke('app:downloadArtifact', platform),

  // 会话
  createSession: (workspacePath: string) => ipcRenderer.invoke('session:create', workspacePath),
  listSessions: (limit?: number) => ipcRenderer.invoke('session:list', limit),
  // 会话真实消息流（点侧栏任务 / 重载会话）
  // 返回的 messages 元素含 reasoning（思维链全文字符串，host 侧独立字段，
  // 与拍平后的 content 正文分开）；这里 ipcRenderer.invoke 原样透传不裁剪。
  loadSession: (sessionId: string) => ipcRenderer.invoke('session:messages', sessionId),
  // 统一会话管理：重命名 / 删除走主进程直调 sessionPersistence，与终端共用一份真源。
  renameSession: (sessionId: string, title: string) =>
    ipcRenderer.invoke('session:rename', sessionId, title) as Promise<{
      ok: boolean
      sessionId?: string
      title?: string
      error?: string
    }>,
  deleteSession: (sessionId: string) =>
    ipcRenderer.invoke('session:delete', sessionId) as Promise<{
      ok: boolean
      sessionId?: string
      error?: string
    }>,
  // 会话真源（终端/桌面任意一侧）发生变化 → 列表与当前会话刷新。
  onSessionsChanged: (
    cb: (payload: { sessionIds?: string[]; kind?: string; title?: string; at?: number }) => void,
  ) => {
    const listener = (
      _e: unknown,
      payload: { sessionIds?: string[]; kind?: string; title?: string; at?: number },
    ) => cb(payload || {})
    ipcRenderer.on('khy:sessions-changed', listener)
    return () => ipcRenderer.removeListener('khy:sessions-changed', listener)
  },

  // ── API 测试记录（独立数据面；不污染普通聊天列表）──────────────────
  // 记录存储在 <dataHome>/api-tests/records.json，与 sessions/ 物理分离。
  // 运行测试经 host 的既有 AI Gateway（不新建请求系统）。
  apiTestList: (filter?: Record<string, unknown>) => ipcRenderer.invoke('apiTest:list', filter),
  apiTestRun: (input: { provider: string; model: string; testType?: string; timeoutMs?: number; providerLabel?: string }) =>
    ipcRenderer.invoke('apiTest:run', input),
  apiTestDelete: (ids: string[]) => ipcRenderer.invoke('apiTest:delete', ids),
  apiTestSetImportant: (id: string, important: boolean) =>
    ipcRenderer.invoke('apiTest:setImportant', id, important),
  apiTestSetArchived: (id: string, archived: boolean) =>
    ipcRenderer.invoke('apiTest:setArchived', id, archived),
  apiTestPreviewCleanup: (olderThanMs?: number) =>
    ipcRenderer.invoke('apiTest:previewCleanup', olderThanMs),
  apiTestCleanup: (input?: { olderThanMs?: number }) => ipcRenderer.invoke('apiTest:cleanup', input),
  apiTestSummary: () => ipcRenderer.invoke('apiTest:summary'),
  apiTestSuspects: () => ipcRenderer.invoke('apiTest:suspects'),
  apiTestMarkSession: (sessionId: string, mark: boolean) =>
    ipcRenderer.invoke('apiTest:markSession', sessionId, mark),
  apiTestDeleteSessions: (ids: string[]) => ipcRenderer.invoke('apiTest:deleteSessions', ids),
  // 记录变化广播（侧栏计数 / 页面列表刷新）
  onApiTestsChanged: (cb: () => void) => {
    const listener = () => cb()
    ipcRenderer.on('khy:api-tests-changed', listener)
    return () => ipcRenderer.removeListener('khy:api-tests-changed', listener)
  },

  // ── 智能整理中心（本地规则，零 AI / 零 Token）──────────────────────
  // 扫描只读；应用操作（归档 / 标记测试）先预览再执行；默认归档不删除。
  organizerScan: (input?: { scope?: 'all' | 'project'; projectDir?: string; excludeSessionId?: string }) =>
    ipcRenderer.invoke('organizer:scan', input),
  organizerCancelScan: (scanId?: string) => ipcRenderer.invoke('organizer:cancel-scan', scanId),
  organizerResults: (scanId: string) => ipcRenderer.invoke('organizer:results', scanId),
  organizerPreview: (sessionId: string) => ipcRenderer.invoke('organizer:preview', sessionId),
  organizerApply: (input: {
    op: 'archive' | 'mark_api_test'
    ids: string[]
    origin?: string
    currentSessionId?: string
  }) => ipcRenderer.invoke('organizer:apply', input),
  organizerUndo: (journalId?: string) => ipcRenderer.invoke('organizer:undo', journalId),
  organizerListArchived: () => ipcRenderer.invoke('organizer:list-archived'),
  organizerRestore: (input: { ids: string[] }) => ipcRenderer.invoke('organizer:restore', input),
  organizerDeleteArchived: (input: { ids: string[]; currentSessionId?: string }) =>
    ipcRenderer.invoke('organizer:delete-archived', input),
  organizerGetConfig: () => ipcRenderer.invoke('organizer:get-config'),
  organizerSetConfig: (input: { config?: Record<string, unknown>; autoScan?: string }) =>
    ipcRenderer.invoke('organizer:set-config', input),
  onOrganizerProgress: (cb: (payload: Record<string, unknown>) => void) => {
    const listener = (_e: unknown, payload: Record<string, unknown>) => cb(payload)
    ipcRenderer.on('khy:organizer-progress', listener)
    return () => ipcRenderer.removeListener('khy:organizer-progress', listener)
  },
  onOrganizerScanAvailable: (cb: (payload: Record<string, unknown>) => void) => {
    const listener = (_e: unknown, payload: Record<string, unknown>) => cb(payload)
    ipcRenderer.on('khy:organizer-scan-available', listener)
    return () => ipcRenderer.removeListener('khy:organizer-scan-available', listener)
  },

  // ── 会话分组（[DESIGN-ARCH-183]）────────────────────────────────
  // 分组真源在后端 SQLite；渲染层不缓存第二份，读时 join。
  listSessionGroups: (limit?: number) => ipcRenderer.invoke('sessionGroup:list', limit),
  createSessionGroup: (title: string, color?: string) => ipcRenderer.invoke('sessionGroup:create', title, color),
  updateSessionGroup: (groupId: string, patch: { title?: string; color?: string }) =>
    ipcRenderer.invoke('sessionGroup:update', groupId, patch),
  deleteSessionGroup: (groupId: string) => ipcRenderer.invoke('sessionGroup:delete', groupId),
  moveSessionToGroup: (sessionId: string, groupId: string | null, projectKey?: string) =>
    ipcRenderer.invoke('sessionGroup:move', sessionId, groupId, projectKey),
  reorderSessionGroups: (order: string[]) => ipcRenderer.invoke('sessionGroup:reorder', order),
  importSessionGroups: (groups: unknown[], assignments: Record<string, string>) =>
    ipcRenderer.invoke('sessionGroup:import', groups, assignments),

  // ── 自动化（定时任务）：store 落盘 + 调度 tick + host ai.generate 执行 ──
  automationsList: () => ipcRenderer.invoke('automation:list'),
  automationsCreate: (input: Record<string, unknown>) => ipcRenderer.invoke('automation:create', input),
  automationsUpdate: (id: string, patch: Record<string, unknown>) => ipcRenderer.invoke('automation:update', id, patch),
  automationsDelete: (id: string) => ipcRenderer.invoke('automation:delete', id),
  automationsRunNow: (id: string) => ipcRenderer.invoke('automation:runNow', id),

  // ── 插件设置页：pluginStore registry（已安装/发现两 tab 的正门通道）──
  pluginsList: () => ipcRenderer.invoke('plugin:list'),
  pluginsInstall: (input: Record<string, unknown>) => ipcRenderer.invoke('plugin:install', input),
  pluginsSetEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('plugin:setEnabled', id, enabled),
  pluginsUninstall: (id: string) => ipcRenderer.invoke('plugin:uninstall', id),
  pluginsCheckUpdates: () => ipcRenderer.invoke('plugin:checkUpdates'),
  // 发现 tab：多生态勘察编目（只读）；force=true 跳过服务端 30 分钟缓存。
  pluginsEcoMarket: (force?: boolean) => ipcRenderer.invoke('plugin:ecoMarket', !!force),
  // 发现 tab：按条目的 khy-market/1 安装规格安装/卸载；values 是详情页填的
  // env/header（密钥只在本次调用里传给主进程，不落台账）。
  pluginsMarketInstall: (entry: Record<string, unknown>, values?: Record<string, unknown>) =>
    ipcRenderer.invoke('plugin:marketInstall', entry, values),
  pluginsMarketUninstall: (entry: Record<string, unknown>) =>
    ipcRenderer.invoke('plugin:marketUninstall', entry),

  // ── MCP 设置页：mcpStore 落盘（用户自建服务器）+ plugin:list 宿主区（只读派生）──
  mcpList: () => ipcRenderer.invoke('mcp:list'),
  mcpCreate: (input: { name: string; command: string; enabled?: boolean }) => ipcRenderer.invoke('mcp:create', input),
  mcpSetEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('mcp:setEnabled', id, enabled),
  mcpDelete: (id: string) => ipcRenderer.invoke('mcp:delete', id),
  mcpImport: (rows: unknown) => ipcRenderer.invoke('mcp:import', rows),

  // ── Agent 扩展条目（命令/钩子/技能/子智能体/记忆）— agentItemStore 正门 ──
  agentList: (kind: string) => ipcRenderer.invoke('agent:list', kind),

  // ── khy 斜杠命令面：清单（slash:list，与终端注册表同源）与执行（slash:run）──
  // 通道名与 main/index.ts 的 ipcMain.handle 字面量配对（desktopUiContract D6）。
  slashList: () => ipcRenderer.invoke('slash:list'),
  slashRun: (cmd: string, args?: string) => ipcRenderer.invoke('slash:run', cmd, args || ''),

  agentCreate: (kind: string, input: { name: string; description?: string; content?: string }) =>
    ipcRenderer.invoke('agent:create', kind, input),
  agentSetEnabled: (kind: string, id: string, enabled: boolean) =>
    ipcRenderer.invoke('agent:setEnabled', kind, id, enabled),
  agentDelete: (kind: string, id: string) => ipcRenderer.invoke('agent:delete', kind, id),
  agentImport: (kind: string, rows: unknown) => ipcRenderer.invoke('agent:import', kind, rows),

  // ── 索引库页 — indexStore（磁盘扫描统计）──
  indexList: () => ipcRenderer.invoke('index:list'),
  indexCreate: (input: { name?: string; root?: string }) => ipcRenderer.invoke('index:create', input),
  indexRebuild: (id: string) => ipcRenderer.invoke('index:rebuild', id),
  indexSetEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('index:setEnabled', id, enabled),
  indexDelete: (id: string) => ipcRenderer.invoke('index:delete', id),

  // ── 外部 Agent 迁移（引导弹窗数据迁移向导，D5/s-8）+ 数据根路径只读 ──
  migrationScan: () => ipcRenderer.invoke('migration:scan'),
  migrationImport: (sourceId: string) => ipcRenderer.invoke('migration:import', sourceId),
  getDataHome: () => ipcRenderer.invoke('app:dataHome'),

  // ── 审查面板：只读 Git 状态（main 侧 git status --porcelain -z --branch）──
  gitStatus: () => ipcRenderer.invoke('git:status'),
  // ── Git 分支：列表（只读）与切换/新建（写操作，渲染层先做确认）──
  gitBranchList: () => ipcRenderer.invoke('git:branchList'),
  gitBranchSwitch: (branch: string, opts?: { create?: boolean; force?: boolean }) =>
    ipcRenderer.invoke('git:branchSwitch', branch, opts),

  // Token 用量（后端 tokenUsageService 真源，经 host 桥 CH-2）
  getTokenUsage: () => ipcRenderer.invoke('token:usage'),
  // 用量历史：近 N 日曲线 + 按模型分桶（使用统计页，ZC-ALIGN-001 P13）
  getUsageHistory: (days?: number) => ipcRenderer.invoke('usage:history', days),
  // 用量历史导出 CSV：只传 CSV 字符串，文件名由 main 自拼（渲染层不给路径）。
  exportUsageCsv: (csv: string) => ipcRenderer.invoke('usage:exportCsv', csv),
  usageThresholdPreview: (next: number) => ipcRenderer.invoke('usageThreshold:preview', next),
  usageThresholdApply: (id: string) => ipcRenderer.invoke('usageThreshold:apply', id),
  usageThresholdUndo: (id: string) => ipcRenderer.invoke('usageThreshold:undo', id),
  // 上下文窗口估算（estimateTokens 真源启发式 + 模型上下文窗口真源，P3-5/P3-6）
  estimateContextSize: (text?: string, model?: string) => ipcRenderer.invoke('context:size', text, model),
  // 模型/provider 列表（终端同源采集叶 + presets 静态兜底，P3-7）。
  // T-053：回包带 diagnostics —— 本次采集「隐藏了哪些适配器、为什么」（ notices/
  // hiddenAdapters）、投影合并的重复 id（duplicateIds）、采集失败原因
  // （collectError）、Auto 决策数据（auto，mode-axis 四档明细在这）、host 进程
  // PATH 注入记录（pathInjected）。渲染层经 useModelCatalog 消费；main↔host 的
  // models.listResult 整条透传，无需逐字段接线。
  listModels: () => ipcRenderer.invoke('models:list'),
  // 上次成功采集的模型表（首屏水合）：渲染层先画旧表再等本次采集替换，
  // 冷启动不再对着「0 家」等一轮全量探测（2026-12-10）。
  cachedModels: () => ipcRenderer.invoke('models:cached'),
  // 缓存失效：改 key / 切通道 / 手动刷新后清 host 的 TTL 缓存（与渲染层
  // invalidateModelCatalog 同一口径）。
  invalidateModels: (reason?: string) => ipcRenderer.invoke('models:invalidate', reason),
  // 运行中后台任务计数（P3-6①：host 在途 ai.generate 集合，Composer 按钮数据源）
  backgroundStatus: () => ipcRenderer.invoke('background:status'),
  // 任务监控快照（窗口菜单 → 任务监控）：host 在跑会话/工具 + 文件真源队列，只读
  taskMonitorSnapshot: () => ipcRenderer.invoke('taskMonitor:snapshot'),
  // 电脑控制安全闸生效状态（host env 实读，ZC-ALIGN-002 I11）
  desktopGateGet: () => ipcRenderer.invoke('desktopGate:get'),
  // 命令沙箱（设置 → 电脑控制 → 命令沙箱）：生效态 host 实读消费侧判定；
  // 写入与 CLI /sandbox-toggle 同一个 backend/.env 真源，再推 host 活进程 env
  sandboxGet: () => ipcRenderer.invoke('sandbox:state'),
  sandboxSet: (patch: { mode?: string; vmFallback?: boolean }) =>
    ipcRenderer.invoke('sandbox:set', patch),
  // git 面板跟随工作区（设置 → 常规 → 分支）：真源同为 backend/.env，不落 settings.json
  gitPanelGet: () => ipcRenderer.invoke('gitPanel:state'),
  gitPanelSet: (follow: boolean) => ipcRenderer.invoke('gitPanel:set', follow),

  // ── 开发环境（khy devenv 同源；通道名与 main 的 env:* handle 配对，desktopUiContract D6）──
  // 六组经 host 桥（CH-2）直调后端 dependency 门面；envLastScan 由 main 直读数据家快照。
  envCatalog: () => ipcRenderer.invoke('env:catalog'),
  envScan: () => ipcRenderer.invoke('env:scan'),
  envInstall: (depId: string, version?: string) => ipcRenderer.invoke('env:install', { depId, version }),
  // 清单以字符串透传（main/host 都不解析执行文件内容，校验在后端 previewImport/applyImport）
  envImportPreview: (manifestJson: string) => ipcRenderer.invoke('env:importPreview', manifestJson),
  envImportApply: (manifestJson: string) => ipcRenderer.invoke('env:importApply', manifestJson),
  // main 先取 host 生成的 manifest，再弹系统保存框落盘（渲染层不传路径）
  envExport: () => ipcRenderer.invoke('env:export'),
  envLastScan: () => ipcRenderer.invoke('env:lastScan'),
  // 扫描/安装/导入的进行中进度与收尾（host env.progress / env.jobDone → main 广播）
  onEnvProgress: (cb: (payload: { jobId?: string; progress?: string; items?: unknown[] }) => void) => {
    const listener = (_e: unknown, payload: unknown) => cb((payload || {}) as { jobId?: string; progress?: string; items?: unknown[] })
    ipcRenderer.on('env:progress', listener)
    return () => ipcRenderer.removeListener('env:progress', listener)
  },
  onEnvJobDone: (cb: (payload: { jobId?: string; state?: string; result?: unknown; error?: string }) => void) => {
    const listener = (_e: unknown, payload: unknown) => cb((payload || {}) as { jobId?: string; state?: string; result?: unknown; error?: string })
    ipcRenderer.on('env:jobDone', listener)
    return () => ipcRenderer.removeListener('env:jobDone', listener)
  },

  // ── 真终端 PTY（[DESIGN-ARCH-176] A3）：通道名与 main/index.ts 的 pty:* handle 配对（D6）──
  ptyCreate: (opts?: { cols?: number; rows?: number; cwd?: string }) => ipcRenderer.invoke('pty:create', opts || {}),
  ptyWrite: (id: string, data: string) => ipcRenderer.invoke('pty:write', id, data),
  ptyResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke('pty:resize', id, cols, rows),
  ptyKill: (id: string) => ipcRenderer.invoke('pty:kill', id),
  // main → renderer 数据流（ptyHost 在 create 时的 sender 上 send）
  onPtyData: (cb: (payload: { id: string; data: string }) => void) => {
    const listener = (_e: unknown, payload: { id: string; data: string }) => cb(payload)
    ipcRenderer.on('pty:data', listener)
    return () => ipcRenderer.removeListener('pty:data', listener)
  },
  onPtyExit: (cb: (payload: { id: string; code: number }) => void) => {
    const listener = (_e: unknown, payload: { id: string; code: number }) => cb(payload)
    ipcRenderer.on('pty:exit', listener)
    return () => ipcRenderer.removeListener('pty:exit', listener)
  },

  // 平台信息
  getPlatform: () => process.platform,

  // 版本
  getVersion: () => ipcRenderer.invoke('app:version'),
  // 工作区根目录（main 进程 cwd）
  getWorkspacePath: () => ipcRenderer.invoke('app:workspacePath'),
  // 工作空间选择（[DESIGN-ARCH-125]）：list = 当前根 + 最近打开候选集；
  // open = 带路径直接切（最近打开），不带路径弹系统目录框（打开其他文件夹…）。
  // 切换成功后由渲染层广播 khy:workspace-changed，各消费者按既有约定重新发现根。
  workspaceList: () => ipcRenderer.invoke('workspace:list'),
  workspaceOpen: (target?: string) => ipcRenderer.invoke('workspace:open', target || ''),

  // ── 移动端远程控制（ZC-ALIGN-002 M3）：通道名与 main 的 remote:* handle 配对 ──
  remoteStart: (opts?: { lanEnabled?: boolean }) => ipcRenderer.invoke('remote:start', opts),
  remoteStop: () => ipcRenderer.invoke('remote:stop'),
  remoteStatus: () => ipcRenderer.invoke('remote:status'),
  remoteRefreshQr: () => ipcRenderer.invoke('remote:refreshQr'),
  remoteApprove: (pairingId: string, role: string) => ipcRenderer.invoke('remote:approve', pairingId, role),
  remoteReject: (pairingId: string) => ipcRenderer.invoke('remote:reject', pairingId),
  remoteRevoke: (deviceId: string) => ipcRenderer.invoke('remote:revoke', deviceId),
  // F-10 终端/会话接管：桌面端显式授予或撤销终端写入（输入/中断）；默认拒绝。
  remoteGrantTerminalWrite: (sessionId: string | undefined, allowWrite: boolean) =>
    ipcRenderer.invoke('remote:grantTerminalWrite', sessionId || '', allowWrite === true),
  // 控制对象切到「后端 CLI 会话」时探测本机 bridge（桌面端不代它启动）
  remoteProbeBridge: () => ipcRenderer.invoke('remote:probeBridge'),
  onRemoteEvent: (cb: (payload: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload)
    ipcRenderer.on('remote:event', listener)
    return () => ipcRenderer.removeListener('remote:event', listener)
  },

  // ── 通知镜像（F-06）：手机通知列表走 loopback admin（adminToken 只在主进程），
  // 已读/清除回条；本轮不做远程回复。 ──
  deviceLinkNotifications: (query?: { limit?: number; unread?: boolean }) =>
    ipcRenderer.invoke('deviceLink:notifications', query),
  deviceLinkRead: (input?: { id?: string; ids?: string[]; all?: boolean }) =>
    ipcRenderer.invoke('deviceLink:read', input),
  deviceLinkDismiss: (input?: { id?: string; ids?: string[]; all?: boolean }) =>
    ipcRenderer.invoke('deviceLink:dismiss', input),

  // ── amoo 桥接（桌面端主入口：SidePane 的 amoo 标签）──
  // 只有通道映射：token/端口/HTTP 全在 main（bridge 403 任何带 Origin 的请求）。
  amoonStatus: () => ipcRenderer.invoke('amoon:status'),
  amoonSend: (input: { text: string; openChat?: boolean }) => ipcRenderer.invoke('amoon:send', input),
  amoonInbox: (limit?: number) => ipcRenderer.invoke('amoon:inbox', limit),
  amoonStart: () => ipcRenderer.invoke('amoon:start'),
  amoonStop: () => ipcRenderer.invoke('amoon:stop'),
  // 秘书、「电脑端 AI」与内建编辑器工作台的 API 片段各自随自己的模块走，这里只留四次 spread。
  ...createAmooSecretaryApi(ipcRenderer),
  ...createAgentbusApi(ipcRenderer),
  ...createEditorApi(ipcRenderer),
  ...createFileAssociationApi(ipcRenderer),

  // ── 密钥与端点管理 (DESIGN-ARCH-091 §6, P1) ──
  // 入口①（§5.1）：主窗窗口菜单 / Ctrl+Shift+K 打开独立管理窗口
  openKeyManagerWindow: () => ipcRenderer.invoke('keymanager:openWindow'),
  // 模型管理独立窗口（#/model-manager）：Ctrl+Shift+M / 窗口菜单入口；
  // 侧栏入口走主窗 hash 整屏分支（App.tsx 的 route === 'model-manager'）
  openModelsWindow: () => ipcRenderer.invoke('models:openWindow'),
  // keys
  keysList: () => ipcRenderer.invoke('keys:list'),
  keysAdd: (input: Record<string, unknown>) => ipcRenderer.invoke('keys:add', input),
  keysUpdate: (provider: string, keyId: string, patch: Record<string, unknown>) =>
    ipcRenderer.invoke('keys:update', provider, keyId, patch),
  keysRemove: (provider: string, keyId: string) => ipcRenderer.invoke('keys:remove', provider, keyId),
  keysToggle: (provider: string, keyId: string, enabled: boolean) =>
    ipcRenderer.invoke('keys:toggle', provider, keyId, enabled),
  keysReveal: (provider: string, keyId: string) => ipcRenderer.invoke('keys:reveal', provider, keyId),
  keysImport: () => ipcRenderer.invoke('keys:import'),
  // providers (custom metadata)
  providersList: () => ipcRenderer.invoke('providers:list'),
  providersAdd: (p: Record<string, unknown>) => ipcRenderer.invoke('providers:add', p),
  providersRemove: (id: string) => ipcRenderer.invoke('providers:remove', id),
  // endpoints / models
  endpointsPresets: () => ipcRenderer.invoke('endpoints:presets'),
  endpointsValidate: (input: { endpoint: string; protocol?: string; keyId?: string }) =>
    ipcRenderer.invoke('endpoints:validate', input),
  modelsFetch: (input: { endpoint: string; protocol?: string; key?: string }) =>
    ipcRenderer.invoke('models:fetch', input),
  // models（受管模型列表：卡片 models[]/defaultModel 的派生视图）。
  // 通道名是 models:managed 而非 models:list —— 后者已被 host 转发的模型
  // 选择器数据占用（见上方 listModels），重复注册在 Electron 44.2.0 会抛错。
  // catalog 由 main 按 cardId 解析明文 key，渲染层不传凭据（脱敏方向）。
  modelsManaged: () => ipcRenderer.invoke('models:managed'),
  modelsAdd: (input: { cardId: string; model: string; makeDefault?: boolean }) =>
    ipcRenderer.invoke('models:add', input),
  modelsUpdate: (input: { cardId: string; from: string; to?: string; makeDefault?: boolean }) =>
    ipcRenderer.invoke('models:update', input),
  modelsRemove: (input: { cardId: string; model: string }) => ipcRenderer.invoke('models:remove', input),
  modelsApply: (input: { app: 'claude-code'; cardId: string; model: string; mode: 'proxy' | 'direct' }) =>
    ipcRenderer.invoke('models:apply', input),
  modelsProbe: (input: { cardId: string; model: string }) => ipcRenderer.invoke('models:probe', input),
  modelsCatalog: (input: { cardId: string }) => ipcRenderer.invoke('models:catalog', input),
  // ccmodels（Claude Code 外部清单：Command Code）。与 models:* 不同，
  // 默认端点直连 provider.json；多端点槽位经 khy 网关路由（OpenAI 线自动翻译），
  // 主进程读外部 registry.json 并写 Claude Code 的 settings.json。
  // 返回值不含任何明文 key。
  ccModelsList: () => ipcRenderer.invoke('ccmodels:list'),
  ccModelsApply: (input: { model: string; target?: string }) => ipcRenderer.invoke('ccmodels:apply', input),
  ccModelsBackup: () => ipcRenderer.invoke('ccmodels:backup'),
  ccModelsRestore: (input: { file: string }) => ipcRenderer.invoke('ccmodels:restore', input),
  ccModelsSetKey: (input: { key: string }) => ipcRenderer.invoke('ccmodels:setkey', input),
  ccModelsApplySlot: (input: { slot: string; cardId?: string; provider?: string; model?: string; protocol?: string }) =>
    ipcRenderer.invoke('ccmodels:applyslot', input),
  ccModelsDirect: () => ipcRenderer.invoke('ccmodels:direct'),
  ccModelsAddEndpoint: (input: {
    name: string
    baseUrl: string
    protocol?: string
    key?: string
    models?: string[] | string
    defaultModel?: string
  }) => ipcRenderer.invoke('ccmodels:addendpoint', input),
  ccModelsDetectProtocol: (input: { baseUrl: string; key?: string; keyId?: string; model?: string }) =>
    ipcRenderer.invoke('ccmodels:detectprotocol', input),
  /** 拉取某个端点（卡片 / provider.json 默认端点）同 key 下的模型列表 */
  ccModelsListEndpointModels: (input: { cardId?: string; provider?: string }) =>
    ipcRenderer.invoke('ccmodels:listmodels', input),
  /** 保存后确认槽位可用（最小 16-token 请求；路由槽位经网关） */
  ccModelsVerifySlot: (input: { slot: string }) => ipcRenderer.invoke('ccmodels:verify', input),
  // cards (credential-free)
  cardsList: () => ipcRenderer.invoke('cards:list'),
  cardsAdd: (input: Record<string, unknown>) => ipcRenderer.invoke('cards:add', input),
  cardsUpdate: (cardId: string, patch: Record<string, unknown>) =>
    ipcRenderer.invoke('cards:update', cardId, patch),
  cardsRemove: (cardId: string) => ipcRenderer.invoke('cards:remove', cardId),
  // agents (Mode B 一键激活)
  agentsMatrix: () => ipcRenderer.invoke('agents:matrix'),
  agentsDiscover: () => ipcRenderer.invoke('agents:discover'),
  agentsApply: (input: { app: string; cardId: string; mode: 'proxy' | 'direct' }) =>
    ipcRenderer.invoke('agents:apply', input),
  agentsRevert: (app: string) => ipcRenderer.invoke('agents:revert', app),
  // proxy
  proxyStatus: () => ipcRenderer.invoke('proxy:status'),
  proxyStart: () => ipcRenderer.invoke('proxy:start'),
  proxyStop: () => ipcRenderer.invoke('proxy:stop'),
  // upstream (Amoo native + phone bridge + OpenClaw gateway)
  upstreamStatus: () => ipcRenderer.invoke('upstream:status'),
  upstreamStart: (input?: { target?: 'local' | 'phone' | 'gateway' | 'all' }) =>
    ipcRenderer.invoke('upstream:start', input || {}),
  upstreamStop: (input?: { target?: 'local' | 'phone' | 'gateway' | 'all' }) =>
    ipcRenderer.invoke('upstream:stop', input || {}),
  upstreamDiagnose: () => ipcRenderer.invoke('upstream:diagnose'),
  // health / audit
  healthProbe: (input?: { keyId?: string }) => ipcRenderer.invoke('health:probe', input || {}),
  healthAuditList: (limit?: number) => ipcRenderer.invoke('health:audit-list', limit),
  healthAuditExport: (dest: string) => ipcRenderer.invoke('health:audit-export', dest),
  // 独立桌宠窗（renderer/pet/）：只开这一组，主窗口用不到它。
  // 通道名与主进程侧 src/main/pet/petIpc.ts 的 PET_CHANNELS 逐字一致。
  pet: {
    sync: () => ipcRenderer.invoke('pet:sync'),
    /** true = 指针压在角色像素上（关掉穿透），false = 恢复穿透 */
    setInteractive: (interactive: boolean) => ipcRenderer.invoke('pet:set-interactive', interactive),
    dragStart: () => ipcRenderer.invoke('pet:drag-start'),
    dragEnd: () => ipcRenderer.invoke('pet:drag-end'),
    runRandom: () => ipcRenderer.invoke('pet:run-random'),
    runToCursor: () => ipcRenderer.invoke('pet:run-cursor'),
    /** 主进程广播的位移事实；返回取消订阅函数 */
    onMotion: (callback: (payload: { kind: string; facing: 1 | -1 }) => void) => {
      const handler = (_event: unknown, payload: { kind: string; facing: 1 | -1 }) => callback(payload)
      ipcRenderer.on('pet:motion', handler)
      return () => ipcRenderer.off('pet:motion', handler)
    },
    /** 托盘菜单点名的表演；同样返回取消订阅函数 */
    onAct: (callback: (payload: { action: string }) => void) => {
      const handler = (_event: unknown, payload: { action: string }) => callback(payload)
      ipcRenderer.on('pet:act', handler)
      return () => ipcRenderer.off('pet:act', handler)
    }
  }
}

contextBridge.exposeInMainWorld('__KHYOS__', api)


