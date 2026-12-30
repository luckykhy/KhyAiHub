'use strict';

// crossApp route coverage ([DESIGN-ARCH-249] §10/§12): envelope contract on batch.

jest.mock('../../src/services/crossAppRunner', () => ({
  runCrossApp: jest.fn(),
}));

const { runCrossApp } = require('../../src/services/crossAppRunner');
const router = require('../../src/routes/crossApp');

function findRoute(p, method = 'post') {
  const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
  if (!layer) throw new Error(`route ${method} ${p} not found`);
  return layer.route.stack[0].handle;
}

function jsonRes() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
}

function bodyOf(res) {
  return res.json.mock.calls[0][0];
}

describe('routes/crossApp — envelope contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    runCrossApp.mockReset();
  });

  it('POST /batch returns OK envelope with the summary', async () => {
    runCrossApp.mockResolvedValue({ success: true, total: 2, ok: 2, failed: 0, results: [] });
    const req = { body: { steps: [{ domain: 'filesystem', action: 'read', params: { path: 'D:/x.md' } }] }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/batch')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(body.data.total).toBe(2);
    expect(runCrossApp).toHaveBeenCalledWith(
      [{ domain: 'filesystem', action: 'read', params: { path: 'D:/x.md' } }],
      { stopOnError: false }
    );
  });

  it('POST /batch INVALID_ARG on empty steps and TOO_LARGE over cap', async () => {
    const res = jsonRes();
    await findRoute('/batch')({ body: {}, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).code).toBe('INVALID_ARG');

    const res2 = jsonRes();
    await findRoute('/batch')({ body: { steps: new Array(51).fill({}) }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(413);
    expect(bodyOf(res2).code).toBe('TOO_LARGE');
  });

  it('POST /batch forwards stopOnError and INTERNAL_ERROR on throw', async () => {
    runCrossApp.mockResolvedValue({ success: true, total: 1, ok: 1, failed: 0, results: [] });
    const req = { body: { steps: [{ domain: 'memory', action: 'write' }], stopOnError: true }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/batch')(req, res, () => {});
    expect(runCrossApp).toHaveBeenCalledWith([{ domain: 'memory', action: 'write' }], { stopOnError: true });

    runCrossApp.mockRejectedValue(new Error('runner gone'));
    const res2 = jsonRes();
    await findRoute('/batch')({ body: { steps: [{ domain: 'memory', action: 'write' }] }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res2).code).toBe('INTERNAL_ERROR');
    expect(bodyOf(res2).message).toContain('runner gone');
  });
});
