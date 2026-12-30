'use strict';

/**
 * visualControlCatalog.test.js — 能力目录与只读工具（T-V1）回归锁。
 *
 * 锁：
 *   1. catalogShape：三线缺失/多字段都降级为契约内条目，绝不抛；
 *   2. catalog：单线探测失败只降级该线；注入替身可驱动；
 *   3. VisualControlTool：只读面只认 catalog/status，未知动作 isReadOnly=false 且 execute 拒绝；
 *   4. 工具注册表能发现它（loadTools 后 getAll 含 VisualControl）。
 *
 * node:test 方言（与同目录 guiEval/gelab 套件一致；jest 侧按 node:test 标记排除）。
 */

const test = require('node:test');
const assert = require('node:assert');

const shape = require('../../src/services/domain/visualControl/catalogShape');
const { buildCatalog } = require('../../src/services/domain/visualControl/catalog');
const VisualControlTool = require('../../src/tools/VisualControlTool');

test('shapeCatalog：缺失的线降级为 unavailable 条目，汇总只数可用', () => {
  const cat = shape.shapeCatalog([{ line: 'desktop', available: true, mode: 'on', tools: ['DesktopControl'] }], { enabled: true });
  assert.strictEqual(cat.lines.length, 3);
  assert.strictEqual(cat.summary.availableCount, 1);
  const phone = cat.lines.find((l) => l.line === 'phone');
  assert.strictEqual(phone.available, false);
  assert.ok(phone.reason.includes('未探测'));
});

test('shapeLine：契约外字段被计入 reason（不静默吞掉）', () => {
  const line = shape.shapeLine({ line: 'desktop', available: true, extraneous: 1 });
  assert.ok(line.reason.includes('extraneous'), line.reason);
  assert.deepStrictEqual(Object.keys(line).sort(), ['available', 'detail', 'line', 'mode', 'reason', 'tools']);
});

test('shapeCatalog：KHY_VISUAL_CATALOG=off 时目录整体降级', () => {
  const cat = shape.shapeCatalog(null, { enabled: false });
  assert.strictEqual(cat.enabled, false);
  assert.strictEqual(cat.summary.availableCount, 0);
  assert.ok(cat.lines[0].reason.includes('KHY_VISUAL_CATALOG'));
});

test('buildCatalog：注入替身驱动三线，单线抛错不拖垮其他线', () => {
  const cat = buildCatalog({
    desktopController: {
      capabilities: () => ({ success: true, summary: { canSee: true, canActuate: false } }),
    },
    browserSession: { isActive: () => false },
    gelabConfig: {
      resolveGelabConfig: () => ({ enabled: true }),
    },
    phoneBridge: { resolvePhoneBridgeConfig: () => ({ serial: 'emulator-5554' }) },
  });
  assert.strictEqual(cat.summary.availableCount, 3);
  const browser = cat.lines.find((l) => l.line === 'browser');
  assert.strictEqual(browser.mode, 'lazy');
  const phone = cat.lines.find((l) => l.line === 'phone');
  assert.ok(phone.detail.includes('emulator-5554'));

  const broken = buildCatalog({
    desktopController: { capabilities: () => { throw new Error('boom'); } },
    browserSession: { isActive: () => true },
  });
  assert.strictEqual(broken.lines.find((l) => l.line === 'desktop').available, false);
  assert.ok(broken.lines.find((l) => l.line === 'browser').available);
});

test('VisualControlTool：只读面只认 catalog/status，未知动作不受只读放行', async () => {
  const tool = new VisualControlTool();
  assert.strictEqual(tool.isReadOnly({ action: 'catalog' }), true);
  assert.strictEqual(tool.isReadOnly({ action: 'status' }), true);
  assert.strictEqual(tool.isReadOnly({ action: 'run' }), false);
  assert.strictEqual(tool.isReadOnly({ action: 'verify' }), false);

  const bad = await tool.execute({ action: 'run' }, {});
  assert.strictEqual(bad.success, false);
  assert.ok(bad.error.includes('未知 action'));

  const ok = await tool.execute({ action: 'catalog' }, {});
  assert.strictEqual(ok.success, true);
  assert.strictEqual(ok.catalog.lines.length, 3);
});

test('工具注册表能发现 VisualControl', async () => {
  const registry = require('../../src/tools');
  await registry.loadTools();
  const all = registry.getAll();
  assert.ok(all.has('VisualControl'), `registered=${[...all.keys()].slice(0, 10).join(',')}…`);
});
