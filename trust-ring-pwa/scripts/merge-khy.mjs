#!/usr/bin/env node
/**
 * KhyAiHub 双工程自动合并 / 去重工具
 *
 * 用法：
 *   node scripts/merge-khy.mjs --check         只检查并输出问题（有可自动修复项时退出码 1）
 *   node scripts/merge-khy.mjs --apply         安全执行自动合并（要求 git 工作树干净，--force 可跳过）
 *   node scripts/merge-khy.mjs --json          输出机器可读结果
 *   node scripts/merge-khy.mjs --lax           存在需人工项时仍以 0 退出（构建期使用）
 *   node scripts/merge-khy.mjs --root <dir>    指定仓库根目录
 *
 * 自动处理：
 *   1. 嵌套的 Web 工程副本（trust-ring-pwa/、src/trust-ring-pwa/ 等）→ 合并回根并移除副本
 *   2. 嵌套的 APK 工程副本（khy-os-client-app/ 不在 apk/ 下）→ 合并到 apk/khy-os-client-app/
 *   3. 重复的内嵌资源目录（assets/khyaihub 与 assets/trust_ring 相同）→ 保留 trust_ring
 *   4. dist/khy-embed 与 apk/khy-os-client-app/assets/trust_ring 不一致 → 自动同步最新构建
 *   5. 完全相同的重复路由行 / 底部导航项 / 同名同内容页面 → 保留根版本
 *   6. 生成 docs/MERGE-AUDIT.md 功能归属审计（Web 与 APK 各自负责哪一端）
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const option = (name, fallback = '') => {
  const index = argv.indexOf(name)
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback
}

const root = resolve(option('--root', process.cwd()))
const apply = flag('--apply')
const force = flag('--force')
const lax = flag('--lax')
const asJson = flag('--json')
const checkOnly = flag('--check') || !apply
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backupRoot = join(root, '.merge-backup', stamp)

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.merge-backup', '.dart_tool', 'build', '.gradle', '.venv', 'venv', '__pycache__'])
const SKIP_FILES = new Set(['.env.local', '.env'])

const actions = []
const issues = []
const manual = []
const notes = []

const relOf = (abs) => relative(root, abs).split(sep).join('/')
const exists = (rel) => existsSync(join(root, rel))
const isDir = (rel) => exists(rel) && statSync(join(root, rel)).isDirectory()
const isFile = (rel) => exists(rel) && statSync(join(root, rel)).isFile()

function sha256File(abs) {
  return createHash('sha256').update(readFileSync(abs)).digest('hex')
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex')
}

function walkFiles(dirAbs, out = []) {
  let entries = []
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.gitignore' && entry.name !== '.metadata') {
      if (entry.isDirectory()) continue
    }
    const abs = join(dirAbs, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkFiles(abs, out)
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue
      out.push(abs)
    }
  }
  return out
}

function backup(abs) {
  const rel = relOf(abs)
  const target = join(backupRoot, rel)
  mkdirSync(dirname(target), { recursive: true })
  cpSync(abs, target, { recursive: true })
  const ignore = join(root, '.merge-backup', '.gitignore')
  if (!existsSync(ignore)) {
    mkdirSync(dirname(ignore), { recursive: true })
    writeFileSync(ignore, '*\n', 'utf8')
  }
  return relOf(target)
}

function record(kind, message, detail = '') {
  actions.push({ kind, message, detail })
}

function issue(message, detail = '') {
  issues.push({ message, detail })
}

function needManual(message, detail = '') {
  manual.push({ message, detail })
}

function removePath(rel) {
  const abs = join(root, rel)
  if (!existsSync(abs)) return
  if (apply) {
    backup(abs)
    rmSync(abs, { recursive: true, force: true })
  }
  record('remove', `移除重复副本：${rel}`, '已备份到 .merge-backup')
}

/** 合并嵌套工程目录：源文件缺失则补齐，已存在则保留主版本并备份冲突 */
function mergeDirectoryInto(sourceRel, targetBaseRel) {
  const sourceAbs = join(root, sourceRel)
  if (!existsSync(sourceAbs)) return
  if (!apply) {
    issue(`发现嵌套目录：${sourceRel}（应合并到 ${targetBaseRel || '仓库根'} 并删除）`)
    return
  }
  let copied = 0
  let identical = 0
  let conflicts = 0
  const files = walkFiles(sourceAbs)
  for (const fileAbs of files) {
    const rel = relative(sourceAbs, fileAbs).split(sep).join('/')
    const targetRel = posix.join(targetBaseRel || '.', rel)
    const targetAbs = join(root, targetRel)
    if (!existsSync(targetAbs)) {
      mkdirSync(dirname(targetAbs), { recursive: true })
      cpSync(fileAbs, targetAbs)
      copied += 1
    } else if (sha256File(fileAbs) === sha256File(targetAbs)) {
      identical += 1
    } else {
      backup(fileAbs)
      conflicts += 1
      needManual(`嵌套副本与主版本内容不同：${sourceRel}/${rel}（已保留主版本，冲突副本在备份）`)
    }
  }
  backup(sourceAbs)
  rmSync(sourceAbs, { recursive: true, force: true })
  record('merge', `已合并嵌套目录：${sourceRel} → ${targetBaseRel || '仓库根'}`, `补齐 ${copied} 个文件 · 相同 ${identical} 个 · 冲突 ${conflicts} 个`)
}

