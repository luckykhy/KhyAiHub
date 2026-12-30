// khy-canary: Khy-20261102-308-JQHNPKAN
// ── General settings page (ZC-ALIGN-003 §3, a11y s-7 全 28 项) ──
// All item labels/descriptions match ZCode v3.11.2 a11y text exactly.
// State persists via parent's settings/onChange → preload IPC settings:set.
// 字段组件统一来自 ./fields.tsx（本页不再自带副本），文案与设置键一律不动。
import {
  SettingSection,
  ToggleField,
  SelectField,
  RadioField,
  ActionField,
  SaveField,
  PathField,
  TextField,
} from './fields'
import { useEffect, useState } from 'react'
import femaleIdle from '@/assets/pet/khy-pet-female-idle-cutout.png'
import maleIdle from '@/assets/pet/khy-pet-male-idle-cutout.png'
import koiIdle from '@/assets/pet/khy-pet-koi-idle-cutout.png'
import { PET_FORMS, PET_FORM_LONG_LABELS } from '../pet/petForms'
import { hasRealisticAssets } from '../pet/petRealisticAssets'
import {
  ACCOUNT_NAME_SETTING,
  PET_NAME_SETTING,
  DEFAULT_ACCOUNT_NAME,
  broadcastIdentity,
} from '../../shared/chatIdentity'
import { APP_BRAND_NAME } from '../../../shared/brand'

interface GeneralSettingsProps {
  settings: Record<string, unknown>
  onChange: (key: string, value: unknown) => void
}

