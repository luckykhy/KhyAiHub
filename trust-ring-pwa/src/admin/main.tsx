import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router-dom'

import '@/shared/styles/globals.css'

import { AuthProvider } from '@/shared/auth/AuthProvider'
import { NativeProvider } from '@/shared/native/NativeProvider'
import { initGestureZoomGuard } from '@/shared/lib/gesture-zoom'
import { ToastProvider } from '@/shared/ui/Toast'
import { App } from './App'

const disposeGestureZoom = initGestureZoomGuard()
import.meta.hot?.dispose(disposeGestureZoom)

const container = document.getElementById('root')
if (!container) throw new Error('#root not found')

createRoot(container).render(
  <StrictMode>
    <NativeProvider>
      <ToastProvider>
        <AuthProvider>
          <HashRouter>
            <App />
          </HashRouter>
        </AuthProvider>
      </ToastProvider>
    </NativeProvider>
  </StrictMode>,
)
