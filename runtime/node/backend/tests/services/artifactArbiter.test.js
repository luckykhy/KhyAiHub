'use strict';

// Unit tests for services/reasoning/artifactArbiter.js — the process/product arbiter.
//
// node:test (jest excludes node:test files; run with `node --test`).
//
// What is pinned here:
//   A. the turn classification (product / tool-only / reasoning-only / empty)
//   B. the stop-reason normalization (reasoning-only → 'length')
//   C. the answer-boundary split (no product → deliver the trace, marked shared)
//   D. the wiring: the pool gate must consult the arbiter, and the chat layer
//      must NOT promote a truncated turn's trace before the continuation recovery

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const arb = require('../../src/services/reasoning/artifactArbiter');

// ---------------------------------------------------------------------------
// A. turn classification
// ---------------------------------------------------------------------------

test('A product turn: content present → product channel, trace stays in process', () => {
  const v = arb.arbitrateTurn({ content: '最终答案', thinking: '思考过程', finishReason: 'stop' });
  assert.strictEqual(v.kind, 'product');
  assert.strictEqual(v.product, '最终答案');
  assert.strictEqual(v.process, '思考过程');
  assert.strictEqual(v.stopReason, 'stop');
  assert.strictEqual(v.truncated, false);
});

test('A product turn: the two channels never merge (trace is not folded into product)', () => {
  const v = arb.arbitrateTurn({ content: '答案', thinking: '过程' });
  assert.ok(!v.product.includes('过程'), 'product must not contain the trace');
  assert.ok(v.process.includes('过程'), 'process must keep the trace verbatim');
});

test('A reasoning-only turn: trace without content and without tool call', () => {
  const v = arb.arbitrateTurn({ content: '', thinking: '模型一直在想', finishReason: 'length' });
  assert.strictEqual(v.kind, 'reasoning-only');
  assert.strictEqual(v.product, '', 'a reasoning-only turn has no product yet');
  assert.strictEqual(v.process, '模型一直在想', 'the trace must not be dropped');
  assert.strictEqual(v.hasTools, false);
});

test('A reasoning-only turn is NOT an empty turn', () => {
  const v = arb.arbitrateTurn({ content: '', thinking: 'x' });
  assert.notStrictEqual(v.kind, 'empty');
});

test('A tool-only turn: tool call without content is neither product nor empty', () => {
  const v = arb.arbitrateTurn({ content: '', toolUseBlocks: [{ name: 'read_file' }] });
  assert.strictEqual(v.kind, 'tool-only');
  assert.strictEqual(v.product, '');
  assert.strictEqual(v.hasTools, true);
});

test('A empty turn: nothing at all', () => {
  const v = arb.arbitrateTurn({ content: '', thinking: '' });
  assert.strictEqual(v.kind, 'empty');
  assert.strictEqual(v.product, '');
  assert.strictEqual(v.process, '');
});

test('A malformed turn degrades to empty and never throws', () => {
  for (const bad of [undefined, null, 0, 'x', [], { content: { toString: null } }]) {
    const v = arb.arbitrateTurn(bad);
    assert.strictEqual(v.kind, 'empty', `input ${JSON.stringify(bad)} must degrade to empty`);
  }
});

test('A whitespace-only content counts as no content', () => {
  const v = arb.arbitrateTurn({ content: '   \n\t ', thinking: '痕迹' });
  assert.strictEqual(v.kind, 'reasoning-only');
});

test('A isReasoningOnlyTurn agrees with the classification', () => {
  assert.strictEqual(arb.isReasoningOnlyTurn({ content: '', thinking: 't' }), true);
  assert.strictEqual(arb.isReasoningOnlyTurn({ content: 'c', thinking: 't' }), false);
  assert.strictEqual(arb.isReasoningOnlyTurn({ content: '', toolUseBlocks: [{}] }), false);
});

// ---------------------------------------------------------------------------
// B. stop-reason normalization
// ---------------------------------------------------------------------------

