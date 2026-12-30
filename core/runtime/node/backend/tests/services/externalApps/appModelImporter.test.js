'use strict';

/**
 * appModelImporter — khy 消费侧「反向使用外部软件模型」的核心单测(node:test)。
 *
 * 用 os.tmpdir() 下临时目录经各 adapter 的 add() 播种可用配置(explicit key,不碰 khy 池),
 * 再经注入的 **spy registrar** 断言 importApp 用 `<app>-<provider>` poolKey +
 * 正确 endpoint/defaultModel/extraModels 调 registerCustomProvider;覆盖:
 *   - poolKey 命名 + registerCustomProvider 入参;
 *   - 无 model / 无 endpoint / 无 key → skipped(不注册);
 *   - dryRun 不真注册;unimport 调 unregisterCustomProvider;
 *   - 门控关整体 no-op;输出全脱敏(无明文 key)。
 *
 * 越界写治理（T-036② / B30-S1·S2，2026-11-22 起三态齐备）：
 *   B30-S1：opencodeAdapter 的便携根候选由 `__dirname` 爬 `.portable` 标记得出、
 *   **不可经 env 注入**，且存在性检查排在 XDG 之后 —— 沙箱 XDG 文件尚未落笔时，
 *   只要那个候选真实存在，第一笔 add() 就会写到单元之外的兄弟文件上。
 *   B30-S2：本套件因此实测污染过仓库内 `Tools/opencode/config/opencode.json`
 *   （git diff 21 插入 / 4 删除，写入测试假密钥）。
 *   现行处置三层：① `unimport` 用例不再传 `process.env`，改沙箱 env；
 *   ② 所有 `opencode.add` 走 `ocSandboxEnv()`，显式钉 `OPENCODE_CONFIG`
 *   （configPath 命中即直接返回，连存在性检查都不做）；
 *   ③ 专设「写路径收敛」用例，把 configPath / add().file / importer 读源 /
 *   沙箱内落盘清单四层全部钉在临时目录内 —— 便携候选一旦被创建，这条就红。
 *   残留风险登记：`_portableConfigPath()` 本身仍是源码级缺陷（不在本套件修），
 *   本套件只保证「不再被它带到坑里」。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const importer = require('../../../src/services/domain/network/externalApps/appModelImporter.js');
const opencode = require('../../../src/services/domain/network/externalApps/opencodeAdapter.js');
const reasonix = require('../../../src/services/domain/network/externalApps/reasonixAdapter.js');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `khy-imp-${prefix}-`));
}

/**
 * opencode 侧沙箱 env。**必须带 OPENCODE_CONFIG**（T-036② / B30-S1 收口）：
 * opencodeAdapter.configPath 的候选链是 [OPENCODE_CONFIG] → [OPENCODE_CONFIG_DIR] →
 * [XDG] → [_portableConfigPath()]，前三项都可由 env 钉住，最后一项由 __dirname 爬
 * `.portable` 标记得出、**不可经 env 注入**，且存在性检查排在 XDG 之后 ——
 * 沙箱 XDG 文件尚未落笔时，只要那个便携候选真实存在，第一笔 add() 就会写到
 * 单元之外的兄弟文件上（历史形态：仓库内 Tools/opencode/config/opencode.json，
 * 实测污染 21 插入 / 4 删除，写入的是测试假密钥）。显式钉 OPENCODE_CONFIG 让
 * configPath 直接返回、连存在性检查都不做，从根上消掉这条越界通道。
 */
function ocSandboxEnv(prefix, extra = {}) {
  const dir = mkTmp(prefix);
  return {
    dir,
    env: {
      HOME: dir,
      XDG_CONFIG_HOME: path.join(dir, '.config'),
      OPENCODE_CONFIG: path.join(dir, '.config', 'opencode', 'opencode.json'),
      ...extra,
    },
  };
}

