#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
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
console.log('[embed] 已生成 dist/khy-embed/，复制到 Khy 客户端 assets/khyaihub/ 即可')
