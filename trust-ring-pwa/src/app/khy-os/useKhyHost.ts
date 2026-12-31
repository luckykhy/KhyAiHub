import { useEffect, useState } from 'react'

import { initKhyClientBridge } from '@/app/trust-ring/khyClientBridge'

import { EMPTY_CAPABILITIES, getHostCapabilities, hostBridgeAvailable, type HostCapabilities } from './hostProtocol'

export interface KhyHostState {
  embedded: boolean
  ready: boolean
  caps: HostCapabilities
}

export function useKhyHost(): KhyHostState {
  const [embedded, setEmbedded] = useState(() => hostBridgeAvailable())
  const [ready, setReady] = useState(false)
  const [caps, setCaps] = useState<HostCapabilities>(EMPTY_CAPABILITIES)

  useEffect(() => {
    let cancelled = false
    const boot = async () => {
      const available = hostBridgeAvailable() || (await initKhyClientBridge(800))
      if (cancelled) return
      setEmbedded(available)
      if (available) {
        const next = await getHostCapabilities()
        if (!cancelled) setCaps(next)
      }
      if (!cancelled) setReady(true)
    }
    void boot()
    return () => {
      cancelled = true
    }
  }, [])

  return { embedded, ready, caps }
}