/** 绝对路径是否落在沙箱目录内（Windows 盘符/大小写安全判据）。 */
function inside(dir, p) {
  const rel = path.relative(dir, p);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** 递归收集目录下所有文件路径（用于「沙箱内只应落一份盘」的清单比对）。 */
function listFiles(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) listFiles(p, out);
    else out.push(p);
  }
  return out;
}

/** 记录 registerCustomProvider / unregisterCustomProvider 调用的假 registrar。 */
function spyRegistrar() {
  const calls = { register: [], unregister: [] };
  return {
    calls,
    registerCustomProvider(input) {
      calls.register.push(input);
      return { poolKey: input.poolKey, displayName: input.displayName, endpoint: input.endpoint, defaultModel: input.defaultModel, models: [input.defaultModel, ...(input.extraModels || [])], keyCount: 1, tier: input.tier || '' };
    },
    unregisterCustomProvider(poolKey, opts) {
      calls.unregister.push({ poolKey, opts });
      return { poolKey, removed: true };
    },
  };
}

// ── poolKey 命名 ───────────────────────────────────────────────────────────────
test('_poolKey: namespaces app-provider and sanitizes', () => {
  assert.equal(importer._poolKey('opencode', 'deepseek'), 'opencode-deepseek');
  assert.equal(importer._poolKey('claude-code', 'anthropic'), 'claude-code-anthropic');
  assert.equal(importer._poolKey('coze', 'DeepSeek V4'), 'coze-deepseek-v4');
});

// ── importApp 核心:opencode inline key → registerCustomProvider ────────────────
test('importApp: registers discovered provider with correct registrar input', () => {
  const { dir, env } = ocSandboxEnv('oc', { KHY_EXTERNAL_APP_IMPORT: 'true' });
  opencode.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-live-oc-123456', endpoint: 'https://api.deepseek.com/v1' }, env);
  // 再加一个模型(extraModels 覆盖)。
  opencode.add({ provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'sk-live-oc-123456', endpoint: 'https://api.deepseek.com/v1' }, env);

  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  assert.equal(res.success, true);
  assert.equal(res.skipped.length, 0);
  assert.equal(res.imported.length, 1);
  assert.equal(res.imported[0].poolKey, 'opencode-deepseek');
  assert.equal(res.imported[0].keySource, 'app');

  assert.equal(reg.calls.register.length, 1);
  const input = reg.calls.register[0];
  assert.equal(input.poolKey, 'opencode-deepseek');
  assert.equal(input.displayName, 'opencode:deepseek');
  assert.equal(input.endpoint, 'https://api.deepseek.com/v1');
  assert.equal(input.keyInput, 'sk-live-oc-123456');   // 真 key 只进 keyInput,进程内
  assert.equal(input.defaultModel, 'deepseek-v4-flash');
  assert.deepEqual(input.extraModels, ['deepseek-reasoner']);
  assert.equal(input.ensureInit, true);
});

// ── 输出脱敏:imported 里 keyMasked 不含明文 ────────────────────────────────────
test('importApp: output masks the key (no plaintext)', () => {
  const { env } = ocSandboxEnv('mask');
  opencode.add({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-secret-abcdef-999', endpoint: 'https://api.openai.com/v1' }, env);
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  const blob = JSON.stringify(res);
  assert.ok(!blob.includes('sk-secret-abcdef-999'), 'masked output must not contain the raw key');
  assert.match(res.imported[0].keyMasked, /^sk-s…-999$|…/);
});

// ── skipped:无 endpoint/model/key ──────────────────────────────────────────────
test('importApp: skips provider with no model', () => {
  const dir = mkTmp('nomodel');
  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') };
  // 直接写一个只有 options、无 models 的 opencode 配置。
  const cfg = path.join(dir, '.config', 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ provider: { foo: { options: { baseURL: 'https://x/v1', apiKey: 'sk-x-123456' }, models: {} } } }), 'utf8');
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  assert.equal(res.imported.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /no model/);
  assert.equal(reg.calls.register.length, 0);
});

