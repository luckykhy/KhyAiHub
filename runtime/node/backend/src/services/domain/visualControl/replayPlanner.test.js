'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planReplay } = require('./replayPlanner');

test('replay follows connections and substitutes declared parameters', () => {
  const graph = {
    nodes: [
      { id: 'start', type: 'start' },
      { id: '2', type: 'toolCall', data: { tool: 'DesktopControl', args: { path: '{{path}}' } } },
      { id: '1', type: 'toolCall', data: { tool: 'DesktopControl', args: { x: 1 } } },
    ],
    connections: [{ from: 'start', to: '1', port: 'default' }, { from: '1', to: '2', port: 'default' }],
  };
  const result = planReplay(graph, { params: { '{{path}}': '/tmp/artifact' } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.steps.map((step) => step.nodeId), ['1', '2']);
  assert.equal(result.steps[1].args.path, '/tmp/artifact');
});

test('replay skips unsupported tools and rejects graphs with no runnable step', () => {
  const skipped = planReplay({ nodes: [{ id: '1', type: 'toolCall', data: { tool: 'Shell' } }] });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.steps[0].skipped, '不支持的工具节点: Shell');
  assert.equal(planReplay(null).ok, false);
});
