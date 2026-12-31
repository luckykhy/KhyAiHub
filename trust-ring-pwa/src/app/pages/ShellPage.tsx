import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Cable, CheckCircle2, Loader2, Play, ShieldAlert, Terminal } from 'lucide-react'

import { useBridge, bridgeStatusLabel } from '@/app/khy-os/bridge'
import { execHostShell, getHostPermissionStatus, type HostPermissionStatus, type HostShellResult } from '@/app/khy-os/hostProtocol'
import { useKhyHost } from '@/app/khy-os/useKhyHost'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'
import { Textarea } from '@/shared/ui/Input'
import { useToast } from '@/shared/ui/Toast'

const SHELL_ONLY = [
  'input',
  'am',
  'pm',
  'cmd',
  'content',
  'dumpsys',
  'settings',
  'setprop',
  'svc',
  'wm',
  'appops',
  'device_config',
]

const STEPS = [
  '在装有 Khy 客户端的手机上打开开发者选项与「无线调试」，完成一次配对。',
  '在电脑侧启动提权代理，或在 Khy 客户端内打开提权通道（Shell 层 uid 2000）。',
  '回到本应用「设备 → Shell 命令」，重新检测或原样重试命令。',
  '当前独立 Web APK 不包含 Android Shell 代理：本页会明确标记未接入，不会把 App 身份下的退出码伪装成成功。',
]

