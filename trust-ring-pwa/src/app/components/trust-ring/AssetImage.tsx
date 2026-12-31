import { useEffect, useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'

import { getAsset } from '@/app/trust-ring/assets'
import { cn } from '@/shared/lib/cn'

export function AssetImage({ assetId, className, alt }: { assetId: string; className?: string; alt?: string }) {
  const [url, setUrl] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let created: string | null = null
    getAsset(assetId)
      .then((blob) => {
        if (cancelled || !blob) return
        created = URL.createObjectURL(blob)
        setUrl(created)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      if (created) URL.revokeObjectURL(created)
    }
  }, [assetId])

  if (!url) {
    return (
      <div className={cn('flex items-center justify-center rounded-md bg-surface-muted', className)} aria-hidden>
        <ImageIcon className="size-5 text-muted-foreground" />
      </div>
    )
  }
  return <img src={url} alt={alt ?? '流转图片'} className={cn('object-cover', className)} />
}
