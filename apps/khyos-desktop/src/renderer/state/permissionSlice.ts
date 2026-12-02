// khy-canary: Khy-20261102-345-VR9A0TF6
import { createSlice, PayloadAction } from '@reduxjs/toolkit'

/**
 * Permission levels for agent actions.
 * Maps to ZCode's mode system (§7.3 of DESIGN-ARCH-092).
 *
 * - default: Ask before high-risk operations
 * - plan: Plan first, confirm before executing
 * - acceptEdits: Auto-accept file edits
 * - dontAsk: Skip routine confirmations
 * - bypassPermissions: Skip all permission checks (dangerous)
 */
export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'dontAsk' | 'bypassPermissions'

interface PermissionState {
  mode: PermissionMode
  provider: string
  /** Whether the agent is currently executing with elevated permissions */
  elevatedSession: boolean
}

const initialState: PermissionState = {
  mode: 'default',
  provider: 'glm',
  elevatedSession: false,
}

const permissionSlice = createSlice({
  name: 'permission',
  initialState,
  reducers: {
    setMode: (state, action: PayloadAction<PermissionMode>) => {
      state.mode = action.payload
    },
    setProvider: (state, action: PayloadAction<string>) => {
      state.provider = action.payload
    },
    setElevatedSession: (state, action: PayloadAction<boolean>) => {
      state.elevatedSession = action.payload
    },
  },
})

export const {
  setMode,
  setProvider,
  setElevatedSession,
} = permissionSlice.actions

export default permissionSlice.reducer

// ─── P1-4 桌面端权限等级（agent mode）提升判定 ───────────────────────────
// 等级真源是 ModeSelector 的 AGENT_MODES（confirm / autoEdit / plan /
// fullAccess，i18n mode.label.glm.*）；这里只放「谁比谁宽松」的排序与
// 提升判定，供 ModeSelector 的确认闸复用，不另造一套等级。
// 排序按「还能有多少事不经逐步确认发生」：confirm 每步都问 < plan 先出
// 计划后执行 < autoEdit 文件不再逐次问 < fullAccess 文件与命令都不再逐
// 步确认。未知 id 保守按提升处理（弹确认好过静默放宽）。
export const AGENT_MODE_RANK: Record<string, number> = {
  confirm: 0,
  plan: 1,
  autoEdit: 2,
  fullAccess: 3,
}

/** 切换到 to 是否比 from 更宽松（更少逐步确认）——是则 ModeSelector 先弹确认再落盘。 */
export function isAgentModeElevation(from: string, to: string): boolean {
  const a = AGENT_MODE_RANK[from]
  const b = AGENT_MODE_RANK[to]
  if (a === undefined || b === undefined) return true
  return b > a
}