test('importApp: skips provider with no key when khy pool empty', () => {
  const dir = mkTmp('nokey');
  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config') };
  // opencode provider 无 apiKey;用一个 khy 池里几乎不可能存在的厂商名,确保 resolveApiKey 回退为空。
  const cfg = path.join(dir, '.config', 'opencode', 'opencode.json');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, JSON.stringify({ provider: { zzznovendor: { options: { baseURL: 'https://x/v1' }, models: { 'm-1': { name: 'm-1' } } } } }), 'utf8');
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  assert.equal(res.imported.length, 0);
  assert.equal(res.skipped.length, 1);
  assert.match(res.skipped[0].reason, /no api key/);
});

// ── dryRun:不真注册 ────────────────────────────────────────────────────────────
test('importApp: dryRun reports but does not register', () => {
  const dir = mkTmp('dry');
  const env = { HOME: dir, REASONIX_HOME: path.join(dir, '.reasonix') };
  reasonix.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-rx-dry-123456', endpoint: 'https://api.deepseek.com' }, env);
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'reasonix', dryRun: true }, env, { registrar: reg });
  assert.equal(res.imported.length, 1);
  assert.equal(res.imported[0].dryRun, true);
  assert.equal(res.imported[0].poolKey, 'reasonix-deepseek');
  assert.equal(reg.calls.register.length, 0);   // dryRun → 未真注册
});

// ── provider 过滤:只导入指定 id ────────────────────────────────────────────────
test('importApp: provider filter imports only the named provider', () => {
  const dir = mkTmp('filter');
  const env = { HOME: dir, REASONIX_HOME: path.join(dir, '.reasonix') };
  reasonix.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-a-123456', endpoint: 'https://api.deepseek.com' }, env);
  reasonix.add({ provider: 'openai', model: 'gpt-4o', apiKey: 'sk-b-123456', endpoint: 'https://api.openai.com/v1' }, env);
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'reasonix', provider: 'openai' }, env, { registrar: reg });
  assert.equal(res.imported.length, 1);
  assert.equal(res.imported[0].provider, 'openai');
  assert.equal(reg.calls.register.length, 1);
});

// ── unimport ────────────────────────────────────────────────────────────────────
test('unimport: calls unregisterCustomProvider with namespaced poolKey', () => {
  // 2026-11-22 (T-036②): 原来这里传 process.env——测试替身用了真实机器环境,
  // 门控判定与(unimport 将来若接适配器写路径时的)配置解析都落在真实 HOME/XDG 上,
  // 正是 B30-S2「跟踪文件被测试改写」的错例形态。改成与兄弟用例同形的沙箱 env。
  const dir = mkTmp('unimp');
  const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), KHY_EXTERNAL_APP_IMPORT: 'true' };
  const reg = spyRegistrar();
  const res = importer.unimport({ app: 'opencode', provider: 'deepseek', removeKeys: true }, env, { registrar: reg });
  assert.equal(res.success, true);
  assert.equal(res.poolKey, 'opencode-deepseek');
  assert.equal(reg.calls.unregister.length, 1);
  assert.equal(reg.calls.unregister[0].poolKey, 'opencode-deepseek');
  assert.equal(reg.calls.unregister[0].opts.removeKeys, true);
});

// ── 门控关:整体 no-op ──────────────────────────────────────────────────────────
test('gate off: importApp/discover/unimport all no-op', () => {
  const { dir, env } = ocSandboxEnv('gateoff', { KHY_EXTERNAL_APP_IMPORT: 'off' });
  const added = opencode.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-z-123456', endpoint: 'https://api.deepseek.com/v1' }, env);
  assert.equal(added.success, true);
  assert.ok(inside(dir, added.file), `add() 落盘必须在沙箱内，实得 ${added.file}`);
  const reg = spyRegistrar();
  const imp = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  assert.equal(imp.success, false);
  assert.equal(reg.calls.register.length, 0);
  const disc = importer.discover('opencode', env);
  assert.equal(disc.success, false);
  const un = importer.unimport({ app: 'opencode', provider: 'deepseek' }, env, { registrar: reg });
  assert.equal(un.success, false);
  assert.equal(reg.calls.unregister.length, 0);
});

