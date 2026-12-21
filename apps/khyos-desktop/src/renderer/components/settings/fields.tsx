// khy-canary: Khy-20261102-317-0R8KGCDZ
// ── 设置页字段组件（单一定义）──
// 此前 SettingSection / ToggleField / SelectField / RadioField / ActionField
// （另有 SaveField / PathField / TextField）在 AppearanceSettings、GeneralSettings、
// BrowserCuaSettings、OnboardingSettings 四处逐字复制，样式必然随时间漂移。
// 现全部收敛到本文件，四个页面改为 import——改一行四页同步生效。
//
// 视觉基线以原 AppearanceSettings 版本为准，其余三处逐个 diff 核对后并入
// （GeneralSettings 的 SelectField 多一个 disabled、SaveField/PathField，
// BrowserCuaSettings 的 TextField 提交时机在 blur）。
// 交互口径统一按设计稿 §2.4：微反馈 120–150ms，缓动走 transition 默认 ease-out；
// prefers-reduced-motion 由 globals.css 的全局降级块兜底。
import type { ReactNode } from 'react'
import { useState, useEffect, useCallback, useRef } from 'react'
import { Icon } from '../ui/Icon'

// 焦点环：面板底色上偏移，保证蓝环与底之间有一圈 card 色（§2.1 焦点环 ≥3:1）
const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-offset-2 focus-visible:ring-offset-card'

// 行布局：所有「左文案 + 右控件」的行共用，保证同一设置页内行高/间距一致
function FieldRow({ label, description, children }: {
  label: string
  description: string
  children: ReactNode
}) {
  return (
    <div className="flex items-center justify-between py-3.5 gap-4">
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold text-foreground">{label}</div>
        <div className="text-xs text-foreground-muted mt-1 leading-[1.6] max-w-[480px]">{description}</div>
      </div>
      {children}
    </div>
  )
}

// 文案在上、控件在下的布局（单选组、输入框、路径/保存等）
function FieldBlock({ label, description, children }: {
  label: string
  description: string
  children: ReactNode
}) {
  return (
    <div className="py-3.5">
      <div className="text-sm font-semibold text-foreground mb-1">{label}</div>
      <div className="text-xs text-foreground-muted mb-3 leading-[1.6] max-w-[480px]">{description}</div>
      {children}
    </div>
  )
}

const TEXT_INPUT =
  'bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-foreground-muted focus:outline-none focus:border-input-border-focused'

// 次要按钮（幽灵键）：ActionField / PathField 与「文件关联」页共用。
// 导出而非复制——四页各抄一份类字符串正是本文件要消灭的漂移。
export const GHOST_BUTTON =
  'px-4 py-2 text-sm font-medium rounded-lg transition duration-150 flex-shrink-0 border border-card-border text-foreground/70 hover:text-foreground hover:bg-brand/10 hover:border-brand/40 active:scale-[0.98] ' +
  FOCUS_RING

// 主色按钮（注册类正向动作）与危险按钮（注销类逆向动作）：
// 口径见 PluginSettings / WebRemoteControlPanel 的既有用法。
export const PRIMARY_BUTTON =
  'px-4 py-2 text-sm font-medium rounded-lg transition duration-150 flex-shrink-0 bg-brand/10 text-brand hover:bg-brand/20 ' +
  FOCUS_RING

export const DANGER_BUTTON =
  'px-4 py-2 text-sm font-medium rounded-lg transition duration-150 flex-shrink-0 bg-destructive/15 text-destructive hover:bg-destructive/25 ' +
  FOCUS_RING

// ── 分区 ──
export function SettingSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-6">
      <h3 className="text-[13px] font-semibold text-foreground mb-2.5 px-1">{title}</h3>
      <div className="bg-card border border-card-border rounded-2xl px-5 divide-y divide-card-border">
        {children}
      </div>
    </div>
  )
}

// ── 开关 ──
// 轨道 40×22、拇指 18，热区经 after 扩到 48×30（保证 ≥24px 触控目标）；
// 开态走 --color-brand，关态 foreground/20，拇指固定白色在两套底色上都有边界。
export function ToggleField({ label, description, enabled, onChange, disabled = false }: {
  label: string
  description: string
  enabled: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <FieldRow label={label} description={description}>
      <button
        onClick={() => !disabled && onChange(!enabled)}
        aria-label={label}
        disabled={disabled}
        className={`relative w-10 h-[22px] rounded-full transition duration-150 flex-shrink-0 cursor-pointer hover:opacity-90 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed after:absolute after:-inset-1 after:rounded-full after:content-[''] ${FOCUS_RING} ${
          enabled ? 'bg-brand' : 'bg-foreground/20'
        }`}
        role="switch"
        aria-checked={enabled}
      >
        <span
          className={`absolute left-[2px] top-[2px] w-[18px] h-[18px] rounded-full bg-white shadow-sm transition-transform duration-150 ${
            enabled ? 'translate-x-[18px]' : 'translate-x-0'
          }`}
        />
      </button>
    </FieldRow>
  )
}

