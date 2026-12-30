export type AiSessionLease = {
  readonly key: string
  readonly owner: symbol
}

/**
 * Process-local ownership for one in-flight AI turn per persisted session.
 *
 * New sessions have no stable id yet, so their lease key is scoped to the
 * request id. The opaque owner token makes release idempotent and prevents a
 * rejected/late request from releasing somebody else's lease.
 */
export class AiSessionRegistry {
  private readonly active = new Map<string, symbol>()

  acquire(sessionId: string | null | undefined, requestId: string): AiSessionLease | null {
    const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
    const key = normalizedSessionId ? `session:${normalizedSessionId}` : `request:${requestId}`
    if (this.active.has(key)) return null
    const owner = Symbol(key)
    this.active.set(key, owner)
    return { key, owner }
  }

  release(lease: AiSessionLease): boolean {
    if (this.active.get(lease.key) !== lease.owner) return false
    this.active.delete(lease.key)
    return true
  }
}

export function createAiSessionRegistry(): AiSessionRegistry {
  return new AiSessionRegistry()
}
