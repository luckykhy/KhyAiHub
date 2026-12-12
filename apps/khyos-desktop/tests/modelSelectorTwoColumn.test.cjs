'use strict';

// modelSelectorTwoColumn.test.cjs — 模型选择弹层的**两栏形态**结构契约
// （2026-12-10：用户要求对齐 ZCode 选择器的左右两栏）。
//
// 每一条断言都对应一个真实发生过的坑：
//   S1 外层不许再滚动 —— 上一版搜索框与列表同处一个 overflow-y-auto 容器，
//      一滚就把输入框带出可视区（用户报「搜索框超出页面」）。
//   S2 两栏都必须有 min-h-0 —— flex 子项的默认 min-height 是内容高，少了它
//      两列会把弹层顶穿，maxHeight 形同虚设、底部操作条被挤出可视区。
//   S3 搜索框在栏之上、栏在操作条之上 —— 顺序错了就是「输入框跑到列表中间」
//      或「管理模型被模型行挤没」。
//   S4 左右方向键能切提供商 —— 单列版只有上下；两栏不给左右，键盘用户换不了家。
//
// Run: node --test tests/modelSelectorTwoColumn.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const src = readFileSync(
  join(__dirname, '..', 'src/renderer/components/composer/Composer.tsx'),
  'utf-8'
);

// 只截取 ModelSelector 的弹层主体：从弹层容器类名到「管理模型」那行按钮结束，
// 避免误命中文件里其它弹层（Effort / 会话菜单等同样是 popover 风格）。
const widthAt = src.indexOf('w-[560px]')
assert.ok(widthAt > 0, '弹层容器应带 w-[560px]（两栏需要更宽）')
// 从 createPortal 调用处切起：弹层现已 portal 到 body，容器开标签前面还有
// `{open && anchor && createPortal(`，只从 '<div' 切会把它漏掉（S5 要断言它）。
const popupAt = src.lastIndexOf('createPortal', widthAt)
assert.ok(popupAt > 0, '找不到弹层的 createPortal 调用')
const divAt = src.lastIndexOf('<div', widthAt)
assert.ok(divAt > 0, '找不到弹层容器开标签')
const popup = src.slice(popupAt, src.indexOf('管理模型', widthAt) + 400)
const popupDiv = src.slice(divAt, src.indexOf('管理模型', widthAt) + 400)

test('S1 弹层外层不滚动，滚动只发生在两栏内部', () => {
  const openTagEnd = popup.indexOf('>')
  const openTag = popup.slice(0, openTagEnd)
  assert.match(openTag, /overflow-hidden/, '弹层外层必须是 overflow-hidden（列内各自滚动）')
  assert.doesNotMatch(openTag, /overflow-y-auto/, '弹层外层不得再有 overflow-y-auto（会把搜索框滚走）')
  assert.match(openTag, /flex flex-col/, '弹层外层要是纵向 flex：搜索 / 两栏 / 诊断 / 操作条')
  // 搜索框不再需要 sticky：它已不在滚动容器里。
  assert.doesNotMatch(popup, /sticky top-0/, '搜索框不应再靠 sticky 兜底，说明它仍在滚动容器里')
})

test('S2 两栏自滚且带 min-h-0', () => {
  const body = popup.slice(popup.indexOf('flex min-h-0 flex-1'))
  assert.ok(body.length > 0, '主体应是 `flex min-h-0 flex-1` 的两栏容器')
  assert.match(popup, /w-\[216px\] shrink-0 border-r/, '左栏固定宽 + 右边框分隔')
  assert.match(popup, /flex-1 min-w-0 flex flex-col min-h-0/, '右栏自适应且允许收缩')
  const scrolls = [...popup.matchAll(/className="[^"]*min-h-0 overflow-y-auto[^"]*"/g)]
  assert.equal(scrolls.length, 2, `两栏应各有且仅有一个滚动区，实际 ${scrolls.length} 处`)
})

