// khy-canary: Khy-20261102-315-SY2FKXXC
import { useState, useEffect, useCallback, lazy, Suspense } from 'react'
import { GeneralSettings } from './GeneralSettings'
import { AppearanceSettings } from './AppearanceSettings'
import { McpSettings } from './McpSettings'
import { BrowserSettings, CuaSettings } from './BrowserCuaSettings'
import { UsageSettings } from './UsageSettings'
import { OnboardingSettings } from './OnboardingSettings'
import { OnboardingDialog } from './OnboardingDialog'
import { ListSettingsPage } from './ListSettingsPage'
import { IndexSettingsPage } from './IndexSettingsPage'
import { SkeletonList } from '../ui/Skeleton'
import { PluginSettings } from './PluginSettings'
import { KeyManagerPage, T2Endpoints, type KeyManagerTab } from '../keyManager/KeyManagerPage'
import { khyosApi } from '../../keyManager/api'
import { FamilyVaultPage } from '../familyVault/FamilyVaultPage'
import { WebRemoteControlPanel } from '../remote/WebRemoteControlPanel'
import { FileAssociationSettings } from './FileAssociationSettings'
import { KhyFileAssociationSettings } from './KhyFileAssociationSettings'
import { DeviceNotificationMirrorSettings } from './DeviceNotificationMirrorSettings'
// 视觉预算门按「静态 import 边」计首屏体积（check-core-layers 的重量口径），
// 本页模型清单走动态 import，不进 App.tsx 的静态闭包。
const ClaudeCodeModels = lazy(() =>
  import('./ClaudeCodeModels').then((m) => ({ default: m.ClaudeCodeModels }))
)
import { Icon } from '../ui/Icon'
import { SettingsNavIcon, type SettingsNavIconId } from './SettingsNavIcon'
import { invalidateCodeDisplaySettings } from '../message/useCodeDisplaySettings'
import { useChatIdentity } from '../../shared/chatIdentity'
import { useAccountAvatar } from '../../shared/accountAvatar'
import { errText } from '../../utils/errText'
import { invalidateModelCatalog } from '../../utils/useModelCatalog'
import { APP_BRAND_NAME } from '../../../shared/brand'

// ── Nav structure (mirrors ZCode v3.11.2 a11y s-30/s-42, ZC-ALIGN-003 §1-4) ──
// Full-screen replacement layout: left nav (~240px) + right content scroll area.
// Four semantic groups + 返回工作区 at top + account row at bottom.
// Grouping is purely visual: page ids and deep-link suffixes are unchanged.

interface NavItem {
  id: SettingsNavIconId
  label: string
}
interface NavGroup {
  id: string
  label: string
  items: NavItem[]
}

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'common',
    label: '通用',
    items: [
      { id: 'general', label: '常规' },
      { id: 'appearance', label: '外观' },
      { id: 'models', label: '模型设置' },
      { id: 'fileAssociation', label: '文件关联' },
      { id: 'khyFileAssociation', label: 'KhyOS 文件关联' },
    ],
  },
  {
    id: 'agent',
    label: 'Agent 能力',
    items: [
      { id: 'memory', label: '记忆' },
      { id: 'subagents', label: '子智能体' },
      { id: 'plugins', label: '插件' },
      { id: 'mcp', label: 'MCP 服务器' },
      { id: 'skills', label: '技能' },
      { id: 'commands', label: '命令' },
      { id: 'hooks', label: '钩子' },
    ],
  },
  {
    id: 'extension',
    label: '扩展能力',
    items: [
      { id: 'familyVault', label: '家庭保险库' },
      { id: 'browser', label: '浏览器控制' },
      { id: 'cua', label: '电脑控制' },
      { id: 'remote', label: '移动端远程控制' },
      { id: 'notificationMirror', label: '通知镜像' },
    ],
  },
  {
    id: 'data',
    label: '数据',
    items: [
      { id: 'index', label: '索引库' },
      { id: 'usage', label: '使用统计' },
      { id: 'onboarding', label: '引导' },
    ],
  },
]

type ModelsSectionId = 'cc-routing' | 'km-providers' | 'km-agents' | 'km-health'

