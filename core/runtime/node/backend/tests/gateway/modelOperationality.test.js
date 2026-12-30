'use strict';

/**
 * modelOperationality.test.js — 适配器可用性门槛（桌面/终端共用）。
 *
 * 2026-12-15 现场：api 通道的连通性探针 4s 超时 → 整个 api 池被隐藏，
 * 模型选择器只剩 CommandCode 的本地 CLI 行；用户选中「recursive/flint-v1.1:free」
 * 后被要求授权外部智能体委派（「我选的模型没有走 api 却非走委派」）。
 *
 * 锁死：api 是已配置 key 的多池代理，一次探针超时只能算告警，不能隐藏整池；
 * 鉴权/安装类失败仍然拦截。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isAdapterOperational,
  _isTransientProbeLikeReason,
  _isAuthOrInstallLikeReason,
} = require('../../src/services/gateway/modelOperationality');

const apiStatus = { type: 'api', enabled: true, available: true };

test('api 连通性探针超时 → 仍视为可用（不能隐藏整个池）', () => {
  assert.strictEqual(
    isAdapterOperational(apiStatus, {
      connectivity: { success: false, error: '探测超时: timeout (4s)' },
    }),
    true
  );
});

test('api 连通性失败是鉴权/安装类 → 仍不可用', () => {
  assert.strictEqual(
    isAdapterOperational(apiStatus, {
      connectivity: { success: false, error: '401 unauthorized: invalid api key' },
    }),
    false
  );
});

test('api 生成探针超时 → 告警放行；鉴权失败 → 拦截', () => {
  assert.strictEqual(
    isAdapterOperational(apiStatus, {
      connectivity: { success: true },
      generation: { success: false, error: 'Request timed out' },
    }),
    true
  );
  assert.strictEqual(
    isAdapterOperational(apiStatus, {
      connectivity: { success: true },
      generation: { success: false, error: '401 Invalid API key' },
    }),
    false
  );
});

test('非 api 通道连通性超时 → 保持不可用（行为不变）', () => {
  assert.strictEqual(
    isAdapterOperational(
      { type: 'kiro', enabled: true, available: true },
      { connectivity: { success: false, error: 'timeout' } }
    ),
    false
  );
});

test('分类函数自检：timeout/auth 词族判定', () => {
  assert.equal(_isTransientProbeLikeReason('timeout (4s)'), true);
  assert.equal(_isTransientProbeLikeReason('request timed out'), true);
  assert.equal(_isAuthOrInstallLikeReason('401 invalid api key'), true);
  assert.equal(_isAuthOrInstallLikeReason('permission denied'), true);
});
