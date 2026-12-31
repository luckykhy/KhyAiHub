import { useEffect, type ReactNode } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'

import { useTrustRing } from '@/app/trust-ring/TrustRingProvider'
import { LoadingState } from '@/shared/ui/Feedback'
import { AppShell } from './layout/AppShell'
import { AbilitiesPage } from './pages/AbilitiesPage'
import { BridgePage } from './pages/BridgePage'
import { ChatPage } from './pages/ChatPage'
import { ConnectPage } from './pages/ConnectPage'
import { ConnectorsPage } from './pages/ConnectorsPage'
import { ConsolePage } from './pages/ConsolePage'
import { CrossDevicePage } from './pages/CrossDevicePage'
import { DevicePage } from './pages/DevicePage'
import { FilesPage } from './pages/FilesPage'
import { LoginPage } from './pages/LoginPage'
import { ModelConfigPage } from './pages/ModelConfigPage'
import { PermissionCenterPage } from './pages/PermissionCenterPage'
import { PluginMarketPage } from './pages/PluginMarketPage'
import { PrivacyPage } from './pages/PrivacyPage'
import { ProjectsPage } from './pages/ProjectsPage'
import { SettingsPage } from './pages/SettingsPage'
import { ShellPage } from './pages/ShellPage'
import { TasksPage } from './pages/TasksPage'
import { TrustRingPage } from './pages/TrustRingPage'
import { VisionPage } from './pages/VisionPage'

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
 * App UI 路由表（沿用 Khy-OS APK 的六主页结构）：
 * - `/chat` 聊天（默认首页）、`/files` 文件、`/console` 控制台、`/abilities` 能力、`/device` 设备、`/settings` 设置
 * - `/trust-ring` 信任环（小功能入口，从设备页进入，沉浸式全屏）
 * - `/abilities/connectors` 按需能力中心（所有连接器默认不连接，首次使用时才连接）
 * - `/connect` 添加设备、`/tasks` 流转记录、`/privacy` 隐私查阅、`/login` 账号入口
 */
export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/trust-ring"
        element={
          <RequireAccess>
            <TrustRingPage />
          </RequireAccess>
        }
      />
      <Route element={<AppShell />}>
        <Route path="/" element={<Navigate to="/chat" replace />} />
        <Route
          path="/chat"
          element={
            <RequireAccess>
              <ChatPage />
            </RequireAccess>
          }
        />
        <Route
          path="/files"
          element={
            <RequireAccess>
              <FilesPage />
            </RequireAccess>
          }
        />
        <Route
          path="/console"
          element={
            <RequireAccess>
              <ConsolePage />
            </RequireAccess>
          }
        />
        <Route
          path="/abilities"
          element={
            <RequireAccess>
              <AbilitiesPage />
            </RequireAccess>
          }
        />
        <Route
          path="/abilities/connectors"
          element={
            <RequireAccess>
              <ConnectorsPage />
            </RequireAccess>
          }
        />
        <Route
          path="/abilities/market"
          element={
            <RequireAccess>
              <PluginMarketPage />
            </RequireAccess>
          }
        />
        <Route
          path="/abilities/projects"
          element={
            <RequireAccess>
              <ProjectsPage />
            </RequireAccess>
          }
        />
        <Route
          path="/device"
          element={
            <RequireAccess>
              <DevicePage />
            </RequireAccess>
          }
        />
        <Route
          path="/device/shell"
          element={
            <RequireAccess>
              <ShellPage />
            </RequireAccess>
          }
        />
        <Route
          path="/device/permissions"
          element={
            <RequireAccess>
              <PermissionCenterPage />
            </RequireAccess>
          }
        />
        <Route
          path="/connect"
          element={
            <RequireAccess>
              <ConnectPage />
            </RequireAccess>
          }
        />
        <Route
          path="/tasks"
          element={
            <RequireAccess>
              <TasksPage />
            </RequireAccess>
          }
        />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/model" element={<ModelConfigPage />} />
        <Route path="/settings/bridge" element={<BridgePage />} />
        <Route path="/settings/cross-device" element={<CrossDevicePage />} />
        <Route path="/settings/vision" element={<VisionPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="*" element={<Navigate to="/chat" replace />} />
      </Route>
    </Routes>
  )
}
