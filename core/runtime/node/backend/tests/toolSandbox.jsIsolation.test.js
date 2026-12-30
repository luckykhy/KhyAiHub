'use strict';

// sandboxedJsIsolated 分层行为。tier 语义见 toolSandbox.js 的 tier 表:
//   os-sandbox / permission-child / vm-fallback / refused。
// 本套件在 Windows 上覆盖 permission-child 与 vm-fallback 两条活路径;
// os-sandbox 组合层由 _buildJsBwrapArgs 的纯函数 seam 覆盖(平台无关)。

const path = require('path');
const { sandboxedJsIsolated, _buildJsBwrapArgs } = require('../src/services/tool/toolSandbox');

// 与 repro-before.txt 逐字一致的用户指定 PoC。
const POC =
  "this.constructor.constructor('return process')().mainModule.require('child_process').execSync('whoami')";

const _envKeys = ['KHY_VM_FALLBACK'];
function _withEnv(key, value, fn) {
  const old = process.env[key];
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (old === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = old;
      }
    });
}

describe('sandboxedJsIsolated — vm-fallback tier (KHY_VM_FALLBACK=true)', () => {
  it(
    'runs benign code in-process and marks sandbox:"vm-fallback" honestly',
    () =>
      _withEnv('KHY_VM_FALLBACK', 'true', async () => {
        const r = await sandboxedJsIsolated('1 + 1', { timeoutMs: 5000 });
        expect(r.success).toBe(true);
        expect(r.result).toBe(2);
        expect(r.sandbox).toBe('vm-fallback');
        expect(r.confinement).toMatch(/NOT a security boundary/);
      }),
    30000
  );

  it(
    'still blocks require in the vm tier (no host modules)',
    () =>
      _withEnv('KHY_VM_FALLBACK', 'true', async () => {
        const r = await sandboxedJsIsolated('require("fs")', { timeoutMs: 5000 });
        expect(r.success).toBe(false);
      }),
    30000
  );

  it(
    'only the literal true/1 open the door — "yes" must not',
    () =>
      _withEnv('KHY_VM_FALLBACK', 'yes', async () => {
        const r = await sandboxedJsIsolated('1 + 1', { timeoutMs: 10000 });
        expect(r.sandbox).not.toBe('vm-fallback');
        expect(['os-sandbox', 'permission-child']).toContain(r.sandbox);
      }),
    30000
  );
});

describe('sandboxedJsIsolated — child-process tier (default, no env)', () => {
  it('executes benign code and reports its tier honestly', async () => {
    const r = await sandboxedJsIsolated('6 * 7', { timeoutMs: 10000 });
    expect(r.success).toBe(true);
    expect(r.result).toBe(42);
    expect(['os-sandbox', 'permission-child']).toContain(r.sandbox);
    expect(['os-sandbox+node-permission-model', 'node-permission-model']).toContain(r.confinement);
  }, 30000);

  it('captures console output and returns the completion value', async () => {
    const r = await sandboxedJsIsolated('console.log("hello", { a: 1 }); 2 + 2', {
      timeoutMs: 10000,
    });
    expect(r.success).toBe(true);
    expect(r.output).toContain('hello');
    expect(r.result).toBe(4);
  }, 30000);

  it('escape PoC cannot reach host child_process through the permission child', async () => {
    const r = await sandboxedJsIsolated(POC, { timeoutMs: 10000 });
    if (r.sandbox === 'permission-child') {
      // 逃逸最多到达无授权子进程。实测两种卡点(均为 ok:false):
      //   1. Permission Model 拒绝 child_process → "Access to this API has been restricted"
      //   2. node -e 模式无 process.mainModule → "Cannot read properties of undefined (reading 'require')"
      expect(r.success).toBe(false);
      expect(String(r.error || '')).toMatch(/require|restricted|access|denied/i);
    }
    // os-sandbox tier:whoami 是命名空间内的合法二进制,允许在沙箱内执行;
    // 该层的逃逸断言由下方「写不出工作区」承担。
  }, 30000);

  it('writing outside the workspace fails in every tier and leaves no host artifact', async () => {
    const code =
      'require("fs").writeFileSync(require("path").join(require("os").homedir(), "khy-jsbox-pwned.txt"), "x")';
    const r = await sandboxedJsIsolated(code, { timeoutMs: 10000 });
    expect(r.success).toBe(false);
    const os = require('os');
    expect(require('fs').existsSync(path.join(os.homedir(), 'khy-jsbox-pwned.txt'))).toBe(false);
  }, 30000);

  it('sync infinite loop is interrupted by the inner vm timeout', async () => {
    const r = await sandboxedJsIsolated('while (true) {}', { timeoutMs: 1000 });
    expect(r.success).toBe(false);
  }, 30000);
});

describe('REPLTool routes through the unified entry', () => {
  const REPLTool = require('../src/tools/REPLTool');

  it('keeps the stdout/result contract and adds the sandbox tier', async () => {
    const t = new REPLTool();
    const r = await t.execute({ code: 'console.log("hi"); 6 * 7', timeout: 10000 });
    expect(r.success).toBe(true);
    expect(r.result).toBe('42');
    expect(r.stdout).toContain('hi');
    expect(['os-sandbox', 'permission-child']).toContain(r.sandbox);
  }, 30000);
});

describe('_buildJsBwrapArgs composition (pure seam, platform-independent)', () => {
  it('keeps unshare-net, dev/proc/tmpfs and passes child argv after "--"', () => {
    const w = _buildJsBwrapArgs(['/fake/node', '--permission', '-e', 'runner'], {
      bwrapPath: '/usr/bin/bwrap',
      network: false,
    });
    expect(w).not.toBeNull();
    expect(w.bin).toBe('/usr/bin/bwrap');
    expect(w.args).toContain('--unshare-net');
    expect(w.args).toContain('--unshare-pid');
    const idx = w.args.indexOf('--');
    expect(idx).toBeGreaterThan(0);
    expect(w.args.slice(idx + 1)).toEqual(['/fake/node', '--permission', '-e', 'runner']);
    expect(w.cwd).toBe('/tmp');
  });

  it('omits --unshare-net when network is explicitly allowed', () => {
    const w = _buildJsBwrapArgs(['/fake/node', '-e', 'x'], {
      bwrapPath: '/usr/bin/bwrap',
      network: true,
    });
    expect(w.args).not.toContain('--unshare-net');
  });
});
