'use strict';

/**
 * agentModelProjection — 外部智能体模型投影（opencode / claude-code）单测。
 *
 * 本文件 2026-11-23 重写（原内容因编码腐坏被 quarantine 成空壳）。重写动因：
 * T-054 项③ + R4 迁移死 bug——`require('../externalApps/<module>')` 在 R4 结构迁移后恒
 * MODULE_NOT_FOUND，而 fail-soft 把两家都咽成 0 条投影：用户侧是「50 条 (opencode·*)
 * 投影行在 TUI 和桌面两边一起消失」，且空壳测试无人红。故这里用**注入式临时配置**
 * （CLAUDE_CONFIG_DIR / OPENCODE_CONFIG 指到 tmp）钉住：
 *   ① discover() 对 opencode/claudecode 双双返回投影行、且无 source 级 error
 *      （require 路径再烂 → 这里必红）；
 *   ② 标签形态 `<模型>(<来源>·<池>)`：命中同一模型名的不同来源可辨识（T-054 项③）；
 *   ③ claudecode 走字面 ANTHROPIC_* env 时池令牌取 endpoint 主机名（协议名 'anthropic'
 *      不是池，正是「阶跃模型标了 (claude)」错觉的同类）；走 <P>_* 命名空间时用 provider id；
 *   ④ 门控 KHY_AGENT_MODEL_PROJECTION 默认开、显式 0/false/off/no 关；
 *   ⑤ 投影条目 value 指向对应 gateway 适配器（claude / opencode），model 为可调用形态。
 *
 * 可在 jest(describe/test/expect)与 `node --test` 双跑(下方 shim)。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/* ── jest-or-node:test shim ─────────────────────────────────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const nodeTest = require('node:test');
  const assert = require('node:assert');
  _describe = nodeTest.describe;
  _test = nodeTest.test;
  _expect = (actual) => ({
    toBe: (exp) => assert.strictEqual(actual, exp),
    toEqual: (exp) => assert.deepStrictEqual(actual, exp),
    toContain: (sub) => assert.ok(String(actual).includes(sub), `expected to contain: ${sub}`),
    toMatch: (re) => assert.match(String(actual), re),
    toBeTruthy: () => assert.ok(actual),
    toBeFalsy: () => assert.ok(!actual),
  });
}

const proj = require('../../../src/services/gateway/agentModelProjection');

/** 建一个临时配置目录，返回路径；调用方负责 finally 里 rmdir。 */
function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `khy-proj-${tag}-`));
}

/** 写 claudecode 的 settings.json（CLAUDE_CONFIG_DIR 指向的目录）。 */
function writeClaudeConfig(dir, envBlock) {
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ env: envBlock }, null, 2));
}

/** 写 opencode 的 opencode.json（OPENCODE_CONFIG 显式指向文件）。 */
function writeOpenCodeConfig(file, doc) {
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}

const CLAUDE_LITERAL = {
  ANTHROPIC_BASE_URL: 'https://api.stepfun.com/step_plan',
  ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_MODEL: 'step-5-preview',
};
const CLAUDE_NAMESPACED = {
  STEPFUN_API_KEY: 'test-key-not-real',
  STEPFUN_BASE_URL: 'https://api.stepfun.com/v1',
  ANTHROPIC_MODEL: 'step-5-preview',
};
const OPENCODE_DOC = {
  model: 'agnes/agnes-video-2.5',
  provider: {
    agnes: {
      models: { 'agnes-video-2.5': { name: 'Agnes Video 2.5' } },
      options: { baseURL: 'https://api.agnes.example/v1', apiKey: 'k' },
    },
    stepfun: {
      models: { 'step-5-preview': { name: 'Step 5 Preview' } },
      options: { apiKey: 'k' },
    },
  },
};

