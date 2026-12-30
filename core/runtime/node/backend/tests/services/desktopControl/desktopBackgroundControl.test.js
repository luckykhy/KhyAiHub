'use strict';

/**
 * desktopBackgroundControl.test.js — 后台不抢鼠标元素级 CUA 验收（DESIGN-ARCH-056 背景 CUA）。
 *
 * 全程零真实系统调用：PowerShell/osascript 命令构建用单测，执行用 execFile 替身，
 * 门面用注入的 backgroundActuator / inputController 替身。验证：
 *   1) 元素保留无障碍定位标识（rid/aid/window），OCR 元素不伪造定位；
 *   2) Windows/macOS 后台命令单源构建，Linux 诚实无后端；
 *   3) clickElement 优先后台、失败回退前台并记录 backgroundAttempt；background:true 拒绝回退；
 *   4) fillForm 元素字段后台写值，失败字段回退前台；
 *   5) batch 顺序执行、cancelBatch/AbortSignal 急停、stopOnError、超限拒绝。
 */

const elementModel = require('../../../src/services/domain/desktop/desktopControl/elementModel.js');
const backgroundActuator = require('../../../src/services/domain/desktop/desktopControl/backgroundActuator.js');
const registry = require('../../../src/services/domain/desktop/desktopControl/backendRegistry.js');
const safetyGate = require('../../../src/services/domain/desktop/desktopControl/safetyGate.js');
const { DesktopController } = require('../../../src/services/desktopControl');
const DesktopControlTool = require('../../../src/tools/DesktopControlTool');

beforeEach(() => {
  safetyGate.resetAll();
  delete process.env.KHY_DESKTOP_CONTROL;
  delete process.env.KHY_DESKTOP_MAX_ACTUATIONS;
});

const LOC_ELEMENT_RAW = {
  role: 'ControlType.Button',
  name: '提交',
  x: 10,
  y: 20,
  w: 80,
  h: 30,
  enabled: true,
  rid: '42.7.1',
  aid: 'submitBtn',
  window: 'Demo Window',
  pid: 4321,
};

function locElement() {
  return elementModel.normalizeAll([LOC_ELEMENT_RAW])[0];
}

function fakeBackground(overrides = {}) {
  return {
    invoke: async () => ({ success: true, action: 'invoke', method: 'uia-invoke', background: true }),
    setValue: async () => ({ success: true, action: 'setvalue', method: 'uia-setvalue', background: true }),
    isSupported: () => true,
    ...overrides,
  };
}

describe('elementModel — 无障碍定位标识保留', () => {
  test('UIA/AX 元素保留 locator/window/background 标志', () => {
    const el = locElement();
    expect(el.locator).toMatchObject({
      rid: '42.7.1',
      aid: 'submitBtn',
      nativeRole: 'ControlType.Button',
      window: 'Demo Window',
      pid: 4321,
    });
    expect(el.background).toBe(true);
    expect(elementModel.hasBackgroundLocator(el)).toBe(true);
  });

  test('OCR/纯坐标元素不伪造定位标识', () => {
    const el = elementModel.normalizeAll([{ role: 'text', name: '登录', x: 1, y: 2, w: 10, h: 10, source: 'ocr' }])[0];
    expect(el.locator).toBeNull();
    expect(el.background).toBe(false);
    expect(elementModel.hasBackgroundLocator(el)).toBe(false);
  });

  test('toMarks 暴露 background 能力提示', () => {
    const marks = elementModel.toMarks([locElement()]);
    expect(marks[0].background).toBe(true);
  });
});

describe('backendRegistry — 后台 invoke 后端单源构建', () => {
  test('Windows invoke 用 win-uia-act.ps1 + argv 定位参数', () => {
    const b = registry.backendsFor('win32', 'invoke')[0];
    expect(b.id).toBe('windows-uia-invoke');
    const built = b.ops.invoke(locElement(), { targetName: 'Demo Window' });
    expect(built.cmd).toBe('powershell');
    expect(built.args.join(' ')).toMatch(/win-uia-act\.ps1/i);
    expect(built.args).toEqual(expect.arrayContaining(['-Action', 'invoke', '-TargetName', 'Demo Window', '-Rid', '42.7.1', '-Aid', 'submitBtn', '-Name', '提交']));
    const set = b.ops.setValue(locElement(), "a'b;$(x)", { targetName: 'Demo Window' });
    expect(set.args).toEqual(expect.arrayContaining(['-Action', 'setvalue', '-Value', "a'b;$(x)"]));
  });

  test('macOS invoke 用 osascript JXA，参数走 argv', () => {
    const b = registry.backendsFor('darwin', 'invoke')[0];
    expect(b.id).toBe('macos-ax-invoke');
    const built = b.ops.invoke(locElement(), {});
    expect(built.cmd).toBe('osascript');
    expect(built.args).toContain('-l');
    expect(built.args).toContain('JavaScript');
    expect(built.args).toEqual(expect.arrayContaining(['invoke', 'Demo Window', 'ControlType.Button', '提交']));
  });

  test('Linux invoke 用 python3 + pyatspi，定位参数走 argv', () => {
    const b = registry.backendsFor('linux', 'invoke')[0];
    expect(b.id).toBe('linux-atspi-invoke');
    const built = b.ops.invoke(locElement(), { targetName: 'Demo Window' });
    expect(built.cmd).toBe('python3');
    expect(built.args[0]).toBe('-c');
    expect(built.args).toEqual(expect.arrayContaining(['invoke', 'Demo Window', 'ControlType.Button', '提交']));
    const set = b.ops.setValue(locElement(), 'hi', { targetName: 'Demo Window' });
    expect(set.args).toEqual(expect.arrayContaining(['setvalue', 'Demo Window', 'hi']));
  });
});

