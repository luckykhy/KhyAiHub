'use strict';

/**
 * decisionLineHoverRender.test — T-048 项3 决策行悬浮高亮的**端到端渲染**验证。
 *
 * 与 decisionLineExpand.test.js（投影层纯函数）的分工：本文件把整条链接起来
 *   SGR 位移事件 → mouseButtons.createMouseDispatcher(1003 hover) → hitTest →
 *   Viewport 行 Box 的 onMouseOver/onMouseOut → App 侧同构的 hoveredLine state →
 *   Viewport.linePropsAt 第五参 → ink 帧里的 hover 底色。
 * 断言全在**渲染产物**（stdout 帧缓冲的 ANSI）上，不是纯函数返回值。
 *
 * harness 的接线刻意与 App.js 的 lineHoverAt/lineClickAt 同构（行下标由闭包
 * 携带、body 行不可点、onMouseOut 只清自己那一行）—— App 本体 8000 行起不来，
 * 但「接线形状 + dispatcher + Viewport」这三件是本批真正新增/改动的面。
 *
 * 需要 --experimental-vm-modules（ink 是 ESM-only），与 menuHover.test.js 一样自跳过。
 * 跑法：NODE_OPTIONS=--experimental-vm-modules node --test tests/tui/decisionLineHoverRender.test.js
 */

const { Writable } = require('stream');
const { EventEmitter } = require('events');