// ── 下拉 ──
export function SelectField({ label, description, value, onChange, options, disabled = false }: {
  label: string
  description: string
  value: string
  onChange?: (v: string) => void
  options: { value: string; label: string }[]
  disabled?: boolean
}) {
  return (
    <FieldRow label={label} description={description}>
      <select
        value={value}
        onChange={disabled ? undefined : (e) => onChange?.(e.target.value)}
        disabled={disabled}
        aria-label={label}
        className={`khy-select bg-input border border-input-border rounded-lg px-3 py-2 text-sm text-foreground transition-colors duration-150 focus:outline-none focus:border-input-border-focused min-w-[140px] flex-shrink-0 cursor-pointer ${
          disabled ? 'opacity-50 cursor-not-allowed' : ''
        }`}
      >
        {options.map((opt) => (
          <option key={opt.value} value={opt.value}>{opt.label}</option>
        ))}
      </select>
    </FieldRow>
  )
}

// ── 单选组 ──
// 选中态：整行给 brand-subtle 低透明底（§2.1 新令牌，浅色主题下是淡蓝不是黑块），
// 行尾用 Icon 注册表的 check 字形，不再用 Unicode 勾字符（§3.1 A 类）。
export function RadioField({ label, description, value, onChange, options }: {
  label: string
  description: string
  value: string
  onChange: (v: string) => void
  // preview 是可选的缩略图（选项本身就是形象时用，例如桌宠角色二选一）。
  // 给了 preview 就渲染图片，不给则维持纯文字行。
  options: { value: string; label: string; preview?: string }[]
}) {
  return (
    <FieldBlock label={label} description={description}>
      <div className="flex flex-col gap-2">
        {options.map((opt) => {
          const selected = value === opt.value
          return (
            <label
              key={opt.value}
              className={`flex items-center gap-3 px-3 py-2 rounded-lg cursor-pointer transition-colors duration-150 ${
                selected ? 'bg-brand-subtle' : 'hover:bg-surface-hover'
              }`}
            >
              <input
                type="radio"
                name={label}
                value={opt.value}
                checked={selected}
                onChange={() => onChange(opt.value)}
                className="w-4 h-4 accent-brand"
              />
              {opt.preview && (
                <img
                  src={opt.preview}
                  alt=""
                  aria-hidden="true"
                  className="w-9 h-9 rounded-md object-contain bg-background/60 flex-shrink-0"
                />
              )}
              <span className="text-sm text-foreground">{opt.label}</span>
              {selected && (
                <span className="ml-auto text-brand">
                  <Icon name="check" size={12} />
                </span>
              )}
            </label>
          )
        })}
      </div>
    </FieldBlock>
  )
}

// ── 动作按钮行 ──
export function ActionField({ label, description, buttonText, onClick }: {
  label: string
  description: string
  buttonText: string
  onClick: () => void
}) {
  return (
    <FieldRow label={label} description={description}>
      <button onClick={onClick} className={GHOST_BUTTON}>
        {buttonText}
      </button>
    </FieldRow>
  )
}

// ── 文本框 + 保存（本地草稿；失焦/回车自动保存，按钮用于立即保存）──
export function SaveField({ label, description, value, placeholder, onChange }: {
  label: string
  description: string
  value: string
  placeholder: string
  onChange: (v: string) => void
}) {
  const [localValue, setLocalValue] = useState(value)
  const [dirty, setDirty] = useState(false)
  const [saved, setSaved] = useState(false)
  // 失焦与按钮点击可能在同一 tick 各触发一次保存；用 ref 挡掉第二次。
  const saveGuard = useRef(false)

  // 设置值由 main 异步读回：首次渲染时 value 还是空串，数据到达后 prop 才变。
  // 此前 useState 只在挂载时取一次初值，于是已保存的证书/代理/编辑器路径等
  // 字段打开后一直显示为空（2026-12-11 UI 审计）。用户正在编辑（dirty）时
  // 不覆盖草稿，否则外部读取会把输入吞掉。
  useEffect(() => {
    if (!dirty) setLocalValue(value)
  }, [value, dirty])

  const handleChange = (v: string) => {
    setLocalValue(v)
    setDirty(v !== value)
  }

  // 人懒设计：改完直接走开/按回车就落盘，不必回来找「保存」。
  // 只在 dirty 时写，避免失焦把未改动的值再写一遍。
  const handleSave = () => {
    if (!dirty || saveGuard.current) return
    saveGuard.current = true
    onChange(localValue)
    setDirty(false)
    setSaved(true)
    // 只挡同一 tick 的第二次调用；预告片（已保存）单独计时 1.5s。
    window.setTimeout(() => { saveGuard.current = false }, 0)
    window.setTimeout(() => setSaved(false), 1500)
  }

  return (
    <FieldBlock label={label} description={description}>
      <div className="flex gap-2">
        <input
          type="text"
          value={localValue}
          placeholder={placeholder}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={handleSave}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              handleSave()
            }
          }}
          className={`${TEXT_INPUT} flex-1 ${FOCUS_RING}`}
        />
        {saved && <span className="self-center text-xs text-success-text">已保存</span>}
        <button
          onClick={handleSave}
          disabled={!dirty}
          className={`bg-brand-subtle text-brand px-4 py-2 text-sm font-medium rounded-lg transition duration-150 flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed hover:bg-brand/20 active:scale-[0.98] ${FOCUS_RING}`}
        >
          保存
        </button>
      </div>
    </FieldBlock>
  )
}

