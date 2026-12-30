'use strict';

// uiComposerTransition.test.cjs — P2-11 发送后输入框硬跳变契约（2026-11-23）
//
// 问题：App.tsx 以 messageCount === 0 决定是否把卡片版 Composer（variant="card"）
// 传给 MessageList；发送后卡片版卸载、底部版（variant="bottom"）挂载，输入框从
// 屏幕中部瞬间落到底部，欢迎语与快捷动作同时消失，是一次硬跳变，且焦点/光标/
// 已输入内容有丢失风险。
//
// 路线裁定（理由同款写在 Composer.tsx 与 App.tsx 的注释里）：两个实例跨不同
// 父容器（卡片在 MessageList 的 ChatEmptyState 内，底部条在 App 的 flex-col
// 底部），保留同一个 React 实例需要改 MessageBubble.tsx / EmptyState.tsx 的
// 挂载点（超出本任务文件归属），故选 **b) 换实例 + 位置过渡**：
//   ① 底部形态挂载时播仓库既有的 animate-slide-up（globals.css 150–200ms
//      入场档，只动 transform/opacity，不引动画库、不加依赖）；
//   ② prefers-reduced-motion 分支：该偏好下不挂动画类、直接切换（globals.css
//      的全局降级另有时长兜底）；
//   ③ 焦点交接：底部形态挂载即聚焦 textarea（发送后焦点不丢、光标不跳）；
//   ④ 内容不丢：发送路径先 dispatch 入 Redux 后清输入框 —— 实例切换/动画
//      吞不掉已发送内容（「发送了但内容没发出去」的防线）。
//
// 既有约定不被破坏：retry 信号仍只由 variant='bottom' 消费（G5）；输入区框内
// 零线条、有且只有一个框（C1 断言在 composerInputFrame.test.cjs，本任务改动
// 不碰边框类名）。
//
// 本契约走源码扫描（与 composerInputFrame / uiSendButtonDisabledState 同款做法）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const read = (...parts) => {
  const file = join(projectRoot, ...parts);
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
};

const appSrc = read('src', 'renderer', 'App.tsx');
const composerSrc = read('src', 'renderer', 'components', 'composer', 'Composer.tsx');
const globalsSrc = read('src', 'renderer', 'theme', 'globals.css');

// ── G1 两个实例的挂载条件（现状文档化：路线 b 的前提）────────────────────

