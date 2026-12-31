import { useEffect, useRef } from 'react'

import { Button } from '@/shared/ui/Button'

export function ScreenViewer({
  stream,
  title,
  onStop,
  stopLabel = '结束共享',
}: {
  stream: MediaStream
  title: string
  onStop: () => void
  stopLabel?: string
}) {
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.srcObject = stream
    void video.play().catch(() => undefined)
    return () => {
      video.srcObject = null
    }
  }, [stream])

  return (
    <div className="rounded-md border border-primary/40 bg-surface p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-body font-medium">{title}</p>
        <Button variant="secondary" onClick={onStop}>
          {stopLabel}
        </Button>
      </div>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        aria-label={title}
        className="mt-2 aspect-video max-h-44 w-full rounded-md bg-background object-contain"
      />
    </div>
  )
}
