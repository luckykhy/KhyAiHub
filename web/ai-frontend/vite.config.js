/**
 * @pattern Builder
 */
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'
import path from 'path'
import { resolveBackendTarget, resolveWebBackendTarget } from './backendDiscovery.mjs'
import { resolveServePort, khyFrontendIdentityPlugin } from './frontendRuntime.mjs'

// Two backends, two jobs:
//   • AI daemon (services/backend/start-daemon.js → aiManagementServer): serves
//     only the daemon-native namespaces — workflow canvas, marketplace, plugins,
//     user-gateway, mesh, gui-eval, wx, /api/daemon.
//   • Web backend (services/backend/server.js): serves everything else — auth,
//     api-keys, the user-scoped ai-gateway/payments route, proxy-subscriptions,
//     commands, config-sync, and the /ws/cross-platform WebSocket.
// Pointing ALL of /api at one of them is what produced the console errors:
// against the daemon → api-keys 404 + payments 403 + WS handshake failures;
// against the web backend → workflow/marketplace 404. So the proxy splits by
// path: daemon namespaces first, everything else to the web backend.
const backendTarget = await resolveBackendTarget()
const webBackendTarget = await resolveWebBackendTarget()

// The dev-server host/port are resolved explicitly rather than left to Vite's
// implicit "bump to the next free port" behavior: a silent drift means the CLI
// entry, the bookmarked URL and the admin pages all keep pointing at the base
// port — which is somebody else's service. We probe for a genuinely free port,
// then `strictPort` makes a lost race fail loudly instead of drifting again, and
// the identity plugin publishes the real port to the data home
// (`ai_frontend_runtime.json`) so every consumer reads the actual value.
const frontendHost = process.env.AI_FRONTEND_HOST || '127.0.0.1'
const frontendPort = await resolveServePort({ host: frontendHost })

// Daemon-only namespaces, in match-priority order (must precede the '/api'
// catch-all below — Vite applies proxy rules in registration order).
const DAEMON_ONLY_NAMESPACES = [
  '/api/workflow',
  '/api/marketplace',
  '/api/plugins',
  '/api/user-gateway',
  '/api/mesh',
  '/api/gui-eval',
  '/api/web-frontend-eval',
  '/gui-eval-screenshots',
  '/api/wx',
  // ── /api/daemon 家族按端点拆开，这不是疏漏 ──────────────────────────────
  // 两类端点需求相反，混在一个前缀里必然错一边：
  //
  //  keepalive / status  → 必须给**守护进程(9090)**。守护进程的空闲时钟是
  //    `inactiveMs = now - max(lastActiveAt, lastRequestAt)`（ai-manage-daemon.js:1126），
  //    而 lastRequestAt 只由「打到 9090 的请求」刷新。改指 3000 的话 keepalive
  //    照样返回 200，但 daemon 的时钟没人刷——实测这样起死循环：22:09 复活、
  //    22:19:41 墓碑写下 startup-timeout，正好一个 startGraceMs。
  //  ensure / shutdown  → 必须给 **web 后端(3000)**。它的语义是「把 daemon 拉起来」，
  //    只挂在 daemon 自己身上时，daemon 真死这个请求物理上不可达，复活路径自指。
  //    3000 活着，浏览器才有一条真能 spawn 的路（server.js 挂了同一个 router）。
  //
  //  于是 keepalive/status 进下面这份名单（走 9090），ensure/shutdown 留在名单外
  //  （被 '/api' 兜底转给 3000）。daemon 真死时 keepalive 失败 → 前端标记断开 →
  //  再打 ensure 走 3000 把它拉起来，正是期望的时序。
  '/api/daemon/keepalive',
  '/api/daemon/status',
  // 任务监控：在跑会话/工具事件只存在于守护进程的内存里（聊天走守护进程的 /ws），
  // 兜底转给 web 后端会让「会话在跑」永远为空。两个后端都挂了同名端点，
  // 但只有守护进程能看到聊天这一半，所以开发代理必须优先给守护进程。
  '/api/task-monitor',
  // 生态市场编目由守护进程 serve（aiManagementServer → routeRequest）。
  // 不在名单里就会被下面的 '/api' 兜底转给 web 后端，得到 404「接口不存在」——
  // 那会把代理配置的 bug 误报成「服务端与前端版本不匹配」。
  '/api/eco-markets',
  // 出站桥由守护进程实现（aiManagementServer → aiManagementProxyEgress）。
  // 不在名单里就会被 '/api' 兜底转给 web 后端，得到 404「接口不存在」。
  '/api/proxy-egress',
  // 本机默认管理员探测只由守护进程实现（aiManagementServer 的 GET 分支）；
  // web 后端在 /capabilities 里明确回 defaultAdminAvailable:false，且没有这条路由。
  // 不在名单里，登录页每次打开都会 404——前端据此判断「是否显示默认账号提示」。
  '/api/auth/default-admin',
  // 消息中心的会话/消息读写挂在守护进程（aiManagementMessageCenter），
  // web 后端没有同名实现。兜底到 3000 会让消息中心整页 404。
  '/api/message-center',
  // ⚠ `/api/daemon`（裸前缀）**刻意不在这份名单里**，别「顺手补全」。
  // 它兜住 ensure / shutdown，必须能落到 3000 才有意义（理由见上一段）。
]

