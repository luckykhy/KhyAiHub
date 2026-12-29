'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const dualBrain = require('./index');

test('dualBrain facade exports router, capsule, anchor and worker dispatch', () => {
  assert.equal(typeof dualBrain.interjectionRouter.classifyInterjection, 'function');
  assert.equal(typeof dualBrain.taskCapsule.buildTaskCapsule, 'function');
  assert.equal(typeof dualBrain.hiddenRoutingAnchor.injectWorkerRoutingAnchor, 'function');
  assert.equal(typeof dualBrain.workerDispatch.dispatchWorker, 'function');
  assert.equal(dualBrain.interjectionRouter.classifyInterjection('继续').kind, 'continue');
});
