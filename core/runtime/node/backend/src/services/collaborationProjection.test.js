'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const projection = require('./collaborationProjection');

test('collaborationProjection verifies an empty rebuilt database', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-projection-colocated-'));
  t.after(() => { projection.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const filePath = path.join(dir, 'projection.db');
  projection.init({ filePath });
  assert.equal(projection.verify([]).ok, true);
  assert.equal(projection.rebuild([], { filePath }).ok, true);
  assert.deepEqual(projection.timeline(), []);
});
