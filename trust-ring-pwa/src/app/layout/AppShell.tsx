import { useEffect, useRef, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { ChevronLeft, Folder, MessageCircle, Settings, Smartphone, Terminal, Zap } from 'lucide-react'

import { KhyPetOverlay } from '@/app/components/pet/KhyPetOverlay'
import { cn } from '@/shared/lib/cn'
import { PageTitleProvider } from './PageTitle'
import { TopBleedScrim } from './TopBleedScrim'

/** 带底部导航的一级路由（与 Khy-OS APK 的六个主页面一致） */
const ROOT_ROUTES = new Set(['/chat', '/files', '/console', '/abilities', '/device', '/settings'])

const TABS = [
  { to: '/chat', label: '聊天', icon: MessageCircle },
  { to: '/files', label: '文件', icon: Folder },
  { to: '/console', label: '控制台', icon: Terminal },
  { to: '/abilities', label: '能力', icon: Zap },
  { to: '/device', label: '设备', icon: Smartphone },
  { to: '/settings', label: '设置', icon: Settings },
]

/**
 * App UI 外壳：内容区 + 按需出现的顶栏 + 六页签底部导航。
 * 聊天 / 文件 / 控制台 / 能力 / 设备页使用各自的页内头部（不声明 usePageTitle）；
 * 设置与二级页声明标题后由这里的共享顶栏承载。
 */
export function AppShell() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const mainRef = useRef<HTMLElement>(null)
  const [pageTitle, setPageTitle] = useState<string>()
  const [topBleed, setTopBleed] = useState(false)

  const isPwa = import.meta.env.VITE_APP_TARGET === 'pwa'
  const isRoot = ROOT_ROUTES.has(pathname)
  const showTabbar = ROOT_ROUTES.has(pathname)
  const hasHeader = pageTitle !== undefined

  useEffect(() => {
    if (import.meta.env.DEV && hasHeader && topBleed) {
      console.warn('[app-shell] 本页同时声明了顶栏标题与 useTopBleed()：要穿透就不要 usePageTitle()（顶栏会盖住穿透区）。')
    }
  }, [hasHeader, topBleed])

  return (
    <div className={cn('flex flex-col bg-background text-foreground', isPwa ? 'h-full overflow-hidden' : 'h-screen-dvh')}>
      {hasHeader && (
        <header className={cn('z-20 shrink-0 border-b border-border pt-safe-top', isPwa ? 'bg-surface' : 'bg-surface/95 backdrop-blur')}>
          <div className="flex min-h-12 items-center gap-2 px-4">
            {!isRoot && (
              <button
                type="button"
                onClick={() => {
                  if (!(window.history.state?.idx > 0)) navigate('/', { replace: true })
                  else navigate(-1)
                }}
                aria-label="返回"
                className="-ml-2 flex size-11 items-center justify-center rounded-md text-foreground active:bg-accent"
              >
                <ChevronLeft className="size-6" />
              </button>
            )}
            <h1 className="flex-1 truncate text-title font-semibold">{pageTitle}</h1>
          </div>
        </header>
      )}

      <main
        ref={mainRef}
        className={cn('min-h-0 flex-1 scroll-y', !hasHeader && !topBleed && 'safe-top-backdrop')}
      >
        <PageTitleProvider onChange={setPageTitle} onTopBleedChange={setTopBleed}>
          <Outlet />
        </PageTitleProvider>
      </main>

      {showTabbar && (
        <nav
          aria-label="主导航"
          className={cn(
            'z-20 shrink-0 border-t border-border pb-safe-bottom',
            isPwa ? 'bg-surface' : 'bg-surface/90 backdrop-blur',
          )}
        >
          <div className="mx-auto grid h-tabbar max-w-[640px] grid-cols-6">
            {TABS.map((tab) => {
              const Icon = tab.icon
              return (
                <NavLink key={tab.to} to={tab.to} className="flex flex-col items-center justify-center gap-0.5 text-caption">
                  {({ isActive }) => (
                    <>
                      <span
                        className={cn(
                          'flex h-7 w-12 items-center justify-center rounded-full transition-colors active:scale-95',
                          isActive ? 'bg-primary/15 text-primary' : 'text-muted-foreground',
                        )}
                      >
                        <Icon className="size-5" aria-hidden />
                      </span>
                      <span className={cn(isActive ? 'font-medium text-primary' : 'text-muted-foreground')}>{tab.label}</span>
                    </>
                  )}
                </NavLink>
              )
            })}
          </div>
        </nav>
      )}

      {topBleed && !hasHeader && <TopBleedScrim key={pathname} scroller={mainRef} />}
      <KhyPetOverlay />
    </div>
  )
}
