import type { DeviceProfile, Envelope } from './types'
import { decodeCode, encodeCode } from './codec'

/** 同一局域网直连：不配置任何 STUN / TURN，连接候选只走本机与局域网地址，不经过云端 */
const RTC_CONFIG: RTCConfiguration = { iceServers: [] }

export interface PeerLink {
  pc: RTCPeerConnection
  dc: RTCDataChannel
  deviceId: string | null
  closed: boolean
  whenOpen: Promise<void>
  send: (env: Envelope) => void
  close: () => void
}

export interface PeerHandlers {
  onOpen: (link: PeerLink) => void
  onMessage: (link: PeerLink, env: Envelope) => void
  onClose: (link: PeerLink) => void
}

function waitForIce(pc: RTCPeerConnection, timeoutMs = 4000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish()
    }
    const timer = window.setTimeout(finish, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

function buildLink(pc: RTCPeerConnection, dc: RTCDataChannel, handlers: PeerHandlers): PeerLink {
  let resolveOpen: () => void = () => undefined
  let rejectOpen: (reason: Error) => void = () => undefined
  const whenOpen = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve
    rejectOpen = reject
  })
  let opened = false
  let notifiedClose = false

  function notifyClose() {
    if (notifiedClose) return
    notifiedClose = true
    if (!opened) rejectOpen(new Error('连接已断开'))
    handlers.onClose(link)
  }

  const link: PeerLink = {
    pc,
    dc,
    deviceId: null,
    closed: false,
    whenOpen,
    send(env) {
      if (link.closed || dc.readyState !== 'open') return
      try {
        dc.send(JSON.stringify(env))
      } catch {
        // 连接刚断开时发送失败，交给 connectionstatechange 清理
      }
    },
    close() {
      if (link.closed) return
      link.closed = true
      try {
        dc.close()
      } catch {
        // ignore
      }
      try {
        pc.close()
      } catch {
        // ignore
      }
      notifyClose()
    },
  }

  const handleOpen = () => {
    if (opened || link.closed) return
    opened = true
    resolveOpen()
    handlers.onOpen(link)
  }

  if (dc.readyState === 'open') handleOpen()
  else dc.addEventListener('open', handleOpen, { once: true })

  dc.addEventListener('message', (event: MessageEvent) => {
    if (typeof event.data !== 'string') return
    try {
      handlers.onMessage(link, JSON.parse(event.data) as Envelope)
    } catch {
      // 忽略无法解析的消息
    }
  })

  dc.addEventListener('close', () => {
    if (link.closed) return
    link.closed = true
    notifyClose()
  })

  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return
    if (link.closed) return
    link.closed = true
    notifyClose()
  })

  return link
}

export async function createInviteLink(
  self: DeviceProfile,
  handlers: PeerHandlers,
): Promise<{ link: PeerLink; code: string }> {
  const pc = new RTCPeerConnection(RTC_CONFIG)
  const dc = pc.createDataChannel('khy-ring', { ordered: true })
  const link = buildLink(pc, dc, handlers)
  const offer = await pc.createOffer()
  await pc.setLocalDescription(offer)
  await waitForIce(pc)
  const code = await encodeCode({ k: 'offer', sdp: pc.localDescription?.sdp ?? '', from: self })
  return { link, code }
}

export async function acceptInviteLink(
  self: DeviceProfile,
  inviteCode: string,
  handlers: PeerHandlers,
): Promise<{ answerCode: string; close: () => void }> {
  const payload = await decodeCode<{ k?: string; sdp?: string; from?: DeviceProfile }>(inviteCode)
  if (payload.k !== 'offer' || !payload.sdp) throw new Error('邀请码无效或已失效')
  const pc = new RTCPeerConnection(RTC_CONFIG)
  let link: PeerLink | null = null
  pc.ondatachannel = (event) => {
    link = buildLink(pc, event.channel, handlers)
  }
  await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp })
  const answer = await pc.createAnswer()
  await pc.setLocalDescription(answer)
  await waitForIce(pc)
  const answerCode = await encodeCode({ k: 'answer', sdp: pc.localDescription?.sdp ?? '', from: self })
  return {
    answerCode,
    close: () => {
      if (link) link.close()
      else {
        try {
          pc.close()
        } catch {
          // ignore
        }
      }
    },
  }
}

export async function applyAnswer(link: PeerLink, answerCode: string): Promise<void> {
  const payload = await decodeCode<{ k?: string; sdp?: string }>(answerCode)
  if (payload.k !== 'answer' || !payload.sdp) throw new Error('应答码无效或已失效')
  await link.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp })
}

export function waitForOpen(link: PeerLink, timeoutMs = 20000): Promise<void> {
  if (link.dc.readyState === 'open') return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('连接超时，请确认两台设备在同一局域网后重试')), timeoutMs)
    link.whenOpen.then(
      () => {
        window.clearTimeout(timer)
        resolve()
      },
      (reason: unknown) => {
        window.clearTimeout(timer)
        reject(reason instanceof Error ? reason : new Error('连接已断开'))
      },
    )
  })
}

export async function createScreenOffer(stream: MediaStream): Promise<{ pc: RTCPeerConnection; sdp: string }> {
  const pc = new RTCPeerConnection(RTC_CONFIG)
  for (const track of stream.getTracks()) pc.addTrack(track, stream)
  const offer = await pc.createOffer()
  await pc.setLocalDescription(offer)
  await waitForIce(pc)
  return { pc, sdp: pc.localDescription?.sdp ?? '' }
}

export async function acceptScreenOffer(
  sdp: string,
  onStream: (stream: MediaStream) => void,
): Promise<{ pc: RTCPeerConnection; answerSdp: string }> {
  const pc = new RTCPeerConnection(RTC_CONFIG)
  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? new MediaStream([event.track])
    onStream(stream)
  }
  await pc.setRemoteDescription({ type: 'offer', sdp })
  const answer = await pc.createAnswer()
  await pc.setLocalDescription(answer)
  await waitForIce(pc)
  return { pc, answerSdp: pc.localDescription?.sdp ?? '' }
}

export async function applyScreenAnswer(pc: RTCPeerConnection, sdp: string): Promise<void> {
  await pc.setRemoteDescription({ type: 'answer', sdp })
}
