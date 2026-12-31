import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { CheckCircle2, Eye, EyeOff, KeyRound, Plus, RefreshCw, Router, Trash2 } from 'lucide-react'

import {
  clearStoredModelConfig,
  defaultConfig,
  fetchModelList,
  loadActiveProfileId,
  loadApiProfiles,
  loadModelConfig,
  LOCAL_AMOO_PRESET,
  maskApiKey,
  normalizeBaseUrl,
  PROVIDER_PRESETS,
  saveActiveProfileId,
  saveApiProfiles,
  saveModelConfig,
  testModelConnection,
  type ApiProfile,
  type ModelConfig,
  type ProviderPreset,
} from '@/app/khy-os/modelConfig'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { Input, Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const ALL_PRESETS: ProviderPreset[] = [...PROVIDER_PRESETS, LOCAL_AMOO_PRESET]

function profileId(): string {
  return `api_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function presetNameForConfig(config: ModelConfig): string {
  const matched = ALL_PRESETS.find((preset) => normalizeBaseUrl(preset.baseUrl) === normalizeBaseUrl(config.baseUrl))
  return matched ? matched.name : config.baseUrl ? '自定义' : '未选择'
}

export function ModelConfigPage() {
  usePageTitle('模型与 API 配置')
  const navigate = useNavigate()
  const { toast } = useToast()

  const [config, setConfig] = useState<ModelConfig>(() => loadModelConfig())
  const [profiles, setProfiles] = useState<ApiProfile[]>(() => loadApiProfiles())
  const [activeProfileId, setActiveProfileId] = useState(() => loadActiveProfileId())
  const [models, setModels] = useState<string[]>([])
  const [presetOpen, setPresetOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [profileName, setProfileName] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsError, setModelsError] = useState('')
  const [testBusy, setTestBusy] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)

  const matchedPreset = useMemo(() => {
    const matched = ALL_PRESETS.find((preset) => normalizeBaseUrl(preset.baseUrl) === normalizeBaseUrl(config.baseUrl))
    return matched ?? null
  }, [config.baseUrl])

  useEffect(() => {
    if (matchedPreset) setModels(matchedPreset.models)
  }, [matchedPreset])

  const updateConfig = (patch: Partial<ModelConfig>) => {
    setConfig((current) => ({ ...current, ...patch }))
    setTestResult(null)
  }

  const selectPreset = (preset: ProviderPreset) => {
    const next: ModelConfig = {
      ...config,
      baseUrl: preset.baseUrl,
      apiKey: preset.apiKey,
      model: preset.defaultModel,
    }
    setConfig(next)
    setModels(preset.models)
    setModelsError('')
    setPresetOpen(false)
    saveModelConfig(next)
    toast({ title: `已选择 ${preset.name}，记得填写或确认 API Key` })
  }

  const refreshModels = async () => {
    setModelsLoading(true)
    setModelsError('')
    try {
      const ids = await fetchModelList(config)
      if (ids.length > 0) {
        setModels(ids)
        toast({ title: `已加载 ${ids.length} 个模型` })
      } else {
        setModels(matchedPreset?.models ?? [])
        setModelsError('模型列表为空，已保留预设模型；也可直接手动填写模型名。')
      }
    } catch (error) {
      setModelsError(error instanceof Error ? error.message : '无法加载模型列表，请检查 Base URL 与 Key')
      if (matchedPreset) setModels(matchedPreset.models)
    } finally {
      setModelsLoading(false)
    }
  }

  const runTest = async () => {
    setTestBusy(true)
    setTestResult(null)
    try {
      const message = await testModelConnection(config)
      setTestResult({ ok: true, message })
    } catch (error) {
      setTestResult({ ok: false, message: error instanceof Error ? error.message : '连接测试失败' })
    } finally {
      setTestBusy(false)
    }
  }

  const save = () => {
    const baseUrl = normalizeBaseUrl(config.baseUrl)
    if (!baseUrl) {
      toast({ title: '请先填写 Base URL' })
      return
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      toast({ title: 'Base URL 需以 http:// 或 https:// 开头' })
      return
    }
    if (!config.model.trim()) {
      toast({ title: '请填写模型名' })
      return
    }
    saveModelConfig({ ...config, baseUrl })
    setConfig({ ...config, baseUrl })
    toast({ title: 'API 配置已保存，聊天页将使用该模型' })
  }

  const clearConfig = () => {
    clearStoredModelConfig()
    setConfig(defaultConfig())
    setModels([])
    setTestResult(null)
    setActiveProfileId('')
    saveActiveProfileId('')
    toast({ title: '已清除本机保存的模型配置' })
  }

  const saveProfile = () => {
    const name = profileName.trim()
    if (!name) {
      toast({ title: '请填写方案名称' })
      return
    }
    const profile: ApiProfile = { id: profileId(), name: name.slice(0, 24), ...config }
    const next = [profile, ...profiles.filter((item) => item.name !== profile.name)]
    setProfiles(next)
    saveApiProfiles(next)
    setActiveProfileId(profile.id)
    saveActiveProfileId(profile.id)
    setProfileOpen(false)
    setProfileName('')
    toast({ title: '已保存为 API 方案' })
  }

  const switchProfile = (profile: ApiProfile) => {
    const next: ModelConfig = {
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      model: profile.model,
      systemPrompt: profile.systemPrompt,
    }
    setConfig(next)
    saveModelConfig(next)
    setActiveProfileId(profile.id)
    saveActiveProfileId(profile.id)
    setTestResult(null)
    const preset = ALL_PRESETS.find((item) => normalizeBaseUrl(item.baseUrl) === normalizeBaseUrl(profile.baseUrl))
    setModels(preset?.models ?? [])
    toast({ title: `已切换到方案「${profile.name}」` })
  }

  const removeProfile = (profile: ApiProfile) => {
    const next = profiles.filter((item) => item.id !== profile.id)
    setProfiles(next)
    saveApiProfiles(next)
    if (activeProfileId === profile.id) {
      setActiveProfileId('')
      saveActiveProfileId('')
    }
    toast({ title: `已删除方案「${profile.name}」` })
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <KeyRound className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">模型与 API 配置</p>
              <Badge tone={config.model ? 'primary' : 'neutral'}>{config.model || '未配置模型'}</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              选择内置提供商或手动填写兼容 OpenAI 的 Base URL、API Key 与模型名。API Key 只保存在本机，不写进日志，也不会上传到其他服务。
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => navigate('/chat')}>
            返回聊天
          </Button>
          <Button variant="secondary" onClick={() => navigate('/settings/bridge')}>
            助手桥设置
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-body font-medium text-foreground">内置提供商</p>
            <p className="mt-0.5 text-caption text-muted-foreground">
              当前：{presetNameForConfig(config)} · 选择后会自动填入 Base URL 与默认模型，Key 需自行填写。
            </p>
          </div>
          <Button variant="secondary" className="shrink-0 whitespace-nowrap" onClick={() => setPresetOpen(true)}>
            <Router className="size-4" aria-hidden />
            选择
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">API 配置</p>
        {matchedPreset?.name === LOCAL_AMOO_PRESET.name && (
          <p className="mt-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-caption text-success">
            本机 Amoo 使用设备本地令牌，无需远程 API Key；令牌不写入配置。
          </p>
        )}
        {!config.apiKey.trim() && config.baseUrl.trim() && matchedPreset?.name !== LOCAL_AMOO_PRESET.name && (
          <p className="mt-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-caption text-warning">
            未填写 API Key：请填写服务商提供的 Key，或选择无需 Key 的本机 / 免费通道。
          </p>
        )}

        <div className="mt-3 space-y-3">
          <Input
            label="Base URL"
            value={config.baseUrl}
            onChange={(event) => updateConfig({ baseUrl: event.target.value })}
            placeholder="https://api.example.com/v1"
            autoCapitalize="none"
            autoCorrect="off"
            inputMode="url"
          />

          <div>
            <label htmlFor="model-api-key" className="mb-1.5 block text-caption font-medium text-muted-foreground">
              API Key
            </label>
            <div className="flex items-center gap-2">
              <input
                id="model-api-key"
                type={showKey ? 'text' : 'password'}
                value={config.apiKey}
                onChange={(event) => updateConfig({ apiKey: event.target.value })}
                placeholder="粘贴服务商提供的 API Key"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-md border border-input bg-surface px-3 py-2.5 text-body text-surface-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
              <button
                type="button"
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => setShowKey((value) => !value)}
                className="flex size-10 shrink-0 items-center justify-center rounded-md border border-input bg-surface-muted text-muted-foreground active:bg-accent"
              >
                {showKey ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
              </button>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              {config.apiKey.trim() ? `当前已填写：${maskApiKey(config.apiKey)}` : '未填写密钥'} · 只保存在本机
            </p>
          </div>

          <div>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  label="模型"
                  value={config.model}
                  onChange={(event) => updateConfig({ model: event.target.value })}
                  placeholder="例如 gpt-4o / deepseek-v3"
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </div>
              <Button variant="secondary" className="shrink-0" loading={modelsLoading} onClick={() => void refreshModels()}>
                <RefreshCw className="size-4" aria-hidden />
                刷新列表
              </Button>
            </div>
            {modelsError && <p className="mt-1 text-caption text-warning">{modelsError}</p>}
            {models.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-2">
                {models.map((model) => {
                  const active = model === config.model
                  return (
                    <button
                      key={model}
                      type="button"
                      onClick={() => updateConfig({ model })}
                      className={cn(
                        'min-h-8 rounded-full border px-3 text-caption active:opacity-80',
                        active
                          ? 'border-primary bg-primary/15 font-medium text-primary'
                          : 'border-border bg-surface-muted text-foreground',
                      )}
                    >
                      {active ? `${model} ✓` : model}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <Textarea
            label="System Prompt"
            value={config.systemPrompt}
            onChange={(event) => updateConfig({ systemPrompt: event.target.value })}
            placeholder="可选：自定义系统提示词"
            rows={3}
          />

          {testResult && (
            <p
              className={cn(
                'flex items-start gap-2 rounded-md px-3 py-2 text-caption',
                testResult.ok ? 'bg-success/10 text-success' : 'bg-danger/10 text-danger',
              )}
            >
              {testResult.ok && <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />}
              <span>{testResult.message}</span>
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            <Button loading={testBusy} variant="secondary" onClick={() => void runTest()}>
              测试连接
            </Button>
            <Button onClick={save}>保存配置</Button>
            <Button variant="secondary" onClick={() => setProfileOpen(true)}>
              <Plus className="size-4" aria-hidden />
              保存为方案
            </Button>
            <Button variant="danger-ghost" onClick={clearConfig}>
              清除配置
            </Button>
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-body font-medium text-foreground">API 方案</p>
            <p className="mt-0.5 text-caption text-muted-foreground">把当前配置保存为一套，之后随时切换；只删除方案，不修改当前生效配置。</p>
          </div>
          <Button variant="secondary" className="shrink-0 whitespace-nowrap" onClick={() => setProfileOpen(true)}>
            <Plus className="size-4" aria-hidden />
            新建
          </Button>
        </div>
        {profiles.length === 0 ? (
          <p className="mt-3 rounded-md bg-surface-muted p-3 text-caption text-muted-foreground">
            尚未保存方案。可把当前配置保存为一套，之后随时切换。
          </p>
        ) : (
          <ul className="mt-3 space-y-2">
            {profiles.map((profile) => {
              const active = profile.id === activeProfileId
              return (
                <li key={profile.id} className="flex items-center gap-2 rounded-md border border-border bg-surface-muted p-3">
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left active:opacity-80"
                    onClick={() => switchProfile(profile)}
                  >
                    <span className="flex items-center gap-2">
                      <span className="truncate text-body font-medium text-foreground">{profile.name}</span>
                      {active && <Badge tone="primary">使用中</Badge>}
                    </span>
                    <span className="mt-0.5 block truncate text-caption text-muted-foreground">
                      {profile.model || '未指定模型'} · {profile.baseUrl || '未配置地址'}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`删除方案 ${profile.name}`}
                    onClick={() => removeProfile(profile)}
                    className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
                  >
                    <Trash2 className="size-4" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <Dialog open={presetOpen} onClose={() => setPresetOpen(false)} title="选择内置提供商">
        <div className="overflow-hidden rounded-md border border-border">
          {ALL_PRESETS.map((preset) => {
            const active = preset.name === matchedPreset?.name
            return (
              <button
                key={preset.name}
                type="button"
                onClick={() => selectPreset(preset)}
                className="list-row min-h-tap w-full py-3 text-left active:bg-accent"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-body font-medium text-foreground">{preset.name}</span>
                    {active && <Badge tone="primary">当前</Badge>}
                  </span>
                  <span className="mt-0.5 block break-all text-caption text-muted-foreground">{preset.baseUrl}</span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">
                    {preset.models.length} 个模型 · {preset.note}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      </Dialog>

      <Dialog
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        title="保存为 API 方案"
        footer={
          <>
            <Button variant="secondary" onClick={() => setProfileOpen(false)}>
              取消
            </Button>
            <Button disabled={!profileName.trim()} onClick={saveProfile}>
              保存
            </Button>
          </>
        }
      >
        <Input
          label="方案名称"
          value={profileName}
          onChange={(event) => setProfileName(event.target.value)}
          placeholder="例如 公司网关 / 本机模型"
        />
        <p className="mt-2 text-caption text-muted-foreground">
          当前模型：{config.model || '未填写'} · {config.baseUrl || '未填写地址'}
        </p>
      </Dialog>
    </div>
  )
}
