// failureNoticeRender.test.cjs — 失败通知在真实消息列表里的渲染契约。
//
// 用户报障（2026-12-10）：「khyaihub的错误文案渲染不清晰」，截图为网关失败通知。
// 旧形态：正文交给 Markdown，单 \n 是软换行 → 标题 / [CODE] / 通道 / → 指引被拼成
// 一句 154 字长句；`- ` 开头那行再把其后所有行吞进同一个列表项（实测 22 行 → 3 块，
// 764 字进 1 个 <li>）。复现脚本与前后输出见
// works/data/khy/feedback/2026-12-10-failure-text-render/。
//
// 本文件钉住修后契约（断言全部落在 SSR 出的真实标记上）：
//   (a) 首屏四件事各自成块：标题 / 机器码 / 通道 / 指引；
//   (b) 墙与指引逐行展开，段标题独立成行，条目各自一行；
//   (c) 原文每一行都还在（不丢行），且没有 `- ` 造成的列表吞噬；
//   (d) 普通正文（模型自己写的 ⚠ 开头段落）不被这条路径劫持。
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

const APP_DIR = path.resolve(__dirname, '..')
const bundlePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khy-notice-')), 'harness.cjs')

const cli = path.join(APP_DIR, 'node_modules', 'esbuild', 'bin', 'esbuild')
const built = spawnSync(
  process.execPath,
  [
    cli,
    path.join(APP_DIR, 'tests', 'failureNoticeRender.harness.tsx'),
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--jsx=automatic',
    `--outfile=${bundlePath}`,
    '--define:process.env.NODE_ENV="development"',
    // MessageBubble 的懒加载面板会把 monaco 的样式/字体资源拖进图里，node 平台
    // 没有对应 loader → 打包直接红。这里不需要那些资源（只渲染文字），置空即可。
    '--loader:.css=empty',
    '--loader:.ttf=empty',
    '--loader:.woff=empty',
    '--loader:.woff2=empty',
    '--log-level=silent',
  ],
  { cwd: APP_DIR, encoding: 'utf8' }
)
assert.equal(built.status, 0, `harness 打包失败：${built.stderr}`)

const { renderMarkup, INCIDENT } = require(bundlePath)

/** 标签剥掉、实体还原后的纯文本（判「这一行还在不在」）。 */
function plain(html) {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const html = renderMarkup(INCIDENT)
const text = plain(html)

test('首屏各自成块：标题、机器码、通道、指引都不挤在同一行', () => {
  assert.match(html, /本次请求未能完成 —— 目标通道不可用/, '标题必须原样出现')
  assert.match(html, /CHANNEL_UNAVAILABLE/, '机器码必须原样出现')
  assert.match(html, /请求超时 \(504\): 上游在时限内没有返回结果/, '原因必须原样出现')

  // 旧缺陷的判据：标题、码、通道被空格连成一句。现在它们是相邻的独立节点，
  // 标签剥掉后不再以空格相接。
  assert.ok(
    !text.includes('目标通道不可用 CHANNEL_UNAVAILABLE 通道'),
    '标题 / 机器码 / 通道不得再被拼成同一段'
  )
  assert.ok(
    !text.includes('没有返回结果 → 运行'),
    '原因与 → 指引不得再被拼成同一句'
  )

  // 指引是编号列表项，各自一行
  assert.match(html, /<ol[^>]*>[\s\S]*khy gateway status[\s\S]*khy gateway model[\s\S]*<\/ol>/, '两条指引走同一个有序列表')
})

test('墙与指引逐行展开：段标题独立、条目各自一行', () => {
  const sections = html.match(/text-xs font-semibold leading-relaxed pt-1/g) || []
  assert.equal(sections.length, 4, '4 个段标题（真实失败原因 / ⚠ 通道失败原因与下一步 / 免费方案 / 快速配置）各自成行')

  assert.ok(!html.includes('<ul'), '不得再出现 Markdown 无序列表把后续行全吞进去')
  assert.ok(html.includes('pl-6 space-y-1'), '正文必须走逐行容器（NoticeLines）')

  // ▸ 归拢行必须与上一条失败记录分开，不再粘在它尾巴上
  assert.ok(
    !text.includes('status 检查通道 ▸ 另有 11 个'),
    '▸ 归拢行不得粘在上一条失败记录的末尾'
  )
  assert.match(text, /另有 11 个通道未参与本次请求/)
})

test('每一行都还在（17 个非空行一条不丢）', () => {
  // 首屏的 `通道: api [cancelled] — 请求超时 (504): …` 那行被拆成「适配器 + 原因」两
  // 个字段（这是有意的：适配器进等宽槽、原因进正文），所以按拆开后的样子核对。
  const expected = [
    '本次请求未能完成 —— 目标通道不可用',
    'CHANNEL_UNAVAILABLE',
    'api',
    '请求超时 (504): 上游在时限内没有返回结果',
    '运行 `khy gateway status` 查看各通道实测状态',
    '运行 `khy gateway model` 改选可用通道',
    '真实失败原因',
    'api [cancelled]: 请求超时 (504): 上游在时限内没有返回结果。请稍后重试；若持续超时请检查 /proxy 代理配置并运行 khy gateway status 检查通道',
    '另有 11 个通道未参与本次请求（未安装/未启用或失败冷却中）：kiro, cursor, trae 等 11 个',
    '通道失败原因与下一步',
    '首选通道 "api" 已被钉选(strict 生效,显式钉选),本轮失败不会自动回退到其它可用通道',
    '所有 AI 通道均不可用。',
    '免费方案 (推荐)',
    'Kiro IDE — 免费 Claude 4 额度: https://kiro.dev',
    'Ollama 本地模型 — 无需网络，运行 /models 安装',
    '快速配置',
    'ai config — 配置 API 密钥',
    '/proxy — 配置代理 (Clash/VPN)',
  ]
  for (const line of expected) {
    const needle = line.replace(/`/g, '')
    assert.ok(text.includes(needle), `标记里缺这一行：${needle}`)
  }
  const inputLines = INCIDENT.split('\n').filter((l) => l.trim()).length
  assert.equal(inputLines, 17, '样本本身是 17 个非空行')
})

test('不劫持：普通正文里的 ⚠ 段落继续走 Markdown', () => {
  const plainHtml = renderMarkup('⚠ 注意：这段脚本会删库，先备份。\n\n然后执行 rm -rf。')
  assert.match(plainHtml, /这段脚本会删库/, '普通正文必须照常渲染')
  assert.doesNotMatch(plainHtml, /复制错误信息/, '不得被当成失败通知套上卡片')
})
