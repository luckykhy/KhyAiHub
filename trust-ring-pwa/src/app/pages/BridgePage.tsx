import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Cable, Eye, EyeOff, Info, KeyRound, PlugZap, RefreshCw, ShieldCheck, Terminal, Wrench } from 'lucide-react'

import { useBridge, bridgeStatusLabel } from '@/app/khy-os/bridge'
import { MODEL_CHANGED_EVENT, loadModelConfig, type ModelConfig } from '@/app/khy-os/modelConfig'
import { usePageTitle } from '@/app/layout/PageTitle'
import { formatDateTime } from '@/shared/lib/format'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Input, Switch } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

export function BridgePage() {
  usePageTitle('Khy-OS 助手桥')
  const navigate = useNavigate()
  const { toast } = useToast()
  const { config, snapshot, connect, disconnect, save } = useBridge()
  const [url, setUrl] = useState(config.url)
  const [token, setToken] = useState(config.token)
  const [keepAlive, setKeepAlive] = useState(config.keepAlive)
  const [autoReconnect, setAutoReconnect] = useState(config.autoReconnect)
  const [showToken, setShowToken] = useState(false)
  const [modelConfig, setModelConfig] = useState<ModelConfig>(() => loadModelConfig())

  useEffect(() => {
    const refresh = () => setModelConfig(loadModelConfig())
    window.addEventListener(MODEL_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(MODEL_CHANGED_EVENT, refresh)
  }, [])

  useEffect(() => {
    setUrl(config.url)
    setToken(config.token)
    setKeepAlive(config.keepAlive)
    setAutoReconnect(config.autoReconnect)
  }, [config])

  const statusTone =
    snapshot.status === 'online'
      ? 'success'
      : snapshot.status === 'connecting'
        ? 'primary'
        : snapshot.status === 'error'
          ? 'danger'
          : snapshot.status === 'offline'
            ? 'warning'
            : 'neutral'

  const saveAndConnect = () => {
    if (!url.trim()) {
      toast({ title: '请先填写助手桥地址' })
      return
    }
    save({ url, token, keepAlive, autoReconnect })
    toast({ title: '助手桥配置已保存' })
  }

  const toggleBridge = (next: boolean) => {
    if (next) {
      if (!url.trim() && !config.url.trim()) {
        toast({ title: '请先填写助手桥地址并保存' })
        return
      }
      if (url.trim() !== config.url || token !== config.token) {
        save({ url, token, keepAlive, autoReconnect })
        return
      }
      void connect()
      return
    }
    disconnect(true)
    toast({ title: '已断开手机桥' })
  }

  const saveSwitches = (nextKeepAlive: boolean, nextAutoReconnect: boolean) => {
    setKeepAlive(nextKeepAlive)
    setAutoReconnect(nextAutoReconnect)
    save({ url: config.url, token: config.token, keepAlive: nextKeepAlive, autoReconnect: nextAutoReconnect })
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Cable className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">手机桥（khy-os 桥）</p>
              <Badge tone={statusTone}>{bridgeStatusLabel(snapshot.status)}</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              连接你的 Khy-OS 助手桥（WebSocket 或 HTTP 健康检查地址），用于把聊天、模型与原生工具接到一起；访问令牌只保存在本机。
            </p>
            <p className="mt-2 text-caption text-muted-foreground">{snapshot.detail}</p>
            {snapshot.lastError && <p className="mt-1 text-caption text-danger">{snapshot.lastError}</p>}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            loading={snapshot.status === 'connecting'}
            disabled={!config.url && !url.trim()}
            onClick={() => {
              if (url.trim() !== config.url || token !== config.token) saveAndConnect()
              else void connect()
            }}
          >
            <PlugZap className="size-4" aria-hidden />
            {snapshot.status === 'online' ? '重新连接' : '连接助手桥'}
          </Button>
          <Button variant="secondary" disabled={snapshot.status === 'unconfigured'} onClick={() => disconnect(true)}>
            断开
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              void connect()
            }}
          >
            <RefreshCw className="size-4" aria-hidden />
            立即重试
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2">
          <Wrench className="size-4 text-primary" aria-hidden />
          <p className="text-body font-medium text-foreground">协作状态</p>
        </div>
        <div className="mt-3 space-y-2 text-caption">
          <div className="flex items-start justify-between gap-3 rounded-md bg-surface-muted px-3 py-2.5">
            <span className="text-muted-foreground">协作模式</span>
            <span className="text-right text-foreground">
              {snapshot.status === 'online' ? '协作中 · 助手桥已连入' : '独立工作 · 桥未连接（不影响本机使用）'}
            </span>
          </div>
          <div className="flex items-start justify-between gap-3 rounded-md bg-surface-muted px-3 py-2.5">
            <span className="shrink-0 text-muted-foreground">出向链路</span>
            <span className="min-w-0 text-right text-foreground">
              {snapshot.status === 'online'
                ? `${/^wss?:\/\//i.test(config.url) ? 'WebSocket' : 'HTTP'} · 已连接`
                : snapshot.detail || '未建立连接'}
            </span>
          </div>
          <div className="flex items-start justify-between gap-3 rounded-md bg-surface-muted px-3 py-2.5">
            <span className="text-muted-foreground">最近心跳</span>
            <span className="text-foreground">
              {snapshot.lastPingAt ? formatDateTime(new Date(snapshot.lastPingAt).toISOString(), true) : '尚无'}
            </span>
          </div>
          {snapshot.lastMessage && (
            <div className="rounded-md bg-surface-muted px-3 py-2.5">
              <p className="text-muted-foreground">最近消息</p>
              <p className="mt-1 break-all font-mono text-caption text-foreground">{snapshot.lastMessage}</p>
            </div>
          )}
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">手机桥配置</p>
        <div className="mt-3 space-y-3">
          <Input
            label="助手桥地址"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="wss://khy.example.com/bridge 或 https://192.168.1.10:8896"
            autoCapitalize="none"
            autoCorrect="off"
            inputMode="url"
          />
          <p className="-mt-1 text-caption text-muted-foreground">
            支持 ws://、wss://、http://、https://。WebSocket 会定时发送 ping；HTTPS 地址走健康检查，每 20 秒探测一次。
          </p>
          <div>
            <label htmlFor="bridge-token" className="mb-1.5 block text-caption font-medium text-muted-foreground">
              访问令牌（可选）
            </label>
            <div className="flex items-center gap-2">
              <input
                id="bridge-token"
                type={showToken ? 'text' : 'password'}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                placeholder="助手桥要求的 Bearer 令牌"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="min-w-0 flex-1 rounded-md border border-input bg-surface px-3 py-2.5 text-body text-surface-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
              <button
                type="button"
                aria-label={showToken ? '隐藏访问令牌' : '显示访问令牌'}
                onClick={() => setShowToken((value) => !value)}
                className="flex size-10 shrink-0 items-center justify-center rounded-md border border-input bg-surface-muted text-muted-foreground active:bg-accent"
              >
                {showToken ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
              </button>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">仅保存在本机，不写进日志、二维码或聊天内容。</p>
          </div>

          <div className="overflow-hidden rounded-md border border-border">
            <div className="list-row min-h-tap py-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <Cable className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">手机桥（khy-os 桥）</span>
                <span className="block text-caption text-muted-foreground">
                  {snapshot.status === 'online' ? '在线，点击可断开' : '离线，点击可连接'}
                </span>
              </span>
              <Switch checked={snapshot.status === 'online'} onChange={toggleBridge} />
            </div>
            <div className="list-row min-h-tap py-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <ShieldCheck className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">Amoo 连接保活</span>
                <span className="block text-caption text-muted-foreground">后台自动恢复；只停止后台探测，不停止桥，也不停止按需聊天。</span>
              </span>
              <Switch checked={keepAlive} onChange={(value) => saveSwitches(value, autoReconnect)} />
            </div>
            <div className="list-row min-h-tap py-2.5">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                <RefreshCw className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body text-foreground">自动重连</span>
                <span className="block text-caption text-muted-foreground">断开后按 1 秒起、最长 30 秒退避自动重连。</span>
              </span>
              <Switch checked={autoReconnect} onChange={(value) => saveSwitches(keepAlive, value)} />
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button onClick={saveAndConnect}>保存并连接</Button>
            <Button variant="secondary" onClick={() => navigate('/settings/model')}>
              <KeyRound className="size-4" aria-hidden />
              模型与 API 配置
            </Button>
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-warning/15 text-warning">
            <Terminal className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-body font-medium text-foreground">Shell 提权</p>
            <p className="mt-1 text-caption text-muted-foreground">
              提权通道与助手桥相互独立：input、am、pm、dumpsys 等命令需要 shell 层（uid 2000）才能生效。
            </p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => navigate('/device/shell')}>
            <Terminal className="size-4" aria-hidden />
            打开 Shell 提权说明
          </Button>
          <Button variant="secondary" onClick={() => navigate('/abilities/market')}>
            <Info className="size-4" aria-hidden />
            插件市场
          </Button>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-body font-medium text-foreground">当前模型</p>
            <p className="mt-0.5 truncate text-caption text-muted-foreground">
              {modelConfig.model ? `${modelConfig.model} · ${modelConfig.baseUrl || '未填写 Base URL'}` : '尚未配置模型端点'}
            </p>
          </div>
          <Button variant="secondary" onClick={() => navigate('/settings/model')}>
            配置
          </Button>
        </div>
      </section>
    </div>
  )
}
