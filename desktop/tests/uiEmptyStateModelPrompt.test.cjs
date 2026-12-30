'use strict';

// uiEmptyStateModelPrompt.test.cjs — P0-2 空态「模型未选」无引导，首屏不可用
//
// 覆盖三层：
//   ① 纯逻辑（esbuild 转译 useModelCatalog.ts 后单测）：默认选中优先级、
//      选中态模块存储的发布/订阅、chooseModel 的落盘通道；
//   ② 源码契约（与 desktopUiContract 同款扫描）：空态引导块的位置与门槛、
//      主行动按钮的样式、App 的首屏自动选择与 info toast、选中态单一真源；
//   ③ 硬边界：无模型时必须说清「没有可用模型」，不许假装就绪。
//
// 为什么逻辑层可单测、装配层可扫源：三个用户可见状态都由「真实数据 + 真源门槛」
// 决定——选项表（useModelCatalog 模块缓存）、选中态（模块存储）、持久化偏好
// （settings.json），没有任何写死分支。
//
// 关于 jsdom DOM 层：amooPanel.test.cjs 的 jsdom 挂载手法在本 checkout 跑不了
// （khyos-desktop 未安装 jsdom，连既有兄弟测试也一并失败），故不引入同样的
// 硬依赖——本文件只跑本环境可执行的层，不交付无法验证的代码。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

const APP_DIR = path.resolve(__dirname, '..');
const read = (...parts) => {
  const file = path.join(APP_DIR, ...parts);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
};

const emptyStateSrc = read('src', 'renderer', 'components', 'ui', 'EmptyState.tsx');
const appSrc = read('src', 'renderer', 'App.tsx');
const catalogSrc = read('src', 'renderer', 'utils', 'useModelCatalog.ts');
const zhSrc = read('src', 'renderer', 'i18n', 'zh-CN.json');

const OPTIONS = [
  { id: 'openai', label: 'OpenAI', format: 'api' },
  { id: 'openai/gpt-4o', label: 'GPT-4o', format: 'api', group: 'OpenAI', fromUpstream: true },
  { id: 'agnes', label: 'Agnes', format: 'api' },
];

// ── ① 纯逻辑：选中态存储 + 默认选择 ──────────────────────────────────
//
// window.__KHYOS__ 桩必须在 require 之前装好：chooseModel → persistModelSelection
// 经它落盘（settingsStore 桥）。esbuild 把 react 一并打包进 CJS，tmpdir 下的
// 产物可直接 require。

const setSettingCalls = [];
global.window = {
  __KHYOS__: {
    setSetting: (k, v) => {
      setSettingCalls.push([k, v]);
      return Promise.resolve();
    },
  },
};

const bundleModule = (entryRelative) => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khy-emptystate-')), 'bundle.cjs');
  esbuild.buildSync({
    entryPoints: [path.join(APP_DIR, entryRelative)],
    outfile: out,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    jsx: 'automatic',
    absWorkingDir: APP_DIR,
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  });
  return require(out);
};

const catalog = bundleModule('src/renderer/utils/useModelCatalog.ts');

