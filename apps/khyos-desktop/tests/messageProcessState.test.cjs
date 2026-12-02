'use strict';

// messageProcessState.test.cjs — MessageProcess narration collapse contract.
// Source-level assertions match this repo's no-jsdom UI test pattern.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const sourcePath = join(__dirname, '..', 'src', 'renderer', 'components', 'message', 'MessageProcess.tsx');
const source = readFileSync(sourcePath, 'utf-8')
  .replace(/^﻿/, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

function narrationDetails() {
  const match = source.match(/<details\b[^>]*data-testid="chat-message-process-narration"[\s\S]*?<\/details>/);
  assert.ok(match, 'narration must be rendered as a details block with a stable test id');
  return match[0];
}

test('narration is a native collapsible details block', () => {
  const details = narrationDetails();
  assert.match(details, /<summary\b[\s\S]*?<\/summary>/);
  assert.match(details, /关键步骤/);
  assert.match(details, /projection\.narration\.length/);
  assert.match(details, /projection\.narration\[projection\.narration\.length - 1\]\.text/);
});

test('narration defaults collapsed', () => {
  const openTag = narrationDetails().match(/^<details\b[^>]*>/)[0];
  assert.doesNotMatch(openTag, /\bopen\b/);
});

test('narration content remains scrollable and renders every entry', () => {
  const details = narrationDetails();
  assert.match(details, /max-h-64/);
  assert.match(details, /overflow-auto/);
  assert.match(details, /projection\.narration\.map/);
  assert.match(details, /\{entry\.text\}/);
});

test('empty narration remains hidden', () => {
  assert.match(source, /\{projection\.narration\.length > 0 \? \(/);
  const conditionalAt = source.indexOf('{projection.narration.length > 0 ? (');
  const detailsAt = source.indexOf('data-testid="chat-message-process-narration"');
  assert.ok(conditionalAt > -1 && detailsAt > conditionalAt, 'narration details must stay behind the non-empty guard');
});
