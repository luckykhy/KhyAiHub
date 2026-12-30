'use strict';

/**
 * antiHallucinationSeam.test.js — 防幻觉两叶(factualClaimChecker / confidenceSpotCheck)
 * 接入两条 answerVerifier 收尾接缝的回归锁 + 验收探针(台账 T-016/017/018/019/022,
 * 第十四批);T-021 复核拦截化(硬确定性失败 → 警告块前置)端到端例与门控关金帧对比。
 *
 * 探针(任务验收 ④):
 *   ① 纯聊天缝(aiGateway generate):答复含「根据 src/不存在.md」→ 注记出现
 *      「未经核对」;真实文件+行号 → 不误报(逐字节不变);
 *   ② 含「已验证」且本轮无工具 → 置信度提醒;
 *   ③ 门控全关(KHY_ANSWER_VERIFIER + 两叶门)→ 答复逐字节不变;
 *   ④ agentic 缝(runToolUseLoop):有成功工具 → 「已验证」不提醒,引用编造仍注记;
 *      零工具轮次 → 提醒(叶子的 T-022 契约);门控关 → 无注记。
 * T-021 追加:
 *   ⑤ 纯聊天缝硬失败(数学散文代入不成立)→ ⚠ 警告块前置正文最前、正文原样保留、
 *      末尾注记仍在正文之后(单锚);KHY_VERIFY_INTERCEPT=0 → 金帧:content 逐字节
 *      等于「正文 + verifyAnswer 注记」(今日 APPEND 行为);
 *   ⑥ agentic 缝同⑤(finalResponse 拼装结果)。
 *
 * node:test 方言;KHY_DATA_HOME 打临时目录;mock 形状对齐 gateway/envPinValidator.test.js
 * 与 toolUseLoop.coreContracts.test.js。sessionId/userText 逐用例唯一(防 sessions.db
 * 跨轮状态泄漏造成假差异,T-012 黄金探针教训)。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

// 运行时数据隔离:先打临时目录再 require(仓库 node:test 惯例)。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antihalluc-seam-'));
process.env.KHY_DATA_HOME = TMP;

process.env.KHY_TASK_CAPABILITY_GATE = 'false';
process.env.KHY_EXEC_APPROVAL = 'off';
process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS = '1';
process.env.KHY_AUDIT_FIX_LOOP = 'false';

const gateway = require('../../src/services/gateway/aiGateway');
const lastVerifiedStore = require('../../src/services/gateway/lastVerifiedModelStore');
const answerVerifier = require('../../src/services/answerVerifier');
const toolCalling = require('../../src/services/toolCalling');
const toolUseLoop = require('../../src/services/toolUseLoop');

const MARKER = '【khyos 确定性复核】';

// ── 环境隔离(mock 形状对齐 gateway/envPinValidator.test.js)────────────────────

const ENV_KEYS = [
  'GATEWAY_PREFERRED_ADAPTER',
  'GATEWAY_PREFERRED_MODEL',
  'GATEWAY_PREFERRED_STRICT',
  'PROXY_MODEL_ROUTE_MAP',
  'GATEWAY_MODEL_ROUTE_MAP',
  'KHY_ENV_FILE',
  'KHY_ENV_SYNC_ROOT',
  'KHY_LAST_VERIFIED_MODEL_FILE',
  'GATEWAY_POOL_MAX_RETRIES',
  'GATEWAY_MAX_RETRY_DELAY_BUDGET_MS',
  'GATEWAY_COOLDOWN_SELF_HEAL_ENABLED',
  'KHY_ANSWER_VERIFIER',
  'KHY_FACTUAL_CLAIM_CHECK',
  'KHY_CONFIDENCE_SPOT_CHECK',
  'KHY_VERIFY_INTERCEPT',
];
let _savedEnv = null;

function saveEnv() {
  _savedEnv = {};
  for (const k of ENV_KEYS) {
    _savedEnv[k] = process.env[k];
  }
}

function restoreEnv() {
  if (!_savedEnv) {
    return;
  }
  for (const k of ENV_KEYS) {
    if (_savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = _savedEnv[k];
    }
  }
  _savedEnv = null;
  lastVerifiedStore._resetCache();
  gateway._envPinInvalidNotified = new Set();
}

function resetGateway() {
  gateway._initialized = true;
  gateway._initPromise = null;
  gateway._adapters = [];
  gateway._failoverOrderCache = null;
  gateway._adapterFailures = {};
  gateway._adapterLastError = {};
  gateway._envPinLeaseState = { key: '', count: 0, at: 0 };
  gateway._envPinInvalidNotified = new Set();
  delete gateway._envPinModelResolver;
}

function mkAdapter(key, impl, opts = {}) {
  const calls = { n: 0, args: [] };
  const { available = true, enabled = true } = opts;
  return {
    key,
    enabled,
    available,
    priority: 1,
    adapter: {
      detect: () => available,
      getStatus: () => ({ name: key, available, detail: 'ok' }),
      generate: async (...a) => {
        calls.n += 1;
        calls.args.push(a);
        return impl(...a);
      },
    },
    _calls: calls,
  };
}

/** 拉长答复到 ≥400 字符(toolUseLoop 交付结论判据),且 filler 不含任何探针触发词。 */
function padReply(base) {
  const filler = '以下是本轮结论的完整说明:系统按预期完成了处理,各步骤均正常推进,输出与预期一致。';
  let s = base;
  while (s.length < 420) {
    s += filler;
  }
  return s;
}