test('useModelCatalog：导出选中态写入口、订阅与默认选择（模块级真源）', () => {
  assert.match(catalogSrc, /export function chooseModel\(id: string\): void \{/, 'chooseModel = 状态 + 落盘统一入口');
  assert.match(catalogSrc, /export function useSelectedModel\(\): string \{/, 'useSelectedModel = 读点订阅');
  assert.match(catalogSrc, /export function pickDefaultModelId\(/, 'pickDefaultModelId = 默认选择纯函数');
});

test('pickDefaultModelId: 设置里已存的偏好仍在表里 → 优先用它', () => {
  assert.equal(catalog.pickDefaultModelId('agnes', OPTIONS), 'agnes');
});

test('pickDefaultModelId: 无有效偏好（空 / 已失效 / null）→ 清单第一项', () => {
  assert.equal(catalog.pickDefaultModelId('', OPTIONS), 'openai');
  assert.equal(catalog.pickDefaultModelId('gone/model', OPTIONS), 'openai');
  assert.equal(catalog.pickDefaultModelId(null, OPTIONS), 'openai');
});

test('pickDefaultModelId: 清单为空 → 空串（调用方不得把空串当合法选中态）', () => {
  assert.equal(catalog.pickDefaultModelId('agnes', []), '');
  assert.equal(catalog.pickDefaultModelId(null, []), '');
});

test('选中态存储：selectModel 发布、订阅同址收到、同值不重复发布', () => {
  const seen = [];
  const off = catalog.subscribeModelSelection(() => seen.push(catalog.getModelSelection()));
  catalog.selectModel('agnes');
  catalog.selectModel('agnes');
  assert.deepEqual(seen, ['agnes'], '同值重复 selectModel 不得二次发布');
  assert.equal(catalog.getModelSelection(), 'agnes');
  off();
  catalog.selectModel('openai');
  assert.deepEqual(seen, ['agnes'], '退订后不再收到通知');
});

test('chooseModel: 状态 + 既有持久化通道（settingsStore 的 selectedModel 键）', () => {
  setSettingCalls.length = 0;
  catalog.chooseModel('openai/gpt-4o');
  assert.equal(catalog.getModelSelection(), 'openai/gpt-4o');
  assert.deepEqual(
    setSettingCalls,
    [['selectedModel', 'openai/gpt-4o']],
    '落盘必须走仓库既有通道（__KHYOS__.setSetting(selectedModel)），不新造通道'
  );
});

// ── ② 源码契约：空态引导、App 自动选择、单一真源 ──────────────────────

// needsModelPrompt 门槛必须「恰好」是两个条件。曾出现追加
// `&& catalog.options.length === 0` 的死代码变体（picker 的选项列表分支随之
// 不可达，首屏瞬时引导静默失效）；`!selectedId\b` 式前缀匹配抓不到它——
// `\b` 不阻止在行尾追加条件。故把整条声明（含换行续写）取出、归一化空白后
// 与唯一合法形态比对：同行追加、删条件、换行续写追加都会转红。
function needsModelPromptDecl(src) {
  const lines = src.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s*const needsModelPrompt\s*=/.test(l))
  if (start < 0) return null
  let stmt = lines[start].trim()
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i].trim()
    const continues = /^(?:&&|\|\||\?\?|[?:+.])/.test(next) || /[&|?:=+.[(]$/.test(stmt)
    if (!continues) break
    stmt += ` ${next}`
  }
  return stmt.replace(/\s+/g, ' ')
}

test('空态：引导门槛挂在真实数据上（未加载中且从未选中，不写死分支）', () => {
  assert.equal(
    needsModelPromptDecl(emptyStateSrc),
    'const needsModelPrompt = !catalog.loading && !selectedId',
    '门槛必须恰好是「未加载中 且 未选中」两个条件：不得追加 catalog.options 条件（picker 选项分支会变死代码），也不得删掉 !catalog.loading（把「还没采回来」说成「没有模型」）'
  );
  assert.match(emptyStateSrc, /const catalog = useModelCatalog\(\)/, '选项表必须来自 useModelCatalog 真源');
  assert.match(emptyStateSrc, /const selectedId = useSelectedModel\(\)/, '选中态必须来自模块存储真源');
});

test('空态：引导文案按有无可用模型二分布局（有 → 一步可选；无 → 复用诚实 key）', () => {
  assert.match(
    emptyStateSrc,
    /catalog\.options\.length > 0 \? '先选一个模型即可开始' : t\('chat\.error\.noAvailableModel'\)/,
    '有选项未选中：一句一步指引 + 可用的 picker；无选项：chat.error.noAvailableModel 如实告知'
  );
});

test('空态：引导块位于输入卡上方', () => {
  const promptIdx = emptyStateSrc.indexOf('{needsModelPrompt && (');
  const composerIdx = emptyStateSrc.indexOf('{composer && (');
  assert.ok(promptIdx > 0, '应能找到引导块');
  assert.ok(composerIdx > 0, '应能找到输入卡');
  assert.ok(promptIdx < composerIdx, '引导块必须渲染在输入卡上方（一步指引先于输入区）');
});

test('空态：无模型文案复用既有 key 且诚实（不假装就绪）', () => {
  assert.match(
    emptyStateSrc,
    /t\('chat\.error\.noAvailableModel'\)/,
    '无可用模型提示必须复用 chat.error.noAvailableModel，如实说「没有可用模型」'
  );
  assert.match(
    emptyStateSrc,
    /t\('chat\.toolbar\.model\.label'\)/,
    '主行动按钮文案必须复用 chat.toolbar.model.label'
  );
});

test('空态：主行动是 primary 按钮，不是普通下拉', () => {
  const btn = emptyStateSrc.match(/bg-primary text-primary-foreground[\s\S]*?chevron-down/);
  assert.ok(btn, '「选择模型」应是 primary 样式的主行动按钮（与工具栏里 h-7 淡色下拉区分）');
});

test('空态：picker 选中经 chooseModel 走既有持久化通道，选项分组与 composer 同源', () => {
  assert.match(emptyStateSrc, /chooseModel\(o\.id\)/, 'picker 选中必须经 chooseModel（状态 + 落盘）');
  assert.match(emptyStateSrc, /groupByProvider\(options\)/, '分组必须与 ModelSelector 同一函数（同源选项表）');
});

test('App：有可用模型但未选中 → 自动选择默认模型，info toast 只提示一次', () => {
  assert.match(
    appSrc,
    /pickDefaultModelId\(persistedIdRef\.current, catalog\.options\)/,
    '选择依据 = 已存偏好优先，否则清单第一项'
  );
  assert.match(appSrc, /chooseModel\(id\)/, '自动选择必须落盘（既有持久化通道）');
  assert.match(
    appSrc,
    /addToast\(\{\s*type: 'info',\s*title: `已自动选择模型/,
    '状态切换用 info toast，title 自洽成句'
  );
  assert.match(appSrc, /if \(autoSelectNotifiedRef\.current\) return/, 'once 守卫先行');
});

test('App：自动选择只补「从未选中」，不抢在持久化恢复前、不改选失效 id', () => {
  assert.match(
    appSrc,
    /if \(!persistedModelLoaded \|\| catalog\.loading \|\| selectedModel \|\| catalog\.options\.length === 0\) return/,
    '必须等持久化恢复落地；selectedModel 非空（含失效 id）时不自动改选'
  );
  assert.match(appSrc, /setPersistedModelLoaded\(true\)/, '恢复完成后才放行自动选择（竞态防护）');
  assert.match(appSrc, /if \(id\) selectModel\(id\)/, '启动恢复只置状态不回写');
});

test('App：选中态单一真源 = useSelectedModel（不再第二份 useState）', () => {
  assert.match(appSrc, /const selectedModel = useSelectedModel\(\)/, 'App 经模块存储读选中态');
  assert.doesNotMatch(
    appSrc,
    /const \[selectedModel, setSelectedModel\] = useState/,
    '不得再持有第二份 selectedModel 状态（会与空态/picker 漂移）'
  );
  assert.doesNotMatch(
    appSrc,
    /persistModelSelection/,
    'App 不再直接调 persistModelSelection——落盘收窄到 chooseModel 一个入口'
  );
});

// ── ③ 硬边界与文案真源 ────────────────────────────────────────────────

test('复用的 i18n key 在 zh-CN.json 里真实存在（防拼写漂移）', () => {
  const zh = JSON.parse(zhSrc.replace(/^\uFEFF/, ''));
  assert.equal(
    zh['chat.error.noAvailableModel'],
    '当前没有可用模型。请开通编程套餐或配置自定义模型。',
    'chat.error.noAvailableModel 必须存在且语义未变'
  );
  assert.equal(zh['chat.toolbar.model.label'], '选择模型', 'chat.toolbar.model.label 必须存在');
});

test('硬边界：无可用模型时如实告知，不写「已就绪」式承诺、不给空面板', () => {
  // 「已就绪」类文案在无模型分支是谎言：会把采集失败/未配置说成可以开聊
  assert.doesNotMatch(
    emptyStateSrc,
    /已就绪|可以开始对话|可以直接开始/,
    '无可用模型分支不得出现「已就绪」式承诺文案'
  );
  assert.match(
    emptyStateSrc,
    /\{error \|\| t\('chat\.error\.noAvailableModel'\)\}/,
    'picker 空目录分支必须给出原因（采集错误）或事实本身，不许渲染空面板让用户以为没点对'
  );
});
