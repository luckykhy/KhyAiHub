import { useState, useEffect, useCallback } from 'react'
import { Icon } from '../ui/Icon'
import {
  type AgentRoom,
  loadAgentRooms,
  saveAgentRooms,
  addRoom,
  removeRoom,
  assignSession,
  unassignSession,
  roomsDisabled,
} from '../../state/agentHiveStore'

interface SessionRow {
  sessionId: string
  title: string
  model: string
  messageCount: number
  updatedAt: number
  cwd: string
}

interface PendingControlSummary {
  requestId: string
  header: string
}

interface AgentHivePageProps {
  /** 当前会话待决控制项（由 App 的 controlQueue 聚合，只读展示；处置走各会话内正门）。 */
  pendingControls?: PendingControlSummary[]
}

export function AgentHivePage({ pendingControls = [] }: AgentHivePageProps) {
  const [rooms, setRooms] = useState<AgentRoom[]>([])
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null)
  const [newRoomName, setNewRoomName] = useState('')
  const [sessions, setSessions] = useState<SessionRow[]>([])
  const [error, setError] = useState('')

  const refreshRooms = useCallback(async () => {
    const loaded = await loadAgentRooms()
    setRooms(loaded)
    setActiveRoomId((current) => (current && loaded.some((room) => room.id === current) ? current : loaded[0]?.id ?? null))
  }, [])

  useEffect(() => {
    void refreshRooms()
    const api = (window as unknown as { __KHYOS__?: { listSessions?: (limit?: number) => Promise<{ ok: boolean; sessions?: SessionRow[]; error?: string }> } }).__KHYOS__
    void api?.listSessions?.(200).then((res) => {
      if (Array.isArray(res?.sessions)) setSessions(res.sessions)
    }).catch(() => {})
  }, [refreshRooms])

  const createRoom = async () => {
    const trimmed = newRoomName.trim()
    if (!trimmed) return
    const next = addRoom(rooms, trimmed, Date.now())
    setRooms(next)
    setNewRoomName('')
    await saveAgentRooms(next)
    setActiveRoomId((current) => next[next.length - 1]?.id ?? current)
  }

  const deleteRoom = async (id: string) => {
    const next = removeRoom(rooms, id)
    setRooms(next)
    await saveAgentRooms(next)
    setActiveRoomId((current) => (current === id ? next[0]?.id ?? null : current))
  }

  const toggleSessionInRoom = async (roomId: string, sessionId: string) => {
    const room = rooms.find((r) => r.id === roomId)
    if (!room) return
    const contains = room.sessionIds.includes(sessionId)
    const next = contains
      ? unassignSession(rooms, roomId, sessionId)
      : assignSession(rooms, roomId, sessionId)
    setRooms(next)
    await saveAgentRooms(next)
  }

  const activeRoom = rooms.find((room) => room.id === activeRoomId) ?? null
  const disabled = roomsDisabled()

  return (
    <div className="flex flex-col h-screen bg-background">
      <div className="px-6 py-4 border-b border-border">
        <div className="flex items-center gap-2">
          <Icon name="settings" size={18} />
          <h1 className="text-lg font-semibold text-foreground">Agent 房间</h1>
          {disabled && <span className="text-xs text-foreground-muted">（KHY_AGENT_ROOMS=0 已关闭）</span>}
        </div>
        <p className="text-xs text-foreground-muted mt-1">
          把多个 Agent 会话收进一个房间，共享一块视图：成员状态 + 任务板 + 待审批。
          分组只存在本机 settings，不改会话真源。
        </p>
      </div>

      <div className="flex flex-1 overflow-hidden">
        {/* 左：房间列表 */}
        <div className="w-64 shrink-0 border-r border-border overflow-auto">
          <div className="p-3 space-y-2">
            <div className="flex gap-1">
              <input
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void createRoom() }}
                placeholder="新房间名"
                className="flex-1 min-w-0 px-2 py-1.5 rounded-md border border-border bg-surface text-sm text-foreground focus:outline-none focus:border-brand"
              />
              <button
                onClick={() => void createRoom()}
                className="px-2.5 py-1.5 rounded-md bg-brand text-white text-xs hover:opacity-90"
              >
                建
              </button>
            </div>
            {rooms.length === 0 && (
              <p className="text-xs text-foreground-muted">还没有房间：起一个名字把会话分组。</p>
            )}
            {rooms.map((room) => (
              <div
                key={room.id}
                onClick={() => setActiveRoomId(room.id)}
                className={`group flex items-center justify-between px-2 py-1.5 rounded-md cursor-pointer text-sm ${
                  room.id === activeRoomId ? 'bg-brand/10 text-foreground' : 'text-foreground/80 hover:bg-surface-hover'
                }`}
              >
                <span className="truncate">{room.name}</span>
                <button
                  onClick={(e) => { e.stopPropagation(); void deleteRoom(room.id) }}
                  className="ml-1 text-xs text-foreground-muted hover:text-destructive opacity-0 group-hover:opacity-100"
                  title="删除房间"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>

        {/* 右：房间详情 */}
        <div className="flex-1 overflow-auto">
          {!activeRoom ? (
            <div className="h-full grid place-items-center text-sm text-foreground-muted">
              选一个房间，或新建一个
            </div>
          ) : (
            <div className="p-6 space-y-6 max-w-3xl">
              <div>
                <h2 className="text-base font-semibold text-foreground">{activeRoom.name}</h2>
                <p className="text-xs text-foreground-muted mt-0.5">
                  {activeRoom.sessionIds.length} 个会话入房
                </p>
              </div>

              {/* 成员：全部会话，勾选入房 */}
              <section>
                <h3 className="text-sm font-medium text-foreground mb-2">成员会话</h3>
                {sessions.length === 0 && (
                  <p className="text-xs text-foreground-muted">会话列表读取中…</p>
                )}
                <div className="border border-border rounded-xl divide-y divide-border max-h-72 overflow-auto">
                  {sessions.map((session) => {
                    const inRoom = activeRoom.sessionIds.includes(session.sessionId)
                    return (
                      <label
                        key={session.sessionId}
                        className="flex items-center gap-2 px-3 py-2 text-sm cursor-pointer hover:bg-surface-hover"
                      >
                        <input
                          type="checkbox"
                          checked={inRoom}
                          onChange={() => void toggleSessionInRoom(activeRoom.id, session.sessionId)}
                          className="accent-brand"
                        />
                        <span className="truncate flex-1 text-foreground">{session.title || session.sessionId}</span>
                        <span className="text-xs text-foreground-muted shrink-0">
                          {session.messageCount} 条
                        </span>
                      </label>
                    )
                  })}
                </div>
              </section>

              {/* 任务板：真源是 taskMonitor/agentTeams 投影，桌面尚无消费方——如实空态 */}
              <section>
                <h3 className="text-sm font-medium text-foreground mb-2">任务板</h3>
                <div className="border border-dashed border-border rounded-xl px-4 py-6 text-center text-xs text-foreground-muted">
                  本房间暂无任务板数据（任务板投影接入后显示各成员会话的任务）
                </div>
              </section>

              {/* 审批队列：当前会话待决项只读聚合，处置走会话内正门 */}
              <section>
                <h3 className="text-sm font-medium text-foreground mb-2">待审批</h3>
                {pendingControls.length === 0 ? (
                  <div className="border border-dashed border-border rounded-xl px-4 py-6 text-center text-xs text-foreground-muted">
                    当前没有待决审批项（切换到对应会话处理）
                  </div>
                ) : (
                  <div className="space-y-1">
                    {pendingControls.map((control) => (
                      <div key={control.requestId} className="flex items-center gap-2 px-3 py-2 rounded-lg border border-border text-sm">
                        <Icon name="chat" size={14} className="text-warning-text shrink-0" />
                        <span className="truncate text-foreground">{control.header}</span>
                        <span className="text-xs text-foreground-muted ml-auto shrink-0">会话内处理</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
