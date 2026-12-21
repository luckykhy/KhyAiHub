'use strict';

/**
 * aiGatewayStability.regression.test.js — AI Gateway 稳定性专项回归。
 *
 * 三条真实 bug 的锁定 + 用户验收清单里尚未被既有套件独立覆盖的条目:
 *   1. Retry Manager:429 尊重 Retry-After;401/403 一律不重试(差异化故障转移)。
 *   2. Circuit Breaker:HALF_OPEN 能累积到 successThreshold 后 CLOSED(不再死锁)。
 *   3. Streaming Handler:无换行尾帧里的 tool_calls / thinking / usage 不丢事件。
 *   4. 每种协议独立适配测试:openai / anthropic / codewhisperer / responses /
 *      gemini 各自保留本协议的特殊参数(不被其它协议污染)。
 *   5. 取消请求:abort 后 SSE 解析器的监听器/流被释放,不再产生尾帧回调。
 *   6. Token usage:源样透传,不伪造、不重复累加。
 *
 * 全部用 node:test;禁止 skip / 降低断言。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const {
  retryWithBackoff: adapterRetry,
  parseRetryAfterMs,
  extractRetryAfterHeader,
} = require('../../src/services/gateway/adapters/_retryWithBackoff');
const { CircuitBreaker } = require('../../src/services/circuitBreaker');
const { parseOpenAISseStream } = require('../../src/services/gateway/adapters/_openaiSseStream');
const { createProtocolHandler } = require('../../src/services/gateway/adapters/_protocolPipeline');

// ── 1. Retry Manager ──────────────────────────────────────────────────────

test('Retry Manager:429 带 Retry-After 时等待服务端指令而非本地退避', async () => {
  let attempts = 0;
  const started = Date.now();
  await adapterRetry(
    async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('rate limited');
        err.status = 429;
        err.headers = { 'retry-after': '1' };
        throw err;
      }
      return 'ok';
    },
    { maxAttempts: 2, baseDelayMs: 50, maxDelayMs: 200 }
  );
  const elapsed = Date.now() - started;
  assert.equal(attempts, 2);
  // 1s 的 Retry-After 不得被 maxDelayMs=200 截短。
  assert.ok(elapsed >= 950, `Retry-After 被截短: ${elapsed}ms`);
});

test('Retry Manager:401/403 不可重试(差异化故障转移,不与 429/5xx 同策略)', async () => {
  const {
    isTransientError,
  } = require('../../src/services/gateway/adapters/_retryWithBackoff');
  assert.equal(isTransientError({ status: 401 }), false);
  assert.equal(isTransientError({ status: 403 }), false);
  assert.equal(isTransientError({ status: 429 }), true);
  assert.equal(isTransientError({ status: 503 }), true);

  // 默认分类器下 401 第一次就抛出,绝不产生第二次调用。
  let calls = 0;
  await assert.rejects(
    adapterRetry(
      async () => {
        calls += 1;
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      },
      { maxAttempts: 5, baseDelayMs: 1 }
    ),
    /Unauthorized/
  );
  assert.equal(calls, 1, '默认分类器下 401 被重试了,存在重复扣费风险');
});

test('Retry Manager:extractRetryAfterHeader 兼容 Headers/plain/nested', () => {
  assert.equal(extractRetryAfterHeader({ headers: { 'Retry-After': '7' } }), '7');
  assert.equal(extractRetryAfterHeader({ response: { headers: { 'retry-after': '9' } } }), '9');
  assert.equal(extractRetryAfterHeader({ headers: new Map([['retry-after', '11']]) }), '11');
  const fakeHeaders = { get: (n) => (n === 'retry-after' ? '13' : null) };
  assert.equal(extractRetryAfterHeader({ headers: fakeHeaders }), '13');
  assert.equal(parseRetryAfterMs('7'), 7000);
  assert.equal(parseRetryAfterMs('-1'), 0);
});

// ── 2. Circuit Breaker ────────────────────────────────────────────────────

test('Circuit Breaker:HALF_OPEN 累积到 successThreshold 后 CLOSED(默认 1 probe/2 success)', async () => {
  const cb = new CircuitBreaker('recovery', {
    failureThreshold: 1,
    resetTimeoutMs: 1,
    maxResetTimeoutMs: 100000,
    slidingWindowMs: 100000,
    // 用默认值:halfOpenMaxProbes=1, successThreshold=2 —— 死锁的触发条件。
  });
  await assert.rejects(cb.execute(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(cb.getStatus().state, 'open');
  await new Promise((r) => setTimeout(r, 5));

  await cb.execute(async () => 'probe-1');
  assert.equal(cb.getStatus().state, 'half_open');
  // 修复前:第二个探针会被 HALF_OPEN 的探针上限挡住并抛 CircuitBreakerOpenError。
  await cb.execute(async () => 'probe-2');
  assert.equal(cb.getStatus().state, 'closed', '断路器卡死在 HALF_OPEN 无法恢复');
});

test('Circuit Breaker:HALF_OPEN 探针失败立刻回到 OPEN 并退避', async () => {
  const cb = new CircuitBreaker('reopen', {
    failureThreshold: 1,
    resetTimeoutMs: 1,
    maxResetTimeoutMs: 100000,
    slidingWindowMs: 100000,
  });
  await assert.rejects(cb.execute(async () => { throw new Error('boom'); }), /boom/);
  await new Promise((r) => setTimeout(r, 5));
  await cb.execute(async () => 'ok');
  assert.equal(cb.getStatus().state, 'half_open');
  await assert.rejects(
    cb.execute(async () => { throw new Error('probe failed'); }),
    /probe failed/
  );
  assert.equal(cb.getStatus().state, 'open');
  assert.ok(cb.getStatus().resetTimeoutMs > 1, '探针失败后未按指数退避抬高重置时间');
});

// ── 3. Streaming Handler ──────────────────────────────────────────────────

test('Streaming:无换行尾帧的 tool_call + thinking + usage 不丢事件', async () => {
  const frame = {
    model: 'gpt-5',
    choices: [{
      delta: {
        reasoning_content: 'thinking-text',
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'doWork', arguments: '{"x":1}' } }],
      },
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  // 故意不加尾部换行 → 走 end-handler 的 buffer 路径。
  const stream = Readable.from([Buffer.from(`data: ${JSON.stringify(frame)}`)]);
  const chunks = [];
  const result = await parseOpenAISseStream(stream, (c) => chunks.push(c));

  assert.equal(result.toolUseBlocks.length, 1);
  assert.equal(result.toolUseBlocks[0].name, 'doWork');
  assert.deepEqual(result.toolUseBlocks[0].input, { x: 1 });
  assert.equal(result.thinking, 'thinking-text');
  assert.equal(result.model, 'gpt-5');
  assert.deepEqual(result.usage, frame.usage);
  const types = chunks.map((c) => c.type);
  assert.ok(types.includes('thinking'), '尾帧 thinking 事件丢失');
  assert.ok(types.includes('tool_use'), '尾帧 tool_use 事件丢失');
});

test('Streaming:尾部 Responses 事件同样不丢(经 Responses-over-OpenAI 管线)', async () => {
  const frames = [
    { type: 'response.output_text.delta', delta: 'hello ' },
    { type: 'response.output_text.delta', delta: 'world' },
  ].map((o) => `data: ${JSON.stringify(o)}`).join('\n');
  const stream = Readable.from([Buffer.from(frames)]); // 最后一帧无换行
  const result = await parseOpenAISseStream(stream, null);
  assert.equal(result.content, 'hello world');
});

// ── 4. 每种协议独立适配测试 ───────────────────────────────────────────────

const OPTIONS = {
  model: 'test-model',
  system: 'SYS',
  temperature: 0.3,
  topP: 0.9,
  max_tokens: 123,
  tools: [{ name: 'lookup', description: 'look it up', parameters: { type: 'object', properties: {} } }],
};

test('协议适配:OpenAI 保留 max_tokens/top_p/temperature/tools,stream_options 索取 usage', () => {
  const { body } = createProtocolHandler({ protocol: 'openai' }).buildRequestBody('hi', OPTIONS);
  assert.equal(body.model, 'test-model');
  assert.equal(body.max_tokens, 123);
  assert.equal(body.top_p, 0.9);
  assert.equal(body.temperature, 0.3);
  assert.equal(body.tools[0].function.name, 'lookup');
  assert.equal(body.stream_options.include_usage, true, '流式未索取 usage → token 统计缺失');
});

test('协议适配:Anthropic 保留 input_schema 形状与 system,不混入 OpenAI 字段', () => {
  const { body } = createProtocolHandler({ protocol: 'anthropic' }).buildRequestBody('hi', OPTIONS);
  assert.equal(body.max_tokens, 123);
  assert.equal(body.system, 'SYS');
  assert.equal(body.tools[0].name, 'lookup');
  assert.ok(body.tools[0].input_schema, 'Anthropic 工具缺少 input_schema');
  assert.equal(body.tools[0].function, undefined, 'OpenAI 字段污染了 Anthropic 工具');
  assert.equal(body.top_p, 0.9);
});

test('协议适配:CodeWhisperer 保留 modelId/工具规格与 system_context,工具配对正确', () => {
  const { conversationState } = createProtocolHandler({ protocol: 'codewhisperer' })
    .buildRequestBody('hi', OPTIONS);
  assert.ok(conversationState.currentMessage.userInputMessage.content.includes('<system_context>'));
  const ctx = conversationState.currentMessage.userInputMessage.userInputMessageContext;
  assert.equal(ctx.modelId, 'test-model');
  assert.equal(ctx.tools[0].toolSpecification.name, 'lookup');
  assert.ok(ctx.tools[0].toolSpecification.inputSchema.json, 'CW 工具缺少 inputSchema.json');
});

test('协议适配:Responses 保留 max_output_tokens/reasoning/tools,不混入 chat 字段', () => {
  const { body } = createProtocolHandler({ protocol: 'responses' })
    .buildRequestBody('hi', { ...OPTIONS, reasoningEffort: 'high', toolChoice: 'auto' });
  assert.equal(body.max_output_tokens, 123, 'Responses 未保留 max_output_tokens');
  assert.equal(body.reasoning.effort, 'high');
  assert.equal(body.tools[0].type, 'function');
  assert.equal(body.tools[0].name, 'lookup');
  assert.equal(body.instructions, 'SYS');
  assert.equal(body.messages, undefined, 'chat 字段污染了 Responses 输入');
});

test('协议适配:Gemini 保留 generationConfig/systemInstruction/functionDeclarations', () => {
  const { body } = createProtocolHandler({ protocol: 'gemini' }).buildRequestBody('hi', OPTIONS);
  assert.equal(body.generationConfig.maxOutputTokens, 123);
  assert.equal(body.generationConfig.topP, 0.9);
  assert.equal(body.generationConfig.temperature, 0.3);
  assert.equal(body.systemInstruction.parts[0].text, 'SYS');
  assert.equal(body.tools[0].functionDeclarations[0].name, 'lookup');
});

// ── 5. 取消请求正确释放资源 ──────────────────────────────────────────────

test('取消请求:abort 后不再处理尾帧,且不产生新的 onChunk', async () => {
  const controller = new AbortController();
  const chunks = [];
  const stream = new Readable({
    read() {
      // 数据到齐后先让解析器处理,再 abort;abort 之后推送的尾帧不得被消费。
      this.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }] })}\n`);
      controller.abort();
      this.push(`data: ${JSON.stringify({ choices: [{ delta: { content: 'after-abort' } }] })}`);
      this.push(null);
    },
  });
  await assert.rejects(
    parseOpenAISseStream(stream, (c) => chunks.push(c), { signal: controller.signal }),
    (err) => err && err.name === 'AbortError'
  );
  assert.ok(
    !chunks.some((c) => c.text === 'after-abort'),
    'abort 之后仍消费了尾帧,资源未正确释放'
  );
});

// ── 6. Token 统计不伪造、不重复计算 ──────────────────────────────────────

test('Token usage:JSON 响应 usage 原样透传,缺失时不伪造', () => {
  const handler = createProtocolHandler({ protocol: 'openai' });
  const withUsage = handler.parseJsonResponse({ choices: [{ message: { content: 'x' } }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } });
  assert.deepEqual(withUsage.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 });

  const withoutUsage = handler.parseJsonResponse({ choices: [{ message: { content: 'x' } }] });
  assert.equal(withoutUsage.usage, null, 'usage 缺失时伪造了统计');

  // 多次 usage 帧只取最后一帧(非累加),避免重复计算。
  const twoFrames = [
    { choices: [{ delta: { content: 'a' } }], usage: { prompt_tokens: 1 } },
    { choices: [{ delta: { content: 'b' } }], usage: { prompt_tokens: 9 } },
  ].map((o) => `data: ${JSON.stringify(o)}\n`).join('');
  return parseOpenAISseStream(Readable.from([Buffer.from(twoFrames)]), null).then((r) => {
    assert.deepEqual(r.usage, { prompt_tokens: 9 }, 'usage 被重复累加或未取最新帧');
  });
});
