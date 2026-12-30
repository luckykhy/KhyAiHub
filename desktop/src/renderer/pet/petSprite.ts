/**
 * petSprite —— 桌宠窗的素材解析：立绘帧 + （可选）逐帧精灵表。
 *
 * 默认走**两张立绘**：idle 与 wave（wave 那张是 `core/works/brand/pet/anims/` 里的
 * 举手帧，由 `core/scripts/brand/sync-pet-assets.mjs` 同步过来）。没有 wave 素材的
 * 角色（凯 / 锦鲤）退回 idle 一张，挥手退化成程序化摆动 —— 画面上不能出现空图。
 *
 * **替换接口**：把 `anims/<character>/manifest.json` 放进来即可切到逐帧模式，
 * 结构见 `PetClipManifest`。状态机与姿态采样都不用改：`frameOf()` 决定要哪一
 * 组帧，`PetRoot` 按 fps 累加器切图。manifest 缺失 ⇒ 仍然走立绘，不报错。
 */

import type { PetCharacterId } from '../components/pet/petFortune'

export type PetClipName = 'idle' | 'wave' | 'run'

export interface PetClip {
  frames: string[]
  fps: number
}

/** 逐帧模式的可选清单：只写有的，缺的组回落到立绘。 */
export interface PetClipManifest {
  fps?: number
  idle?: string[]
  wave?: string[]
  run?: string[]
}

export interface PetSprites {
  /** 静止帧（也是命中掩码的来源） */
  idle: string
  /** 挥手帧；没有专门素材时等于 idle */
  wave: string
  /** 逐帧清单；null = 程序化模式 */
  clips: Record<PetClipName, PetClip | null>
}

type ImageModule = { default: string }

/** 三个角色的立绘按需加载：一张 350–430 kB，而 176px 的窗一次只画一个角色。
 *  三张都静态 import 就会全钉进入口 chunk（实测多出 1 MB 的 modulepreload）。 */
const STILL_LOADERS: Record<PetCharacterId, () => Promise<ImageModule>> = {
  female: () => import('@/assets/pet/khy-pet-female-idle-cutout.png'),
  male: () => import('@/assets/pet/khy-pet-male-idle-cutout.png'),
  koi: () => import('@/assets/pet/khy-pet-koi-idle-cutout.png'),
}

/** 只有澪有举手帧（D1=A 抠出来的那张）。 */
const WAVE_LOADERS: Partial<Record<PetCharacterId, () => Promise<ImageModule>>> = {
  female: () => import('@/assets/pet/anims/khy-pet-female-wave-cutout.png'),
}

/** 逐帧帧文件按文件名索引（`?url` 不内联，帧多时也扛得住）。 */
const FRAME_URLS = import.meta.glob('../assets/pet/anims/**/*.png', {
  import: 'default',
  query: '?url',
  eager: true,
}) as Record<string, string>

const MANIFESTS = import.meta.glob('../assets/pet/anims/**/manifest.json', {
  import: 'default',
  eager: true,
}) as Record<string, PetClipManifest>

function frameUrlOf(fileName: string): string | null {
  for (const [key, url] of Object.entries(FRAME_URLS)) {
    if (key.endsWith('/' + fileName)) return url
  }
  return null
}

function clipOf(frames: string[] | undefined, fps: number): PetClip | null {
  if (!frames || frames.length === 0) return null
  const urls: string[] = []
  for (const name of frames) {
    const url = frameUrlOf(name)
    if (url) urls.push(url)
  }
  return urls.length > 0 ? { frames: urls, fps } : null
}

function clipsOf(character: PetCharacterId): Record<PetClipName, PetClip | null> {
  const manifestKey = Object.keys(MANIFESTS).find((key) => key.includes(`/anims/${character}/`))
  const manifest = manifestKey ? MANIFESTS[manifestKey] : undefined
  const fps = typeof manifest?.fps === 'number' && manifest.fps > 0 ? manifest.fps : 8
  return {
    idle: clipOf(manifest?.idle, fps),
    wave: clipOf(manifest?.wave, fps),
    run: clipOf(manifest?.run, fps),
  }
}

export async function loadSprites(character: PetCharacterId): Promise<PetSprites> {
  const idle = (await STILL_LOADERS[character]()).default
  const waveLoader = WAVE_LOADERS[character]
  let wave = idle
  if (waveLoader) {
    try {
      wave = (await waveLoader()).default
    } catch {
      // 帧素材缺失不该让桌宠变空白：退回 idle，挥手走程序化摆动。
      wave = idle
    }
  }
  return { idle, wave, clips: clipsOf(character) }
}

/** 角色是否真的有一套逐帧动画（决定要不要走累加器）。 */
export function hasClips(sprites: PetSprites | null): boolean {
  if (!sprites) return false
  return Boolean(sprites.clips.idle || sprites.clips.wave || sprites.clips.run)
}
