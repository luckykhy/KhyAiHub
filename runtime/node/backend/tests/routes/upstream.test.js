'use strict';

describe('routes/upstream', () => {
  let mockService;
  let router;

  beforeEach(() => {
    jest.resetModules();
    mockService = {
      status: jest.fn(async () => ({ ok: true, modelUpstream: { reachable: true } })),
      start: jest.fn(async () => ({ ok: true, target: 'all' })),
      stop: jest.fn(async () => ({ ok: true, target: 'all' })),
      diagnose: jest.fn(async () => ({ ok: true, modelUpstream: { reachable: true } })),
    };
    jest.mock('../../src/services/upstreamService', () => ({ createUpstreamService: () => mockService }));
    router = require('../../src/routes/upstream');
  });

  function route(method, path) {
    return router.stack.find((layer) => layer.route && layer.route.path === path && layer.route.methods[method]);
  }

  function response() {
    return {
      json: jest.fn(),
      status: jest.fn(function () { return this; }),
    };
  }

  it('GET /status returns the shared upstream snapshot', async () => {
    const res = response();
    await route('get', '/status').route.stack[0].handle({}, res, () => {});
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true, modelUpstream: { reachable: true } } });
  });

  it('POST /start defaults to all and forwards the target', async () => {
    const res = response();
    await route('post', '/start').route.stack[0].handle({ body: { target: 'phone' } }, res, () => {});
    expect(mockService.start).toHaveBeenCalledWith('phone');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true, target: 'all' } });
  });

  it('POST /stop forwards the target', async () => {
    const res = response();
    await route('post', '/stop').route.stack[0].handle({ body: { target: 'local' } }, res, () => {});
    expect(mockService.stop).toHaveBeenCalledWith('local');
  });

  it('POST /diagnose returns the diagnostic snapshot', async () => {
    const res = response();
    await route('post', '/diagnose').route.stack[0].handle({}, res, () => {});
    expect(mockService.diagnose).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { ok: true, modelUpstream: { reachable: true } } });
  });

  it('invalid target maps to HTTP 400', async () => {
    mockService.start.mockRejectedValueOnce(new Error('未知上游目标：bogus'));
    const res = response();
    await route('post', '/start').route.stack[0].handle({ body: { target: 'bogus' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: '未知上游目标：bogus' });
  });
});
