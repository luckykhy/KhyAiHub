'use strict';

// petWindowContract.test.cjs —— 独立桌宠窗的规格契约（源码文本扫描）。
//
// 这一层不跑 Electron（renderer / main 都没有 DOM 环境），锁的是**规格**：
//   W1  窗口选项：transparent / frame:false / alwaysOnTop / skipTaskbar / focusable:false
//   W2  穿透：默认 setIgnoreMouseEvents(true, { forward: true })，只在命中角色时才关
//   W3  坐标：用 display.workArea（带原点），不许用 workAreaSize（副屏会算错）
//   W4  拖拽不是 -webkit-app-region（它和点击事件互斥），且位移由主进程持有
//   W5  渲染层不自己算窗口位置（位置真源只有主进程一处）
//   W6  构建入口：electron.vite.config.ts 里必须有 pet.html 这个第二输入
//   W7  IPC 对账：桌宠通道在 preload 与主进程两侧都注册过，且没有撞名
//   W8  关主窗语义：index.ts 的「还有几个应用窗口」判断必须排掉桌宠窗
//   W11 可见性：每次落位置都过 ensureVisible；显示器变化不许「先写 position 再 applyPosition」

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { unregisteredChannels, duplicateChannels } = require('./ipcChannelScan.cjs');

const projectRoot = join(__dirname, '..');
const read = (rel) => {
  const abs = join(projectRoot, rel);
  return existsSync(abs) ? readFileSync(abs, 'utf-8') : '';
};

const petWindowSrc = read('src/main/pet/petWindow.ts');
const petPlacementSrc = read('src/main/pet/petPlacement.ts');
const petIpcSrc = read('src/main/pet/petIpc.ts');
const petRootSrc = read('src/renderer/pet/PetRoot.tsx');
const petHtml = read('src/renderer/pet.html');
const viteConfig = read('electron.vite.config.ts');
const mainSrc = read('src/main/index.ts');
const layoutSrc = read('src/renderer/components/layout/AppLayout.tsx');

test('W1 窗口选项：透明无框置顶不进任务栏且不抢焦点', () => {
  assert.ok(petWindowSrc, 'petWindow.ts 必须存在');
  assert.match(petWindowSrc, /\btransparent: true\b/);
  assert.match(petWindowSrc, /\bframe: false\b/);
  assert.match(petWindowSrc, /\balwaysOnTop: true\b/);
  assert.match(petWindowSrc, /\bskipTaskbar: true\b/);
  // 不抢焦点：点桌宠不能把编辑器/终端的焦点带走
  assert.match(petWindowSrc, /\bfocusable: false\b/);
  // 失焦降帧会直接毁掉 60fps
  assert.match(petWindowSrc, /backgroundThrottling: false/);
  // Windows 透明窗不给全透明的 backgroundColor 会留白底
  assert.match(petWindowSrc, /backgroundColor: '#00000000'/);
});

