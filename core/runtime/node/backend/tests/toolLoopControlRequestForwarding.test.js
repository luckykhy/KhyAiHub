'use strict';

/**
 * toolUseLoop → chat 的交互通道转发 —— 「桌面端钉选本地智能体必失败」的回归闸门。
 *
 * 病灶（2026-12-14 桌面端实测）：钉选 CommandCode 后每次发消息都是
 * `commandcode [delegation_denied]: 当前无交互审批通道（headless 环境）`。
 * 追下去：delegationGate 从 `generateOptions.onControlRequest` 取 ask 通道
 * （aiGatewayRoutingMethods），aiMessageBuilder 的白名单也确实会带
 * `chatOpts.onControlRequest`；但宿主（桌面 host）把回调挂在**循环层** options 上
 * （工具审批用它），而本循环调 chat() 时只展开 `effectiveChatOpts` —— 于是 chat
 * 收到的永远是 undefined，网关判 no-interactive-channel，claude/opencode/
 * commandcode 这些外部智能体在桌面端一次都发不出去。
 *
 * 修法：宿主没给 chat 单独通道时，沿用循环层的同一条（同一宿主、同一契约）。
 * 本套件钉住两件事：①缺 chat 通道时补上；②宿主显式给了就绝不覆盖（身份不变）。
 */

const test = require('node:test');
const assert = require('node:assert');

const { runToolUseLoop } = require('../src/services/tool/toolUseLoop');

// 记录每次 chat() 收到的 onControlRequest，返回一个能走完一轮的最小回复。
function makeChatSpy() {
  const seen = [];
  const chat = async (msg, opts) => {
    seen.push(opts && opts.onControlRequest);
    return { content: 'ok', usage: {} };
  };
  return { seen, chat };
}

test('循环层的 onControlRequest 会被带进 chatOpts（否则网关判 headless）', async () => {
  const { seen, chat } = makeChatSpy();
  const hostChannel = async () => ({ behavior: 'deny' });

  await runToolUseLoop('说一句你好', {
    chat,
    chatOpts: { cwd: process.cwd() },
    onControlRequest: hostChannel,
    onToolCall: () => {},
    onToolResult: () => {},
  });

  assert.ok(seen.length > 0, '这一轮必须真的调用过 chat，否则用例没验证到通道转发');
  for (const ch of seen) {
    assert.equal(typeof ch, 'function', 'chat 必须收到可调用的审批通道，而不是 undefined');
    assert.equal(ch, hostChannel, '转发的必须是宿主那一条，不许另造包装');
  }
});

test('宿主已给 chat 单独通道时保持原身份，不被循环层覆盖', async () => {
  const { seen, chat } = makeChatSpy();
  const chatChannel = async () => ({ behavior: 'deny' });

  await runToolUseLoop('说一句你好', {
    chat,
    chatOpts: { cwd: process.cwd(), onControlRequest: chatChannel },
    onControlRequest: async () => ({ behavior: 'deny' }),
    onToolCall: () => {},
    onToolResult: () => {},
  });

  assert.ok(seen.length > 0);
  for (const ch of seen) {
    assert.equal(ch, chatChannel, '显式的 chatOpts 通道优先，循环层不许顶替');
  }
});
