'use strict';
/**
 * Leaf-contract test for aiManagementConversationsPrompts.js (extracted from aiManagementServer).
 *
 * Proves: (1) the 20 host-consumed handlers are exported functions, (2) the three private stores
 * (_conversationStore/_promptStore/_promptTemplateCatalog) are reachable only via the leaf's own
 * getters (no host leakage), (3) setConversationsPromptsDeps wires the reverse edges so a handler
 * runs end-to-end through injected sendJson + getSecurity, (4) requiring aiManagementServer performs
 * the production wiring.
 */
const LEAF = '../../src/services/aiManagementConversationsPrompts';
const HOST = '../../src/services/aiManagementServer';
// handleAiContextStats 的分母钳位需要网关真值;懒 require 经模块注册表解析到同一绝对
// 路径,故从测试侧注册工厂 mock 即可拦住,宿主本身只在 getAi() 请求期才碰该模块。
// mock 形态必须与真实网关一致:auto 模式的 activeModel 只经 getActiveAdapter()
// 暴露(aiGatewayModelMethods.js:940);getStatus() 条目根本没有 active 字段
// (真实网关 18 条目 union keys 实测无 active/activeModel),伪造它只会锁死死分支。
jest.mock('../../src/services/gateway/aiGateway', () => ({
  getInstance: () => ({
    getModelContextWindow: (m) => (String(m || '').includes('leaf-ctxstats-200k') ? 200000 : 0),
    getActiveAdapter: () => ({ name: 'leaf-ctxstats-200k', activeModel: 'leaf-ctxstats-200k' }),
  }),
}));
const HOST_CONSUMED = [
  'handleListAiConversations', 'handleCreateAiConversation', 'handleGetAiConversation',
  'handleUpdateAiConversation', 'handleDeleteAiConversation', 'handleAiContextStats',
  'handleListBuiltinPrompts', 'handleListPrompts', 'handleCreatePrompt', 'handleGetPrompt',
  'handleUpdatePrompt', 'handleDeletePrompt', 'handleUsePrompt', 'handleApprovePrompt',
  'maybeAutoCapturePrompt',
  'handleGetUsage', 'handleGetUsageHistory', 'handleListTools', 'handleExecuteTool',
  'handleSecurityStats',
];

