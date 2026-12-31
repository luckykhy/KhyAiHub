#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const OUT = path.join(ROOT, 'dist', 'khy-embed')
const VITE_BIN = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js')

const result = spawnSync(process.execPath, [VITE_BIN, 'build', '--config', 'vite.config.embed.ts'], {
  cwd: ROOT,
  stdio: 'inherit',
})
if (result.status !== 0) process.exit(result.status ?? 1)

// Vite 以入口 HTML 文件名输出：trustring.html → 改名为 index.html 供客户端加载
const trustringHtml = path.join(OUT, 'trustring.html')
if (existsSync(trustringHtml) && !existsSync(path.join(OUT, 'index.html'))) {
  renameSync(trustringHtml, path.join(OUT, 'index.html'))
}
const htmlPath = path.join(OUT, 'index.html')
if (!existsSync(htmlPath)) {
  console.error('[embed] 缺少 dist/khy-embed/index.html')
  process.exit(1)
}
const html = readFileSync(htmlPath, 'utf8')
if (/<script\b[^>]*\bsrc\s*=\s*["']\/sdk\/capsule\.js/i.test(html)) {
  console.error('[embed] 嵌入版不应引入平台壳 SDK /sdk/capsule.js')
  process.exit(1)
}
if (/(?:src|href)="\/assets\//.test(html)) {
  console.error('[embed] 嵌入版资源必须使用相对路径')
  process.exit(1)
}
const apkRoot = path.join(ROOT, 'apk', 'khy-os-client-app')
const apkAssets = path.join(apkRoot, 'assets', 'trust_ring')
function copyEmbedToApk() {
  rmSync(apkAssets, { recursive: true, force: true })
  mkdirSync(path.dirname(apkAssets), { recursive: true })
  cpSync(OUT, apkAssets, { recursive: true })
}
if (existsSync(apkRoot)) {
  const mergeScript = path.join(ROOT, 'scripts', 'merge-khy.mjs')
  if (existsSync(mergeScript)) {
    const merge = spawnSync(process.execPath, [mergeScript, '--apply', '--force', '--lax'], { cwd: ROOT, stdio: 'inherit' })
    if (merge.status !== 0) {
      console.error('[embed] 自动同步内嵌资源失败，请查看 docs/MERGE-AUDIT.md 与 .merge-backup/')
      process.exit(merge.status ?? 1)
    }
    if (!existsSync(apkAssets)) copyEmbedToApk()
  } else {
    copyEmbedToApk()
  }
  console.log('[embed] 已同步到 apk/khy-os-client-app/assets/trust_ring/ 并更新 docs/MERGE-AUDIT.md')
} else {
  console.log('[embed] 已生成 dist/khy-embed/（未检测到 apk/khy-os-client-app/，跳过内嵌资源同步）')
}