// ── 写路径隔离（T-036② / B30-S1 收口实证）─────────────────────────────────────────
test('opencode configPath 收敛在沙箱内：不可注入的便携根候选不得劫持', () => {
  // 未钉 OPENCODE_CONFIG 时 configPath 仍须落在沙箱内。当前布局下
  // _portableConfigPath() 解析出的候选文件不存在，故 XDG 兜底赢；一旦那个候选被
  // 创建，下面这条断言就是唯一的报警器（B30-S1 的越界写正是从这条缝进来的）。
  const bare = mkTmp('bare');
  const resolved = opencode.configPath({ HOME: bare, XDG_CONFIG_HOME: path.join(bare, '.config') });
  assert.ok(inside(bare, resolved), `未钉 OPENCODE_CONFIG 时也不得越界，实得 ${resolved}`);
  // 显式钉 OPENCODE_CONFIG → configPath 直接返回（连存在性检查都不做）。
  const { env } = ocSandboxEnv('resolve');
  assert.equal(opencode.configPath(env), env.OPENCODE_CONFIG);
  assert.equal(opencode.configPath({ ...env, OPENCODE_CONFIG: '/nowhere/x.json' }), '/nowhere/x.json');
});

test('opencode add/importApp 落盘收敛在沙箱内：越界写回归闸', () => {
  const { dir, env } = ocSandboxEnv('isolated', { KHY_EXTERNAL_APP_IMPORT: 'true' });
  // add() 落盘必须在沙箱内（「测试写到了被测单元之外」的判据本体）。
  const added = opencode.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-iso-123456', endpoint: 'https://api.deepseek.com/v1' }, env);
  assert.ok(inside(dir, added.file), `add() 落盘必须在沙箱内，实得 ${added.file}`);
  assert.equal(added.file, env.OPENCODE_CONFIG);
  // 被测入口 importer 读到的必须是同一份沙箱配置（不是真实机器/仓库里的那份）。
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'opencode' }, env, { registrar: reg });
  assert.equal(res.imported[0].poolKey, 'opencode-deepseek');
  assert.equal(reg.calls.register[0].keyInput, 'sk-iso-123456');
  // 沙箱内只应有唯一一份落盘（除 OPENCODE_CONFIG 外无其它文件）。
  assert.deepStrictEqual(listFiles(dir), [env.OPENCODE_CONFIG]);
});

// ── discover:脱敏视图 ──────────────────────────────────────────────────────────
test('discover: returns masked display view with hasKey', () => {
  const { env } = ocSandboxEnv('disc');
  opencode.add({ provider: 'deepseek', model: 'deepseek-v4-flash', apiKey: 'sk-disc-abcdef123', endpoint: 'https://api.deepseek.com/v1' }, env);
  const res = importer.discover('opencode', env);
  assert.equal(res.success, true);
  assert.equal(res.providers[0].id, 'deepseek');
  assert.equal(res.providers[0].hasKey, true);
  assert.ok(!JSON.stringify(res).includes('sk-disc-abcdef123'));
  assert.equal(res.providers[0].defaultModel, 'deepseek-v4-flash');
});

// ── unsupported app ────────────────────────────────────────────────────────────
test('importApp: unsupported app fails soft', () => {
  const reg = spyRegistrar();
  const res = importer.importApp({ app: 'notanapp' }, { KHY_EXTERNAL_APP_IMPORT: 'true' }, { registrar: reg });
  assert.equal(res.success, false);
  assert.match(res.error, /不支持/);
});
