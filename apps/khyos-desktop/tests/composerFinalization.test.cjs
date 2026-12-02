'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/components/composer/Composer.tsx'), 'utf8');

test('Composer creates a canonical turn transcript and sends its id to host', () => {
  assert.match(source, /createDesktopTurnTranscript\(/);
  assert.match(source, /sendOptions\.clientTurnId = assistantId/);
  assert.match(source, /transcript: assistantTranscript/);
});

test('Composer finalizes through the shared transcript reducer instead of clearing streamed content', () => {
  assert.match(source, /finalizeDesktopTranscriptTurn\(/);
  assert.doesNotMatch(source, /updates:\s*\{\s*content:\s*''\s*,\s*status:\s*'complete'/);
  assert.match(source, /terminalNotice:\s*res\?\.terminalNotice/);
});