test('B reasoning-only turn is normalized to stopReason=length', () => {
  // Same word relayApiAdapter.js uses for the same situation: the model was cut
  // off, so the truncation-continuation recovery must take over.
  const v = arb.arbitrateTurn({ content: '', thinking: 't', finishReason: 'stop' });
  assert.strictEqual(v.stopReason, 'length');
  assert.strictEqual(v.truncated, true);
});

test('B a product turn keeps its own finish reason verbatim', () => {
  const v = arb.arbitrateTurn({ content: 'c', finishReason: 'length' });
  assert.strictEqual(v.stopReason, 'length');
  assert.strictEqual(v.truncated, true);
});

test('B a product turn without finish reason does not invent one', () => {
  const v = arb.arbitrateTurn({ content: 'c' });
  assert.strictEqual(v.stopReason, '');
});

test('B isTruncatedStopReason matches the truncation words only', () => {
  for (const r of ['length', 'LENGTH', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens']) {
    assert.strictEqual(arb.isTruncatedStopReason(r), true, `${r} must count as truncated`);
  }
  for (const r of ['stop', 'end_turn', 'tool_use', 'interrupted', '', undefined, null]) {
    assert.strictEqual(arb.isTruncatedStopReason(r), false, `${r} must not count as truncated`);
  }
});

// ---------------------------------------------------------------------------
// C. answer-boundary split
// ---------------------------------------------------------------------------

test('C an existing answer wins and is not marked shared', () => {
  const s = arb.splitDeliveryChannels({ answer: '正文', trace: '过程' });
  assert.strictEqual(s.answer, '正文');
  assert.strictEqual(s.shared, false);
});

test('C no answer but a trace → the trace is delivered and flagged shared', () => {
  const s = arb.splitDeliveryChannels({ answer: '', trace: '只有过程' });
  assert.strictEqual(s.answer, '只有过程');
  assert.strictEqual(s.trace, '只有过程');
  assert.strictEqual(s.shared, true, 'shared marks "both channels carry the same text"');
});

test('C neither answer nor trace → empty, not shared', () => {
  const s = arb.splitDeliveryChannels({});
  assert.strictEqual(s.answer, '');
  assert.strictEqual(s.shared, false);
});

// ---------------------------------------------------------------------------
// D. wiring — the two call sites that made the product/process mix-up happen
// ---------------------------------------------------------------------------

const backendRoot = path.resolve(__dirname, '..', '..');
const poolSrc = fs.readFileSync(
  path.join(backendRoot, 'src', 'services', 'multiFreeService.js'),
  'utf8'
);
const chatSrc = fs.readFileSync(path.join(backendRoot, 'src', 'cli', 'aiChatCore.js'), 'utf8');

test('D the pool gate asks the arbiter instead of looking at content alone', () => {
  assert.match(
    poolSrc,
    /arbitrateTurn\(\{\s*content,\s*thinking,\s*toolUseBlocks,\s*finishReason\s*\}\)/,
    'the per-attempt gate must classify the turn with the arbiter'
  );
  assert.match(poolSrc, /if \(_turn\.kind !== 'empty'\)/, 'the gate must accept any non-empty turn');
});

test('D the pool keeps the trace on the success path', () => {
  assert.match(poolSrc, /thinking: _turn\.process \|\| undefined/, 'the trace must ride the success result');
  assert.match(poolSrc, /finishReason: _turn\.stopReason \|\| undefined/, 'the normalized stop reason must ride along');
});

test('D the chat layer defers the trace promotion for truncated turns', () => {
  assert.match(
    chatSrc,
    /!isTruncatedStopReason\(result && \(result\.stopReason \|\| result\.finishReason\)\)/,
    'a truncated turn must not promote its trace before the continuation recovery runs'
  );
});

test('D the chat layer still promotes the trace for non-truncated turns', () => {
  assert.match(
    chatSrc,
    /if \(\s*!reply &&\s*result\.thinking &&\s*!isTruncatedStopReason/,
    'the historical "thinking as reply" behavior must survive for non-truncated turns'
  );
});
