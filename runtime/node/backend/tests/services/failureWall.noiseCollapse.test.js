'use strict';

/**
 * failureWall.noiseCollapse.test.js — 2026-11-30 修线（failure-wall-noise）的回归锁。
 *
 * 用户实测（见 works/data/khy/feedback/failure-wall-noise-20261130/）：一次
 * 「两条已配通道额度用尽」的失败，屏幕上「真实失败原因」墙 15 条里 12 条是本机
 * 从未配置的通道（kiro/cursor/trae…，每条重复同一段「未注册、未启用或未安装」
 * 长建议），「内部已尝试 17 次请求」把从未发出的请求算成发出去的，末行同时写着
 * 「输入「继续」重试」和「重试无用」。
 *
 * 修法四件套（都在展示/记账层，不动路由与 errorType 分类）：
 *   B 源头：级联跳过记录补 virtualSkip:true（aiGatewayGenerateMethod:4944）；
 *   C 墙  ：real/skipped 分区，跳过归拢成末尾一行，全跳过时按今日行为全量展示；
 *   D 计数：「内部已尝试 N 次」只数真实请求；
 *   A 提示：非瞬态真因（advice 自带「重试无用」）不加「输入继续重试」前缀。
 *
 * 本文件锁新契约；判据与归拢行的单一真源是 gateway/failureReasonRanking 的
 * partitionRealAndSkipped / summarizeSkipped（两墙共用，不写第二份判据）。
 */

const path = require('path');

const BE = path.resolve(__dirname, '../..');
const gateway = require(path.join(BE, 'src/services/gateway/aiGateway.js'));
const helpers = require(path.join(BE, 'src/cli/aiGatewayGenerateHelpers.js'));
const rank = require(path.join(BE, 'src/services/gateway/failureReasonRanking.js'));
const { CONTINUE_HINT } = require(path.join(BE, 'src/services/query')).continuation;

const ZEN_ERR = JSON.stringify({
  type: 'error',
  error: {
    type: 'FreeUsageLimitError',
    message: 'Free usage limit reached. Free tier resets hourly.',
  },
});
const ENDPOINT_ERR = JSON.stringify({
  type: 'error',
  error: { type: 'server_error', message: 'Upstream request failed: Endpoint is unavailable.' },
});

const real = (adapter, error, statusCode, errorType) => ({
  success: false,
  adapterKey: adapter,
  provider: adapter,
  error,
  statusCode,
  errorType,
});

// 级联跳过记录的今日源头形状（aiGatewayGenerateMethod:4944 + virtualSkip）。
const skip = (key, display) => ({
  success: false,
  adapterKey: key,
  provider: display,
  error: `${display} unavailable`,
  statusCode: 0,
  errorType: 'unavailable',
  virtualSkip: true,
});

const SKIPS = [
  ['kiro', 'Kiro IDE'],
  ['cursor', 'Cursor IDE'],
  ['trae', 'Trae IDE'],
  ['vscode', 'VSCode'],
  ['warp', 'Warp'],
  ['cursor2api', 'cursor2api'],
  ['relay_api', 'relay_api'],
  ['cliTool', 'CLI Tool'],
  ['openclaw', 'OpenClaw'],
  ['opencode', 'opencode'],
  ['acpAgent', 'ACP Agent'],
  ['webRelay', 'Web Relay'],
].map(([k, d]) => skip(k, d));

const MIXED = [
  real('OpenCode Zen', ZEN_ERR, 429, 'network'),
  real('api', ZEN_ERR, 429, 'network'),
  real('api', 'Too Many Requests', 0, 'rate_limit'),
  ...SKIPS,
];

const NOISE_LINE = '该通道未注册、未启用或未安装';

describe('C · 失败墙：真实失败逐条，未参与通道归拢一行', () => {
  test('① 网关 content 墙：3 条真实失败 + 1 行归拢，无逐条噪音', () => {
    const wall = gateway.__test__._buildFailureReasonSection(MIXED, 10);
    expect(wall).toContain('- OpenCode Zen (429) [上游免费额度用尽]:');
    expect(wall).toContain('- api (429) [上游免费额度用尽]:');
    expect(wall).toContain('- api [rate_limit]:');
    expect(wall).toContain('- 另有 12 个通道未参与本次请求（未安装/未启用或失败冷却中）：kiro、cursor、trae 等 12 个');
    // 12 条跳过一条都不逐条上墙，那段重复建议整体消失。
    expect(wall).not.toContain('kiro [unavailable]');
    expect(wall).not.toContain(NOISE_LINE);
    expect(wall).not.toContain('还有 5 条失败记录');
  });

  test('② aiChatCore 侧墙同契约（同上游合并行为不变）', () => {
    const wall = helpers._formatGatewayFailureDetails({
      success: false,
      errorType: 'unavailable',
      attempts: MIXED,
    });
    expect(wall).toContain('- OpenCode Zen +1 个适配器 (429) [上游免费额度用尽]:');
    expect(wall).toContain('- api [rate_limit]:');
    expect(wall).toContain('- 另有 12 个通道未参与本次请求');
    expect(wall).not.toContain(NOISE_LINE);
  });

  test('③ 零配置机器（全跳过）按今日行为全量展示，不归拢', () => {
    const only = SKIPS.slice(0, 9).map((a) => ({ ...a, adapterKey: `k${a.adapterKey}` }));
    const wall = gateway.__test__._buildFailureReasonSection(only, 8);
    expect(wall).toContain('- kkiro [unavailable]:');
    expect(wall).toContain('- ... 还有 1 条失败记录');
    expect(wall).not.toContain('另有');
  });

  test('④ 归拢行在末行，且不进「还有 N 条」计数', () => {
    const many = [
      ...Array.from({ length: 12 }, (_, i) => real(`r${i}`, `boom ${i}`, 500, 'server_error')),
      ...SKIPS,
    ];
    const wall = gateway.__test__._buildFailureReasonSection(many, 10);
    const lines = wall.split('\n');
    expect(lines[lines.length - 1]).toContain('另有 12 个通道未参与本次请求');
    // 12 条真实全部越过 maxLines=10：隐藏 2 条，归拢行不计入这个差。
    expect(wall).toContain('- ... 还有 2 条失败记录');
  });
});

