import { useId } from 'react'

import { cn } from '@/shared/lib/cn'

const BLADES = [
  'M 101.532 69.945 A 38 38 0 0 1 69.945 101.532 L 61.647 90.897 A 27 27 0 0 0 88.854 74.55 Z',
  'M 58.055 101.532 A 38 38 0 0 1 26.468 69.945 L 37.103 61.647 A 27 27 0 0 0 53.45 88.854 Z',
  'M 26.468 58.055 A 38 38 0 0 1 58.055 26.468 L 66.353 37.103 A 27 27 0 0 0 39.146 53.45 Z',
  'M 69.945 26.468 A 38 38 0 0 1 101.532 58.055 L 90.897 66.353 A 27 27 0 0 0 74.55 39.146 Z',
]

const CORE =
  'M 64 45 L 83 64 L 64 83 L 45 64 Z M 56 74 L 60 74 L 60 54 L 56 54 Z M 60 66.75 L 70 59.5 L 70 54 L 60 61.25 Z M 60 66.75 L 70 74 L 70 68.5 L 60 61.25 Z'

/** Khy OS 品牌主标：四段弧叶围成的光圈 + 中心菱形内核（K 形负槽）。 */
export function KhyBrandMark({
  size = 24,
  className,
  mono = false,
}: {
  size?: number
  className?: string
  mono?: boolean
}) {
  const id = `khyAmber${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const fill = mono ? 'currentColor' : `url(#${id})`
  return (
    <svg
      viewBox="0 0 128 128"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
      aria-hidden="true"
      focusable="false"
    >
      {!mono && (
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="rgb(var(--brand-amber-bright))" />
            <stop offset="1" stopColor="rgb(var(--brand-amber))" />
          </linearGradient>
        </defs>
      )}
      <g fill={fill}>
        {BLADES.map((d) => (
          <path key={d} d={d} />
        ))}
      </g>
      <path d={CORE} fill={fill} fillRule="evenodd" />
    </svg>
  )
}

/** 品牌块：墨黑底板 + 琥珀主标（与上游 KhyBrandTile 同一形态）。 */
export function KhyBrandTile({
  size = 36,
  markScale = 0.66,
  className,
}: {
  size?: number
  markScale?: number
  className?: string
}) {
  return (
    <span
      style={{ width: size, height: size }}
      className={cn('flex shrink-0 items-center justify-center rounded-md bg-brand-ink', className)}
    >
      <KhyBrandMark size={Math.round(size * markScale)} />
    </span>
  )
}
