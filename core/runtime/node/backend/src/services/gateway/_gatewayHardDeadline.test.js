'use strict';

const { createGatewayDeadline } = require('./_gatewayHardDeadline');

describe('gateway hard deadline', () => {
  test('real progress extends the deadline, but the absolute ceiling still wins', () => {
    let now = 1_000_000;
    const deadline = createGatewayDeadline({
      optionsTimeoutMs: 10_000,
      nowFn: () => now,
      env: { KHY_GATEWAY_HARD_TIMEOUT: '1' },
    });
    expect(deadline).not.toBeNull();

    // Without progress the one-shot wall clock fires exactly at startedAt + budget.
    expect(deadline.exceeded(now + 9_999)).toBe(false);
    expect(deadline.exceeded(now + 10_000)).toBe(true);

    // A real chunk at +8s moves the deadline to last-progress + budget.
    now += 8_000;
    deadline.extend(now);
    expect(deadline.exceeded(now + 9_000)).toBe(false);

    // Even with progress, startedAt + HARD_TIMEOUT_MAX is an absolute ceiling.
    const ceiling = 1_000_000 + 1_800_000;
    deadline.extend(ceiling);
    expect(deadline.remainingMs(ceiling)).toBe(0);
    expect(deadline.exceeded(ceiling)).toBe(true);
  });

  test('extend never revives a deadline past the configured absolute maximum', () => {
    let now = 5_000_000;
    const deadline = createGatewayDeadline({
      optionsTimeoutMs: 300_000,
      nowFn: () => now,
      env: { KHY_GATEWAY_HARD_TIMEOUT: '1' },
    });
    const ceiling = 5_000_000 + 1_800_000;
    now = ceiling + 60_000;
    deadline.extend(now);
    expect(deadline.exceeded(ceiling)).toBe(true);
  });
});
