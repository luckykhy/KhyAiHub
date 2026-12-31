import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, Repeat2 } from 'lucide-react'

import {
  PET_BUBBLE_MS,
  PET_CARD_WIDTH,
  PET_CHANGED_EVENT,
  PET_DRAG_THRESHOLD,
  PET_FORTUNE,
  PET_BADGE_SIZE,
  clampPetPosition,
  dailyFortune,
  loadPetState,
  petCharacter,
  petImage,
  savePetCharacter,
  savePetPosition,
  setPetHidden,
  type PetCharacterId,
  type PetState,
} from '@/app/khy-os/pet'
import { KhyBrandMark } from '@/app/components/brand/KhyBrandMark'
import { cn } from '@/shared/lib/cn'

interface BubbleLine {
  text: string
  headline?: boolean
}

interface DragState {
  pointerId: number
  startX: number
  startY: number
  originLeft: number
  originBottom: number
  left: number
  bottom: number
  moved: boolean
}

function viewportSize(): { width: number; height: number } {
  if (typeof window === 'undefined') return { width: 390, height: 844 }
  return { width: window.innerWidth, height: window.innerHeight }
}

export function KhyPetOverlay() {
  const [state, setState] = useState<PetState>(() => loadPetState())
  const [viewport, setViewport] = useState(viewportSize)
  const [bubble, setBubble] = useState<BubbleLine[] | null>(null)
  const [lucky, setLucky] = useState(false)
  const bubbleTimer = useRef<number | null>(null)
  const luckyTimer = useRef<number | null>(null)
  const lastIdleIndex = useRef(-1)
  const dragRef = useRef<DragState | null>(null)

  useEffect(() => {
    const sync = () => setState(loadPetState())
    window.addEventListener(PET_CHANGED_EVENT, sync)
    return () => window.removeEventListener(PET_CHANGED_EVENT, sync)
  }, [])

  useEffect(() => {
    const onResize = () => {
      const next = viewportSize()
      setViewport(next)
      setState((current) => {
        const clamped = clampPetPosition(current.left, current.bottom, next.width, next.height)
        if (clamped.left === current.left && clamped.bottom === current.bottom) return current
        return { ...current, ...clamped }
      })
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [])

  useEffect(
    () => () => {
      if (bubbleTimer.current !== null) window.clearTimeout(bubbleTimer.current)
      if (luckyTimer.current !== null) window.clearTimeout(luckyTimer.current)
    },
    [],
  )

  const showBubble = useCallback((lines: BubbleLine[]) => {
    setBubble(lines)
    if (bubbleTimer.current !== null) window.clearTimeout(bubbleTimer.current)
    bubbleTimer.current = window.setTimeout(() => setBubble(null), PET_BUBBLE_MS)
  }, [])

  const character = petCharacter(state.character)

  const greet = useCallback(() => {
    const lines = character.idle
    if (lines.length === 0) return
    let index = Math.floor(Math.random() * lines.length)
    if (lines.length > 1 && index === lastIdleIndex.current) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = Math.floor(Math.random() * lines.length)
        if (candidate !== lastIdleIndex.current) {
          index = candidate
          break
        }
      }
      if (index === lastIdleIndex.current) index = (lastIdleIndex.current + 1) % lines.length
    }
    lastIdleIndex.current = index
    showBubble([{ text: lines[index] }])
  }, [character.idle, showBubble])

  const draw = () => {
    const fortune = dailyFortune(new Date(), state.character)
    const lines: BubbleLine[] = []
    if (character.lucky.length > 0) {
      lines.push({
        text: character.lucky[Math.floor(Math.random() * character.lucky.length)],
        headline: true,
      })
    }
    lines.push({ text: `「${fortune.level.label}」签`, headline: true })
    if (fortune.tip) lines.push({ text: fortune.tip })
    if (fortune.level.hint) lines.push({ text: fortune.level.hint })
    if (fortune.colorName) lines.push({ text: `幸运色：${fortune.colorName}` })
    setLucky(true)
    showBubble(lines)
    if (luckyTimer.current !== null) window.clearTimeout(luckyTimer.current)
    luckyTimer.current = window.setTimeout(() => setLucky(false), PET_BUBBLE_MS)
  }

  const switchCharacter = () => {
    const ids = PET_FORTUNE.characters.map((item) => item.id)
    if (ids.length < 2) return
    const index = ids.indexOf(state.character)
    const next = ids[(index + 1) % ids.length] as PetCharacterId
    setState((current) => ({ ...current, character: next }))
    savePetCharacter(next)
    lastIdleIndex.current = -1
    setLucky(false)
    const target = petCharacter(next)
    const line = target.idle.length > 0 ? target.idle[Math.floor(Math.random() * target.idle.length)] : target.name
    showBubble([{ text: `${target.name} · ${target.title}`, headline: true }, { text: line }])
  }

  const collapse = () => {
    setState((current) => ({ ...current, hidden: true }))
    setPetHidden(true)
    setBubble(null)
    setLucky(false)
  }

  const restore = () => {
    setState((current) => ({ ...current, hidden: false }))
    setPetHidden(false)
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== undefined && event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originLeft: state.left,
      originBottom: state.bottom,
      left: state.left,
      bottom: state.bottom,
      moved: false,
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < PET_DRAG_THRESHOLD) return
    drag.moved = true
    const next = clampPetPosition(drag.originLeft + dx, drag.originBottom - dy, viewport.width, viewport.height)
    drag.left = next.left
    drag.bottom = next.bottom
    setState((current) => ({ ...current, left: next.left, bottom: next.bottom }))
  }

  const finishPointer = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // 指针已释放
    }
    if (cancelled) return
    if (drag.moved) savePetPosition(drag.left, drag.bottom)
    else greet()
  }

  if (state.hidden) {
    const left = Math.min(state.left, Math.max(8, viewport.width - PET_BADGE_SIZE - 8))
    return (
      <button
        type="button"
        aria-label="唤出桌宠"
        onClick={restore}
        style={{ left, bottom: state.bottom }}
        className="pointer-events-auto fixed z-30 flex size-8 items-center justify-center rounded-full border border-primary/50 bg-brand-ink shadow-lg active:scale-95"
      >
        <KhyBrandMark size={20} />
      </button>
    )
  }

  const clamped = clampPetPosition(state.left, state.bottom, viewport.width, viewport.height)

  return (
    <div
      style={{ left: clamped.left, bottom: clamped.bottom, width: PET_CARD_WIDTH }}
      className="pointer-events-none fixed z-30 flex flex-col gap-2"
    >
      {bubble && (
        <div className="pointer-events-none rounded-md border border-border bg-surface px-3 py-1.5 shadow-md">
          {bubble.map((line, index) => (
            <p
              key={index}
              className={cn('text-caption leading-relaxed', line.headline ? 'font-semibold text-foreground' : 'text-muted-foreground')}
            >
              {line.text}
            </p>
          ))}
        </div>
      )}
      <div className="pointer-events-none flex w-full flex-col rounded-lg border border-border bg-surface p-2 shadow-lg">
        <div className="flex h-7 items-center gap-1">
          <KhyBrandMark size={16} />
          <span className="shrink-0 text-caption font-semibold text-foreground">Khy OS</span>
          <span className="min-w-0 flex-1 truncate text-caption text-muted-foreground">{character.name}</span>
          <button
            type="button"
            aria-label="收起桌宠"
            onClick={collapse}
            className="pointer-events-auto flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground active:bg-accent"
          >
            <ChevronDown className="size-4" aria-hidden />
          </button>
        </div>
        <div
          role="img"
          aria-label={`${character.name} 桌宠，拖动可移动，点按打招呼`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(event) => finishPointer(event, false)}
          onPointerCancel={(event) => finishPointer(event, true)}
          className="pointer-events-auto mx-auto flex size-[120px] touch-none select-none items-center justify-center"
        >
          <img
            src={petImage(state.character, lucky)}
            alt=""
            draggable={false}
            className="size-full object-contain"
          />
        </div>
        <div className="flex h-8 items-center justify-center gap-3">
          <button
            type="button"
            aria-label="抽一签"
            onClick={draw}
            className="pointer-events-auto flex size-7 items-center justify-center rounded-full border border-primary/40 bg-brand-ink active:scale-95"
          >
            <KhyBrandMark size={16} />
          </button>
          <button
            type="button"
            aria-label="切换角色"
            onClick={switchCharacter}
            className="pointer-events-auto flex size-7 items-center justify-center rounded-full border border-border text-muted-foreground active:bg-accent"
          >
            <Repeat2 className="size-4" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  )
}
