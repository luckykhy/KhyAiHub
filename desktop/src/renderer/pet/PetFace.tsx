/**
 * PetFace —— 贴在立绘上的表情层：一对腮红 + 脸侧的一个符号。
 *
 * 只画矢量，不碰素材。整层 `pointer-events: none`，命中判定仍然只看立绘的 alpha，
 * 所以表情再怎么动都不会改变「哪块区域可以点」。
 *
 * 坐标全部来自 petEmote 里按角色量出来的锚点（归一化），这里是百分比换算。
 */

import type { PetCharacterId } from '../components/pet/petFortune'
import { BLINK_CLOSED_MIN_MS, usePetBlink } from './petBlink'
import { faceAnchorOf, type PetEmote } from './petEmote'

const EMOJI_TINT: Record<Exclude<PetEmote, 'none' | 'zzz'>, string> = {
  heart: '#ff6b8a',
  note: '#3f9bff',
  sparkle: '#ffc93c',
  exclaim: '#ff8a3d',
  sweat: '#4fc4ef',
}

function Glyph({ emote }: { emote: PetEmote }) {
  if (emote === 'none') return null
  if (emote === 'zzz') {
    return (
      <span className="pet-zzz" aria-hidden="true">
        <span>z</span>
        <span>z</span>
        <span>z</span>
      </span>
    )
  }
  const tint = EMOJI_TINT[emote]
  return (
    <svg className="pet-emote-glyph" viewBox="0 0 20 20" aria-hidden="true">
      {emote === 'heart' ? (
        <path
          d="M10 17C10 17 3 12.4 3 8.1 3 5.8 4.8 4.1 7 4.1c1.4 0 2.5.7 3 1.7.5-1 1.6-1.7 3-1.7 2.2 0 4 1.7 4 4 0 4.3-7 8.9-7 8.9z"
          fill={tint}
        />
      ) : null}
      {emote === 'note' ? (
        <g fill={tint}>
          <rect x="11.2" y="3.4" width="1.6" height="10.4" rx="0.8" />
          <path d="M12.4 3.6c2.1.2 3.4 1.1 3.4 2.6 0 .5-.2.9-.5 1.2-.3-1-1.2-1.7-2.9-1.9z" />
          <ellipse cx="9.7" cy="14.2" rx="2.6" ry="2.1" transform="rotate(-18 9.7 14.2)" />
        </g>
      ) : null}
      {emote === 'sparkle' ? (
        <path d="M10 2l1.7 6.3L18 10l-6.3 1.7L10 18l-1.7-6.3L2 10l6.3-1.7z" fill={tint} />
      ) : null}
      {emote === 'sweat' ? (
        <path d="M10 2.4s4.8 6.4 4.8 9.5a4.8 4.8 0 0 1-9.6 0c0-3.1 4.8-9.5 4.8-9.5z" fill={tint} />
      ) : null}
      {emote === 'exclaim' ? (
        <g fill={tint}>
          <rect x="8.9" y="2.6" width="2.4" height="8.2" rx="1.2" />
          <circle cx="10.1" cy="14.6" r="1.45" />
        </g>
      ) : null}
    </svg>
  )
}

export function PetFace({
  character,
  emote,
  blush,
  closed = false,
}: {
  character: PetCharacterId
  emote: PetEmote
  blush: number
  /** 常闭（睡着）。false 时走自发眨眼节律。 */
  closed?: boolean
}) {
  const anchor = faceAnchorOf(character)
  const blink = usePetBlink(closed)
  const lidMode = blink.held ? 'sleep' : blink.closed ? 'blink' : 'open'
  const cheekStyle = { top: `${anchor.cheekV * 100}%` }
  return (
    <div className="pet-face" aria-hidden="true">
      {/* 眼皮层：肤色椭圆盖住眼睛 + 闭合睫毛线。始终挂载，由 data-lid 区分
          睁眼 / 眨眼动画 / 睡着常闭；opacity 交给 petLid.css，不写内联值。 */}
      {[-1, 1].map((side) => (
        <span
          key={side}
          className="pet-lid"
          data-lid={lidMode}
          style={{
            left: `${(anchor.eyeU + side * anchor.eyeSep) * 100}%`,
            top: `${anchor.eyeV * 100}%`,
            width: `${anchor.eyeW * 100}%`,
            height: `${anchor.eyeH * 100}%`,
            background: anchor.lidColor,
            '--pet-lash': anchor.lashColor,
            '--pet-blink-ms': `${Math.round(blink.durationMs || BLINK_CLOSED_MIN_MS)}ms`,
          } as React.CSSProperties}
        />
      ))}
      {blush > 0 ? (
        <>
          <span
            className="pet-cheek"
            style={{ ...cheekStyle, left: `${(anchor.cheekU - anchor.cheekSep) * 100}%`, opacity: blush }}
          />
          <span
            className="pet-cheek"
            style={{ ...cheekStyle, left: `${(anchor.cheekU + anchor.cheekSep) * 100}%`, opacity: blush }}
          />
        </>
      ) : null}
      {emote !== 'none' ? (
        <span
          className="pet-emote"
          data-emote={emote}
          style={{ left: `${anchor.emoteU * 100}%`, top: `${anchor.emoteV * 100}%` }}
        >
          <Glyph emote={emote} />
        </span>
      ) : null}
    </div>
  )
}
