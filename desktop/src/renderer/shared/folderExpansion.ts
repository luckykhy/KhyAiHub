// 折叠逻辑的**纯叶子**：判定、文案、持久化形状都在这里，渲染层只负责画。
//
// 为什么独立成模块（红线：不把折叠逻辑写死在单个组件里）：侧栏之外还有别的
// 分组列表（智能整理页、命令中心等）要同样的「默认 N 条 + 展开更多」行为，
// 判定一旦写进组件就会各写一份、各改一次。这里是唯一的判定真源，
// 组件只负责把 resolveFolderItems 的结果画出来。
//
// 零 import —— 便于用 node --test + typescript.transpileModule 直接加载做单测
// （做法同 tests/sidebarProjectClassify.test.cjs）。

/** 折叠态下每个分组默认露出的条目数（超出部分收进「展开更多」） */
export const FOLDER_VISIBLE_ITEM_LIMIT = 5

/**
 * 展开态的持久化形状：folderKey → 用户的明确决定。
 *   true  —— 用户点了「展开更多」，这个分组常驻展开
 *   false —— 用户点了「收起」，这个分组常驻折叠（**用户的意愿不被自动展开顶掉**）
 * 键缺失（undefined）= 用户没表过态，走默认：折叠到 N 条，但当前选中的会话
 * 排在可见区之外时允许自动展开（见 pinnedOutsideLimit）。
 */
export type ExpansionMap = Record<string, boolean>

/** 条目最小形状：折叠判定只需要稳定 id */
export interface FolderItemLike {
  id: string
}

/**
 * 读回持久化的展开表。设置文件/缓存可能被手改，形状不对时丢弃而不是把
 * undefined 灌进判定层（那是崩溃而非降级）。
 */
export function parseExpansionMap(raw: string | null | undefined): ExpansionMap {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: ExpansionMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key && typeof value === 'boolean') out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

/** 写出持久化的展开表：只保留布尔决定（true / false 都有意义，不能丢）。 */
export function serializeExpansionMap(map: ExpansionMap): string {
  const out: ExpansionMap = {}
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'boolean') out[key] = value
  }
  return JSON.stringify(out)
}

export interface ResolveFolderItemsOptions<T extends FolderItemLike> {
  /** 分组内的全部条目（调用方给什么顺序就按什么顺序取，不在这里重排） */
  items: readonly T[]
  /** 折叠态可见条数，默认 FOLDER_VISIBLE_ITEM_LIMIT */
  limit?: number
  /** 用户手动展开的持久化态 */
  expanded?: boolean
  /** 搜索/筛选激活：临时全量展示，不受条数限制，也不改持久化态 */
  forceExpand?: boolean
  /** 必须保持可见的条目 id（当前选中的会话） */
  pinnedId?: string | null
}

export interface ResolvedFolderItems<T> {
  /** 实际要渲染的条目 */
  visible: T[]
  /** 当前没露出来的条目数（「展开更多 (N)」的 N） */
  hiddenCount: number
  /** 是否要渲染「展开更多 / 收起」按钮 */
  canToggle: boolean
  /** 按钮文案（canToggle 为 false 时是空串） */
  toggleLabel: string
  /** 视觉上是否处于展开态 */
  isExpanded: boolean
}

/**
 * 分组内的条目可见性判定 —— 折叠行为的唯一真源。
 *
 * 规则：
 *   1. 搜索/筛选激活 → 全量展示，且不给「收起」按钮（搜索态下收起没有可见
 *      效果，反而会让人以为匹配结果被截断了）。持久化展开态不动，清空搜索即恢复。
 *   2. 条目数不超过 limit → 全展示，无按钮。
 *   3. 用户已展开 → 全展示，按钮变「收起」。
 *   4. 其余 → 只展示前 limit 条；当前选中的会话若不在其中，钉到可见区末尾
 *      （红线：不得出现「选中项被折叠消失」）。
 */
export function resolveFolderItems<T extends FolderItemLike>(
  options: ResolveFolderItemsOptions<T>,
): ResolvedFolderItems<T> {
  const items = options.items
  const limit = Math.max(1, options.limit ?? FOLDER_VISIBLE_ITEM_LIMIT)
  const expanded = options.expanded === true
  const forceExpand = options.forceExpand === true
  const pinnedId = options.pinnedId ?? null

  if (forceExpand) {
    return { visible: items.slice(), hiddenCount: 0, canToggle: false, toggleLabel: '', isExpanded: true }
  }

  if (items.length <= limit) {
    return { visible: items.slice(), hiddenCount: 0, canToggle: false, toggleLabel: '', isExpanded: expanded }
  }

  if (expanded) {
    return { visible: items.slice(), hiddenCount: 0, canToggle: true, toggleLabel: '收起', isExpanded: true }
  }

  const visible = items.slice(0, limit)
  if (pinnedId && !visible.some((item) => item.id === pinnedId)) {
    const pinned = items.find((item) => item.id === pinnedId)
    if (pinned) visible.push(pinned)
  }
  const hiddenCount = items.length - visible.length
  return {
    visible,
    hiddenCount,
    canToggle: true,
    toggleLabel: `展开更多 (${hiddenCount})`,
    isExpanded: false,
  }
}

/**
 * 当前选中的会话是否排在可见区之外 —— 命中时该分组应当自动展开，
 * 否则「选中项被折叠消失」。
 */
export function pinnedOutsideLimit<T extends FolderItemLike>(
  items: readonly T[],
  limit: number,
  pinnedId: string | null | undefined,
): boolean {
  if (!pinnedId) return false
  const bound = Math.max(1, limit)
  const index = items.findIndex((item) => item.id === pinnedId)
  if (index < 0) return false
  return index >= bound
}
