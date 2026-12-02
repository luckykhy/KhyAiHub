'use strict';

// turnPhaseBroadcast.test.cjs — 回合阶段广播的跨端契约（[DESIGN-ARCH-225] S1）。
//
// 钉住四件事：
//   (a) 词汇表：桌面端显示的 phase/label 必须来自后端单一真源 turnPhaseTracker，
//       且它的 16 态词表是冻结的、label 是中文、_LOOP_STATE_MAP 的值都落在词表内；
//   (b) 去重契约：snapshot() 无变化时返回同一引用 —— host 的 emitTurn 靠这个
//       才敢「只在这一层去重」，渲染层因此不会每收一个工具事件就重绘一次；
//   (c) reducer：setTurnPhase 整包替换、clearTurnPhase 置空、clearMessages /
//       setMessages 复位（否则换会话后上一轮的阶段还挂在屏幕上）；
//   (d) 四层接线：host 发 ai.turn 且传 onPhase；main 映射 ai.turn→ai:turn 并
//       放进中继条件；preload 监听 ai:turn；App.tsx 派发 setTurnPhase；
//       三处 UI 读 turnPhase 且不再写死旧文案。
//
// 风格照 toolExecutionTurn.test.cjs：用仓里的 typescript 转译求值 reducer，
// 接线用源码级断言（本仓无 jsdom，也不为此新增依赖）。
// runner 纪律：node:test；绝不用裸 describe/test/expect（会被 node --test 扫走）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const projectRoot = join(__dirname, '..');
// 后端单一真源：与 host 的 loadTurnPhaseTracker() 同一份文件。它在仓库里是
// 固定位置，找不到就应该是失败而不是静默跳过 —— 静默跳过会让契约空转。
// projectRoot 是 apps/khyos-desktop，上两级才是仓库根。
const trackerPath = join(
  projectRoot, '..', '..', 'runtime', 'node', 'backend', 'src', 'services', 'domain', 'state', 'stateMachine', 'turnPhaseTracker.js'
);
const slicePath = join(projectRoot, 'src', 'renderer', 'state', 'messageSlice.ts');
const hostPath = join(projectRoot, 'src', 'host', 'index.ts');
const hostCollaborationPath = join(projectRoot, 'src', 'host', 'collaboration.ts');
const mainPath = join(projectRoot, 'src', 'main', 'index.ts');
const preloadPath = join(projectRoot, 'src', 'preload', 'index.ts');
const appPath = join(projectRoot, 'src', 'renderer', 'App.tsx');
const bubblePath = join(projectRoot, 'src', 'renderer', 'components', 'message', 'MessageBubble.tsx');
const panelPath = join(projectRoot, 'src', 'renderer', 'components', 'message', 'ToolExecutionPanel.tsx');
const composerPath = join(projectRoot, 'src', 'renderer', 'components', 'composer', 'Composer.tsx');

