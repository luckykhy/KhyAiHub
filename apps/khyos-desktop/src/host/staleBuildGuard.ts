// staleBuildGuard — 抓住「代码已重建、进程还在跑旧产物」的静默故障。
//
// 背景（2026-12-15 两次实测）：改完源码重建 out/ 后，若没完全退出桌面端（含托盘），
// 运行中的 host 仍持旧模块；用户发消息后请求在 host 内部空转、不下发网关，
// trace-events 里查无此请求，界面只显示「等待模型响应」。这类故障没有报错、没有
// 日志，只能靠人想起「要重启」。
//
// 判据：进程启动时快照几份关键产物的 mtime；每次 AI 请求入口现读磁盘比对，任一
// 产物变新 = 有人重建过 = 本进程已陈旧。命中时让请求快速失败并给出可操作提示，
// 而不是让用户对着转圈干等。
//
// 为什么只比 mtime 不比源码：重建是「源码 → out/」的单向动作，out/ 变新本身就
// 是「已有新产物待接手」的信号；源码比产物新只说明「有改动还没构建」，那种情况
// 不该拦截正在跑的进程（它跑的仍是当前最新产物）。

const ARTIFACT_REL = ['out/main/index.js', 'out/host/index.js', 'out/scheduler/index.js'] as const

export type StaleFs = {
  statMtime: (file: string) => number | null
}

export type StaleBuildGuard = {
  /** 进程启动时调用，锁定本进程的产物指纹；重复调用以首次为准。 */
  snapshot(): void
  /** 当前进程是否已陈旧；未快照过时返回 false（不误伤）。 */
  check(): { stale: boolean; changed: string[] }
  readonly enabled: boolean
}

export const STALE_GUARD_ENV = 'KHY_DESKTOP_STALE_BUILD_GUARD'
const OFF_VALUES = ['0', 'false', 'off', 'no']

function isOff(value: string | undefined): boolean {
  return OFF_VALUES.includes(String(value ?? '').trim().toLowerCase())
}

export function createStaleBuildGuard(options: {
  appDir: string
  fs: StaleFs
  join: (...parts: string[]) => string
  env?: Record<string, string | undefined>
}): StaleBuildGuard {
  const env = options.env ?? (process.env as Record<string, string | undefined>)
  const enabled = !isOff(env[STALE_GUARD_ENV])
  let baseline: Map<string, number> | null = null

  const read = () => {
    const result = new Map<string, number>()
    for (const rel of ARTIFACT_REL) {
      const file = options.join(options.appDir, ...rel.split('/'))
      const mtime = options.fs.statMtime(file)
      if (mtime !== null && Number.isFinite(mtime)) result.set(rel, mtime)
    }
    return result
  }

  return {
    enabled,
    snapshot() {
      if (!enabled || baseline) return
      baseline = read()
    },
    check() {
      if (!enabled || !baseline) return { stale: false, changed: [] }
      const now = read()
      const changed: string[] = []
      for (const [rel, mtimeAtBoot] of baseline) {
        const current = now.get(rel)
        if (current === undefined || current > mtimeAtBoot) changed.push(rel)
      }
      return { stale: changed.length > 0, changed }
    },
  }
}
