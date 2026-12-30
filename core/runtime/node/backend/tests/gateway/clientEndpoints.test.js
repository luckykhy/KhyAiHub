'use strict';

/**
 * clientEndpoints — per-app base-URL shape for proxy-mode onboarding.
 *
 * The gateway publishes one origin; each CLI appends a different suffix. These
 * assertions pin the shapes that previously 404'd (Codex needs /v1).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { endpointForApp } = require('../../src/services/domain/config/ccSwitch/clientEndpoints');

describe('clientEndpoints.endpointForApp', () => {
  test('Claude Code and Gemini take the origin', () => {
    assert.equal(endpointForApp('claude-code', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100');
    assert.equal(endpointForApp('gemini', 'http://127.0.0.1:9100/'), 'http://127.0.0.1:9100');
  });

  test('Codex and OpenAI-style CLIs get /v1', () => {
    assert.equal(endpointForApp('codex', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100/v1');
    assert.equal(endpointForApp('opencode', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100/v1');
    assert.equal(endpointForApp('command-code', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100/v1');
    assert.equal(endpointForApp('ycode', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100/v1');
    assert.equal(endpointForApp('zcode', 'http://127.0.0.1:9100'), 'http://127.0.0.1:9100/v1');
  });

  test('an already-shaped /v1 endpoint is not doubled', () => {
    assert.equal(endpointForApp('codex', 'http://127.0.0.1:9100/v1'), 'http://127.0.0.1:9100/v1');
  });

  test('empty origin stays empty', () => {
    assert.equal(endpointForApp('codex', ''), '');
    assert.equal(endpointForApp('codex', null), '');
  });
});
