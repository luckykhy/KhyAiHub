'use strict';

/**
 * permissionJson.test.js — v2 权限契约的单一真源测试（node:test，共置）。
 *
 * 对应判据 A / B / C / D：
 *   A 一份 permission.json 表达三种语义（读某目录要授权 / 写某路径永远拒绝 /
 *     某条 npm 命令每次询问），三条判定结果均正确。
 *   B 非法条目（未知工具名、非法 kind、坏 glob、越权 actions）被明确拒绝并给出原因，
 *     不静默放行也不静默丢弃。
 *   C deny 优先于 allow/ask。
 *   D 迁移器幂等（同一份旧配置连跑两次结果一致；已是 v2 的不重复迁移）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const pj = require('./permissionJson');

/** 判据 A 的主角：一份最小可用 permission.json（脱敏，无任何真实凭据/路径）。 */
function sampleDoc() {
  return {
    version: 2,
    allow: [
      {
        tool_name: 'read_file',
        matcher: { kind: 'path', pattern: 'workspace/**', actions: ['read'] },
        note: '读工作区要授权（ask 由 deny/allow 之外的默认链路决定，这里只示范 allow 形状）',
      },
    ],
    ask: [
      { tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run *' } },
    ],
    deny: [
      {
        tool_name: 'write_file',
        matcher: { kind: 'path', pattern: 'secrets/**', actions: ['write'] },
      },
      { tool_name: 'write_file', matcher: { kind: 'path', pattern: 'secrets/**', actions: ['read'] } },
    ],
  };
}

test('词表与空契约形状', () => {
  assert.equal(pj.SCHEMA_VERSION, 2);
  assert.deepStrictEqual(pj.DECISIONS, ['allow', 'ask', 'deny']);
  assert.deepStrictEqual(pj.MATCHER_KINDS, ['command', 'path']);
  assert.deepStrictEqual(pj.PATH_ACTIONS, ['read', 'write', 'delete']);
  assert.deepStrictEqual(pj.emptyDoc(), { version: 2, allow: [], ask: [], deny: [] });
});

test('接线自检：permissionPolicy 的门真的能翻转（防 require 路径写错被 catch 吞掉）', () => {
  // 这条钉的是一个真实事故：isPermissionJsonEnabled() 第一版把
  // `require('../../../flagRegistry')` 写成 `../../flagRegistry`，解析到不存在的
  // `src/services/domain/flagRegistry`，被 try/catch 吞掉 ⇒ 门**永久为关**、零报错，
  // 而「门关时与开时行为一致」的测试照样全绿。
  //
  // 所以判据必须是**翻转**：把 env 设成 on，门必须真的读到 true。require 失败时
  // catch 返 false，与 flagRegistry 的 true 矛盾 → 红。本行自身的 require 没有
  // try/catch，路径不存在会直接 MODULE_NOT_FOUND，不会静默。
  // 路径同样走 D3 真身 utils/flagRegistry —— 走 src/services/flagRegistry 那个
  // 兼容 re-export 会多一条 D2→D1 跨域边（domain-direction 棘轮）。
  const policy = require('./index');
  const fr = require('../../../../utils/flagRegistry');

  assert.ok(fr.FLAGS.KHY_PERMISSION_JSON, 'KHY_PERMISSION_JSON 必须已登记进 flagRegistry');
  assert.equal(fr.isFlagEnabled('KHY_PERMISSION_JSON', {}), false, '默认关（一刀切红线）');

  const prev = process.env.KHY_PERMISSION_JSON;
  try {
    delete process.env.KHY_PERMISSION_JSON;
    assert.equal(policy.isPermissionJsonEnabled(), false, '默认必须关');

    process.env.KHY_PERMISSION_JSON = '1';
    assert.equal(fr.isFlagEnabled('KHY_PERMISSION_JSON', process.env), true, 'flagRegistry 应读到 on');
    assert.equal(
      policy.isPermissionJsonEnabled(),
      true,
      '门必须真的读到 on —— 若这里为 false，说明 isPermissionJsonEnabled 的 require 路径错了并被 catch 吞掉'
    );

    process.env.KHY_PERMISSION_JSON = 'off';
    assert.equal(policy.isPermissionJsonEnabled(), false, 'off 也要读得到');
  } finally {
    if (prev === undefined) delete process.env.KHY_PERMISSION_JSON;
    else process.env.KHY_PERMISSION_JSON = prev;
  }
});

// ── A ───────────────────────────────────────────────────────────────────
test('A：三种语义各自判定正确', () => {
  const doc = sampleDoc();

  // ① 读某目录 → allow 段命中
  const readOk = pj.evaluate(doc, {
    toolName: 'read_file',
    params: { file_path: 'workspace/src/a.js' },
  });
  assert.equal(readOk.decision, 'allow');
  assert.equal(readOk.section, 'allow');

  // ② 写某路径 → deny 段命中（即使 allow 段也有一条能匹配的形状，deny 优先）
  const writeDenied = pj.evaluate(doc, {
    toolName: 'write_file',
    params: { file_path: 'secrets/prod.env' },
  });
  assert.equal(writeDenied.decision, 'deny');
  assert.equal(writeDenied.section, 'deny');

  // ③ 某条 npm 命令 → ask 段命中
  const npmAsk = pj.evaluate(doc, {
    toolName: 'bash',
    params: { command: 'npm run build' },
  });
  assert.equal(npmAsk.decision, 'ask');
  assert.equal(npmAsk.section, 'ask');

  // 不命中任何规则 → decision:null（调用方落回既有链路，本模块不擅自放行）
  const miss = pj.evaluate(doc, { toolName: 'bash', params: { command: 'ls -la' } });
  assert.equal(miss.decision, null);
  assert.equal(miss.rule, null);
});

test('A：path matcher 的 actions 区分读/写 —— 同一路径读放行、写拒绝', () => {
  const doc = {
    version: 2,
    allow: [],
    ask: [],
    deny: [{ tool_name: 'fs', matcher: { kind: 'path', pattern: 'vault/**', actions: ['write', 'delete'] } }],
  };
  const read = pj.evaluate(doc, { toolName: 'fs', params: { path: 'vault/a.txt' }, ctx: { isReadOnly: true } });
  const write = pj.evaluate(doc, { toolName: 'fs', params: { path: 'vault/a.txt' } });
  assert.equal(read.decision, null, 'read 动作不在 deny 的 actions 里 → 不命中');
  assert.equal(write.decision, 'deny', 'write 动作命中 deny');
});

test('A：command matcher 对复合命令 fail-closed（不泛化到后半段）', () => {
  const doc = { version: 2, allow: [{ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run *' } }], ask: [], deny: [] };
  assert.equal(pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run build' } }).decision, 'allow');
  assert.equal(
    pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run build && rm -rf /' } }).decision,
    null,
    '复合命令绝不泛化'
  );
});

test('A：无 matcher 的规则只按工具名匹配', () => {
  const doc = { version: 2, allow: [{ tool_name: 'gitStatus' }], ask: [], deny: [] };
  assert.equal(pj.evaluate(doc, { toolName: 'gitStatus', params: { anything: 1 } }).decision, 'allow');
  assert.equal(pj.evaluate(doc, { toolName: 'gitDiff', params: {} }).decision, null);
});

test('A：tool_name "*" = 不限工具（迁移工具无关白名单用，本仓对 mcode 的显式小扩展）', () => {
  assert.equal(pj.ANY_TOOL, '*');
  const doc = { version: 2, allow: [{ tool_name: '*', matcher: { kind: 'path', pattern: 'docs/**', actions: ['read'] } }], ask: [], deny: [] };
  assert.equal(pj.evaluate(doc, { toolName: 'read_file', params: { file_path: 'docs/a.md' } }).decision, 'allow');
  assert.equal(pj.evaluate(doc, { toolName: 'Read', params: { file_path: 'docs/a.md' } }).decision, 'allow');
  assert.equal(pj.evaluate(doc, { toolName: 'write_file', params: { file_path: 'docs/a.md' } }).decision, null);
  // "*" 不参与「工具名是否已知」的校验
  const v = pj.validateRule({ tool_name: '*', matcher: { kind: 'path', pattern: 'a/**' } }, { knownTools: new Set(['read_file']) });
  assert.equal(v.ok, true, v.errors.join(' | '));
  assert.equal(v.toolNameKnown, null);
  // 但前缀通配（如 "bash*"）不引入——那会让未知工具名校验失去意义
  const v2 = pj.validateRule({ tool_name: 'bash*' }, { knownTools: new Set(['Bash']) });
  assert.equal(v2.ok, false);
  assert.ok(v2.errors.some((e) => e.includes('不在已知工具表')), v2.errors.join(' | '));
});

// ── B ───────────────────────────────────────────────────────────────────
test('B：未知工具名被拒绝并给出原因（注入了 knownTools 时）', () => {
  const r = pj.validateRule({ tool_name: 'redFile' }, { knownTools: new Set(['read_file', 'write_file']) });
  assert.equal(r.ok, false);
  assert.equal(r.toolNameKnown, false);
  assert.ok(r.errors.some((e) => e.includes('redFile') && e.includes('不在已知工具表')), r.errors.join(' | '));
});

test('B：合法工具名在 knownTools 里通过', () => {
  const r = pj.validateRule(
    { tool_name: 'read_file', matcher: { kind: 'path', pattern: 'a/**' } },
    { knownTools: new Set(['read_file']) }
  );
  assert.equal(r.ok, true);
  assert.equal(r.toolNameKnown, true);
  assert.deepStrictEqual(r.errors, []);
});

test('B：没注入 knownTools 时不断言工具名未知（toolNameKnown 为 null）', () => {
  const r = pj.validateRule({ tool_name: 'whatever' });
  assert.equal(r.ok, true, '结构性合法就该过');
  assert.equal(r.toolNameKnown, null);
});

test('B：非法 kind 被拒绝', () => {
  const r = pj.validateRule({ tool_name: 'bash', matcher: { kind: 'regex', pattern: 'x' } });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('matcher.kind') && e.includes('非法')), r.errors.join(' | '));
});

test('B：坏 glob 被拒绝（不是等到匹配时才炸）', () => {
  // `[` 未闭合：按 glob 惯例非法；且本仓 glob 引擎把它当**字面字符**，
  // 所以它能编译成功、却会去匹配字面量 "npm run [unclosed" —— 一条永不命中的
  // deny。必须在校验期就拒掉，不能等匹配期。
  const r = pj.validateRule({ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run [unclosed' } });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('字符类') && e.includes('当字面字符')), r.errors.join(' | '));

  // 合法 glob 照过
  assert.equal(pj.validateRule({ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run *' } }).ok, true);
  assert.equal(pj.validateRule({ tool_name: 'fs', matcher: { kind: 'path', pattern: 'a/**/b?.txt' } }).ok, true);

  // checkGlob 直接测：换行/NUL 也拒
  assert.equal(pj.checkGlob('a\nb').ok, false);
  assert.equal(pj.checkGlob('a\0b').ok, false);
  assert.doesNotThrow(() => pj.checkGlob(''));
  assert.equal(pj.checkGlob('**/*.js').ok, true);
});

test('B：越权 actions 被拒绝（含 command matcher 带 actions 与越界值两类）', () => {
  // ① command matcher 带 actions —— 无法执行的越权声明
  const a = pj.validateRule({ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm *', actions: ['read'] } });
  assert.equal(a.ok, false);
  assert.ok(a.errors.some((e) => e.includes('只对 kind="path" 有意义')), a.errors.join(' | '));

  // ② path matcher 带越界 action
  const b = pj.validateRule({ tool_name: 'fs', matcher: { kind: 'path', pattern: 'a/**', actions: ['read', 'chmod'] } });
  assert.equal(b.ok, false);
  assert.ok(b.errors.some((e) => e.includes('越权值')), b.errors.join(' | '));

  // ③ 空 actions 数组
  const c = pj.validateRule({ tool_name: 'fs', matcher: { kind: 'path', pattern: 'a/**', actions: [] } });
  assert.equal(c.ok, false);
  assert.ok(c.errors.some((e) => e.includes('非空数组')), c.errors.join(' | '));
});

test('B：缺 tool_name / 空 pattern / 未知字段都被拒绝', () => {
  assert.equal(pj.validateRule({}).ok, false);
  assert.ok(pj.validateRule({ tool_name: 'bash' }).ok);
  assert.equal(pj.validateRule({ tool_name: 'bash', matcher: { kind: 'command' } }).ok, false);
  const u = pj.validateRule({ tool_name: 'bash', decision: 'allow' });
  assert.equal(u.ok, false, 'decision 是段级概念，写在规则里是未知字段');
  assert.ok(u.errors.some((e) => e.includes('未知字段 "decision"')), u.errors.join(' | '));
});

test('B：整份文档校验 —— version 错/缺段/段非数组都被点名', () => {
  const bad = pj.validatePermissionJson({ version: 1, allow: [], ask: [] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('version 必须是 2')));
  assert.ok(bad.errors.some((e) => e.includes('缺少 "deny" 段')));

  const notArr = pj.validatePermissionJson({ version: 2, allow: {}, ask: [], deny: [] });
  assert.equal(notArr.ok, false);
  assert.ok(notArr.errors.some((e) => e.includes('"allow" 段必须是数组')));

  const good = pj.validatePermissionJson(sampleDoc());
  assert.equal(good.ok, true, good.errors.join(' | '));
  assert.deepStrictEqual(good.stats, { allow: 1, ask: 1, deny: 2 });
});

test('B：非法规则永不命中（fail-closed，不是静默放行）', () => {
  const doc = { version: 2, allow: [{ tool_name: 'bash', matcher: { kind: 'nope', pattern: 'npm *' } }], ask: [], deny: [] };
  assert.equal(pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run build' } }).decision, null);
});

// ── C ───────────────────────────────────────────────────────────────────
test('C：deny 优先于 ask 与 allow（同一条调用被多段命中时）', () => {
  const doc = {
    version: 2,
    allow: [{ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm *' } }],
    ask: [{ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run *' } }],
    deny: [{ tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run build' } }],
  };
  const r = pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run build' } });
  assert.equal(r.decision, 'deny');
  assert.equal(r.section, 'deny');
  // 只命中 allow+ask（不碰 deny 的那条）→ ask 优先于 allow
  const r2 = pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run dev' } });
  assert.equal(r2.decision, 'ask');
  // 只命中 allow
  const r3 = pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm install' } });
  assert.equal(r3.decision, 'allow');
});

test('C：deny 段的顺序不影响结论（deny 之间先命中先返回，但都导向 deny）', () => {
  const doc = {
    version: 2,
    allow: [],
    ask: [],
    deny: [
      { tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run *' } },
      { tool_name: 'bash', matcher: { kind: 'command', pattern: 'npm run build' } },
    ],
  };
  assert.equal(pj.evaluate(doc, { toolName: 'bash', params: { command: 'npm run build' } }).decision, 'deny');
});

// ── D ───────────────────────────────────────────────────────────────────
test('D：迁移器幂等 —— 连跑两次是固定点', () => {
  const legacy = {
    storePatternRules: [
      { toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' },
      { toolName: 'Bash', pattern: 'git push *', decision: 'deny', scope: 'forever' },
      { toolName: 'read_file', pattern: 'workspace/**', decision: 'allow', scope: 'session' },
    ],
    rules: [{ toolName: 'write_file', pattern: 'secrets/**', decision: 'deny', scope: 'persistent' }],
  };
  const { first, second, stable } = pj.migrateTwice(legacy);
  assert.equal(stable, true, '同一份旧配置连跑两次必须得到同一份 v2');
  assert.equal(first.version, 2);
  assert.equal(first.allow.length, 2);
  assert.equal(first.deny.length, 2);
  assert.equal(first.ask.length, 0);
});

test('D：已是 v2 的输入不重复迁移', () => {
  const v2 = sampleDoc();
  const r = pj.migrateLegacy(v2);
  assert.equal(r.migrated, 0);
  assert.strictEqual(r.doc, v2, '原样返回，不复制不重排');
  assert.equal(r.idempotent, true);
});

test('D：迁移后每一条都通过校验（迁移不许产出非法规则）', () => {
  const legacy = {
    storePatternRules: [
      { toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' },
      { toolName: 'Bash', pattern: 'git push *', decision: 'deny', scope: 'forever' },
      { toolName: 'read_file', pattern: 'workspace/**', decision: 'allow', scope: 'session' },
    ],
  };
  const { doc } = pj.migrateLegacy(legacy);
  const v = pj.validatePermissionJson(doc);
  assert.equal(v.ok, true, v.errors.join(' | '));
  assert.equal(v.stats.allow, 2);
  assert.equal(v.stats.deny, 1);
});

test('D：URL 白名单不硬迁，逐条记进 skipped 并说明原因', () => {
  const r = pj.migrateLegacy({
    policy: { network: { urlWhitelist: ['*.github.com', 'https://api.example.com/*'] } },
  });
  assert.equal(r.migrated, 0, 'URL 白名单在 v2 里没有对应 matcher，不硬迁');
  assert.equal(r.skipped.length, 2);
  for (const s of r.skipped) {
    assert.ok(s.reason.includes('只有 command/path'), s.reason);
  }
});

test('D：路径白名单迁成 allow + actions:[verb]（读/写/delete 不混）', () => {
  const r = pj.migrateLegacy({
    policy: {
      filesystem: {
        readWhitelist: ['docs/**'],
        writeWhitelist: ['src/**'],
        deleteWhitelist: [],
        pathWhitelist: ['tmp/**'],
      },
    },
  });
  assert.equal(r.doc.allow.length, 3);
  const read = r.doc.allow.find((x) => x.matcher.pattern === 'docs/**');
  assert.deepStrictEqual(read.matcher.actions, ['read']);
  const write = r.doc.allow.find((x) => x.matcher.pattern === 'src/**');
  assert.deepStrictEqual(write.matcher.actions, ['write']);
  const all = r.doc.allow.find((x) => x.matcher.pattern === 'tmp/**');
  assert.equal(all.matcher.actions, undefined, 'pathWhitelist 不带 actions（不限动词）');
});

test('D：未知 decision 的旧规则进 skipped，不静默丢弃', () => {
  const r = pj.migrateLegacy({ storePatternRules: [{ toolName: 'x', pattern: 'y', decision: 'maybe' }] });
  assert.equal(r.migrated, 0);
  assert.equal(r.skipped.length, 1);
  assert.ok(r.skipped[0].reason.includes('未知 decision'));
});

test('坏入参全线不抛', () => {
  assert.doesNotThrow(() => pj.evaluate(null, null));
  assert.doesNotThrow(() => pj.evaluate({}, { toolName: 'x' }));
  assert.doesNotThrow(() => pj.matchRule(null, null));
  assert.doesNotThrow(() => pj.matchRule({ tool_name: 'x', matcher: { kind: 'path' } }, { toolName: 'x' }));
  assert.doesNotThrow(() => pj.validateRule(null));
  assert.doesNotThrow(() => pj.validatePermissionJson(null));
  assert.doesNotThrow(() => pj.migrateLegacy(null));
  assert.doesNotThrow(() => pj.migrateLegacy({ storePatternRules: [null, 1, 'x'] }));
  assert.equal(pj.evaluate(null, null).decision, null);
  assert.equal(pj.migrateLegacy(null).migrated, 0);
});

test('deriveAction 与既有 read/write/delete 白名单同口径', () => {
  assert.equal(pj.deriveAction('Read', { file_path: 'a' }, {}), 'read');
  assert.equal(pj.deriveAction('Write', { file_path: 'a' }, {}), 'write');
  assert.equal(pj.deriveAction('delete_file', { file_path: 'a' }, {}), 'delete');
  assert.equal(pj.deriveAction('bash', { command: 'ls' }, {}), null);
});

// ── E ── 服务器维度（mcp_server）────────────────────────────────────────
test('E：带 mcp_server 的规则校验通过并可匹配', () => {
  const rule = {
    tool_name: 'mcp__search',
    mcp_server: 'search',
    matcher: { kind: 'command', pattern: 'query *' },
  };
  const v = pj.validateRule(rule);
  assert.equal(v.ok, true, v.errors.join(' | '));

  const doc = { version: 2, allow: [rule], ask: [], deny: [] };
  // 同服务器 + 同命令 → 命中
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__search', params: { command: 'query hi' }, mcpServer: 'search' }).decision,
    'allow'
  );
  // 不同服务器 → 不命中
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__search', params: { command: 'query hi' }, mcpServer: 'other' }).decision,
    null
  );
  // 调用方缺失 mcpServer → fail-closed 不命中（绝不退化成「不限服务器」）
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__search', params: { command: 'query hi' } }).decision,
    null
  );
});

test('E：同一工具在不同服务器上命中不同规则', () => {
  const doc = {
    version: 2,
    allow: [{ tool_name: 'mcp__tool', mcp_server: 'alpha', matcher: { kind: 'command', pattern: 'run *' } }],
    ask: [],
    deny: [{ tool_name: 'mcp__tool', mcp_server: 'beta', matcher: { kind: 'command', pattern: 'run *' } }],
  };
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__tool', params: { command: 'run x' }, mcpServer: 'alpha' }).decision,
    'allow'
  );
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__tool', params: { command: 'run x' }, mcpServer: 'beta' }).decision,
    'deny'
  );
  // 未登记的服务器 → 不命中
  assert.equal(
    pj.evaluate(doc, { toolName: 'mcp__tool', params: { command: 'run x' }, mcpServer: 'gamma' }).decision,
    null
  );
});

test('E：mcp_server 必须是非空字符串；mcp_server 之外的未知字段仍被拒绝', () => {
  assert.equal(pj.validateRule({ tool_name: 'x', mcp_server: '' }).ok, false, '空串非法');
  assert.equal(pj.validateRule({ tool_name: 'x', mcp_server: 5 }).ok, false, '非字符串非法');
  assert.equal(pj.validateRule({ tool_name: 'x', mcp_server: 'alpha' }).ok, true, '合法服务器名通过');

  const u = pj.validateRule({ tool_name: 'x', server: 'y' });
  assert.equal(u.ok, false);
  assert.ok(u.errors.some((e) => e.includes('未知字段 "server"')), u.errors.join(' | '));
});

test('E：原型污染危险键名被拒绝（不是静默保留）', () => {
  for (const k of ['__proto__', 'constructor', 'prototype']) {
    // JSON.parse 会把 `__proto__` 建成**自有**可枚举键，正是要防的形态。
    const rule = JSON.parse(`{"tool_name":"x","${k}":{}}`);
    const r = pj.validateRule(rule);
    assert.equal(r.ok, false, `${k} 必须被拒绝`);
    assert.ok(r.errors.some((e) => e.includes('原型污染防护')), r.errors.join(' | '));
  }
});

test('E：legacy 规则无 mcp_server 时字节形状不变；带则双向保留', () => {
  const legacy = { toolName: 'Bash', pattern: 'npm run *', decision: 'allow', scope: 'forever' };
  const v2 = pj.fromLegacyPatternRule(legacy);
  assert.equal(
    Object.prototype.hasOwnProperty.call(v2, 'mcp_server'),
    false,
    '无服务器维度不得凭空造键（否则旧规则字节形状改变）'
  );
  const back = pj.toLegacyPatternRule(v2);
  assert.equal(Object.prototype.hasOwnProperty.call(back, 'mcp_server'), false);

  const scoped = { ...legacy, mcp_server: 'search' };
  const v2s = pj.fromLegacyPatternRule(scoped);
  assert.equal(v2s.mcp_server, 'search');
  const backs = pj.toLegacyPatternRule(v2s);
  assert.equal(backs.mcp_server, 'search');
});
