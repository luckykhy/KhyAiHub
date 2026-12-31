import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('__KHY_DESKTOP_CAPTURE__', {
  onConfigure(callback: (config: unknown) => void) {
    const listener = (_event: unknown, config: unknown) => callback(config)
    ipcRenderer.on('desktop-capture:configure', listener)
    return () => ipcRenderer.removeListener('desktop-capture:configure', listener)
  },
  onGrab(callback: (requestId: number, quality: number) => void) {
    const listener = (_event: unknown, requestId: number, quality: number) => callback(requestId, quality)
    ipcRenderer.on('desktop-capture:grab', listener)
    return () => ipcRenderer.removeListener('desktop-capture:grab', listener)
  },
  sendFrame(buffer: ArrayBuffer, metadata: Record<string, unknown>) {
    ipcRenderer.send('desktop-capture:frame', { ...metadata, buffer })
  },
  sendReady() {
    ipcRenderer.send('desktop-capture:ready')
  },
  sendError(payload: Record<string, unknown>) {
    ipcRenderer.send('desktop-capture:error', payload)
  },
})
