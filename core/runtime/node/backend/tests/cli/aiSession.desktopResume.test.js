'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-ai-resume-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(tmp, '.khy');
process.env.KHY_DATA_HOME = path.join(tmp, '.khy');
process.env.KHY_DISABLE_SESSION_PERSIST = '0';

const sp = require('../../src/services/sessionPersistence');
const ai = require('../../../../../../terminal/src/cli/ai');

test.after(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('scopeSession reload restores rich history without exposing artifact fields to the model', () => {
  const id = 'desktop-resume-1';
  sp.persistSession(id, {
    title: 'resume',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
    ],
    metadata: { cwd: process.cwd() },
  });
  assert.equal(ai.scopeSession(id).ok, true);
  assert.equal(ai.getConversation().length, 2);

  sp.persistSession(id, {
    title: 'resume',
    syncSnapshot: true,
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'answer2', _desktopTranscript: { version: 1, turnId: 't2', sessionId: id, startedAt: 1, events: [] } },
    ],
    metadata: { cwd: process.cwd() },
  });
  assert.equal(ai.scopeSession(id, { reload: true }).ok, true);
  const conversation = ai.getConversation();
  assert.equal(conversation.length, 4);
  assert.equal('_desktopTranscript' in conversation[3], false);
});

test('attachTurnArtifacts writes the desktop transcript synchronously to the snapshot', () => {
  const id = 'desktop-resume-2';
  sp.persistSession(id, {
    title: 'artifacts',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
    ],
    metadata: { cwd: process.cwd() },
  });
  assert.equal(ai.scopeSession(id).ok, true);
  const transcript = {
    version: 1,
    turnId: 'turn-2',
    sessionId: id,
    startedAt: 1,
    events: [{ id: 'turn-2:1', turnId: 'turn-2', seq: 1, at: 1, kind: 'text', text: 'a' }],
  };
  assert.equal(ai.attachTurnArtifacts({ _desktopTranscript: transcript }), true);
  const snap = JSON.parse(fs.readFileSync(sp.jsonlPathFor(id).replace(/\.jsonl$/, '.json'), 'utf8'));
  assert.deepEqual(snap.messages[1]._desktopTranscript, transcript);
  const restored = sp.restoreSession(id);
  assert.deepEqual(restored.messages[1]._desktopTranscript, transcript);
});
