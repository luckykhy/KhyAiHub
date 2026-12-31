import femaleIdle from '@/assets/pet/khy-pet-female-idle.webp'
import femaleLucky from '@/assets/pet/khy-pet-female-lucky.webp'
import koiIdle from '@/assets/pet/khy-pet-koi-idle.webp'
import maleIdle from '@/assets/pet/khy-pet-male-idle.webp'
import maleLucky from '@/assets/pet/khy-pet-male-lucky.webp'
import { storage } from '@/shared/lib/storage'

export type PetCharacterId = 'female' | 'male' | 'koi'

export interface PetLevel {
  id: string
  label: string
  weight: number
  hint: string
}

export interface PetCharacter {
  id: PetCharacterId
  name: string
  title: string
  idle: string[]
  lucky: string[]
}

export interface PetFortuneData {
  levels: PetLevel[]
  tips: string[]
  luckyColors: string[]
  characters: PetCharacter[]
}

export interface DailyFortune {
  seed: number
  dateKey: string
  level: PetLevel
  tip: string
  colorName: string
}

export interface PetState {
  left: number
  bottom: number
  character: PetCharacterId
  hidden: boolean
}

const POSITION_KEY = 'khy_pet_pos'
const CHARACTER_KEY = 'khy_pet_char'
const HIDDEN_KEY = 'khy_pet_hidden'
export const PET_CHANGED_EVENT = 'khy-os:pet-changed'

export const PET_DEFAULT_LEFT = 12
// 留出底部页签（56）+ 聊天输入区的高度，避免默认桌宠挡住附件与输入按钮
export const PET_DEFAULT_BOTTOM = 176
export const PET_CARD_WIDTH = 136
export const PET_CARD_HEIGHT = 204
export const PET_BADGE_SIZE = 32
export const PET_EDGE_MARGIN = 8
export const PET_DRAG_THRESHOLD = 4
export const PET_BUBBLE_MS = 2500

export const PET_FORTUNE: PetFortuneData = {
  levels: [
    { id: 'great', label: '大吉', weight: 1, hint: '今天做什么都顺，放心把压箱底的活儿拿出来。' },
    { id: 'very', label: '吉', weight: 3, hint: '稳中向好，先啃最硬的那一块，剩下的会跟着顺。' },
    { id: 'small', label: '小吉', weight: 4, hint: '小步前进的一天：修小毛病、攒小胜利。' },
    { id: 'steady', label: '平稳', weight: 2, hint: '不必硬推，顺手把桌面和文档理一理也是运。' },
  ],
  tips: [
    '适合把搁置的 PR 合并掉，评审会比你想象得快。',
    '记得先写测试再动手，今天的手感在测试上。',
    '适合清理跑飞的缓存和临时文件。',
    '适合约人过一遍方案，一个人想太久容易拧。',
    '适合把接口文档补齐，未来某天你会感谢自己。',
    '适合把那个一直没归位的配置挪到该在的地方。',
    '适合早睡。明天的事今天做完一半。',
    '适合学一点新东西，一次只学一个点。',
    '适合把版本号和变更日志对齐。',
    '适合给跑了一年的老模块补个单元测试。',
    '适合删掉没人用的开关。',
    '适合在动手前先问一句「为什么现在要做」。',
  ],
  luckyColors: ['琥珀金', '锦鲤橙', '青瓷', '好运红', '米白'],
  characters: [
    {
      id: 'female',
      name: '澪',
      title: '引导者',
      idle: [
        '今天也一起把事情理顺吧～',
        '有事随时叫我，我在这儿。',
        '刚泡了杯茶，要聊聊吗？',
        '慢一点也没关系，先说哪一件？',
        '我把今天的签放在御守里了。',
      ],
      lucky: [
        '今天的签开得很漂亮，接着做。',
        '大吉！别犹豫了，就是现在。',
        '锦鲤都游过来了，这件事能成。',
        '运气站在你这边，去签字吧。',
      ],
    },
    {
      id: 'male',
      name: '凯',
      title: '首席工程师',
      idle: [
        '我在。先看哪一块？',
        '状态不错，说需求。',
        '有拿不准的，来问我。',
        '别急，先把边界划清楚。',
        '我把硬币收起来了，随时开工。',
      ],
      lucky: [
        '签不错，趁热动手。',
        '这运可以，先做最难的那步。',
        '金币都朝你了，冲。',
        '今天适合收尾，别再开新坑。',
      ],
    },
    {
      id: 'koi',
      name: '锦鲤',
      title: '好运使者',
      idle: [
        '水里游一圈，回来看你。',
        '今天想抽一签吗？',
        '我在池底等你叫。',
        '慢慢来，好运会绕回来的。',
        '别急，池水刚好。',
      ],
      lucky: ['签开了，是红色的。', '运势游到你这边了。', '今天适合许个愿。', '锦鲤翻了个身，是好兆头。'],
    },
  ],
}

