'use strict';

/**
 * multiFreeService.reasoningEcho400.test.js — 历史 assistant 缺 reasoning 的上游 400
 * 走「补齐思考回传」重试，而不是只剥 tools / 直接失败。
 *
 * 实测(2026-12-16):api.commandcode.ai 的 reflection/beam-contributor:free 对
 * 带一条无 reasoning 的 assistant 历史回 400
 *   `{"error":{"message":"The provider rejected this request.","type":"invalid_request_error"}}`
 * 同一模型单轮 200；补任意非空 reasoning（或 reasoning_content）后多轮/流式均 200。
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const MultiFreeService = require('../../src/services/multiFreeService');

const REAL_400 = {
  error: { message: 'The provider rejected this request.', type: 'invalid_request_error' },
};

describe('_withReasoningEcho — assistant 历史补 reasoning', () => {
  test('无 assistant 或所有 assistant 都已有 reasoning → 返回 null（不改请求体）', () => {
    assert.equal(
      MultiFreeService._withReasoningEcho({ messages: [{ role: 'user', content: 'hi' }] }),
      null
    );
    assert.equal(
      MultiFreeService._withReasoningEcho({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a', reasoning: '已保存的思考' },
        ],
      }),
      null
    );
    assert.equal(
      MultiFreeService._withReasoningEcho({
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'a', reasoning_content: 'deepseek 风格' },
        ],
      }),
      null
    );
    assert.equal(MultiFreeService._withReasoningEcho(null), null);
  });

  test('assistant 缺 reasoning → 用正文兜底补齐，且不修改入参', () => {
    const body = {
      model: 'reflection/beam-contributor:free',
      messages: [
        { role: 'user', content: '测试' },
        { role: 'assistant', content: '你好！我是小K。' },
        { role: 'user', content: '你是什么模型' },
      ],
    };
    const snapshot = JSON.stringify(body);
    const out = MultiFreeService._withReasoningEcho(body);
    assert.ok(out);
    assert.equal(JSON.stringify(body), snapshot, '入参必须保持原样');
    assert.equal(out.messages[1].reasoning, '你好！我是小K。');
    assert.equal(out.messages[0].reasoning, undefined);
    assert.equal(out.messages[2].reasoning, undefined);
  });

  test('优先回传保存过的 thinking / 内容块思考，而不是正文', () => {
    const withThinking = MultiFreeService._withReasoningEcho({
      messages: [
        { role: 'assistant', content: '正文', thinking: '原始思考原文' },
      ],
    });
    assert.equal(withThinking.messages[0].reasoning, '原始思考原文');

    const withBlocks = MultiFreeService._withReasoningEcho({
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '块里的思考' },
            { type: 'text', text: '块里的正文' },
          ],
        },
      ],
    });
    assert.equal(withBlocks.messages[0].reasoning, '块里的思考');
  });
});

describe('callOpenAI — 400 后补齐思考回传并记住路由', () => {
  const provider = {
    key: 'openai',
    name: 'API 云端服务',
    baseUrl: 'https://api.commandcode.ai/provider',
    apiKey: 'test-key',
  };
  const structuredMessages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '测试' },
    { role: 'assistant', content: '你好！我是小K。' },
    { role: 'user', content: '你是什么模型' },
  ];

  afterEach(() => {
    MultiFreeService._resetReasoningEchoRoutesForTests();
  });

  function patchPost(svc, handler) {
    const client = MultiFreeService.httpClient;
    const orig = client.post;
    client.post = handler;
    return () => {
      client.post = orig;
    };
  }

  test('首轮 400（缺 reasoning）→ 自动补 reasoning 重试成功；同路由下一请求直接带 reasoning', async () => {
    const svc = new MultiFreeService();
    const seen = [];
    const restore = patchPost(svc, async (url, body) => {
      seen.push(JSON.parse(JSON.stringify(body)));
      if (seen.length === 1) {
        const err = new Error('Request failed with status code 400');
        err.response = { status: 400, data: REAL_400 };
        throw err;
      }
      return {
        data: {
          choices: [{ message: { role: 'assistant', content: '我是 Beam' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        },
      };
    });
    try {
      const res = await svc.callOpenAI(provider, '你是什么模型', {
        structuredMessages,
        model: 'reflection/beam-contributor:free',
        temperature: 0.7,
        maxTokens: 128,
      });
      assert.equal(res.content, '我是 Beam');
      assert.equal(seen.length, 2, '应先 400 再重试成功');
      const firstAssistant = seen[0].messages.find((m) => m.role === 'assistant');
      assert.equal(firstAssistant.reasoning, undefined, '第一次请求不带 reasoning');
      const secondAssistant = seen[1].messages.find((m) => m.role === 'assistant');
      assert.equal(secondAssistant.reasoning, '你好！我是小K。', '重试请求补上非空 reasoning');

      // 同路由下一请求：直接带 reasoning（不再先吃 400）
      const res2 = await svc.callOpenAI(provider, '你是什么模型', {
        structuredMessages,
        model: 'reflection/beam-contributor:free',
        temperature: 0.7,
        maxTokens: 128,
      });
      assert.equal(res2.content, '我是 Beam');
      assert.equal(seen.length, 3, '第二次调用只发一次请求');
      const thirdAssistant = seen[2].messages.find((m) => m.role === 'assistant');
      assert.equal(thirdAssistant.reasoning, '你好！我是小K。');
    } finally {
      restore();
    }
  });
});
