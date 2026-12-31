import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ClipboardCopy, ExternalLink, Image as ImageIcon, LayoutGrid, Play, RefreshCw, Sparkles, XCircle } from 'lucide-react'

import { AssetImage } from '@/app/components/trust-ring/AssetImage'
import { RingIllustration } from '@/app/components/trust-ring/RingIllustration'
import { usePageTitle } from '@/app/layout/PageTitle'
import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { khyTaskStateLabel } from '@/app/trust-ring/khyHost'
import { launchClientApp } from '@/app/trust-ring/khyClientBridge'
import type { InboxEntry } from '@/app/trust-ring/types'
import { invokeNative } from '@/shared/bridge'
import { formatBytes, formatDateTime } from '@/shared/lib/format'
import { Button } from '@/shared/ui/Button'
import { Dialog } from '@/shared/ui/Dialog'
import { EmptyState } from '@/shared/ui/Feedback'
import { useToast } from '@/shared/ui/Toast'

function entryTitle(entry: InboxEntry): string {
  if (entry.kind === 'image') return entry.name ?? '图片'
  if (entry.kind === 'task') return entry.title ?? 'Khy 任务'
  if (entry.kind === 'app') return entry.appName ?? '应用'
  return '剪贴板文本'
}

export function TasksPage() {
  usePageTitle('流转记录')
  const tr = useTrustRing()
  const navigate = useNavigate()
  const { toast } = useToast()
  const [preview, setPreview] = useState<InboxEntry | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const khyClient = tr.inKhyClient

  const copyText = async (text: string) => {
    try {
      await invokeNative('setClipboardData', { data: text })
      toast({ title: '已复制到剪贴板' })
    } catch {
      toast({ title: '复制失败，请长按文本手动复制' })
    }
  }

  const openAppLink = async (url: string) => {
    if (!/^https?:\/\//i.test(url)) {
      toast({ title: '仅支持打开 http(s) 链接' })
      return
    }
    try {
      await invokeNative('openUrl', { url })
    } catch {
      toast({ title: '无法打开链接，请复制后在浏览器中打开' })
    }
  }

  const openClientApp = async (packageName: string, name: string) => {
    const ok = await launchClientApp(packageName)
    toast({ title: ok ? `已打开「${name}」` : `未能打开「${name}」，可能未安装` })
  }

  return (
    <div className="page">
      {tr.khyTasks.length > 0 && (
        <section className="mb-4">
          <div className="flex items-baseline justify-between gap-2 pb-2">
            <h2 className="text-title font-semibold text-foreground">Khy-OS 任务</h2>
            <span className="text-caption text-muted-foreground">{tr.khyTasks.length} 个</span>
          </div>
          <ul className="space-y-2">
            {tr.khyTasks.map((task) => (
              <li key={task.id} className="rounded-md bg-surface p-3">
                <div className="flex items-start gap-2">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary">
                    <Sparkles className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 text-body font-medium text-foreground">{task.prompt || 'Khy 任务'}</p>
                    <p className="mt-0.5 text-caption text-muted-foreground">
                      {khyTaskStateLabel(task.state)} · {formatDateTime(new Date(task.updatedAt).toISOString())}
                    </p>
                    {task.result && (
                      <p className="mt-1 line-clamp-4 whitespace-pre-wrap text-caption text-muted-foreground">{task.result}</p>
                    )}
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button variant="secondary" className="px-3" onClick={() => void tr.refreshKhyTask(task.id)}>
                    <RefreshCw className="size-4" aria-hidden />
                    刷新状态
                  </Button>
                  {!['completed', 'failed', 'canceled', 'cancelled', 'rejected', 'input-required'].includes(task.state) && (
                    <Button variant="danger-ghost" className="px-3" onClick={() => void tr.cancelKhyTask(task.id)}>
                      <XCircle className="size-4" aria-hidden />
                      取消任务
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex items-center justify-between gap-2 pb-2">
        <p className="text-caption text-muted-foreground">共 {tr.inbox.length} 条 · 仅保存在本机</p>
        {tr.inbox.length > 0 && (
          <Button variant="danger-ghost" className="px-3" onClick={() => setConfirmClear(true)}>
            清空记录
          </Button>
        )}
      </div>

      {tr.inbox.length === 0 ? (
        <EmptyState
          illustration={<RingIllustration className="h-24 w-24" />}
          title="还没有流转记录"
          description="回到信任环，把图片、剪贴板、任务或应用拖到另一台设备，记录会出现在这里。"
          action={<Button onClick={() => navigate('/trust-ring')}>打开信任环</Button>}
        />
      ) : (
        <ul className="space-y-2">
          {tr.inbox.map((entry) => {
            const isImage = entry.kind === 'image'
            const isTask = entry.kind === 'task'
            const isApp = entry.kind === 'app'
            return (
              <li key={entry.id} className="flex gap-3 rounded-md bg-surface p-3">
                {isImage && entry.assetId ? (
                  <button
                    type="button"
                    onClick={() => setPreview(entry)}
                    aria-label="查看图片"
                    className="shrink-0 self-start overflow-hidden rounded-md active:opacity-80"
                  >
                    <AssetImage assetId={entry.assetId} className="size-20" alt={entry.name ?? '流转图片'} />
                  </button>
                ) : (
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-primary-soft text-primary">
                    {isTask ? (
                      <Sparkles className="size-5" aria-hidden />
                    ) : isApp ? (
                      <LayoutGrid className="size-5" aria-hidden />
                    ) : (
                      <ClipboardCopy className="size-5" aria-hidden />
                    )}
                  </span>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex items-start gap-2">
                    <p className="min-w-0 flex-1 text-body font-medium">{entryTitle(entry)}</p>
                    <span className="shrink-0 text-caption text-muted-foreground">
                      {formatDateTime(new Date(entry.createdAt).toISOString())}
                    </span>
                  </div>
                  <p className="mt-0.5 text-caption text-muted-foreground">
                    {entry.direction === 'in' ? `来自 ${entry.deviceName}` : `发送到 ${entry.deviceName}`}
                    {entry.size ? ` · ${formatBytes(entry.size)}` : ''}
                  </p>
                  {entry.text && (
                    <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-body text-foreground">{entry.text}</p>
                  )}
                  {isApp && (entry.packageName || entry.appLink) && (
                    <p className="mt-1 break-all text-caption text-muted-foreground">
                      {entry.packageName || entry.appLink}
                    </p>
                  )}
                  {(entry.kind === 'text' || isTask) && entry.text && (
                    <div className="mt-2">
                      <Button variant="secondary" className="px-3" onClick={() => void copyText(entry.text ?? '')}>
                        <ClipboardCopy className="size-4" aria-hidden />
                        复制内容
                      </Button>
                    </div>
                  )}
                  {isImage && entry.assetId && (
                    <div className="mt-2">
                      <Button variant="secondary" className="px-3" onClick={() => setPreview(entry)}>
                        <ImageIcon className="size-4" aria-hidden />
                        查看原图
                      </Button>
                    </div>
                  )}
                  {isApp && (entry.appLink || entry.packageName) && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {entry.packageName && khyClient && (
                        <Button
                          variant="secondary"
                          className="px-3"
                          onClick={() => void openClientApp(entry.packageName ?? '', entry.appName ?? '应用')}
                        >
                          <Play className="size-4" aria-hidden />
                          打开应用
                        </Button>
                      )}
                      {entry.appLink && /^https?:\/\//i.test(entry.appLink) && (
                        <Button variant="secondary" className="px-3" onClick={() => void openAppLink(entry.appLink ?? '')}>
                          <ExternalLink className="size-4" aria-hidden />
                          打开应用链接
                        </Button>
                      )}
                      {entry.packageName && (
                        <Button variant="secondary" className="px-3" onClick={() => void copyText(entry.packageName ?? '')}>
                          <ClipboardCopy className="size-4" aria-hidden />
                          复制包名
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <Dialog
        open={!!preview}
        onClose={() => setPreview(null)}
        title="图片预览"
        footer={
          <Button variant="secondary" onClick={() => setPreview(null)}>
            关闭
          </Button>
        }
      >
        {preview?.assetId && (
          <AssetImage
            assetId={preview.assetId}
            alt={preview.name ?? '流转图片'}
            className="max-h-[64dvh] w-full rounded-md object-contain"
          />
        )}
      </Dialog>

      <Dialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title="清空流转记录"
        description="将删除本机上的全部流转记录与图片，且无法恢复。"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmClear(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                tr.clearInbox()
                setConfirmClear(false)
                toast({ title: '已清空流转记录' })
              }}
            >
              清空
            </Button>
          </>
        }
      >
        <p className="text-body text-muted-foreground">仅清理本机记录，不影响其他设备。</p>
      </Dialog>
    </div>
  )
}