describe('D · 「内部已尝试 N 次请求」只数真实请求', () => {
  test('① 混合：只数 3 次，名单不含从未尝试的通道', () => {
    const note = helpers._buildRecoveryAttemptsNote(
      { attempts: MIXED, errorType: 'unavailable' },
      'unavailable'
    );
    expect(note).toContain('内部已尝试 3 次请求（OpenCode Zen、api）');
    expect(note).not.toContain('Kiro');
    expect(note).not.toContain('Cursor');
  });

  test('② 全跳过：不写「已尝试 0 次」，整块注记缺席', () => {
    const note = helpers._buildRecoveryAttemptsNote(
      { attempts: SKIPS, errorType: 'unavailable' },
      'unavailable'
    );
    expect(note).toBe('');
  });
});

describe('A · 续接提示：非瞬态真因不教人重试', () => {
  test('① 额度用尽（transient:false）：advice 原样返回，无「继续」前缀', () => {
    const hint = helpers._honestContinueHint(
      { attempts: [real('OpenCode Zen', ZEN_ERR, 429, 'network')] },
      { env: process.env }
    );
    expect(hint).toBe('额度按出口 IP 计，重试无用；请等配额恢复，或 /model 换用付费/其它通道。');
    expect(hint).not.toContain('继续');
  });

  test('② 端点不可用（transient:true）：保留「输入继续重试」前缀', () => {
    const hint = helpers._honestContinueHint(
      { attempts: [real('api', ENDPOINT_ERR, 0, 'network')] },
      { env: process.env }
    );
    expect(hint).toBe('输入「继续」重试；属瞬态，稍后重试可自愈；也可 /model 换一个更稳的通道。');
  });

  test('③ 认不出真因：回落通用 CONTINUE_HINT', () => {
    const hint = helpers._honestContinueHint(
      { attempts: [real('api', 'some odd failure text', 0, 'auth')] },
      { env: process.env }
    );
    expect(hint).toBe(CONTINUE_HINT);
  });

  test('④ 门关（KHY_UPSTREAM_TRUTH_LABEL=0）：逐字节回落 CONTINUE_HINT', () => {
    const prev = process.env.KHY_UPSTREAM_TRUTH_LABEL;
    process.env.KHY_UPSTREAM_TRUTH_LABEL = '0';
    try {
      const hint = helpers._honestContinueHint(
        { attempts: [real('OpenCode Zen', ZEN_ERR, 429, 'network')] },
        { env: process.env }
      );
      expect(hint).toBe(CONTINUE_HINT);
    } finally {
      if (prev === undefined) delete process.env.KHY_UPSTREAM_TRUTH_LABEL;
      else process.env.KHY_UPSTREAM_TRUTH_LABEL = prev;
    }
  });
});

describe('单一真源 · partitionRealAndSkipped / summarizeSkipped', () => {
  test('① 分区只认 virtualSkip，不 mutate 入参', () => {
    const input = [real('a', 'x', 500, 'server_error'), skip('kiro', 'Kiro IDE')];
    const snapshot = JSON.stringify(input);
    const { real: r, skipped } = rank.partitionRealAndSkipped(input);
    expect(r.map((a) => a.adapterKey)).toEqual(['a']);
    expect(skipped.map((a) => a.adapterKey)).toEqual(['kiro']);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  test('② 归拢行按通道去重、最多点名 3 个、其余折成计数', () => {
    const dup = [skip('kiro', 'Kiro IDE'), skip('kiro', 'Kiro IDE')];
    expect(rank.summarizeSkipped(dup)).toBe(
      '- 另有 1 个通道未参与本次请求（未安装/未启用或失败冷却中）：kiro'
    );
    const many = SKIPS.map((a) => ({ ...a }));
    expect(rank.summarizeSkipped(many)).toContain('kiro、cursor、trae 等 12 个');
  });

  test('③ 无跳过 → 空串（经分区喂入，不是把真实失败传进去）', () => {
    expect(rank.summarizeSkipped([])).toBe('');
    const { skipped } = rank.partitionRealAndSkipped([real('a', 'x', 500, 'server_error')]);
    expect(rank.summarizeSkipped(skipped)).toBe('');
  });
});
