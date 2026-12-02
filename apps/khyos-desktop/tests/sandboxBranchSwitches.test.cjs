'use strict';

// sandboxBranchSwitches.test.cjs — 「沙箱与分支：明确开关」交付的回归锁。
//
// 背景（用户原话）：「khyaihub中缺少沙箱，分支这些概念，我希望可以明确开关」。
// 方案见 works/data/khy/feedback/sandbox-branch-switches/switch-design.md（v2）。
// 本文件钉住四个开关面的接线契约（无 jsdom，源码级断言 + 真实 git 数据探针）：
//   B1  gitBranchSwitcherAlwaysVisible —— 干净仓库也渲染分支切换入口
//       （修 g5：GitPanel 原先只在 phase==='ready' 有改动时渲染）；
//   B2  gitPanelFollowWorkspace / KHY_GIT_PANEL_WORKSPACE_CWD —— git 三通道
//       cwd 跟随工作区（修 g6：三处 process.cwd() 不看 settings.desktopWorkspacePath）；
//   S1/S2  aiSandboxMode / aiSandboxVmFallback —— 桌面「命令沙箱」Section，
//       真源 backend/.env（与 CLI /sandbox-toggle 同一文件），**回显只认消费侧
//       toolSandbox.isOsSandboxEnabled()**——规划叶 resolveSandboxState 在
//       win32+auto 一格与消费侧相反（g13），用它回显就是把「未隔离」显示成
//       「✓ 生效」，本测试第 4 条就是钉这个不许回退的契约。
//
// 风格照 uiBrandStringsMain.test.cjs：node:test、源码级断言、注释剥离但保留字节
// 偏移（行号不失真）；git 数据侧用临时仓库实跑，不依赖本机工作区状态。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const os = require('node:os');

const projectRoot = join(__dirname, '..');

function read(p) {
  return readFileSync(join(projectRoot, p), 'utf-8').replace(/^﻿/, '');
}

// 注释剥离但保留字节偏移：用等长空格替换，行号与列号不失真
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

function lineOf(src, needle) {
  const idx = src.indexOf(needle);
  if (idx === -1) return null;
  return src.slice(0, idx).split('\n').length;
}

const gitPanelSrc = stripComments(read(join('src', 'renderer', 'components', 'git', 'GitPanel.tsx')));
const mainSrc = stripComments(read(join('src', 'main', 'index.ts')));
const hostSrc = stripComments(read(join('src', 'host', 'index.ts')));
const preloadSrc = stripComments(read(join('src', 'preload', 'index.ts')));
const settingsStoreSrc = stripComments(read(join('src', 'main', 'settingsStore.ts')));
const generalSrc = stripComments(read(join('src', 'renderer', 'components', 'settings', 'GeneralSettings.tsx')));
const cuaSrc = stripComments(read(join('src', 'renderer', 'components', 'settings', 'BrowserCuaSettings.tsx')));

test('B1: GitPanel 干净仓库（empty 态）也渲染分支切换入口', () => {
  // 分支数据取自 ready 或 empty 两态（classify 的 empty 仍带 data，见 GitPanel.tsx classify）
  assert.match(gitPanelSrc, /state\.phase === 'ready' \|\| state\.phase === 'empty'/, '分支数据必须覆盖 empty 态');
  // 渲染条件读设置键且默认开（读不到 = 开，与 settingsStore.DEFAULTS 同口径）
  assert.match(gitPanelSrc, /gitBranchSwitcherAlwaysVisible !== false/, '渲染门槛必须读 gitBranchSwitcherAlwaysVisible');
  assert.match(gitPanelSrc, /branchSwitcherAlways && branchData\?\.branch/, '开关 + 分支名齐备才渲染');
  // ↑/↓ 计数保持只在 ready 态渲染（不许顺手扩大）
  assert.match(gitPanelSrc, /state\.phase === 'ready' && branchData\.ahead/, '↑↓ 计数仍限 ready 态');
});

test('B1: settingsStore.DEFAULTS 登记 gitBranchSwitcherAlwaysVisible 默认开', () => {
  assert.match(settingsStoreSrc, /gitBranchSwitcherAlwaysVisible: true/, 'DEFAULTS 必须有该键且默认 true');
});

test('B1: 常规设置页有「分支」Section 与两个开关', () => {
  assert.match(generalSrc, /<SettingSection title="分支">/, 'GeneralSettings 必须有分支 Section');
  assert.match(generalSrc, /onChange\('gitBranchSwitcherAlwaysVisible', v\)/, 'B1 走 settings.json 通道');
  assert.match(generalSrc, /gitPanelSet/, 'B2 走 .env 真源 IPC（不落 settings.json）');
});

