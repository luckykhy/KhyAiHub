import { useState, useEffect } from 'react'
import { applyTheme, applyMessageFontSize } from '../../theme/theme'
import { SettingSection, ToggleField, SelectField, RadioField, ActionField } from './fields'

// ── 外观 settings page (ZC-ALIGN-002 I 区, account menu 界面主题/界面缩放 子菜单) ──
// Theme switching via window.__KHYOS__.setTheme IPC (preload already exposes this).
// a11y evidence: account menu s-44 界面主题 radio (系统默认/深色/浅色，选中项带勾选记号),
// s-46 界面缩放 (放大/缩小/实际大小 Ctrl+0 disabled).
// 字段组件统一来自 ./fields.tsx（本页不再自带副本）。

interface AppearanceSettingsProps {
  settings: Record<string, unknown>
  onChange: (key: string, value: unknown) => void
}

export function AppearanceSettings({ settings, onChange }: AppearanceSettingsProps) {
  const [theme, setTheme] = useState('system')

  // Load current theme on mount
  useEffect(() => {
    const api = (window as unknown as {
      __KHYOS__?: { getTheme?: () => Promise<string> }
    }).__KHYOS__
    api?.getTheme?.().then((t) => setTheme(t || 'system')).catch(() => {})
  }, [])

  const handleThemeChange = (newTheme: string) => {
    setTheme(newTheme)
    // 立即应用到 DOM（预览），同时持久化到主进程 settings.json。
    // 主进程随后广播 theme:changed，App.tsx 的订阅会再次 applyTheme（幂等）。
    applyTheme(newTheme)
    const api = (window as unknown as {
      __KHYOS__?: { setTheme?: (mode: string) => Promise<void> }
    }).__KHYOS__
    api?.setTheme?.(newTheme).catch(() => {})
    onChange('theme', newTheme)
  }

  return (
    <div className="max-w-3xl">
      {/* ── 主题 ── */}
      <SettingSection title="主题">
        <RadioField
          label="界面主题"
          description="选择应用外观主题。系统默认跟随操作系统深浅色设置。"
          value={theme}
          options={[
            { value: 'system', label: '系统默认' },
            { value: 'dark', label: '深色主题' },
            { value: 'light', label: '浅色主题' },
          ]}
          onChange={handleThemeChange}
        />
      </SettingSection>

      {/* ── 缩放 ── */}
      <SettingSection title="缩放">
        <ActionField
          label="界面缩放"
          description="使用快捷键 Ctrl++ 放大、Ctrl+- 缩小、Ctrl+0 恢复实际大小。"
          buttonText="实际大小"
          onClick={() => {
            // Reset to 100% via zoom:set IPC (main clamps + applies to sender)
            const api = (window as unknown as {
              __KHYOS__?: { setZoomFactor?: (factor: number) => Promise<number> }
            }).__KHYOS__
            api?.setZoomFactor?.(1).catch(() => {})
          }}
        />
      </SettingSection>

      {/* ── 代码高亮 ── */}
      {/* 开关已兑现：写入的 codeHighlight / codeLineNumbers 由渲染层消费
          （message 区的 MarkdownRenderer 与 viewer 区的源码视图）。
          文案不写「Shiki」——本轮未引入该依赖，着色走内置轻量高亮器，
          写引擎名会与实际行为不符（设计稿 §4.1 降级案）。 */}
      <SettingSection title="代码高亮">
        <ToggleField
          label="代码块语法高亮"
          description="在消息流的代码块中启用语法高亮。"
          enabled={settings.codeHighlight !== false}
          onChange={(v) => onChange('codeHighlight', v)}
        />
        <ToggleField
          label="行号显示"
          description="在消息流与代码查看器的代码块中显示行号。"
          enabled={settings.codeLineNumbers === true}
          onChange={(v) => onChange('codeLineNumbers', v)}
        />
      </SettingSection>

      {/* ── 字体 ── */}
      <SettingSection title="字体">
        <SelectField
          label="消息字体大小"
          description="调整消息流正文的字体大小。"
          value={(settings.messageFontSize as string) || '14'}
          onChange={(v) => {
            // Persist via settings:set + apply immediately as the
            // --khy-message-font-size CSS var (consumed by MarkdownRenderer)
            onChange('messageFontSize', v)
            applyMessageFontSize(v)
          }}
          options={[
            { value: '13', label: '小' },
            { value: '14', label: '中' },
            { value: '15', label: '大' },
            { value: '16', label: '更大' },
          ]}
        />
      </SettingSection>
    </div>
  )
}
