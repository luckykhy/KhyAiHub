// Main-process family vault IPC. Kept Electron-free so secret/response tests
// can exercise the exact registration and host forwarding without a GUI.
import type { IpcMain } from 'electron'
import type { FamilyVaultRequest } from '../host/familyVaultService'
import type { FamilyVaultResult } from '../shared/familyVault'

export interface FamilyVaultBridge {
  registerFamilyVaultIpc(
    ipc: Pick<IpcMain, 'handle'>,
    request: (payload: FamilyVaultRequest) => Promise<FamilyVaultResult>,
    channelPrefix?: string,
  ): void
}

export function registerFamilyVaultIpc(
  ipc: Pick<IpcMain, 'handle'>,
  request: (payload: FamilyVaultRequest) => Promise<FamilyVaultResult>,
): void {
  ipc.handle('familyVault:snapshot', () => request({ op: 'snapshot' }))
  const sensitive = (op: FamilyVaultRequest['op']) => (_event: unknown, payload: Record<string, unknown> = {}) =>
    request({ ...payload, op } as FamilyVaultRequest)
  ipc.handle('familyVault:create', sensitive('create'))
  ipc.handle('familyVault:unlock', sensitive('unlock'))
  ipc.handle('familyVault:recover', sensitive('recover'))
  ipc.handle('familyVault:persistWrap', sensitive('persistWrap'))
  ipc.handle('familyVault:lock', () => request({ op: 'lock' }))
  ipc.handle('familyVault:saveProfile', sensitive('saveProfile'))
  ipc.handle('familyVault:saveKey', sensitive('saveKey'))
  ipc.handle('familyVault:deleteRecord', sensitive('deleteRecord'))
  ipc.handle('familyVault:setActiveProfile', sensitive('setActiveProfile'))
  ipc.handle('familyVault:sync', () => request({ op: 'sync' }))
}
