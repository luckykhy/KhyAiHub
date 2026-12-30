'use strict';

/**
 * gatewayModelChoices.healthTag.test.js — 锁定 [DESIGN-ARCH-228] 的健康标签呈现。
 *
 * 判级真源在 services/gateway/modelEntryCollection.js 的 `_healthOf()`（读
 * zenModelStability 账本），本文件只钉「拿到判级之后怎么变成一行字」：
 *   · exhausted → 报墙 + ETA；**ETA 过期整个省掉，绝不印负时长**；
 *   · flappy    → 只报「不稳」；
 *   · 未知判级 / 无样本 → ''，即**不造标签**（与今日逐字节相同）。
 *
 * 为什么值得单测：这三条从渲染帧里看不出来（帧里只有一个黄串），
 * 而「ETA 过期印出 -3 小时」这类回归会直接变成用户面前的谎话。
 */
const leaf = require('../../../../../../../terminal/src/cli/handlers/gatewayModelChoices');

// chalk 在无 FORCE_COLOR 的环境下退化为恒等函数 ⇒ 断言可以直接比文本。
const tag = (h) => leaf._formatHealthTag(h);

describe('_formatHealthTag 未知判级不造标签', () => {
  test('null / undefined / 空对象 / 未知 tier → 空串', () => {
    expect(tag(null)).toBe('');
    expect(tag(undefined)).toBe('');
    expect(tag({})).toBe('');
    expect(tag({ tier: '' })).toBe('');
    expect(tag({ tier: 'stable' })).toBe('');
    expect(tag({ tier: 'garbage' })).toBe('');
  });
});

describe('_formatHealthTag flappy（真抖动）', () => {
  test('只报「不稳」，不报墙、不报恢复时间', () => {
    const s = tag({ tier: 'flappy', resetAt: 0 });
    expect(s).toContain('不稳');
    expect(s).not.toContain('额度墙');
    expect(s).not.toContain('恢复');
  });
});

describe('_formatHealthTag exhausted（配额墙）', () => {
  test('有未来 resetAt → 报墙 + 约 N 小时', () => {
    const s = tag({ tier: 'exhausted', resetAt: Date.now() + 9 * 3600000 });
    expect(s).toContain('额度墙');
    expect(s).toContain('恢复');
    // 9 小时后 ⇒ 文案里的小时数应为 9（ceil）
    expect(s).toMatch(/约\s*9\s*小时/);
  });

  test('resetAt 已过期 → 整个省掉 ETA 子句，绝不印负时长', () => {
    const s = tag({ tier: 'exhausted', resetAt: Date.now() - 3 * 3600000 });
    expect(s).toContain('额度墙');
    expect(s).not.toContain('恢复');
    expect(s).not.toContain('小时');
    expect(s).not.toMatch(/-\s*\d/);
  });

  test('resetAt 缺失 / 为 0 / 垃圾 → 只报墙', () => {
    expect(tag({ tier: 'exhausted' })).toContain('额度墙');
    expect(tag({ tier: 'exhausted', resetAt: 0 })).not.toContain('恢复');
    expect(tag({ tier: 'exhausted', resetAt: 'not-a-number' })).not.toContain('恢复');
  });

  test('不足 1 小时 → 进位到 1 小时，不印「0 小时」', () => {
    const s = tag({ tier: 'exhausted', resetAt: Date.now() + 60 * 1000 });
    expect(s).toMatch(/约\s*1\s*小时/);
  });

  test('不给免费替代推荐（墙按出口 IP 共享，推荐同池模型是骗人）', () => {
    const s = tag({ tier: 'exhausted', resetAt: Date.now() + 9 * 3600000 });
    expect(s).not.toContain('更稳');
    expect(s).not.toContain('替代');
    expect(s).not.toContain('/model');
  });
});
