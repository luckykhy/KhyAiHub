// khy-canary: Khy-20261102-307-PGXTQKAV
// ── 浏览器控制 settings page (ZC-ALIGN-002 I6, browser 41 keys) ──
// ── 电脑控制 settings page (ZC-ALIGN-002 I11, cuaPermission 28 keys) ──
// 电脑控制页每个控件走真实后端链路：写入设置键 → main 转发 host 进程改写
// 自己的 env（KHY_DESKTOP_CONTROL / KHY_DESKTOP_MAX_ACTUATIONS /
// KHY_COMPUTER_USE_ALLOWED_APPS）→ 后端 desktopControl/safetyGate 每次
// 授权调用重读 env，下一次操作立即生效。fail-closed：缺省 off。
import { errText } from '../../utils/errText'
import { useState, useEffect, useCallback } from 'react'
import { SettingSection, ToggleField, SelectField, TextField } from './fields'

interface SettingsProps {
  settings: Record<string, unknown>
  onChange: (key: string, value: unknown) => void
}

interface DesktopGateState {
  mode: string
  budget: string | null
  allowedApps: string
}

type DesktopGateResponse = {
  ok: boolean
  gate?: DesktopGateState | null
  error?: string
}

// 命令沙箱：生效态由 host 实读消费侧 toolSandbox.isOsSandboxEnabled() 回传（规划叶
// resolveSandboxState 在 win32+auto 与消费侧相反，不能用作回显真源）。真源是
// backend/.env 的 KHY_OS_SANDBOX / KHY_VM_FALLBACK，与 CLI /sandbox-toggle 同一份，
// 所以本页这两个控件不走 settings.json，拨动即经 IPC 落 .env。
interface SandboxState {
  effective: boolean
  flag: string
  platform: string
  backend: string
  backendAvailable: boolean
  vmFallback: boolean
}

type SandboxResponse = {
  ok: boolean
  sandbox?: SandboxState | null
  error?: string
}

// auto/on/off 与 sandboxToggleState.normalizeSandboxFlag 的归一同口径；flag 回传
// 'true'|'false'|'auto'，映射到控件值 on/off/auto。
const SANDBOX_MODE_OPTIONS = [
  { value: 'auto', label: '自动（跟随平台）' },
  { value: 'on', label: '开启（显式包裹）' },
  { value: 'off', label: '关闭（不包裹）' },
]

function sandboxModeValue(s: SandboxState | null): string {
  if (!s) return 'auto'
  if (s.flag === 'true') return 'on'
  if (s.flag === 'false') return 'off'
  return 'auto'
}

function sandboxBackendLabel(s: SandboxState): string {
  const name =
    s.platform === 'linux' ? 'bubblewrap' : s.platform === 'darwin' ? 'Seatbelt' : s.platform === 'win32' ? 'Windows Job Object' : '无'
  if (s.platform === 'win32') {
    // toolSandbox.js:277-279 的纪律：auto 不宣称隔离，只有显式开启才包裹。
    return s.effective ? `${name}（已包裹）` : `${name}（auto 模式不宣称隔离，需选「开启」）`
  }
  return s.backendAvailable ? name : `${name}（未检测到依赖，沙箱不生效）`
}

function sandboxHint(s: SandboxState): string {
  if (s.flag === 'false') return '已显式关闭：命令不经沙箱直接执行。'
  if (s.platform === 'win32') {
    return 'Windows 上 auto 模式不隔离：选「开启」显式包裹，或在「允许无隔离降级」里接受 vm 降级（不是安全边界）。'
  }
  return `平台后端不可用：安装 ${s.platform === 'linux' ? 'bubblewrap' : 'Seatbelt'} 后沙箱才会生效。`
}

// ── 浏览器控制 ──
export function BrowserSettings({ settings, onChange }: SettingsProps) {
  return (
    <div className="max-w-3xl">
      <SettingSection title="内置浏览器">
        <ToggleField
          label="启用内置浏览器"
          description="在侧边面板中使用内置浏览器浏览网页，支持 JavaScript 对话框拦截。"
          enabled={settings.browserEnabled !== false}
          onChange={(v) => onChange('browserEnabled', v)}
        />
        <ToggleField
          label="自动拦截弹窗"
          description="自动拦截网页的 alert/confirm/prompt 对话框，转由应用处理。"
          enabled={settings.browserDialogIntercept !== false}
          onChange={(v) => onChange('browserDialogIntercept', v)}
        />
      </SettingSection>

      <SettingSection title="代理">
        <ToggleField
          label="跟随系统代理"
          description="内置浏览器跟随系统代理设置。关闭后使用常规设置中的 HTTP 代理。"
          enabled={settings.browserFollowSystemProxy === true}
          onChange={(v) => onChange('browserFollowSystemProxy', v)}
        />
      </SettingSection>

      <SettingSection title="安全">
        <ToggleField
          label="阻止不安全内容"
          description="阻止混合内容页面中的不安全（HTTP）资源加载。"
          enabled={settings.blockInsecureContent !== false}
          onChange={(v) => onChange('blockInsecureContent', v)}
        />
      </SettingSection>
    </div>
  )
}