function nestedTargetWeb(sourceRel) {
  const parent = posix.dirname(sourceRel)
  const topHasProject = ['package.json', 'index.html'].some((name) => exists(posix.join(sourceRel, name)))
  if (!parent || parent === '.') return ''
  if (topHasProject) return ''
  if (parent === 'src' || parent === 'app' || parent.startsWith('src/') || parent.startsWith('app/')) return parent
  return ''
}

function checkNestedWeb() {
  const candidates = ['trust-ring-pwa', 'src/trust-ring-pwa', 'app/trust-ring-pwa', 'apk/khy-os-client-app/trust-ring-pwa', 'apk/khy-os-client-app/assets/trust-ring-pwa']
  for (const rel of candidates) {
    if (!isDir(rel)) continue
    const target = nestedTargetWeb(rel)
    if (apply) mergeDirectoryInto(rel, target)
    else issue(`发现嵌套 Web 工程副本：${rel}`, `将合并到 ${target || '仓库根'}`)
  }
}

function checkNestedApk() {
  const candidates = ['khy-os-client-app', 'apk/khy-os-client-app/khy-os-client-app', 'trust-ring-pwa/khy-os-client-app']
  for (const rel of candidates) {
    if (!isDir(rel)) continue
    const target = 'apk/khy-os-client-app'
    if (apply) mergeDirectoryInto(rel, target)
    else issue(`发现嵌套 APK 工程副本：${rel}`, `将合并到 ${target}`)
  }
}

function checkProjectEntries() {
  const expected = new Set(['package.json', 'apk/khy-os-client-app/pubspec.yaml'])
  const found = walkFiles(root)
    .map((abs) => relOf(abs))
    .filter((rel) => rel === 'package.json' || rel.endsWith('/package.json') || rel === 'pubspec.yaml' || rel.endsWith('/pubspec.yaml'))
    .filter((rel) => !rel.startsWith('apk/khy-os-client-app/android/') && !rel.includes('/node_modules/'))
  for (const rel of found) {
    if (!expected.has(rel)) {
      if (rel === 'package.json') continue
      if (rel === 'apk/khy-os-client-app/pubspec.yaml' && isFile(rel)) continue
      needManual(`发现额外的工程清单：${rel}`, '确认是否为套娃副本；工具不会自动删除未知工程')
    }
  }
  if (!isFile('package.json')) issue('缺少根 Web 工程 package.json')
  if (!isFile('apk/khy-os-client-app/pubspec.yaml')) notes.push('未发现 apk/khy-os-client-app/pubspec.yaml（可能是纯 Web 场景）')
}

function checkDuplicateRoutes() {
  const appFile = 'src/app/App.tsx'
  if (!isFile(appFile)) return
  const lines = readFileSync(join(root, appFile), 'utf8').split('\n')
  const seen = new Map()
  const removeLines = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const match = line.match(/<Route\s+[^>]*path="([^"]+)"/)
    if (!match) continue
    const target = match[1]
    const isSingleLine = /\/>\s*$/.test(line)
    if (!seen.has(target)) {
      seen.set(target, i)
      continue
    }
    const first = seen.get(target)
    if (isSingleLine && /\/>\s*$/.test(lines[first]) && line.trim() === lines[first].trim()) {
      removeLines.add(i)
    } else {
      needManual(`重复路由已注册多次：${target}（${appFile}:${i + 1} 与 ${first + 1}）`)
    }
  }
  if (removeLines.size > 0) {
    if (apply) {
      backup(join(root, appFile))
      const next = lines.filter((_, index) => !removeLines.has(index))
      writeFileSync(join(root, appFile), next.join('\n'), 'utf8')
    }
    record('dedupe', `移除 ${removeLines.size} 条重复的单行路由注册`, appFile)
  }
}

