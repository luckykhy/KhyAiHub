'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { derivePageRegions } = require('./pageLayoutRegions');

test('prefers phone-provided regions without OCR', () => {
  const result = derivePageRegions({
    regions: [{ id: 'region:1', label: '登录', role: 'Button', bounds: { x: 10, y: 20, w: 100, h: 40 }, nodeRefs: ['r.0'], clickableRefs: ['r.0'] }],
    screenWidth: 1080,
    screenHeight: 2340,
  });
  assert.equal(result.source, 'phone_regions');
  assert.equal(result.regionsAvailable, true);
  assert.equal(result.regions[0].label, '登录');
});

test('merges overlapping treeNodes into non-overlapping regions', () => {
  const nodes = [
    { ref: 'a', text: '大区域', className: 'android.widget.LinearLayout', clickable: false, visibleToUser: true, boundsInScreen: { x: 0, y: 0, w: 500, h: 800 } },
    { ref: 'b', text: '按钮', className: 'android.widget.Button', clickable: true, visibleToUser: true, boundsInScreen: { x: 20, y: 30, w: 120, h: 50 } },
    { ref: 'c', text: '密码', className: 'android.widget.EditText', password: true, visibleToUser: true, boundsInScreen: { x: 0, y: 900, w: 200, h: 60 } },
  ];
  const result = derivePageRegions({ treeNodes: nodes, scale: 1, scaleY: 1, screenWidth: 1080, screenHeight: 2340 });
  assert.equal(result.source, 'tree_nodes');
  assert.equal(result.regions.length, 1);
  assert.equal(result.regions[0].label, '大区域');
  assert.equal(result.regions[0].nodeRefs[0], 'a');
});

test('falls back to a coarse screen grid when no nodes are available', () => {
  const result = derivePageRegions({ screenWidth: 1080, screenHeight: 2340, foregroundPackage: 'com.example' }, { maxRegions: 4 });
  assert.equal(result.source, 'screen_grid');
  assert.equal(result.regions.length, 4);
  assert.equal(result.regions[0].role, 'page_grid');
  assert.equal(result.regions[0].packageName, 'com.example');
});

test('maxRegions is clamped and empty input is safe', () => {
  assert.equal(derivePageRegions(null).regions.length, 9);
  assert.ok(derivePageRegions({ treeNodes: [] }, { maxRegions: 999 }).regions.length <= 24);
});