const PET_IMAGES: Record<PetCharacterId, { idle: string; lucky: string }> = {
  female: { idle: femaleIdle, lucky: femaleLucky },
  male: { idle: maleIdle, lucky: maleLucky },
  koi: { idle: koiIdle, lucky: koiIdle },
}

export function petCharacter(id: PetCharacterId): PetCharacter {
  return PET_FORTUNE.characters.find((item) => item.id === id) ?? PET_FORTUNE.characters[0]
}

export function petImage(id: PetCharacterId, lucky: boolean): string {
  const images = PET_IMAGES[id] ?? PET_IMAGES.female
  return lucky ? images.lucky : images.idle
}

export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  const bytes = new TextEncoder().encode(input)
  for (const byte of bytes) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

export function dateKeyOf(moment: Date): string {
  const month = String(moment.getMonth() + 1).padStart(2, '0')
  const day = String(moment.getDate()).padStart(2, '0')
  return `${moment.getFullYear()}-${month}-${day}`
}

export function dailyFortune(now: Date, characterId: PetCharacterId): DailyFortune {
  const dateKey = dateKeyOf(now)
  const seed = fnv1a32(`${dateKey}:${characterId}`)
  const totalWeight = PET_FORTUNE.levels.reduce((sum, level) => sum + level.weight, 0)
  const remainder = totalWeight > 0 ? seed % totalWeight : 0
  let level = PET_FORTUNE.levels[0] ?? { id: '', label: '', weight: 0, hint: '' }
  let accumulated = 0
  for (const candidate of PET_FORTUNE.levels) {
    accumulated += candidate.weight
    if (remainder < accumulated) {
      level = candidate
      break
    }
  }
  const tips = PET_FORTUNE.tips
  const colors = PET_FORTUNE.luckyColors
  const tip = tips.length > 0 ? tips[Math.floor(seed / 256) % tips.length] : ''
  const colorName = colors.length > 0 ? colors[Math.floor(seed / 65536) % colors.length] : ''
  return { seed, dateKey, level, tip, colorName }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export function clampPetPosition(left: number, bottom: number, width: number, height: number): { left: number; bottom: number } {
  const maxLeft = Math.max(PET_EDGE_MARGIN, width - PET_CARD_WIDTH - PET_EDGE_MARGIN)
  const maxBottom = Math.max(PET_EDGE_MARGIN, height - PET_CARD_HEIGHT - PET_EDGE_MARGIN)
  const minBottom = Math.min(PET_DEFAULT_BOTTOM, maxBottom)
  return {
    left: clamp(left, PET_EDGE_MARGIN, maxLeft),
    bottom: clamp(bottom, minBottom, maxBottom),
  }
}

function isCharacterId(value: unknown): value is PetCharacterId {
  return value === 'female' || value === 'male' || value === 'koi'
}

function readHidden(): boolean {
  const raw = storage.get<string | boolean>(HIDDEN_KEY, '0')
  return raw === true || raw === '1' || raw === 'true'
}

function readPosition(): { left: number; bottom: number } | null {
  const raw = storage.get<unknown>(POSITION_KEY, null)
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.left !== 'number' || typeof record.bottom !== 'number') return null
  if (!Number.isFinite(record.left) || !Number.isFinite(record.bottom)) return null
  return { left: record.left, bottom: record.bottom }
}

export function loadPetState(): PetState {
  const storedCharacter = storage.get<string>(CHARACTER_KEY, '')
  const position = readPosition()
  return {
    left: position?.left ?? PET_DEFAULT_LEFT,
    bottom: position?.bottom ?? PET_DEFAULT_BOTTOM,
    character: isCharacterId(storedCharacter) ? storedCharacter : 'female',
    hidden: readHidden(),
  }
}

function emitChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(PET_CHANGED_EVENT))
}

export function savePetPosition(left: number, bottom: number): void {
  storage.set(POSITION_KEY, { left: Math.round(left), bottom: Math.round(bottom) })
}

export function savePetCharacter(id: PetCharacterId): void {
  storage.set(CHARACTER_KEY, id)
  emitChanged()
}

export function setPetHidden(hidden: boolean): void {
  storage.set(HIDDEN_KEY, hidden ? '1' : '0')
  emitChanged()
}