function checkDuplicateTabs() {
  const shellFile = 'src/app/layout/AppShell.tsx'
  if (!isFile(shellFile)) return
  const lines = readFileSync(join(root, shellFile), 'utf8').split('\n')
  const seen = new Set()
  const removeLines = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^\s*\{\s*to:\s*'([^']+)'/)
    if (!match) continue
    if (seen.has(match[1])) removeLines.add(i)
    else seen.add(match[1])
  }
  if (removeLines.size > 0) {
    if (apply) {
      backup(join(root, shellFile))
      writeFileSync(join(root, shellFile), lines.filter((_, index) => !removeLines.has(index)).join('\n'), 'utf8')
    }
    record('dedupe', `移除 ${removeLines.size} 条重复的底部导航项`, shellFile)
  }
}

function checkDuplicatePages() {
  const pagesDir = join(root, 'src')
  const pages = walkFiles(pagesDir).filter((abs) => /[\\/]pages[\\/].+\.tsx$/.test(abs))
  const byName = new Map()
  for (const abs of pages) {
    const base = posix.basename(relOf(abs))
    const list = byName.get(base) ?? []
    list.push(abs)
    byName.set(base, list)
  }
  for (const [base, list] of byName) {
    if (list.length < 2) continue
    const hashes = new Set(list.map((abs) => sha256File(abs)))
    const rels = list.map((abs) => relOf(abs)).sort((a, b) => a.split('/').length - b.split('/').length)
    if (hashes.size === 1) {
      for (const rel of rels.slice(1)) removePath(rel)
      record('dedupe', `移除同内容重复页面：${rels.slice(1).join('、')}`, `保留 ${rels[0]}`)
    } else {
      needManual(`同名但内容不同的页面：${rels.join('、')}`, '请人工确认保留哪一份')
    }
  }
}

function listFilesWithHash(dirRel) {
  const dirAbs = join(root, dirRel)
  const result = new Map()
  if (!existsSync(dirAbs)) return result
  for (const abs of walkFiles(dirAbs)) {
    result.set(relOf(abs).slice(dirRel.length + 1), sha256File(abs))
  }
  return result
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false
  for (const [key, value] of a) if (b.get(key) !== value) return false
  return true
}

function syncEmbedAssets() {
  const distRel = 'dist/khy-embed'
  const targetRel = 'apk/khy-os-client-app/assets/trust_ring'
  if (!existsSync(join(root, distRel)) || !existsSync(join(root, targetRel))) {
    if (isDir('apk/khy-os-client-app/assets') && existsSync(join(root, distRel)) && !existsSync(join(root, targetRel))) {
      issue(`缺少内嵌资源目录：${targetRel}`)
    }
    return
  }
  const distMap = listFilesWithHash(distRel)
  const targetMap = listFilesWithHash(targetRel)
  if (mapsEqual(distMap, targetMap)) return
  if (apply) {
    backup(join(root, targetRel))
    rmSync(join(root, targetRel), { recursive: true, force: true })
    cpSync(join(root, distRel), join(root, targetRel), { recursive: true })
  }
  record('sync', `同步内嵌 Web 资源：${distRel} → ${targetRel}`, `dist ${distMap.size} 个文件 / 目标 ${targetMap.size} 个文件`)
}

function checkDuplicateEmbedDirs() {
  const trustRel = 'apk/khy-os-client-app/assets/trust_ring'
  const aliasRel = 'apk/khy-os-client-app/assets/khyaihub'
  if (!isDir(aliasRel)) return
  if (!isDir(trustRel)) {
    needManual(`发现 ${aliasRel}，但缺少标准目录 ${trustRel}`, '请确认客户端加载哪个目录')
    return
  }
  if (mapsEqual(listFilesWithHash(trustRel), listFilesWithHash(aliasRel))) {
    removePath(aliasRel)
    record('dedupe', `移除重复的内嵌目录：${aliasRel}`, '内容与 assets/trust_ring 相同')
  } else {
    needManual(`两个内嵌资源目录并存且内容不同：${trustRel} 与 ${aliasRel}`, '请人工确认保留哪一个')
  }
}

