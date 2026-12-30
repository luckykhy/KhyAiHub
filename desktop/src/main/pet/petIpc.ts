/**
 * petIpc —— 桌宠窗与主进程之间的通道。注册集中在这个文件里，因为
 * `tests/ipcChannelScan.cjs` 要求「preload invoke 的每个通道在主进程都有 handler」，
 * 一个文件一处注册，加通道时不会漏掉另一半。
 *
 * 注意通道名在这里必须写成**字面量**：扫描器只认 `ipcMain.handle('x')` 与
 * `ipcMain.handle(CONST)`（CONST 是字符串常量），写成 `PET_CHANNELS.sync` 它看不见，
 * 那条对账就变成空转。两侧逐字一致由 tests/petWindowContract.test.cjs 的 W7 守。
 *
 * 分工（别弄反）：
 *   · 渲染层 → 主进程：只发**意图**（我要穿透/我要拖/我要跑），坐标与位移全归主进程；
 *   · 主进程 → 渲染层：只发**事实**（现在在跑/在拖/在掉/落地了 + 朝向），
 *     动画怎么画由渲染层的状态机决定。
 */

import { ipcMain } from 'electron'
import type { PetHost } from './petWindow'

let registered = false

/**
 * 注册一次、通道永远在，但**宿主按调用时解析**：桌宠可以被托盘关掉再打开，
 * 早先的 host 实例那时已经销毁；把 host 直接闭包进来会让第二次打开后的
 * 每一次点击都发给一个死窗口。
 */
export function registerPetIpc(getHost: () => PetHost | null): void {
  if (registered) return
  registered = true

  const withHost = (run: (host: PetHost) => unknown): boolean => {
    const host = getHost()
    if (!host) return false
    run(host)
    return true
  }

  ipcMain.handle('pet:sync', () => getHost()?.sync() ?? null)
  ipcMain.handle('pet:set-interactive', (_event, interactive: unknown) =>
    withHost((host) => host.setInteractive(interactive === true)),
  )
  ipcMain.handle('pet:drag-start', () => withHost((host) => host.beginDrag()))
  ipcMain.handle('pet:drag-end', () => withHost((host) => host.endDrag()))
  ipcMain.handle('pet:run-random', () => withHost((host) => host.runRandom()))
  ipcMain.handle('pet:run-cursor', () => withHost((host) => host.runToCursor()))
}