let _probeSeq = 0;
function uniqueUserText(tag) {
  _probeSeq += 1;
  return `antihalluc-${tag}-${Date.now()}-${_probeSeq}`;
}

// ── A. 纯聊天缝(aiGateway generate,actions:false)─────────────────────────────

test('A1 引用编造(根据 src/不存在.md)→ 注记出现「未经核对」', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    resetGateway();
    const reply = '根据 src/不存在.md 的说明,该配置默认开启。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('cite'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.match(r.content, /未经核对/);
    assert.match(r.content, /src\/不存在\.md/);
    assert.ok(r.content.includes(MARKER), '注记锚必须存在');
    assert.equal((r.content.match(new RegExp(MARKER, 'g')) || []).length, 1, '单锚,不双开注记段');
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A2 真实文件+行号(backend package.json:1)→ 核对通过,答复逐字节不变', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    resetGateway();
    const reply = '见 core/runtime/node/backend/package.json:1 的 name 字段,包描述从这里开始。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('realpath'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.equal(r.content, reply, '核对通过的答复不得被改动');
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A3 「已验证」自称且零工具 → 置信度提醒', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    resetGateway();
    const reply = '该方案已验证,可以放心使用。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('spot'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.match(r.content, /无对应成功工具调用/);
    assert.match(r.content, /已验证/);
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A4 引用编造 + 自称已验证同现 → 两个小节并入同一条 VERIFY_MARKER 注记', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    resetGateway();
    const reply = '根据 src/不存在.md 的说明,该配置默认开启。该方案已验证,可以放心使用。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('both'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.match(r.content, /未经核对/);
    assert.match(r.content, /无对应成功工具调用/);
    assert.equal((r.content.match(new RegExp(MARKER, 'g')) || []).length, 1, '合并后仍单锚');
    // T-021 拦截化:引用不存在(factualClaimChecker DEFINITE 硬档)→ ⚠ 警告块**前置**到
    // 正文最前(用户第一眼即见),正文原样保留(只前置警告、不改写正文),末尾注记仍在
    // 正文之后作审计痕迹;软信号(「已验证」自称)不升级,仍只进末尾注记。
    assert.ok(r.content.startsWith('⚠'), '硬失败警告块必须前置到正文最前');
    assert.ok(r.content.includes(reply), '拦截只前置警告,不得改写正文');
    assert.ok(r.content.indexOf(reply) < r.content.indexOf(MARKER), '正文在末尾注记之前');
    assert.match(r.content, /src\/不存在\.md/);
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A5 三门全关 → 答复逐字节不变(验收探针④)', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    process.env.KHY_ANSWER_VERIFIER = '0';
    process.env.KHY_FACTUAL_CLAIM_CHECK = '0';
    process.env.KHY_CONFIDENCE_SPOT_CHECK = '0';
    resetGateway();
    const reply = '根据 src/不存在.md 的说明,该配置默认开启。该方案已验证,可以放心使用。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('alloff'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.equal(r.content, reply, '门控全关必须逐字节回退');
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A6 answerVerifier 关但两叶门开 → 两叶仍独立产出注记(各自门控自治)', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    process.env.KHY_ANSWER_VERIFIER = '0';
    resetGateway();
    const reply = '根据 src/不存在.md 的说明,该配置默认开启。';
    gateway._adapters = [
      mkAdapter('api', async () => ({ success: true, content: reply, provider: 'api', adapter: 'api' })),
    ];
    const r = await gateway.generate(uniqueUserText('avoff'), { onChunk: () => {} });
    assert.equal(r.success, true);
    assert.match(r.content, /未经核对/);
    assert.ok(r.content.includes(MARKER));
  } finally {
    restoreEnv();
    resetGateway();
  }
});

// ── A7/A8. T-021 纯聊天缝端到端:硬失败拦截前置 + 门控关金帧 ──────────────────

