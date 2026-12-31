/* =============================================================================
 * Admin UI（PC / 响应式管理后台）的构建配置
 *
 * 只在 `npm run build`（`scripts/build.mjs`）里被显式调用，且需要 `admin.html` 同时存在：
 *   vite build --config vite.config.admin.ts
 *
 * 与 App UI 的构建完全独立（单入口、各自一份 assets），产出 `dist/admin/`：
 *   dist/admin/
 *   ├── index.html        ← 构建末尾把 admin.html 重命名而来（目录即站点根）
 *   └── assets/**
 *
 * `dist/admin/` 与 `dist/client/` 之间没有任何相互引用，可以各自单独部署：
 * `dist/admin/` 整目录拷到静态服务器即可（nginx 用默认的 `index index.html`）。
 *
 * 这里刻意**不接** stepai-vite-config：预览运行时、源码定位、元素点选都是
 * App UI（H5）在壳/预览里的调试能力，管理后台不需要。
 * ========================================================================== */

import { defineConfig } from 'vite'
import { fromRoot, sharedViteConfig } from './vite.shared'

export default defineConfig({
  ...sharedViteConfig,
  define: { 'import.meta.env.VITE_APP_TARGET': JSON.stringify('admin') },
  build: {
    ...sharedViteConfig.build,
    outDir: 'dist/admin',
    rollupOptions: {
      // 单入口：App UI 由 vite.config.ts 单独构建，两边不共享 chunk
      input: { admin: fromRoot('./admin.html') },
    },
  },
})
