'use strict';

/**
 * Co-located persistence tests for notes and distilled experience. Every store
 * is rooted in a fresh OS temp directory through getDataDir injection.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createGelabMemoryStore,
  redact,
  goalHash,
} = require('./gelabMemoryStore');

function makeStore(t, options = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gelab-memory-test-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const resolutions = [];
  const store = createGelabMemoryStore({
    ...options,
    getDataDir: (...parts) => {
      resolutions.push(parts);
      return path.join(tempRoot, ...parts);
    },
  });
  return { store, tempRoot, resolutions };
}

function listFiles(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(root, entry.name);
      return entry.isDirectory() ? listFiles(absolute) : [absolute];
    })
    .sort();
}

test('redact removes credentials, card numbers, and email addresses', () => {
  const source = 'password=hunter2 token: abc123 密码：不要泄露 4111111111111111 user@example.com 123456';
  const value = redact(source);
  assert.match(value, /password=\[REDACTED\]/);
  assert.match(value, /token=\[REDACTED\]/);
  assert.match(value, /密码=\[REDACTED\]/);
  assert.match(value, /\[CARD\]/);
  assert.match(value, /\[EMAIL\]/);
  assert.match(value, /\[OTP\]/);
  assert.doesNotMatch(value, /hunter2|abc123|不要泄露|1234|user@example\.com/);
});

test('appendNote redacts before serialization so trailing secrets cannot corrupt JSON', (t) => {
  const { store } = makeStore(t);
  const record = store.appendNote('task-1', { stepNo: 1, type: 'note', text: 'password=abc123' });
  assert.equal(record.text, 'password=[REDACTED]');
  assert.deepEqual(store.loadTaskNotes('task-1'), [record]);
});

test('goalHash is deterministic, namespaced by app, and bounded', () => {
  assert.equal(goalHash('open settings'), goalHash('open settings'));
  assert.notEqual(goalHash('app:open settings'), goalHash('other:open settings'));
  assert.match(goalHash('open settings'), /^[0-9a-f]{16}$/);
});

test('injects dataHome resolution into phone/gelab and creates only memory directories', (t) => {
  const { store, tempRoot, resolutions } = makeStore(t);

  assert.deepEqual(resolutions, [['phone', 'gelab']]);
  assert.equal(store.root, path.join(tempRoot, 'phone', 'gelab'));
  assert.equal(fs.statSync(store.root).isDirectory(), true);
  assert.equal(fs.statSync(path.join(store.root, 'notes')).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(store.root).sort(), ['notes']);
});

test('appendNote persists ordered JSONL records and sanitizes task ids', (t) => {
  const { store } = makeStore(t);

  const first = store.appendNote('../../escape', { stepNo: 1, type: 'note', text: 'first' });
  const second = store.appendNote('../../escape', { stepNo: 2, type: 'note', text: 'second' });

  assert.equal(typeof first.at, 'number');
  assert.equal(typeof second.at, 'number');
  assert.deepEqual(store.loadTaskNotes('../../escape'), [first, second]);
  assert.deepEqual(store.loadTaskNotes('.._.._escape'), [first, second]);

  const noteFile = path.join(store.root, 'notes', '.._.._escape.jsonl');
  const lines = fs.readFileSync(noteFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [first, second]);
  assert.equal(fs.existsSync(path.join(store.root, 'escape.jsonl')), false);
});

test('appendNote redacts sensitive values before writing and returning them', (t) => {
  const { store } = makeStore(t);
  const record = store.appendNote('task-1', {
    stepNo: 1,
    type: 'note',
    text: 'password=abc123 card 4111111111111111 mail user@example.com',
  });

  assert.match(record.text, /\[REDACTED\]/);
  assert.match(record.text, /\[CARD\]/);
  assert.match(record.text, /\[EMAIL\]/);
  const raw = fs.readFileSync(path.join(store.root, 'notes', 'task-1.jsonl'), 'utf8');
  assert.doesNotMatch(raw, /abc123|4111111111111111|user@example\.com/);
  assert.deepEqual(store.loadTaskNotes('task-1'), [record]);
});

test('missing task notes load as an empty list', (t) => {
  const { store } = makeStore(t);
  assert.deepEqual(store.loadTaskNotes('missing-task'), []);
});

test('owner-scoped stores do not share notes or experience', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gelab-owner-test-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const getDataDir = (...parts) => path.join(tempRoot, ...parts);
  const alice = createGelabMemoryStore({ owner: 'alice:session-1', getDataDir });
  const bob = createGelabMemoryStore({ owner: 'bob:session-1', getDataDir });

  alice.recordOutcome({ goal: 'open private page', summary: 'alice private summary', success: true });
  alice.appendNote('task-1', { text: 'alice note' });

  assert.equal(bob.findRelevantExperience('open private page').length, 0);
  assert.deepEqual(bob.loadTaskNotes('task-1'), []);
  assert.notEqual(alice.root, bob.root);
});

test('recordOutcome aggregates success and failure counts for the same app and goal', (t) => {
  const { store } = makeStore(t);
  const input = {
    goal: 'open settings',
    app: 'com.android.settings',
    summary: 'Open settings from the launcher',
    success: true,
  };

  const first = store.recordOutcome(input);
  const second = store.recordOutcome({ ...input, success: true });
  const third = store.recordOutcome({ ...input, success: false, summary: 'Open settings then retry' });

  assert.equal(first.hash, goalHash('com.android.settings:open settings'));
  assert.equal(second.hash, first.hash);
  assert.equal(third.hash, first.hash);
  assert.equal(first.successCount, 1);
  assert.equal(second.successCount, 2);
  assert.equal(third.successCount, 2);
  assert.equal(third.failureCount, 1);
  assert.equal(third.summary, 'Open settings from the launcher');
  assert.equal(third.lastOutcome, 'failed');
  assert.equal(typeof third.lastUsedAt, 'number');

  const experienceFile = path.join(store.root, 'experience.json');
  const persisted = JSON.parse(fs.readFileSync(experienceFile, 'utf8'));
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0], third);
});

test('recordOutcome redacts goals and summaries before persistence', (t) => {
  const { store } = makeStore(t);
  const item = store.recordOutcome({
    goal: 'login with password=abc123',
    app: 'com.example.app',
    summary: 'send mail to user@example.com using token: xyz',
    success: true,
  });

  assert.match(item.goal, /\[REDACTED\]/);
  assert.match(item.summary, /\[EMAIL\]/);
  assert.match(item.summary, /\[REDACTED\]/);
  const raw = fs.readFileSync(path.join(store.root, 'experience.json'), 'utf8');
  assert.doesNotMatch(raw, /abc123|user@example\.com|xyz/);
});

test('findRelevantExperience matches app history even when the wording differs', (t) => {
  const { store } = makeStore(t);
  store.recordOutcome({ goal: 'enable wifi', app: 'com.android.settings', summary: 'wifi path', success: true });
  store.recordOutcome({ goal: 'open chat', app: 'com.example.chat', summary: 'chat path', success: true });

  const matches = store.findRelevantExperience('a completely different goal', 'com.android.settings');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].app, 'com.android.settings');
  assert.equal(matches[0].summary, 'wifi path');
});

test('findRelevantExperience matches summary text, sorts by success, and caps at five', (t) => {
  const { store } = makeStore(t);
  for (let index = 0; index < 7; index += 1) {
    store.recordOutcome({
      goal: `open settings variant ${index}`,
      app: `com.example.app${index}`,
      summary: 'open settings from launcher',
      success: index !== 0,
    });
  }

  const matches = store.findRelevantExperience('open settings', null);
  assert.equal(matches.length, 5);
  const counts = matches.map((item) => item.successCount);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));
  assert.ok(counts[0] >= counts[counts.length - 1]);
});

test('findRelevantExperience returns no matches for an empty or unknown query', (t) => {
  const { store } = makeStore(t);
  store.recordOutcome({ goal: 'open settings', app: 'settings', summary: 'open settings', success: true });
  assert.deepEqual(store.findRelevantExperience('', null), []);
  assert.deepEqual(store.findRelevantExperience('unrelated phrase', null), []);
});

test('a non-array experience file is treated as empty', (t) => {
  const { store } = makeStore(t);
  fs.writeFileSync(path.join(store.root, 'experience.json'), '{"not":"an array"}\n', 'utf8');
  assert.deepEqual(store.findRelevantExperience('anything', 'anything'), []);
});

test('experience retention keeps at most the newest 200 outcomes', (t) => {
  const { store } = makeStore(t);
  for (let index = 0; index < 200; index += 1) {
    store.recordOutcome({ goal: `goal-${index}`, app: 'app', summary: `summary-${index}`, success: true });
  }
  store.recordOutcome({ goal: 'goal-200', app: 'app', summary: 'summary-200', success: true });

  const persisted = JSON.parse(fs.readFileSync(path.join(store.root, 'experience.json'), 'utf8'));
  assert.equal(persisted.length, 200);
  assert.equal(persisted[0].goal, 'goal-1');
  assert.equal(persisted[persisted.length - 1].goal, 'goal-200');
});

test('normal note and experience writes never persist screenshot artifacts', (t) => {
  const { store, tempRoot } = makeStore(t);
  store.appendNote('task-1', {
    stepNo: 1,
    type: 'reflection',
    frameId: 'abc123',
    width: 1200,
    height: 2670,
    mimeType: 'image/png',
    reason: 'screen advanced',
  });
  store.recordOutcome({
    goal: 'open settings',
    app: 'settings',
    summary: 'screen advanced to settings',
    success: true,
  });

  const files = listFiles(tempRoot);
  assert.deepEqual(files.map((file) => path.relative(store.root, file).split(path.sep).join('/')), [
    'experience.json',
    'notes/task-1.jsonl',
  ]);
  assert.equal(fs.existsSync(path.join(store.root, 'artifacts')), false);
  assert.equal(files.some((file) => /\.(?:png|jpe?g|webp)$/i.test(file)), false);
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /data:image\/|base64,|"png"/);
  }
});
