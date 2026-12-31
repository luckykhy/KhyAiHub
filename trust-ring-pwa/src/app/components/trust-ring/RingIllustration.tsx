import { cn } from '@/shared/lib/cn'

export function RingIllustration({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 160 160" className={cn('h-28 w-28 text-primary', className)} aria-hidden>
      <circle cx="80" cy="80" r="62" fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.5" strokeDasharray="2 5" />
      <circle cx="80" cy="80" r="40" fill="none" stroke="currentColor" strokeOpacity="0.45" strokeWidth="1.5" />
      <circle cx="80" cy="80" r="13" fill="currentColor" fillOpacity="0.9" />
      <circle cx="80" cy="18" r="7" fill="currentColor" />
      <circle cx="42" cy="106" r="6" fill="currentColor" fillOpacity="0.55" />
      <circle cx="119" cy="106" r="6" fill="currentColor" fillOpacity="0.55" />
    </svg>
  )
}
