import { StrictMode, useEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Navigate, Route, Routes } from 'react-router-dom'

import '@/shared/styles/globals.css'

import { AuthProvider } from '@/shared/auth/AuthProvider'
import { NativeProvider } from '@/shared/native/NativeProvider'
import { initGestureZoomGuard } from '@/shared/lib/gesture-zoom'
import { initSafeArea } from '@/shared/native/safe-area'
import { initStatusBar } from '@/shared/native/status-bar'
import { initViewportUnitsPolyfill } from '@/shared/native/viewport-units'
import { ToastProvider } from '@/shared/ui/Toast'
import { LoadingState } from '@/shared/ui/Feedback'
import { TrustRingProvider, useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { TrustRingPage } from '@/app/pages/TrustRingPage'

const disposeGestureZoom = initGestureZoomGuard()
import.meta.hot?.dispose(disposeGestureZoom)

const container = document.getElementById('root')
if (!container) throw new Error('#root not found')

void initSafeArea()
initViewportUnitsPolyfill()
initStatusBar()

/** 默认免登录：有账号用账号，没有账号自动进入局域网访客模式 */
function RequireAccess({ children }: { children: ReactNode }) {
  const { account, guestMode, ready, enterGuest } = useTrustRing()
  useEffect(() => {
    if (ready && !account && !guestMode) enterGuest()
  }, [account, enterGuest, guestMode, ready])
  if (!ready || (!account && !guestMode)) return <LoadingState className="min-h-screen-dvh" />
  return <>{children}</>
}

/**
 * 信任环独立入口——只挂载 TrustRingPage。
 *
 * Khy 客户端把本页嵌进 WebView 时只需要信任环，不需要 Web 端的聊天 / 文件 /
 * 控制台 / 能力等与 APK 原生页面重复的界面，避免两个应用互相嵌套。
 */
createRoot(container).render(
  <StrictMode>
    <NativeProvider>
      <ToastProvider>
        <AuthProvider>
          <HashRouter>
            <TrustRingProvider>
              <Routes>
                <Route path="/trust-ring" element={<RequireAccess><TrustRingPage /></RequireAccess>} />
                <Route path="*" element={<Navigate to="/trust-ring" replace />} />
              </Routes>
            </TrustRingProvider>
          </HashRouter>
        </AuthProvider>
      </ToastProvider>
    </NativeProvider>
  </StrictMode>,
)