_describe('agentModelProjection — discover() 对两家都返回投影行（R4 require 修复回归锁）', () => {
  _test('claudecode(字面 ANTHROPIC_* env)：1 行、无 error、池=endpoint 主机名', () => {
    const dir = tmpDir('cc');
    try {
      writeClaudeConfig(dir, CLAUDE_LITERAL);
      const r = proj.discover({ CLAUDE_CONFIG_DIR: dir });
      _expect(r.ok).toBe(true);
      _expect(r.models.length).toBe(1);
      for (const s of r.sources) {
        _expect(s.error).toBeFalsy();
      }
      const m = r.models[0];
      _expect(m.source).toBe('claudecode');
      _expect(m.adapter).toBe('claude');
      _expect(m.model).toBe('step-5-preview');
      // 池令牌 = endpoint 主机名（'anthropic' 是协议命名空间,不是池——T-054 项③）。
      _expect(m.name).toBe('step-5-preview(claudecode·api.stepfun.com)');
      _expect(m.provider).toBe('anthropic');
      _expect(m.protocol).toBe('anthropic');
      _expect(m.hasKey).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  _test('claudecode(<P>_* 命名空间 env)：池令牌 = provider id', () => {
    const dir = tmpDir('ccns');
    try {
      writeClaudeConfig(dir, CLAUDE_NAMESPACED);
      const r = proj.discover({ CLAUDE_CONFIG_DIR: dir });
      _expect(r.ok).toBe(true);
      _expect(r.models.length).toBe(1);
      _expect(r.models[0].name).toBe('step-5-preview(claudecode·stepfun)');
      _expect(r.models[0].provider).toBe('stepfun');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  _test('opencode：N 行、无 error、可调用模型为 provider/model', () => {
    const dir = tmpDir('oc');
    try {
      const cfg = path.join(dir, 'opencode.json');
      writeOpenCodeConfig(cfg, OPENCODE_DOC);
      // CLAUDE_CONFIG_DIR 也指到不存在的临时路径:否则 claudecode 源会回落读本机
      // ~/.claude/settings.json,把用户真实配置泄进测试读数(隔离必须两家都做)。
      const r = proj.discover({
        OPENCODE_CONFIG: cfg,
        CLAUDE_CONFIG_DIR: path.join(dir, 'no-cc'),
      });
      _expect(r.ok).toBe(true);
      for (const s of r.sources) {
        _expect(s.error).toBeFalsy();
      }
      _expect(r.models.length).toBe(2);
      const agnes = r.models.find((m) => m.model === 'agnes/agnes-video-2.5');
      _expect(agnes).toBeTruthy();
      _expect(agnes.adapter).toBe('opencode');
      _expect(agnes.name).toBe('agnes-video-2.5(opencode·agnes)');
      _expect(agnes.protocol).toBe('openai');
      const sf = r.models.find((m) => m.model === 'stepfun/step-5-preview');
      _expect(sf).toBeTruthy();
      _expect(sf.name).toBe('step-5-preview(opencode·stepfun)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  _test('同一模型名两家命中 → 标签可辨识（T-054 项③ 消歧位）', () => {
    const ccDir = tmpDir('cc2');
    const ocDir = tmpDir('oc2');
    try {
      writeClaudeConfig(ccDir, CLAUDE_LITERAL);
      const cfg = path.join(ocDir, 'opencode.json');
      writeOpenCodeConfig(cfg, OPENCODE_DOC);
      const r = proj.discover({ CLAUDE_CONFIG_DIR: ccDir, OPENCODE_CONFIG: cfg });
      const sameName = r.models.filter((m) => String(m.model).endsWith('step-5-preview'));
      _expect(sameName.length).toBe(2);
      const names = sameName.map((m) => m.name).sort();
      _expect(names).toEqual([
        'step-5-preview(claudecode·api.stepfun.com)',
        'step-5-preview(opencode·stepfun)',
      ]);
      // 两个 value 也不同：路由目标分别是 claude 适配器与 opencode 适配器。
      const values = sameName.map((m) => `${m.adapter}/${m.model}`).sort();
      _expect(values).toEqual(['claude/step-5-preview', 'opencode/stepfun/step-5-preview']);
    } finally {
      fs.rmSync(ccDir, { recursive: true, force: true });
      fs.rmSync(ocDir, { recursive: true, force: true });
    }
  });

  _test('两家都没配置 → ok:true 且 0 行（不抛、不假报）', () => {
    const dir = tmpDir('none');
    try {
      const r = proj.discover({
        CLAUDE_CONFIG_DIR: path.join(dir, 'no-such-cc'),
        OPENCODE_CONFIG: path.join(dir, 'no-such-oc.json'),
      });
      _expect(r.ok).toBe(true);
      _expect(r.models.length).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

_describe('agentModelProjection — 门控', () => {
  _test('缺省 → 开（discover ok:true）', () => {
    _expect(proj.isEnabled({})).toBe(true);
    const dir = tmpDir('gate');
    try {
      writeClaudeConfig(dir, CLAUDE_LITERAL);
      _expect(proj.discover({ CLAUDE_CONFIG_DIR: dir }).ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  _test('显式 0/false/off/no → 关：discover 返 ok:false + 说明，0 行', () => {
    for (const off of ['0', 'false', 'off', 'no']) {
      const r = proj.discover({ KHY_AGENT_MODEL_PROJECTION: off });
      _expect(r.ok).toBe(false);
      _expect(r.enabled).toBe(false);
      _expect(r.models.length).toBe(0);
      _expect(r.error).toContain('KHY_AGENT_MODEL_PROJECTION');
    }
  });
});

_describe('agentModelProjection — _poolToken 纯叶子', () => {
  _test('非 anthropic 的 provider id 原样当池令牌', () => {
    _expect(proj._poolToken('agnes', 'https://api.agnes.example/v1')).toBe('agnes');
    _expect(proj._poolToken('stepfun', '')).toBe('stepfun');
  });
  _test('anthropic(字面 ANTHROPIC_* 的协议名) + endpoint → 主机名', () => {
    _expect(proj._poolToken('anthropic', 'https://api.stepfun.com/step_plan')).toBe(
      'api.stepfun.com'
    );
    _expect(proj._poolToken('anthropic', 'https://relay.example:8443/v1')).toBe(
      'relay.example:8443'
    );
    _expect(proj._poolToken('anthropic', 'api.stepfun.com')).toBe('api.stepfun.com');
    _expect(proj._poolToken('ANTHROPIC', 'https://api.stepfun.com/x')).toBe('api.stepfun.com');
  });
  _test('anthropic 但无 endpoint → 退回协议名（不编造池）', () => {
    _expect(proj._poolToken('anthropic', '')).toBe('anthropic');
    _expect(proj._poolToken('anthropic', undefined)).toBe('anthropic');
    _expect(proj._poolToken('anthropic', '   ')).toBe('anthropic');
  });
});
