export interface AvatarPreset {
  label: string
  bg: string
  fg: string
}

export const AVATARS: AvatarPreset[] = [
  { label: '天青', bg: 'bg-gradient-to-br from-primary to-primary/60', fg: 'text-primary-foreground' },
  { label: '松绿', bg: 'bg-gradient-to-br from-success to-success/60', fg: 'text-success-foreground' },
  { label: '琥珀', bg: 'bg-gradient-to-br from-warning to-warning/60', fg: 'text-warning-foreground' },
  { label: '绯红', bg: 'bg-gradient-to-br from-danger to-danger/60', fg: 'text-danger-foreground' },
]

export function avatarPreset(index: number): AvatarPreset {
  return AVATARS[Math.abs(index) % AVATARS.length]
}

export function avatarInitial(name: string): string {
  const first = name.trim().charAt(0)
  return first ? first.toUpperCase() : 'K'
}
