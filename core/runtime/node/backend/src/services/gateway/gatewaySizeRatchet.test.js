'use strict';

const fs = require('fs');
const path = require('path');

const GATEWAY_DIR = __dirname;
const BASELINE_FILE = path.resolve(__dirname, '../../../config/gateway-size-baseline.json');
const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));

describe('gateway file-size ratchet', () => {
  for (const [file, maxLines] of Object.entries(baseline.files || {})) {
    test(`${file} <= ${maxLines} lines`, () => {
      const target = path.join(GATEWAY_DIR, file);
      const lines = fs.readFileSync(target, 'utf8').split(/\r?\n/).length;
      expect(lines).toBeLessThanOrEqual(maxLines);
    });
  }
});