test('B2: git 三通道 cwd 改取工作区根，且 flagRegistry 登记 env 门', () => {
  const followCount = (mainSrc.match(/gitPanelFollowsWorkspace\(\)\) \? await getWorkspaceRoot\(\) : process\.cwd\(\)/g) || []).length;
  assert.equal(followCount, 3, `三个 git 通道都要走 follow/cwd 分叉，实际 ${followCount} 处`);
  assert.match(mainSrc, /ipcMain\.handle\('gitPanel:state'/, 'gitPanel:state 只读通道必须在位');
  assert.match(mainSrc, /ipcMain\.handle\('gitPanel:set'/, 'gitPanel:set 写通道必须在位');
  const flagSrc = read(join('..', '..', 'runtime', 'node', 'backend', 'src', 'utils', 'flagRegistry', 'index.js'));
  assert.match(flagSrc, /KHY_GIT_PANEL_WORKSPACE_CWD: \{ mode: 'default-on', off: 'CANON', default: true \}/, 'env 门必须登记为 default-on');
  assert.match(flagSrc, /KHY_SANDBOX_TOGGLE: \{ mode: 'default-on', off: 'CANON', default: true \}/, '/sandbox-toggle 命令门必须补登记');
});

test('S1/S2: 命令沙箱 Section 接线（设置页 + IPC + preload + host）', () => {
  assert.match(cuaSrc, /<SettingSection title="命令沙箱">/, '电脑控制页必须有命令沙箱 Section');
  assert.match(cuaSrc, /sandboxModeValue\(sandbox\)/, '下拉当前值取自 host 回显（.env 真源），不是 settings props');
  assert.match(cuaSrc, /KHY_OS_SANDBOX=\{sandbox\.flag\}/, '回显必须带当前 flag 值');
  assert.match(cuaSrc, /生效态：\{sandbox\.effective \? '✓ 生效' : '✗ 未生效'\}/, '生效态二元回显');
  assert.match(cuaSrc, /这不是安全边界/, 'S2 描述必须原样转述 toolSandbox 的诚实边界');
  assert.match(mainSrc, /ipcMain\.handle\('sandbox:state'/, 'sandbox:state 通道必须在位');
  assert.match(mainSrc, /ipcMain\.handle\('sandbox:set'/, 'sandbox:set 通道必须在位');
  assert.match(mainSrc, /type: 'sandboxGate\.set'/, '写完 .env 必须推 host 活进程 env（治 g12）');
  assert.match(preloadSrc, /sandboxGet: \(\) => ipcRenderer\.invoke\('sandbox:state'\)/, 'preload 必须暴露 sandboxGet');
  assert.match(preloadSrc, /sandboxSet:/, 'preload 必须暴露 sandboxSet');
});

test('S1 回显真源：host 只认消费侧 isOsSandboxEnabled，不许回退到规划叶（g13）', () => {
  assert.match(hostSrc, /toolSandbox\.isOsSandboxEnabled\(\)/, 'host 生效态必须调消费侧判定');
  assert.match(hostSrc, /msg\.type === 'sandboxGate\.set'/, 'host 必须处理 sandboxGate.set');
  assert.match(hostSrc, /msg\.type === 'sandboxGate\.get'/, 'host 必须处理 sandboxGate.get');
  const stateFn = hostSrc.slice(hostSrc.indexOf('function sandboxGateState()'));
  assert.doesNotMatch(stateFn.slice(0, stateFn.indexOf('\n}')), /resolveSandboxState/, 'sandboxGateState 绝不许用 resolveSandboxState 判生效');
  // 规划叶只允许出现在「归一 flag」一处
  assert.match(hostSrc, /leaf\.normalizeSandboxFlag\(process\.env\.KHY_OS_SANDBOX\)/, 'flag 归一走规划叶的 normalizeSandboxFlag');
});

test('数据侧：干净仓库的 git status --branch 输出带分支头且零文件条目', () => {
  // B1 的前提是 classify 的 empty 态仍带 data.branch —— 这里用真实 git 坐实：
  // 干净工作树的 --porcelain -z --branch 输出只有 '## <branch>...' 头，无条目。
  const dir = mkdtempSync(join(os.tmpdir(), 'khy-gitpanel-probe-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=probe', '-c', 'user.email=probe@local', 'commit', '-m', 'seed'], { cwd: dir, stdio: 'ignore' });
    const out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--branch'], { cwd: dir, encoding: 'utf-8' });
    const entries = out.split('\0').filter((s) => s && !s.startsWith('## '));
    assert.match(out, /^## main/, '干净树也要有分支头');
    assert.equal(entries.length, 0, '干净树零文件条目 → classify 走 empty 态，分支头仍在 data 里');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('行号锚点：B1/B2 的关键行都落在预期文件（防重构漂移）', () => {
  assert.ok(lineOf(gitPanelSrc, "state.phase === 'ready' || state.phase === 'empty'") !== null, 'GitPanel 分叉条件在位');
  assert.ok(lineOf(mainSrc, 'function gitPanelFollowsWorkspace()') !== null, 'main 的 .env 读取助手在位');
  assert.ok(lineOf(hostSrc, 'function sandboxGateState()') !== null, 'host 的回显函数在位');
});
