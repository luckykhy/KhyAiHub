'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const draft = require('./skillDraft');

const timeline = [
  { seq: 0, t: 1, type: 'action', action: 'clickElement', params: { target: '邮箱' }, result: { success: true, background: true } },
  { seq: 1, t: 2, type: 'narration', text: '先点邮箱' },
  { seq: 2, t: 3, type: 'annotation', kind: 'circle', points: [{ x: 1, y: 2 }], text: '重点' },
  { seq: 3, t: 4, type: 'frame', path: '/tmp/f.png' },
];

test('generateSkillDraft turns a multimodal timeline into manifest + prompt', () => {
  const d = draft.generateSkillDraft(timeline, { name: 'Login Flow' });
  assert.equal(d.name, 'login-flow');
  assert.equal(d.manifest.trigger, '/login-flow');
  assert.equal(d.counts.actions, 1);
  assert.match(d.prompt, /点击元素「邮箱」/);
  assert.match(d.prompt, /口述：先点邮箱/);
  assert.match(d.prompt, /关键帧：\/tmp\/f\.png/);
});

test('falls back to DesktopControl nodes when timeline is absent; saveSkillDraft writes files', () => {
  const graph = { name: 'Legacy', nodes: [{ id: 'n1', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'click', x: 1, y: 2 } } }], connections: [] };
  const d = draft.generateSkillDraft(graph);
  assert.equal(d.counts.actions, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-tbd-coloc-'));
  try {
    const saved = draft.saveSkillDraft(d, { skillsDir: dir });
    assert.equal(saved.ok, true);
    assert.ok(fs.existsSync(path.join(saved.dir, 'manifest.json')));
    assert.ok(fs.existsSync(path.join(saved.dir, 'prompt.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(draft.saveSkillDraft({}, { skillsDir: dir }).ok, false);
});