const OWNERSHIP = [
  ['聊天 / AI 对话', 'src/app/pages/ChatPage.tsx', 'lib/ui/screens/chat_screen_new.dart', 'Web 端维护界面与模型对话；APK 提供宿主与原生工具通道'],
  ['文件管理器', 'src/app/pages/FilesPage.tsx', 'lib/ui/screens/file_manager_screen.dart', 'Web 端维护 VFS 与页面；APK 提供系统文件访问与提权'],
  ['控制台', 'src/app/pages/ConsolePage.tsx', 'lib/ui/screens/console_screen.dart', 'Web 端维护命令面板；APK 负责白名单 Shell 与原生工具'],
  ['设备控制', 'src/app/pages/DevicePage.tsx', 'lib/ui/screens/device_screen_new.dart', 'Web 端展示能力状态；APK 负责无障碍、截屏、振动等系统能力'],
  ['设置', 'src/app/pages/SettingsPage.tsx', 'lib/ui/screens/settings_screen_new.dart', 'Web 端维护账号/模型/主机/隐私；APK 额外提供系统级开关'],
  ['能力 / 技能 / 工具', 'src/app/pages/AbilitiesPage.tsx', 'lib/ui/screens/skills_screen_new.dart', 'Web 端统一入口；APK 提供本地技能目录与桥工具清单'],
  ['插件市场', 'src/app/pages/PluginMarketPage.tsx', 'lib/ui/screens/plugin_market_screen.dart', 'Web 端维护市场界面与源管理；APK 复用同一后端台账'],
  ['模型与 API 配置', 'src/app/pages/ModelConfigPage.tsx', 'lib/ui/screens/settings_screen_new.dart', 'Web 端维护配置与方案；APK 仅消费配置'],
  ['Khy-OS 助手桥', 'src/app/pages/BridgePage.tsx', 'lib/ui/screens/connection_screen.dart', 'Web 端维护连接状态；APK 提供原生桥与出向链路'],
  ['信任环', 'src/app/pages/TrustRingPage.tsx + src/app/trust-ring/', 'lib/ui/screens/trust_ring_screen.dart', 'Web 端唯一实现；APK 只通过 WebView 与 TrustRingChannel 提供宿主'],
  ['权限中心', 'src/app/pages/PermissionCenterPage.tsx', 'lib/ui/screens/permission_center_screen.dart', 'Web 端展示与引导；APK 负责实际授权'],
  ['项目工作台', 'src/app/pages/ProjectsPage.tsx', 'lib/ui/screens/project_workspace_screen.dart', 'Web 端维护项目/文件/快照；APK 只提供工作区目录'],
  ['流转记录 / 任务', 'src/app/pages/TasksPage.tsx', 'lib/ui/screens/task_status_screen.dart', 'Web 端维护记录视图；APK 执行后台任务'],
  ['跨端互联 / 配对', 'src/app/pages/CrossDevicePage.tsx + ConnectPage.tsx', 'lib/ui/screens/connection_screen.dart', 'Web 端维护配对与状态；APK 负责原生传输与出向链路'],
  ['连接器', 'src/app/pages/ConnectorsPage.tsx', 'lib/ui/screens/tools_hub_screen.dart', 'Web 端统一连接器入口；APK 仅暴露宿主工具'],
]

