'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const em = require('./elementModel');

test('normalize preserves accessibility locator fields including hwnd', () => {
  const el = em.normalizeAll([
    { role: 'ControlType.Pane', name: '提交', x: 1, y: 2, w: 30, h: 10, rid: '1.2', aid: 'btn', hwnd: 4321, window: 'Demo' },
  ])[0];
  assert.equal(el.locator.rid, '1.2');
  assert.equal(el.locator.aid, 'btn');
  assert.equal(el.locator.hwnd, 4321);
  assert.equal(el.locator.window, 'Demo');
  assert.equal(el.background, true);
  assert.equal(em.hasBackgroundLocator(el), true);
});

test('OCR elements have no invented locator; resolveTarget resolves id/name', () => {
  const ocr = em.normalizeAll([{ role: 'text', name: '登录', x: 0, y: 0, w: 10, h: 10, source: 'ocr' }])[0];
  assert.equal(ocr.locator, null);
  assert.equal(ocr.background, false);
  const list = em.normalizeAll([
    { role: 'button', name: '提交', x: 0, y: 0, w: 10, h: 10 },
    { role: 'button', name: '取消', x: 0, y: 20, w: 10, h: 10 },
  ]);
  assert.equal(em.resolveTarget(list, 'e2').element.name, '取消');
  assert.equal(em.resolveTarget(list, '提交').element.id, 'e1');
  assert.equal(em.resolveTarget(list, '不存在').ok, false);
});
