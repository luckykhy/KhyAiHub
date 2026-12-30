// khy-canary: Khy-20261102-293-13PMERCA
import { useEffect, useRef, useState } from 'react'
import { useAppDispatch, useAppSelector } from '../../state/store'
import { addToast } from '../../state/toastSlice'
import type { Message } from '../../state/messageSlice'
import { sanitizeSessionTitle } from '../../../shared/desktopDisplaySafety'

interface AppHeaderProps {
  sessionId?: string
  // 选中会话的标题（App 层状态；host loadSession 的 res.title 是真源，空 = 未命名/新任务）
  sessionTitle?: string
  // 会话落盘 JSONL 的真实路径（后端 jsonlPathFor 解析结果）
  sessionJsonlPath?: string
  workspacePath?: string
  // 顶栏模型身份（阶段 2）：别名（大）/ 真实模型 + tier 标签（小）。内部只消费派生字段，
  // 不在此文件 import useModelCatalog，保持 resolveSessionHeaderTitle 的抽块契约。
  modelIdentity?: {
    headline: string
    subtitle: string
    hint?: string
    title?: string
    available?: boolean
    light?: boolean
  } | null
  onReload?: () => void
}

// 标题位取名（P1-5）：纯函数，自包含无模块级依赖 —— 契约测试
// tests/uiSessionTitle.test.cjs 直接从本文件抽块转译求值，故此处不得引用
// 模块级常量或 import。
// 优先级：host 会话标题 → 首条用户消息前若干字（≤20 字，截断加省略号）→
// 中性文案。函数不接收 sessionId，结构上不可能把裸 id 当标题返回。
export function resolveSessionHeaderTitle(sessionTitle: string, firstUserText: string): string {
  const FALLBACK_MAX_CHARS = 20
  const titled = (sessionTitle || '').trim()
  if (titled) return titled
  const firstUser = (firstUserText || '').replace(/\s+/g, ' ').trim()
  if (!firstUser) return '未命名会话'
  const chars = Array.from(firstUser)
  return chars.length > FALLBACK_MAX_CHARS
    ? `${chars.slice(0, FALLBACK_MAX_CHARS - 1).join('')}…`
    : firstUser
}

