type CaptureConfig = {
  enabled: boolean
  sourceId: string
  width: number
  height: number
  fps: number
  quality: number
}

type CaptureApi = {
  onConfigure(callback: (config: CaptureConfig) => void): () => void
  onGrab(callback: (requestId: number, quality: number) => void): () => void
  sendFrame(buffer: ArrayBuffer, metadata: Record<string, unknown>): void
  sendReady(): void
  sendError(payload: Record<string, unknown>): void
}

declare global {
  interface Window {
    __KHY_DESKTOP_CAPTURE__: CaptureApi
  }
}

const api = window.__KHY_DESKTOP_CAPTURE__
const video = document.getElementById('capture') as HTMLVideoElement
const canvas = document.createElement('canvas')
const context = canvas.getContext('2d', { alpha: false })
let config: CaptureConfig = {
  enabled: false,
  sourceId: '',
  width: 1280,
  height: 720,
  fps: 15,
  quality: 60,
}
let stream: MediaStream | null = null
let starting: Promise<void> | null = null

async function startStream(sourceId: string): Promise<void> {
  if (stream && video.srcObject) return
  if (starting) return starting
  starting = (async () => {
    const media = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
          maxWidth: config.width,
          maxHeight: config.height,
          maxFrameRate: config.fps,
        },
      },
    } as MediaStreamConstraints)
    stream = media
    video.srcObject = media
    await video.play()
    api.sendReady()
  })()
  try {
    await starting
  } finally {
    starting = null
  }
}

async function configure(next: CaptureConfig): Promise<void> {
  config = { ...config, ...next }
  canvas.width = Math.max(1, Math.round(config.width))
  canvas.height = Math.max(1, Math.round(config.height))
  if (!config.enabled || !config.sourceId) return
  try {
    await startStream(config.sourceId)
  } catch (error) {
    api.sendError({
      code: 'capture_stream_failed',
      message: `隐藏采集窗无法取得桌面流：${String((error as Error)?.message || error)}`,
    })
  }
}

async function grab(requestId: number, quality: number): Promise<void> {
  if (!config.enabled || !video.videoWidth || !video.videoHeight || !context) {
    api.sendError({ requestId, code: 'capture_not_ready', message: '桌面采集流尚未就绪' })
    return
  }
  try {
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/jpeg', Math.max(0.3, Math.min(0.9, quality / 100)))
    })
    if (!blob) throw new Error('JPEG encoding returned an empty blob')
    const buffer = await blob.arrayBuffer()
    api.sendFrame(buffer, {
      requestId,
      width: canvas.width,
      height: canvas.height,
      format: 'jpeg',
    })
  } catch (error) {
    api.sendError({
      requestId,
      code: 'capture_grab_failed',
      message: `桌面帧编码失败：${String((error as Error)?.message || error)}`,
    })
  }
}

api.onConfigure((next) => {
  void configure(next)
})
api.onGrab((requestId, quality) => {
  void grab(requestId, quality)
})

export {}
