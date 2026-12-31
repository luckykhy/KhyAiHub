import { useEffect, useState } from 'react'
import { Download, Eye, EyeOff, KeyRound, MemoryStick, Play, Save, ShieldCheck, Square, Trash2 } from 'lucide-react'

import {
  deleteHostLocalModel,
  downloadHostLocalModel,
  getHostLocalModelState,
  startHostLocalModel,
  stopHostLocalModel,
  type HostLocalModelState,
} from '@/app/khy-os/hostProtocol'
import { useKhyHost } from '@/app/khy-os/useKhyHost'
import { fetchModelList, normalizeBaseUrl, type ModelConfig } from '@/app/khy-os/modelConfig'
import { usePageTitle } from '@/app/layout/PageTitle'
import { storage } from '@/shared/lib/storage'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Input } from '@/shared/ui/Input'
import { Switch } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

interface VisionConfig {
  baseUrl: string
  apiKey: string
  model: string
}

const VISION_KEY = 'khy-os.vision.config.v1'
const DEFAULT_VISION: VisionConfig = {
  baseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  model: 'gelab-zero-4b',
}

function loadVision(): VisionConfig {
  const raw = storage.get<Partial<VisionConfig>>(VISION_KEY, {})
  return {
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : DEFAULT_VISION.baseUrl,
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    model: typeof raw.model === 'string' ? raw.model : DEFAULT_VISION.model,
  }
}