export function ShellPage() {
  usePageTitle('Shell 提权')
  const navigate = useNavigate()
  const { toast } = useToast()
  const { snapshot } = useBridge()
  const { embedded, ready: hostReady, caps } = useKhyHost()
  const bridgeOnline = snapshot.status === 'online'
  const [command, setCommand] = useState('')
  const [cwd, setCwd] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<HostShellResult | null>(null)
  const [perm, setPerm] = useState<HostPermissionStatus | null>(null)
  const shellReady = embedded && caps.shell

  const refreshPermission = async () => {
    if (!embedded) return
    const status = await getHostPermissionStatus()
    if (status) setPerm(status)
  }

  const runShell = async () => {
    const clean = command.trim()
    if (!clean) {
      toast({ title: '请输入要执行的 Shell 命令' })
      return
    }
    setBusy(true)
    setResult(null)
    try {
      const outcome = await execHostShell(clean, { cwd: cwd.trim() || undefined, timeoutSeconds: 30 })
      setResult(outcome)
      if (outcome.needsShell || outcome.elevationRequired) {
        toast({ title: '该命令需要 shell 层（uid 2000），请先完成提权通道' })
      } else if (!outcome.ok) {
        toast({ title: outcome.message || '命令执行失败' })
      }
      void refreshPermission()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="page space-y-4">
      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-start gap-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
            <Terminal className="size-5" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-title font-semibold text-foreground">Shell 提权</p>
              <Badge tone={shellReady ? 'success' : 'warning'}>
                {shellReady ? '宿主已连接' : hostReady && embedded ? '宿主未提供 Shell' : '未接入提权通道'}
              </Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              Shell 命令卡与白名单来自 Khy-OS 源码。部分系统命令只有在 shell 层（uid 2000）才能生效；在 Khy 客户端内嵌时通过宿主执行，独立 APK 会明确拒绝，不会伪造成功。
            </p>
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-warning/30 bg-warning/10 p-4">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-body font-medium text-foreground">当前运行环境</p>
            <p className="mt-1 text-caption text-muted-foreground">
              {embedded
                ? `Khy 客户端宿主已连接${caps.shell ? '，Shell 通过宿主的 terminalShell 通道执行' : '，但宿主未声明 Shell 能力'}。提权代理：${perm?.elevationAvailable ? '可用' : '未建立'}${perm?.elevationMessage ? `（${perm.elevationMessage}）` : ''}。`
                : `独立 Web APK 无法直接调用 Android 的 shell / terminalShell 原生通道。助手桥当前状态：${bridgeStatusLabel(snapshot.status)}${bridgeOnline ? '（桥接在线，但 Shell 仍需要 Khy 客户端的原生提权代理）' : '（未连接）'}。`}
            </p>
            {embedded && (
              <Button variant="secondary" className="mt-2 px-3" onClick={() => void refreshPermission()}>
                重新检测提权状态
              </Button>
            )}
          </div>
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">需要 shell 层的命令</p>
        <p className="mt-1 text-caption text-muted-foreground">
          以下命令在 App 身份下会返回 needs_shell / elevation_required，必须由提权代理执行；涉及 /data 路径的命令同样需要 shell 层。
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {SHELL_ONLY.map((command) => (
            <span key={command} className="rounded-full border border-border bg-surface-muted px-3 py-1 font-mono text-caption text-foreground">
              {command}
            </span>
          ))}
        </div>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <div className="flex items-center gap-2">
          <ShieldAlert className="size-4 text-primary" aria-hidden />
          <p className="text-body font-medium text-foreground">如何开启提权通道</p>
        </div>
        <ol className="mt-3 space-y-2.5">
          {STEPS.map((step, index) => (
            <li key={index} className="flex gap-2.5 text-caption text-muted-foreground">
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/15 text-caption font-medium text-primary">
                {index + 1}
              </span>
              <span className="min-w-0 flex-1">{step}</span>
            </li>
          ))}
        </ol>
      </section>

      <section className="rounded-lg border border-border bg-surface p-4">
        <p className="text-body font-medium text-foreground">Shell 命令</p>
        <p className="mt-1 text-caption text-muted-foreground">白名单示例：am, pm, dumpsys, input, settings, wm, svc, appops…</p>
        <div className="mt-3 space-y-2">
          <Textarea
            label="命令"
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            rows={3}
            disabled={!shellReady}
            className="font-mono"
            placeholder={
              shellReady
                ? '例如：am start -n com.android.settings/.Settings'
                : '连接 Khy 客户端提权通道后可用，例如：am start -n com.android.settings/.Settings'
            }
          />
          <Textarea
            label="工作目录（可选）"
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            rows={1}
            disabled={!shellReady}
            className="font-mono"
            placeholder="/sdcard 或 /data/local/tmp"
          />
        </div>
        {result && (
          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={result.ok ? 'success' : 'danger'}>{result.ok ? '成功' : '失败'}</Badge>
              <span className="text-caption text-muted-foreground">
                退出码 {result.exitCode}
                {result.durationMs ? ` · ${result.durationMs}ms` : ''}
                {result.needsShell || result.elevationRequired ? ' · 需要 shell 层' : ''}
              </span>
            </div>
            {result.message && <p className="rounded-md bg-warning/10 px-3 py-2 text-caption text-warning">{result.message}</p>}
            {result.stdout && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface-muted p-3 font-mono text-caption text-foreground">{result.stdout}</pre>
            )}
            {result.stderr && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-danger/10 p-3 font-mono text-caption text-danger">{result.stderr}</pre>
            )}
          </div>
        )}
        <div className="mt-2 flex flex-wrap gap-2">
          <Button disabled={!shellReady || busy || !command.trim()} loading={busy} onClick={() => void runShell()}>
            {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Play className="size-4" aria-hidden />}
            执行命令
          </Button>
          <Button variant="secondary" onClick={() => navigate('/settings/bridge')}>
            <Cable className="size-4" aria-hidden />
            助手桥设置
          </Button>
          <Button variant="ghost" onClick={() => navigate('/device')}>
            返回设备
          </Button>
        </div>
        <p className={cn('mt-2 flex items-start gap-1.5 text-caption', shellReady ? 'text-success' : 'text-muted-foreground')}>
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
          {shellReady ? '命令由 Khy 客户端宿主执行，结果原样回传。' : '本页会如实显示「未接入」，不会用模拟结果冒充提权成功。'}
        </p>
      </section>
    </div>
  )
}
