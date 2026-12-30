// 本机 Agent 检测的目录名假设。便携包按发行区分 workbuddy-cn / workbuddy-intl，
// 两个目录都不叫 workbuddy —— 只认 workbuddy 会让「正在用 WorkBuddy 的机器」
// 报未检测到（2026-12-09 本机实测）。桌面版没有 CLI 进 PATH，所以还要用户配置
// 目录兜底。纯源码扫描，不起进程、不读真机文件。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const src = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'main', 'keyManager', 'agentDiscovery.ts'),
  'utf-8'
)
const workbuddy = src.slice(src.indexOf("id: 'workbuddy'"))

test('workbuddy 检测覆盖两个便携发行目录', () => {
  assert.match(workbuddy, /'workbuddy-cn'/)
  assert.match(workbuddy, /'workbuddy-intl'/)
})

test('workbuddy 用 ~/.workbuddy 兜底', () => {
  assert.match(workbuddy, /homedir\(\),\s*'\.workbuddy'/)
})
