// useFolderExpansion —— 「分组列表默认只露 N 条 + 展开更多」的**可复用**状态层。
//
// 判定与文案在纯叶子 ./folderExpansion（可单测），这里只管状态与持久化。
// 组件（侧栏、智能整理页、命令中心……）共用这一个 hook，各列表页的折叠行为
// 因此天然一致；红线「不把折叠逻辑写死在单个组件里」由这一层兜住。
//
// 持久化：renderer localStorage（与侧栏既有的手动排序同一层级的 UI 偏好，
// 不进 settings.json —— 那是配置真源，不该塞一次性界面状态）。
// 键名带项目标识：展开表的键是分组 key 本身，项目分组形如
// `project:D:\Portable\1-code\Khyaihub`，天然按项目分别记忆。
//
// 记住的是**用户的明确决定**（展开 / 收起），不是「当前展开着」——
// 「当前展开着」会随搜索、新会话、选中项变化而变，记住它等于没记。
// 没表过态（键缺失）= 走默认折叠，由调用方按当前选中项决定要不要临时展开。

import { useCallback, useEffect, useState } from 'react'
import {
  FOLDER_VISIBLE_ITEM_LIMIT,
  parseExpansionMap,
  serializeExpansionMap,
  type ExpansionMap,
} from './folderExpansion'

/** 展开态的 localStorage 键（展开表的键再带项目标识） */
export const FOLDER_EXPANSION_STORAGE_KEY = 'khy.sidebar.folderExpansion.v1'

export interface FolderExpansionApi {
  /** 折叠态可见条数 */
  limit: number
  /** 用户的明确决定：true 展开 / false 收起 / undefined 没表过态 */
  decision: (folderKey: string) => boolean | undefined
  isExpanded: (folderKey: string) => boolean
  isCollapsed: (folderKey: string) => boolean
  expand: (folderKey: string) => void
  collapse: (folderKey: string) => void
}

function readDecisions(storageKey: string): ExpansionMap {
  try {
    return parseExpansionMap(window.localStorage.getItem(storageKey))
  } catch {
    // 隐私模式 / 无 localStorage：退化为会话内记忆，功能不受影响。
    return {}
  }
}

function persistDecisions(storageKey: string, decisions: ExpansionMap): void {
  try {
    window.localStorage.setItem(storageKey, serializeExpansionMap(decisions))
  } catch {
    /* 写不进去就保留内存态：下次会话回到默认折叠，不阻塞界面 */
  }
}

export function useFolderExpansion(options?: {
  storageKey?: string
  limit?: number
}): FolderExpansionApi {
  const storageKey = options?.storageKey ?? FOLDER_EXPANSION_STORAGE_KEY
  const limit = options?.limit ?? FOLDER_VISIBLE_ITEM_LIMIT

  // 把 storageKey 一并放进 state：换键时重新读回，而不是把旧键的决定写进新键。
  const [state, setState] = useState<{ key: string; decisions: ExpansionMap }>(() => ({
    key: storageKey,
    decisions: readDecisions(storageKey),
  }))

  useEffect(() => {
    if (state.key === storageKey) return
    setState({ key: storageKey, decisions: readDecisions(storageKey) })
  }, [storageKey, state.key])

  useEffect(() => {
    if (state.key !== storageKey) return
    persistDecisions(storageKey, state.decisions)
  }, [storageKey, state.key, state.decisions])

  const setDecision = useCallback((folderKey: string, value: boolean) => {
    if (!folderKey) return
    setState((prev) => {
      if (prev.decisions[folderKey] === value) return prev
      return { ...prev, decisions: { ...prev.decisions, [folderKey]: value } }
    })
  }, [])

  const expand = useCallback((folderKey: string) => setDecision(folderKey, true), [setDecision])
  const collapse = useCallback((folderKey: string) => setDecision(folderKey, false), [setDecision])

  const decision = useCallback(
    (folderKey: string) => state.decisions[folderKey],
    [state.decisions],
  )
  const isExpanded = useCallback(
    (folderKey: string) => state.decisions[folderKey] === true,
    [state.decisions],
  )
  const isCollapsed = useCallback(
    (folderKey: string) => state.decisions[folderKey] === false,
    [state.decisions],
  )

  return { limit, decision, isExpanded, isCollapsed, expand, collapse }
}
