'use strict';

// uiSessionTitle.test.cjs — P1-5 会话标题位契约：标题位不渲染裸 sessionId、
// 动作按钮（模型选择）不在标题位、兜底截断长度上限。
//
// 问题背景：主区域顶部曾显示「选择模型 · 会话 491e96b2」——裸会话 id 当标题，
// 且「选择模型」这个动作混在标题位里，读起来像面包屑。
//
// 两层断言（同 uiAgentModeConfirm.test.cjs 成例）：
//   ① 行为级：AppHeader.tsx 的 resolveSessionHeaderTitle 纯函数 —— 用仓里
//      typescript 正规转译后装载（不剥类型、不起 React、无 jsdom 依赖）。
//   ② 源码级：AppHeader 标题位排布 + App.tsx 接线的契约扫描。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const read = (...parts) => readFileSync(join(projectRoot, ...parts), 'utf-8');

// ── ① 行为级：标题取名纯函数 ────────────────────────────────────────

function loadTitleResolver() {
  const src = read('src', 'renderer', 'components', 'message', 'AppHeader.tsx');
  const block = src.match(/export function resolveSessionHeaderTitle\([\s\S]*?\n\}/);
  assert.ok(block, 'AppHeader.tsx 应导出 resolveSessionHeaderTitle（标题取值纯函数）');
  const js = ts.transpileModule(block[0], {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

const { resolveSessionHeaderTitle } = loadTitleResolver();

test('P1-5: host 会话标题优先（有可读标题直接显示）', () => {
  assert.equal(resolveSessionHeaderTitle('修复登录页报错', '帮我看看登录为什么报错'), '修复登录页报错');
});

test('P1-5: 无会话标题时用首条用户消息兜底；空白标题视同缺失', () => {
  assert.equal(resolveSessionHeaderTitle('', '帮我把 CI 超时改成 30 秒'), '帮我把 CI 超时改成 30 秒');
  assert.equal(resolveSessionHeaderTitle('   ', '第二条路'), '第二条路');
});

test('P1-5: 兜底截断 ≤20 字并加省略号；正好 20 字不截', () => {
  const exact = '一二三四五六七八九十一二三四五六七八九'; // 20 字
  assert.equal(resolveSessionHeaderTitle('', exact), exact);
  const out = resolveSessionHeaderTitle('', `${exact}后面还有很长的补充说明`);
  assert.ok(Array.from(out).length <= 20, `兜底标题应 ≤20 字，实得 ${Array.from(out).length} 字`);
  assert.ok(out.endsWith('…'), '截断的兜底标题应以省略号结尾');
  assert.equal(out, `${exact.slice(0, 19)}…`);
});

test('P1-5: 兜底折叠空白（多行首条消息不在标题里留换行）', () => {
  assert.equal(resolveSessionHeaderTitle('', '第一行\n第二行  继续'), '第一行 第二行 继续');
});

test('P1-5: 标题与首条消息都没有 → 中性文案「未命名会话」', () => {
  assert.equal(resolveSessionHeaderTitle('', ''), '未命名会话');
  assert.equal(resolveSessionHeaderTitle('', '   '), '未命名会话');
});

test('P1-5: 代理对（emoji）截断不产出孤立半个代理对', () => {
  const out = resolveSessionHeaderTitle('', '😀'.repeat(30));
  assert.ok(Array.from(out).length <= 20, `emoji 兜底也应 ≤20 字，实得 ${Array.from(out).length}`);
  assert.ok(out.endsWith('…'), 'emoji 截断后同样应带省略号');
  assert.doesNotMatch(out, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, '不得出现孤立高代理（渲染成乱码方块）');
});

test('P1-5: 函数签名只有两个参数 —— 结构上不可能把裸 sessionId 当标题', () => {
  assert.equal(resolveSessionHeaderTitle.length, 2);
});

// ── ② 源码级：标题位排布 + App.tsx 接线 ─────────────────────────────

const appHeaderSrc = read('src', 'renderer', 'components', 'message', 'AppHeader.tsx');
const appSrc = read('src', 'renderer', 'App.tsx');

/** 标题 span 块（锚点：标题档类名 font-medium text-foreground/80）。 */
const titleSpan = (() => {
  const m = appHeaderSrc.match(/<span className="font-medium text-foreground\/80[\s\S]*?<\/span>/);
  assert.ok(m, 'AppHeader 应存在标题档 span（font-medium text-foreground/80）');
  return m[0];
})();

/** 渲染短 sessionId 的二级信息 span 块（按 <span 切块后找 sessionId.slice 锚点）。 */
const idSpan = (() => {
  const chunk = appHeaderSrc.split(/(?=<span)/).find((c) => c.includes('sessionId.slice'));
  assert.ok(chunk, '应存在渲染短 sessionId 的二级信息 span');
  return chunk.split('</span>')[0];
})();

/** App.tsx 的 <AppHeader …/> 调用块。 */
const appHeaderCall = (() => {
  const m = appSrc.match(/<AppHeader[\s\S]*?\/>/);
  assert.ok(m, 'App.tsx 应渲染 <AppHeader>');
  return m[0];
})();

test('P1-5: 标题位只渲染解析出的标题，不渲染裸 sessionId', () => {
  assert.match(titleSpan, /\{headerTitle\}/, '标题 span 应渲染 headerTitle');
  assert.doesNotMatch(titleSpan, /sessionId/, '标题 span 不得直接引用 sessionId');
  assert.doesNotMatch(appHeaderSrc, /会话 \{sessionId/, '不得再出现「会话 {id}」式裸 id 标题');
  assert.match(
    appHeaderSrc,
    /const headerTitle = resolveSessionHeaderTitle\(sessionTitle, firstUserText\)/,
    '标题须经 resolveSessionHeaderTitle 取值，不得在渲染处另造逻辑',
  );
});

test('P1-5: 原始 sessionId 只出现在二级信息位，且带 title 全量提示', () => {
  assert.match(idSpan, /text-foreground-subtle/, 'id 二级信息应退到 foreground-subtle 读数档');
  assert.match(idSpan, /title=\{`会话 ID：\$\{sessionId\}`\}/, '二级信息须带 title 属性（hover 给全量 id）');
  assert.match(idSpan, /#\{sessionId\.slice\(0, 8\)\}/, '二级信息只显 8 位短 id，不得铺全长');
});

test('P1-5: 模型选择动作不在标题位（归位输入区 Composer 工具栏）', () => {
  assert.doesNotMatch(appHeaderSrc, /modelName/, 'AppHeader 不应再接收 modelName prop');
  assert.doesNotMatch(appHeaderSrc, /选择模型/, '标题位不得出现「选择模型」占位/动作');
  assert.doesNotMatch(titleSpan, /modelLabel/, '标题 span 不得渲染模型 label');
  // 动作仍有去处：App.tsx 继续把模型展示名喂给输入区 Composer（其工具栏带模型选择器）
  assert.match(appSrc, /modelName=\{modelDisplayName\}/, '模型展示名应继续传给输入区 Composer（选择器归位此处）');
});

test('P1-5: App.tsx 接线：AppHeader 收 sessionTitle、不再收 modelName', () => {
  assert.match(appHeaderCall, /sessionTitle=\{sessionTitle\}/, 'AppHeader 应接收 App 层 sessionTitle');
  assert.doesNotMatch(appHeaderCall, /modelName/, 'AppHeader 调用处不得再传 modelName');
});

test('P1-5: 兜底文案与截断上限在源码中钉死', () => {
  assert.match(appHeaderSrc, /未命名会话/, '应有中性兜底文案「未命名会话」');
  assert.match(appHeaderSrc, /FALLBACK_MAX_CHARS = 20/, '兜底截断上限应为 20 字');
});

test('P1-5: 标题位无硬编码色值、不引用本机路径', () => {
  assert.doesNotMatch(appHeaderSrc, /#[0-9a-fA-F]{3,8}\b/, 'AppHeader 不得出现硬编码 hex 色值（语义令牌制）');
  assert.doesNotMatch(titleSpan, /workspacePath|sessionJsonlPath/, '标题位不得引用工作区/JSONL 路径');
});
