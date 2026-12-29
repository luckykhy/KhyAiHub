'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WorkflowRecorder } = require('./workflowRecorder');

test('records multimodal timeline and returns graph + timeline on stop', () => {
  const rec = new WorkflowRecorder('s', { name: 'Demo' });
  rec.start();
  rec.onAction('click', { x: 1, y: 2 }, { success: true });
  rec.onNarration('点这里');
  rec.onAnnotation({ kind: 'circle', points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] });
  rec.onFrame({ path: '/tmp/f.png' });
  const graph = rec.stop();
  assert.deepEqual(graph.timeline.map((e) => e.type), ['action', 'narration', 'annotation', 'frame']);
  assert.ok(graph.nodes.length >= 3);
  assert.ok(graph.startedAt && graph.endedAt);
});

test('password text is masked in both timeline and workflow graph', () => {
  const rec = new WorkflowRecorder('s', { name: 'Pw' });
  rec.start();
  rec.onAction('type', { text: 'secret' }, { success: true, target: { role: 'password' } });
  rec.onAction('type', { text: 'visible' }, { success: true });
  const graph = rec.stop();
  assert.equal(graph.timeline[0].params.text, '***');
  assert.ok(!JSON.stringify(graph).includes('secret'));
  const typeNode = graph.nodes.find((n) => n.data && n.data.args && n.data.args.action === 'type');
  assert.equal(typeNode.data.args.text, '***');
});

test('empty multimodal inputs are ignored', () => {
  const rec = new WorkflowRecorder('s', {});
  rec.start();
  assert.equal(rec.onNarration('  '), null);
  assert.equal(rec.onAnnotation({}), null);
  assert.equal(rec.onFrame({}), null);
  assert.deepEqual(rec.getTimeline(), []);
});