describe('backgroundActuator — 后台动作执行与降级', () => {
  function fakeDeps(backend, payload) {
    const calls = [];
    return {
      calls,
      backend,
      execFile: (cmd, args, _opts, cb) => {
        calls.push({ cmd, args });
        cb(null, typeof payload === 'string' ? payload : JSON.stringify(payload), '');
      },
    };
  }
  const fakeBackend = {
    id: 'fake-invoke',
    ops: {
      invoke: (el, opts) => ({ cmd: 'fake', args: ['invoke', el.name, opts.targetName || ''] }),
      setValue: (el, v) => ({ cmd: 'fake', args: ['set', el.name, v] }),
    },
  };

  test('invoke 成功 → success/background/method', async () => {
    const deps = fakeDeps(fakeBackend, { ok: true, method: 'uia-invoke', name: '提交' });
    const r = await backgroundActuator.invoke(locElement(), { platform: 'win32', targetName: 'Demo Window' }, deps);
    expect(r).toMatchObject({ success: true, background: true, method: 'uia-invoke', backend: 'fake-invoke' });
    expect(deps.calls[0].args).toEqual(['invoke', '提交', 'Demo Window']);
  });

  test('不支持平台 / 无定位 → unsupported 且不调用执行器', async () => {
    let ran = false;
    const deps = { resolveBackend: () => null, execFile: () => { ran = true; } };
    const noBackend = await backgroundActuator.invoke(locElement(), { platform: 'aix' }, deps);
    expect(noBackend).toMatchObject({ success: false, unsupported: true, background: true });
    const noLoc = await backgroundActuator.invoke({ name: 'x', locator: null }, { platform: 'win32' }, deps);
    expect(noLoc).toMatchObject({ success: false, unsupported: true });
    expect(ran).toBe(false);
  });

  test('脚本返回 ok:false → success:false 并带 element-not-found 标记', async () => {
    const deps = fakeDeps(fakeBackend, { ok: false, error: 'element-not-found' });
    const r = await backgroundActuator.invoke(locElement(), { platform: 'win32' }, deps);
    expect(r).toMatchObject({ success: false, background: true, elementNotFound: true });
    expect(r.error).toMatch(/element-not-found/);
  });

  test('setValue 成功 → method/background；非 JSON 输出视为失败', async () => {
    const ok = await backgroundActuator.setValue(locElement(), 'hello', { platform: 'win32' }, fakeDeps(fakeBackend, { ok: true, method: 'uia-setvalue' }));
    expect(ok).toMatchObject({ success: true, background: true, method: 'uia-setvalue', valueLength: 5 });
    const bad = await backgroundActuator.setValue(locElement(), 'hello', { platform: 'win32' }, fakeDeps(fakeBackend, 'not json'));
    expect(bad.success).toBe(false);
  });
});