test('S3 结构顺序：搜索 → 两栏 → 诊断 → 操作条', () => {
  const atSearch = popup.indexOf('搜索提供商或模型')
  const atBody = popup.indexOf('flex min-h-0 flex-1')
  const atProviderHeader = popup.indexOf('提供商', atBody)
  const atModelHeader = popup.indexOf('的模型（', atBody)
  const atFooter = popup.indexOf('管理模型')
  assert.ok(atSearch > 0 && atBody > atSearch, '搜索框必须在两栏之上')
  assert.ok(atProviderHeader > atBody, '提供商列头必须在两栏容器内')
  assert.ok(atModelHeader > atProviderHeader, '右栏（模型）应在左栏（提供商）之后')
  assert.ok(atFooter > atBody, '「管理模型」必须在两栏之下（底部操作条）')

  // 提供商与模型两块都必须在两栏容器内闭合，不能再回到「上下两段」的堆叠。
  const bodyBlock = popup.slice(atBody, atFooter)
  assert.match(bodyBlock, /w-\[216px\]/, '左栏在主体块内')
  assert.match(bodyBlock, /的模型（/, '右栏在主体块内')
})

test('S4 左右方向键可切换提供商，上下仍在模型列内移动', () => {
  const at = src.indexOf("e.key === 'ArrowLeft' || e.key === 'ArrowRight'")
  assert.ok(at > 0, '缺少左右键切换提供商')
  const block = src.slice(at, at + 700)
  assert.match(block, /setProviderKey\(next\.key\)/, '左右键必须落到 providerKey，否则只动光标不换家')
  assert.match(src, /e\.key === 'ArrowDown' \|\| e\.key === 'ArrowUp'/, '上下键仍要在模型列内移动')
})

// S5 弹层必须 portal 出 main（2026-12-10 第二轮的真实故障）：
// 上一版把弹层放在 composer 里、用 maxHeight 估算可用高度，结果被
// `<main class="… overflow-auto">` 的上边界裁掉——弹层顶边是一条直线、
// 紧接着就是「提供商」行，搜索框整块不可见。祖先裁剪是 maxHeight 治不了的，
// 只能让弹层不再是 main 的后代：createPortal 到 body + position: fixed。
test('S5 弹层 portal 到 body 且用 fixed 定位（祖先 overflow 裁不到）', () => {
  assert.match(popup, /createPortal\(/, '弹层必须 portal 到 body，否则会被 main 的 overflow-auto 裁掉')
  // portal 的目标写在弹层闭合处（在 popup 切片之外），单独在全文里找。
  assert.ok(src.indexOf('document.body', widthAt) > 0, 'portal 目标应是 document.body')
  const openTag = popupDiv.slice(0, popupDiv.indexOf('>'))
  assert.match(openTag, /className="[^"]*fixed/, '弹层要用 fixed 定位（absolute 仍受祖先裁剪）')
  assert.doesNotMatch(openTag, /absolute bottom-full/, '不应再回到 absolute + bottom-full（会被祖先裁掉）')
  // 向上生长靠 bottom 钉住，高度靠 maxHeight 约束：顶边因此永远不越过视口。
  assert.match(openTag, /bottom: anchor\.bottom/, '定位锚点应是「触发钮上方」的 bottom')
  assert.match(openTag, /maxHeight: anchor\.maxH/, '高度上限必须来自实测锚点，不能写死')
  // portal 之后弹层不再是 ref 的后代：外部点击判定必须同时看 popupRef，
  // 否则点弹层内部任意处都会被当成「点外面」直接关掉。
  // 文件里有多个弹层各自的外部点击逻辑（Effort / 会话菜单…），要的是
  // ModelSelector 那一处：从弹层容器往前找最近的一个。
  const at = src.lastIndexOf("document.addEventListener('mousedown'", widthAt)
  assert.ok(at > 0, '缺少外部点击关闭')
  const handler = src.slice(Math.max(0, at - 700), at)
  assert.match(handler, /popupRef\.current\?\.contains/, '外部点击判定必须包含弹层自身（portal 后已不在 ref 内）')
})
