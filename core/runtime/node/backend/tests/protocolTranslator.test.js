const test = require('node:test');
const assert = require('node:assert/strict');
const pt = require('../src/services/gateway/protocolTranslator');

test('openai -> anthropic request', () => {
  const out = pt.translateRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'openai', 'anthropic');
  assert.equal(out.model, 'm');
  assert.ok(Array.isArray(out.messages));
  assert.equal(out.messages[0].content[0].text, 'hi');
});

test('anthropic -> openai request', () => {
  const out = pt.translateRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'anthropic', 'openai');
  assert.equal(out.messages[0].content, 'hi');
});

test('openai -> gemini request', () => {
  const out = pt.translateRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'openai', 'gemini');
  assert.equal(out.contents[0].parts[0].text, 'hi');
});

test('same protocol passthrough', () => {
  const body = { model: 'm', messages: [] };
  assert.equal(pt.translateRequest(body, 'openai', 'openai'), body);
});

test('openai response -> gemini', () => {
  const r = pt.translateResponse({ choices: [{ message: { content: 'hello' } }] }, 'openai', 'gemini');
  assert.equal(r.candidates[0].content.parts[0].text, 'hello');
});

test('gemini response -> openai', () => {
  const r = pt.translateResponse({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }, 'gemini', 'openai');
  assert.equal(r.choices[0].message.content, 'hi');
});
