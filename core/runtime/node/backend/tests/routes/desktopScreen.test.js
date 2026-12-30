'use strict';

// desktopScreen route coverage ([DESIGN-ARCH-249]): envelope contract + all endpoints.

const mockInspect = jest.fn();
const mockDesktopIcons = jest.fn();
const mockListWindows = jest.fn();
const mockClick = jest.fn();
const mockType = jest.fn();
const mockRunBatch = jest.fn();
const mockClickElement = jest.fn();

jest.mock('../../src/services/desktopControl', () => ({
  DesktopController: class {
    constructor() {}
    inspect(...args) { return mockInspect(...args); }
    desktopIcons(...args) { return mockDesktopIcons(...args); }
    listWindows(...args) { return mockListWindows(...args); }
    click(...args) { return mockClick(...args); }
    doubleClick(...args) { return mockClick(...args); }
    rightClick(...args) { return mockClick(...args); }
    drag(...args) { return mockClick(...args); }
    scroll(...args) { return mockClick(...args); }
    move(...args) { return mockClick(...args); }
    type(...args) { return mockType(...args); }
    typeKeystrokes(...args) { return mockType(...args); }
    key(...args) { return mockClick(...args); }
    hotkey(...args) { return mockClick(...args); }
    activate(...args) { return mockClick(...args); }
    closeWindow(...args) { return mockClick(...args); }
    minimizeWindow(...args) { return mockClick(...args); }
    setElementValue(...args) { return mockClick(...args); }
    fillForm(...args) { return mockClick(...args); }
    runBatch(...args) { return mockRunBatch(...args); }
    clickElement(...args) { return mockClickElement(...args); }
  },
}));

const router = require('../../src/routes/desktopScreen');

function findRoute(path, method = 'get') {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`route ${method} ${path} not found`);
  return layer.route.stack[0].handle;
}

function jsonRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

// Envelope helpers: success data lands under body.data; failures carry code/message/hint.
function bodyOf(res) {
  return res.json.mock.calls[0][0];
}
function dataOf(res) {
  return bodyOf(res).data || {};
}

