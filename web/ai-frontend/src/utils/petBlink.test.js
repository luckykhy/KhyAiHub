/**
 * petBlink (web) —— 自然眨眼节律与眼位锚点的契约测试。
 * 与 desktop/tests/petBlink.test.mjs 同口径，锁住「不粘住闭眼」和频率分布。
 */
import { test, expect } from 'vitest';
import {
  BLINK_MIN_MS,
  BLINK_MAX_MS,
  BLINK_PAUSE_MIN_MS,
  BLINK_PAUSE_MAX_MS,
  BLINK_CLOSED_MIN_MS,
  BLINK_CLOSED_MAX_MS,
  DOUBLE_GAP_MAX_MS,
  advanceBlinkPhase,
  faceAnchorOf,
  initialBlinkPhase,
} from './petBlink';

const FIXED = () => 0.5;

test('anchors: female and male eyes sit inside the sprite with skin-tone lids', () => {
  for (const id of ['female', 'male', 'koi']) {
    const a = faceAnchorOf(id);
    expect(a.eyeU - a.eyeSep - a.eyeW / 2).toBeGreaterThan(0);
    expect(a.eyeU + a.eyeSep + a.eyeW / 2).toBeLessThan(1);
    expect(a.eyeV).toBeGreaterThan(0.2);
    expect(a.eyeV).toBeLessThan(0.5);
    expect(a.lidColor).toMatch(/^#[0-9a-f]{6}$/i);
  }
});

test('natural rhythm: irregular gaps with long pauses, closed never sticks', () => {
  let phase = initialBlinkPhase(0, Math.random);
  const gaps = [];
  let lastCloseAt = phase.nextAt;
  let maxClosedRun = 0;
  let closedRun = 0;
  let wasClosed = false;
  for (let now = 0; now <= 600_000; now += 40) {
    const step = advanceBlinkPhase(phase, now, Math.random);
    phase = step.phase;
    if (step.phase.closeAt !== lastCloseAt) {
      gaps.push(step.phase.closeAt - lastCloseAt);
      lastCloseAt = step.phase.closeAt;
    }
    if (step.closed) {
      closedRun += 40;
      if (!wasClosed) {
        expect(step.durationMs).toBeGreaterThanOrEqual(BLINK_CLOSED_MIN_MS);
        expect(step.durationMs).toBeLessThanOrEqual(BLINK_CLOSED_MAX_MS);
      }
    } else {
      maxClosedRun = Math.max(maxClosedRun, closedRun);
      closedRun = 0;
    }
    wasClosed = step.closed;
  }
  expect(maxClosedRun).toBeLessThanOrEqual(BLINK_CLOSED_MAX_MS + 40);
  expect(wasClosed).toBe(false);
  expect(gaps.filter((g) => g >= BLINK_PAUSE_MIN_MS).length).toBeGreaterThanOrEqual(10);
  expect(gaps.filter((g) => g >= BLINK_MIN_MS && g <= BLINK_MAX_MS + BLINK_CLOSED_MAX_MS).length)
    .toBeGreaterThan(gaps.length * 0.5);
});

test('throttled tick resumes open, never stuck closed', () => {
  const phase = initialBlinkPhase(0, FIXED);
  const jumped = advanceBlinkPhase(phase, 3_600_000, FIXED);
  expect(jumped.closed).toBe(false);
  expect(jumped.phase.nextAt).toBeGreaterThanOrEqual(3_600_000 + BLINK_MIN_MS);
  expect(jumped.phase.nextAt).toBeLessThanOrEqual(3_600_000 + BLINK_PAUSE_MAX_MS + DOUBLE_GAP_MAX_MS);
});