// 顶部分页：模型设置不再用左侧二级导航（那会让内容区变窄、还要纵向滚）。
// 「Provider 与密钥」与「端点卡片」合并为「供应商与模型」——参考 ZCode 的
// 供应商列表 + 详情 + 模型列表，模型列表直接可见，不再藏在另一个 tab 里。
const MODEL_SECTIONS: Array<{ id: ModelsSectionId; label: string; hint: string }> = [
  { id: 'cc-routing', label: 'Claude Code', hint: '槽位、模型清单与备份' },
  { id: 'km-providers', label: '供应商与模型', hint: '供应商列表、API Key 与模型列表' },
  { id: 'km-agents', label: 'Agent 应用', hint: '把卡片应用到 Claude Code / OpenCode / Qoder CLI' },
  { id: 'km-health', label: '网关诊断', hint: '上游服务、健康检查与审计' }
]

// Page metadata: title + subtitle for the right pane header (from a11y s-30)
const PAGE_META: Record<string, { title: string; subtitle?: string }> = {
  general: { title: '常规', subtitle: '控制引导、账号、分支与消息流呈现。' },
  appearance: { title: '外观', subtitle: '主题、背景、缩放、代码高亮与字体。' },
  models: { title: '模型设置', subtitle: '按对象管理模型链路：Claude Code 槽位路由、Provider 密钥、端点卡片、Agent 应用与网关诊断。' },
  familyVault: { title: '家庭保险库', subtitle: '本机端到端加密的成员 Profile、密钥与每日软预算。云端同步未配置时仅保存在本机。' },
  browser: { title: '浏览器控制', subtitle: '配置内置浏览器的行为与安全策略。' },
  cua: { title: '电脑控制', subtitle: '配置 Agent 操作电脑的权限与安全边界。' },
  remote: { title: '移动端远程控制', subtitle: '扫码或在手机上打开链接，远程控制当前工作区。' },
  notificationMirror: { title: '通知镜像', subtitle: '查看手机通过出向链路同步到电脑的通知，标记已读或清除；默认关闭，需在手机端授予通知使用权。' },
  fileAssociation: { title: '文件关联', subtitle: '控制本机「打开方式」里的 khyosMarkdown：.md 双击用哪个程序打开。' },
  khyFileAssociation: { title: 'KhyOS 文件关联', subtitle: '控制本机「打开方式」里的 KhyOS Desktop：.json/.yaml/.yml/.toml 双击用哪个程序打开。' },
  memory: { title: '记忆', subtitle: '与终端共用同一份记忆库，存储跨会话的上下文信息。' },
  subagents: { title: '子智能体', subtitle: '管理可委派的子智能体。' },
  plugins: { title: '插件', subtitle: '启用或停用已安装的插件。插件可打包技能、命令、Hooks 和 MCP 服务器。' },
  mcp: { title: 'MCP 服务器', subtitle: '管理 MCP 服务器，配置后可在对话中使用其工具。' },
  skills: { title: '技能', subtitle: '管理 Agent 技能，扩展其能力范围。' },
  commands: { title: '命令', subtitle: '与终端同一批命令：Khy 内置命令只读展示，技能命令发送为提示词，命令插件与本机自定义命令可用 / 触发。' },
  hooks: { title: '钩子', subtitle: '配置 Agent 生命周期事件的处理逻辑。' },
  index: { title: '索引库', subtitle: '管理代码索引库，用于增强 Agent 的代码理解能力。' },
  usage: { title: '使用统计', subtitle: '查看模型用量与 Token 消耗趋势。' },
  onboarding: { title: '引导', subtitle: '重新运行首次引导，或导入已有设置。' },
}

