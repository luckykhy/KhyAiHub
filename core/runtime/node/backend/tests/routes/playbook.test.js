'use strict';

// playbook route coverage ([DESIGN-ARCH-249] §13): envelope contract on the manual API.

const router = require('../../src/routes/playbook');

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

describe('routes/playbook — envelope contract', () => {
  it('GET /nl-to-api returns OK envelope with the full manual', () => {
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/nl-to-api')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(body.data.count).toBeGreaterThanOrEqual(8);
    expect(body.data.entries[0].calls.length).toBeGreaterThan(0);
  });

  it('GET /nl-to-api/:intent returns matched entries', () => {
    const req = { params: { intent: '看看屏幕上有什么' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/nl-to-api/:intent')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.code).toBe('OK');
    expect(body.data.matches.some((m) => m.intent === 'screen-read')).toBe(true);
  });

  it('GET /nl-to-api/:intent honestly NOT_FOUNDs unmatched intents with known-intent hint', () => {
    const req = { params: { intent: 'zzz-no-such-intent' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/nl-to-api/:intent')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    const body = bodyOf(res);
    expect(body.code).toBe('NOT_FOUND');
    expect(body.hint).toContain('screen-read');
  });

  it('GET /nl-to-api/:intent honestly INVALID_ARGs empty intent', () => {
    const req = { params: { intent: '' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/nl-to-api/:intent')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).code).toBe('INVALID_ARG');
  });

  it('GET /nl-to-api honestly INTERNAL_ERRORs when listing throws', () => {
    jest.resetModules();
    jest.mock('../../src/services/nlApiPlaybook', () => ({ listPlaybook: () => { throw new Error('pb broken'); } }));
    const freshRouter = require('../../src/routes/playbook');
    const layer = freshRouter.stack.find((l) => l.route && l.route.path === '/nl-to-api' && l.route.methods.get);
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    layer.route.stack[0].handle(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
  });

  it('GET /nl-to-api/:intent honestly INTERNAL_ERRORs when matching throws', () => {
    jest.resetModules();
    jest.mock('../../src/services/nlApiPlaybook', () => ({
      listPlaybook: () => [{ intent: 'x' }],
      resolvePlaybook: () => { throw new Error('match broken'); },
    }));
    const freshRouter = require('../../src/routes/playbook');
    const layer = freshRouter.stack.find((l) => l.route && l.route.path === '/nl-to-api/:intent' && l.route.methods.get);
    const req = { params: { intent: '屏幕' }, user: { id: 'u1' } };
    const res = jsonRes();
    layer.route.stack[0].handle(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).message).toContain('match broken');
  });
});
