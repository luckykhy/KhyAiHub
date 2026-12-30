'use strict';

// information route coverage ([DESIGN-ARCH-249] §6/§8/§12): envelope contract on
// time / document CRUD / memory CRUD.

const fs = require('fs');

const mockReadMemoryFacade = jest.fn();
const mockWriteMemoryFacade = jest.fn();
const mockDeleteMemoryFacade = jest.fn();

jest.mock('../../src/services/memoryBridge', () => ({
  readMemoryFacade: (...args) => mockReadMemoryFacade(...args),
  writeMemoryFacade: (...args) => mockWriteMemoryFacade(...args),
  deleteMemoryFacade: (...args) => mockDeleteMemoryFacade(...args),
}));

const router = require('../../src/routes/information');

function findRoute(p, method = 'get') {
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
function dataOf(res) {
  return bodyOf(res).data || {};
}

const DOC =
  'D:/Portable/1-code/Khyaihub/docs/03_DESIGN_设计/DESIGN-ARCH/[DESIGN-ARCH-249] 万物皆API-电脑屏幕结构化API.md';

describe('routes/information — envelope contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockReadMemoryFacade.mockReset();
    mockWriteMemoryFacade.mockReset();
    mockDeleteMemoryFacade.mockReset();
  });

  it('GET /time returns OK envelope', () => {
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/time')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.success).toBe(true);
    expect(body.code).toBe('OK');
    expect(typeof dataOf(res).now).toBe('string');
    expect(typeof dataOf(res).timezone).toBe('string');
  });

  it('GET /document returns OK envelope with structure', () => {
    const req = { query: { path: DOC }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(bodyOf(res).code).toBe('OK');
    expect(dataOf(res).title).toContain('万物皆 API');
    expect(dataOf(res).headingCount).toBeGreaterThan(0);
  });

  it('GET /document?content=true includes content', () => {
    const req = { query: { path: DOC, content: 'true' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(typeof dataOf(res).content).toBe('string');
  });

  it('GET /document without path is INVALID_ARG(400)', () => {
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).code).toBe('INVALID_ARG');
  });

  it('GET /document missing file is NOT_FOUND(404)', () => {
    const req = { query: { path: 'D:/no/such/file.md' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res).code).toBe('NOT_FOUND');
  });

  it('GET /document refusing a directory is INVALID_ARG(400)', () => {
    const req = { query: { path: 'D:/Portable/1-code/Khyaihub/docs' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('GET /document over the size cap is TOO_LARGE(413)', () => {
    jest.spyOn(fs, 'statSync').mockImplementationOnce(() => ({ isFile: () => true, size: 5 * 1024 * 1024, mtime: new Date() }));
    const req = { query: { path: DOC }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(413);
    expect(bodyOf(res).code).toBe('TOO_LARGE');
    jest.restoreAllMocks();
  });

  it('GET /document read failure is UPSTREAM_ERROR(502)', () => {
    jest.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw new Error('disk gone'); });
    jest.spyOn(fs, 'statSync').mockReturnValueOnce({ isFile: () => true, size: 6, mtime: new Date() });
    const req = { query: { path: DOC }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res).message).toContain('disk gone');
    jest.restoreAllMocks();
  });

  it('GET /memory search mode delegates to facade', async () => {
    mockReadMemoryFacade.mockResolvedValue({ success: true, query: 'khy', found: 1, memories: [{ type: 'project', name: 'x', preview: 'p' }] });
    const req = { query: { query: 'khy', limit: '3' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.code).toBe('OK');
    expect(dataOf(res).mode).toBe('search');
    expect(mockReadMemoryFacade).toHaveBeenCalledWith({ query: 'khy', limit: 3, type: undefined });
  });

  it('GET /memory without query is index mode', async () => {
    mockReadMemoryFacade.mockResolvedValue({ success: true, index: '# MEMORY', categories: ['user'] });
    const req = { query: {}, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    expect(dataOf(res).mode).toBe('index');
  });

  it('GET /memory facade failure is NOT_FOUND(404)', async () => {
    mockReadMemoryFacade.mockResolvedValue({ success: false, error: 'read_memory 执行失败' });
    const req = { query: { query: 'x' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res).code).toBe('NOT_FOUND');
  });

  it('GET /memory facade throw is INTERNAL_ERROR(500)', async () => {
    mockReadMemoryFacade.mockRejectedValue(new Error('bridge gone'));
    const req = { query: { query: 'x' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).message).toContain('bridge gone');
  });

  it('GET /memory clamps limit to 50 and forwards type filter', async () => {
    mockReadMemoryFacade.mockResolvedValue({ success: true, found: 0, memories: [] });
    const req = { query: { query: 'khy', limit: '999', type: 'project' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    expect(mockReadMemoryFacade).toHaveBeenCalledWith({ query: 'khy', limit: 50, type: 'project' });
  });

  it('GET /memory falls back to default message when facade returns null', async () => {
    mockReadMemoryFacade.mockResolvedValue(null);
    const req = { query: { query: 'x' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('GET /time honestly fails when Intl.DateTimeFormat throws', () => {
    const spy = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new Error('locale gone'); });
    const req = { user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/time')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
    spy.mockRestore();
  });

  // ── document CRUD ────────────────────────────────────────────────────────

  it('POST /document creates a file atomically', () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 12, mtime: new Date() });
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    const req = { body: { path: 'D:/tmp/doc.md', content: '# Hello' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document', 'post')(req, res, () => {});
    const body = bodyOf(res);
    expect(body.code).toBe('OK');
    expect(dataOf(res).action).toBe('created');
    expect(fs.writeFileSync).toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('POST /document requires a path and honors the size cap', () => {
    const res = jsonRes();
    findRoute('/document', 'post')({ body: {}, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('INVALID_ARG');

    const big = { body: { path: 'D:/tmp/big.md', content: 'x'.repeat(3 * 1024 * 1024) }, user: { id: 'u1' } };
    const res2 = jsonRes();
    findRoute('/document', 'post')(big, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(413);
    expect(bodyOf(res2).code).toBe('TOO_LARGE');
  });

  it('POST /document honestly fails when the write fails', () => {
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw new Error('disk full'); });
    const req = { body: { path: 'D:/tmp/doc.md', content: 'x' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document', 'post')(req, res, () => {});
    expect(res.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res).message).toContain('disk full');
    jest.restoreAllMocks();
  });

  it('PUT /document updates an existing file', () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 5, mtime: new Date() });
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    const req = { body: { path: 'D:/tmp/doc.md', content: '# New' }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document', 'put')(req, res, () => {});
    expect(dataOf(res).action).toBe('updated');
    jest.restoreAllMocks();
  });

  it('PUT /document is 404 when missing and 400 for directories', () => {
    jest.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('ENOENT'); });
    const res = jsonRes();
    findRoute('/document', 'put')({ body: { path: 'D:/tmp/gone.md', content: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    jest.restoreAllMocks();

    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => false, size: 0, mtime: new Date() });
    const res2 = jsonRes();
    findRoute('/document', 'put')({ body: { path: 'D:/tmp', content: 'x' }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(400);
    jest.restoreAllMocks();
  });

  it('DELETE /document demands confirm=true before deleting', () => {
    const res = jsonRes();
    findRoute('/document', 'delete')({ query: { path: 'D:/tmp/doc.md' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).message).toContain('confirm=true');

    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 5, mtime: new Date() });
    jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {});
    const res2 = jsonRes();
    findRoute('/document', 'delete')({ query: { path: 'D:/tmp/doc.md', confirm: 'true' }, user: { id: 'u1' } }, res2, () => {});
    expect(bodyOf(res2).code).toBe('OK');
    expect(dataOf(res2).action).toBe('deleted');
    expect(fs.unlinkSync).toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  it('DELETE /document is 404 when missing and 400 for directories', () => {
    jest.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('ENOENT'); });
    const res = jsonRes();
    findRoute('/document', 'delete')({ query: { path: 'D:/tmp/gone.md', confirm: 'true' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    jest.restoreAllMocks();

    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => false, size: 0, mtime: new Date() });
    const res2 = jsonRes();
    findRoute('/document', 'delete')({ query: { path: 'D:/tmp', confirm: 'true' }, user: { id: 'u1' } }, res2, () => {});
    expect(res2.status).toHaveBeenCalledWith(400);
    jest.restoreAllMocks();
  });

  it('DELETE /document 502 on unlink failure', () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1, mtime: new Date() });
    jest.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw new Error('EPERM'); });
    const res = jsonRes();
    findRoute('/document', 'delete')({ query: { path: 'D:/tmp/doc.md', confirm: 'true' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res).code).toBe('UPSTREAM_ERROR');
    jest.restoreAllMocks();
  });

  // ── memory CRUD ────────────────────────────────────────────────────────

  it('POST /memory writes via facade', async () => {
    mockWriteMemoryFacade.mockResolvedValue({ success: true, action: 'written', type: 'project', name: 'khy' });
    const req = { body: { type: 'project', name: 'khy', content: 'context' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory', 'post')(req, res, () => {});
    expect(bodyOf(res).code).toBe('OK');
    expect(dataOf(res).mode).toBe('write');
    expect(mockWriteMemoryFacade).toHaveBeenCalledWith({ type: 'project', name: 'khy', content: 'context', append: false });
  });

  it('POST /memory INVALID_ARG on facade failure', async () => {
    mockWriteMemoryFacade.mockResolvedValue({ success: false, error: 'write_memory 需要 type / name / content' });
    const res = jsonRes();
    await findRoute('/memory', 'post')({ body: {}, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res).code).toBe('INVALID_ARG');
  });

  it('POST /memory INTERNAL_ERROR on throw', async () => {
    mockWriteMemoryFacade.mockRejectedValue(new Error('bridge gone'));
    const res = jsonRes();
    await findRoute('/memory', 'post')({ body: { type: 'user', name: 'x', content: 'y' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
  });

  it('PUT /memory overwrites via write facade (append=false)', async () => {
    mockWriteMemoryFacade.mockResolvedValue({ success: true, action: 'written', type: 'user', name: 'prefs' });
    const req = { body: { type: 'user', name: 'prefs', content: 'theme=dark' }, user: { id: 'u1' } };
    const res = jsonRes();
    await findRoute('/memory', 'put')(req, res, () => {});
    expect(dataOf(res).mode).toBe('update');
    expect(mockWriteMemoryFacade).toHaveBeenCalledWith({ type: 'user', name: 'prefs', content: 'theme=dark', append: false });
  });

  it('PUT /memory INVALID_ARG on facade failure', async () => {
    mockWriteMemoryFacade.mockResolvedValue({ success: false, error: 'bad type' });
    const res = jsonRes();
    await findRoute('/memory', 'put')({ body: { type: 'x', name: 'y', content: 'z' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('DELETE /memory deletes via facade and INVALID_ARG without type/name', async () => {
    const res = jsonRes();
    await findRoute('/memory', 'delete')({ query: {}, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(400);

    mockDeleteMemoryFacade.mockResolvedValue({ success: true, action: 'deleted', type: 'user', name: 'prefs' });
    const res2 = jsonRes();
    await findRoute('/memory', 'delete')({ query: { type: 'user', name: 'prefs' }, user: { id: 'u1' } }, res2, () => {});
    expect(bodyOf(res2).code).toBe('OK');
    expect(dataOf(res2).mode).toBe('delete');
  });

  it('DELETE /memory is NOT_FOUND when the memory is missing', async () => {
    mockDeleteMemoryFacade.mockResolvedValue({ success: false, error: '记忆不存在：user/prefs' });
    const res = jsonRes();
    await findRoute('/memory', 'delete')({ query: { type: 'user', name: 'prefs' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res).code).toBe('NOT_FOUND');
  });

  it('DELETE /memory INTERNAL_ERROR on throw', async () => {
    mockDeleteMemoryFacade.mockRejectedValue(new Error('bridge gone'));
    const res = jsonRes();
    await findRoute('/memory', 'delete')({ query: { type: 'user', name: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(res.status).toHaveBeenCalledWith(500);
    expect(bodyOf(res).code).toBe('INTERNAL_ERROR');
  });

  it('POST /document non-string content becomes empty (OK)', () => {
    jest.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1, mtime: new Date() });
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    const res = jsonRes();
    findRoute('/document', 'post')({ body: { path: 'D:/tmp/x.md', content: 123 }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('OK');
    jest.restoreAllMocks();
  });

  it('GET /memory bare facade success falls back safely', async () => {
    mockReadMemoryFacade.mockResolvedValue({ success: true });
    const res = jsonRes();
    await findRoute('/memory')({ query: { query: 'q' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('OK');
    expect(dataOf(res).mode).toBe('search');
  });

  it('GET /memory facade null uses the default NOT_FOUND message', async () => {
    mockReadMemoryFacade.mockResolvedValue(null);
    const res = jsonRes();
    await findRoute('/memory')({ query: { query: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('目标不存在：记忆读取失败');
  });

  it('POST /memory facade null uses the default INVALID_ARG message', async () => {
    mockWriteMemoryFacade.mockResolvedValue(null);
    const res = jsonRes();
    await findRoute('/memory', 'post')({ body: { type: 'user', name: 'x', content: 'y' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('请求参数不合法：记忆写入失败');
  });

  it('PUT /memory facade null uses the default INVALID_ARG message', async () => {
    mockWriteMemoryFacade.mockResolvedValue(null);
    const res = jsonRes();
    await findRoute('/memory', 'put')({ body: { type: 'user', name: 'x', content: 'y' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('请求参数不合法：记忆更新失败');
  });

  it('DELETE /memory facade null uses the default NOT_FOUND message', async () => {
    mockDeleteMemoryFacade.mockResolvedValue(null);
    const res = jsonRes();
    await findRoute('/memory', 'delete')({ query: { type: 'user', name: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('目标不存在：记忆删除失败');
  });

  it('document read failure with a string throw maps to UPSTREAM_ERROR', () => {
    jest.spyOn(fs, 'readFileSync').mockImplementation(() => { throw 'disk gone'; });
    jest.spyOn(fs, 'statSync').mockReturnValueOnce({ isFile: () => true, size: 6, mtime: new Date() });
    const req = { query: { path: DOC }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(bodyOf(res).message).toBe('上游/执行器失败：读取失败：disk gone');
    jest.restoreAllMocks();
  });

  it('POST /document 502 when stat fails after the atomic write', () => {
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    jest.spyOn(fs, 'statSync').mockImplementation(() => { throw new Error('stat gone'); });
    const res = jsonRes();
    findRoute('/document', 'post')({ body: { path: 'D:/tmp/doc.md', content: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('UPSTREAM_ERROR');
    jest.restoreAllMocks();
  });

  it('PUT /document 502 when the post-write stat fails', () => {
    jest.spyOn(fs, 'statSync').mockReturnValueOnce({ isFile: () => true, size: 1, mtime: new Date() });
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    jest.spyOn(fs, 'renameSync').mockImplementation(() => {});
    jest.spyOn(fs, 'statSync').mockImplementationOnce(() => { throw new Error('after gone'); });
    const res = jsonRes();
    findRoute('/document', 'put')({ body: { path: 'D:/tmp/doc.md', content: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).code).toBe('UPSTREAM_ERROR');
    jest.restoreAllMocks();
  });

  it('POST /memory INTERNAL_ERROR on a string throw', async () => {
    mockWriteMemoryFacade.mockRejectedValue('write string failure');
    const res = jsonRes();
    await findRoute('/memory', 'post')({ body: { type: 'user', name: 'x', content: 'y' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('内部错误：memory 写入失败：write string failure');
  });

  it('PUT /memory INTERNAL_ERROR on a string throw', async () => {
    mockWriteMemoryFacade.mockRejectedValue('update string failure');
    const res = jsonRes();
    await findRoute('/memory', 'put')({ body: { type: 'user', name: 'x', content: 'y' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('内部错误：memory 更新失败：update string failure');
  });

  it('DELETE /memory INTERNAL_ERROR on a string throw', async () => {
    mockDeleteMemoryFacade.mockRejectedValue('delete string failure');
    const res = jsonRes();
    await findRoute('/memory', 'delete')({ query: { type: 'user', name: 'x' }, user: { id: 'u1' } }, res, () => {});
    expect(bodyOf(res).message).toBe('内部错误：memory 删除失败：delete string failure');
  });

  it('GET /document without content=true omits content', () => {
    const req = { query: { path: DOC }, user: { id: 'u1' } };
    const res = jsonRes();
    findRoute('/document')(req, res, () => {});
    expect(dataOf(res).content).toBeUndefined();
  });
});