// ── 电脑控制 ──
// 后端 safetyGate 授权光谱（off/ask/on/strict）逐档暴露；每次写入经
// settings:set 持久化并由 main 实时推送到 host env。页面同时从 host
// 实读生效状态展示（desktopGateGet），不渲染端自报。
const CUA_MODE_OPTIONS = [
  { value: 'off', label: '关闭（默认）' },
  { value: 'ask', label: '每次操作前确认' },
  { value: 'on', label: '允许（自动执行）' },
  { value: 'strict', label: '严格审批' },
]

function gateModeLabel(mode: string | undefined): string {
  const hit = CUA_MODE_OPTIONS.find((o) => o.value === mode)
  return hit ? `${hit.label}（${hit.value}）` : '关闭（off，fail-closed）'
}

export function CuaSettings({ settings, onChange }: SettingsProps) {
  const [gate, setGate] = useState<DesktopGateState | null>(null)
  const [gateError, setGateError] = useState('')
  const [gateLoading, setGateLoading] = useState(true)
  const [sandbox, setSandbox] = useState<SandboxState | null>(null)
  const [sandboxError, setSandboxError] = useState('')
  const [sandboxLoading, setSandboxLoading] = useState(true)

  const loadGate = useCallback(() => {
    const api = (window as unknown as {
      __KHYOS__?: { desktopGateGet?: () => Promise<DesktopGateResponse> }
    }).__KHYOS__
    if (!api?.desktopGateGet) {
      setGateError('安全闸状态不可用：preload 未注入 __KHYOS__，请重启应用')
      setGateLoading(false)
      return
    }
    setGateLoading(true)
    api.desktopGateGet().then((res) => {
      if (res?.ok && res.gate) {
        setGate(res.gate)
        setGateError('')
      } else {
        setGateError(res?.error || '安全闸状态读取失败：host 未返回数据，请重启应用')
      }
      setGateLoading(false)
    }).catch((err: unknown) => {
      setGateError(`安全闸状态读取失败：${errText(err)}。若持续失败请重启应用`)
      setGateLoading(false)
    })
  }, [])

  useEffect(() => { loadGate() }, [loadGate])

  const loadSandbox = useCallback(() => {
    const api = (window as unknown as {
      __KHYOS__?: { sandboxGet?: () => Promise<SandboxResponse> }
    }).__KHYOS__
    if (!api?.sandboxGet) {
      setSandboxError('沙箱状态不可用：preload 未注入 __KHYOS__，请重启应用')
      setSandboxLoading(false)
      return
    }
    setSandboxLoading(true)
    api.sandboxGet().then((res) => {
      if (res?.ok && res.sandbox) {
        setSandbox(res.sandbox)
        setSandboxError('')
      } else {
        setSandboxError(res?.error || '沙箱状态读取失败：host 未返回数据，请重启应用')
      }
      setSandboxLoading(false)
    }).catch((err: unknown) => {
      setSandboxError(`沙箱状态读取失败：${errText(err)}。若持续失败请重启应用`)
      setSandboxLoading(false)
    })
  }, [])

  useEffect(() => { loadSandbox() }, [loadSandbox])

  // 拨动即写 .env（与 CLI 同一真源）再回读生效态——回显的是写完之后的结果，
  // 不是拨动前的旧值。
  const writeSandbox = useCallback((patch: { mode?: string; vmFallback?: boolean }) => {
    const api = (window as unknown as {
      __KHYOS__?: { sandboxSet?: (p: { mode?: string; vmFallback?: boolean }) => Promise<{ ok: boolean; error?: string }> }
    }).__KHYOS__
    if (!api?.sandboxSet) {
      setSandboxError('沙箱开关不可用：preload 未注入 __KHYOS__，请重启应用')
      return
    }
    api.sandboxSet(patch).then((res) => {
      if (res?.ok) loadSandbox()
      else setSandboxError(res?.error || '沙箱开关写入失败，请重试')
    }).catch((err: unknown) => {
      setSandboxError(`沙箱开关写入失败：${errText(err)}`)
    })
  }, [loadSandbox])

  return (
    <div className="max-w-3xl">
      {gateError && (
        <div className="mb-4 px-4 py-3 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-xl">
          {gateError}
        </div>
      )}
      {sandboxError && (
        <div className="mb-4 px-4 py-3 text-sm text-destructive bg-destructive/10 border border-destructive/20 rounded-xl">
          {sandboxError}
        </div>
      )}

      <SettingSection title="权限总闸">
        <SelectField
          label="电脑控制模式"
          description="后端 safetyGate 授权光谱。关闭（默认）时屏幕捕获与鼠标键盘操作全部硬拒绝；修改后实时写入 host 进程的 KHY_DESKTOP_CONTROL。"
          value={(settings.cuaDesktopControlMode as string) || 'off'}
          onChange={(v) => onChange('cuaDesktopControlMode', v)}
          options={CUA_MODE_OPTIONS}
        />
        <TextField
          label="信任区域白名单"
          description="逗号分隔的应用名。白名单内应用的风险降一档，其余操作仍按模式审批；清空表示不设信任区域。"
          value={(settings.cuaAllowedApps as string) || ''}
          placeholder="例如 记事本,Calculator"
          onChange={(v) => onChange('cuaAllowedApps', v)}
        />
      </SettingSection>

      <SettingSection title="执行安全">
        <TextField
          label="单会话操作数上限"
          description="单个会话的鼠标键盘操作数达到上限后自动熔断吊销，防止失控循环；留空使用后端默认 500。"
          value={(settings.cuaMaxActuations as string) || ''}
          placeholder="500（后端默认）"
          onChange={(v) => onChange('cuaMaxActuations', v)}
        />
      </SettingSection>

      {/* 命令沙箱与上面的「权限总闸」是同构的 Agent 执行安全闸，故并列在本页而非
          拆到「常规」——「Agent 能对这台机器做什么」的开关不分裂在两个页面。
          真源是 backend/.env（与 CLI /sandbox-toggle 同一文件），不落 settings.json。 */}
      <SettingSection title="命令沙箱">
        <SelectField
          label="OS 命令沙箱"
          description="Agent 执行的每条 shell 命令是否被操作系统沙箱包裹（Linux bubblewrap / macOS Seatbelt / Windows Job Object）。与 CLI 的 /sandbox-toggle 是同一个开关，改这里等于改同一份配置。"
          value={sandboxModeValue(sandbox)}
          onChange={(v) => writeSandbox({ mode: v })}
          options={SANDBOX_MODE_OPTIONS}
        />
        <ToggleField
          label="允许无隔离降级（vm）"
          description="没有 OS 沙箱后端可用时，允许降级到进程内 vm 执行。注意：这不是安全边界（Node vm 不是安全机制），只在明确接受该代价时开启。"
          enabled={sandbox?.vmFallback === true}
          onChange={(v) => writeSandbox({ vmFallback: v })}
        />
        <div className="py-4 text-sm text-foreground/70">
          {sandboxLoading && !sandbox ? (
            <span>读取沙箱生效状态…</span>
          ) : sandbox ? (
            <div className="flex flex-col gap-1.5">
              <span>生效态：{sandbox.effective ? '✓ 生效' : '✗ 未生效'}</span>
              <span>当前开关值：KHY_OS_SANDBOX={sandbox.flag}</span>
              <span>平台后端：{sandboxBackendLabel(sandbox)}</span>
              {!sandbox.effective && <span className="text-foreground-muted">{sandboxHint(sandbox)}</span>}
            </div>
          ) : (
            <span>暂无数据</span>
          )}
          <button
            onClick={loadSandbox}
            className="mt-2 text-xs text-foreground-muted hover:text-foreground transition-colors"
          >
            刷新
          </button>
        </div>
        <div className="py-3 text-xs text-foreground-muted">
          代码执行、元工具、网关日志租界、Docker 沙箱这四个能力开关默认关闭，需在 CLI 侧启用，本页不重复暴露。
        </div>
      </SettingSection>

      <SettingSection title="后端生效状态（host 实读）">
        <div className="py-4 text-sm text-foreground/70">
          {gateLoading && !gate ? (
            <span>读取 host 安全闸生效状态…</span>
          ) : gate ? (
            <div className="flex flex-col gap-1.5">
              <span>授权模式：{gateModeLabel(gate.mode)}</span>
              <span>单会话操作上限：{gate.budget ? `${gate.budget} 次` : '500 次（后端默认）'}</span>
              <span>信任区域：{gate.allowedApps || '未设置'}</span>
            </div>
          ) : (
            <span>暂无数据</span>
          )}
          <button
            onClick={loadGate}
            className="mt-2 text-xs text-foreground-muted hover:text-foreground transition-colors"
          >
            刷新
          </button>
        </div>
      </SettingSection>
    </div>
  )
}
