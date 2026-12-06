'use strict';

/**
 * selfProxyClient — opt-in CLI consumption of the local gateway.
 *
 * The two gates that must never regress: the daemon disables the client from
 * inside itself, and an explicit model is mandatory (no guessing).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const selfProxy = require('../../src/services/gateway/selfProxyClient');

describe('selfProxyClient.isEnabled', () => {
  test('off by default', () => {
    assert.equal(selfProxy.isEnabled({}), false);
  });

  test('needs an explicit model', () => {
    assert.equal(selfProxy.isEnabled({ KHY_SELF_VIA_PROXY: '1' }), false);
  });

  test('off inside the daemon even when opted in', () => {
    assert.equal(
      selfProxy.isEnabled({
        KHY_SELF_VIA_PROXY: '1',
        KHY_SELF_PROXY_MODEL: 'api:pool:model',
        KHY_PROXY_SERVER_ACTIVE: '1',
      }),
      false
    );
  });

  test('on when opted in with a model outside the daemon', () => {
    assert.equal(
      selfProxy.isEnabled({ KHY_SELF_VIA_PROXY: 'true', KHY_SELF_PROXY_MODEL: 'm' }),
      true
    );
  });
});

describe('selfProxyClient.buildRequestBody', () => {
  test('reuses rawMessages and converts tools to input_schema', () => {
    const body = selfProxy.buildRequestBody(
      'ignored',
      {
        rawMessages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'system', content: 'nope' },
        ],
        system: 'be terse',
        maxTokens: 128,
        tools: [{ name: 'f', description: 'd', parameters: { type: 'object' } }],
      },
      'api:pool:model'
    );
    assert.equal(body.model, 'api:pool:model');
    assert.equal(body.max_tokens, 128);
    assert.equal(body.stream, true);
    assert.equal(body.messages.length, 1);
    assert.equal(body.system, 'be terse');
    assert.equal(body.tools[0].input_schema.type, 'object');
  });

  test('falls back to a single user message from the prompt', () => {
    const body = selfProxy.buildRequestBody('hello', {}, 'm');
    assert.equal(body.contents, undefined);
    assert.equal(body.messages[0].role, 'user');
    assert.ok(Array.isArray(body.messages[0].content));
    assert.equal(body.messages[0].content[0].text, 'hello');
  });
});
