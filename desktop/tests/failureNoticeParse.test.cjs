'use strict';

// failureNoticeParse.test.cjs — 无框线失败通知解析（failureNotice.ts）的钉住用例。
//
// 起因（2026-12-10 人报障「错误文案渲染不清晰」）：后端失败文案是为终端排版写的，
// 一行一条、行间只有单个 \n；进桌面端 Markdown 后被软换行拼成一句 154 字长句，
// 且 `- ` 开头的行把其后所有行吞进同一个列表项（22 行 → 3 个块 / 764 字进 1 个 <li>）。
// 这里钉住「承接这条路径」的三个前提：认得出、拆得开、认不出时不许劫持。
//
// 样本取自后端真跑输出：core/runtime/node/backend 的 renderCliFailureEnvelope +
// buildChannelFailureAdvice（复现脚本见
// works/data/khy/feedback/2026-12-10-failure-text-render/repro.cjs）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const noticePath = join(projectRoot, 'src', 'renderer', 'components', 'message', 'failureNotice.ts');

function loadCjs(absPath) {
  const src = readFileSync(absPath, 'utf-8').replace(/^\uFEFF/, '');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

const { parseFailureNotice } = loadCjs(noticePath);

// 现场形态：首选 api 被 strict 钉死，api 打上游 504 超时，kiro/cursor/trae 等 11 个未安装。
const INCIDENT = [
  '⚠ 本次请求未能完成 —— 目标通道不可用',
  '[CHANNEL_UNAVAILABLE]',
  '通道: api [cancelled] — 请求超时 (504): 上游在时限内没有返回结果',
  '→ 运行 `khy gateway status` 查看各通道实测状态',
  '→ 运行 `khy gateway model` 改选可用通道',
  '',
  '真实失败原因:',
  '- api [cancelled]: 请求超时 (504): 上游在时限内没有返回结果。请稍后重试；若持续超时请检查 /proxy 代理配置并运行 khy gateway status 检查通道',
  '▸ 另有 11 个通道未参与本次请求（未安装/未启用或失败冷却中）：kiro, cursor, trae 等 11 个',
  '',
  '⚠ 通道失败原因与下一步:',
  '  → 首选通道 "api" 已被钉选(strict 生效,显式钉选),本轮失败不会自动回退到其它可用通道',
  '',
  '所有 AI 通道均不可用。',
  '',
  '免费方案 (推荐):',
  '  • Kiro IDE — 免费 Claude 4 额度: https://kiro.dev',
  '  • Ollama 本地模型 — 无需网络，运行 /models 安装',
].join('\n');

test('现场形态：首屏四件事各归各位，正文逐行不合并', () => {
  const notice = parseFailureNotice(INCIDENT);
  assert.ok(notice, '应认领');
  assert.equal(notice.head.title, '本次请求未能完成 —— 目标通道不可用');
  assert.equal(notice.head.code, 'CHANNEL_UNAVAILABLE');
  assert.equal(notice.head.channel, 'api');
  assert.equal(notice.head.statusCode, 0, '适配器名后没有 (状态码) 片段');
  assert.equal(notice.head.reason, '请求超时 (504): 上游在时限内没有返回结果');
  assert.deepEqual(notice.head.hints, [
    '运行 `khy gateway status` 查看各通道实测状态',
    '运行 `khy gateway model` 改选可用通道',
  ]);
  assert.equal(notice.lines.length, 9);
  assert.equal(notice.lines[0].kind, 'section');
  assert.equal(notice.lines[0].text, '真实失败原因');
  assert.equal(notice.lines[1].kind, 'bullet');
  assert.equal(notice.lines[2].kind, 'bullet', '▸ 归拢行也是条目，不得粘到上一条');
  assert.equal(notice.lines[3].kind, 'section');
  assert.equal(notice.lines[3].warn, true, '⚠ 段标题要留标记给渲染层上色');
  assert.equal(notice.lines[4].kind, 'arrow');
  assert.equal(notice.lines[6].kind, 'section');
  assert.equal(notice.lines[7].kind, 'bullet', '「• Kiro IDE」是条目，不是正文');
});

test('状态码与路由行：403 进 statusCode，路由原文留给渲染层', () => {
  const notice = parseFailureNotice(
    [
      '⚠ 本次请求未能完成 —— 认证失败',
      '[AUTH_FAILED]',
      '通道: api (403) [auth] — 上游以认证错误拒绝了本次请求',
      '路由: 钉选 strict(GATEWAY_PREFERRED_ADAPTER=api),本轮不回退',
      '→ 运行 `ai config` 更新该通道的 API Key',
    ].join('\n')
  );
  assert.ok(notice);
  assert.equal(notice.head.statusCode, 403);
  assert.equal(notice.head.reason, '上游以认证错误拒绝了本次请求');
  assert.equal(notice.head.routing, '钉选 strict(GATEWAY_PREFERRED_ADAPTER=api),本轮不回退');
  assert.equal(notice.lines.length, 0);
});

test('首行被压平：贴尾的 [NONE] 抓成机器码，标题不夹带它', () => {
  const notice = parseFailureNotice('⚠ 本次请求未能完成 [NONE]\n\n真实失败原因:\n- api [cancelled]: 超时');
  assert.ok(notice);
  assert.equal(notice.head.code, 'NONE');
  assert.equal(notice.head.title, '本次请求未能完成');
  assert.equal(notice.head.channel, '');
  assert.equal(notice.lines.length, 2);
});

test('冷却跳过：一句到底的原因整句进 reason，不切段不猜', () => {
  const notice = parseFailureNotice(
    [
      '⚠ 本次请求未能完成 —— 目标通道在冷却期内，本轮未向上游发出请求',
      '[COOLDOWN_SKIPPED]',
      '通道: api [rate_limit] — 冷却中（约剩 120s），本轮未向上游发出请求；最近一次失败: recent api failure cached',
    ].join('\n')
  );
  assert.ok(notice);
  assert.equal(notice.head.channel, 'api');
  assert.match(notice.head.reason, /^冷却中（约剩 120s）/);
});

test('不劫持：模型自己画 ⚠ 开头的正文 → null', () => {
  assert.equal(parseFailureNotice('⚠ 注意：下面这段代码会删库，先备份。\n\n```bash\nrm -rf /\n```'), null);
  assert.equal(parseFailureNotice('本次请求未能完成，稍后再试。'), null);
  assert.equal(parseFailureNotice(''), null);
  assert.equal(parseFailureNotice('⚠ 本次请求未能完成 —— 但没有任何可解析首屏'), null);
});

test('框线卡片不由本叶子接管（首行不是 ⚠ 标题）', () => {
  const card = ['┌─ 本次请求未能完成 —— 模型不存在   [MODEL_NOT_FOUND]', '│ ✗ api', '└────'].join('\n');
  assert.equal(parseFailureNotice(card), null);
});
