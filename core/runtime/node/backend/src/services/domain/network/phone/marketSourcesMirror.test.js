'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', '..', '..', '..');
const assetPath = path.join(ROOT, 'apk/khy-os-client-app/assets/market_sources.json');
const defaultsPath = path.join(ROOT, 'core/runtime/node/backend/src/constants/serviceDefaults.js');

test('phone built-in market sources mirror serviceDefaults', () => {
  const asset = JSON.parse(fs.readFileSync(assetPath, 'utf8'));
  const defaults = fs.readFileSync(defaultsPath, 'utf8');
  assert.equal(asset.schema, 'khy-market-sources/1');
  const ids = new Set();
  for (const source of asset.sources) {
    assert.equal(source.builtin, true);
    assert.ok(!ids.has(source.id), `duplicate source id ${source.id}`);
    ids.add(source.id);
    for (const url of source.baseUrls) {
      assert.ok(defaults.includes(url), `${source.id} URL missing from serviceDefaults: ${url}`);
    }
    if (source.rawBaseUrl) {
      assert.ok(defaults.includes(source.rawBaseUrl), `${source.id} raw base missing from serviceDefaults`);
    }
  }
  assert.deepEqual([...ids].sort(), ['kimi-code', 'mcp-registry', 'open-vsx', 'stepfun-openclaw']);
});
