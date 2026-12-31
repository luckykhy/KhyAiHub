import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  Accessibility,
  AppWindow,
  Copy,
  FileArchive,
  FileText,
  Folder,
  Image as ImageIcon,
  Loader2,
  Menu,
  Orbit,
  Paperclip,
  Plus,
  Send,
  Settings,
  Smartphone,
  Sparkles,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react'

import { solveMathFromText } from '@/app/khy-os/calc'
import {
  attachmentFileNotes,
  buildAttachmentFromPath,
  buildAttachmentFromVfs,
  consumePendingAttachment,
  resolveAttachmentImage,
  stripAttachmentsForStorage,
  type ChatAttachment,
} from '@/app/khy-os/attachments'
import { loadVfsNodes } from '@/app/khy-os/vfs'
import { deleteBlobData } from '@/app/khy-os/blobStore'
import { KhyBrandTile } from '@/app/components/brand/KhyBrandMark'
import { bridgeStatusLabel, useBridge } from '@/app/khy-os/bridge'
import {
  chatCompletion,
  loadModelConfig,
  modelConfigReady,
  MODEL_CHANGED_EVENT,
  type ChatTurn,
  type ChatTurnContent,
  type ModelConfig,
} from '@/app/khy-os/modelConfig'
import { launchClientApp } from '@/app/trust-ring/khyClientBridge'
import { khyTaskStateLabel } from '@/app/trust-ring/khyHost'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { invokeNative } from '@/shared/bridge'
import { cn } from '@/shared/lib/cn'
import { formatBytes } from '@/shared/lib/format'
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
  attachments?: ChatAttachment[]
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

function AttachmentImage({ attachment, className }: { attachment: ChatAttachment; className?: string }) {
  const [src, setSrc] = useState<string | null>(() => attachment.previewUrl ?? null)
  useEffect(() => {
    if (src) return
    let cancelled = false
    void resolveAttachmentImage(attachment).then((url) => {
      if (!cancelled && url) setSrc(url)
    })
    return () => {
      cancelled = true
    }
  }, [attachment, src])
  if (!src) {
    return (
      <span className={cn('flex items-center justify-center rounded-md bg-surface-muted text-muted-foreground', className)}>
        <ImageIcon className="size-4" aria-hidden />
      </span>
    )
  }
  return <img src={src} alt={attachment.name} className={cn('object-cover', className)} />
}

