'use strict';

const {
  shouldBypassPinnedModelCooldown,
  isEnabled,
} = require('../../../src/services/gateway/pinnedModelCooldownScope');

describe('pinnedModelCooldownScope 钉选模型跨模型冷却放行', () => {
  const pinned = { userPinnedAdapter: true, strictPreferred: true };

  test('钉选 + 冷却来自另一模型 → 放行', () => {
    expect(
      shouldBypassPinnedModelCooldown({
        cached: { model: 'api:cc_switch_c_22a592f9b6:tierflow_pro', errorType: 'timeout' },
        currentModel: 'api:cc_switch_c_fad4d4e1de:deepseek/deepseek-v4.1-flash',
        options: pinned,
        env: {},
      }),
    ).toBe(true);
  });

  test('同模型仍尊重冷却', () => {
    expect(
      shouldBypassPinnedModelCooldown({
        cached: { model: 'm', errorType: 'timeout' },
        currentModel: 'm',
        options: pinned,
        env: {},
      }),
    ).toBe(false);
  });

  test('非钉选请求不放行', () => {
    expect(
      shouldBypassPinnedModelCooldown({
        cached: { model: 'other' },
        currentModel: 'm',
        options: { userPinnedAdapter: false, strictPreferred: true },
        env: {},
      }),
    ).toBe(false);
  });

  test('缺模型串保守不放行', () => {
    expect(
      shouldBypassPinnedModelCooldown({
        cached: { errorType: 'timeout' },
        currentModel: 'm',
        options: pinned,
        env: {},
      }),
    ).toBe(false);
  });

  test('门关回退旧行为', () => {
    expect(isEnabled({ KHY_PINNED_COOLDOWN_SCOPE: 'off' })).toBe(false);
    expect(
      shouldBypassPinnedModelCooldown({
        cached: { model: 'other' },
        currentModel: 'm',
        options: pinned,
        env: { KHY_PINNED_COOLDOWN_SCOPE: '0' },
      }),
    ).toBe(false);
  });
});