function read(p) {
  // 去掉 BOM：部分源文件带 UTF-8 BOM，转译后会成为正文字符
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

// 只留代码、去掉注释：断言里有「旧实现不得残留」，而旧实现的说明文字仍留在
// 注释里（那是刻意保留的设计沿革），对注释断言会误报。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

// 用仓里现成的 TypeScript 做正规转译求值 —— 不要用正则剥类型注解，那是猜。
function loadCjs(src) {
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

// ── 被测模块 ─────────────────────────────────────────────────────────
const tracker = require(trackerPath);
const slice = loadCjs(read(slicePath));
const reducer = slice.default;
const { setTurnPhase, clearTurnPhase, clearMessages, setMessages } = slice;

const hostSrc = stripComments(read(hostPath));
const hostCollaborationSrc = stripComments(read(hostCollaborationPath));
const mainSrc = stripComments(read(mainPath));
const preloadSrc = stripComments(read(preloadPath));
const appSrc = stripComments(read(appPath));
const bubbleSrc = stripComments(read(bubblePath));
const panelSrc = stripComments(read(panelPath));
const composerSrc = stripComments(read(composerPath));

const initial = () => reducer(undefined, { type: '@@INIT' });
const phase = (over = {}) => ({
  phase: 'tool_executing',
  label: '执行工具',
  iteration: 2,
  maxIterations: 8,
  toolCalls: 3,
  toolResults: 2,
  ...over,
});

// ── A. 词汇表：桌面端不给用户看 snake_case，词表由后端冻结 ─────────────

test('TURN_PHASES 是冻结的 16 态词表，label 全是中文', () => {
  const entries = Object.entries(tracker.TURN_PHASES);
  assert.strictEqual(entries.length, 16, '词表大小变了：桌面端文案对拍要跟着复核');
  assert.strictEqual(Object.isFrozen(tracker.TURN_PHASES), true, '词表必须冻结，运行时不得增删');

  for (const [key, v] of entries) {
    assert.strictEqual(typeof v.code, 'string');
    assert.strictEqual(typeof v.label, 'string');
    assert.match(v.code, /^[a-z][a-z0-9_]*$/, `code 必须是 snake_case：${key}`);
    // label 面向用户，绝不给用户看 snake_case（turnPhaseTracker.js:28 的设计原则）。
    // 判据：至少含一个 CJK 字符。
    assert.match(v.label, /[一-鿿]/, `label 必须是中文：${key} → ${v.label}`);
  }
});

test('_LOOP_STATE_MAP 的每个值都落在 TURN_PHASES 内（FSM 态不会映射到不存在的阶段）', () => {
  const { _LOOP_STATE_MAP } = tracker._internals;
  const codes = new Set(Object.values(tracker.TURN_PHASES).map((v) => v.code));
  for (const [state, code] of Object.entries(_LOOP_STATE_MAP)) {
    assert.ok(codes.has(code), `FSM 态 ${state} 映射到词表里不存在的阶段 ${code}`);
  }
});

test('ai.turn 广播字段是 snapshot() 的子集（多一个字段就是协议漂移）', () => {
  const t = tracker.createTurnPhaseTracker();
  const snap = t.snapshot();
  const broadcastKeys = ['phase', 'label', 'iteration', 'maxIterations', 'toolCalls', 'toolResults'];
  for (const k of broadcastKeys) {
    assert.ok(k in snap, `snapshot 缺少广播字段 ${k}`);
  }
  // trail/startedAt/updatedAt/loopBacks/retries 是有意不广播的：trail 带 at 时间戳，
  // 广播它等于把内部审计细节送进 IPC；需要时走 TaskMonitor，不走阶段广播。
  assert.ok(!broadcastKeys.includes('trail'));
});

// ── B. 去重契约：emitTurn 只在这一层去重，靠的是引用稳定 ──────────────

test('snapshot() 无变化时返回同一引用，有变化时给新对象', () => {
  const t = tracker.createTurnPhaseTracker();
  const a = t.snapshot();
  const b = t.snapshot();
  assert.strictEqual(a, b, '无变化必须是同一引用，否则 host 每调一次 emitTurn 都会广播');

  t.onLoopEvent({ from: 'init', to: 'send_to_ai', event: 'send', iteration: 1, at: 1000 });
  const c = t.snapshot();
  assert.notStrictEqual(a, c, 'FSM 转移后必须给新对象');
  assert.strictEqual(c.phase, 'reasoning');
  assert.strictEqual(c.label, '推理中');
});

test('reset() 回到 waiting_input，新一轮不会继承上一轮的阶段', () => {
  const t = tracker.createTurnPhaseTracker();
  t.onLoopEvent({ from: 'init', to: 'execute_tools', event: 'go', iteration: 3, at: 1000 });
  assert.strictEqual(t.snapshot().phase, 'tool_executing');

  t.reset();
  const s = t.snapshot();
  assert.strictEqual(s.phase, 'waiting_input');
  assert.strictEqual(s.iteration, 0, 'reset 必须清轮次，否则新一轮显示「第 3 轮」');
  assert.strictEqual(s.toolCalls, 0);
});

// ── C. reducer：整包替换 + 会话级复位 ─────────────────────────────────

test('setTurnPhase 整包替换，clearTurnPhase 置空', () => {
  let s = reducer(initial(), setTurnPhase(phase()));
  assert.deepStrictEqual(s.turnPhase, phase());

  // 半新半旧的阶段比没有阶段更糟：字段必须是整包换，不是 merge。
  s = reducer(s, setTurnPhase(phase({ phase: 'done', label: '已完成', toolCalls: 9 })));
  assert.strictEqual(s.turnPhase.toolCalls, 9, '旧字段不得残留');
  assert.strictEqual(s.turnPhase.label, '已完成');

  s = reducer(s, clearTurnPhase());
  assert.strictEqual(s.turnPhase, null);
});

test('clearMessages / setMessages 复位阶段，换会话不带上一轮的「执行工具」', () => {
  let s = reducer(initial(), setTurnPhase(phase()));
  s = reducer(s, clearMessages());
  assert.strictEqual(s.turnPhase, null, '清空消息必须连阶段一起清');

  s = reducer(initial(), setTurnPhase(phase()));
  s = reducer(s, setMessages({ sessionId: 's2', messages: [] }));
  assert.strictEqual(s.turnPhase, null, '加载别的会话必须复位阶段');
});

// ── D. 四层接线 ───────────────────────────────────────────────────────

test('host：发 ai.turn、把 onPhase 接进 runToolUseLoop、终态收口', () => {
  assert.match(hostSrc, /type:\s*'ai\.turn'/, 'host 必须广播 ai.turn');
  assert.match(hostSrc, /onPhase:\s*\(e: Record<string, unknown>\)/, '必须把循环 FSM 的 onPhase 接进来');
  assert.match(hostSrc, /turn\?\.onLoopEvent\(e\)/, 'onPhase 要喂给 tracker，不是直接转发');
  assert.match(hostSrc, /turn\?\.noteToolStart\(\)/, '工具起飞要计数，否则「已执行 N 个工具」恒 0');
  assert.match(hostSrc, /turn\?\.noteToolResult\(\)/);
  assert.match(hostSrc, /to: controller\.signal\.aborted \? 'interrupted' : 'error_handling'/,
    '中断与错误必须收口到终态，否则界面停在中间阶段');
  // 去重必须在 host 这一层：渲染层不负责判断阶段有没有变。
  assert.match(hostSrc, /if \(!force && snap === lastTurnSnap\) return/, '快照引用去重');
});

test('main：ai.turn 进映射表且进中继条件（漏一个都到不了渲染层）', () => {
  assert.match(mainSrc, /'ai\.turn':\s*'ai:turn'/, '点号→冒号映射缺失');
  assert.match(mainSrc, /m\.type === 'ai\.turn'/, '中继条件缺失：映射表有了也不会被转发');
});

test('preload：onAiTurn 监听 ai:turn 并返回退订函数', () => {
  assert.match(preloadSrc, /onAiTurn:/);
  assert.match(preloadSrc, /ipcRenderer\.on\('ai:turn', listener\)/);
  assert.match(preloadSrc, /removeListener\('ai:turn', listener\)/, '必须可退订，否则热重载后重复订阅');
});

test('App.tsx：派发 setTurnPhase，且缺 onAiTurn 时不影响其它通道', () => {
  assert.match(appSrc, /setTurnPhase\(\{/, 'App 必须把 ai.turn 写进 store');
  assert.match(appSrc, /const offTurn = api\.onAiTurn/, '旧 preload 缺 onAiTurn 时要能降级');
  assert.match(appSrc, /offTurn\(\)/, 'cleanup 必须退订');
});

test('人机协作：宿主传会话级模式、broker、trace context，并广播 canonical 事件', () => {
  assert.match(hostSrc, /buildDesktopCollaboration\(/, '宿主必须构造 collaboration 上下文');
  assert.match(hostSrc, /runWithSessionMode\(/, '权限模式必须包在请求级 AsyncLocalStorage 作用域');
  assert.match(hostSrc, /collaborationTraceContext:/, 'trace context 必须进入 tool loop');
  assert.match(hostSrc, /approvalBroker,/, 'ApprovalBroker 必须进入 tool loop');
  assert.match(hostSrc, /onCollaborationEvent:/, 'canonical 事件回调必须进入 tool loop');
  assert.match(hostSrc, /encodeLegacyResponse\(canonical\)/, '应答回传后端时保留 legacy 兼容镜像');
  assert.match(hostCollaborationSrc, /wireVersion:\s*2 as const/, 'Desktop 必须协商 typed v2 wire');
  assert.match(hostSrc, /codec\.upgradeRequestToV2\(/, 'v2 请求不能被 downgrade 成 v1');
  assert.match(hostSrc, /type:\s*'control_response_ack'/, '宿主必须回报受理状态');
  assert.match(hostSrc, /type:\s*'ai\.collaboration'/, '宿主必须广播 ai.collaboration');
  assert.doesNotMatch(hostSrc, /CONTROL_RESPONSE_TIMEOUT_MS/, '不得再用 5 分钟静默定时器代替回合收尾');
  assert.match(hostSrc, /failAllControls\(msg\.id\)/, 'abort 必须立即收口等待中的控制请求');
});

test('人机协作：main/preload 的 ai.collaboration 广播链路完整', () => {
  assert.match(mainSrc, /'ai\.collaboration':\s*'ai:collaboration'/);
  assert.match(mainSrc, /m\.type === 'ai\.collaboration'/);
  assert.match(preloadSrc, /onAiCollaboration:/);
  assert.match(preloadSrc, /ipcRenderer\.on\('ai:collaboration', listener\)/);
  assert.match(preloadSrc, /removeListener\('ai:collaboration', listener\)/);
});

test('三处 UI 读单一真源，且旧写死文案不得残留', () => {
  for (const [name, src] of [['MessageBubble', bubbleSrc], ['ToolExecutionPanel', panelSrc], ['Composer', composerSrc]]) {
    assert.match(src, /turnPhase/, `${name} 必须读 message.turnPhase`);
  }
  // 写死的旧文案只允许以「兜底默认值」的形态出现（label 为空时），
  // 不允许再作为唯一表达。
  assert.match(bubbleSrc, /\{label \|\| '等待模型响应'\}/, 'WaitingCard 的兜底文案要保留，但不能是唯一表达');
  assert.match(composerSrc, /\{turnPhaseLabel \|\| `等待 \$\{APP_BRAND_NAME\} 网关回复（多通道重试中）`\}/,
    '等待态兜底文案必须引用品牌单一真源 APP_BRAND_NAME（模板串），不得手写字面量');
  assert.match(composerSrc, /import\s*\{\s*APP_BRAND_NAME\s*\}\s*from\s*['"][^'"]*brand['"]/,
    'Composer 必须 import APP_BRAND_NAME，否则模板串里的标识符没有来源');
  assert.match(panelSrc, /running > 0 \? \(turnPhaseLabel \|\| '正在执行'\)/);
  assert.doesNotMatch(bubbleSrc, /<span className="text-foreground">等待模型响应<\/span>/,
    'WaitingCard 不得再写死阶段文案');
});
