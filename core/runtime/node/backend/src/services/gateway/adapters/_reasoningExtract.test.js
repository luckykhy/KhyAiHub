'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  extractReasoning,
  createReasoningStreamExtractor,
  emitReasoningChunk,
} = require('./_reasoningExtract');

test('extractReasoning: non-stream message.reasoning_content', () => {
  const rx = extractReasoning(
    {
      choices: [{ message: { role: 'assistant', content: '4', reasoning_content: '1+1=2' } }],
      usage: { completion_tokens_details: { reasoning_tokens: 12 } },
    },
    false
  );
  assert.equal(rx.text, '1+1=2');
  assert.equal(rx.content, '4');
  assert.equal(rx.source, 'reasoning_content');
  assert.equal(rx.hasReasoning, true);
  assert.equal(rx.reasoningTokens, 12);
  assert.equal(rx.unreturned, false);
});

test('extractReasoning: proxy message.reasoning field', () => {
  const rx = extractReasoning(
    { choices: [{ message: { content: '答案', reasoning: '代理侧思维链' } }] },
    false
  );
  assert.equal(rx.text, '代理侧思维链');
  assert.equal(rx.content, '答案');
  assert.equal(rx.source, 'reasoning');
});

test('extractReasoning: inline <think> tags are extracted and removed from content', () => {
  const rx = extractReasoning(
    { choices: [{ message: { content: '<think>先算加法</think>答案是 4' } }] },
    false
  );
  assert.equal(rx.text, '先算加法');
  assert.equal(rx.content, '答案是 4');
  assert.equal(rx.source, 'think_tag');
  assert.equal(rx.hasReasoning, true);
});

test('extractReasoning: reasoning_tokens without text marks unreturned', () => {
  const rx = extractReasoning(
    {
      choices: [{ message: { content: '4' } }],
      usage: { completion_tokens_details: { reasoning_tokens: 25 } },
    },
    false
  );
  assert.equal(rx.text, '');
  assert.equal(rx.hasReasoning, false);
  assert.equal(rx.reasoningTokens, 25);
  assert.equal(rx.unreturned, true);
});

test('extractReasoning: streaming delta.reasoning_content', () => {
  const rx = extractReasoning(
    { choices: [{ delta: { reasoning_content: '逐步思考' } }] },
    true
  );
  assert.equal(rx.text, '逐步思考');
  assert.equal(rx.content, '');
  assert.equal(rx.source, 'reasoning_content');
});

test('stream extractor: <think> tags split across chunk boundaries', () => {
  const ex = createReasoningStreamExtractor();
  assert.equal(ex.push({ choices: [{ delta: { content: '<thi' } }] }).content, '');
  assert.equal(ex.push({ choices: [{ delta: { content: 'nk>想' } }] }).reasoning, '想');
  assert.equal(ex.push({ choices: [{ delta: { content: '一下</th' } }] }).reasoning, '一下');
  const last = ex.push({ choices: [{ delta: { content: 'ink>答案 4' } }] });
  assert.equal(last.content, '答案 4');
  assert.equal(last.reasoning, '');
  assert.equal(ex.getReasoning(), '想一下');
});

test('emitReasoningChunk emits reasoning_delta + mirrored legacy thinking', () => {
  const chunks = [];
  emitReasoningChunk((c) => chunks.push(c), '思考文本');
  assert.equal(chunks.length, 2);
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['reasoning_delta', 'thinking']
  );
  assert.equal(chunks[0].reasoning, '思考文本');
  assert.equal(chunks[1].reasoningMirror, true);
  assert.equal(chunks[1].text, '思考文本');
});
