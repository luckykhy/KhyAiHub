'use strict';

/**
 * claudeAuthStatus.test.js — Claude CLI「已安装 / 已认证 / 可用」判定。
 *
 * 现场：CLI 已安装、`claude auth status` 报 loggedIn:true，但实际上只靠
 * Khy 本机代理（ANTHROPIC_BASE_URL=9100 + khy- token）认证；桥接会剥掉 base
 * 但保留 token → 401，而适配器还把 401 文案当成功返回。
 *
 * 本测试覆盖纯解析与「仅宿主代理认证」判据（不 spawn CLI）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const auth = require('../../src/services/gateway/adapters/claudeAuthStatus');

test('_parse 兼容 JSON 前后噪声', () => {
  const parsed = auth._parse(
    'warning: something\n{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}\n'
  );
  assert.equal(parsed.loggedIn, true);
  assert.equal(parsed.method, 'oauth_token');
});

test('_parse 非法/空 → null', () => {
  assert.equal(auth._parse('not json'), null);
  assert.equal(auth._parse(''), null);
});

test('khy- 前缀识别', () => {
  assert.equal(auth.isKhyProxyToken('khy-b5abc'), true);
  assert.equal(auth.isKhyProxyToken('sk-ant-api03-xxx'), false);
  assert.equal(auth.isKhyProxyToken(''), false);
});

test('self-proxy base + khy token → onlyHostProxyAuth=true', () => {
  const r = auth.resolveHostProxyAuth({
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9100',
    ANTHROPIC_AUTH_TOKEN: 'khy-b5abc',
  });
  assert.equal(r.selfProxy, true);
  assert.equal(r.khyToken, true);
  assert.equal(r.onlyHostProxyAuth, true);
});

test('self-proxy base + 真实 Anthropic key → 不算 host-only', () => {
  const r = auth.resolveHostProxyAuth({
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9100',
    ANTHROPIC_API_KEY: 'sk-ant-api03-xxx',
  });
  assert.equal(r.selfProxy, true);
  assert.equal(r.khyToken, false);
  assert.equal(r.onlyHostProxyAuth, false);
});

test('官方 base + khy token → 不算 host-only（不是本机代理）', () => {
  const r = auth.resolveHostProxyAuth({
    ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
    ANTHROPIC_AUTH_TOKEN: 'khy-b5abc',
  });
  assert.equal(r.selfProxy, false);
  assert.equal(r.onlyHostProxyAuth, false);
});
