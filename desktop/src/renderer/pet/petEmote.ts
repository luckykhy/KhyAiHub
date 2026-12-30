/**
 * petEmote —— 桌宠的「表情」层：浮在脸侧的小符号 + 脸颊腮红。
 *
 * 立绘是一整张、脸没有分层，所以**不能**改五官。能诚实做到的是两层附加物：
 *   1. 矢量符号（心、音符、Zzz、感叹号、汗滴、闪光）浮在脸侧，随状态出现；
 *   2. 一层很淡的腮红贴在脸颊上（害羞、被拎起来、跳舞时最明显）。
 *
 * 腮红位置不是猜的：三张立绘各自用 512px 原图叠归一化网格量过 —— 女角色的
 * 腮红画在 v≈0.335，男角色 v≈0.347，锦鲤那对白点腮红在 v≈0.424（脸更矮更宽）。
 * 换成统一常量会在锦鲤身上飘到额头上去，所以按角色分别记。
 *
 * 符号放在**脸侧偏上**而不是正头顶：窗只有 176 宽、头顶只剩 20 来像素，
 * 正上方正好是气泡的位置 —— 被摸头时「心」和「今天也一起把事情理顺吧～」
 * 会叠在一起。贴着脸颊外侧就没这个问题，读起来也更像漫画里的对白符号。
 *
 * 坐标是**立绘框内的归一化值**（0–1，从左上角起），渲染层直接当百分比用。
 */

import type { PetCharacterId } from '../components/pet/petFortune'
import type { PetState } from './petAnimation'

export type PetEmote = 'none' | 'heart' | 'note' | 'sparkle' | 'zzz' | 'exclaim' | 'sweat'

export interface EmoteSpec {
  emote: PetEmote
  /** 腮红强度 0–1；0 = 不画。 */
  blush: number
}

const BY_STATE: Record<PetState, EmoteSpec> = {
  idle: { emote: 'none', blush: 0 },
  wave: { emote: 'note', blush: 0.18 },
  run: { emote: 'none', blush: 0 },
  drag: { emote: 'exclaim', blush: 0.3 },
  fall: { emote: 'sweat', blush: 0.1 },
  land: { emote: 'none', blush: 0.1 },
  stretch: { emote: 'none', blush: 0.15 },
  hop: { emote: 'exclaim', blush: 0.25 },
  spin: { emote: 'sparkle', blush: 0.2 },
  dance: { emote: 'note', blush: 0.3 },
  shy: { emote: 'heart', blush: 0.55 },
  sit: { emote: 'none', blush: 0 },
  sleep: { emote: 'zzz', blush: 0.2 },
  wake: { emote: 'exclaim', blush: 0.4 },
}

export function emoteOf(state: PetState): EmoteSpec {
  return BY_STATE[state] ?? { emote: 'none', blush: 0 }
}

export interface PetFaceAnchor {
  /** 两颊中点的横向位置 */
  cheekU: number
  /** 脸颊高度 */
  cheekV: number
  /** 单侧脸颊相对中点的横向偏移（正数，左右各一份） */
  cheekSep: number
  /** 表情符号的锚点（脸侧偏上） */
  emoteU: number
  emoteV: number
  /**
   * 眼睛（眨眼眼皮层用）。立绘是静态图，眨眼 = 一层肤色眼皮盖住眼睛 +
   * 一条闭合睫毛线（PetFace 按 `blink` 开关显隐）。锚点都按 512px 原图
   * 叠归一化网格量出，量法与腮红一致。
   */
  /** 两眼中点的横向位置 */
  eyeU: number
  /** 单只眼相对中点的横向偏移 */
  eyeSep: number
  /** 眼睛高度 */
  eyeV: number
  /** 单侧眼皮覆盖宽/高（略大于虹膜 + 描边，盖不住就露馅） */
  eyeW: number
  eyeH: number
  /** 眼皮底色：取自立绘眼周肤色，偏了会像贴了块补丁 */
  lidColor: string
  /** 闭合睫毛线颜色 */
  lashColor: string
}

const FACE: Record<PetCharacterId, PetFaceAnchor> = {
  // 女：猫耳在 v≈0.11，发顶 0.185，眼睛 0.29，腮红 0.335
  female: {
    cheekU: 0.49, cheekV: 0.335, cheekSep: 0.105, emoteU: 0.7, emoteV: 0.23,
    eyeU: 0.4945, eyeSep: 0.0495, eyeV: 0.3, eyeW: 0.075, eyeH: 0.056,
    lidColor: '#ebccc6', lashColor: 'rgba(74, 58, 56, 0.85)',
  },
  // 男：发顶 0.12，眼睛 0.30，腮红 0.347
  male: {
    cheekU: 0.505, cheekV: 0.347, cheekSep: 0.095, emoteU: 0.71, emoteV: 0.245,
    eyeU: 0.491, eyeSep: 0.071, eyeV: 0.307, eyeW: 0.078, eyeH: 0.052,
    lidColor: '#f7cbac', lashColor: 'rgba(52, 44, 40, 0.85)',
  },
  // 锦鲤：本身就是圆脸，脸上那对白点是画上去的腮红，位置在 0.424
  koi: {
    cheekU: 0.48, cheekV: 0.424, cheekSep: 0.135, emoteU: 0.76, emoteV: 0.32,
    eyeU: 0.4885, eyeSep: 0.0955, eyeV: 0.373, eyeW: 0.092, eyeH: 0.068,
    lidColor: '#fdc347', lashColor: 'rgba(30, 30, 28, 0.85)',
  },
}

export function faceAnchorOf(character: PetCharacterId): PetFaceAnchor {
  return FACE[character] ?? FACE.female
}
