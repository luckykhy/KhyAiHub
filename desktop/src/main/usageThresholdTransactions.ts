import { randomUUID } from 'node:crypto'

const MAX_PREVIEWS = 128

type Preview = { expected: unknown; next: number }
type Applied = { previous: unknown; applied: number }
type UsageThresholdStore = {
  getCurrent: () => Promise<unknown>
  compareAndSet: (expected: unknown, next: unknown) => Promise<{ ok: boolean }>
}

export function isUsageMonthlyTokenLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function createUsageThresholdTransactions(store: UsageThresholdStore) {
  const previews = new Map<string, Preview>()
  const applied = new Map<string, Applied>()

  return {
    async preview(next: unknown) {
      if (!isUsageMonthlyTokenLimit(next)) {
        return { ok: false as const, error: '月 token 阈值无效：请输入不小于 0 的安全整数' }
      }
      let previous: unknown
      try {
        previous = await store.getCurrent()
      } catch (error) {
        return { ok: false as const, error: `读取本机设置失败：${error instanceof Error ? error.message : String(error)}` }
      }
      if (previous !== undefined && !isUsageMonthlyTokenLimit(previous)) {
        return { ok: false as const, error: '当前月 token 阈值格式无效：请先修正本机设置文件' }
      }
      if (previous === next) {
        return { ok: false as const, error: '月 token 阈值未变化：请输入不同值后重新预览' }
      }
      const id = randomUUID()
      previews.set(id, { expected: previous, next })
      if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value!)
      return { ok: true as const, id, previous, next }
    },

    async apply(id: unknown) {
      if (typeof id !== 'string') return { ok: false as const, error: '预览已失效：请重新预览月 token 阈值' }
      const preview = previews.get(id)
      if (!preview) return { ok: false as const, error: '预览已失效或已使用：请重新预览月 token 阈值' }
      previews.delete(id)
      try {
        const result = await store.compareAndSet(preview.expected, preview.next)
        if (!result.ok) {
          return { ok: false as const, error: '配置已被后续修改，未应用；请重新读取并预览当前值' }
        }
        applied.set(id, { previous: preview.expected, applied: preview.next })
        return { ok: true as const, id, previous: preview.expected, applied: preview.next }
      } catch (error) {
        return { ok: false as const, error: `应用失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },

    async undo(id: unknown) {
      if (typeof id !== 'string') return { ok: false as const, error: '撤销记录已失效：本次应用可能已撤销或应用已重启' }
      const transaction = applied.get(id)
      if (!transaction) return { ok: false as const, error: '撤销记录已失效或已使用：本次应用可能已撤销或应用已重启' }
      applied.delete(id)
      try {
        const result = await store.compareAndSet(transaction.applied, transaction.previous)
        if (!result.ok) {
          return { ok: false as const, error: '配置已被后续修改，未撤销；当前值已保留' }
        }
        return { ok: true as const, value: transaction.previous }
      } catch (error) {
        return { ok: false as const, error: `撤销失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }
}