/* ── jest-or-node:test shim（与 menuHover.test.js 同款） ───────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const nodeTest = require('node:test');
  const assert = require('node:assert');
  _describe = nodeTest.describe;
  _test = nodeTest.test;
  _expect = (actual) => ({
    toBe: (exp) => assert.strictEqual(actual, exp),
    toEqual: (exp) => assert.deepStrictEqual(actual, exp),
    toContain: (sub) => assert.ok(String(actual).includes(sub), `expected to contain: ${sub}`),
    toMatch: (re) => assert.match(String(actual), re),
    toBeTruthy: () => assert.ok(actual),
    toBeFalsy: () => assert.ok(!actual),
    not: {
      toBe: (exp) => assert.notStrictEqual(actual, exp),
      toContain: (sub) => assert.ok(!String(actual).includes(sub), `expected NOT to contain: ${sub}`),
    },
  });
}

const rt = require('../../../../../../terminal/src/cli/tui/inkRuntime');
const mouse = require('../../../../../../terminal/src/cli/tui/mouseButtons');
const Viewport = require('../../../../../../terminal/src/cli/tui/ink-components/Viewport');

// 断言要看帧里的 hover 底色（ink 经 chalk 出 SGR），而 chalk 在**非 TTY** 环境下
// 自动降级为 level 0（一个颜色码都不发）—— 测试进程的 stdout 是管道，故必须显式
// 撑住颜色级别。必须在 loadInk() 之前设（chalk 在 ink 加载时定型）。
if (!process.env.FORCE_COLOR) {
  process.env.FORCE_COLOR = '1';
}

const VM_MODULES = (process.env.NODE_OPTIONS || '').includes('experimental-vm-modules');
const describeOrSkip = VM_MODULES ? _describe : _describe.skip;

if (!VM_MODULES) {
  // eslint-disable-next-line no-console
  console.warn(
    '[decisionLineHoverRender] render suites skipped — needs NODE_OPTIONS=--experimental-vm-modules.'
  );
}

const COLS = 90;
const ROWS = 30;
const BLUE_BG = '\x1b[44m'; // ink 对 backgroundColor:'blue' 的 SGR 码

// 三行转录：0 = 决策行（带锚点）、1 = 普通行、2 = 另一条决策行（带锚点）。
// ⚠ SGR 鼠标坐标是 **1-based**（parser 已减过 1）：`[<32;5;1M` 命中第 0 行，
// `[<32;5;2M` 命中第 1 行。本文件全部序列按这个口径写。
const LINES = ['  ✓ 已批准：PowerShell(process …', '  普通答复行', '  ✗ 已拒绝：rm(-rf /)'];
const FOLDS = [
  { kind: 'decision', key: 'd1', full: 'process …' },
  null,
  { kind: 'decision', key: 'd2', full: '-rf /' },
];
const ROLES = ['decision', 'assistant', 'decision'];

function fakeStdout() {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buffer += chunk.toString();
      cb();
    },
  });
  stream.columns = COLS;
  stream.rows = ROWS;
  stream.isTTY = true;
  stream.getBuffer = () => buffer;
  return stream;
}

function fakeStdin() {
  const stream = new EventEmitter();
  const queue = [];
  stream.isTTY = true;
  stream.setRawMode = () => stream;
  stream.setEncoding = () => stream;
  stream.resume = () => stream;
  stream.pause = () => stream;
  stream.ref = () => {};
  stream.unref = () => {};
  stream.read = () => (queue.length ? queue.shift() : null);
  stream.push = (v) => {
    queue.push(Buffer.from(String(v)));
    stream.emit('readable');
  };
  return stream;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describeOrSkip('T-048 决策行悬浮高亮：dispatcher → hitTest → Viewport props → ink 帧', () => {
  let ink;
  let React;
  let _inkReady = null;

  // 懒加载（node:test 没有 beforeAll；menuHover.test.js 同款手法）：第一条用例
  // 负责把 ESM ink bridge 起来，后续用例复用。
  const ensureInk = () => {
    if (!_inkReady) {
      _inkReady = (async () => {
        rt.registerJsx();
        await rt.loadInk();
        ink = rt.get();
        React = require('react');
      })();
    }
    return _inkReady;
  };

  /**
   * 挂一个「App 侧同构」的 harness：hoveredLine state + lineHoverAt/lineClickAt
   * 闭包（行下标闭包携带，body 行不可点，onMouseOut 只清自己那一行）。
   * @param {{hoverWiring?:boolean}} opts hoverWiring=false 模拟门控关（不挂 handler）。
   */
  const mount = (opts = {}) => {
    const hoverWiring = opts.hoverWiring !== false;
    const seen = { clicks: [] };
    const Comp = () => {
      const h = React.createElement;
      const [hoveredLine, setHoveredLine] = React.useState(null);
      const lineHoverAt = (rowIdx) => {
        if (!hoverWiring) return null;
        const anchor = FOLDS[rowIdx];
        if (!anchor || anchor.kind !== 'decision') return null;
        return {
          onMouseOver: () => setHoveredLine(rowIdx),
          onMouseOut: () => setHoveredLine((cur) => (cur === rowIdx ? null : cur)),
        };
      };
      const lineClickAt = (rowIdx) => {
        if (!hoverWiring) return null;
        const anchor = FOLDS[rowIdx];
        if (!anchor || anchor.kind !== 'decision' || anchor.body) return null;
        return () => {
          seen.clicks.push(rowIdx);
        };
      };
      return h(Viewport, {
        height: 10,
        lines: LINES,
        lineRoles: ROLES,
        lineFolds: FOLDS,
        hoveredLine,
        lineHoverAt,
        lineClickAt,
        showIndicator: false,
      });
    };
    const stdout = fakeStdout();
    const inst = ink.render(React.createElement(Comp), {
      stdout, stdin: fakeStdin(), exitOnCtrlC: false, patchConsole: false,
    });
    rt.setApp(inst);
    rt.setRenderStdout(stdout);
    return { inst, stdout, seen };
  };

  const ctxFor = () => {
    const inst = rt.getInkInstance();
    return { rootNode: inst && inst.rootNode, rows: ROWS, anchorBottom: false };
  };

  _test('ink 运行时可用', async () => {
    await ensureInk();
    _expect(typeof rt.get().render).toBe('function');
  });

  _test('位移事件划过决策行 → 该行在帧里上 hover 底色', async () => {
    await ensureInk();
    const { inst, stdout } = mount();
    try {
      await wait(150);
      _expect(stdout.getBuffer()).not.toContain(BLUE_BG); // 未悬浮前无底色
      const disp = mouse.createMouseDispatcher({ hover: true, motionThrottleMs: 0 });
      const ctx = ctxFor();
      disp.onInput('[<32;5;1M', ctx); // motion → 第 0 行（决策行；SGR 1-based）
      await wait(150);
      _expect(stdout.getBuffer()).toContain(BLUE_BG);
    } finally {
      inst.unmount();
    }
  });

  _test('位移划过普通行 → 不上色；从决策行移出 → 底色消失', async () => {
    await ensureInk();
    const { inst, stdout } = mount();
    try {
      await wait(150);
      const disp = mouse.createMouseDispatcher({ hover: true, motionThrottleMs: 0 });
      const ctx = ctxFor();
      disp.onInput('[<32;5;2M', ctx); // motion → 第 1 行（普通行，无锚点）
      await wait(150);
      _expect(stdout.getBuffer()).not.toContain(BLUE_BG);
      disp.onInput('[<32;5;1M', ctx); // → 第 0 行（决策行）
      await wait(150);
      _expect(stdout.getBuffer()).toContain(BLUE_BG);
      disp.onInput('[<32;5;2M', ctx); // 移出到普通行
      await wait(150);
      // 最后一帧不该再有蓝底（onMouseOut 只清自己那一行，指针已离开）。
      const buf = stdout.getBuffer();
      const tail = buf.slice(buf.lastIndexOf('普通答复行'));
      _expect(tail).not.toContain(BLUE_BG);
    } finally {
      inst.unmount();
    }
  });

  _test('点击决策行 → onClick 命中（collectLayout 收编 + 松手触发）', async () => {
    await ensureInk();
    const { inst, seen } = mount();
    try {
      await wait(150);
      const disp = mouse.createMouseDispatcher({ hover: true, motionThrottleMs: 0 });
      const ctx = ctxFor();
      disp.onInput('[<0;5;1M', ctx); // press 第 0 行（SGR 1-based）
      disp.onInput('[<0;5;1m', ctx); // release 同一行
      await wait(100);
      _expect(seen.clicks).toEqual([0]);
    } finally {
      inst.unmount();
    }
  });

  _test('门控关（不挂 hover 接线）→ 位移事件无 handler 可命中、帧无底色', async () => {
    await ensureInk();
    const { inst, stdout } = mount({ hoverWiring: false });
    try {
      await wait(150);
      const disp = mouse.createMouseDispatcher({ hover: true, motionThrottleMs: 0 });
      const ctx = ctxFor();
      disp.onInput('[<32;5;1M', ctx); // motion → 第 0 行（决策行位置）
      await wait(150);
      _expect(stdout.getBuffer()).not.toContain(BLUE_BG);
    } finally {
      inst.unmount();
    }
  });

  _test('hover:false 的 dispatcher（门控关的另一半）→ 位移被吞、不上色', async () => {
    await ensureInk();
    const { inst, stdout } = mount();
    try {
      await wait(150);
      const disp = mouse.createMouseDispatcher({ hover: false, motionThrottleMs: 0 });
      const ctx = ctxFor();
      disp.onInput('[<32;5;1M', ctx);
      await wait(150);
      _expect(stdout.getBuffer()).not.toContain(BLUE_BG);
    } finally {
      inst.unmount();
    }
  });
});
