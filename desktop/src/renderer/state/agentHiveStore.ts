// Agent Hive 房间分组 store（dsh-go 方案阶段 3 的最小版）。
//
// 房间是纯前端聚合视图：会话 → 房间的分组关系持久化在 settings.json
// （desktopAgentRooms），会话/任务/审批的真源都不在这里——房间页只把散在各
// 会话的视图收进一屏。纯函数（增删房间/会话入房）与 IO（读写 settings）
// 分家：前者可单测，后者只在组件边缘调用。
//
// 诚实边界：跨会话任务板/审批聚合需要后端投影（列为增量）；本版任务板如实
// 空态，审批队列聚合「当前会话」待决项。

export interface AgentRoom {
  id: string
  name: string
  /** 入房会话 id（会话真源是 sessionPersistence，房间只记分组关系） */
  sessionIds: string[]
  createdAt: number
}

const ROOMS_KEY = 'desktopAgentRooms'

export function roomsDisabled(): boolean {
  // per-call 读 env（模块加载时求值会让测试/热改 env 失效——env 探针污染坑）
  return String(process.env.KHY_AGENT_ROOMS || '').trim() === '0'
}

/** 新建房间（id 由调用方生成，这里只做结构变换）。 */
export function addRoom(rooms: AgentRoom[], name: string, now: number): AgentRoom[] {
  const trimmed = String(name || '').trim()
  if (!trimmed) return rooms
  return [
    ...rooms,
    { id: `room-${now.toString(36)}-${rooms.length}`, name: trimmed, sessionIds: [], createdAt: now },
  ]
}

/** 删房间（会话的分组关系一并消失，分组不残留孤儿映射）。 */
export function removeRoom(rooms: AgentRoom[], id: string): AgentRoom[] {
  return rooms.filter((room) => room.id !== id)
}

/** 会话入房（已在房则幂等，不重复登记）。 */
export function assignSession(rooms: AgentRoom[], roomId: string, sessionId: string): AgentRoom[] {
  const target = rooms.find((room) => room.id === roomId)
  if (!target || !sessionId) return rooms
  if (target.sessionIds.includes(sessionId)) return rooms
  return rooms.map((room) => (room.id === roomId ? { ...room, sessionIds: [...room.sessionIds, sessionId] } : room))
}

/** 会话出房。 */
export function unassignSession(rooms: AgentRoom[], roomId: string, sessionId: string): AgentRoom[] {
  const target = rooms.find((room) => room.id === roomId)
  if (!target) return rooms
  return rooms.map((room) => (room.id === roomId
    ? { ...room, sessionIds: room.sessionIds.filter((id) => id !== sessionId) }
    : room))
}

/** 读持久化房间（settings.json 的 desktopAgentRooms；非法/缺失回落空表）。 */
export async function loadAgentRooms(): Promise<AgentRoom[]> {
  const api = (window as unknown as { __KHYOS__?: { getSettings?: () => Promise<Record<string, unknown>> } }).__KHYOS__
  const raw = await api?.getSettings?.().catch(() => null)
  const value = raw?.[ROOMS_KEY]
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
    .map((entry) => ({
      id: String(entry.id ?? ''),
      name: String(entry.name ?? '未命名房间'),
      sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds.map((id) => String(id)) : [],
      createdAt: Number(entry.createdAt) || 0,
    }))
    .filter((room) => room.id)
}

/** 写持久化房间（失败不抛——房间分组是便利视图，写不进不该让界面崩）。 */
export async function saveAgentRooms(rooms: AgentRoom[]): Promise<void> {
  const api = (window as unknown as { __KHYOS__?: { setSetting?: (k: string, v: unknown) => Promise<unknown> } }).__KHYOS__
  await api?.setSetting?.(ROOMS_KEY, rooms).catch(() => {})
}