// 代理规则只写一份：dev server 与 preview（生产构建静态托管）必须完全一致，
// 否则 `KHY_FRONTEND_STATIC=1` 下登录/聊天会因 /api 或 /ws 落到错误后端而失灵。
const proxy = {
  // Daemon-native namespaces → AI daemon.
  ...Object.fromEntries(
    DAEMON_ONLY_NAMESPACES.map((ns) => [ns, { target: backendTarget, changeOrigin: true }])
  ),
  // Everything else → web backend.
  '/.well-known/oauth-authorization-server': {
    target: webBackendTarget,
    changeOrigin: true,
  },
  '/api': {
    target: webBackendTarget,
    changeOrigin: true,
  },
  // Bare /ws carries the daemon-native socket protocol: KhyOsTerminal,
  // KhyOsDesktop, AIChat and the float ball all open it and expect the
  // daemon's auth handshake (`auth_ok`, underscore) followed by khyos_*
  // frames (aiManagementServer owns the '/ws' upgrade on 9090). It must
  // NOT go to the web backend: server.js answers its own notification
  // protocol (`auth_success`) there, no frontend component consumes it,
  // and a desktop/terminal page then sits on "正在连接内核桌面…" forever —
  // the 2026-09-27 kernel-desktop hang. Only the cross-platform sync
  // socket (wsClientCore) belongs to the web backend; its path is more
  // specific and must be registered BEFORE this catch-all.
  '/ws/cross-platform': {
    target: webBackendTarget,
    ws: true,
  },
  '/ws': {
    target: backendTarget,
    ws: true,
  },
};

export default defineConfig({
  plugins: [
    vue(),
    // On-demand Element Plus: scan each template at build time and import only
    // the <el-*> components (and the v-loading directive) actually used, with
    // their css. Replaces the former full `app.use(ElementPlus)` + global css.
    Components({
      dts: false,
      resolvers: [ElementPlusResolver({ importStyle: 'css' })],
    }),
    // Identity endpoint + runtime-file publishing: lets the CLI entry recognize an
    // already-running KHY frontend and reuse it instead of starting a second stack.
    khyFrontendIdentityPlugin({ host: frontendHost, getPort: () => frontendPort }),
  ],
  resolve: {
    extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json', '.cjs'],
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    // Vitest config — runs alongside the existing node:test suite in test/.
    // Use `npx vitest run` for CI, `npx vitest` for watch mode.
    environment: 'node',
    include: ['src/**/*.test.{js,mjs}'],
    coverage: {
      reporter: ['text', 'json', 'html'],
    },
  },
  build: {
    // Raise chunk size warning: individual lazy-loaded views (AgentDashboard,
    // WorkflowEditor) legitimately exceed the default 500 kB.
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // Split the framework layer into stable chunks so they hit long-term
        // browser cache: app code changes rarely invalidate vendor/element-plus.
        // NOTE: public/vendor/khyos-muya.* is a static asset copied as-is; it
        // never goes through Rollup and must not be listed here.
        manualChunks: {
          // Core framework layer (framework layer long-term caching).
          vendor: ['vue', 'vue-router', 'pinia', 'axios'],
          // Icons BEFORE the UI library. src/nav/index.js imports three of them
          // statically, so mounting the app needs them; without a key of their own
          // they are folded into the element-plus chunk and "needs the icons" turns
          // into "download the whole UI library first". Rollup 4.62.4 probe over the
          // real element-plus 2.14.4 + @element-plus/icons-vue 2.3.2 (entry importing
          // both, unminified output): with this key the icons land in their own
          // 33.9 kB chunk importing only vendor; without it they ride inside the
          // 2.45 MB element-plus chunk. The probe showed key order does not matter —
          // the key's presence does; it is listed first to match the reference order.
          icons: ['@element-plus/icons-vue'],
          // UI library split separately: large and versioned independently.
          'element-plus': ['element-plus'],
          // NOTE: object-form manualChunks resolves every listed id as an entry
          // module, so listing a package that is not installed fails the whole
          // build ("Could not resolve entry module"). The former 'charting'
          // (lightweight-charts) and 'markdown' (marked, highlight.js,
          // dompurify) entries did exactly that — none of the four is a
          // dependency or imported anywhere; the markdown libs ship as static
          // public/vendor assets copied by the prebuild step (see above), which
          // is precisely why they must not be listed here. Re-add a chunk only
          // together with a real dependency + import.
        },
      },
    },
  },
  server: {
    port: frontendPort,
    // We already probed for a free port above; if another process takes it in the
    // meantime, fail with Vite's EADDRINUSE message rather than serving on a port
    // that no consumer knows about (the base port is not the contract — the port
    // published to ai_frontend_runtime.json is).
    strictPort: true,
    host: frontendHost,
    proxy,
  },
  // 生产构建静态托管（KHY_FRONTEND_STATIC=1）：`vite preview` 直接发 dist/ 里的
  // 预压缩产物，首屏约 1MB、无 dev 转换开销；代理规则与 dev 完全一致（同一份 proxy），
  // 所以登录/聊天/内核 WebSocket 都照常工作。开发时去掉该环境变量即回到 dev 热更新。
  preview: {
    port: frontendPort,
    strictPort: true,
    host: frontendHost,
    proxy,
  },
})
