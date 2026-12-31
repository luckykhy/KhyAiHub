import { useEffect, useRef, type PointerEvent } from 'react'

import { getDeviceTypeMeta } from '@/app/trust-ring/services'
import type { DeviceProfile } from '@/app/trust-ring/types'
import { cn } from '@/shared/lib/cn'

interface SelfScreenThumbProps {
  device: DeviceProfile
  selected: boolean
  flowState: 'idle' | 'ok' | 'blocked'
  flowCount: number
  mirrorStream: MediaStream | null
  mirrorSupported: boolean
  mirrorSharedCount: number
  onSelect: (deviceId: string) => void
  onRequestMirror: () => void
  onStopMirror: () => void
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void
}

function MiniRing({ small = false }: { small?: boolean }) {
  return (
    <span className={cn('relative flex items-center justify-center', small ? 'size-6' : 'size-8')}>
      <span aria-hidden className="absolute inset-0 rounded-full border border-dashed border-primary/40" />
      <span
        aria-hidden
        className={cn('absolute inset-0 m-auto rounded-full border border-primary/60', small ? 'size-4' : 'size-5')}
      />
      <span
        aria-hidden
        className={cn('animate-breathe absolute inset-0 m-auto rounded-full bg-primary/40', small ? 'size-3' : 'size-4')}
      />
      <span aria-hidden className={cn('relative rounded-full bg-primary', small ? 'size-1' : 'size-1.5')} />
    </span>
  )
}

function MiniChrome({ compact = false }: { compact?: boolean }) {
  return (
    <>
      <span aria-hidden className="flex shrink-0 items-center justify-between">
        <span className="flex items-center gap-0.5">
          <span className="size-0.5 rounded-full bg-foreground/50" />
          <span className="size-0.5 rounded-full bg-foreground/30" />
          <span className="size-0.5 rounded-full bg-foreground/20" />
        </span>
        <span className="flex items-center gap-0.5">
          <span className="h-0.5 w-2 rounded-full bg-foreground/30" />
          <span className="h-1 w-1.5 rounded-sm border border-foreground/30" />
        </span>
      </span>
      <span className="flex flex-1 items-center justify-center">
        <MiniRing small={compact} />
      </span>
      <span aria-hidden className={cn('mx-auto h-0.5 shrink-0 rounded-full bg-foreground/20', compact ? 'w-4' : 'w-8')} />
    </>
  )
}

/**
 * 信任环中心：
 * - 默认显示当前设备的屏幕缩影（按设备类型显示笔记本 / 手机 / 平板外框与迷你画面）
 * - 点按授权后切换为真实屏幕实时镜像（仅本机预览，不上传、不落盘）；再点一次停止
 */
export function SelfScreenThumb({
  device,
  selected,
  flowState,
  flowCount,
  mirrorStream,
  mirrorSupported,
  mirrorSharedCount,
  onSelect,
  onRequestMirror,
  onStopMirror,
  onPointerDown,
}: SelfScreenThumbProps) {
  const meta = getDeviceTypeMeta(device.type)
  const blocked = flowState === 'blocked'
  const isLaptop = device.type === 'pc'
  const isTablet = device.type === 'tablet'
  const mirroring = !!mirrorStream
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video || !mirrorStream) return
    if (video.srcObject !== mirrorStream) video.srcObject = mirrorStream
    void video.play().catch(() => undefined)
    return () => {
      if (video.srcObject === mirrorStream) video.srcObject = null
    }
  }, [mirrorStream])

  return (
    <div
      className="absolute z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1"
      style={{ left: '50%', top: '50%' }}
    >
      <div className="relative flex items-center justify-center">
        <span aria-hidden className="animate-breathe pointer-events-none absolute -inset-4 rounded-full bg-primary/30 blur-xl" />
        <span aria-hidden className="animate-ripple pointer-events-none absolute -inset-1 rounded-full border border-primary/45" />
        <span
          aria-hidden
          className="animate-ripple pointer-events-none absolute -inset-3 rounded-full border border-primary/25"
          style={{ animationDelay: '1.4s' }}
        />
        <button
          type="button"
          data-device-id={device.id}
          aria-label={
            mirroring
              ? `本机（${meta.label}），实时屏幕镜像中，点按停止`
              : mirrorSupported
                ? `本机（${meta.label}），点按开启实时屏幕镜像`
                : `本机（${meta.label}）`
          }
          aria-pressed={selected}
          onClick={() => {
            onSelect(device.id)
            if (mirroring) onStopMirror()
            else onRequestMirror()
          }}
          onPointerDown={onPointerDown}
          className={cn(
            'relative flex size-28 touch-none items-center justify-center rounded-full border shadow-lg backdrop-blur transition-transform duration-base active:scale-95',
            mirroring
              ? 'overflow-hidden border-primary/60 bg-background'
              : 'border-primary/30 bg-gradient-to-b from-primary/20 via-surface/90 to-background',
            selected && 'ring-1 ring-primary/80 ring-offset-2 ring-offset-background',
            flowState === 'ok' && 'scale-105 ring-2 ring-primary ring-offset-2 ring-offset-background',
            blocked && 'opacity-45 grayscale',
          )}
        >
          {mirrorStream ? (
            <>
              <video
                ref={videoRef}
                className="size-full rounded-full object-cover"
                muted
                playsInline
                autoPlay
                aria-label="本机屏幕实时镜像"
              />
              <span
                aria-hidden
                className="pointer-events-none absolute inset-0 rounded-full bg-gradient-to-b from-primary/15 via-transparent to-background/60"
              />
              <span aria-hidden className="pointer-events-none absolute inset-0 rounded-full border border-primary/40" />
            </>
          ) : isLaptop ? (
            <span className="relative flex flex-col items-center">
              <span className="relative flex h-14 w-20 flex-col gap-1 overflow-hidden rounded-lg border border-primary/35 bg-surface/90 p-1.5 shadow-md">
                <MiniChrome />
              </span>
              <span aria-hidden className="mt-0.5 h-1 w-24 rounded-full bg-primary/30" />
              <span aria-hidden className="h-0.5 w-4 rounded-full bg-background" />
            </span>
          ) : (
            <span
              className={cn(
                'relative flex flex-col gap-1 overflow-hidden rounded-xl border border-primary/35 bg-surface/90 p-1.5 shadow-md',
                isTablet ? 'h-20 w-14' : 'h-20 w-12',
              )}
            >
              {!isTablet && <span aria-hidden className="mx-auto h-1 w-4 shrink-0 rounded-full bg-foreground/20" />}
              <MiniChrome compact />
            </span>
          )}
        </button>
      </div>
      <span className="whitespace-nowrap rounded-full bg-primary/15 px-2.5 py-0.5 text-body font-medium text-primary backdrop-blur">
        {mirroring ? '本机 · 实时镜像' : '本机'}
        {mirroring && mirrorSharedCount > 0 && (
          <span className="text-caption font-normal text-primary/90"> · 共享 {mirrorSharedCount} 台</span>
        )}
        {!mirroring && mirrorSupported && (
          <span className="text-caption font-normal text-muted-foreground"> · 点按镜像</span>
        )}
      </span>
      {flowCount > 0 && (
        <span className="rounded-full bg-primary-soft px-2 py-0.5 text-caption font-medium text-primary">
          流转中 {flowCount}
        </span>
      )}
    </div>
  )
}