describe('routes/desktopScreen — envelope contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInspect.mockReset();
    mockDesktopIcons.mockReset();
    mockListWindows.mockReset();
    mockClick.mockReset();
    mockType.mockReset();
    mockRunBatch.mockReset();
    mockClickElement.mockReset();
    mockClick.mockResolvedValue({ success: true });
    mockType.mockResolvedValue({ success: true });
    mockClickElement.mockResolvedValue({ success: true });
  });

  it('GET /layout returns OK envelope with regions data', async () => {
    mockInspect.mockResolvedValue({
      success: true, platform: 'win32', backend: 'win-uia',
      elements: [{ id: 'e1', role: 'button', name: '提交', bounds: { x: 0, y: 0, w: 80, h: 36 }, clickable: true }],
    });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(typeof body.message).toBe('string');
    expect(dataOf(res).regionsSource).toBe('accessibility');
    expect(dataOf(res).regions[0].label).toBe('提交');
    expect(dataOf(res).elementCount).toBe(1);
  });

  it('GET /layout forwards screen size and maxRegions', async () => {
    mockInspect.mockResolvedValue({ success: true, elements: [] });
    const req = { query: { screenW: '1920', screenH: '1080', maxRegions: '3' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    expect(dataOf(res).regionsSource).toBe('screen_grid');
    expect(dataOf(res).regions).toHaveLength(3);
  });

  it('GET /layout gate-off is GATE_DENIED with fix hint', async () => {
    mockInspect.mockResolvedValue({ success: false, denied: true, reason: 'KHY_DESKTOP_CONTROL=off' });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    const body = bodyOf(res);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(body.code).toBe('GATE_DENIED');
    expect(body.message).toContain('KHY_DESKTOP_CONTROL');
    expect(typeof body.hint).toBe('string');
  });

  it('GET /inspect returns OK envelope with element list', async () => {
    mockInspect.mockResolvedValue({
      success: true, platform: 'win32',
      elements: [{ id: 'e1', role: 'button' }],
      marks: [{ id: 'e1' }], clickable: [{ id: 'e1' }],
      count: 1, clickableCount: 1, source: 'accessibility',
    });
    const req = { query: { clickableOnly: 'true' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/inspect')(req, res, () => {});
    expect(dataOf(res).count).toBe(1);
  });

  it('GET /icons returns OK envelope with desktop icons', async () => {
    mockDesktopIcons.mockResolvedValue({
      success: true, platform: 'win32', desktop: true,
      elements: [{ id: 'e1', name: '回收站' }], marks: [], count: 1, source: 'accessibility',
    });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/icons')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.code).toBe('OK');
    expect(dataOf(res).count).toBe(1);
  });

  it('GET /windows returns OK envelope with raw enumeration', async () => {
    mockListWindows.mockResolvedValue({ success: true, backend: 'powershell-window', stdout: '[{"a":1}]' });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/windows')(req, res, () => {});
    expect(dataOf(res).windows).toBe('[{"a":1}]');
    expect(dataOf(res).backend).toBe('powershell-window');
  });

  it('GET /windows gate-off is GATE_DENIED', async () => {
    mockListWindows.mockResolvedValue({ success: false, denied: true, reason: 'off' });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/windows')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res).code).toBe('GATE_DENIED');
  });

  it('upstream errors map to UPSTREAM_ERROR envelope', async () => {
    mockInspect.mockRejectedValue(new Error('boom'));
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    const body = bodyOf(res);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(body.code).toBe('UPSTREAM_ERROR');
    expect(body.message).toContain('boom');
  });

  it('POST /act dispatches click with coords', async () => {
    const req = { body: { op: 'click', x: 10, y: 20 }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/act', 'post')(req, res, () => {});
    expect(mockClick).toHaveBeenCalledWith(10, 20);
    expect(bodyOf(res).code).toBe('OK');
  });

  it('POST /act dispatches type with text', async () => {
    const req = { body: { op: 'type', text: '你好' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/act', 'post')(req, res, () => {});
    expect(mockType).toHaveBeenCalledWith('你好');
  });

  it('POST /act INVALID_ARG on missing op and unknown op', async () => {
    const res = jsonRes();
    await findRoute('/act', 'post')({ body: {}, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('INVALID_ARG');

    const res2 = jsonRes();
    await findRoute('/act', 'post')({ body: { op: 'nope' }, user: { id: 'u1' } }, res2, () => {});
    expect(bodyOf(res2).code).toBe('INVALID_ARG');
    expect(bodyOf(res2).message).toContain('未知 op');
  });

  it('POST /act gate-off is GATE_DENIED', async () => {
    mockClick.mockResolvedValue({ success: false, denied: true, reason: 'KHY_DESKTOP_CONTROL=off' });
    const req = { body: { op: 'click', x: 1, y: 2 }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/act', 'post')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res).code).toBe('GATE_DENIED');
  });

  it('POST /act upstream error maps to UPSTREAM_ERROR', async () => {
    mockClick.mockRejectedValue(new Error('input gone'));
    const req = { body: { op: 'click', x: 1, y: 2 }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/act', 'post')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res).code).toBe('UPSTREAM_ERROR');
  });

  it('POST /act dispatches the remaining ops', async () => {
    const cases = [
      { op: 'move', x: 1, y: 2 },
      { op: 'doubleClick', x: 3, y: 4 },
      { op: 'rightClick', x: 5, y: 6 },
      { op: 'drag', x: 7, y: 8, x2: 9, y2: 10 },
      { op: 'typeKeystrokes', text: 'abc', delayMs: 10 },
      { op: 'key', key: 'enter' },
      { op: 'hotkey', keys: ['ctrl', 'c'] },
      { op: 'activate', app: 'Firefox' },
      { op: 'closeWindow', app: 'Firefox' },
      { op: 'minimizeWindow', app: 'Firefox' },
      { op: 'setElementValue', target: 'e3', value: 'v' },
      { op: 'fillForm', fields: [{ x: 1, y: 2, value: 'v' }], app: 'Firefox' },
    ];
    for (const body of cases) {
      const res = jsonRes();
      await findRoute('/act', 'post')({ body, user: { id: 'u1' } }, res, () => {});
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it('POST /act dispatches element-reference ops', async () => {
    mockClickElement.mockResolvedValue({ success: true });
    const req = { body: { op: 'clickElement', target: 'e3', app: 'Firefox' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/act', 'post')(req, res, () => {});
    expect(mockClickElement).toHaveBeenCalledWith('e3', { kind: undefined, app: 'Firefox', background: undefined });
    expect(bodyOf(res).code).toBe('OK');
  });

  it('POST /batch runs ordered steps', async () => {
    mockRunBatch.mockResolvedValue({ success: true, executed: 2 });
    const req = { body: { steps: [{ op: 'click' }, { op: 'type' }] }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/batch', 'post')(req, res, () => {});
    expect(mockRunBatch).toHaveBeenCalledWith([{ op: 'click' }, { op: 'type' }], { stopOnError: true, maxSteps: undefined });
    expect(bodyOf(res).code).toBe('OK');
  });

  it('POST /batch INVALID_ARG on empty and TOO_LARGE over cap', async () => {
    const res = jsonRes();
    await findRoute('/batch', 'post')({ body: {}, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('INVALID_ARG');

    const res2 = jsonRes();
    await findRoute('/batch', 'post')({ body: { steps: new Array(51).fill({}) }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(413);
    expect(bodyOf(res2).code).toBe('TOO_LARGE');
  });

  it('POST /batch gate-off is GATE_DENIED and upstream error maps', async () => {
    mockRunBatch.mockResolvedValue({ success: false, denied: true, reason: 'off' });
    const req = { body: { steps: [{ op: 'click' }] }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/batch', 'post')(req, res, () => {});
    expect(bodyOf(res).code).toBe('GATE_DENIED');

    mockRunBatch.mockRejectedValue('batch string failure');
    const res2 = jsonRes();
    await findRoute('/batch', 'post')({ body: { steps: [{ op: 'click' }] }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res2).code).toBe('UPSTREAM_ERROR');
  });

  it('null controller result is GATE_DENIED (never silently passes)', async () => {
    mockInspect.mockResolvedValue(null);
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(403);
    expect(bodyOf(res).code).toBe('GATE_DENIED');
  });

  it('controllerOf falls back to anon when req.user is missing', async () => {
    mockListWindows.mockResolvedValue({ success: true, stdout: 'x' });
    const req = { query: {} };
    const res = jsonRes();
    await findRoute('/windows')(req, res, () => {});
    expect(bodyOf(res).code).toBe('OK');
  });

  it('bare success results fall back to nulls/empties in the envelope data', async () => {
    mockInspect.mockResolvedValue({ success: true });
    const res1 = jsonRes();
    await findRoute('/layout')({ query: {}, user: { id: 'u1' } }, res1, () => {});
    expect(dataOf(res1).platform).toBeNull();
    expect(dataOf(res1).regions).toEqual([]);
    expect(dataOf(res1).elementCount).toBe(0);

    const res2 = jsonRes();
    await findRoute('/inspect')({ query: {}, user: { id: 'u1' } }, res2, () => {});
    expect(dataOf(res2).elements).toEqual([]);
    expect(dataOf(res2).marks).toEqual([]);

    mockDesktopIcons.mockResolvedValue({ success: true });
    const res3 = jsonRes();
    await findRoute('/icons')({ query: {}, user: { id: 'u1' } }, res3, () => {});
    expect(dataOf(res3).elements).toEqual([]);
    expect(dataOf(res3).count).toBe(0);

    mockListWindows.mockResolvedValue({ success: true });
    const res4 = jsonRes();
    await findRoute('/windows')({ query: {}, user: { id: 'u1' } }, res4, () => {});
    expect(dataOf(res4).windows).toBe('');
    expect(dataOf(res4).backend).toBeNull();
  });

  it('upstream string throws map to UPSTREAM_ERROR with the op context', async () => {
    mockInspect.mockRejectedValue('plain string failure');
    const res = jsonRes();
    await findRoute('/layout')({ query: {}, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('上游/执行器失败：layout 失败：plain string failure');
  });

  it('layout ignores non-numeric screen size and maxRegions', async () => {
    mockInspect.mockResolvedValue({ success: true, elements: [] });
    const req = { query: { screenW: 'abc', screenH: '', maxRegions: 'xyz' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/layout')(req, res, () => {});
    expect(dataOf(res).regionsSource).toBe('none');
  });

  it('gate rejection without a reason uses the default guidance', async () => {
    mockInspect.mockResolvedValue({ success: false });
    const res = jsonRes();
    await findRoute('/layout')({ query: {}, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toContain('KHY_DESKTOP_CONTROL 未开启');

    mockListWindows.mockResolvedValue({ success: false });
    const res2 = jsonRes();
    await findRoute('/windows')({ query: {}, user: { id: 'u1' } }, res2, () => {});
    expect(bodyOf(res2).message).toContain('KHY_DESKTOP_CONTROL 未开启');

    mockClick.mockResolvedValue({ success: false });
    const res3 = jsonRes();
    await findRoute('/act', 'post')({ body: { op: 'click', x: 1, y: 2 }, user: { id: 'u1' } }, res3, () => {});
    expect(bodyOf(res3).message).toContain('actuate 被闸门拒绝');

    mockRunBatch.mockResolvedValue({ success: false });
    const res4 = jsonRes();
    await findRoute('/batch', 'post')({ body: { steps: [{ op: 'click' }] }, user: { id: 'u1' } }, res4, () => {});
    expect(bodyOf(res4).message).toContain('actuate 被闸门拒绝');
  });

  it('actuate ops with empty bodies take documented defaults', async () => {
    const cases = [
      { op: 'scroll' },
      { op: 'type' },
      { op: 'key' },
      { op: 'hotkey' },
      { op: 'activate' },
      { op: 'closeWindow' },
      { op: 'minimizeWindow' },
      { op: 'setElementValue', target: 'e3' },
      { op: 'clickElement' },
    ];
    for (const body of cases) {
      const res = jsonRes();
      await findRoute('/act', 'post')({ body, user: { id: 'u1' } }, res, () => {});
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it('actuate upstream string throw maps to UPSTREAM_ERROR with op context', async () => {
    mockClick.mockRejectedValue('click string failure');
    const res = jsonRes();
    await findRoute('/act', 'post')({ body: { op: 'click', x: 1, y: 2 }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('上游/执行器失败：click 失败：click string failure');
  });

  it('act with a null body falls back to empty params (INVALID_ARG on missing op)', async () => {
    const res = jsonRes();
    await findRoute('/act', 'post')({ body: null, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('INVALID_ARG');
  });

  it('batch with a null body falls back to empty steps (INVALID_ARG)', async () => {
    const res = jsonRes();
    await findRoute('/batch', 'post')({ body: null, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('INVALID_ARG');
  });

  it('batch upstream string throw maps to UPSTREAM_ERROR', async () => {
    mockRunBatch.mockRejectedValue('batch string failure');
    const res = jsonRes();
    await findRoute('/batch', 'post')({ body: { steps: [{ op: 'click' }] }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('上游/执行器失败：batch 失败：batch string failure');
  });
});