function writeAuditReport() {
  const webPages = existsSync(join(root, 'src/app/pages'))
    ? readdirSync(join(root, 'src/app/pages')).filter((name) => name.endsWith('.tsx')).sort()
    : []
  const apkScreensDir = join(root, 'apk/khy-os-client-app/lib/ui/screens')
  const apkScreens = existsSync(apkScreensDir)
    ? readdirSync(apkScreensDir).filter((name) => name.endsWith('.dart')).sort()
    : []
  const seenWeb = new Set()
  const seenApk = new Set()
  const rows = OWNERSHIP.map(([label, web, apk, owner]) => {
    const webFiles = web.split(' + ').map((item) => item.trim())
    for (const file of webFiles) seenWeb.add(file.replace(/^src\/app\/pages\//, ''))
    seenApk.add(apk.replace(/^lib\/ui\/screens\//, ''))
    return `| ${label} | \`${web}\` | \`apk/khy-os-client-app/${apk}\` | ${owner} |`
  })
  const unmatchedWeb = webPages.filter((name) => !seenWeb.has(name) && !['LoginPage.tsx', 'PrivacyPage.tsx', 'VisionPage.tsx', 'ShellPage.tsx'].includes(name))
  const unmatchedApk = apkScreens.filter((name) => !seenApk.has(name) && !name.includes('_new'))
  const lines = [
    '# KhyAiHub 功能归属与合并审计',
    '',
    '> 本文件由 `node scripts/merge-khy.mjs --apply` 自动生成；用于避免 Web 端与 APK 端重复实现同一功能。',
    '',
    '## 工程入口',
    '',
    '- Web 端：仓库根目录（`src/`、`index.html`、`package.json`、`scripts/`、`supabase/`）',
    '- Android 客户端：`apk/khy-os-client-app/`（Flutter + Kotlin/Java）',
    '- 内嵌 Web 资源：`apk/khy-os-client-app/assets/trust_ring/`（只由 `npm run build:embed` 同步）',
    '',
    '## 功能归属表',
    '',
    '| 功能 | Web 端实现 | APK 端实现 | 维护规则 |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    '## 未登记的 Web 页面',
    '',
    unmatchedWeb.length ? unmatchedWeb.map((name) => `- \`src/app/pages/${name}\``).join('\n') : '- 无（平台专属页面：Login / Privacy / Vision / Shell 不在双端映射表）',
    '',
    '## 未登记的 APK 屏幕',
    '',
    unmatchedApk.length ? unmatchedApk.slice(0, 30).map((name) => `- \`apk/khy-os-client-app/lib/ui/screens/${name}\``).join('\n') : '- 无',
    '',
    '## 维护规则',
    '',
    '1. 同一功能只在归属端修改，不在两端各写一套；',
    '2. Web 端更新后执行 `npm run build:embed` 并同步 `apk/khy-os-client-app/assets/trust_ring/`；',
    '3. 新增功能先更新本表的归属，再写代码；',
    '4. 合并或同步后执行 `npm run merge:check`，确保没有嵌套工程与重复页面。',
    '',
  ]
  const target = join(root, 'docs/MERGE-AUDIT.md')
  if (apply) {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, lines.join('\n'), 'utf8')
  }
}

function checkGitClean() {
  if (!apply || force) return
  try {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    if (status.trim()) {
      console.error('✗ 工作树不干净。请先提交/暂存改动，或加 --force 执行自动合并（会写入 .merge-backup 备份）。')
      process.exit(1)
    }
  } catch {
    // 非 git 仓库允许运行
  }
}

checkGitClean()
checkNestedWeb()
checkNestedApk()
checkProjectEntries()
checkDuplicateRoutes()
checkDuplicateTabs()
checkDuplicatePages()
checkDuplicateEmbedDirs()
syncEmbedAssets()
writeAuditReport()

const result = {
  mode: apply ? 'apply' : 'check',
  root,
  backupDir: apply && existsSync(backupRoot) ? relOf(backupRoot) : '',
  issues,
  actions,
  manual,
  notes,
}

if (asJson) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`Khy 合并自检（${apply ? 'apply' : 'check'}）：${root}`)
  if (notes.length) notes.forEach((text) => console.log(`  ℹ ${text}`))
  if (actions.length) actions.forEach((item) => console.log(`  ✓ ${item.message}${item.detail ? `（${item.detail}）` : ''}`))
  if (issues.length) issues.forEach((item) => console.log(`  ! ${item.message}${item.detail ? `（${item.detail}）` : ''}`))
  if (manual.length) manual.forEach((item) => console.log(`  ? 需人工：${item.message}${item.detail ? `（${item.detail}）` : ''}`))
  if (!actions.length && !issues.length && !manual.length) console.log('  ✓ 无套娃目录、无重复工程/路由/页面，内嵌资源已对齐')
}

if (manual.length > 0 && !lax) process.exit(1)
if (checkOnly && issues.length > 0 && !lax) process.exit(1)
process.exit(0)
