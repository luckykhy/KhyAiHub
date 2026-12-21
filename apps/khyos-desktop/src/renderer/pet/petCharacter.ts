/**
 * petCharacter —— settings.json 里的 `desktopPetCharacter` 归一。
 *
 * 桌宠窗、主窗内的卡片、设置页读的都是同一个键；值可能是旧版本写的、
 * 手改过的、别的分支留下的 —— 一律当非法并退回默认角色，不要让空值把
 * 素材解析炸成空白窗。
 */
import type { PetCharacterId } from '../components/pet/petFortune'

export function pickPetCharacter(value: unknown): PetCharacterId {
  return value === 'female' || value === 'male' || value === 'koi' ? value : 'female'
}
