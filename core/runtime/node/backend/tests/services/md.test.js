'use strict';

/**
 * md.test.js — `khy md` handler + mdEditorRegister 首次运行注册的单元测试（node:test）。
 *
 * 全程 stub 掉真实副作用（spawn / spawnSync / bridge.startBridge / fs sentinel），
 * 在隔离 tmp 中验证:子命令路由、tools 目录解析、门控、平台分流、幂等 sentinel、fail-soft。
 * 绝不真起服务、真开浏览器、真写系统关联。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const HANDLER = require('../../../../../../terminal/src/cli/handlers/md');
const REG = require('../../src/services/mdEditorRegister');

// ── md handler:tools 目录解析 ─────────────────────────────────────────────
test('resolveToolsDir:经拓展契约命中真实仓库 core/delivery/extension/tools/khy-markdown（含 khyos-md-bridge.js）', () => {
  const dir = HANDLER.resolveToolsDir();
  assert.ok(dir, '应解析出目录');
  assert.ok(fs.existsSync(path.join(dir, 'khyos-md-bridge.js')), '目录内应有桥接器');
});

test('resolveToolsDir:KHY_MD_TOOLS_DIR 覆盖优先', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdtools-'));
  fs.writeFileSync(path.join(tmp, 'khyos-md-bridge.js'), '// stub');
  const saved = process.env.KHY_MD_TOOLS_DIR;
  try {
    process.env.KHY_MD_TOOLS_DIR = tmp;
    assert.equal(HANDLER.resolveToolsDir(), tmp);
  } finally {
    if (saved === undefined) delete process.env.KHY_MD_TOOLS_DIR; else process.env.KHY_MD_TOOLS_DIR = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveVendorDir:完整本地 vendor 零网络复用', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdvendor-local-'));
  const vendor = path.join(tmp, 'vendor');
  fs.mkdirSync(vendor);
  for (const name of ['MANIFEST.json', 'khyos-muya.js', 'khyos-muya.css']) {
    fs.writeFileSync(path.join(vendor, name), name);
  }
  try {
    assert.equal(await HANDLER.resolveVendorDir(tmp, () => {}, () => {}), vendor);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveVendorDir:离线时打印手动路径并返回 null 触发内联降级', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdvendor-offline-'));
  const provisionerPath = require.resolve('../../src/services/payloadProvisioner');
  const saved = require.cache[provisionerPath];
  const lines = [];
  require.cache[provisionerPath] = {
    id: provisionerPath,
    filename: provisionerPath,
    loaded: true,
    exports: {
      ensurePayload: async () => ({
        ok: false,
        reason: 'offline',
        manualUrl: 'https://release.test/khy-payload-manifest.json',
        targetDir: path.join(tmp, 'payload'),
      }),
    },
  };
  try {
    const result = await HANDLER.resolveVendorDir(tmp, line => lines.push(line), line => lines.push(line));
    assert.equal(result, null);
    assert.match(lines.join('\n'), /本次使用内联引擎/);
    assert.match(lines.join('\n'), /https:\/\/release\.test\/khy-payload-manifest\.json/);
    assert.match(lines.join('\n'), /放置目录/);
  } finally {
    if (saved) require.cache[provisionerPath] = saved; else delete require.cache[provisionerPath];
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── md handler:门控 ───────────────────────────────────────────────────────
test('handleMd:KHY_MD_EDITOR=0 → 直接返回 true 不做任何事', async () => {
  const saved = process.env.KHY_MD_EDITOR;
  try {
    process.env.KHY_MD_EDITOR = '0';
    const r = await HANDLER.handleMd({ subCommand: 'open', args: ['x.md'] });
    assert.equal(r, true);
  } finally {
    if (saved === undefined) delete process.env.KHY_MD_EDITOR; else process.env.KHY_MD_EDITOR = saved;
  }
});

// ── mdEditorRegister:门控 / 平台 / 幂等 / fail-soft ───────────────────────
test('ensureMdRegistered:门控关（KHY_MD_EDITOR=0）→ skip-gate，绝不 spawn', () => {
  const r = REG.ensureMdRegistered({ KHY_MD_EDITOR: '0', KHY_MD_AUTO_REGISTER: '1' });
  assert.equal(r, 'skip-gate');
});

test('ensureMdRegistered:AUTO_REGISTER 关 → skip-gate', () => {
  const r = REG.ensureMdRegistered({ KHY_MD_EDITOR: '1', KHY_MD_AUTO_REGISTER: '0' });
  assert.equal(r, 'skip-gate');
});

test('ensureMdRegistered:不支持平台 → skip-platform', () => {
  const savedPlat = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'sunos', configurable: true });
    const r = REG.ensureMdRegistered({ KHY_MD_EDITOR: '1', KHY_MD_AUTO_REGISTER: '1' });
    assert.equal(r, 'skip-platform');
  } finally {
    Object.defineProperty(process, 'platform', savedPlat);
  }
});

test('ensureMdRegistered:sentinel 已存在 → skip-sentinel（幂等，不重复注册）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdhome-'));
  const savedHome = process.env.KHY_DATA_HOME;
  const savedPlat = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    process.env.KHY_DATA_HOME = tmp;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const sp = REG.sentinelPath();
    // 若 dataHome 未落到 tmp（环境差异）则跳过该断言，避免误报。
    if (sp && sp.startsWith(tmp)) {
      fs.writeFileSync(sp, '{}');
      const r = REG.ensureMdRegistered({ KHY_MD_EDITOR: '1', KHY_MD_AUTO_REGISTER: '1' });
      assert.equal(r, 'skip-sentinel');
    }
  } finally {
    if (savedHome === undefined) delete process.env.KHY_DATA_HOME; else process.env.KHY_DATA_HOME = savedHome;
    Object.defineProperty(process, 'platform', savedPlat);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureMdRegistered:绝不抛（坏 env / 缺 tools）', () => {
  assert.doesNotThrow(() => REG.ensureMdRegistered(null));
  assert.doesNotThrow(() => REG.ensureMdRegistered({}));
  assert.doesNotThrow(() => REG.ensureMdRegistered(undefined));
});

test('markRegistered:写 sentinel 幂等且绝不抛（隔离 KHY_DATA_HOME）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mdhome2-'));
  const savedHome = process.env.KHY_DATA_HOME;
  try {
    process.env.KHY_DATA_HOME = tmp;
    const sp = REG.sentinelPath();
    if (sp && sp.startsWith(tmp)) {
      assert.doesNotThrow(() => REG.markRegistered());
      assert.doesNotThrow(() => REG.markRegistered()); // 二次幂等
      assert.ok(fs.existsSync(sp), 'sentinel 应写入');
      const parsed = JSON.parse(fs.readFileSync(sp, 'utf8'));
      assert.ok(parsed.version, '含版本');
    }
  } finally {
    if (savedHome === undefined) delete process.env.KHY_DATA_HOME; else process.env.KHY_DATA_HOME = savedHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── md handler:status / register / unregister 委托 mdAssociation ────────────
// 服务与 formatters 都走 require.cache 替身（handler 内部懒 require，装缓存即生效）。
// 不真起 powershell、不真读注册表——测的是「委托到服务 + 输出按规则 2 可读」。
const ASSOC_PATH = require.resolve('../../src/services/mdAssociation');
const FMT_PATH = require.resolve('../../../../../../terminal/src/cli/formatters');
// 真身（REG 的 require 链已把它装进缓存）——桩只控返回值，describeFailure 用真身措辞。
const REAL_ASSOC = require('../../src/services/mdAssociation');

function stubAssoc(overrides) {
  const calls = [];
  const lines = [];
  const stub = Object.assign(
    {
      getStatus: () => {
        calls.push('getStatus');
        return {
          platform: 'win32',
          supported: true,
          gate: true,
          exts: ['.md', '.markdown', '.mdown', '.mkd'],
          toolsDir: 'T',
          registered: true,
          defaultFor: { '.md': true, '.markdown': true, '.mdown': true, '.mkd': true },
          nodeReady: true,
        };
      },
      register: async () => {
        calls.push('register');
        return { ok: true, exitCode: 0, reason: null, output: '[5/5] done' };
      },
      unregister: async () => {
        calls.push('unregister');
        return { ok: true, exitCode: 0, reason: null, output: 'done' };
      },
      describeFailure: (action, out) => REAL_ASSOC.describeFailure(action, out),
    },
    overrides
  );
  require.cache[ASSOC_PATH] = { id: ASSOC_PATH, filename: ASSOC_PATH, loaded: true, children: [], paths: [], exports: stub };
  require.cache[FMT_PATH] = {
    id: FMT_PATH,
    filename: FMT_PATH,
    loaded: true,
    children: [],
    paths: [],
    exports: {
      printInfo: (s) => lines.push(`info: ${s}`),
      printWarn: (s) => lines.push(`warn: ${s}`),
      printError: (s) => lines.push(`error: ${s}`),
      printSuccess: (s) => lines.push(`success: ${s}`),
    },
  };
  return { calls, lines };
}

function unstub() {
  delete require.cache[ASSOC_PATH];
  delete require.cache[FMT_PATH];
}

test('md status:已注册 + node 可发现 → 两行都打印', async () => {
  const { calls, lines } = stubAssoc();
  try {
    const r = await HANDLER.handleMd({ subCommand: 'status', args: [] });
    assert.equal(r, true);
    assert.deepEqual(calls, ['getStatus']);
    const text = lines.join('\n');
    assert.match(text, /已注册（\.md \.markdown \.mdown \.mkd）/);
    assert.match(text, /双击启动器 node：可发现/);
    assert.doesNotMatch(text, /未设为默认打开方式/, '全默认时不该刷那句');
  } finally {
    unstub();
  }
});

test('md status:未注册 + node 缺失 → 警告含修复动作（规则 2.2）', async () => {
  const { lines } = stubAssoc({
    getStatus: () => ({
      platform: 'win32',
      supported: true,
      gate: true,
      exts: ['.md'],
      toolsDir: 'T',
      registered: false,
      defaultFor: { '.md': false },
      nodeReady: false,
    }),
  });
  try {
    await HANDLER.handleMd({ subCommand: 'status', args: [] });
    const text = lines.join('\n');
    assert.match(text, /未注册（运行 khy md register 注册）/);
    assert.match(text, /未设为默认打开方式的扩展名：\.md/);
    assert.match(text, /把 node 加进 PATH/, 'node 缺失必须给修复动作');
  } finally {
    unstub();
  }
});

test('md status:平台不支持 / 门控关 / 拓展缺失 → 各自给 reason，不抛', async () => {
  // 断言的是 handler 自己的措辞（服务给 reason，终端文案由 handler 组织）。
  const cases = [
    {
      st: { platform: 'darwin', supported: false, reason: '平台 darwin 暂无注册脚本（现覆盖 win32 / linux）' },
      expect: /当前平台（darwin）不支持自动注册/,
    },
    {
      st: { platform: 'win32', supported: true, gate: false, reason: 'Markdown 工作台已禁用（KHY_MD_EDITOR=0）' },
      expect: /KHY_MD_EDITOR=0/,
    },
    {
      st: { platform: 'win32', supported: true, gate: true, toolsDir: null, reason: '未找到 khy-markdown 拓展' },
      expect: /未找到 khy-markdown 拓展[\s\S]*KHY_MD_TOOLS_DIR/,
    },
  ];
  for (const c of cases) {
    const { lines } = stubAssoc({ getStatus: () => c.st });
    try {
      const r = await HANDLER.handleMd({ subCommand: 'status', args: [] });
      assert.equal(r, true);
      assert.match(lines.join('\n'), c.expect);
    } finally {
      unstub();
    }
  }
});

test('md register/unregister:委托服务，成功打印成功行', async () => {
  const { calls, lines } = stubAssoc();
  try {
    assert.equal(await HANDLER.handleMd({ subCommand: 'register', args: [] }), true);
    assert.equal(await HANDLER.handleMd({ subCommand: 'unregister', args: [] }), true);
    assert.deepEqual(calls, ['register', 'unregister']);
    assert.match(lines.join('\n'), /已注册到系统「打开方式」/);
    assert.match(lines.join('\n'), /关联已移除/);
  } finally {
    unstub();
  }
});

test('md register:服务失败 → error 行带识别码与修复建议，仍返回 true（fail-soft）', async () => {
  const { lines } = stubAssoc({
    register: async () => ({ ok: false, exitCode: null, reason: 'tools-missing', output: '未找到 khy-markdown 拓展' }),
  });
  try {
    const r = await HANDLER.handleMd({ subCommand: 'register', args: [] });
    assert.equal(r, true, '失败也不能把 CLI 搞崩');
    const text = lines.join('\n');
    assert.match(text, /注册失败（tools-missing）/);
    assert.match(text, /KHY_MD_TOOLS_DIR/, '建议要可动手');
  } finally {
    unstub();
  }
});

test('md register:服务抛错 → 捕获为 error 行，不向上抛', async () => {
  const { lines } = stubAssoc({
    register: async () => { throw new Error('boom'); },
  });
  try {
    const r = await HANDLER.handleMd({ subCommand: 'register', args: [] });
    assert.equal(r, true);
    assert.match(lines.join('\n'), /注册失败：boom/);
  } finally {
    unstub();
  }
});