test('W2 穿透：默认开、forward 必须为 true，且由命中判定关掉', () => {
  assert.match(petWindowSrc, /setIgnoreMouseEvents\(true, \{ forward: true \}\)/);
  assert.match(petWindowSrc, /setIgnoreMouseEvents\(!next, \{ forward: true \}\)/);
  // forward 是这套机制的前提：穿透态下还要能收到 mousemove，页面才有机会命中
  assert.doesNotMatch(petWindowSrc, /setIgnoreMouseEvents\(true, \{ forward: false \}\)/);
  assert.match(petRootSrc, /buildAlphaMask/);
  assert.match(petRootSrc, /hitTest\(/);
});

test('W3 坐标用 workArea（带原点），不是 workAreaSize', () => {
  assert.match(petWindowSrc, /getAllDisplays\(\)\.map\(\(display\) => display\.workArea\)/);
  // workAreaSize 没有原点：副屏原点为负时用它算边界会把桌宠拽回主屏。
  // 注释里提到这个词是允许的，被禁的是真的去取它。
  assert.doesNotMatch(petWindowSrc, /\.workAreaSize\b/, '不许取 workAreaSize');
  assert.match(petPlacementSrc, /groundYOf/);
});

test('W4 拖拽靠主进程跟光标，不是 -webkit-app-region', () => {
  assert.doesNotMatch(petRootSrc, /webkit-app-region/);
  assert.doesNotMatch(petHtml, /webkit-app-region/);
  // 拖拽期按光标轮询 setPosition：160px 的小窗里，指针一出界 mousemove 就断了
  assert.match(petWindowSrc, /getCursorScreenPoint\(\)/);
  assert.match(petWindowSrc, /setPosition\(/);
});

test('W5 位置真源只有主进程一处', () => {
  // 渲染层不许自己算窗口坐标（否则「窗在哪」有两个真源）
  assert.doesNotMatch(petRootSrc, /setPosition|screenX|screen\./);
  assert.doesNotMatch(petRootSrc, /localStorage/);
  assert.match(petWindowSrc, /PET_POSITION_SETTING/);
  assert.match(petWindowSrc, /setSetting\(PET_POSITION_SETTING/);
});

test('W6 构建入口：pet.html 是独立第二输入', () => {
  assert.match(viteConfig, /pet: 'src\/renderer\/pet\.html'/);
  assert.match(viteConfig, /index: 'src\/renderer\/index\.html'/);
  assert.ok(petHtml.length > 0, 'pet.html 必须存在');
  // 透明窗里任何一条不透明 background 都会变成白底
  assert.doesNotMatch(petHtml, /background:\s*#(?!00000000)/);
  assert.match(petHtml, /background: transparent/);
});

test('W7 IPC 对账：通道两侧都在，且不撞名', () => {
  const missing = unregisteredChannels(projectRoot);
  assert.deepEqual(missing, [], `preload 用了但主进程没注册：${missing.join(', ')}`);
  const duplicates = duplicateChannels(projectRoot);
  assert.deepEqual(duplicates, [], `ipcMain.handle 撞名：${duplicates.join(', ')}`);
  // 桌宠那 6 个 invoke 通道都在 preload 的 pet 命名空间里
  for (const channel of ['pet:sync', 'pet:set-interactive', 'pet:drag-start', 'pet:drag-end', 'pet:run-random', 'pet:run-cursor']) {
    assert.ok(petIpcSrc.includes(`'${channel}'`), `主进程侧缺 ${channel}`);
  }
});

test('W8 关主窗语义：应用窗口计数必须排掉桌宠', () => {
  assert.match(mainSrc, /function appWindows\(\)/);
  assert.match(mainSrc, /!isPetWindow\(win\)/);
  // 「用户已经没有界面了」的判断不许再直接数 getAllWindows
  assert.doesNotMatch(mainSrc, /if \(BrowserWindow\.getAllWindows\(\)\.length === 0\) releaseAmooSecretary/);
  assert.doesNotMatch(mainSrc, /canRestart: \(\) =>\s*!appQuitting && \(!windowCreatedOnce \|\| BrowserWindow\.getAllWindows\(\)/);
});

test('W9 两种形态不同时出现：卡片只在 window 模式挂载', () => {
  assert.match(layoutSrc, /petMode === 'window'/);
  assert.match(layoutSrc, /<KhyPet \/>/);
});

test('W10 表演通道：托盘点名 → 主进程广播 → 渲染层接单，单向不发 invoke', () => {
  const preloadSrc = read('src/preload/index.ts');
  const traySrc = read('src/main/gatewayTray.ts');
  // 主进程 → 渲染层只有这一个通道，且方向必须是单向广播
  assert.match(petWindowSrc, /export const PET_ACT_CHANNEL = 'pet:act'/);
  assert.match(petWindowSrc, /send\(PET_ACT_CHANNEL/);
  // 渲染层用 on 订阅，不是 invoke：表演没有返回值，走 invoke 会白等一个回包
  assert.match(preloadSrc, /ipcRenderer\.on\('pet:act'/);
  assert.doesNotMatch(preloadSrc, /invoke\('pet:act'/);
  assert.match(petRootSrc, /onAct/);
  // 托盘那一组菜单必须真的接上 perform，否则菜单点了没反应
  assert.match(traySrc, /perform: \(action: 'stretch'/);
  for (const action of ['stretch', 'hop', 'spin', 'dance', 'sit', 'sleep', 'wake']) {
    assert.ok(traySrc.includes(`perform('${action}')`), `托盘缺 ${action}`);
  }
  // 表情层不许自己抢命中：命中判定只看立绘 alpha
  assert.match(read('src/renderer/pet/pet.css'), /\.pet-face\s*\{[^}]*pointer-events: none/);
});

test('W11 可见性：落位置前必须过守卫，显示器变化不许把窗口留在屏外', () => {
  // 守卫本身在纯函数里（有单测），这里锁的是「主进程真的调了它」
  assert.match(petPlacementSrc, /export function ensureVisible\(/);
  assert.match(petPlacementSrc, /export const MIN_VISIBLE_RATIO/);
  assert.match(petWindowSrc, /const guarded = ensureVisible\(next, workAreas\(\), primaryArea\(\)\)/);

  // 踩过的坑：早先 display-change 里先 `position = restorePosition(...)` 再
  // `applyPosition(position)`，而 applyPosition 的比较是「新坐标 == position 就
  // 不 setPosition」—— 于是内存里算成了屏内坐标、窗口却一动不动，桌宠就留在
  // 屏外看不见了，直到下次启动才回来。回收值必须直接交给 applyPosition。
  assert.doesNotMatch(
    petWindowSrc,
    /position = restorePosition\([^;]*;\s*applyPosition\(position\)/,
    '回收位置不能先赋给 position 再 apply：那样窗口不会真的移动',
  );
  assert.match(petWindowSrc, /applyPosition\(target\)|applyPosition\(offscreen/);

  // 显示器事件三种都要订阅，并且先废掉屏列表缓存（否则这一帧还按旧屏算边界）
  for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
    assert.ok(petWindowSrc.includes(`screen.on('${event}'`), `缺少 ${event} 监听`);
    assert.ok(petWindowSrc.includes(`screen.removeListener('${event}'`), `${event} 监听没解绑`);
  }
  assert.match(petWindowSrc, /refreshScreenCache\(\)/);
});
