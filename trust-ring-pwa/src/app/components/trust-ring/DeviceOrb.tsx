import type { PointerEvent } from 'react'

import { osLabel } from '@/app/trust-ring/platform'
import { getDeviceTypeMeta } from '@/app/trust-ring/services'
import type { DeviceProfile } from '@/app/trust-ring/types'
import { cn } from '@/shared/lib/cn'

export type OrbFlowState = 'idle' | 'ok' | 'blocked'

interface DeviceOrbProps {
  device: DeviceProfile
  isSelf: boolean
  selected: boolean
  flowState: OrbFlowState
  flowCount: number
  left: number
  top: number
  large?: boolean
  online?: boolean
  channelLabel?: string
  onSelect: (deviceId: string) => void
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void
}

export function DeviceOrb({
  device,
  isSelf,
  selected,
  flowState,
  flowCount,
  left,
  top,
  large = false,
  online = true,
  channelLabel,
  onSelect,
  onPointerDown,
}: DeviceOrbProps) {
  const meta = getDeviceTypeMeta(device.type)
  const osText = osLabel(device.os)
  const Icon = meta.icon
  const blocked = flowState === 'blocked'
  const offline = !online
  const breathing = !blocked && !offline && (isSelf || selected || flowCount > 0)
  const sizeClass = large ? 'size-24' : 'size-16'
  const iconClass = large ? 'size-9' : 'size-6'

  return (
    <div
      className="absolute z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1"
      style={{ left: `${left}%`, top: `${top}%` }}
    >
      <div className="relative">
        {breathing && (
          <>
            <span
              aria-hidden
              className={cn(
                'animate-breathe pointer-events-none absolute rounded-full bg-primary/30 blur-xl',
                large ? '-inset-4' : '-inset-2',
              )}
            />
            <span
              aria-hidden
              className={cn(
                'animate-ripple pointer-events-none absolute rounded-full border border-primary/50',
                large ? '-inset-1' : '-inset-0.5',
              )}
            />
            {large && (
              <span
                aria-hidden
                className="animate-ripple pointer-events-none absolute -inset-3 rounded-full border border-primary/25"
                style={{ animationDelay: '1.4s' }}
              />
            )}
          </>
        )}
        {large && (
          <span aria-hidden className="pointer-events-none absolute -inset-1 rounded-full border border-primary/30" />
        )}
        <button
          type="button"
          data-device-id={device.id}
          aria-label={`${isSelf ? '本机' : device.name}（${[meta.label, osText, channelLabel].filter(Boolean).join('，')}）`}
          aria-pressed={selected}
          onClick={() => onSelect(device.id)}
          onPointerDown={onPointerDown}
          className={cn(
            'relative flex touch-none items-center justify-center overflow-hidden rounded-full border shadow-lg transition-transform duration-base active:scale-95',
            sizeClass,
            isSelf
              ? 'border-primary/50 bg-gradient-to-br from-primary via-primary to-primary/70 text-primary-foreground'
              : 'border-border/80 bg-gradient-to-br from-surface via-surface to-surface-muted text-foreground',
            selected && !blocked && 'ring-2 ring-primary ring-offset-2 ring-offset-background',
            flowState === 'ok' && 'scale-105 ring-2 ring-primary ring-offset-2 ring-offset-background',
            (blocked || offline) && 'opacity-45 grayscale',
          )}
        >
          <span
            aria-hidden
            className={cn(
              'pointer-events-none absolute inset-0 rounded-full bg-gradient-to-b',
              isSelf ? 'from-foreground/25 via-transparent to-background/25' : 'from-foreground/10 via-transparent to-background/30',
            )}
          />
          <Icon className={cn('relative', iconClass)} aria-hidden />
        </button>
      </div>
      <span
        className={cn(
          'max-w-[96px] truncate rounded-full px-2 py-0.5 text-center font-medium backdrop-blur transition-colors',
          large ? 'text-body' : 'text-caption',
          isSelf
            ? 'bg-primary/15 text-primary'
            : blocked || offline
              ? 'bg-surface/60 text-muted-foreground'
              : 'bg-surface/70 text-foreground',
        )}
      >
        {isSelf ? '本机' : device.name}
      </span>
      {!isSelf && (osText || channelLabel) && (
        <span className="flex items-center gap-0.5 whitespace-nowrap text-caption text-muted-foreground">
          {meta.label}
          {osText && (
            <>
              <span aria-hidden>·</span>
              {osText}
            </>
          )}
          {channelLabel && (
            <>
              <span aria-hidden>·</span>
              {channelLabel}
            </>
          )}
        </span>
      )}
      {offline && !isSelf && (
        <span className="rounded-full bg-surface-muted px-2 py-0.5 text-caption font-medium text-muted-foreground">
          离线
        </span>
      )}
      {!blocked && !offline && flowCount > 0 && (
        <span className="rounded-full bg-primary-soft px-2 py-0.5 text-caption font-medium text-primary">
          流转中 {flowCount}
        </span>
      )}
    </div>
  )
}