export function VisionPage() {
  usePageTitle('视觉与本地模型')
  const { toast } = useToast()
  const { embedded, caps } = useKhyHost()
  const [config, setConfig] = useState<VisionConfig>(() => loadVision())
  const [showKey, setShowKey] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [modelState, setModelState] = useState<HostLocalModelState | null>(null)
  const [modelBusy, setModelBusy] = useState('')
  const [useCnMirror, setUseCnMirror] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  const refreshModel = async () => {
    if (!embedded) return
    const next = await getHostLocalModelState()
    if (next) setModelState(next)
  }

  useEffect(() => {
    if (!embedded) return
    void refreshModel()
    const timer = window.setInterval(() => {
      void refreshModel()
    }, 3000)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded])

  const runModelAction = async (key: string, action: () => Promise<{ ok: boolean; message: string }>) => {
    setModelBusy(key)
    try {
      const result = await action()
      if (result.message) toast({ title: result.message })
      await refreshModel()
    } finally {
      setModelBusy('')
    }
  }

  const update = (patch: Partial<VisionConfig>) => {
    setConfig((current) => ({ ...current, ...patch }))
    setTestResult(null)
  }

  const save = () => {
    const baseUrl = normalizeBaseUrl(config.baseUrl)
    if (!/^https?:\/\//i.test(baseUrl)) {
      toast({ title: '视觉 Base URL 需以 http:// 或 https:// 开头' })
      return
    }
    if (!config.model.trim()) {
      toast({ title: '请填写视觉模型名' })
      return
    }
    const next = { baseUrl, apiKey: config.apiKey.trim(), model: config.model.trim() }
    storage.set(VISION_KEY, next)
    setConfig(next)
    toast({ title: '视觉配置已保存' })
  }

  const runTest = async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const modelConfig: ModelConfig = {
        baseUrl: normalizeBaseUrl(config.baseUrl),
        apiKey: config.apiKey,
        model: config.model,
        systemPrompt: '',
      }
      const ids = await fetchModelList(modelConfig)
      setTestResult({
        ok: true,
        message: ids.length > 0 ? `连接成功，发现 ${ids.length} 个模型` : '连接成功，但模型列表为空；请确认已拉取视觉模型',
      })
    } catch (error) {
      setTestResult({ ok: false, message: error instanceof Error ? error.message : '连接测试失败' })
    } finally {
      setTesting(false)
    }
  }

  const modelRunning = !!modelState?.running || modelState?.phase === 'running'
  const modelPhaseLabel = (() => {
    const phase = modelState?.phase
    if (phase === 'running') return '运行中'
    if (phase === 'ready') return '已就绪'
    if (phase === 'downloading') return '下载中'
    if (phase === 'needDownload') return '需下载'
    if (phase === 'failed') return '失败'
    if (phase === 'unsupported') return '宿主不支持'
    return '检查中'
  })()
  const totalMb = modelState?.totalBytes ? Math.round(modelState.totalBytes / (1024 * 1024)) : 0
  const percent = modelState ? Math.round(Math.min(1, Math.max(0, modelState.progress)) * 100) : 0

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Eye className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-title font-semibold text-foreground">视觉配置</p>
            <p className="mt-1 text-caption text-muted-foreground">
              截屏分析与画面理解使用的 OpenAI 兼容视觉端点。默认落在本机回环，截图不会离开手机；改用云端端点时请自行确认隐私边界。
            </p>
          </div>
        </div>
        <div className="mt-3 space-y-3">
          <Input
            label="视觉 Base URL"
            value={config.baseUrl}
            onChange={(event) => update({ baseUrl: event.target.value })}
            placeholder="http://localhost:11434/v1"
            autoCapitalize="none"
            autoCorrect="off"
            inputMode="url"
          />
          <div>
            <label htmlFor="vision-api-key" className="mb-1.5 block text-caption font-medium text-muted-foreground">
              视觉 API Key（可选）
            </label>
            <div className="flex items-center gap-2">
              <input
                id="vision-api-key"
                type={showKey ? 'text' : 'password'}
                value={config.apiKey}
                onChange={(event) => update({ apiKey: event.target.value })}
                placeholder="本机端点通常无需 API Key"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-md border border-input bg-surface px-3 py-2.5 text-body text-surface-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
              <button
                type="button"
                aria-label={showKey ? '隐藏视觉 API Key' : '显示视觉 API Key'}
                onClick={() => setShowKey((value) => !value)}
                className="flex size-10 shrink-0 items-center justify-center rounded-md border border-input bg-surface-muted text-muted-foreground active:bg-accent"
              >
                {showKey ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
              </button>
            </div>
          </div>
          <Input
            label="视觉模型"
            value={config.model}
            onChange={(event) => update({ model: event.target.value })}
            placeholder="gelab-zero-4b"
            autoCapitalize="none"
            autoCorrect="off"
          />
          {testResult && (
            <p
              className={
                testResult.ok
                  ? 'rounded-md bg-success/10 px-3 py-2 text-caption text-success'
                  : 'rounded-md bg-danger/10 px-3 py-2 text-caption text-danger'
              }
            >
              {testResult.message}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button loading={testing} variant="secondary" onClick={() => void runTest()}>
              <KeyRound className="size-4" aria-hidden />
              测试连接
            </Button>
            <Button onClick={save}>
              <Save className="size-4" aria-hidden />
              保存配置
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setConfig(DEFAULT_VISION)
                setTestResult(null)
                toast({ title: '已恢复默认视觉端点' })
              }}
            >
              恢复默认
            </Button>
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-muted text-primary">
              <MemoryStick className="size-5" aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="text-body font-medium text-foreground">内置本地模型</p>
              <p className="mt-1 text-caption text-muted-foreground">
                上游 Khy 客户端把 llama.cpp 引擎打进 APK，并按需下载约 2.7 GB 的 Q4 视觉模型（含视觉投影器），下载中断会保留进度并从断点续传。
              </p>
            </div>
          </div>
          <Badge tone={embedded && caps.localModel ? (modelRunning ? 'success' : 'primary') : 'neutral'}>
            {embedded && caps.localModel ? modelPhaseLabel : '需 Khy 客户端'}
          </Badge>
        </div>
        {embedded && caps.localModel ? (
          <div className="mt-3 space-y-3">
            <div className="rounded-md bg-surface-muted p-3 text-caption text-muted-foreground">
              {modelState?.phase === 'needDownload' && (
                <p>不装 Ollama 也能用本地视觉模型：引擎已经打进 Khy 客户端，只差模型文件（约 {totalMb || 2700} MB，Q4 量化，含视觉投影器）。</p>
              )}
              {(modelState?.phase === 'downloading' || modelState?.phase === 'checking') && (
                <>
                  <p>正在检查 / 下载本地模型：{percent}%</p>
                  <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface">
                    <div style={{ width: `${percent}%` }} className="h-full rounded-full bg-primary" />
                  </div>
                </>
              )}
              {modelState?.phase === 'ready' && <p>模型已就绪。引擎随 App 进程存活，重启后需要再点一次「启动」。</p>}
              {modelRunning && (
                <p>
                  已在本机提供 OpenAI 兼容端点{modelState?.url ? `：${modelState.url}` : modelState?.port ? `：127.0.0.1:${modelState.port}` : ''}
                  {modelState?.model ? ` · 模型 ${modelState.model}` : ''}。截图不离开这台手机。
                </p>
              )}
              {modelState?.phase === 'failed' && <p className="text-warning">{modelState.message || '本地模型启动或下载失败'}</p>}
              {modelState?.message && modelState.phase !== 'failed' && <p className="mt-1">{modelState.message}</p>}
            </div>
            <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
              <span className="min-w-0 text-caption text-muted-foreground">
                下载源：{useCnMirror ? 'ModelScope 国内镜像' : '官方源 HuggingFace'}
              </span>
              <Switch checked={useCnMirror} onChange={setUseCnMirror} />
            </div>
            <div className="flex flex-wrap gap-2">
              {modelState?.phase === 'needDownload' && (
                <Button loading={modelBusy === 'download'} onClick={() => void runModelAction('download', () => downloadHostLocalModel(useCnMirror))}>
                  <Download className="size-4" aria-hidden />
                  下载模型（约 {totalMb || 2700} MB）
                </Button>
              )}
              {modelState?.phase === 'ready' && (
                <Button loading={modelBusy === 'start'} onClick={() => void runModelAction('start', startHostLocalModel)}>
                  <Play className="size-4" aria-hidden />
                  启动
                </Button>
              )}
              {modelRunning && (
                <>
                  <Button variant="secondary" loading={modelBusy === 'stop'} onClick={() => void runModelAction('stop', stopHostLocalModel)}>
                    <Square className="size-4" aria-hidden />
                    停止
                  </Button>
                  {modelState?.url && (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        update({ baseUrl: modelState.url, model: modelState.model || config.model })
                        toast({ title: '已把视觉端点填为本地模型地址' })
                      }}
                    >
                      使用此端点
                    </Button>
                  )}
                </>
              )}
              {(modelState?.phase === 'ready' || modelRunning) && (
                <Button variant="danger-ghost" onClick={() => setDeleteOpen(true)}>
                  <Trash2 className="size-4" aria-hidden />
                  删除模型
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="mt-3 rounded-md bg-surface-muted p-3 text-caption text-muted-foreground">
            <p>当前环境：独立 Web APK 不包含 llama.cpp 与模型文件，无法在本机启动视觉引擎。</p>
            <p className="mt-1">下载源：官方源 HuggingFace；国内网络可切换 ModelScope 镜像（同一份 GGUF，未完成下载可从新源续传）。</p>
            <p className="mt-1">在 Khy 客户端内嵌打开后，本页会直接读取宿主状态并支持下载、启动、停止与删除本地模型。</p>
          </div>
        )}
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-success" aria-hidden />
          <p className="text-body font-medium text-foreground">截图隐私</p>
        </div>
        <ul className="mt-2 space-y-1.5 text-caption text-muted-foreground">
          <li>· 视觉端点默认是本机回环：截图不离开这台手机。</li>
          <li>· 改用云端视觉模型时，画面会发送到你填写的端点，请确认服务商隐私政策。</li>
          <li>· API Key 只保存在本机，不写入日志、二维码或聊天内容。</li>
        </ul>
      </section>

      <Dialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="删除本地模型"
        description="会释放约 2.7 GB 空间，之后要用需要重新下载。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setDeleteOpen(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              loading={modelBusy === 'delete'}
              onClick={async () => {
                setDeleteOpen(false)
                await runModelAction('delete', deleteHostLocalModel)
              }}
            >
              删除
            </Button>
          </>
        }
      >
        <p className="text-caption text-muted-foreground">确认删除本机模型文件？</p>
      </Dialog>
    </div>
  )
}
