import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { Check, Copy } from 'lucide-react'

import { invokeNative } from '@/shared/bridge'
import { Button } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/Toast'

function readTokenColor(variable: string): string | undefined {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(variable).trim()
    const parts = raw.split(/\s+/).map(Number)
    if (parts.length === 3 && parts.every((value) => Number.isFinite(value))) {
      return '#' + parts.map((value) => value.toString(16).padStart(2, '0')).join('')
    }
  } catch {
    // 读取失败时退回二维码默认配色
  }
  return undefined
}

export function PairingCodeCard({ title, code, hint }: { title: string; code: string; hint?: string }) {
  const { toast } = useToast()
  const [qr, setQr] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let cancelled = false
    const dark = readTokenColor('--inverse-foreground')
    const light = readTokenColor('--inverse')
    QRCode.toDataURL(code, {
      errorCorrectionLevel: 'L',
      margin: 1,
      width: 360,
      ...(dark && light ? { color: { dark, light } } : {}),
    })
      .then((url) => {
        if (!cancelled) setQr(url)
      })
      .catch(() => {
        if (!cancelled) setQr(null)
      })
    return () => {
      cancelled = true
    }
  }, [code])

  const copy = async () => {
    try {
      await invokeNative('setClipboardData', { data: code })
      setCopied(true)
      toast({ title: '配对码已复制' })
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      toast({ title: '复制失败，请长按下方文本手动复制' })
    }
  }

  return (
    <div className="rounded-md border border-border bg-surface p-4">
      <p className="text-body font-medium">{title}</p>
      {qr ? (
        <div className="mt-3 flex justify-center">
          <div className="w-full max-w-[232px] rounded-md bg-inverse p-3">
            {/* 二维码必须完整显示，不做裁切 */}
            <img src={qr} alt="配对二维码" className="aspect-square w-full object-contain" />
          </div>
        </div>
      ) : (
        <div className="mt-3 flex h-44 items-center justify-center rounded-md bg-surface-muted text-caption text-muted-foreground">
          二维码生成中
        </div>
      )}
      <textarea
        readOnly
        value={code}
        aria-label="配对码文本"
        className="mt-3 h-24 w-full resize-none rounded-md border border-border bg-surface-muted p-3 font-mono text-caption text-foreground"
      />
      <Button variant="secondary" block className="mt-3" onClick={() => void copy()}>
        {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
        {copied ? '已复制' : '复制配对码'}
      </Button>
      {hint && <p className="mt-2 text-caption text-muted-foreground">{hint}</p>}
    </div>
  )
}