// ── 路径 + 选择文件夹 + 保存 ──
// 保存动作可注入：缺省走数据路径迁移（settings:setDataPath：复制数据 + 写指针），
// 那是「数据存储路径」专属的重逻辑。普通设置键（例如终端工作目录）要复用同一套
// 「输入框 + 选择文件夹 + 保存」UI 时传 onSave，避免误触发数据迁移。
export function PathField({ label, description, value, placeholder, onChange, onSave }: {
  label: string
  description: string
  value: string
  placeholder: string
  onChange: (v: string) => void
  onSave?: (v: string) => void | Promise<void>
}) {
  const [localValue, setLocalValue] = useState(value)
  const [dirty, setDirty] = useState(false)

  // Sync when the persisted value changes from outside (e.g. parent reload)
  useEffect(() => {
    setLocalValue(value)
    setDirty(false)
  }, [value])

  const handlePick = useCallback(() => {
    const api = (window as unknown as {
      __KHYOS__?: { openDirectoryPicker?: () => Promise<string> }
    }).__KHYOS__
    api?.openDirectoryPicker?.().then((dir) => {
      if (dir) {
        setLocalValue(dir)
        setDirty(dir !== value)
      }
    }).catch(() => {})
  }, [value])

  const handleSave = () => {
    // 注入的保存动作：普通设置键（settings:set）。失败时保持 dirty，
    // 「保存」按钮留着可以重点，不假装存成功了。
    if (onSave) {
      void (async () => {
        try {
          await onSave(localValue)
          setDirty(false)
        } catch {
          setDirty(true)
        }
      })()
      return
    }
    // Data-path changes go through the migration IPC (copy data + write
    // pointer), not the plain settings:set — see main settings:setDataPath.
    const api = (window as unknown as {
      __KHYOS__?: { setDataPath?: (p: string) => Promise<{ ok: boolean; error?: string }> }
    }).__KHYOS__
    api?.setDataPath?.(localValue).then((res) => {
      if (res?.ok) {
        onChange(localValue)
        setDirty(false)
      } else {
        // Migration failed: keep dirty so the 保存 button stays retryable
        setDirty(true)
      }
    }).catch(() => {
      setDirty(true)
    })
  }

  return (
    <FieldBlock label={label} description={description}>
      <div className="flex gap-2">
        <input
          type="text"
          value={localValue}
          placeholder={placeholder}
          onChange={(e) => {
            setLocalValue(e.target.value)
            setDirty(e.target.value !== value)
          }}
          className={`${TEXT_INPUT} flex-1 ${FOCUS_RING}`}
        />
        <button onClick={handlePick} className={GHOST_BUTTON}>
          选择文件夹
        </button>
        <button
          onClick={handleSave}
          disabled={!dirty}
          className={`bg-brand-subtle text-brand px-4 py-2 text-sm font-medium rounded-lg transition duration-150 flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed hover:bg-brand/20 active:scale-[0.98] ${FOCUS_RING}`}
        >
          保存
        </button>
      </div>
    </FieldBlock>
  )
}

// ── 文本框（本地草稿 + 失焦提交）──
// Local draft + commit on blur: typing must not fire a settings write (and a
// host env push) on every keystroke.
export function TextField({ label, description, value, placeholder, onChange }: {
  label: string
  description: string
  value: string
  placeholder?: string
  onChange: (v: string) => void
}) {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])
  return (
    <div className="py-3.5">
      <div className="flex items-center justify-between gap-4">
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold text-foreground">{label}</div>
          <div className="text-xs text-foreground-muted mt-1 leading-[1.6] max-w-[480px]">{description}</div>
        </div>
        <input
          type="text"
          value={draft}
          placeholder={placeholder}
          aria-label={label}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { if (draft !== value) onChange(draft) }}
          className={`${TEXT_INPUT} ${FOCUS_RING} min-w-[180px] flex-shrink-0`}
        />
      </div>
    </div>
  )
}