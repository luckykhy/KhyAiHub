// khy-canary: Khy-20261102-340-4RMGVCJV
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Provider } from 'react-redux'
import { store } from './state/store'
import App from './App'
import { ErrorBoundary } from './components/ui/ErrorBoundary'
import './i18n'
// monacoSetup 不再在这里引入：Monaco 只服务两个 lazy 入口（工作台 / 侧栏编辑态），
// 首屏引入等于把 ~4MB 内核钉死在入口 chunk（[DESIGN-ARCH-210] M1）。
import './theme/globals.css'
// 侧栏视觉层：必须排在 globals.css 之后 —— 后者里的手写工具类（.bg-sidebar /
// .h-10 / .space-y-1 …）是 unlayered 规则，同层叠下只有更靠后的规则能盖住。
import './theme/sidebar-refine.css'
// 对话页玻璃拟态皮肤：转写区 / 气泡 / 失败卡 / 输入区 / 发送键。
// 同样必须排在 globals.css 之后（它盖的是手写工具类铺出来的底色与描边）。
import './theme/glass-chat.css'
import { loadBackground } from './theme/background'

// 首帧计时基准：脚本开始执行 → React 首次绘制完成。只用于诊断，不参与逻辑。
const bootT0 = performance.now()

// 壁纸自举：把当前预设的 CSS 变量写到 <html>（含活场景开关 --khy-bg-live）。
// 异步、不 await——首帧不因为它晚几百毫秒；失败也只是壁纸回落到 CSS 兜底，
// 拖垮应用没有任何好处。
void loadBackground()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Provider store={store}>
      {/* 顶层兜底：ErrorBoundary 早已实现（连文案都写着「不会直接白屏」），
          却从没被任何地方挂载 —— 于是任何渲染期异常都会把整棵 React 树卸载成
          纯白屏，用户连错误信息都看不到。「自动化」页空白就是这么暴露出来的。
          必须挂在 App **外面**，才能兜住 App 自身的渲染错误。 */}
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </Provider>
  </StrictMode>
)

// 首帧已挂载：淡出启动壳。双 rAF 保证浏览器先完成一次带内容的绘制，
// 再开始 200ms 的透明度过渡 —— 否则会在首帧内容出现前就闪一下空背景。
requestAnimationFrame(() => requestAnimationFrame(() => {
  const boot = document.getElementById('khy-boot')
  if (!boot) return
  boot.classList.add('khy-boot-out')
  window.setTimeout(() => boot.remove(), 220)
  console.info(`[Boot] renderer first paint at ${Math.round(performance.now() - bootT0)}ms`)
}))