export function GeneralSettings({ settings, onChange }: GeneralSettingsProps) {
  // git 面板跟随工作区（B2）：真源是 backend/.env 的 KHY_GIT_PANEL_WORKSPACE_CWD，
  // 与 CLI 同一份、不落 settings.json —— 所以这个开关的值经 IPC 直读 .env，不像
  // 本页其它控件那样从 settings props 取。
  const [gitPanelFollow, setGitPanelFollow] = useState(true)
  const [gitPanelCwd, setGitPanelCwd] = useState('')
  const [gitPanelError, setGitPanelError] = useState('')
  // 登录启动是 Windows 登录项：其它平台主进程会拒绝该键，开关也就不该出现。
  const [isWindows, setIsWindows] = useState(false)

  useEffect(() => {
    const api = (window as unknown as { __KHYOS__?: { getPlatform?: () => string } }).__KHYOS__
    setIsWindows(api?.getPlatform?.() === 'win32')
  }, [])

  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: { gitPanelGet?: () => Promise<{ ok: boolean; follow?: boolean; cwd?: string; error?: string }> }
    }).__KHYOS__
    void api?.gitPanelGet?.().then((res) => {
      if (res?.ok) {
        setGitPanelFollow(res.follow !== false)
        setGitPanelCwd(typeof res.cwd === 'string' ? res.cwd : '')
        setGitPanelError('')
      } else {
        setGitPanelError(res?.error || '读取失败')
      }
    }).catch(() => {
      setGitPanelError('读取失败：请重启应用后重试')
    })
  }, [])

  const writeGitPanelFollow = (v: boolean) => {
    const api = (window as unknown as {
      __KHYOS__?: {
        gitPanelSet?: (follow: boolean) => Promise<{ ok: boolean; follow?: boolean; cwd?: string; error?: string }>
        gitPanelGet?: () => Promise<{ ok: boolean; follow?: boolean; cwd?: string; error?: string }>
      }
    }).__KHYOS__
    if (!api?.gitPanelSet) {
      setGitPanelError('开关不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    api.gitPanelSet(v).then((res) => {
      if (res?.ok) {
        setGitPanelFollow(res.follow !== false)
        setGitPanelError('')
        // 回读一次拿新 cwd（开关翻动的下一秒，面板作用的目录就换了）
        void api.gitPanelGet?.().then((s: { ok: boolean; follow?: boolean; cwd?: string; error?: string }) => {
          if (s?.ok && typeof s.cwd === 'string') setGitPanelCwd(s.cwd)
        }).catch(() => {})
      } else {
        setGitPanelError(res?.error || '写入失败，请重试')
      }
    }).catch(() => {
      setGitPanelError('写入失败：请重启应用后重试')
    })
  }

  return (
    <div className="max-w-3xl">
      {/* ── 引导 (ZCode s-7: first section on the General page) ── */}
      <SettingSection title="引导">
        <ToggleField
          label="优化体验"
          description="允许我们将你的对话内容用于优化 Agent 的使用体验。我们保障你的数据隐私安全。"
          enabled={settings.optInExperience === true}
          onChange={(v) => onChange('optInExperience', v)}
        />
        <ActionField
          label="打开引导"
          description="重新打开引导弹窗，查看迁移选项并导入设置。"
          buttonText="打开引导"
          onClick={() => {
            // Same OnboardingDialog event as the 引导 page (D5/s-8 spec).
            window.dispatchEvent(new Event('khy:open-onboarding'))
          }}
        />
      </SettingSection>

      {/* ── 账号 ── */}
      {/* 本地模式没有登录账号，用户名是用户自报的显示名（真源 settings.desktopAccountName，
          空 = 渲染层默认「本地用户」）。消息头用户轮的标签、侧栏与设置页的账号块都读它。 */}
      <SettingSection title="账号">
        <TextField
          label="用户名"
          description="消息头里你这一侧显示的名字。随时可以改，改完已渲染的对话立刻跟着换，不必重开应用。"
          value={(settings[ACCOUNT_NAME_SETTING] as string) || ''}
          placeholder={DEFAULT_ACCOUNT_NAME}
          onChange={(v) => {
            onChange(ACCOUNT_NAME_SETTING, v)
            broadcastIdentity(settings, ACCOUNT_NAME_SETTING, v)
          }}
        />
      </SettingSection>

      {/* ── 分支 ── */}
      {/* 两个开关一个纯渲染（干净仓库也显示分支切换入口，真源 settings.json）、
          一个跨进程（git 面板跟随工作区，真源 backend/.env，与 CLI 同一份）——
          所以前者走 onChange，后者走本地 IPC 状态，不混。 */}
      <SettingSection title="分支">
        <ToggleField
          label="干净仓库也显示分支切换入口"
          description="审查面板头部默认只在有改动时显示分支切换。开启后，工作树干净（无改动）时也能列出、切换、新建分支。"
          enabled={settings.gitBranchSwitcherAlwaysVisible !== false}
          onChange={(v) => onChange('gitBranchSwitcherAlwaysVisible', v)}
        />
        <ToggleField
          label="git 面板跟随工作区"
          description="审查面板的 Git 状态与分支操作作用于设置里的当前工作区；关闭则用应用启动目录（历史行为）。与 CLI 是同一份配置。"
          enabled={gitPanelFollow}
          onChange={writeGitPanelFollow}
        />
        {gitPanelError && (
          <div className="px-5 py-3 text-sm text-destructive">{gitPanelError}</div>
        )}
        {gitPanelCwd && (
          <div className="py-3 flex flex-wrap items-center gap-2 text-xs text-foreground-muted">
            <span className="shrink-0">当前目录</span>
            <code className="font-mono text-[11px] leading-4 px-2 py-0.5 rounded-md bg-input border border-input-border break-all">
              {gitPanelCwd}
            </code>
          </div>
        )}
      </SettingSection>

      {/* ── 桌宠 ── */}
      {/* 角色真源是 settings.json 的 desktopPetCharacter（见 main/settingsStore.ts
          的 DEFAULTS），渲染层不再另存一份。选完顺手广播一个窗口事件，
          万一桌宠此刻挂在工作区里，它能立刻换人，不必等重挂载。 */}
      {/* 桌宠总开关：false 时卡片彻底消失（角标也没有，2026-11-27 起 × 就是
           「完全关闭」）。真源是 settings.json 的 desktopPetEnabled，卡片上的 ×
           写的也是这一个键；改完广播 khy:pet-enabled，挂着的桌宠立刻生效。 */}
      <SettingSection title="桌宠">
        <ToggleField
          label="显示桌宠"
          description="关闭后桌宠从界面完全消失，不留角标；重新打开后它会回到上次停留的位置。桌宠卡片上的 × 与此开关等效。"
          enabled={settings.desktopPetEnabled !== false}
          onChange={(v) => {
            onChange('desktopPetEnabled', v)
            window.dispatchEvent(new CustomEvent('khy:pet-enabled', { detail: v }))
          }}
        />
        <RadioField
          label="桌宠位置"
          description="独立桌面窗：无边框、透明、置顶的小窗，能跑到主窗口之外、被拖到屏幕任何角落，关掉主窗口它也还在。主窗口内：旧的工作区悬浮卡片，只在应用里活动。"
          value={(settings.desktopPetMode as string) || 'desktop'}
          onChange={(v) => {
            onChange('desktopPetMode', v)
            // 主进程照这个键起停独立窗；AppLayout 照同一份广播决定挂不挂卡片。
            window.dispatchEvent(new CustomEvent('khy:pet-mode', { detail: v }))
          }}
          options={[
            { value: 'desktop', label: '独立桌面窗' },
            { value: 'window', label: '主窗口内' },
          ]}
        />
        <RadioField
          label="桌宠角色"
          description="选择悬浮在工作区左下角的桌宠形象。三位角色的性格不同：澪负责引导和陪伴，凯负责疑难和兜底，锦鲤负责好运和每日抽签。随时可以在桌宠卡片上直接切换。"
          value={(settings.desktopPetCharacter as string) || 'female'}
          onChange={(v) => {
            onChange('desktopPetCharacter', v)
            window.dispatchEvent(new CustomEvent('khy:pet-character', { detail: v }))
          }}
          options={[
            { value: 'female', label: '澪 · 引导者', preview: femaleIdle },
            { value: 'male', label: '凯 · 首席工程师', preview: maleIdle },
            { value: 'koi', label: '锦鲤 · 好运使者', preview: koiIdle },
          ]}
        />
        {/* 助手名字：留空则跟随上面的角色自动取名（khy · 名 · 称号）。自建 DIY
            桌宠直接用它的名字填这里，消息头就不再出现「助手」这个产品角色词。 */}
        <TextField
          label="助手名字"
          description="消息头里 AI 这一侧显示的名字。留空则跟随桌宠角色自动取名；自建桌宠或想换个称呼，填什么就显示什么。"
          value={(settings[PET_NAME_SETTING] as string) || ''}
          placeholder="留空则跟随桌宠角色"
          onChange={(v) => {
            onChange(PET_NAME_SETTING, v)
            broadcastIdentity(settings, PET_NAME_SETTING, v)
          }}
        />
        {/* 形态真源同样是 settings.json 的 desktopPetForm（见 main/settingsStore.ts
            的 DEFAULTS）。选完广播 khy:pet-form，工作区里挂着的桌宠立刻换身体。 */}
        <RadioField
          label="桌宠形态"
          description="同一只桌宠的三种身体：立绘浮雕是把定妆照烘成的带厚度浮雕，像素级最像本人（默认）；3D 模型是 Q 版造型，能整圈转；写实真人 3D 是真人比例的模型，需要先生成对应的模型资产。"
          value={(settings.desktopPetForm as string) || 'relief'}
          onChange={(v) => {
            onChange('desktopPetForm', v)
            window.dispatchEvent(new CustomEvent('khy:pet-form', { detail: v }))
          }}
          options={PET_FORMS.map((form) => ({
            value: form,
            label:
              PET_FORM_LONG_LABELS[form] +
              (form === 'realistic' &&
              !hasRealisticAssets('female') &&
              !hasRealisticAssets('male')
                ? '（模型待生成）'
                : ''),
          }))}
        />
      </SettingSection>

      {/* ── 数据 ── */}
      <SettingSection title="数据">
        <PathField
          label="数据存储路径"
          description="应用数据的根目录（默认为用户主目录），修改后会将现有数据复制到新位置。路径后缀 .khy 不可更改。"
          value={(settings.dataPath as string) || ''}
          placeholder="默认：用户主目录"
          onChange={(v) => onChange('dataPath', v)}
        />
        <SelectField
          label="归档保留时长"
          description="任务最后更新时间早于该时长后，才会进入自动归档候选。"
          value={(settings.archiveRetention as string) || '7d'}
          disabled={settings.autoArchive === false}
          onChange={(v) => onChange('archiveRetention', v)}
          options={[
            { value: '7d', label: '7 天后归档' },
            { value: '30d', label: '30 天后归档' },
          ]}
        />
        <ToggleField
          label="自动归档旧任务"
          description="定时扫描最近打开过的工作区，将已完成、无未读、未置顶且超过保留期的任务自动归档。"
          enabled={settings.autoArchive !== false}
          onChange={(v) => onChange('autoArchive', v)}
        />
      </SettingSection>

      {/* ── 消息流分组 ── */}
      <SettingSection title="消息流分组">
        <ToggleField
          label="分组文件更改"
          description="将连续的 Write、Edit 和 ApplyPatch 调用聚合为 Changes 分组。"
          enabled={settings.groupFileChanges !== false}
          onChange={(v) => onChange('groupFileChanges', v)}
        />
        <ToggleField
          label="分组终端命令"
          description="将连续的非只读 Shell 命令聚合为 Terminal 分组。"
          enabled={settings.groupTerminalCommands !== false}
          onChange={(v) => onChange('groupTerminalCommands', v)}
        />
        <ToggleField
          label="分组探索工具"
          description="将连续的读取和搜索工具聚合为 Explore 分组。"
          enabled={settings.groupExploreTools !== false}
          onChange={(v) => onChange('groupExploreTools', v)}
        />
      </SettingSection>

      {/* ── 消息流显示 ── */}
      <SettingSection title="消息流显示">
        <ToggleField
          label="显示待办"
          description="在消息流中展示 Todo 工具卡片。"
          enabled={settings.showTodo === true}
          onChange={(v) => onChange('showTodo', v)}
        />
        <ToggleField
          label="显示思考过程"
          description="在消息流中展示模型的思考内容；关闭后思考块不再显示。"
          enabled={settings.showReasoning !== false}
          onChange={(v) => onChange('showReasoning', v)}
        />
        <ToggleField
          label="完整保留模型 I/O"
          description="保留完整的模型请求和响应，不自动压缩、限制大小或删除旧记录。"
          enabled={settings.keepFullModelIO === true}
          onChange={(v) => onChange('keepFullModelIO', v)}
        />
        <ToggleField
          label="提问自动继续"
          description="开启后，Agent 提问 5 分钟未回答会自动继续；关闭后，当前和后续提问会一直等待你的回答。"
          enabled={settings.autoContinueQuestions !== false}
          onChange={(v) => onChange('autoContinueQuestions', v)}
        />
        <SelectField
          label="交互行为"
          description={`在 ${APP_BRAND_NAME} 运行时将后续操作加入队列，或引导至下一轮工具调用后运行。`}
          value={(settings.interactionBehavior as string) || 'queue'}
          onChange={(v) => onChange('interactionBehavior', v)}
          options={[
            { value: 'queue', label: '队列' },
            { value: 'guide', label: '引导' },
          ]}
        />
      </SettingSection>

      {/* ── 系统行为 ── */}
      <SettingSection title="系统行为">
        <ToggleField
          label="保持电脑运行"
          description="打开后阻止系统因空闲进入休眠（仍可手动睡眠/合盖休眠）。桌面端全局生效。"
          enabled={settings.preventIdleSleep === true}
          onChange={(v) => onChange('preventIdleSleep', v)}
        />
        <ToggleField
          label="关闭窗口时隐藏到托盘"
          description="仅 Windows 生效。点击关闭按钮或关闭窗口快捷键时隐藏窗口，托盘中的退出仍会完全退出应用。"
          enabled={settings.hideToTray === true}
          onChange={(v) => onChange('hideToTray', v)}
        />
        {isWindows && (
          <ToggleField
            label="登录时启动 khyaihub"
            description="Windows 登录后自动启动桌面端；若 Claude Code 槽位需要网关，桌面端会接管并恢复网关。"
            enabled={settings.openAtLogin === true}
            onChange={(v) => onChange('openAtLogin', v)}
          />
        )}
        <ToggleField
          label="通知声音"
          description="通知开启后，可单独关闭任务通知提示音。"
          enabled={settings.notificationSound !== false}
          onChange={(v) => onChange('notificationSound', v)}
        />
        <ToggleField
          label="任务通知"
          description="任务完成、失败或需要确认时发送桌面通知。"
          enabled={settings.taskNotifications !== false}
          onChange={(v) => onChange('taskNotifications', v)}
        />
      </SettingSection>

      {/* ── 更新 ── */}
      <SettingSection title="更新">
        <ToggleField
          label="自动下载并安装更新"
          description="开启后检测到更新会自动开始下载；下载完成后，如有任务正在运行，重启更新前仍会要求确认。"
          enabled={settings.autoUpdate === true}
          onChange={(v) => onChange('autoUpdate', v)}
        />
        <ToggleField
          label="接受提前收到预览版更新"
          description="开启后将最快、提前体验新功能和改进版本，关闭后将随着版本发布节奏获得版本推送更新。"
          enabled={settings.prereleaseUpdates === false}
          onChange={(v) => onChange('prereleaseUpdates', v)}
        />
        <ToggleField
          label="Chrome 硬件加速"
          description="关闭后可规避部分显卡或驱动导致的白屏、闪退、渲染异常。修改后需重启应用生效。"
          enabled={settings.hardwareAcceleration !== false}
          onChange={(v) => onChange('hardwareAcceleration', v)}
        />
      </SettingSection>

      {/* ── 网络与证书 ── */}
      <SettingSection title="网络与证书">
        <SaveField
          label="自定义证书"
          description="可选。填写 PEM 根证书路径后，会作为 NODE_EXTRA_CA_CERTS 注入模型、MCP 与命令工具，并用于渲染层证书校验。修改后需重启应用生效。"
          value={(settings.customCert as string) || ''}
          placeholder="例如 /Users/name/certs/root-ca.pem"
          onChange={(v) => onChange('customCert', v)}
        />
        <SaveField
          label="不使用代理的地址"
          description="匹配这些主机的请求将直连，不经过 HTTP 代理。多个规则用英文逗号分隔。修改后需重启应用生效。"
          value={(settings.noProxy as string) || ''}
          placeholder="例如 localhost,127.0.0.1,::1,.example.com,*.corp.com"
          onChange={(v) => onChange('noProxy', v)}
        />
        <SaveField
          label="HTTP 代理"
          description="模型、MCP、命令工具与应用渲染层的出口流量将经此代理，不读取系统环境变量。留空时这些流量直连，内置浏览器则跟随系统代理设置。修改后需重启应用生效。"
          value={(settings.httpProxy as string) || ''}
          placeholder="留空则内置浏览器跟随系统代理，例如 http://127.0.0.1:7890"
          onChange={(v) => onChange('httpProxy', v)}
        />
      </SettingSection>

      {/* ── 终端 ── */}
      <SettingSection title="终端">
        {/* 终端启动目录。真源是 settings.terminalCwd（main/settingsStore.ts），
            新建 PTY 时由 ptyHost.ts 读它；这里只负责让人能改。此前渲染层把
            工作区路径传给 pty:create，「终端开在哪」于是有两个答案，且没有
            任何 UI 能改 —— 现在收敛到这一个字段。 */}
        <PathField
          label="终端工作目录"
          description="新建内置终端时的启动目录，默认取应用启动时的目录。留空即用默认值。只对新开的终端生效，已经开着的终端不会切换。"
          value={(settings.terminalCwd as string) || ''}
          placeholder="默认：应用启动时的目录"
          onChange={(v) => onChange('terminalCwd', v)}
          onSave={(v) => onChange('terminalCwd', v)}
        />
        <ToggleField
          label="增强 Find 和 Grep"
          description="在新建会话或应用重启后恢复的会话中使用增强 Find 和 Grep。当前会话保持现有设置；Windows 的 Find 保持不变。"
          enabled={settings.enhancedFindGrep === true}
          onChange={(v) => onChange('enhancedFindGrep', v)}
        />
        <SelectField
          label="集成终端 Shell"
          description="仅新会话生效。Windows 下 Bash 工具用此 shell；自动优先 Git Bash，找不到回退 cmd.exe。"
          value={(settings.terminalShell as string) || 'auto'}
          onChange={(v) => onChange('terminalShell', v)}
          options={[
            { value: 'auto', label: '自动选择' },
            { value: 'bash', label: 'Git Bash' },
            { value: 'cmd', label: 'cmd.exe' },
          ]}
        />
        <SaveField
          label="终端字体"
          description={`留空时自动探测系统终端配置；填写后作为 ${APP_BRAND_NAME} 终端的字体覆盖。`}
          value={(settings.terminalFont as string) || ''}
          placeholder="留空自动继承，例如 MesloLGS NF, monospace"
          onChange={(v) => onChange('terminalFont', v)}
        />
        <ToggleField
          label="继承系统终端 Profile"
          description="启动内置终端时尽量继承登录 shell 环境、代理、Kube 变量和本机终端字体。"
          enabled={settings.inheritTerminalProfile !== false}
          onChange={(v) => onChange('inheritTerminalProfile', v)}
        />
      </SettingSection>

      {/* ── 编辑器 ── */}
      {/* desktopEditor 是「在编辑器中打开」用的外部编辑器命令。此前只有
          settingsStore 默认值与主进程消费方、设置页没有入口，而报错文案
          一直让人「到设置 → 常规填写」—— 补上这个缺口，文案指的路走得通。
          留空时该动作回落到内置编辑器（侧边面板的文件选择器）。 */}
      <SettingSection title="编辑器">
        <SaveField
          label="外部编辑器命令"
          description="「在编辑器中打开」使用的编辑器可执行命令（需在 PATH 中，例如 code、cursor、subl）。留空时改用内置编辑器：在侧边面板中直接编辑并保存工作区文件。"
          value={(settings.desktopEditor as string) || ''}
          placeholder="例如 code"
          onChange={(v) => onChange('desktopEditor', v)}
        />
      </SettingSection>

      {/* 四端互跳：窗口菜单的「打开网页版」按这里填的地址打开。留空 = 本机
          后端同源地址（端口取自 serviceDefaults，与后端同一份默认值）。 */}
      <SettingSection title="多端">
        <SaveField
          label="网页版地址"
          description="窗口菜单 →「打开网页版」使用。留空时用本机后端同源地址（端口取后端配置）。部署了独立网页版时填该地址。"
          value={(settings.webVersionUrl as string) || ''}
          placeholder="留空使用本机后端地址，例如 https://khy.example.com"
          onChange={(v) => onChange('webVersionUrl', v)}
        />
      </SettingSection>

      {/* ── 语言 ── */}
      <SettingSection title="语言">
        <SelectField
          label="界面语言"
          description="当前仅提供中文简体；英文界面尚未发布，切换后暂不改变显示语言。"
          value={(settings.locale as string) || 'system'}
          onChange={(v) => onChange('locale', v)}
          // Persist only: no en bundle exists yet (i18n has zh-CN only), so
          // switching language here saves the preference without rerendering.
          // 文案必须如实：此前写「选择应用 UI 的显示语言」，选了 English 界面不变，
          // 是对用户说谎（2026-12-11 UI 审计覆盖面批评）。
          options={[
            { value: 'system', label: '系统默认（中文简体）' },
            { value: 'en', label: 'English（暂未提供）' },
            { value: 'zh-CN', label: '中文简体' },
          ]}
        />
      </SettingSection>
    </div>
  )
}
