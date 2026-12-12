// loginItem.ts — reconcile the Windows login item with the persisted setting.
//
// Extracted from index.ts so the ordering (apply OS state → persist → roll back
// the OS state on failure) is testable without spinning up Electron. The OS is
// the observable side effect; the settings file is the durable record. They must
// never disagree after this function settles.

export interface LoginItemState {
  setOpenAtLogin: (value: boolean) => void
}

export function isLoginItemSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function applyLoginAtLoginSetting(
  state: LoginItemState,
  value: boolean,
  readPrevious: () => Promise<boolean>,
  persist: (value: boolean) => Promise<void>
): Promise<void> {
  const previous = await readPrevious()
  try {
    state.setOpenAtLogin(value)
    await persist(value)
  } catch (error) {
    try {
      state.setOpenAtLogin(previous)
    } catch (rollbackError) {
      throw new Error(`Windows 登录启动设置保存失败，且系统状态回滚失败：${message(error)}；${message(rollbackError)}`)
    }
    throw new Error(`Windows 登录启动设置保存失败：${message(error)}`)
  }
}
