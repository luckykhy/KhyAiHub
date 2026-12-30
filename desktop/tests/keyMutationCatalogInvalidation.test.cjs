'use strict';

// keyMutationCatalogInvalidation.test.cjs — 「改完 key，模型下拉要跟着变」的接线契约。
//
// 用户报障：桌面端前端显示的后端数据有的不及时。其中最具体的一处——在 Key Manager 里
// 加了 key、删了 key、停用 key，或改了端点之后，聊天页 Composer 的模型下拉**毫无变化**：
// 新 provider 的模型永远不出现，已下架的模型仍可被选中（选中后请求才失败），直到把整个
// 桌面端退出重开。
//
// 根因：catalogOptions 是 useModelCatalog 的**模块级单例**，跨组件重挂也活着。所以
// App.tsx 对 keyManager 路由的整树替换、Composer 的重新挂载，都不能让它重取——
// effect 的守卫 `catalogOptions === null` 恒假。必须在变更成功时显式失效。
//
// 同批还有第二处：采集失败后的错误态被 catalogAttempted 冻住整个运行周期（host 早恢复
// 了，界面仍说「host 进程无响应，请重启应用」），而 refreshModelCatalog 这个逃生舱
// 一直存在且有测试，只是**没有 UI 调用方**。
//
// 本文件钉住修复后的接线（源码级断言；本仓无 jsdom，不为此新增依赖）：
//   (a) KeyManagerPage 的 bump 必须调 invalidateModelCatalog——bump 是三个 tab 的
//       onChange 公共出口，11 个调用点全在成功分支之后，所以改这一处即覆盖全部；
//   (b) Composer 的 ModelSelector 与 EmptyState 的 ModelPromptPicker 都要有重试按钮，
//       且调 refreshModelCatalog；
//   (c) 重试按钮必须受 loading 禁用——否则连点会打出并发采集。
//
// runner 纪律：node:test；绝不用裸 describe/test/expect（会被 node --test 扫走）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const keyManagerPath = join(projectRoot, 'src', 'renderer', 'components', 'keyManager', 'KeyManagerPage.tsx');
const composerPath = join(projectRoot, 'src', 'renderer', 'components', 'composer', 'Composer.tsx');
const emptyStatePath = join(projectRoot, 'src', 'renderer', 'components', 'ui', 'EmptyState.tsx');
const catalogPath = join(projectRoot, 'src', 'renderer', 'utils', 'useModelCatalog.ts');
const pkgPath = join(projectRoot, 'package.json');

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

// ── A. 逃生舱必须真的存在（不是我们新造的概念）─────────────────────

test('前提：invalidateModelCatalog 与 refreshModelCatalog 都是已导出的既有 API', () => {
  const src = stripComments(read(catalogPath));
  assert.match(src, /export function invalidateModelCatalog\(/, '失效 API 必须已存在');
  assert.match(src, /export function refreshModelCatalog\(/, '刷新 API 必须已存在');
  // 逃生舱的语义：force=true 无视缓存重取（这正是重试按钮要的）。
  // 2026-12-14 追加一层：refresh 在发请求前还要让 **host** 失效（invalidateModels），
  // 否则 host 的 90s TTL 会把同一张旧表原样回给你，「重新采集」看着没反应。
  // 两条都在才算通过：force=true 管渲染层缓存，invalidateModels 管 host 侧。
  assert.match(src, /export function refreshModelCatalog\(\): Promise<ModelCatalogState> \{/);
  assert.match(src, /invalidateModels\?\.\('refreshModelCatalog'\)/, '必须先让 host 失效');
  assert.match(src, /fetchModelCatalog\(true\)/, '仍须 force 重取');
});

// ── B. 接线：bump 必须失效目录 ────────────────────────────────────

test('接线：KeyManagerPage 的 bump 必须调 invalidateModelCatalog', () => {
  const src = stripComments(read(keyManagerPath));
  assert.match(src, /import \{[^}]*invalidateModelCatalog[^}]*\} from '\.\.\/\.\.\/utils\/useModelCatalog'/,
    '必须 import 失效 API');
  // bump 是三个 tab 的 onChange 公共出口；抓它的函数体
  const m = src.match(/const bump = \(\) => \{([\s\S]*?)\n {2}\}/);
  assert.ok(m, 'bump 必须是函数声明');
  assert.match(m[1], /invalidateModelCatalog\(\)/, 'bump 必须失效模型目录');
  // 仍要抬 reloadTick——不能为了修模型下拉把密钥表刷新弄坏
  assert.match(m[1], /setReloadTick\(/, 'bump 仍须抬 reloadTick');
});

// ── C. 接线：两个渲染位都要有重试按钮 ────────────────────────────

test('接线：Composer 的 ModelSelector 有重试按钮且调 refreshModelCatalog', () => {
  const src = stripComments(read(composerPath));
  assert.match(src, /import \{[^}]*refreshModelCatalog[^}]*\} from '\.\.\/\.\.\/utils\/useModelCatalog'/,
    'Composer 必须 import 刷新 API');
  // 按钮挂在「没有可选模型」的分支上——那正是采集失败时用户看到的面
  assert.match(src, /onClick=\{\(\) => void refreshModelCatalog\(\)\}/, '必须有按钮调刷新');
});

test('接线：EmptyState 的 ModelPromptPicker 也有重试按钮', () => {
  const src = stripComments(read(emptyStatePath));
  assert.match(src, /import \{[^}]*refreshModelCatalog[^}]*\} from '\.\.\/\.\.\/utils\/useModelCatalog'/,
    'EmptyState 必须 import 刷新 API');
  assert.match(src, /onClick=\{\(\) => void refreshModelCatalog\(\)\}/,
    '首屏选模型面板也要有重试——采集失败时它往往是用户唯一能看到的面');
});

test('接线：两个重试按钮都受 loading 禁用（否则连点打出并发采集）', () => {
  for (const [label, p] of [['Composer', composerPath], ['EmptyState', emptyStatePath]]) {
    const src = stripComments(read(p));
    assert.match(src, /disabled=\{catalog\.loading\}/, `${label} 的重试按钮必须受 loading 禁用`);
  }
});

// ── D. 接线：子组件里 catalog 从哪来 ─────────────────────────────

test('接线：ModelSelector / ModelPromptPicker 就地订阅目录（props 里没有 loading）', () => {
  const c = stripComments(read(composerPath));
  const e = stripComments(read(emptyStatePath));
  // 两个子组件各调一次 useModelCatalog：模块级单例 + useSyncExternalStore，
  // 多一个订阅者不产生第二次采集。
  assert.match(c, /const catalog = useModelCatalog\(\)/, 'ModelSelector 要就地订阅');
  assert.match(e, /const catalog = useModelCatalog\(\)/, 'ModelPromptPicker 要就地订阅');
});

// ── E. 新测试必须进必跑链（桌面端 npm test 是显式清单不是 glob）──

test('纪律：本文件已登记进 package.json 的 test 显式清单', () => {
  // node --test 对缺失路径静默跳过（status 0），漏登记 = 测试根本没跑。
  const pkg = JSON.parse(read(pkgPath));
  assert.ok(pkg.scripts.test.includes('tests/keyMutationCatalogInvalidation.test.cjs'),
    '必须登记进 npm test，否则 node --test 静默跳过');
});