describe('DesktopController — clickElement 后台优先 + 回退', () => {
  function ctl(opts = {}) {
    const clicked = [];
    const c = new DesktopController({
      sessionId: opts.sessionId || 'bg1',
      backgroundActuator: opts.background || fakeBackground(),
      inputController: {
        click: async (x, y) => {
          clicked.push([x, y]);
          return { success: true, action: 'click' };
        },
      },
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
    });
    return { c, clicked };
  }

  test('元素带定位 → 走后台 invoke，不触达前台注入器，计入一次预算', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const invoked = [];
    const { c, clicked } = ctl({
      background: fakeBackground({ invoke: async (el) => { invoked.push(el.id); return { success: true, method: 'uia-invoke', background: true }; } }),
    });
    const r = await c.clickElement('提交');
    expect(r.success).toBe(true);
    expect(r.background).toBe(true);
    expect(r.method).toBe('uia-invoke');
    expect(invoked).toEqual(['e1']);
    expect(clicked).toEqual([]);
    expect(safetyGate.inspect('bg1').actuations).toBe(1);
  });

  test('后台失败 → 回退前台坐标点击并记录 backgroundAttempt', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const { c, clicked } = ctl({ background: fakeBackground({ invoke: async () => ({ success: false, unsupported: true, error: 'pattern-not-supported' }) }) });
    const r = await c.clickElement('提交');
    expect(r.success).toBe(true);
    expect(r.background).toBe(false);
    expect(r.method).toBe('foreground');
    expect(r.backgroundAttempt.unsupported).toBe(true);
    expect(clicked).toEqual([[50, 35]]);
  });

  test('background:true 失败时拒绝前台回退', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const { c, clicked } = ctl({ background: fakeBackground({ invoke: async () => ({ success: false, error: 'boom' }) }) });
    const r = await c.clickElement('提交', { background: true });
    expect(r.success).toBe(false);
    expect(clicked).toEqual([]);
  });

  test('background:false 直接走前台', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const invoked = [];
    const { c, clicked } = ctl({ background: fakeBackground({ invoke: async () => { invoked.push(1); return { success: true }; } }) });
    const r = await c.clickElement('提交', { background: false });
    expect(r.success).toBe(true);
    expect(r.background).toBe(false);
    expect(invoked).toEqual([]);
    expect(clicked).toEqual([[50, 35]]);
  });

  test('kind=doubleClick 不走后台（只对 click 尝试 invoke）', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const invoked = [];
    const c = new DesktopController({
      sessionId: 'bg2',
      backgroundActuator: fakeBackground({ invoke: async () => { invoked.push(1); return { success: true }; } }),
      inputController: { doubleClick: async () => ({ success: true, action: 'doubleClick' }) },
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
    });
    const r = await c.clickElement('提交', { kind: 'doubleClick' });
    expect(r.success).toBe(true);
    expect(invoked).toEqual([]);
  });
});

describe('DesktopController — setElementValue / fillForm 后台写值', () => {
  test('setElementValue 后台成功并计入预算', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const seen = [];
    const c = new DesktopController({
      sessionId: 'sv1',
      backgroundActuator: fakeBackground({ setValue: async (el, v) => { seen.push([el.id, v]); return { success: true, method: 'uia-setvalue', background: true }; } }),
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
    });
    const r = await c.setElementValue('提交', 'hello');
    expect(r.success).toBe(true);
    expect(r.method).toBe('uia-setvalue');
    expect(seen).toEqual([['e1', 'hello']]);
    expect(safetyGate.inspect('sv1').actuations).toBe(1);
  });

  test('setElementValue 不支持时返回 fallback 提示，不改走前台', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const c = new DesktopController({
      sessionId: 'sv2',
      backgroundActuator: fakeBackground({ setValue: async () => ({ success: false, unsupported: true, error: 'nope' }) }),
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
    });
    const r = await c.setElementValue('提交', 'hello');
    expect(r.success).toBe(false);
    expect(r.fallback).toBe('clickElement+type');
  });

  test('fillForm 元素引用全后台成功 → 不触达前台，返回 background:true', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const input = { click: async () => { throw new Error('should not touch foreground'); } };
    const c = new DesktopController({
      sessionId: 'ff1',
      backgroundActuator: fakeBackground(),
      inputController: input,
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
      detector: { detect: () => ({ platform: 'win32' }) },
    });
    const r = await c.fillForm({ fields: [{ element: '提交', value: 'hello' }] });
    expect(r.success).toBe(true);
    expect(r.background).toBe(true);
    expect(r.filled).toBe(1);
  });

  test('fillForm 后台不支持 → 该字段回退前台 click+type（不回归）', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const captured = [];
    const c = new DesktopController({
      sessionId: 'ff2',
      backgroundActuator: fakeBackground({ setValue: async () => ({ success: false, unsupported: true, error: 'nope' }) }),
      inputController: {
        click: async (x, y) => { captured.push(['click', x, y]); return { success: true }; },
        type: async (t) => { captured.push(['type', t]); return { success: true }; },
        key: async (k) => { captured.push(['key', k]); return { success: true }; },
        hotkey: async (ks) => { captured.push(['hotkey', ...ks]); return { success: true }; },
      },
      uiInspector: { inspect: async () => ({ success: true, elements: [locElement()] }) },
      detector: { detect: () => ({ platform: 'linux' }) },
    });
    const r = await c.fillForm({ fields: [{ element: '提交', value: 'hello' }] });
    expect(r.success).toBe(true);
    expect(captured[0]).toEqual(['click', 50, 35]);
    expect(captured.some((c2) => c2[0] === 'type' && c2[1] === 'hello')).toBe(true);
  });
});

