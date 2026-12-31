import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Bluetooth, CheckCircle2, Link2 } from 'lucide-react'

import { PairingCodeCard } from '@/app/components/trust-ring/PairingCodeCard'
import { blePeerId } from '@/app/trust-ring/services'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { usePageTitle } from '@/app/layout/PageTitle'
import { cn } from '@/shared/lib/cn'
import { Button } from '@/shared/ui/Button'
import { Textarea } from '@/shared/ui/Input'

type PairingMode = 'invite' | 'join'

export function ConnectPage() {
  usePageTitle('添加设备')
  const tr = useTrustRing()
  const navigate = useNavigate()
  const [mode, setMode] = useState<PairingMode>('invite')
  const [answerInput, setAnswerInput] = useState('')
  const [inviteInput, setInviteInput] = useState('')
  const [busy, setBusy] = useState(false)

  const connected = tr.pairing.status === 'connected'

  const handleCreateInvite = async () => {
    setBusy(true)
    try {
      await tr.createInvite()
    } finally {
      setBusy(false)
    }
  }

  const handleComplete = async () => {
    if (!answerInput.trim()) return
    setBusy(true)
    try {
      await tr.completeInvite(answerInput)
    } finally {
      setBusy(false)
    }
  }

  const handleAccept = async () => {
    if (!inviteInput.trim()) return
    setBusy(true)
    try {
      await tr.acceptInvite(inviteInput)
    } finally {
      setBusy(false)
    }
  }

  const blePeers = tr.peers.filter((peer) => peer.transport === 'ble')
  const bleUnconnected = tr.bleDevices.filter(
    (device) => !blePeers.some((peer) => peer.id === blePeerId(device.deviceId)),
  )

  return (
    <div className="page space-y-3">
      {connected ? (
        <div className="rounded-md border border-primary/40 bg-primary-soft p-4 text-center">
          <CheckCircle2 className="mx-auto size-8 text-primary" aria-hidden />
          <p className="mt-2 text-title font-semibold">设备已加入信任环</p>
          <p className="mt-1 text-caption text-muted-foreground">现在可以在环上给它流转图片、剪贴板与任务了。</p>
          <Button block className="mt-3" onClick={() => navigate('/trust-ring')}>
            返回信任环
          </Button>
        </div>
      ) : (
        <div className="flex rounded-md border border-border bg-surface p-1" role="tablist" aria-label="配对方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'invite'}
            onClick={() => setMode('invite')}
            className={cn(
              'min-h-tap flex-1 rounded-sm text-body font-medium transition-colors',
              mode === 'invite' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
            )}
          >
            邀请设备
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'join'}
            onClick={() => setMode('join')}
            className={cn(
              'min-h-tap flex-1 rounded-sm text-body font-medium transition-colors',
              mode === 'join' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
            )}
          >
            加入设备
          </button>
        </div>
      )}

      {!connected && mode === 'invite' && (
        <>
          {!tr.pairing.inviteCode ? (
            <div className="rounded-md bg-surface p-4">
              <p className="text-body font-medium">在其他设备上加入本机</p>
              <p className="mt-1 text-caption text-muted-foreground">
                生成邀请码后，让对方设备打开「Khy 信任环 → 添加设备 → 加入设备」，粘贴邀请码并把应答码发回来。
              </p>
              <Button block className="mt-3" loading={busy} onClick={() => void handleCreateInvite()}>
                生成邀请码
              </Button>
            </div>
          ) : (
            <>
              <PairingCodeCard
                title="让对方扫描或复制这段邀请码"
                code={tr.pairing.inviteCode}
                hint="对方在「加入设备」中粘贴后，会生成应答码；把应答码填到下方即可完成配对。"
              />
              <div className="space-y-2">
                <Textarea
                  label="对方发回的应答码"
                  placeholder="粘贴以 KHY1 开头的应答码"
                  value={answerInput}
                  onChange={(event) => setAnswerInput(event.target.value)}
                  rows={4}
                />
                <Button block loading={busy} disabled={!answerInput.trim()} onClick={() => void handleComplete()}>
                  完成配对
                </Button>
                <Button variant="ghost" block onClick={tr.cancelPairing}>
                  取消邀请
                </Button>
              </div>
            </>
          )}
        </>
      )}

      {!connected && mode === 'join' && (
        <>
          {!tr.pairing.answerCode ? (
            <div className="rounded-md bg-surface p-4">
              <p className="text-body font-medium">把你这台设备加入对方的信任环</p>
              <p className="mt-1 text-caption text-muted-foreground">
                粘贴对方设备生成的邀请码，本机会生成应答码；把应答码发回给对方即可。
              </p>
              <Textarea
                label="邀请码"
                placeholder="粘贴以 KHY1 开头的邀请码"
                value={inviteInput}
                onChange={(event) => setInviteInput(event.target.value)}
                rows={4}
                className="mt-3"
              />
              <Button
                block
                className="mt-3"
                loading={busy}
                disabled={!inviteInput.trim()}
                onClick={() => void handleAccept()}
              >
                生成应答码
              </Button>
            </div>
          ) : (
            <>
              <PairingCodeCard
                title="把这段应答码发回给邀请方"
                code={tr.pairing.answerCode}
                hint="邀请方填入应答码后，两台设备会自动建立局域网直连。"
              />
              <div className="rounded-md border border-border bg-surface p-3">
                <p className="flex items-center gap-2 text-caption text-muted-foreground">
                  <Link2 className="size-4 text-primary" aria-hidden />
                  等待邀请方完成配对…
                </p>
              </div>
              <Button variant="ghost" block onClick={tr.cancelPairing}>
                取消加入
              </Button>
            </>
          )}
        </>
      )}

      {!connected && (
        <div className="space-y-3">
          <div className="rounded-md bg-surface p-4">
            <p className="text-body font-medium">附近的蓝牙设备</p>
            <p className="mt-1 text-caption text-muted-foreground">
              能用的通道会自动一起用：附近的耳机、手表、手环等通过蓝牙接入；手机 / 平板 / 电脑之间用 Wi-Fi 配对与高速传输。
            </p>
            {!tr.bleSupported ? (
              <p className="mt-3 rounded-md border border-border bg-surface-muted px-3 py-2 text-caption text-muted-foreground">
                当前环境没有可用的蓝牙，不影响 Wi-Fi 配对。
              </p>
            ) : (
              <div className="mt-3">
                {tr.bleScanning ? (
                  <Button block variant="secondary" onClick={() => void tr.stopBleScan()}>
                    停止扫描
                  </Button>
                ) : (
                  <Button block onClick={() => void tr.startBleScan()}>
                    扫描附近蓝牙设备
                  </Button>
                )}
              </div>
            )}
          </div>

          {tr.bleSupported && blePeers.length > 0 && (
            <div className="rounded-md bg-surface p-3">
              <p className="pb-1 text-caption font-medium text-muted-foreground">已通过蓝牙连接</p>
              <ul className="space-y-2">
                {blePeers.map((peer) => (
                  <li
                    key={peer.id}
                    className="flex items-center gap-3 rounded-md border border-border bg-surface-muted px-3 py-2"
                  >
                    <Bluetooth className="size-5 shrink-0 text-primary" aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-body">{peer.name}</span>
                    <Button variant="secondary" className="px-3" onClick={() => void tr.disconnectBle(peer.id)}>
                      断开
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {tr.bleSupported && bleUnconnected.length > 0 && (
            <div className="rounded-md bg-surface p-3">
              <p className="pb-1 text-caption font-medium text-muted-foreground">扫描到的蓝牙设备</p>
              <ul className="space-y-2">
                {bleUnconnected.map((device) => (
                  <li
                    key={device.deviceId}
                    className="flex items-center gap-3 rounded-md border border-border bg-surface-muted px-3 py-2"
                  >
                    <Bluetooth className="size-5 shrink-0 text-primary" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-body">{device.name}</p>
                      <p className="text-caption text-muted-foreground">
                        {device.rssi !== null ? `信号 ${device.rssi} dBm` : '附近蓝牙设备'}
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      className="px-3"
                      loading={tr.bleConnectingId === device.deviceId}
                      onClick={() => void tr.connectBle(device)}
                    >
                      连接
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {tr.pairing.error && !connected && (
        <p className="text-caption text-danger" role="alert">
          {tr.pairing.error}
        </p>
      )}

      <div className="rounded-md border border-border bg-surface p-4">
        <p className="text-body font-medium">怎样让设备入环</p>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-caption text-muted-foreground">
          <li>同一浏览器：用同一个 khyaihub 账号再打开一个窗口，会自动以新设备身份入环。</li>
          <li>其他设备：两台设备连接同一个 Wi-Fi，任选一台生成邀请码，互相交换配对码即可点对点直连。</li>
          <li>近场设备用蓝牙、手机 / 平板 / 电脑用 Wi-Fi；能用的通道会自动一起用，只做本地直连，不远程、不上云。</li>
          <li>配对码与流转内容只在本机与对方设备之间传递；刷新或关闭页面后，跨设备需要重新配对一次。</li>
        </ul>
      </div>
    </div>
  )
}
