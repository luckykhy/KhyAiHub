'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const demo = require('./demoSession');

test('startDemoSession rejects a controller without startRecord', () => {
  const r = demo.startDemoSession(null);
  assert.equal(r.ok, false);
});

test('trialRunDemo dry-run compiles graph steps; empty graph fails honestly', async () => {
  const graph = {
    nodes: [
      { id: 'n_0', type: 'start' },
      { id: 'n_1', type: 'toolCall', data: { tool: 'DesktopControl', args: { action: 'click', x: 1, y: 2 } } },
      { id: 'n_end', type: 'end' },
    ],
    connections: [{ from: 'n_0', to: 'n_1', port: 'default' }, { from: 'n_1', to: 'n_end', port: 'default' }],
  };
  const dry = await demo.trialRunDemo(graph, {});
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.steps[0].args.action, 'click');
  const empty = await demo.trialRunDemo({ nodes: [], connections: [] });
  assert.equal(empty.ok, false);
});
