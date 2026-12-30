// apiTestRetention.test.mjs — 保留策略的纯决策回归。
//
// 钉住：档位映射（off/1d/3d/7d/30d）、未知值回退 7 天、关闭开关后不清理。
// 「重启后清理策略仍然生效」= 设置存在 settings.json，启动时读同一份纯决策；
// 本文件保证决策本身是确定性的（不依赖进程内状态）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { retentionToMs, shouldAutoCleanup, DEFAULT_API_TEST_RETENTION } from '../src/main/apiTestRetention.ts';

const DAY = 24 * 60 * 60 * 1000;

test('保留档位映射：off=0，其余按天数', () => {
  assert.equal(retentionToMs('off'), 0);
  assert.equal(retentionToMs('forever'), 0);
  assert.equal(retentionToMs('0'), 0);
  assert.equal(retentionToMs('1d'), DAY);
  assert.equal(retentionToMs('3d'), 3 * DAY);
  assert.equal(retentionToMs('7d'), 7 * DAY);
  assert.equal(retentionToMs('30d'), 30 * DAY);
});

test('未知/缺失档位回退默认 7 天（绝不返回 NaN）', () => {
  assert.equal(retentionToMs(undefined), 7 * DAY);
  assert.equal(retentionToMs(null), 7 * DAY);
  assert.equal(retentionToMs('90d'), 7 * DAY);
  assert.equal(retentionToMs('garbage'), 7 * DAY);
  assert.equal(DEFAULT_API_TEST_RETENTION, '7d');
});

test('自动清理开关：关闭 / 永久保留 / 缺省', () => {
  assert.equal(shouldAutoCleanup({ apiTestAutoCleanup: false, apiTestRetention: '7d' }), false);
  assert.equal(shouldAutoCleanup({ apiTestAutoCleanup: true, apiTestRetention: 'off' }), false);
  assert.equal(shouldAutoCleanup({ apiTestAutoCleanup: true, apiTestRetention: '7d' }), true);
  // 缺省 = 默认开 + 默认 7 天（与 settingsStore DEFAULTS 一致）
  assert.equal(shouldAutoCleanup({}), true);
  assert.equal(shouldAutoCleanup(null), false);
});