test('A7 纯聊天缝硬失败(数学散文代入不成立)→ ⚠ 警告块前置、正文原样、注记留尾', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    resetGateway();
    const reply = '由 2x-3=7 得 x=2,因此该参数取 2。';
    gateway._adapters = [
      mkAdapter('api', async () => ({
        success: true,
        content: reply,
        provider: 'api',
        adapter: 'api',
      })),
    ];
    const r = await gateway.generate(uniqueUserText('intercept'), { onChunk: () => {} });
    assert.equal(r.success, true);
    // 警告块在正文最前(用户第一眼即见),且带确定性正确解。
    assert.ok(r.content.startsWith('⚠'), '硬失败警告块必须前置到正文最前');
    assert.match(r.content, /唯一解是 x=5/);
    // 正文原样保留(拦截只前置警告,不改写正文),末尾注记仍在正文之后作审计痕迹。
    assert.ok(r.content.includes(reply), '不得改写正文');
    assert.ok(r.content.indexOf(reply) < r.content.indexOf(MARKER), '正文在末尾注记之前');
    assert.match(r.content, /不满足该方程/);
    assert.equal(
      (r.content.match(new RegExp(MARKER, 'g')) || []).length,
      1,
      '警告块不重复开注记锚'
    );
  } finally {
    restoreEnv();
    resetGateway();
  }
});

test('A8 纯聊天缝 KHY_VERIFY_INTERCEPT=0 → 金帧:逐字节等于「正文+今日注记」', async () => {
  saveEnv();
  try {
    process.env.KHY_ENV_FILE = path.join(TMP, 'no-such.env');
    process.env.KHY_ENV_SYNC_ROOT = 'false';
    process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
    process.env.KHY_VERIFY_INTERCEPT = '0';
    resetGateway();
    const reply = '由 2x-3=7 得 x=2,因此该参数取 2。';
    gateway._adapters = [
      mkAdapter('api', async () => ({
        success: true,
        content: reply,
        provider: 'api',
        adapter: 'api',
      })),
    ];
    const r = await gateway.generate(uniqueUserText('intercept-off'), { onChunk: () => {} });
    assert.equal(r.success, true);
    // 金帧:门控关 → 无前置警告块,content === 正文 + verifyAnswer 末尾注记(今日行为)。
    const expectNote = answerVerifier.verifyAnswer({ answer: reply, actions: false, env: {} }).note;
    assert.ok(expectNote, '该答复应产生末尾注记(否则金帧无意义)');
    assert.equal(r.content, `${reply}${expectNote}`, '门控关必须逐字节回退今日 APPEND 行为');
    assert.ok(!r.content.startsWith('⚠'));
  } finally {
    restoreEnv();
    resetGateway();
  }
});

// ── B. agentic 缝(runToolUseLoop,actions:true + toolCallLog)──────────────────

test('B1 有成功工具 → 「已验证」有实据不提醒;引用编造仍注记;单锚', async () => {
  const savedToolCalling = toolCalling.executeTool;
  try {
    toolCalling.executeTool = async () => ({ success: true, output: 'no matches', results: [] });
    const reply = padReply('该方案已验证,可以放心使用。引用依据见 src/不存在.md 的说明。');
    let turn = 0;
    const chat = async () => {
      turn += 1;
      if (turn === 1) {
        return {
          reply: 'Let me check the repo first.',
          toolUseBlocks: [{ type: 'tool_use', id: 'ah1', name: 'glob', input: { pattern: 'src/**' } }],
          stopReason: 'tool_use',
          provider: 'mock',
          model: 'probe-mini',
        };
      }
      return { reply, stopReason: 'stop', provider: 'mock' };
    };
    const result = await toolUseLoop.runToolUseLoop(uniqueUserText('agentic-tool'), { chat, maxIterations: 4 });
    assert.ok(result && result.finalResponse, '循环应正常交付');
    assert.match(result.finalResponse, /未经核对/);
    assert.match(result.finalResponse, /src\/不存在\.md/);
    assert.doesNotMatch(result.finalResponse, /无对应成功工具调用/, '有成功工具背书,不得误提醒');
    assert.ok(result.finalResponse.includes(MARKER));
    assert.equal((result.finalResponse.match(new RegExp(MARKER, 'g')) || []).length, 1, '合并后仍单锚');
  } finally {
    toolCalling.executeTool = savedToolCalling;
  }
});

test('B2 零工具轮次 + 「已验证」自称 → 置信度提醒(T-022 盲区闭合)', async () => {
  const savedToolCalling = toolCalling.executeTool;
  try {
    toolCalling.executeTool = async () => ({ success: true, output: 'unused' });
    const reply = padReply('该方案已验证,可以放心使用。');
    const chat = async () => ({ reply, stopReason: 'stop', provider: 'mock' });
    const result = await toolUseLoop.runToolUseLoop(uniqueUserText('agentic-notool'), { chat, maxIterations: 4 });
    assert.ok(result && result.finalResponse, '循环应正常交付');
    assert.match(result.finalResponse, /无对应成功工具调用/);
    assert.match(result.finalResponse, /已验证/);
  } finally {
    toolCalling.executeTool = savedToolCalling;
  }
});

