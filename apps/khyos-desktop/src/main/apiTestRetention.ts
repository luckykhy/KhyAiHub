// apiTestRetention.ts — API 测试记录保留策略的纯决策层（无 electron 依赖，可单测）。
//
// 设置真源是 settings.json：apiTestRetention（'off' | '1d' | '3d' | '7d' | '30d'）
// 与 apiTestAutoCleanup（boolean）。本模块只回答两个问题：
//   1. 这个档位对应多少毫秒？（0 = 不自动清理）
//   2. 当前设置下是否应该执行自动清理？
// 不做 IO、不读 settings、不启动定时器 —— 那些在 apiTests.ts。

export const API_TEST_RETENTION_OPTIONS = ['off', '1d', '3d', '7d', '30d'] as const
export type ApiTestRetention = (typeof API_TEST_RETENTION_OPTIONS)[number]

const RETENTION_MS: Record<Exclude<ApiTestRetention, 'off'>, number> = {
  '1d': 24 * 60 * 60 * 1000,
  '3d': 3 * 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
}

export const DEFAULT_API_TEST_RETENTION: Exclude<ApiTestRetention, 'off'> = '7d'

/**
 * 保留档位 → 毫秒。0 = 不自动清理（永久保留 / 关闭）。
 * 未知值按默认 7 天处理（与 UI 默认一致），绝不返回 NaN。
 */
export function retentionToMs(value: unknown): number {
  const v = String(value == null ? DEFAULT_API_TEST_RETENTION : value)
    .trim()
    .toLowerCase()
  if (v === 'off' || v === 'forever' || v === '0') return 0
  if (v === '1d' || v === '3d' || v === '7d' || v === '30d') return RETENTION_MS[v]
  return RETENTION_MS[DEFAULT_API_TEST_RETENTION]
}

/**
 * 当前设置下是否应执行自动清理。
 * @param settings settings.json 的读取结果（可能缺字段）
 */
export function shouldAutoCleanup(settings: Record<string, unknown> | null | undefined): boolean {
  if (!settings || settings.apiTestAutoCleanup === false) return false
  return retentionToMs(settings.apiTestRetention) > 0
}
