'use strict';

// uiAgentModeConfirm.test.cjs — P1-4「权限等级切换无确认、无影响说明」。
// 两层断言：
//   ① 行为级：permissionSlice 的提升判定（AGENT_MODE_RANK /
//      isAgentModeElevation）。走仓里 typescript 正规转译后装载
//      （同 compactNumber.test.cjs），不剥类型、不起 React。
//   ② 源码级：ModeSelector 的确认闸接线 —— 菜单点击与 Shift+Tab 都过
//      requestModeChange、提升才落盘、toast success/warning 分流、弹层
//      用语义令牌无硬编码色值（同 composerInputFrame.test.cjs）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const projectRoot = join(__dirname, '..');
const read = (...parts) => readFileSync(join(projectRoot, ...parts), 'utf-8');

// ── ① 行为级：permissionSlice 的提升判定 ──────────────────────────────

function loadPermissionSlice() {
  const src = read('src', 'renderer', 'state', 'permissionSlice.ts');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

const { AGENT_MODE_RANK, isAgentModeElevation } = loadPermissionSlice();

test('P1-4: AGENT_MODE_RANK 与 ModeSelector 真源四项一一对应', () => {
  const sel = read('src', 'renderer', 'components', 'composer', 'ModeSelector.tsx');
  const block = sel.match(/export const AGENT_MODES[\s\S]*?\n\]/);
  assert.ok(block, 'ModeSelector.tsx 应保留 AGENT_MODES 真源表');
  const ids = [...block[0].matchAll(/id: '([\w-]+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['confirm', 'autoEdit', 'plan', 'fullAccess'], '等级 id 不得另造一套');
  assert.deepEqual(
    Object.keys(AGENT_MODE_RANK).sort(),
    [...ids].sort(),
    'AGENT_MODE_RANK 必须与 AGENT_MODES 一一对应——新增档位忘了排序，这条即红',
  );
});

test('P1-4: 提升（更少逐步确认）判定为 elevation', () => {
  assert.equal(isAgentModeElevation('confirm', 'plan'), true);
  assert.equal(isAgentModeElevation('confirm', 'autoEdit'), true);
  assert.equal(isAgentModeElevation('confirm', 'fullAccess'), true);
  assert.equal(isAgentModeElevation('plan', 'autoEdit'), true);
  assert.equal(isAgentModeElevation('plan', 'fullAccess'), true);
  assert.equal(isAgentModeElevation('autoEdit', 'fullAccess'), true);
});

test('P1-4: 降级与同级不判定为 elevation（不弹确认、直接生效）', () => {
  assert.equal(isAgentModeElevation('fullAccess', 'autoEdit'), false);
  assert.equal(isAgentModeElevation('fullAccess', 'confirm'), false);
  assert.equal(isAgentModeElevation('autoEdit', 'plan'), false);
  assert.equal(isAgentModeElevation('plan', 'confirm'), false);
  assert.equal(isAgentModeElevation('fullAccess', 'fullAccess'), false);
  assert.equal(isAgentModeElevation('confirm', 'confirm'), false);
});

test('P1-4: 未知 id 保守按提升处理（弹确认好过静默放宽）', () => {
  assert.equal(isAgentModeElevation('fullAccess', 'notAMode'), true);
  assert.equal(isAgentModeElevation('notAMode', 'confirm'), true);
});

// ── ② 源码级：ModeSelector 确认闸接线 ────────────────────────────────

const sel = read('src', 'renderer', 'components', 'composer', 'ModeSelector.tsx');

test('P1-4: 提升判定复用 permissionSlice，组件内不另造排序', () => {
  assert.match(sel, /import \{ isAgentModeElevation \} from '\.\.\/\.\.\/state\/permissionSlice'/);
  assert.doesNotMatch(sel, /AGENT_MODE_RANK|rank\s*[:=]/, '排序真源只在 permissionSlice，组件不得复制一份');
});

test('P1-4: 菜单点击与 Shift+Tab 都走 requestModeChange 闸', () => {
  assert.match(sel, /onClick=\{\(\) => \{ setOpen\(false\); requestModeChange\(m\.id\) \}\}/);
  assert.doesNotMatch(sel, /onModeChange\(m\.id\)/, '菜单不得绕过确认闸直接落盘');
  assert.match(sel, /requestModeChange\(AGENT_MODES\[/, 'Shift+Tab 循环也必须走同一道闸');
  assert.match(sel, /if \(pending\) return/, '确认弹层打开时 Shift+Tab 不得再翻档');
});

test('P1-4: onModeChange（落盘入口）只在提交路径出现一次', () => {
  const calls = sel.match(/onModeChange\(/g) || [];
  assert.equal(calls.length, 1, 'onModeChange 只应出现在 commitModeChange 内；props 类型/解构不计数');
});

test('P1-4: 闸内只做判定与挂起，不直接落盘', () => {
  const gate = sel.match(/const requestModeChange = \(next: string\) => \{[\s\S]*?\n  \}/);
  assert.ok(gate, '应能找到 requestModeChange 的实现');
  assert.match(gate[0], /isAgentModeElevation\(mode, next\)/, '提升判定必须经 permissionSlice 真源');
  assert.match(gate[0], /setPending\(next\)/, '提升只能挂起待确认，不得直接提交');
  assert.match(gate[0], /commitModeChange\(next\)/, '非提升直接提交');
  assert.doesNotMatch(gate[0], /onModeChange|setSetting/, '闸内不得直接落盘');
});

test('P1-4: 确认弹层是仓库既有浮层形态 + 语义令牌（无硬编码色值）', () => {
  const overlay = sel.match(/function AgentModeConfirmOverlay[\s\S]*?(?=\r?\ninterface ModeSelectorProps)/);
  assert.ok(overlay, '应存在 AgentModeConfirmOverlay 确认弹层');
  assert.match(overlay[0], /role="dialog"/);
  assert.match(overlay[0], /aria-modal="true"/);
  assert.match(overlay[0], /fixed inset-0 z-50 flex items-center justify-center/);
  assert.match(overlay[0], /bg-popover border border-popover-border rounded-2xl shadow-2xl/);
  assert.match(overlay[0], /bg-warning\/10[\s\S]*?border-warning\/20[\s\S]*?text-warning/);
  assert.doesNotMatch(overlay[0], /#[0-9a-fA-F]{3,8}\b/, '颜色一律走语义令牌，禁止硬编码色值');
});

test('P1-4: 弹层可 Esc / 遮罩 / 按钮取消，确认按钮才提交', () => {
  assert.match(sel, /e\.key === 'Escape'/, 'Esc 应按取消处理');
  assert.match(sel, /onClick=\{onCancel\}/, '点遮罩应按取消处理');
  assert.match(sel, /onConfirm=\{\(\) => commitModeChange\(pending\)\}/, '确认按钮才走提交路径');
});

test('P1-4: 切换结果走 KhyOS toast（success 生效 / warning 取消），不用 console.log', () => {
  assert.match(sel, /dispatch\(addToast\(\{/, '必须经 redux addToast 派发');
  assert.match(sel, /type: 'success'/);
  assert.match(sel, /type: 'warning'/);
  assert.match(sel, /description: AGENT_MODE_IMPACT\[next\]/, '生效 toast 带这一档的影响说明');
  assert.match(sel, /已切换到「/, 'success title 自洽成句');
  assert.match(sel, /已取消切换到「/, 'warning title 自洽成句');
  assert.doesNotMatch(sel, /console\.log/, '禁止用 console.log 充当验收证据');
});

test('P1-4: 四档都有真实后果文案，fullAccess 说清自动化边界与仍确认的红线', () => {
  const impact = sel.match(/const AGENT_MODE_IMPACT[\s\S]*?\n\}/);
  assert.ok(impact, 'ModeSelector 应保留 AGENT_MODE_IMPACT 文案真源');
  for (const id of ['confirm', 'plan', 'autoEdit', 'fullAccess']) {
    assert.match(impact[0], new RegExp(`${id}: '`), `${id} 档必须有一句话影响说明`);
  }
  assert.match(impact[0], /任务内仓库修改与常见命令高自动化/, 'fullAccess 必须说清任务内高自动化边界');
  assert.match(impact[0], /删除、越界、安装、外发、提交、推送仍确认/, 'fullAccess 必须列出仍确认的红线');
  assert.match(impact[0], /直接写入磁盘/, 'autoEdit 必须说清文件将直接写入磁盘');
  assert.match(sel, /\{AGENT_MODE_IMPACT\[target\]\}/, '弹层正文必须展示目标档的影响文案');
});