test('G1: App.tsx 仍按 messageCount 切换两个 Composer 挂载点（0=卡片 / >0=底部）', () => {
  assert.match(appSrc, /composer=\{messageCount === 0 \?/, '空态应把卡片版 composer 传给 MessageList');
  assert.match(appSrc, /\{messageCount > 0 && \(/, '有消息时应挂载底部 composer 区');
});

// ── G2 位置过渡：底部形态挂载带仓库既有动画工具类 ────────────────────────

test('G2: 底部形态 outerClass 在非 reduced-motion 时挂 animate-slide-up（位置过渡，非瞬移）', () => {
  assert.match(
    composerSrc,
    /: `relative bg-panel px-4 py-3\$\{reducedMotion \? '' : ' animate-slide-up'\}`/,
    '底部形态应在 reducedMotion 为假时挂 animate-slide-up 入场动画'
  );
});

test('G2: 过渡只用 globals.css 既有工具类（不引动画库、不加依赖）', () => {
  assert.match(globalsSrc, /\.animate-slide-up \{ animation: slideUp [^;]+; \}/, 'animate-slide-up 应由 globals.css 定义（仓库既有工具类）');
  assert.match(globalsSrc, /@keyframes slideUp \{/, 'slideUp 关键帧应由 globals.css 定义');
  for (const [src, label] of [[composerSrc, 'Composer.tsx'], [appSrc, 'App.tsx']]) {
    assert.doesNotMatch(src, /framer-motion|react-spring|@react-spring|from 'gsap'|from "gsap"/, `${label} 不得引入动画库`);
  }
});

test('G2: 卡片形态不挂入场动画（空态首页 ZC-ALIGN-005 E3 形态不变）', () => {
  // 2026-12-14 欢迎页品牌化：卡片圆角从 rounded-xl(12px) 提到 20px，
  // 阴影改为暖色 --color-welcome-card-shadow；其余契约（ring-1 / 无动画）不变。
  const m = composerSrc.match(/'relative bg-card rounded-\[20px\] ring-1 ring-card-border[^']*'/);
  assert.ok(m, '应能找到 card 形态 outerClass');
  assert.doesNotMatch(m[0], /animate-/, '卡片形态不应挂任何动画类');
});

// ── G3 prefers-reduced-motion 分支 ──────────────────────────────────────

test('G3: 存在 prefers-reduced-motion 分支（该设置下直接切换、不挂位移动画）', () => {
  assert.match(
    composerSrc,
    /matchMedia\('\(prefers-reduced-motion: reduce\)'\)/,
    'Composer.tsx 应读取 prefers-reduced-motion 系统偏好'
  );
  assert.match(
    composerSrc,
    /reducedMotion \? '' : ' animate-slide-up'/,
    '动画类必须由 reducedMotion 分支把门：真值时不挂（直接切换）'
  );
});

test('G3: reduced-motion 读取 fail-soft，且跟随系统偏好变更（不必重启）', () => {
  assert.match(
    composerSrc,
    /typeof window !== 'undefined' && typeof window\.matchMedia === 'function'/,
    '无 matchMedia 环境应 fail-soft（默认允许动画），不能抛错'
  );
  assert.match(composerSrc, /addEventListener\('change', sync\)/, '应订阅 MediaQueryList change 事件同步偏好变更');
});

// ── G4 焦点交接：发送后焦点不丢 ──────────────────────────────────────────

test('G4: 底部形态挂载即聚焦 textarea（卡片→底部实例切换的焦点交接）', () => {
  assert.match(
    composerSrc,
    /if \(variant !== 'bottom'\) return\s+textareaRef\.current\?\.focus\(\)/,
    '应有 variant=bottom 守卫的挂载聚焦 —— 发送后焦点有人接管，不掉到 document.body'
  );
});

// ── G5 重试信号唯一消费（既有约定不被破坏）──────────────────────────────

test('G5: 底部 composer 仍是唯一消费重试信号的实例（卡片版不响应）', () => {
  const m = composerSrc.match(/const lastRetrySeqRef = useRef\(0\)[\s\S]*?\}, \[retryRequest, variant\]\)/);
  assert.ok(m, '应能找到 retry 消费 effect（lastRetrySeqRef … [retryRequest, variant]）');
  assert.match(m[0], /if \(!retryRequest \|\| variant !== 'bottom'\) return/, 'retry effect 必须保留 variant 守卫：只有底部形态消费错误卡片重试信号');
});

// ── G6 发送时序：dispatch 先于清空（发送了但内容没发不出去）──────────────

test('G6: 发送路径先 dispatch 入 store 后清输入框（实例切换/动画吞不掉已发送内容）', () => {
  const m = composerSrc.match(/const sendPrompt = [\s\S]*?(?=  \/\/ 错误卡片「重试」消费端)/);
  assert.ok(m, '应能找到 sendPrompt 实现块');
  const body = m[0];
  const dispatchAt = body.indexOf('dispatch(addMessage(userMsg))');
  const clearAt = body.indexOf("setInput('')");
  assert.ok(dispatchAt >= 0, 'sendPrompt 应 dispatch(addMessage(userMsg))');
  assert.ok(clearAt >= 0, 'sendPrompt 应清空输入框（产品语义）');
  assert.ok(dispatchAt < clearAt, 'addMessage 必须先于 setInput(\'\') —— 消息入 Redux 后才清输入框');
});
