import { LogOut } from 'lucide-react'
import { Navigate, Route, Routes } from 'react-router-dom'

import { RequireAdmin } from './components/RequireAdmin'
import { AdminShell } from './layout/AdminShell'
import { useAuth } from '@/shared/auth/AuthProvider'
import { Button } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/Toast'
import { AuthPage } from './pages/AuthPage'
import { DashboardPage } from './pages/DashboardPage'
import { DevicesPage } from './pages/DevicesPage'
import { UsersPage } from './pages/UsersPage'

const NAV = [
  { to: '/', label: '概览', end: true },
  { to: '/devices', label: '设备与信任' },
  { to: '/users', label: '用户' },
]

function AdminLayout() {
  const { signOut } = useAuth()
  const { toast } = useToast()
  return (
    <AdminShell
      nav={NAV}
      footer={
        <Button
          variant="outline"
          size="sm"
          block
          onClick={() => {
            void signOut().then(() => toast({ title: '已退出登录' }))
          }}
        >
          <LogOut className="size-4" aria-hidden />
          退出登录
        </Button>
      }
    />
  )
}

export function App() {
  return (
    <Routes>
      <Route path="/auth" element={<AuthPage />} />
      <Route
        element={
          <RequireAdmin>
            <AdminLayout />
          </RequireAdmin>
        }
      >
        <Route index element={<DashboardPage />} />
        <Route path="devices" element={<DevicesPage />} />
        <Route path="users" element={<UsersPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}