describe('DesktopController — runBatch 批量 + 急停', () => {
  test('顺序执行多步并在成功时返回 steps/results', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const clicked = [];
    const c = new DesktopController({
      sessionId: 'b1',
      inputController: { click: async (x, y) => { clicked.push([x, y]); return { success: true }; } },
    });
    const r = await c.runBatch([
      { action: 'click', x: 1, y: 2 },
      { action: 'click', x: 3, y: 4 },
    ]);
    expect(r.success).toBe(true);
    expect(r.steps).toBe(2);
    expect(clicked).toEqual([[1, 2], [3, 4]]);
  });

  test('cancelBatch 在下一步边界急停', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    let c;
    const clicked = [];
    c = new DesktopController({
      sessionId: 'b2',
      inputController: { click: async (x, y) => { clicked.push([x, y]); c.cancelBatch(); return { success: true }; } },
    });
    const r = await c.runBatch([{ action: 'click', x: 1, y: 1 }, { action: 'click', x: 2, y: 2 }]);
    expect(r.success).toBe(false);
    expect(r.aborted).toBe(true);
    expect(r.stoppedAt).toBe(1);
    expect(clicked).toEqual([[1, 1]]);
  });

  test('AbortSignal 已中止 → 一步都不执行', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const clicked = [];
    const c = new DesktopController({
      sessionId: 'b3',
      inputController: { click: async (x, y) => { clicked.push([x, y]); return { success: true }; } },
    });
    const ac = new AbortController();
    ac.abort();
    const r = await c.runBatch([{ action: 'click', x: 1, y: 1 }], { signal: ac.signal });
    expect(r.aborted).toBe(true);
    expect(r.stoppedAt).toBe(0);
    expect(clicked).toEqual([]);
  });

  test('stopOnError=true 首错即停；false 继续跑完并保留成功', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const c = new DesktopController({ sessionId: 'b4', inputController: { click: async () => ({ success: true }) } });
    const bad = await c.runBatch([{ action: 'unknown_action' }]);
    expect(bad.success).toBe(false);
    expect(bad.failedAt).toBe(0);
    const continued = await c.runBatch([{ action: 'unknown_action' }], { stopOnError: false });
    expect(continued.success).toBe(true);
    expect(continued.results[0].result.success).toBe(false);
  });

  test('超过 50 步 / 空数组 → 明确拒绝', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    const c = new DesktopController({ sessionId: 'b5' });
    expect((await c.runBatch([])).success).toBe(false);
    const many = Array.from({ length: 51 }, () => ({ action: 'key', key: 'enter' }));
    expect((await c.runBatch(many)).error).toMatch(/超过上限/);
  });
});

describe('DesktopControlTool — 新动作暴露与路由', () => {
  test('schema 枚举含 setElementValue / batch；isActuation 标为物理操控', () => {
    const t = new DesktopControlTool();
    const en = t.inputSchema.properties.action.enum;
    expect(en).toEqual(expect.arrayContaining(['setElementValue', 'batch']));
    expect(t.inputSchema.properties.background).toBeTruthy();
    expect(t.prompt()).toMatch(/background/i);
    expect(DesktopControlTool.isActuation('setElementValue')).toBe(true);
    expect(DesktopControlTool.isActuation('batch')).toBe(true);
  });

  test('setElementValue / batch 路由到门面并透传 app/background/signal', async () => {
    const seen = [];
    const controller = {
      setElementValue: async (ref, val, o) => { seen.push(['setElementValue', ref, val, o.app]); return { success: true }; },
      runBatch: async (steps, o) => { seen.push(['batch', steps.length, o.stopOnError, !!o.signal]); return { success: true }; },
      clickElement: async (ref, o) => { seen.push(['clickElement', ref, o.background]); return { success: true }; },
    };
    const t = new DesktopControlTool();
    const ac = new AbortController();
    await t.execute({ action: 'setElementValue', target: 'e1', value: 'x', app: 'Demo' }, { controller });
    await t.execute({ action: 'batch', steps: [{ action: 'click', x: 1, y: 1 }], stopOnError: true }, { controller, signal: ac.signal });
    await t.execute({ action: 'clickElement', target: 'e1', background: true }, { controller });
    expect(seen).toEqual([
      ['setElementValue', 'e1', 'x', 'Demo'],
      ['batch', 1, true, true],
      ['clickElement', 'e1', true],
    ]);
  });
});

describe('safetyGate — 新动作分类与风险', () => {
  test('setElementValue=actuate/high；batch=actuate/critical', () => {
    expect(safetyGate.classifyOp('setElementValue')).toBe('actuate');
    expect(safetyGate.classifyOp('batch')).toBe('actuate');
    expect(safetyGate.riskOf('setElementValue')).toBe('high');
    expect(safetyGate.riskOf('batch')).toBe('critical');
  });
});
