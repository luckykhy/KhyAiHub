import { defineConfig } from 'vite'

import { fromRoot, sharedViteConfig } from './vite.shared'

/**
 * Khy 客户端内嵌版构建：生成 dist/khy-embed/，复制到 Khy Flutter 客户端
 * 的 assets/trust_ring/ 后由 WebView 加载。
 *
 * 只构建信任环入口（trustring.html），不包含 Web 端与 APK 原生页面重复的
 * 聊天 / 文件 / 控制台 / 能力 / 设备 / 设置等页面，避免两个应用互相嵌套。
 *
 * 与独立 APK 的差异：
 * - 不注入壳桥接 SDK `/sdk/capsule.js`（Khy 客户端内由 WebView 桥接提供能力）
 * - 静态资源使用相对路径，适配 flutter asset 的本地加载
 * - 通过 VITE_KHY_EMBED 告知桥接层使用浏览器降级通道（不依赖平台壳）
 */
export default defineConfig({
  ...sharedViteConfig,
  base: './',
  define: {
    'import.meta.env.VITE_APP_TARGET': JSON.stringify('native'),
    'import.meta.env.VITE_KHY_EMBED': JSON.stringify('1'),
  },
  build: {
    ...sharedViteConfig.build,
    outDir: 'dist/khy-embed',
    emptyOutDir: true,
    rollupOptions: {
      input: { trustring: fromRoot('./trustring.html') },
    },
  },
})
