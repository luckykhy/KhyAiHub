// controlCardPlacement.test.cjs — 「人在环」审批/提问卡落位的真实渲染验证。
//
// 用户报障（2026-11-30）：khyaihub 的权限卡片遮挡正文轨迹显示。
// 旧形态：卡片是 MessageList 上方的独立 flex 兄弟（App.tsx），先从内容区扣掉一块
// 高度，正文轨迹被挤成一条；且它与被挂起的那次工具调用无从属关系。
// 本文件钉住修后契约：
//   (a) 卡在滚动容器内部、内容列里、排在本轮消息行之后（不是列表上方的兄弟）；
//   (b) 阅读序：用户提问 → … → 审批卡；
//   (c) 无待决请求时整张卡不出现；
//   (d) App.tsx 侧：卡经 controlCard prop 交给 MessageList，不再有列表上方的
//       独立条件块（源码级断言，渲染断言管不到 App 的 flex-col）。
//
// 为什么用 SSR 而不用 jsdom：本包 devDependencies 里没有 jsdom（pnpm 不提升，
// require 不到），现有 jsdom 型 DOM 测试因此整文件红着。这里用 react-dom/server 出
// **真实**渲染标记来验结构，不引入新依赖、也不新添一处红。
// 打包必须走 CLI 子进程 + --platform=node：同进程 buildSync 会留下 esbuild 服务句柄、
// browser 平台的 react-dom/server 会留下 scheduler 的 MessageChannel，两者都会让
// node --test 永不退出（实测挂住）。

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

const APP_DIR = path.resolve(__dirname, '..')
const bundlePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khyctl-ui-')), 'harness.cjs')

const cli = path.join(APP_DIR, 'node_modules', 'esbuild', 'bin', 'esbuild')
const built = spawnSync(
  process.execPath,
  [
    cli,
    path.join(APP_DIR, 'tests', 'controlCardPlacement.harness.tsx'),
    '--bundle',
    '--format=cjs',
    '--platform=node',
    '--jsx=automatic',
    `--outfile=${bundlePath}`,
    '--define:process.env.NODE_ENV="development"',
    '--log-level=silent',
  ],
  { cwd: APP_DIR, encoding: 'utf8' }
)
assert.equal(built.status, 0, `harness 打包失败：${built.stderr}`)

const { renderMarkup, USER_TEXT } = require(bundlePath)

// 结构标记（来自 MessageList 常规分支与 ElicitationPanel 根节点的类名）。
const SCROLLER = 'flex-1 overflow-auto khy-tui'
const CONTENT_COL = 'khy-content-col space-y-1'
// 卡片落位的判据：外包一层与消息行同款的 px-5。2026-12-29 工作区密度整改后
// 卡片根节点不再自带 khy-content-col（嵌套会二次收窄 32px 与消息行错位），
// 宽度由内容列统一约束 —— 判据仍是「卡与消息行同槽」，标记换成新根类名。
const CARD_WRAPPER = '<div class="px-5"><div class="my-3 w-full rounded-xl border border-border bg-interaction-ask-surface'

// 从某个 <div 的开标签往下数字括号，返回它对应的 </div> 下标 —— 标记串上没有 DOM
// API，靠它判「真在容器里面」而不是「排在容器后面」。
function closeIndexOf(html, openIdx) {
  const re = /<div\b|<\/div>/g
  re.lastIndex = openIdx
  let depth = 0
  let m
  while ((m = re.exec(html))) {
    if (m[0] === '</div>') {
      depth -= 1
      if (depth === 0) return m.index
    } else {
      depth += 1
    }
  }
  return -1
}

test('审批卡在滚动容器内、排在本轮消息行之后（不压在列表上方）', () => {
  const html = renderMarkup(true)

  assert.match(html, /需要确认/, '有待决请求时必须渲染审批卡')
  assert.match(html, /允许本次/, '审批卡必须带三选一')

  const scrollerIdx = html.indexOf(SCROLLER)
  const colIdx = html.indexOf(CONTENT_COL)
  const userIdx = html.indexOf(USER_TEXT)
  const cardIdx = html.indexOf('需要确认')
  for (const [name, idx] of [['滚动容器', scrollerIdx], ['内容列', colIdx], ['用户提问', userIdx], ['审批卡', cardIdx]]) {
    assert.ok(idx >= 0, `标记里找不到${name}`)
  }
  // (a)+(b) 滚动容器 ⊃ 内容列 ⊃ 用户提问 … 审批卡
  assert.ok(scrollerIdx < colIdx, '内容列必须在滚动容器内')
  assert.ok(colIdx < userIdx, '用户提问必须在内容列内')
  assert.ok(userIdx < cardIdx, '阅读序：审批卡必须排在本轮提问之后')
  assert.ok(html.includes(CARD_WRAPPER), '审批卡必须落在内容列的 px-5 槽位里（与消息行同槽）')
  // 「在容器里面」而不是「排在容器后面」：卡必须出现在滚动容器收标签之前。
  // 少这一条，把卡搬到 scroller 外面当兄弟节点时上面的断言全绿。
  const scrollerClose = closeIndexOf(html, scrollerIdx)
  assert.ok(scrollerClose > 0, '找不到滚动容器的收标签')
  assert.ok(cardIdx < scrollerClose, '审批卡必须在滚动容器内部，而不是它外面的兄弟节点（原缺陷）')

  // 卡之后不该再压别的内容（它就是流末尾最后一块）
  assert.equal(html.indexOf('<div class="group px-5 py-4', cardIdx), -1, '审批卡之后不得再出现消息行')
  assert.equal(html.indexOf('<div class="px-5">', cardIdx), -1, '审批卡之后不得再出现其它面板')
})

test('没有待决请求时不渲染审批卡', () => {
  const html = renderMarkup(false)
  assert.doesNotMatch(html, /需要确认/, '无待决请求时不得出现审批卡')
  assert.ok(!html.includes(CARD_WRAPPER), '无待决请求时不得留下卡的外壳')
})

test('App.tsx：canonical 与 legacy 卡都经同一个 controlCard 槽位渲染', () => {
  const src = fs.readFileSync(path.join(APP_DIR, 'src', 'renderer', 'App.tsx'), 'utf8');
  assert.match(src, /activeControlCanonical \? \(/, 'canonical 请求必须进入分支渲染');
  assert.match(src, /request=\{activeControl\.request as CollaborationRequest\}/, 'canonical 卡必须收到完整 request');
  assert.match(src, /questions=\{buildControlCard\(activeControl\)\.questions\}/, '旧形状必须继续走兼容卡');
  assert.match(src, /controlCard=\{activeControl \? \(/, '两种形状必须共用 controlCard 落位');
});

test('App.tsx：卡经 prop 交给 MessageList，不再有列表上方的独立条件块', () => {
  // 渲染断言管不到 App 的 flex-col —— 有人把卡片搬回列表上方时，只有这里会红。
  const src = fs.readFileSync(path.join(APP_DIR, 'src', 'renderer', 'App.tsx'), 'utf8')
  const listIdx = src.indexOf('<MessageList')
  assert.ok(listIdx >= 0, 'App.tsx 里找不到 MessageList')
  const cardIdx = src.indexOf('controlCard={')
  assert.ok(cardIdx > listIdx, '审批/提问卡必须作为 prop 传给 MessageList')
  assert.doesNotMatch(
    src,
    /\{controlQueue\.length > 0 && \(/,
    '不得再把审批/提问卡作为消息列表上方的独立条件块渲染（那正是本次报障的形态）'
  )
})
