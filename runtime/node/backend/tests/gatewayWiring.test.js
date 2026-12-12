const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src', 'services', 'gateway', 'aiGatewayGenerateMethod.js');

test('generate method contains routing wiring behind KHY_GATEWAY_ROUTING gate', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /KHY_GATEWAY_ROUTING/);
  assert.match(src, /_routingGroupsMod/);
  assert.match(src, /createRoutingGroup/);
  assert.match(src, /pickMember/);
  assert.match(src, /_intentRoutingMod/);
});

test('wiring only applies when gate env is 1', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /process\.env\.KHY_GATEWAY_ROUTING === '1'/);
});

test('wiring skips mesh hop requests', () => {
  const src = fs.readFileSync(SRC, 'utf8');
  assert.match(src, /!options\._meshHop/);
});
