// 「文件关联」preload API 片段：.md 注册状态与注册/注销的通道映射。
// 通道名与 main 侧 src/main/index.ts 的 mdAssoc:* handle 一一配对；语义全在
// 主进程侧（src/main/fileAssociation.ts → 后端 mdAssociation 服务），这里只有映射。
import type { IpcRenderer } from 'electron'
import type { MdAssociationActionResult, MdAssociationSnapshot } from '../shared/fileAssociation'

export function createFileAssociationApi(ipcRenderer: IpcRenderer) {
  return {
    // 权威状态：注册表实读，不是 settings 里存的一份（那会变成第二个真源）。
    mdAssocStatus: (): Promise<MdAssociationSnapshot> => ipcRenderer.invoke('mdAssoc:status'),
    mdAssocRegister: (): Promise<MdAssociationActionResult> => ipcRenderer.invoke('mdAssoc:register'),
    mdAssocUnregister: (): Promise<MdAssociationActionResult> => ipcRenderer.invoke('mdAssoc:unregister'),
    // KhyOS Desktop 文件关联（.json/.yaml/.yml/.toml）。
    khyFileAssocStatus: (): Promise<MdAssociationSnapshot> => ipcRenderer.invoke('khyFileAssoc:status'),
    khyFileAssocRegister: (): Promise<MdAssociationActionResult> => ipcRenderer.invoke('khyFileAssoc:register'),
    khyFileAssocUnregister: (): Promise<MdAssociationActionResult> => ipcRenderer.invoke('khyFileAssoc:unregister'),
  }
}