test('B3 三门全关(agentic)→ finalResponse 无复核注记', async () => {
  const savedToolCalling = toolCalling.executeTool;
  const saved = {};
  for (const k of ['KHY_ANSWER_VERIFIER', 'KHY_FACTUAL_CLAIM_CHECK', 'KHY_CONFIDENCE_SPOT_CHECK']) {
    saved[k] = process.env[k];
    process.env[k] = '0';
  }
  try {
    toolCalling.executeTool = async () => ({ success: true, output: 'unused' });
    const reply = padReply('根据 src/不存在.md 的说明,该配置默认开启。该方案已验证,可以放心使用。');
    const chat = async () => ({ reply, stopReason: 'stop', provider: 'mock' });
    const result = await toolUseLoop.runToolUseLoop(uniqueUserText('agentic-alloff'), { chat, maxIterations: 4 });
    assert.ok(result && result.finalResponse, '循环应正常交付');
    assert.equal(result.finalResponse.includes(MARKER), false, '门控全关必须无复核注记');
    assert.doesNotMatch(result.finalResponse, /未经核对/);
    assert.doesNotMatch(result.finalResponse, /无对应成功工具调用/);
  } finally {
    toolCalling.executeTool = savedToolCalling;
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = saved[k];
      }
    }
  }
});

test('B4 agentic 缝硬失败(数学散文 + 引用不存在)→ 警告块前置、正文原样、注记留尾', async () => {
  const savedToolCalling = toolCalling.executeTool;
  try {
    toolCalling.executeTool = async () => ({ success: true, output: 'unused' });
    const reply = padReply('由 2x-3=7 得 x=2,依据见 src/不存在.md 的说明。');
    const chat = async () => ({ reply, stopReason: 'stop', provider: 'mock' });
    const result = await toolUseLoop.runToolUseLoop(uniqueUserText('agentic-intercept'), {
      chat,
      maxIterations: 4,
    });
    assert.ok(result && result.finalResponse, '循环应正常交付');
    assert.ok(result.finalResponse.startsWith('⚠'), 'agentic 缝硬失败警告块必须前置');
    assert.match(result.finalResponse, /唯一解是 x=5/);
    assert.match(result.finalResponse, /src\/不存在\.md 在仓库核对基准内未找到/);
    assert.ok(result.finalResponse.includes(reply), '不得改写正文');
    assert.ok(
      result.finalResponse.indexOf(reply) < result.finalResponse.indexOf(MARKER),
      '正文在末尾注记之前(注记留作审计痕迹)'
    );
    assert.match(result.finalResponse, /不满足该方程/);
    assert.equal(
      (result.finalResponse.match(new RegExp(MARKER, 'g')) || []).length,
      1,
      '合并后仍单锚'
    );
  } finally {
    toolCalling.executeTool = savedToolCalling;
  }
});

test('B5 agentic 缝 KHY_VERIFY_INTERCEPT=0 → 金帧:finalResponse 逐字节回退今日行为', async () => {
  const savedToolCalling = toolCalling.executeTool;
  const saved = process.env.KHY_VERIFY_INTERCEPT;
  process.env.KHY_VERIFY_INTERCEPT = '0';
  try {
    toolCalling.executeTool = async () => ({ success: true, output: 'unused' });
    const reply = padReply('由 2x-3=7 得 x=2,结论如上。');
    const chat = async () => ({ reply, stopReason: 'stop', provider: 'mock' });
    const result = await toolUseLoop.runToolUseLoop(uniqueUserText('agentic-intercept-off'), {
      chat,
      maxIterations: 4,
    });
    assert.ok(result && result.finalResponse, '循环应正常交付');
    const expectNote = answerVerifier.verifyAnswer({
      answer: reply,
      toolCallLog: [],
      actions: true,
      env: {},
    }).note;
    assert.ok(expectNote, '该答复应产生末尾注记(否则金帧无意义)');
    assert.equal(
      result.finalResponse,
      `${reply}${expectNote}`,
      '门控关必须逐字节回退今日 APPEND 行为'
    );
    assert.ok(!result.finalResponse.startsWith('⚠'));
  } finally {
    toolCalling.executeTool = savedToolCalling;
    if (saved === undefined) {
      delete process.env.KHY_VERIFY_INTERCEPT;
    } else {
      process.env.KHY_VERIFY_INTERCEPT = saved;
    }
  }
});
