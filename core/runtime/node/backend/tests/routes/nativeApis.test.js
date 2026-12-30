'use strict';

// nativeApis route coverage ([DESIGN-ARCH-249] §5/§12): envelope contract.

const router = require('../../src/routes/nativeApis');

function findRoute(path, method = 'get') {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`route ${method} ${path} not found`);
  return layer.route.stack[0].handle;
}

function jsonRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

function bodyOf(res) {
  return res.json.mock.calls[0][0];
}

describe('routes/nativeApis — envelope contract', () => {
  it('GET / returns OK envelope with priority-sorted table', () => {
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(body.data.count).toBeGreaterThanOrEqual(8);
    expect(body.data.principle).toContain('原生 API 优先');
    expect(body.data.domains[0].priority).toBeLessThanOrEqual(body.data.domains[1].priority);
  });

  it('GET /:domain returns OK envelope with the domain entry', () => {
    const req = { params: { domain: 'os-desktop-ui' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/:domain')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.code).toBe('OK');
    expect(body.data.domain.nativeApi.name).toContain('UIA');
    expect(body.data.domain.screenFallback).not.toBeNull();
  });

  it('GET /:domain honestly NOT_FOUND(404s) unknown domains with known-domain hint', () => {
    const req = { params: { domain: 'no-such-domain' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/:domain')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    const body = bodyOf(res);
    expect(body.code).toBe('NOT_FOUND');
    expect(body.message).toContain('no-such-domain');
    expect(body.hint).toContain('filesystem');
  });

  it('GET / honestly INTERNAL_ERROR(500s) when the registry throws', () => {
    jest.resetModules();
    jest.mock('../../src/services/nativeApiRegistry', () => ({ listNativeApis: () => { throw new Error('registry broken'); } }));
    const freshRouter = require('../../src/routes/nativeApis');
    const layer = freshRouter.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.get);
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    layer.route.stack[0].handle(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
    expect(bodyOf(res).message).toContain('registry broken');
  });

  it('GET /:domain honestly INTERNAL_ERROR(500s) when resolution throws', () => {
    jest.resetModules();
    jest.mock('../../src/services/nativeApiRegistry', () => ({
      listNativeApis: () => [{ domain: 'x', priority: 1 }],
      resolveNativeApi: () => { throw new Error('resolve broken'); },
    }));
    const freshRouter = require('../../src/routes/nativeApis');
    const layer = freshRouter.stack.find((l) => l.route && l.route.path === '/:domain' && l.route.methods.get);
    const req = { params: { domain: 'x' }, user: { id: 'u1' } };
    const res = jsonRes();
    layer.route.stack[0].handle(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
  });
});
