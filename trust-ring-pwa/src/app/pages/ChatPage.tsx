import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  AppWindow,
  CheckCircle2,
  Copy,
  Folder,
  Image as ImageIcon,
  Loader2,
  Menu,
  Orbit,
  Paperclip,
  Send,
  Settings,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
  Zap,
} from 'lucide-react'

import { solveMathFromText } from '@/app/khy-os/calc'
import { KhyBrandTile } from '@/app/components/brand/KhyBrandMark'
import { bridgeStatusLabel, useBridge } from '@/app/khy-os/bridge'
import {
  chatCompletion,
  loadModelConfig,
  modelConfigReady,
  MODEL_CHANGED_EVENT,
  type ChatTurn,
  type ModelConfig,
} from '@/app/khy-os/modelConfig'
import { launchClientApp } from '@/app/trust-ring/khyClientBridge'
import { khyTaskStateLabel } from '@/app/trust-ring/khyHost'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { storage } from '@/shared/lib/storage'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { useToast } from '@/shared/ui/Toast'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  pending?: boolean
  at: number
}

interface Conversation {
  id: string
  title: string
  messages: ChatMessage[]
  updatedAt: number
}

interface ChatState {
  conversations: Conversation[]
  activeId: string
}

interface PendingAttachment {
  name: string
  size: number
}

type ChatMode = 'remote' | 'standalone'

const CHAT_STORAGE_KEY = 'khy-os.chat.v1'
const CONVERSATIONS_KEY = 'khy-os.chat.conversations.v1'
const ACTIVE_CONVERSATION_KEY = 'khy-os.chat.active.v1'
const MODE_STORAGE_KEY = 'khy-os.mode.v1'
const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled', 'cancelled', 'rejected', 'input-required'])
const EXAMPLE_PROMPTS = ['帮我打开微信', '截屏看看这页', '帮我算 358×27']

function newMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function newConversationId(): string {
  return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function titleFromText(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean ? clean.slice(0, 18) : '新对话'
}

function initialChatState(): ChatState {
  const stored = storage.get<Conversation[]>(CONVERSATIONS_KEY, [])
  let conversations = Array.isArray(stored)
    ? stored.filter((item) => item && typeof item.id === 'string' && Array.isArray(item.messages))
    : []
  if (conversations.length === 0) {
    const legacy = storage.get<ChatMessage[]>(CHAT_STORAGE_KEY, [])
    const messages = Array.isArray(legacy) ? legacy : []
    conversations = [
      {
        id: newConversationId(),
        title: messages.length > 0 ? titleFromText(messages.find((item) => item.role === 'user')?.text ?? '') : '新对话',
        messages,
        updatedAt: Date.now(),
      },
    ]
  }
  const saved = storage.get<string>(ACTIVE_CONVERSATION_KEY, '')
  const activeId = conversations.some((item) => item.id === saved) ? saved : conversations[0].id
  return { conversations, activeId }
}

function formatTime(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function ChatPage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()
  const [searchParams, setSearchParams] = useSearchParams()

  const [chat, setChat] = useState<ChatState>(initialChatState)
  const [input, setInput] = useState('')
  const [attachment, setAttachment] = useState<PendingAttachment | null>(null)
  const [busy, setBusy] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [mode, setMode] = useState<ChatMode>(() => storage.get<ChatMode>(MODE_STORAGE_KEY, 'remote'))
  const [modelConfig, setModelConfig] = useState<ModelConfig>(() => loadModelConfig())
  const { snapshot: bridgeSnapshot } = useBridge()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)
  const tasksRef = useRef(tr.khyTasks)
  tasksRef.current = tr.khyTasks
  const activeConversation = chat.conversations.find((item) => item.id === chat.activeId) ?? chat.conversations[0]
  const messages = activeConversation?.messages ?? []

  const hostOnline = tr.khyHostInfo.status === 'online'
  const hostStatusText = hostOnline ? 'khy-os 后端' : '未连接'
  const modelReady = modelConfigReady(modelConfig)
  const modelLabel = modelConfig.model || '未配置模型'

  useEffect(() => {
    storage.set(CONVERSATIONS_KEY, chat.conversations.slice(0, 20))
    storage.set(ACTIVE_CONVERSATION_KEY, chat.activeId)
  }, [chat])

  useEffect(() => {
    storage.set(MODE_STORAGE_KEY, mode)
  }, [mode])

  useEffect(() => {
    const refresh = () => setModelConfig(loadModelConfig())
    window.addEventListener(MODEL_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(MODEL_CHANGED_EVENT, refresh)
  }, [])

  useEffect(() => {
    const draft = searchParams.get('draft')
    if (!draft) return
    setInput(draft)
    setSearchParams({}, { replace: true })
    window.setTimeout(() => inputRef.current?.focus(), 60)
  }, [searchParams, setSearchParams])

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [messages.length])

  const hostLabel = useMemo(() => {
    if (!tr.khyHost) return '未配置主机'
    if (hostOnline) return tr.khyHost.name || 'Khy-OS 主机'
    return tr.khyHostInfo.detail || '未连接'
  }, [hostOnline, tr.khyHost, tr.khyHostInfo.detail])

  const addMessage = (role: ChatMessage['role'], text: string, pending = false, conversationId?: string): string => {
    const id = newMessageId()
    setChat((current) => {
      const targetId = conversationId ?? current.activeId
      return {
        ...current,
        conversations: current.conversations.map((conversation) => {
          if (conversation.id !== targetId) return conversation
          const title =
            role === 'user' && (!conversation.title || conversation.title === '新对话')
              ? titleFromText(text)
              : conversation.title
          return {
            ...conversation,
            title,
            messages: [...conversation.messages, { id, role, text, pending, at: Date.now() }].slice(-60),
            updatedAt: Date.now(),
          }
        }),
      }
    })
    return id
  }

  const updateMessage = (id: string, patch: Partial<ChatMessage>, conversationId?: string) => {
    setChat((current) => {
      const targetId = conversationId ?? current.activeId
      return {
        ...current,
        conversations: current.conversations.map((conversation) =>
          conversation.id === targetId
            ? {
                ...conversation,
                messages: conversation.messages.map((item) => (item.id === id ? { ...item, ...patch } : item)),
                updatedAt: Date.now(),
              }
            : conversation,
        ),
      }
    })
  }

  const startNewConversation = () => {
    const conversation: Conversation = {
      id: newConversationId(),
      title: '新对话',
      messages: [],
      updatedAt: Date.now(),
    }
    setChat((current) => ({
      conversations: [conversation, ...current.conversations].slice(0, 20),
      activeId: conversation.id,
    }))
    setMenuOpen(false)
    setInput('')
    setAttachment(null)
  }

  const switchConversation = (id: string) => {
    setChat((current) => ({ ...current, activeId: id }))
    setHistoryOpen(false)
    setMenuOpen(false)
  }

  const removeConversation = (id: string) => {
    setChat((current) => {
      const rest = current.conversations.filter((item) => item.id !== id)
      if (rest.length === 0) {
        const fresh: Conversation = { id: newConversationId(), title: '新对话', messages: [], updatedAt: Date.now() }
        return { conversations: [fresh], activeId: fresh.id }
      }
      const activeId = current.activeId === id ? rest[0].id : current.activeId
      return { conversations: rest, activeId }
    })
    toast({ title: '已删除对话' })
  }

  const copyMessage = async (text: string) => {
    try {
      await invokeNative('setClipboardData', { data: text })
    } catch {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        toast({ title: '复制失败，请长按文本手动复制' })
        return
      }
    }
    toast({ title: '已复制' })
  }

  const localSkillReply = async (text: string): Promise<string | null> => {
    const expression = solveMathFromText(text)
    if (expression) return `${expression.expression} = ${expression.result}`

    if (/几点|现在时间|当前时间/.test(text)) {
      return `现在是 ${new Date().toLocaleString('zh-CN', { hour12: false })}`
    }

    if (/信任环|多端互联/.test(text)) {
      navigate('/trust-ring')
      return '正在打开信任环。'
    }

    const pageByKeyword: Array<[RegExp, string, string]> = [
      [/打开文件|文件管理/, '/files', '文件'],
      [/打开控制台|终端/, '/console', '控制台'],
      [/打开能力|技能/, '/abilities', '能力'],
      [/打开设备/, '/device', '设备'],
      [/打开设置/, '/settings', '设置'],
    ]
    for (const [pattern, path, label] of pageByKeyword) {
      if (pattern.test(text)) {
        navigate(path)
        return `已打开「${label}」。`
      }
    }

    if (/打开微信/.test(text)) {
      const wechat = tr.localApps.find((app) => app.name.includes('微信') || app.packageName === 'com.tencent.mm')
      if (wechat) {
        const opened = await launchClientApp(wechat.packageName)
        if (opened) return `已打开「${wechat.name}」。`
      }
      return '当前环境不能直接启动微信。请先在「设置 → 本机应用」添加微信，或在 Khy 客户端内使用应用流转。'
    }

    if (/截屏|截图/.test(text)) {
      return '当前 Web 容器没有提供截屏桥接，无法直接截屏；可以在 Khy 客户端内使用截屏能力，或先在「文件」里导入图片再查看。'
    }

    if (/帮助|能做什么|^help$/i.test(text.trim())) {
      return [
        '我可以做这些事：',
        '· 连接 Khy-OS 主机后，把消息交给主机上的 Amoo 执行任务；',
        `· 配置模型后直接对话（当前：${modelReady ? modelLabel : '未配置模型'}）；`,
        '· 本地计算，例如「358×27」；',
        '· 说出「打开文件 / 控制台 / 能力 / 设备 / 设置 / 信任环」直接跳转；',
        '· 输入「现在几点」查看本机时间。',
      ].join('\n')
    }

    return null
  }

  const waitForKhyTask = async (taskId: string, messageId: string, conversationId: string) => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const latestBefore = tasksRef.current.find((item) => item.id === taskId)
      if (latestBefore && TERMINAL_STATES.has(latestBefore.state)) {
        updateMessage(messageId, {
          text: latestBefore.result || `任务状态：${khyTaskStateLabel(latestBefore.state)}`,
          pending: false,
        }, conversationId)
        return
      }
      await new Promise((resolve) => window.setTimeout(resolve, 1500))
      await tr.refreshKhyTask(taskId)
      const latest = tasksRef.current.find((item) => item.id === taskId)
      if (latest && TERMINAL_STATES.has(latest.state)) {
        updateMessage(messageId, {
          text: latest.result || `任务状态：${khyTaskStateLabel(latest.state)}`,
          pending: false,
        }, conversationId)
        return
      }
    }
    const latest = tasksRef.current.find((item) => item.id === taskId)
    updateMessage(messageId, {
      text: latest?.result || '任务已发送到 Khy-OS，正在后台执行；可稍后在流转记录里查看结果。',
      pending: false,
    }, conversationId)
  }

  const send = async () => {
    const text = input.trim()
    const attachmentNote = attachment ? `[附件] ${attachment.name}（当前消息只携带文件名）` : ''
    const composed = [text, attachmentNote].filter(Boolean).join('\n')
    if (!composed || busy) return
    const conversationId = chat.activeId

    addMessage('user', composed, false, conversationId)
    setInput('')
    setAttachment(null)
    setBusy(true)
    try {
      const reply = await localSkillReply(text || composed)
      if (reply) {
        addMessage('assistant', reply, false, conversationId)
        return
      }
      if (mode === 'remote' && tr.khyHost && hostOnline) {
        const task = await tr.sendKhyTask(text || composed)
        if (!task) {
          addMessage('assistant', '主机没有返回任务编号，请稍后重试。', false, conversationId)
          return
        }
        const pendingId = addMessage('assistant', `已发送到 Khy-OS：${khyTaskStateLabel(task.state)}`, true, conversationId)
        void waitForKhyTask(task.id, pendingId, conversationId)
        return
      }
      if (modelReady) {
        const history: ChatTurn[] = [
          ...messages
            .filter((item) => !item.pending && item.text.trim())
            .slice(-19)
            .map((item) => ({ role: item.role, content: item.text })),
          { role: 'user', content: composed },
        ]
        const pendingId = addMessage('assistant', `正在请求 ${modelLabel}…`, true, conversationId)
        try {
          const reply = await chatCompletion(modelConfig, history)
          updateMessage(pendingId, { text: reply, pending: false }, conversationId)
        } catch (error) {
          updateMessage(pendingId, {
            text: error instanceof Error && error.message ? error.message : '模型请求失败，请检查模型与 API 配置。',
            pending: false,
          }, conversationId)
        }
        return
      }
      if (mode === 'standalone') {
        addMessage(
          'assistant',
          '独立模式只执行本机快捷技能和已配置的模型；这条消息没有匹配到本地技能，也还没有配置模型。请到「设置 → 模型与 API 配置」填写 Base URL、API Key 与模型。',
          false,
          conversationId,
        )
        return
      }
      addMessage(
        'assistant',
        `尚未连接 Khy-OS 主机，也没有配置模型，无法调用 AI。请到「设置 → 模型与 API 配置」填写模型地址，或到「设置 → KhyAiHub 主机」连接电脑上的 Khy-OS。${tr.khyHost ? `当前主机状态：${hostLabel}。` : ''}`,
        false,
        conversationId,
      )
    } catch (error) {
      addMessage('assistant', error instanceof Error && error.message ? error.message : '发送失败，请稍后重试。', false, conversationId)
    } finally {
      setBusy(false)
    }
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  const pickImage = async () => {
    try {
      const result = await invokeNative('chooseImage', { count: 1, sourceType: ['album', 'camera'] })
      const file = result.tempFiles?.[0]
      if (!file) return
      setAttachment({ name: '图片', size: file.size })
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持选择图片' })
      else if (code === 'denied') toast({ title: '需要相册权限后才能选择图片' })
      else if (code === 'privacy') toast({ title: '请先同意隐私协议' })
      else toast({ title: '选择图片失败，请稍后重试' })
    }
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/85 px-4 py-2.5 backdrop-blur">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            aria-label="菜单"
            onClick={() => setMenuOpen(true)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Menu className="size-5" aria-hidden />
          </button>
          <KhyBrandTile size={36} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-title font-semibold text-foreground">khy-os</span>
              <span
                className={cn('size-2 rounded-full', mode === 'remote' && hostOnline ? 'bg-success' : 'bg-warning')}
                aria-hidden
              />
            </div>
            <p className="truncate text-caption text-muted-foreground">
              Amoo · {mode === 'standalone' ? '独立模式' : modelReady ? modelLabel : hostStatusText} · 桥{' '}
              {bridgeStatusLabel(bridgeSnapshot.status)}
            </p>
          </div>
          {tr.peers.some((peer) => peer.online) && (
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-success/40 text-success" aria-label="有设备在线">
              <CheckCircle2 className="size-4" aria-hidden />
            </span>
          )}
          <button
            type="button"
            aria-label="设置"
            onClick={() => navigate('/settings')}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Settings className="size-5" aria-hidden />
          </button>
        </div>

        <div className="mt-2 flex items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar">
            {['屏幕', '剪贴板', '文件', '无障碍'].map((label, index) => (
              <span
                key={label}
                className={cn(
                  'flex h-7 shrink-0 items-center rounded-full border px-2.5 text-caption',
                  index === 0
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border bg-surface-muted text-muted-foreground',
                )}
              >
                {label}
              </span>
            ))}
          </div>
          <div className="flex shrink-0 rounded-full border border-border bg-surface-muted p-0.5" role="tablist" aria-label="运行模式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'remote'}
              onClick={() => setMode('remote')}
              className={cn(
                'min-h-7 rounded-full px-2.5 text-caption transition-colors',
                mode === 'remote' ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'text-muted-foreground',
              )}
            >
              远程
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'standalone'}
              onClick={() => setMode('standalone')}
              className={cn(
                'min-h-7 rounded-full px-2.5 text-caption transition-colors',
                mode === 'standalone' ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'text-muted-foreground',
              )}
            >
              独立
            </button>
          </div>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {messages.length === 0 ? (
          <section className="flex min-h-[62dvh] flex-col items-center justify-center px-4 py-4 text-center">
            <div className="relative">
              <span className="animate-breathe-soft absolute inset-0 rounded-xl bg-primary/25 blur-2xl" aria-hidden />
              <KhyBrandTile size={96} markScale={0.62} className="relative shadow-lg" />
            </div>
            <h2 className="mt-4 text-display font-semibold text-foreground">khy-os 助手</h2>
            <p className="mt-1 text-caption text-muted-foreground">
              {mode === 'standalone'
                ? `独立模式 · ${modelReady ? modelLabel : '本机执行'}`
                : hostOnline
                  ? '远程模式 · khy-os 后端'
                  : modelReady
                    ? `远程模式 · 模型 ${modelLabel}`
                    : '远程模式 · 尚未连接 khy-os 后端，也未配置模型'}
            </p>

            <div className="mt-4 flex max-w-full flex-wrap justify-center gap-2">
              {EXAMPLE_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => {
                    setInput(prompt)
                    inputRef.current?.focus()
                  }}
                  className="min-h-8 rounded-full border border-border bg-surface-muted px-3 text-caption text-foreground active:bg-accent"
                >
                  {prompt}
                </button>
              ))}
            </div>

            <div className="mt-5 grid w-full max-w-md grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setInput('帮我打开微信')
                  inputRef.current?.focus()
                }}
                className="rounded-lg border border-border bg-surface p-4 text-left active:bg-accent"
              >
                <span className="flex size-10 items-center justify-center rounded-xl bg-primary/15 text-primary">
                  <AppWindow className="size-5" aria-hidden />
                </span>
                <span className="mt-2.5 block text-body font-medium text-foreground">打开应用</span>
                <span className="mt-0.5 block text-caption text-muted-foreground">打开微信、浏览器、设置等</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setInput('截屏看看这页')
                  inputRef.current?.focus()
                }}
                className="rounded-lg border border-border bg-surface p-4 text-left active:bg-accent"
              >
                <span className="flex size-10 items-center justify-center rounded-xl bg-warning/15 text-warning">
                  <ImageIcon className="size-5" aria-hidden />
                </span>
                <span className="mt-2.5 block text-body font-medium text-foreground">截屏分析</span>
                <span className="mt-0.5 block text-caption text-muted-foreground">截取屏幕并理解内容</span>
              </button>
            </div>
          </section>
        ) : (
          <div className="flex-1 space-y-3 px-4 py-4">
            {messages.map((message) =>
              message.role === 'user' ? (
                <div key={message.id} className="flex justify-end">
                  <div className="max-w-[82%]">
                    <div className="rounded-lg rounded-br-sm bg-gradient-to-br from-primary to-warning px-3.5 py-2.5 text-body text-primary-foreground shadow-sm">
                      <p className="whitespace-pre-wrap break-words">{message.text}</p>
                    </div>
                    <p className="mt-0.5 text-right text-caption text-muted-foreground">{formatTime(new Date(message.at))}</p>
                  </div>
                </div>
              ) : (
                <div key={message.id} className="flex gap-2.5">
                  <KhyBrandTile size={32} className="mt-0.5" />
                  <div className="min-w-0 max-w-[85%]">
                    <p className="mb-1 text-caption text-muted-foreground">khy-os</p>
                    <div className="rounded-lg rounded-bl-sm border border-border bg-surface px-3.5 py-2.5 text-body text-foreground">
                      <p className="whitespace-pre-wrap break-words">{message.text}</p>
                      {message.pending && (
                        <p className="mt-1.5 flex items-center gap-1.5 text-caption text-primary">
                          <Loader2 className="size-3.5 animate-spin" aria-hidden />
                          任务执行中…
                        </p>
                      )}
                    </div>
                    {!message.pending && (
                      <div className="mt-1 flex items-center gap-2">
                        <span className="text-caption text-muted-foreground">{formatTime(new Date(message.at))}</span>
                        <button
                          type="button"
                          onClick={() => void copyMessage(message.text)}
                          className="flex min-h-8 items-center gap-1 text-caption text-muted-foreground active:text-primary"
                        >
                          <Copy className="size-3.5" aria-hidden />
                          复制
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ),
            )}
            <div ref={endRef} />
          </div>
        )}
      </div>

      <div className="sticky bottom-0 z-20 border-t border-border bg-surface/85 px-3 pb-2 pt-2 backdrop-blur">
        {attachment && (
          <div className="mb-1.5 flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-1.5">
            <ImageIcon className="size-4 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 flex-1 truncate text-caption text-foreground">{attachment.name}</span>
            <button
              type="button"
              className="min-h-8 px-1 text-caption text-muted-foreground"
              onClick={() => setAttachment(null)}
            >
              移除
            </button>
          </div>
        )}
        <div className="rounded-lg border border-border bg-surface-muted p-2">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-2">
            <button
              type="button"
              onClick={() => navigate('/files')}
              className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-caption text-foreground active:bg-accent"
            >
              <Folder className="size-3.5 text-primary" aria-hidden />
              目录 · /khy-os
            </button>
            <button
              type="button"
              onClick={() => navigate('/settings/bridge')}
              className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-caption text-foreground active:bg-accent"
            >
              <Sparkles className="size-3.5 text-warning" aria-hidden />
              Amoo · {bridgeSnapshot.status === 'online' ? '桥在线' : hostOnline ? '主机已连接' : '未连接'}
            </button>
            <button
              type="button"
              onClick={() => navigate('/settings/model')}
              className="flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 text-caption text-foreground active:bg-accent"
            >
              <Settings className="size-3.5 text-primary" aria-hidden />
              模型 · {modelLabel}
            </button>
          </div>
          <div className="flex items-end gap-2">
            <button
              type="button"
              aria-label="添加图片"
              onClick={() => void pickImage()}
              className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
            >
              <Paperclip className="size-5" aria-hidden />
            </button>
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="输入消息..."
              className="min-h-tap min-w-0 flex-1 resize-none rounded-md border border-input bg-surface px-3 py-2.5 text-body text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
            <button
              type="button"
              aria-label="发送"
              disabled={busy || (!input.trim() && !attachment)}
              onClick={() => void send()}
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-warning text-primary-foreground shadow-md disabled:opacity-40"
            >
              {busy ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Send className="size-5" aria-hidden />}
            </button>
          </div>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="文件"
                onClick={() => navigate('/files')}
                className="flex size-9 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground active:bg-accent"
              >
                <Folder className="size-4" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="控制台"
                onClick={() => navigate('/console')}
                className="flex size-9 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground active:bg-accent"
              >
                <Terminal className="size-4" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="能力"
                onClick={() => navigate('/abilities')}
                className="flex size-9 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground active:bg-accent"
              >
                <Zap className="size-4" aria-hidden />
              </button>
              <button
                type="button"
                aria-label="设备"
                onClick={() => navigate('/device')}
                className="flex size-9 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground active:bg-accent"
              >
                <Smartphone className="size-4" aria-hidden />
              </button>
            </div>
            <span className="shrink-0 text-caption text-muted-foreground">
              {input.length}字 · {attachment ? 1 : 0}附件
            </span>
          </div>
        </div>
      </div>

      <Dialog open={menuOpen} onClose={() => setMenuOpen(false)} title="菜单">
        <div className="space-y-3">
          <div className="overflow-hidden rounded-md border border-border">
            {[
              ['聊天', '/chat', activeConversation?.title ?? '当前对话'],
              ['文件', '/files', '本机工作目录'],
              ['控制台', '/console', '命令与工具'],
              ['能力', '/abilities', '技能与连接器'],
              ['设备', '/device', '设备能力与信任环'],
              ['设置', '/settings', '账号与主机'],
            ].map(([label, path, hint]) => (
              <button
                key={path}
                type="button"
                className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
                onClick={() => {
                  setMenuOpen(false)
                  navigate(path)
                }}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-medium text-foreground">{label}</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">{hint}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setMenuOpen(false)
                navigate('/trust-ring')
              }}
            >
              <Orbit className="size-4" aria-hidden />
              信任环
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setMenuOpen(false)
                setHistoryOpen(true)
              }}
            >
              历史对话 · {chat.conversations.length}
            </Button>
            <Button
              variant="secondary"
              onClick={startNewConversation}
            >
              新对话
            </Button>
            <Button variant="ghost" onClick={() => setMenuOpen(false)}>
              关闭
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        title="历史对话"
        description={`共 ${chat.conversations.length} 个对话 · 仅保存在本机`}
      >
        <div className="space-y-2">
          {chat.conversations.map((conversation) => {
            const active = conversation.id === chat.activeId
            return (
              <div
                key={conversation.id}
                className={cn(
                  'flex items-center gap-2 rounded-md border p-3',
                  active ? 'border-primary bg-primary/10' : 'border-border bg-surface-muted',
                )}
              >
                <button
                  type="button"
                  onClick={() => switchConversation(conversation.id)}
                  className="min-w-0 flex-1 text-left active:opacity-80"
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate text-body font-medium text-foreground">{conversation.title}</span>
                    {active && <span className="shrink-0 text-caption text-primary">当前</span>}
                  </span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">
                    {conversation.messages.length} 条消息 · {formatTime(new Date(conversation.updatedAt))}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`删除对话 ${conversation.title}`}
                  onClick={() => removeConversation(conversation.id)}
                  className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                >
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </div>
            )
          })}
        </div>
      </Dialog>
    </div>
  )
}
