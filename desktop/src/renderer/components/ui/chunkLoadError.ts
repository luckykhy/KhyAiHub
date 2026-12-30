// 懒加载分片失败的判定（单独成文件：ErrorBoundary 是 .tsx，JSX 无法被
// node --experimental-strip-types 剥离，判定逻辑放在这里才能被单测直接 import）。
//
// 场景（2026-12-10 实测）：渲染层用 React.lazy 按需 import()，URL 里带构建哈希。
// 只要在应用运行期间重新构建一次 out/renderer，vite 就把旧分片清掉了，而当前
// 页面手里还是旧哈希 —— file:// 取一个不存在的文件，抛：
//   Failed to fetch dynamically imported module:
//   file:///D:/…/out/renderer/assets/ToolExecutionPanel-CkYRaSRu.js
// 这类错误**重试同一个 URL 永远不会成功**，必须重新加载页面换到新 index.html，
// 所以 ErrorBoundary 要能把它和普通渲染错误区分开。
//
// 三套运行时文案都认：Chromium（Failed to fetch…）、Safari（Importing a module
// script failed）、webpack（ChunkLoadError）。Vite 打包产物在 Electron 里走第一条。
const CHUNK_ERROR_PATTERNS: RegExp[] = [
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /ChunkLoadError/,
]

export function isChunkLoadError(message: string): boolean {
  const m = String(message || '')
  if (!m) return false
  return CHUNK_ERROR_PATTERNS.some((re) => re.test(m))
}