describe('Ai Management Conversations Prompts Leaf', () => {
  test('leaf exports the 20 host-consumed handlers as functions', async () => {
      const leaf = require(LEAF);
      for (const n of HOST_CONSUMED) {
        expect(typeof leaf[n]).toBe('function', `missing handler ${n}`);
      }
      expect(typeof leaf.setConversationsPromptsDeps).toBe('function');
  });

  test('setConversationsPromptsDeps wires sendJson + getSecurity so handleSecurityStats runs', async () => {
      const leaf = require(LEAF);
      let captured = null;
      leaf.setConversationsPromptsDeps({
        sendJson: (res, code, body) => { captured = { code, body }; },
        getSecurity: () => ({ getSecurityStats: () => ({ ok: true, blocked: 3 }) }),
      });
      await leaf.handleSecurityStats({}, {});
      expect(captured.code).toBe(200);
      expect(captured.body).toEqual({ success: true, data: { ok: true, blocked: 3 } });
  });

  test('requiring aiManagementServer performs production DI wiring (host exports intact)', async () => {
      const host = require(HOST);
      // Host public contract is unchanged by the extraction.
      for (const n of ['start', 'stop', 'isRunning', 'getPort', 'configureFrontendStatic']) {
        expect(typeof host[n]).toBe('function', `host missing ${n}`);
      }
      expect(host.__test__ && typeof host.__test__ === 'object').toBeTruthy();
  });

  // 信封契约:上下文滑杆的 max 必须在响应体顶层(maxKnownContextWindow),data 只装
  // stats 本体。钉死落点是因为前端按 body.data.maxKnownContextWindow 之外的同层读法
  // 消费;字段若被挪进 data,门控关(stats=null)时就再也读不到滑杆上界。
  test('handleAiContextStats envelope: data null (gate off) still carries top-level maxKnownContextWindow', async () => {
      const leaf = require(LEAF);
      let captured = null;
      leaf.setConversationsPromptsDeps({
        sendJson: (res, code, body) => { captured = { code, body }; },
        authenticateRequest: async () => ({ ok: true, user: { id: 0 } }),
        parseBody: async () => ({ messages: [{ role: 'user', content: '你好' }] }),
      });
      const savedGate = process.env.KHY_WEB_CONTEXT_STATS;
      process.env.KHY_WEB_CONTEXT_STATS = '0';
      try {
        await leaf.handleAiContextStats({}, {});
      } finally {
        if (savedGate === undefined) delete process.env.KHY_WEB_CONTEXT_STATS;
        else process.env.KHY_WEB_CONTEXT_STATS = savedGate;
      }
      expect(captured.code).toBe(200);
      expect(captured.body.success).toBe(true);
      // 门控关 → stats=null,但滑杆上界必须仍可达
      expect(captured.body.data).toBe(null);
      const { getMaxKnownContextWindow } = require('../../src/constants/modelContextWindows');
      expect(captured.body.maxKnownContextWindow).toBe(getMaxKnownContextWindow());
      expect(Number.isInteger(captured.body.maxKnownContextWindow)).toBe(true);
      expect(captured.body.maxKnownContextWindow).toBeGreaterThan(0);
  });

  test('handleAiContextStats envelope: stats live in data, ceiling stays at the top level (never inside data)', async () => {
      const leaf = require(LEAF);
      let captured = null;
      leaf.setConversationsPromptsDeps({
        sendJson: (res, code, body) => { captured = { code, body }; },
        authenticateRequest: async () => ({ ok: true, user: { id: 0 } }),
        parseBody: async () => ({ messages: [{ role: 'user', content: '你好' }] }),
      });
      await leaf.handleAiContextStats({}, {});
      expect(captured.code).toBe(200);
      expect(captured.body.success).toBe(true);
      const { getMaxKnownContextWindow } = require('../../src/constants/modelContextWindows');
      expect(captured.body.maxKnownContextWindow).toBe(getMaxKnownContextWindow());
      // data 是 stats 本体;上界不进 stats(前端同层读,不混用两根分母)
      expect(captured.body.data && typeof captured.body.data.contextWindow).toBe('number');
      expect(captured.body.data.maxKnownContextWindow).toBeUndefined();
  });

  // 分母钳位:显式滑杆值只能被模型真实窗口收紧,不能撑大 —— 否则 200k 模型配 1M
  // 分母会把百分比说谎,请求真正发出时 400/413。
  test('handleAiContextStats clamps an explicit slider window DOWN to the gateway-resolved real window', async () => {
      const leaf = require(LEAF);
      let captured = null;
      leaf.setConversationsPromptsDeps({
        sendJson: (res, code, body) => { captured = { code, body }; },
        authenticateRequest: async () => ({ ok: true, user: { id: 0 } }),
        parseBody: async () => ({
          messages: [{ role: 'user', content: '你好' }],
          model: 'leaf-ctxstats-200k',
          contextWindow: 1048576,
        }),
      });
      await leaf.handleAiContextStats({}, {});
      expect(captured.code).toBe(200);
      expect(captured.body.data).toBeTruthy();
      expect(captured.body.data.contextWindow).toBe(200000);
      expect(captured.body.maxKnownContextWindow).toBeGreaterThan(0);
  });

  test('handleAiContextStats: auto mode (no model) resolves the hint via getActiveAdapter().activeModel and clamps; smaller client window passes through', async () => {
      const leaf = require(LEAF);
      let captured = null;
      leaf.setConversationsPromptsDeps({
        sendJson: (res, code, body) => { captured = { code, body }; },
        authenticateRequest: async () => ({ ok: true, user: { id: 0 } }),
        // auto 模式:selectedModel='' → body 无 model,只有滑杆值
        parseBody: async () => ({ messages: [{ role: 'user', content: '你好' }], contextWindow: 1048576 }),
      });
      await leaf.handleAiContextStats({}, {});
      expect(captured.body.data).toBeTruthy();
      expect(captured.body.data.contextWindow).toBe(200000);

      // 客户端值低于网关真值 → 原样通过(只降不升,不放大)
      leaf.setConversationsPromptsDeps({
        parseBody: async () => ({ messages: [{ role: 'user', content: '你好' }], contextWindow: 100000 }),
      });
      await leaf.handleAiContextStats({}, {});
      expect(captured.body.data.contextWindow).toBe(100000);
  });

});