export function ChatPage() {
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()
  const [searchParams, setSearchParams] = useSearchParams()

  const [chat, setChat] = useState<ChatState>(initialChatState)
  const [input, setInput] = useState('')
  const [attachments, setAttachments] = useState<ChatAttachment[]>([])
  const [attachMenuOpen, setAttachMenuOpen] = useState(false)
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false)
  const [imageDialog, setImageDialog] = useState<{ name: string; url: string } | null>(null)
  const [attachBusy, setAttachBusy] = useState(false)
  const [busy, setBusy] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [capOpen, setCapOpen] = useState(false)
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
  const modelReady = modelConfigReady(modelConfig)
  const modelLabel = modelConfig.model || '未配置模型'
  const headerSubtitle =
    mode === 'standalone'
      ? `独立模式 · ${modelReady ? modelLabel : '本机执行'}`
      : hostOnline
        ? '远程模式 · khy-os 后端'
        : modelReady
          ? `远程模式 · 模型 ${modelLabel}`
          : '远程模式 · 未连接主机'

  useEffect(() => {
    const serialized = chat.conversations.slice(0, 20).map((conversation) => ({
      ...conversation,
      messages: conversation.messages.map((message) => ({
        ...message,
        ...(message.attachments ? { attachments: stripAttachmentsForStorage(message.attachments) } : {}),
      })),
    }))
    storage.set(CONVERSATIONS_KEY, serialized)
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
    const nodeId = consumePendingAttachment()
    if (!nodeId) return
    const node = loadVfsNodes().find((item) => item.id === nodeId && item.kind === 'file')
    if (!node) return
    void buildAttachmentFromVfs(node).then((attachment) => {
      if (attachment) {
        setAttachments((current) => [...current, attachment].slice(0, 6))
        toast({ title: `已从工作区添加「${attachment.name}」` })
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [messages.length])

  const hostLabel = useMemo(() => {
    if (!tr.khyHost) return '未配置主机'
    if (hostOnline) return tr.khyHost.name || 'Khy-OS 主机'
    return tr.khyHostInfo.detail || '未连接'
  }, [hostOnline, tr.khyHost, tr.khyHostInfo.detail])

  const addMessage = (
    role: ChatMessage['role'],
    text: string,
    pending = false,
    conversationId?: string,
    messageAttachments?: ChatAttachment[],
  ): string => {
    const id = newMessageId()
    setChat((current) => {
      const targetId = conversationId ?? current.activeId
      return {
        ...current,
        conversations: current.conversations.map((conversation) => {
          if (conversation.id !== targetId) return conversation
          const titleText = text || messageAttachments?.[0]?.name || ''
          const title =
            role === 'user' && (!conversation.title || conversation.title === '新对话')
              ? titleFromText(titleText)
              : conversation.title
          return {
            ...conversation,
            title,
            messages: [
              ...conversation.messages,
              { id, role, text, pending, at: Date.now(), ...(messageAttachments && messageAttachments.length > 0 ? { attachments: messageAttachments } : {}) },
            ].slice(-60),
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
    setDrawerOpen(false)
    setInput('')
    setAttachments([])
  }

  const switchConversation = (id: string) => {
    setChat((current) => ({ ...current, activeId: id }))
    setDrawerOpen(false)
  }

  const removeConversation = (id: string) => {
    const target = chat.conversations.find((item) => item.id === id)
    if (target) {
      for (const message of target.messages) {
        for (const attachment of message.attachments ?? []) {
          if (attachment.previewKey) void deleteBlobData(attachment.previewKey)
        }
      }
    }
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
    const pendingAttachments = attachments
    if ((!text && pendingAttachments.length === 0) || busy) return
    const conversationId = chat.activeId
    const displayText = text || '请查看附件'

    addMessage('user', displayText, false, conversationId, pendingAttachments.length > 0 ? pendingAttachments : undefined)
    setInput('')
    setAttachments([])
    setBusy(true)
    try {
      if (mode === 'remote' && pendingAttachments.length > 0) {
        addMessage('assistant', '附件发送需要独立模式：请切换到独立模式后再发送附件。', false, conversationId)
        return
      }
      if (pendingAttachments.length === 0) {
        const reply = await localSkillReply(text)
        if (reply) {
          addMessage('assistant', reply, false, conversationId)
          return
        }
      }
      if (mode === 'remote' && tr.khyHost && hostOnline) {
        const task = await tr.sendKhyTask(text)
        if (!task) {
          addMessage('assistant', '主机没有返回任务编号，请稍后重试。', false, conversationId)
          return
        }
        const pendingId = addMessage('assistant', `已发送到 Khy-OS：${khyTaskStateLabel(task.state)}`, true, conversationId)
        void waitForKhyTask(task.id, pendingId, conversationId)
        return
      }
      if (modelReady) {
        const historyContent = (message: ChatMessage): string => {
          const notes = message.attachments ? attachmentFileNotes(message.attachments) : ''
          return [message.text, notes].filter(Boolean).join('\n\n') || '请查看附件'
        }
        const userContent: ChatTurnContent = await (async () => {
          const notes = attachmentFileNotes(pendingAttachments)
          const combined = [text, notes].filter(Boolean).join('\n\n') || '请查看附件'
          const images = pendingAttachments.filter((item) => item.kind === 'image')
          if (images.length === 0) return combined
          const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [
            { type: 'text', text: combined },
          ]
          for (const image of images.slice(0, 4)) {
            const url = await resolveAttachmentImage(image)
            if (url) parts.push({ type: 'image_url', image_url: { url } })
          }
          return parts
        })()
        const history: ChatTurn[] = [
          ...messages
            .filter((item) => !item.pending && (item.text.trim() || (item.attachments?.length ?? 0) > 0))
            .slice(-19)
            .map((item) => ({ role: item.role, content: historyContent(item) })),
          { role: 'user', content: userContent },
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
    setAttachMenuOpen(false)
    setAttachBusy(true)
    try {
      const result = await invokeNative('chooseImage', { count: 4, sourceType: ['album', 'camera'] })
      const files = result.tempFiles ?? []
      if (files.length === 0) return
      const created: ChatAttachment[] = []
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index]
        const attachment = await buildAttachmentFromPath(file.path, `图片 ${index + 1}`, file.size, 'image')
        if (attachment) created.push(attachment)
      }
      addAttachments(created)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持选择图片' })
      else if (code === 'denied') toast({ title: '需要相册权限后才能选择图片' })
      else if (code === 'privacy') toast({ title: '请先同意隐私协议' })
      else toast({ title: '选择图片失败，请稍后重试' })
    } finally {
      setAttachBusy(false)
    }
  }

  const pickFiles = async () => {
    setAttachMenuOpen(false)
    setAttachBusy(true)
    try {
      const result = await invokeNative('chooseMessageFile', { count: 5, type: 'all' })
      const files = result.tempFiles ?? []
      if (files.length === 0) return
      const created: ChatAttachment[] = []
      for (const file of files) {
        const attachment = await buildAttachmentFromPath(file.path, file.name, file.size, file.type)
        if (attachment) created.push(attachment)
      }
      addAttachments(created)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'cancelled') return
      if (code === 'unsupported') toast({ title: '当前环境不支持选择文件' })
      else if (code === 'denied') toast({ title: '需要文件访问权限后才能选择' })
      else toast({ title: '选择文件失败，请稍后重试' })
    } finally {
      setAttachBusy(false)
    }
  }

  const addAttachments = (items: ChatAttachment[]) => {
    if (items.length === 0) return
    const next = [...attachments, ...items]
    if (next.length > 6) toast({ title: '最多附加 6 个文件，已保留前 6 个' })
    setAttachments(next.slice(0, 6))
  }

  const pickWorkspaceFile = async (nodeId: string) => {
    const node = loadVfsNodes().find((item) => item.id === nodeId && item.kind === 'file')
    if (!node) return
    setWorkspacePickerOpen(false)
    const attachment = await buildAttachmentFromVfs(node)
    if (attachment) addAttachments([attachment])
  }

  const workspaceFiles = useMemo(
    () => (workspacePickerOpen ? loadVfsNodes().filter((node) => node.kind === 'file') : []),
    [workspacePickerOpen],
  )

  const openAttachmentImage = async (attachment: ChatAttachment) => {
    const url = await resolveAttachmentImage(attachment)
    if (!url) {
      toast({ title: '图片预览不可用' })
      return
    }
    setImageDialog({ name: attachment.name, url })
  }

  return (
    <div className="flex min-h-full flex-col bg-background">
      <header className="sticky top-0 z-20 border-b border-border bg-surface/90 px-3 py-2 backdrop-blur">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="会话列表"
            onClick={() => setDrawerOpen(true)}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Menu className="size-5" aria-hidden />
          </button>
          <KhyBrandTile size={28} />
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <span className="shrink-0 text-title font-semibold text-foreground">khy-os</span>
            <span
              className={cn('size-2 shrink-0 rounded-full', mode === 'remote' && hostOnline ? 'bg-success' : 'bg-warning')}
              aria-hidden
            />
            <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{headerSubtitle}</span>
          </div>
          <button
            type="button"
            aria-label="能力与快捷操作"
            onClick={() => setCapOpen(true)}
            className="flex h-9 shrink-0 items-center gap-1 rounded-full border border-border bg-surface-muted px-2 text-caption text-muted-foreground active:bg-accent"
          >
            <Accessibility className="size-4" aria-hidden />
            <span className="hidden min-[420px]:inline">无障碍</span>
          </button>
          <button
            type="button"
            aria-label="设置"
            onClick={() => navigate('/settings')}
            className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <Settings className="size-5" aria-hidden />
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col">
        {messages.length === 0 ? (
          <section className="flex min-h-[62dvh] flex-col items-center justify-center px-4 py-4 text-center">
            <div className="relative">
              <span className="animate-breathe-soft absolute inset-0 rounded-xl bg-primary/25 blur-2xl" aria-hidden />
              <KhyBrandTile size={72} markScale={0.66} className="relative shadow-lg" />
            </div>
            <h2 className="mt-4 text-display font-semibold text-foreground">khy-os 助手</h2>
            <p className="mt-1 text-caption text-muted-foreground">{headerSubtitle}</p>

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
                      {message.attachments && message.attachments.length > 0 && (
                        <div className="mt-2 space-y-2">
                          {message.attachments.some((item) => item.kind === 'image') && (
                            <div className="grid grid-cols-2 gap-2">
                              {message.attachments
                                .filter((item) => item.kind === 'image')
                                .map((item) => (
                                  <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => void openAttachmentImage(item)}
                                    className="overflow-hidden rounded-md active:opacity-80"
                                  >
                                    <AttachmentImage attachment={item} className="h-24 w-full" />
                                  </button>
                                ))}
                            </div>
                          )}
                          {message.attachments
                            .filter((item) => item.kind !== 'image')
                            .map((item) => (
                              <div key={item.id} className="flex items-center gap-2 rounded-md bg-primary-foreground/10 px-2 py-1.5">
                                <FileText className="size-4 shrink-0" aria-hidden />
                                <span className="min-w-0 flex-1 truncate text-caption">{item.name}</span>
                                <span className="shrink-0 text-caption opacity-80">{formatBytes(item.size)}</span>
                              </div>
                            ))}
                        </div>
                      )}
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

      <div className="sticky bottom-0 z-20 border-t border-border bg-surface/90 px-3 pb-2 pt-2 backdrop-blur">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => navigate('/files')}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-full border border-border bg-surface-muted px-3 text-caption text-foreground active:bg-accent"
          >
            <Folder className="size-3.5 shrink-0 text-primary" aria-hidden />
            <span className="truncate">目录 · /khy-os</span>
          </button>
          <button
            type="button"
            onClick={() => navigate('/settings/model')}
            className="flex min-h-9 max-w-[116px] shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-muted px-3 text-caption text-foreground active:bg-accent"
          >
            <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden />
            <span className="truncate">{modelReady ? modelLabel : '未配置模型'}</span>
          </button>
          <button
            type="button"
            aria-label={`添加附件${attachments.length > 0 ? `（待发 ${attachments.length}）` : ''}`}
            disabled={attachBusy}
            onClick={() => setAttachMenuOpen(true)}
            className="flex min-h-9 shrink-0 items-center gap-1 rounded-full border border-border bg-surface-muted px-2 text-caption text-foreground active:bg-accent"
          >
            {attachBusy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Paperclip className="size-4" aria-hidden />}
            {attachments.length > 0 && (
              <span className="rounded-full bg-primary px-1.5 text-caption font-medium text-primary-foreground">{attachments.length}</span>
            )}
          </button>
        </div>
        {attachments.length > 0 && (
          <div className="mt-1.5 flex items-center gap-2 overflow-x-auto no-scrollbar">
            {attachments.map((item) => (
              <div key={item.id} className="flex shrink-0 items-center gap-2 rounded-md border border-border bg-surface px-2 py-1.5">
                {item.kind === 'image' ? (
                  <AttachmentImage attachment={item} className="size-8 rounded-md" />
                ) : (
                  <FileText className="size-4 shrink-0 text-primary" aria-hidden />
                )}
                <span className="max-w-[120px] truncate text-caption text-foreground">{item.name}</span>
                <button
                  type="button"
                  aria-label={`移除 ${item.name}`}
                  onClick={() => {
                    if (item.previewKey) void deleteBlobData(item.previewKey)
                    setAttachments((current) => current.filter((entry) => entry.id !== item.id))
                  }}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground active:bg-accent"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="mt-1.5 flex items-end gap-2 rounded-lg border border-border bg-surface-muted p-2">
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
            disabled={busy || (!input.trim() && attachments.length === 0)}
            onClick={() => void send()}
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-warning text-primary-foreground shadow-md disabled:opacity-40"
          >
            {busy ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Send className="size-5" aria-hidden />}
          </button>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2 text-caption text-muted-foreground">
          <span>{attachments.length} 附件 · 回车发送</span>
          <span>{input.length} 字</span>
        </div>
      </div>

      {drawerOpen && (
        <div className="fixed inset-0 z-40 flex">
          <button
            type="button"
            aria-label="关闭会话列表"
            onClick={() => setDrawerOpen(false)}
            className="absolute inset-0 bg-overlay/50"
          />
          <aside className="relative flex h-full w-[min(86vw,320px)] flex-col bg-surface pb-safe-bottom shadow-lg">
            <div className="flex items-center gap-2 border-b border-border p-4">
              <KhyBrandTile size={28} />
              <span className="text-title font-semibold text-foreground">会话列表</span>
            </div>
            <button
              type="button"
              onClick={() => {
                startNewConversation()
                setDrawerOpen(false)
              }}
              className="list-row flex min-h-tap w-full items-center gap-3 px-4 py-3 text-left last:after:hidden active:bg-accent"
            >
              <Plus className="size-5 shrink-0 text-primary" aria-hidden />
              <span className="text-body text-foreground">新对话</span>
            </button>
            <div className="border-t border-border" />
            <div className="min-h-0 flex-1 overflow-y-auto">
              {chat.conversations.length === 0 ? (
                <p className="px-6 py-4 text-center text-caption text-muted-foreground">暂无历史会话</p>
              ) : (
                chat.conversations.map((conversation) => {
                  const active = conversation.id === chat.activeId
                  return (
                    <div key={conversation.id} className="list-row flex items-center gap-2 px-4 py-2.5">
                      <button
                        type="button"
                        onClick={() => switchConversation(conversation.id)}
                        className="min-w-0 flex-1 text-left active:opacity-80"
                      >
                        <span className={cn('block truncate text-body', active ? 'font-semibold text-primary' : 'text-foreground')}>
                          {conversation.title || '新对话'}
                        </span>
                        <span className="mt-0.5 block text-caption text-muted-foreground">
                          {conversation.messages.length} 条消息 · 仅保存在本机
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
                })
              )}
            </div>
            <p className="px-4 py-2 text-caption text-muted-foreground">{chat.conversations.length} 个会话</p>
            <div className="border-t border-border">
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(false)
                  toast({ title: '需要 Khy 客户端宿主查看 Amoo 聊天记录' })
                }}
                className="list-row flex min-h-tap w-full items-start gap-3 px-4 py-3 text-left active:bg-accent"
              >
                <Sparkles className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block text-body text-foreground">Amoo 聊天记录</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">查看 Amoo 的历史会话与消息（只读镜像）</span>
                </span>
              </button>
            </div>
          </aside>
        </div>
      )}

      <Dialog
        open={capOpen}
        onClose={() => setCapOpen(false)}
        title="能力与快捷操作"
        footer={
          <Button variant="secondary" onClick={() => setCapOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="space-y-3">
          <div>
            <p className="pb-1 text-caption text-muted-foreground">运行模式</p>
            <div className="flex rounded-full border border-border bg-surface-muted p-1" role="tablist" aria-label="运行模式">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'remote'}
                onClick={() => setMode('remote')}
                className={cn(
                  'min-h-8 flex-1 rounded-full text-caption',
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
                  'min-h-8 flex-1 rounded-full text-caption',
                  mode === 'standalone' ? 'bg-gradient-to-r from-primary to-warning font-medium text-primary-foreground' : 'text-muted-foreground',
                )}
              >
                独立
              </button>
            </div>
          </div>
          <div className="overflow-hidden rounded-md border border-border">
            {([
              ['无障碍', '未启用，需要 Khy 客户端宿主与无障碍服务', undefined],
              ['会话同步', '仅保存在本机，同步需要 Khy 客户端宿主', undefined],
              ['屏幕捕获', '未就绪，需要 Khy 客户端授权', undefined],
              ['Shell', '工具已注册，实际权限以执行结果为准', '/device/shell'],
              ['屏幕常亮', '需要 Khy 客户端宿主保持屏幕常亮', undefined],
              ['模型与 API', `模型 · ${modelLabel}`, '/settings/model'],
              ['KhyAiHub 主机', hostLabel, '/settings'],
              ['Khy 客户端宿主', bridgeStatusLabel(bridgeSnapshot.status), '/settings/bridge'],
            ] as Array<[string, string, string | undefined]>).map(([label, value, target]) =>
              target ? (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    setCapOpen(false)
                    navigate(target)
                  }}
                  className="list-row flex min-h-tap w-full items-center gap-3 px-3 py-2.5 text-left last:after:hidden active:bg-accent"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block text-body text-foreground">{label}</span>
                    <span className="mt-0.5 block truncate text-caption text-muted-foreground">{value}</span>
                  </span>
                </button>
              ) : (
                <div key={label} className="list-row flex min-h-tap items-center gap-3 px-3 py-3 last:after:hidden">
                  <span className="min-w-0 flex-1">
                    <span className="block text-body text-foreground">{label}</span>
                    <span className="mt-0.5 block truncate text-caption text-muted-foreground">{value}</span>
                  </span>
                </div>
              ),
            )}
          </div>
          <div>
            <p className="pb-1 text-caption text-muted-foreground">快捷入口</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => { setCapOpen(false); navigate('/files') }}>
                <Folder className="size-4" aria-hidden />
                文件
              </Button>
              <Button variant="secondary" onClick={() => { setCapOpen(false); navigate('/console') }}>
                <Terminal className="size-4" aria-hidden />
                控制台
              </Button>
              <Button variant="secondary" onClick={() => { setCapOpen(false); navigate('/abilities') }}>
                <Zap className="size-4" aria-hidden />
                能力
              </Button>
              <Button variant="secondary" onClick={() => { setCapOpen(false); navigate('/device') }}>
                <Smartphone className="size-4" aria-hidden />
                设备
              </Button>
              <Button variant="secondary" onClick={() => { setCapOpen(false); navigate('/trust-ring') }}>
                <Orbit className="size-4" aria-hidden />
                信任环
              </Button>
            </div>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={attachMenuOpen}
        onClose={() => setAttachMenuOpen(false)}
        title="添加附件"
        description="最多附加 6 个文件；远程模式不支持附件，请切换到独立模式发送"
      >
        <div className="overflow-hidden rounded-md border border-border">
          <button
            type="button"
            className="list-row flex min-h-tap w-full gap-3 py-3 text-left active:bg-accent"
            onClick={() => void pickImage()}
          >
            <ImageIcon className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-body text-foreground">图片</span>
              <span className="block text-caption text-muted-foreground">PNG / JPEG / WebP / GIF，发送给模型识别</span>
            </span>
          </button>
          <button
            type="button"
            className="list-row flex min-h-tap w-full gap-3 py-3 text-left active:bg-accent"
            onClick={() => void pickFiles()}
          >
            <FileArchive className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-body text-foreground">压缩包</span>
              <span className="block text-caption text-muted-foreground">ZIP / TAR / GZ / 7Z / RAR，不自动解压</span>
            </span>
          </button>
          <button
            type="button"
            className="list-row flex min-h-tap w-full gap-3 py-3 text-left active:bg-accent"
            onClick={() => void pickFiles()}
          >
            <FileText className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-body text-foreground">文件</span>
              <span className="block text-caption text-muted-foreground">文档、文本及其他普通文件</span>
            </span>
          </button>
          <button
            type="button"
            className="list-row flex min-h-tap w-full gap-3 py-3 text-left last:after:hidden active:bg-accent"
            onClick={() => {
              setAttachMenuOpen(false)
              setWorkspacePickerOpen(true)
            }}
          >
            <Folder className="size-5 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block text-body text-foreground">项目文件夹</span>
              <span className="block text-caption text-muted-foreground">从 /khy-os 工作区选择文件</span>
            </span>
          </button>
        </div>
      </Dialog>

      <Dialog
        open={workspacePickerOpen}
        onClose={() => setWorkspacePickerOpen(false)}
        title="从工作区选择"
        description="只显示文件；目录请到文件页打开"
      >
        {workspaceFiles.length === 0 ? (
          <p className="text-caption text-muted-foreground">工作区里还没有文件，请先到文件页导入或新建。</p>
        ) : (
          <div className="max-h-[52dvh] space-y-2 overflow-auto">
            {workspaceFiles.map((node) => (
              <button
                key={node.id}
                type="button"
                onClick={() => void pickWorkspaceFile(node.id)}
                className="flex w-full items-center gap-3 rounded-md border border-border bg-surface-muted p-3 text-left active:bg-accent"
              >
                {node.mime?.startsWith('image/') ? (
                  <ImageIcon className="size-5 shrink-0 text-primary" aria-hidden />
                ) : (
                  <FileText className="size-5 shrink-0 text-primary" aria-hidden />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-foreground">{node.name}</span>
                  <span className="block text-caption text-muted-foreground">{formatBytes(node.size)}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </Dialog>

      <Dialog
        open={!!imageDialog}
        onClose={() => setImageDialog(null)}
        title={imageDialog?.name}
        footer={
          <Button variant="secondary" onClick={() => setImageDialog(null)}>
            关闭
          </Button>
        }
      >
        {imageDialog && <img src={imageDialog.url} alt={imageDialog.name} className="max-h-[60dvh] w-full rounded-md object-contain" />}
      </Dialog>
    </div>
  )
}