export function AppHeader({ sessionId = '', sessionTitle = '', sessionJsonlPath = '', workspacePath = '', modelIdentity = null, onReload }: AppHeaderProps) {
  const [copied, setCopied] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)
  // 低频操作收进溢出菜单：此前 6 个等权文字按钮全时可见 + flex-wrap，窄窗口下
  // 折成两行把消息区再压掉一行；其中「复制工作区路径」与 TitleBar 的
  // WorkspacePicker chip 信息重复，唯一路径展示点留在 TitleBar。
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const dispatch = useAppDispatch()
  // 首条用户消息（redux messageSlice）：会话标题缺失时的兜底取材。用户内容
  // 入 redux 前已过 sanitizeUserContent（剥系统注入块），兜底标题不会带上
  // 内部实现细节或本机路径。
  const messages = useAppSelector((s: { message: { messages: Message[] } }) => s.message.messages)
  const firstUserText = messages.find((m) => m.role === 'user' && m.content.trim())?.content ?? ''
  const headerTitle = resolveSessionHeaderTitle(
    sessionTitle ? sanitizeSessionTitle(sessionTitle, firstUserText) : '',
    firstUserText,
  )

  useEffect(() => {
    if (!menuOpen) return
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onEsc)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onEsc)
    }
  }, [menuOpen])

  const copyToClipboard = async (text: string, label: string) => {
    if (!text) {
      dispatch(addToast({ type: 'error', title: '复制失败：内容为空，请先选择工作区或会话' }))
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setCopied(label)
      setTimeout(() => setCopied(null), 2000)
    } catch (err) {
      dispatch(addToast({ type: 'error', title: `复制失败：${String(err)}，请检查剪贴板权限` }))
    }
  }

  // 「重载会话」：真实重新拉取当前会话消息（App 层 session:messages 桥），
  // 无当前会话时 App 层会给出可选择会话的提示。
  const handleReload = () => {
    setReloading(true)
    onReload?.()
    setTimeout(() => setReloading(false), 1000)
  }

  const toast = (title: string, type: 'info' | 'error' = 'info') => dispatch(addToast({ type, title }))

  // 在编辑器中打开 / 在资源管理器中打开：都走 main 的真实 IPC
  const openInEditor = () => {
    const api = (window as unknown as {
      __KHYOS__?: { openInEditor?: (t?: string) => Promise<{ ok: boolean; state?: string; editor?: string; error?: string }> }
    }).__KHYOS__
    if (!api?.openInEditor) { toast('编辑器打开不可用：preload 未注入 __KHYOS__，请重启应用', 'error'); return }
    void api.openInEditor(workspacePath).then((r) => {
      // 未配置外部编辑器不再报错：落到内置代码编辑器工作台（AppLayout 监听
      // khy:open-file-picker 后把主区切到编辑器，文件树按工作区根展示）。
      if (r?.state === 'unconfigured') {
        toast('未配置外部编辑器：已打开内置代码编辑器，在文件树中选择文件即可编辑')
        window.dispatchEvent(new Event('khy:open-file-picker'))
        return
      }
      if (!r?.ok) { toast(r.error || '编辑器启动失败', 'error'); return }
      toast(`已在编辑器 ${r.editor ?? ''} 中打开 ${workspacePath}`)
    }).catch((err: unknown) => toast(`编辑器启动失败：${String(err)}`, 'error'))
  }

  const openInFileManager = () => {
    const api = (window as unknown as {
      __KHYOS__?: { openPath?: (p: string) => Promise<{ ok: boolean; error?: string }> }
    }).__KHYOS__
    if (!workspacePath) { toast('工作区路径不可用：请先在窗口菜单中打开工作区', 'error'); return }
    if (!api?.openPath) { toast('打开目录不可用：preload 未注入 __KHYOS__，请重启应用', 'error'); return }
    void api.openPath(workspacePath).then((r) => {
      if (r && !r.ok) toast(r.error || '打开失败', 'error')
    }).catch((err: unknown) => toast(`打开目录失败：${String(err)}`, 'error'))
  }

  const runFromMenu = (fn: () => void) => {
    setMenuOpen(false)
    fn()
  }

  return (
    <div className="bg-panel border-b border-border px-4 py-2 flex items-center gap-2">
      {/* 会话标题位（P1-5）：只放标题，不再展示 #会话ID 短 hash（阶段 1：禁止前端
          任何位置直接显示 #hash 内部 ID；完整会话 ID 仍可在溢出菜单复制）。 */}
      <div className="flex items-center gap-2 text-xs text-foreground-muted mr-2 min-w-0">
        <span className="font-medium text-foreground/80 truncate max-w-[360px]" title={headerTitle}>
          {headerTitle}
        </span>
      </div>

      <div className="flex-1" />

      {/* 顶栏「模型」字段（阶段 2）：别名（大）/ 真实模型 + tier 标签（小）。 */}
      {modelIdentity ? (
        <div
          className="flex flex-col items-end mr-2 min-w-0 max-w-[300px]"
          title={modelIdentity.title || modelIdentity.headline}
          data-testid="header-model-identity"
        >
          <span className="text-xs font-medium text-foreground truncate max-w-full">
            {modelIdentity.headline}
          </span>
          <span className="text-[10px] text-foreground-muted font-mono truncate max-w-full">
            {modelIdentity.subtitle}
          </span>
          {modelIdentity.available === false ? (
            <span className="text-[10px] text-orange-500 truncate max-w-full">不可用</span>
          ) : modelIdentity.light ? (
            <span className="text-[10px] text-orange-500 truncate max-w-full">
              {modelIdentity.hint || '轻量模型，多步任务可能不稳定'}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* 操作组：常态只留高频动作（重载），其余收进「更多操作」溢出菜单 */}
      <div ref={menuRef} className="flex items-center gap-1" >
        <button
          onClick={handleReload}
          disabled={reloading}
          className="px-2.5 py-1.5 rounded-md text-xs text-foreground-muted hover:text-foreground hover:bg-surface-hover transition-colors flex items-center gap-1.5 disabled:opacity-50"
          title="重载会话"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" className={reloading ? 'animate-spin' : ''}>
            <path d="M2.5 6a3.5 3.5 0 016.7-1.3M9.5 6a3.5 3.5 0 01-6.7 1.3" stroke="currentColor" strokeWidth="0.8" strokeLinecap="round" />
            <path d="M9 2.5V4H7.5M3 9.5V8H4.5" stroke="currentColor" strokeWidth="0.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          <span>{reloading ? '重载中…' : '重载'}</span>
        </button>

        <div className="relative">
          <button
            onClick={() => setMenuOpen((v) => !v)}
            className={`px-2 py-1.5 rounded-md text-xs transition-colors flex items-center gap-1.5 ${
              menuOpen ? 'bg-selected text-foreground' : 'text-foreground-muted hover:text-foreground hover:bg-surface-hover'
            }`}
            title="更多会话操作"
            aria-label="更多会话操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <circle cx="2.5" cy="6" r="1.1" />
              <circle cx="6" cy="6" r="1.1" />
              <circle cx="9.5" cy="6" r="1.1" />
            </svg>
          </button>
          {menuOpen && (
            <div
              role="menu"
              className="absolute right-0 top-full mt-1 w-60 py-1.5 rounded-lg border border-border bg-popover shadow-2xl text-sm z-50"
            >
              <button
                role="menuitem"
                onClick={() => runFromMenu(() => { void copyToClipboard(workspacePath, 'path') })}
                className="w-full text-left px-3 py-1.5 text-foreground hover:bg-surface-hover transition-colors truncate"
                title={workspacePath || '尚未选择工作区'}
              >
                {copied === 'path' ? '已复制工作区路径' : '复制工作区路径'}
              </button>
              <button
                role="menuitem"
                onClick={() => runFromMenu(() => { void copyToClipboard(sessionId, 'session') })}
                className="w-full text-left px-3 py-1.5 text-foreground hover:bg-surface-hover transition-colors"
              >
                {copied === 'session' ? '已复制会话 ID' : '复制会话 ID'}
              </button>
              <button
                role="menuitem"
                onClick={() => runFromMenu(() => { void copyToClipboard(sessionJsonlPath, 'jsonl') })}
                className="w-full text-left px-3 py-1.5 text-foreground hover:bg-surface-hover transition-colors"
                title={sessionJsonlPath || '请先选择一个会话'}
              >
                {copied === 'jsonl' ? '已复制 JSONL 路径' : '复制 JSONL 路径'}
              </button>
              <div className="my-1.5 border-t border-border" />
              <button
                role="menuitem"
                onClick={() => runFromMenu(openInEditor)}
                className="w-full text-left px-3 py-1.5 text-foreground hover:bg-surface-hover transition-colors"
                title="编辑器取 设置 → 常规 或 KHY_EDITOR"
              >
                在编辑器中打开
              </button>
              <button
                role="menuitem"
                onClick={() => runFromMenu(openInFileManager)}
                className="w-full text-left px-3 py-1.5 text-foreground hover:bg-surface-hover transition-colors"
              >
                在资源管理器中打开
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