export function SettingsPage() {
  // Deep-link support: #/settings/plugins → start on the 插件 page.
  // #/settings/ccModel 是旧入口，现在落到「模型设置 → Claude Code 槽位与路由」。
  const initialSuffix = window.location.hash.replace(/^#\/settings\/?/, '')
  // 旧深链 #/settings/km-endpoints 已并入「供应商与模型」，落到合并页。
  const [modelsSection, setModelsSection] = useState<ModelsSectionId>(() =>
    initialSuffix === 'km-endpoints' ? 'km-providers' : 'cc-routing'
  )
  // 供应商页的变更计数：密钥池/卡片任一变更都抬一次，让卡片与模型列表重拉。
  const [modelsTick, setModelsTick] = useState(0)
  const bumpModels = useCallback(() => {
    setModelsTick((t) => t + 1)
    invalidateModelCatalog()
  }, [])
  const kmApi = khyosApi()
  const [activePage, setActivePage] = useState(() => {
    if (initialSuffix === 'ccModel') return 'models'
    if (PAGE_META[initialSuffix]) return initialSuffix
    // 人懒设计：没有深链时回到上次停留的设置页，而不是永远从「通用」重来。
    try {
      const saved = window.localStorage.getItem('khy-settings-page')
      if (saved && PAGE_META[saved]) return saved
    } catch {
      /* storage unavailable: fall back to general */
    }
    return 'general'
  })
  useEffect(() => {
    try {
      window.localStorage.setItem('khy-settings-page', activePage)
    } catch {
      /* storage unavailable: preference is best-effort */
    }
  }, [activePage])
  // 账号名真源是 settings.desktopAccountName（见 shared/chatIdentity）。
  // 旧实现把中性名「本地用户」写死两次（这里与侧栏），改名后两处都跟不上。
  const { userName: accountName } = useChatIdentity()
  const accountAvatar = useAccountAvatar()
  const [settings, setSettings] = useState<Record<string, unknown>>({})
  // 读失败与写失败都必须可见：静默的 catch 会让页面拿空配置冒充真实配置、
  // 让失败的开关看起来像保存成功了——那是比报错更贵的撒谎。
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')

  // Load persisted settings on mount (preload IPC: settings:get)
  const loadSettings = useCallback(() => {
    const api = (window as unknown as {
      __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> }
    }).__KHYOS__
    if (!api?.getSettings) {
      setLoadError('设置数据不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    api.getSettings()
      .then((s) => {
        setSettings(s || {})
        setLoadError('')
      })
      .catch((err: unknown) => {
        setLoadError(`设置读取失败：${errText(err)}。请重启应用后重试`)
      })
  }, [])

  useEffect(() => { loadSettings() }, [loadSettings])

  // Persist a single setting key (preload IPC: settings:set)
  const updateSetting = useCallback((key: string, value: unknown) => {
    const previousValue = settings[key]
    const api = (window as unknown as {
      __KHYOS__?: { setSetting?: (k: string, v: unknown) => Promise<void> }
    }).__KHYOS__
    if (!api?.setSetting) {
      // 没有保存通道：不演「已保存」——界面照常响应（用户此刻正看着这个开关），
      // 但把「不会持久化」说清楚，重启后恢复原值的事实也讲明。
      setSaveError('保存失败：preload 未注入 __KHYOS__，该项不会持久化，请重启应用')
      return
    }
    setSettings((p) => ({ ...p, [key]: value }))
    api.setSetting(key, value)
      .then(() => {
        // 落盘完成后再通知消费方重读：「语法高亮 / 行号显示」两个开关的渲染层
        // 消费方在 message 区域（模块级缓存），写完立即 invalidate 才不用重开应用。
        invalidateCodeDisplaySettings()
      })
      .catch((err: unknown) => {
        setSettings((current) => current[key] === value ? { ...current, [key]: previousValue } : current)
        setSaveError(`保存失败：${errText(err)}。该项不会持久化，重启后恢复原值`)
      })
  }, [settings])

  const handleBack = () => {
    window.location.hash = ''
  }

  const meta = PAGE_META[activePage] || { title: activePage }

  return (
    <div className="flex flex-col h-full bg-background">
      {/* OnboardingDialog: mounted once, opens on khy:open-onboarding (D5/s-8).
          打开引导 rows on 常规/引导 pages dispatch that event. */}
      <OnboardingDialog />
      {/* Top bar: ZCode logo + window menu + caption (caption buttons are in TitleBar overlay) */}
      <div className="flex items-center justify-between h-[60px] px-4 border-b border-border flex-shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-foreground">{APP_BRAND_NAME}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleBack}
            className="px-3 py-1.5 text-sm text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors"
          >
            返回工作区
          </button>
        </div>
      </div>

      {/* 读失败 / 写失败都摊在页面最上面：设置页拿空配置冒充真实配置、
          失败的开关看起来像保存成功，是这个页面最贵的两种撒谎。 */}
      {loadError && (
        <div className="mx-4 mt-3 flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-xl">
          <span>{loadError}</span>
          <button
            onClick={loadSettings}
            className="shrink-0 px-2.5 py-1 rounded-lg border border-destructive/30 text-xs hover:bg-destructive/10"
          >
            重试
          </button>
        </div>
      )}
      {saveError && (
        <div className="mx-4 mt-3 flex items-center justify-between gap-3 px-4 py-3 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-xl">
          <span>{saveError}</span>
          <button
            onClick={() => setSaveError('')}
            className="shrink-0 px-2.5 py-1 rounded-lg border border-destructive/30 text-xs hover:bg-destructive/10"
          >
            知道了
          </button>
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        {/* ── Left navigation ── */}
        {/* 窄窗（<1000px）整栏收成 64px，只留自绘标记：条目文字与分组标题隐藏，
            组间改由细分隔线断开；64px 下按钮宽 48px，刚好容 16px 标记居中。 */}
        <nav className="w-[240px] flex-shrink-0 border-r border-border bg-sidebar flex flex-col overflow-hidden max-[1000px]:w-[64px]">
          {/* Top: 返回工作区 */}
          <div className="p-3 border-b border-border max-[1000px]:p-2!">
            <button
              onClick={handleBack}
              title="返回工作区"
              aria-label="返回工作区"
              className="w-full px-3 py-2 text-sm text-left text-foreground/70 hover:text-foreground hover:bg-surface-hover rounded-lg transition-colors duration-150 flex items-center gap-2 max-[1000px]:justify-center max-[1000px]:px-0!"
            >
              <Icon name="chevron-left" size={14} />
              <span className="max-[1000px]:hidden">返回工作区</span>
            </button>
          </div>

          {/* Nav groups (scrollable) */}
          <div className="flex-1 overflow-y-auto px-2 py-2">
            {NAV_GROUPS.map((group, groupIndex) => (
              <div key={group.id} className="mb-5">
                <div className="px-3 mb-1.5 text-[11px] font-semibold tracking-[0.08em] text-foreground-muted max-[1000px]:hidden">
                  {group.label}
                </div>
                {groupIndex > 0 && (
                  <div
                    aria-hidden="true"
                    className="mx-1 my-2 hidden border-t border-border/60 max-[1000px]:block"
                  />
                )}
                <div className="space-y-0.5">
                  {group.items.map((item) => (
                    <NavButton
                      key={item.id}
                      icon={item.id}
                      label={item.label}
                      active={activePage === item.id}
                      onClick={() => setActivePage(item.id)}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>

          {/* Bottom: account chip + 返回工作区 */}
          <div className="border-t border-border p-3 flex items-center gap-2 max-[1000px]:justify-center max-[1000px]:p-2!">
            {/* bg-brand/20 在浅色主题下 brand 为纯黑，圈与字都读成黑；改用
                brand-subtle（低透明品牌面）+ text-brand，浅色下是蓝圈蓝字。
                默认头像就是桌宠立绘（暗底图），底色留着当加载垫。 */}
            <div
              className="w-7 h-7 rounded-full bg-brand-subtle flex items-center justify-center text-xs font-semibold text-brand flex-shrink-0 overflow-hidden"
              title={accountName}
            >
              {accountAvatar.dataUrl ? (
                <img src={accountAvatar.dataUrl} alt="" className="w-full h-full object-cover" />
              ) : (
                // 与侧栏同一套取景：默认立绘放大 1.4 倍，自选头像不缩放。
                <img src={accountAvatar.defaultUrl} alt="" className="w-full h-full object-cover scale-[1.4]" />
              )}
            </div>
            <span className="text-sm font-medium text-foreground truncate flex-1 max-[1000px]:hidden">{accountName}</span>
            <button
              onClick={handleBack}
              className="w-8 h-8 rounded-lg flex items-center justify-center text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors duration-150 flex-shrink-0 max-[1000px]:hidden!"
              title="返回工作区"
              aria-label="返回工作区"
            >
              <Icon name="chevron-left" size={14} />
            </button>
          </div>
        </nav>

        {/* ── Right content area ── */}
        <main className="flex-1 overflow-y-auto">
          {/* Page header — centered column so content doesn't hug the left nav */}
          <div className={`px-8 pt-8 pb-5 mx-auto w-full ${activePage === 'models' || activePage === 'familyVault' ? 'max-w-5xl' : 'max-w-3xl'}`}>
            <h1 className="text-xl font-bold text-foreground">{meta.title}</h1>
            {meta.subtitle && (
              <p className="text-xs text-foreground-muted mt-1.5 leading-[1.6] max-w-[560px]">{meta.subtitle}</p>
            )}
          </div>

          {/* Page content — models 页放宽容器（DESIGN-ARCH-150 §3.1）。
              切页挂 animate-fade-in：200ms 淡入让「同一块面板换了内容」而不是
              瞬间闪切；prefers-reduced-motion 由全局降级块压成静止。 */}
          <div key={activePage} className={`animate-fade-in px-8 pb-16 mx-auto w-full ${activePage === 'models' || activePage === 'familyVault' ? 'max-w-5xl' : 'max-w-3xl'}`}>
            {activePage === 'general' && (
              <GeneralSettings settings={settings} onChange={updateSetting} />
            )}
            {activePage === 'appearance' && (
              <AppearanceSettings settings={settings} onChange={updateSetting} />
            )}
            {activePage === 'models' && (
              <div className="space-y-4">
                {/* 顶部分页：一次只呈现一个分类，内容区占满宽度 */}
                <div role="tablist" className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-border">
                  {MODEL_SECTIONS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={modelsSection === item.id}
                      onClick={() => setModelsSection(item.id)}
                      title={item.hint}
                      className={`px-1 pb-2.5 text-sm transition-colors border-b-2 -mb-px ${
                        modelsSection === item.id
                          ? 'text-foreground font-medium border-brand'
                          : 'text-foreground-muted hover:text-foreground border-transparent'
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>

                {/* 链路说明收进折叠块：需要时再展开，不再每次占掉首屏 */}
                <details className="rounded-xl border border-card-border bg-card px-4 py-2.5 text-xs text-foreground-muted">
                  <summary className="cursor-pointer select-none font-medium text-foreground/85">模型链路说明</summary>
                  <div className="mt-2">
                    Provider 密钥 → 端点卡片（models/defaultModel）→ Claude Code 槽位/路由（ccModels*）
                    → 写入 <code className="text-foreground/80">~/.claude/settings.json</code>；网关应用时使用
                    <code className="text-foreground/80"> api:&lt;poolKey&gt;:&lt;model&gt;</code> 三段路由名（modelsManaged* 契约不变）。
                  </div>
                </details>

                <section className="min-w-0">
                  {modelsSection === 'cc-routing' ? (
                    <Suspense fallback={
                      <div role="status" aria-live="polite" aria-busy="true" className="py-2">
                        <span className="sr-only">正在加载 Claude Code 模型槽位</span>
                        <SkeletonList rows={5} />
                      </div>
                    }>
                      <ClaudeCodeModels />
                    </Suspense>
                  ) : modelsSection === 'km-providers' ? (
                    kmApi ? (
                      <T2Endpoints api={kmApi} embedded showKeyPool tick={modelsTick} onChange={bumpModels} />
                    ) : (
                      <div className="text-sm text-foreground-muted py-8">供应商与模型模块不可用：preload 未就绪，请重启应用</div>
                    )
                  ) : (
                    <div className="border border-card-border rounded-xl overflow-hidden">
                      <KeyManagerPage
                        embedded
                        hideTabs
                        initialTab={modelsSection.replace('km-', '') as KeyManagerTab}
                        onTabChange={(tab) => setModelsSection(`km-${tab}` as ModelsSectionId)}
                      />
                    </div>
                  )}
                </section>
              </div>
            )}
            {activePage === 'familyVault' && <FamilyVaultPage />}
            {activePage === 'browser' && (
              <BrowserSettings settings={settings} onChange={updateSetting} />
            )}
            {activePage === 'cua' && (
              <CuaSettings settings={settings} onChange={updateSetting} />
            )}
            {activePage === 'remote' && <WebRemoteControlPanel />}
            {activePage === 'notificationMirror' && <DeviceNotificationMirrorSettings />}
            {activePage === 'fileAssociation' && <FileAssociationSettings />}
            {activePage === 'khyFileAssociation' && <KhyFileAssociationSettings />}
            {activePage === 'mcp' && <McpSettings />}
            {activePage === 'usage' && <UsageSettings />}
            {activePage === 'onboarding' && (
              <OnboardingSettings settings={settings} onChange={updateSetting} />
            )}
            {/* Pattern B: list pages backed by agentItemStore (P13 real wiring) */}
            {activePage === 'commands' && (
              <ListSettingsPage
                kind="command"
                noun="命令"
                description="与终端同一批命令：下方同时列出 Khy 终端内置命令（只读，含在输入框敲 / 的执行方式）、技能命令（发送为提示词）、命令插件，以及本机自定义命令（.claude/commands）；自定义命令新建后终端以 / 前缀调用。"
                contentLabel="命令内容"
                contentPlaceholder="/ 前缀触发的提示词，支持 $ARGUMENTS 占位符"
              />
            )}
            {activePage === 'hooks' && (
              <ListSettingsPage
                kind="hook"
                noun="钩子"
                description="与终端共用 hooks.json：这里启停的钩子在终端立即生效。"
                contentLabel="钩子脚本"
                contentPlaceholder="事件名 + 处理命令，例如 PreToolUse: node check.js"
              />
            )}
            {activePage === 'skills' && (
              <ListSettingsPage
                kind="skill"
                noun="技能"
                description="与终端共用技能目录（内置 / 项目 / 用户）。"
                contentLabel="技能说明"
                contentPlaceholder="技能的指令内容，保存为技能目录下的 prompt.md"
              />
            )}
            {activePage === 'subagents' && (
              <ListSettingsPage
                kind="subagent"
                noun="子智能体"
                description="与终端共用子智能体目录，内置项只读。"
                contentLabel="配置"
                contentPlaceholder="子智能体的职责描述与提示词"
              />
            )}
            {activePage === 'plugins' && <PluginSettings />}
            {activePage === 'memory' && (
              <ListSettingsPage
                kind="memory"
                noun="记忆"
                description="与终端共用记忆库：这里新增或删除的记忆，终端开新会话时立即可见。"
                contentLabel="记忆内容"
                contentPlaceholder="希望 Agent 跨会话记住的信息"
                installedLabel="记忆库"
                emptyLabel="记忆库为空"
              />
            )}
            {activePage === 'index' && <IndexSettingsPage />}
          </div>
        </main>
      </div>
    </div>
  )
}

// ── Nav button (matches ZCode left nav item style) ──
// 宽度交给父容器的 px-2 + 本项的 w-full：此前写法是 w-full + mx-1 再用内联
// style width:calc(100% - 8px) 覆盖，w-full 被内联样式吃掉成为死类，且组标题
// (px-4) 与条目文字 (mx-1 + px-4) 差 4px，同组标题和条目左缘不齐。
// 激活态：低透明度灰底(bg-selected/50) + 左侧 3px 品牌条 + 图标/文字转品牌色。
// 底与主侧栏的 bg-selected/40 同族，靠 bar 与色彩定位，不再用整圈描边。
function NavButton({
  icon,
  label,
  active,
  onClick,
}: {
  icon: SettingsNavIconId
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={`group relative w-full px-3 py-1.5 text-[13px] text-left transition-colors duration-150 rounded-lg flex items-center gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-offset-2 focus-visible:ring-offset-sidebar max-[1000px]:justify-center max-[1000px]:px-0! ${
        active
          ? 'bg-selected/50 text-brand font-medium'
          : 'text-foreground-muted hover:text-foreground hover:bg-surface-hover'
      }`}
    >
      {active && (
        <span
          aria-hidden="true"
          className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-4 rounded-r-full bg-brand max-[1000px]:hidden"
        />
      )}
      {/* 收窄后没有文字兜底，激活态改由品牌色标记本身提示。 */}
      <SettingsNavIcon
        name={icon}
        size={16}
        className={`flex-shrink-0 ${active ? 'text-brand' : 'text-foreground-subtle group-hover:text-foreground'}`}
      />
      <span className="truncate max-[1000px]:hidden">{label}</span>
    </button>
  )
}

