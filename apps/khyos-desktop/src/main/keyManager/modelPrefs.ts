// modelPrefs — 每个模型的本地覆盖项（当前只有上下文窗口）。
//
// 只覆盖「清单里没有精确数值」或与套餐不一致的情况；值由
// computeSlotContextCap 消费，应用 Claude Code 槽位时写进
// CLAUDE_CODE_MAX_CONTEXT_TOKENS。没有消费方的字段（最大输出/能力/推理参数）
// 不在这里存 —— 存了也不会生效，等于对用户撒谎。
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { getDataHome } from './keyStore.ts'

export interface ModelPref {
  /** 上下文窗口（tokens）；缺省 = 用模型清单里的值。 */
  context?: number
}
export type ModelPrefs = Record<string, ModelPref>

const FILE = 'model_prefs.json'

export async function readModelPrefs(): Promise<ModelPrefs> {
  try {
    const raw = await fs.readFile(path.join(getDataHome(), FILE), 'utf-8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as ModelPrefs) : {}
  } catch {
    return {}
  }
}

/** 写入或清除一个模型的覆盖项；context 非正数视为清除。 */
export async function setModelPrefs(model: string, patch: ModelPref | null): Promise<ModelPrefs> {
  const id = String(model || '').trim()
  const prefs = await readModelPrefs()
  if (!id) return prefs
  const context = Number(patch?.context)
  if (patch === null || !Number.isFinite(context) || context <= 0) {
    delete prefs[id]
  } else {
    prefs[id] = { ...prefs[id], context }
  }
  await fs.mkdir(getDataHome(), { recursive: true })
  const file = path.join(getDataHome(), FILE)
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify(prefs, null, 2), 'utf-8')
  await fs.rename(tmp, file)
  return prefs
}
