import { useNavigate } from 'react-router-dom'
import { AlertTriangle, Cable, CheckCircle2, ShieldAlert, Terminal } from 'lucide-react'

import { useBridge, bridgeStatusLabel } from '@/app/khy-os/bridge'
import { usePageTitle } from '@/app/layout/PageTitle'
import { Badge } from '@/shared/ui/Badge'
import { Button } from '@/shared/ui/Button'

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
  const { snapshot } = useBridge()
  const bridgeOnline = snapshot.status === 'online'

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
              <Badge tone="warning">未接入提权通道</Badge>
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              Shell 命令卡与白名单来自 Khy-OS 源码。部分系统命令只有在 shell 层（uid 2000）才能生效；当前只有 App 身份时会明确拒绝，不会伪造成功。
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
              独立 Web APK 无法直接调用 Android 的 shell / terminalShell 原生通道。助手桥当前状态：{bridgeStatusLabel(snapshot.status)}
              {bridgeOnline ? '（桥接在线，但 Shell 仍需要 Khy 客户端的原生提权代理）' : '（未连接）'}。
            </p>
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
        <textarea
          rows={3}
          disabled
          placeholder="连接 Khy 客户端提权通道后可用，例如：am start -n com.android.settings/.Settings"
          className="mt-3 w-full resize-none rounded-md border border-input bg-surface-muted px-3 py-2.5 font-mono text-caption text-muted-foreground placeholder:text-muted-foreground disabled:opacity-70"
        />
        <div className="mt-2 flex flex-wrap gap-2">
          <Button disabled>执行命令（需提权通道）</Button>
          <Button variant="secondary" onClick={() => navigate('/settings/bridge')}>
            <Cable className="size-4" aria-hidden />
            助手桥设置
          </Button>
          <Button variant="ghost" onClick={() => navigate('/device')}>
            返回设备
          </Button>
        </div>
        <p className="mt-2 flex items-start gap-1.5 text-caption text-muted-foreground">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
          本页会如实显示「未接入」，不会用模拟结果冒充提权成功。
        </p>
      </section>
    </div>
  )
}
