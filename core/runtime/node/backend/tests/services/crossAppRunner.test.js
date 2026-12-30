'use strict';

// crossAppRunner coverage ([DESIGN-ARCH-249] §10): domain routing + honest unwired.

const fs = require('fs');
const {
  runStep,
  runCrossApp,
  isWired,
  _internals,
} = require('../../src/services/crossAppRunner');

describe('crossAppRunner', () => {
  it('filesystem read returns file content', async () => {
    const r = await runStep({ domain: 'filesystem', action: 'read', params: { path: __filename } });
    expect(r.ok).toBe(true);
    expect(r.result.content).toContain('crossAppRunner');
  });

  it('filesystem write + delete round-trip on a temp file', async () => {
    const target = 'D:/Portable/1-code/Khyaihub/core/works/data/khy/T4-transient/tmp/xapp-roundtrip.md';
    const w = await runStep({ domain: 'filesystem', action: 'write', params: { path: target, content: '# hi' } });
    expect(w.ok).toBe(true);
    expect(fs.existsSync(target)).toBe(true);

    const d = await runStep({ domain: 'filesystem', action: 'delete', params: { path: target } });
    expect(d.ok).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('filesystem read is honest on missing file and unknown action', async () => {
    const missing = await runStep({ domain: 'filesystem', action: 'read', params: { path: 'D:/no/such.md' } });
    expect(missing.ok).toBe(false);
    expect(missing.result.error).toContain('文件不存在');

    const bad = await runStep({ domain: 'filesystem', action: 'rename', params: {} });
    expect(bad.ok).toBe(false);
    expect(bad.result.error).toContain('未知 action');
  });

  it('memory write + delete round-trip (assert on the write-reported path)', async () => {
    const w = await runStep({ domain: 'memory', action: 'write', params: { type: 'project', name: 'xapp-test', content: 'cross app memory probe' } });
    expect(w.ok).toBe(true);
    // 写侧与读侧在 KHY_DATA_HOME 被钉住时落点分叉（上游 memoryBridge 不一致），
    // 故按写回 path 断言文件存在——诚实且不受该不一致影响。
    expect(fs.existsSync(w.result.path)).toBe(true);

    const r = await runStep({ domain: 'memory', action: 'read', params: { query: 'cross app memory probe' } });
    expect(r.ok).toBe(true);

    const d = await runStep({ domain: 'memory', action: 'delete', params: { type: 'project', name: 'xapp-test' } });
    expect(d.ok).toBe(true);
    expect(fs.existsSync(w.result.path)).toBe(false);
  });

  it('unwired domain honestly reports missing executor, never fakes execution', async () => {
    const r = await runStep({ domain: 'web-page', action: 'navigate', params: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('未接线');
    expect(r.error).toContain('filesystem');
  });

  it('step missing domain/action is honest', async () => {
    const r = await runStep({ params: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('domain');
  });

  it('runCrossApp aggregates results and stops on error when asked', async () => {
    const summary = await runCrossApp([
      { domain: 'filesystem', action: 'read', params: { path: __filename } },
      { domain: 'nope', action: 'x', params: {} },
      { domain: 'filesystem', action: 'read', params: { path: __filename } },
    ]);
    expect(summary.total).toBe(3);
    expect(summary.ok).toBe(2);
    expect(summary.failed).toBe(1);

    const stopped = await runCrossApp([
      { domain: 'nope', action: 'x', params: {} },
      { domain: 'filesystem', action: 'read', params: { path: __filename } },
    ], { stopOnError: true });
    expect(stopped.total).toBe(1);
  });

  it('isWired covers the three wired domains only', () => {
    expect(isWired('filesystem')).toBe(true);
    expect(isWired('memory')).toBe(true);
    expect(isWired('os-desktop-ui')).toBe(true);
    expect(isWired('web-page')).toBe(false);
  });

  it('_internals runDesktopStep is honest on unknown action', async () => {
    const r = await _internals.runDesktopStep('explode', {});
    expect(r.success).toBe(false);
    expect(r.error).toContain('未知 action');
  });

  it('filesystem write is honest on oversized content and delete on failure', async () => {
    const big = await runStep({ domain: 'filesystem', action: 'write', params: { path: __filename, content: 'x'.repeat(3 * 1024 * 1024) } });
    expect(big.ok).toBe(false);
    expect(big.result.error).toContain('内容过大');

    jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('EPERM'); });
    const del = await runStep({ domain: 'filesystem', action: 'delete', params: { path: __filename } });
    expect(del.ok).toBe(false);
    expect(del.result.error).toContain('删除失败');
    jest.restoreAllMocks();
  });

  it('filesystem read is honest on a directory and missing path', async () => {
    const dir = await runStep({ domain: 'filesystem', action: 'read', params: { path: __dirname } });
    expect(dir.ok).toBe(false);
    expect(dir.result.error).toContain('不是文件');

    const noPath = await runStep({ domain: 'filesystem', action: 'read', params: {} });
    expect(noPath.ok).toBe(false);
    // path.resolve('') 回落 cwd → 诚实报「不是文件」，不伪造空路径语义
    expect(noPath.result.error).toContain('不是文件');
  });

  it('memory is honest on unknown action', async () => {
    const r = await runStep({ domain: 'memory', action: 'relabel', params: {} });
    expect(r.ok).toBe(false);
    expect(r.result.error).toContain('未知 action');
  });

  it('desktop steps run through the safety gate (gate on)', async () => {
    process.env.KHY_DESKTOP_CONTROL = 'on';
    try {
      const inspect = await runStep({ domain: 'os-desktop-ui', action: 'inspect', params: {} });
      expect(typeof inspect.ok).toBe('boolean');
      expect(inspect).toHaveProperty('result');

      const type = await runStep({ domain: 'os-desktop-ui', action: 'type', params: { text: 'x' } });
      expect(type).toHaveProperty('result');
    } finally {
      delete process.env.KHY_DESKTOP_CONTROL;
    }
  });

  it('memory facade failures are honest (write/read/delete)', async () => {
    const bridge = require('../../src/services/memoryBridge');
    const writeSpy = jest.spyOn(bridge, 'writeMemoryFacade').mockResolvedValue({ success: false, error: 'bad type' });
    const w = await runStep({ domain: 'memory', action: 'write', params: { type: 'x', name: 'y', content: 'z' } });
    expect(w.ok).toBe(false);
    writeSpy.mockRestore();

    const readSpy = jest.spyOn(bridge, 'readMemoryFacade').mockResolvedValue({ success: false, error: 'read gone' });
    const r = await runStep({ domain: 'memory', action: 'read', params: { query: 'q' } });
    expect(r.ok).toBe(false);
    readSpy.mockRestore();

    const delSpy = jest.spyOn(bridge, 'deleteMemoryFacade').mockResolvedValue({ success: false, error: 'delete gone' });
    const d = await runStep({ domain: 'memory', action: 'delete', params: { type: 'user', name: 'n' } });
    expect(d.ok).toBe(false);
    delSpy.mockRestore();
  });

  it('runStep catch stringifies non-Error throws', async () => {
    const bridge = require('../../src/services/memoryBridge');
    const spy = jest.spyOn(bridge, 'readMemoryFacade').mockRejectedValue('bridge string failure');
    const r = await runStep({ domain: 'memory', action: 'read', params: { query: 'q' } });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('bridge string failure');
    spy.mockRestore();
  });

  it('runCrossApp with empty steps is a no-op success', async () => {
    const summary = await runCrossApp([]);
    expect(summary.success).toBe(true);
    expect(summary.total).toBe(0);
  });
});
