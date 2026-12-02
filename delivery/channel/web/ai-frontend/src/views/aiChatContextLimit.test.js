/**
 * Context-limit slider pure logic (aiChatContextLimit.js).
 *
 * The slider lets the user cap the auto-mode context denominator; the hard
 * parts — what may be restored from localStorage, what happens when the
 * backend's max-known-context-window finally arrives, what the thumb shows
 * before the user ever drags — are pure and pinned here. The ceilings are
 * never hardcoded here: maxKnown comes from the backend envelope.
 *
 * Run: npx vitest run src/views/aiChatContextLimit.test.js
 */
import { describe, it, expect } from 'vitest';
import {
  CTX_LIMIT_SLIDER_MIN,
  CTX_LIMIT_STORAGE_KEY,
  parseStoredContextLimit,
  reconcileContextLimitWithMaxKnown,
  sliderDisplayLimit,
} from './aiChatContextLimit';

const MIN = CTX_LIMIT_SLIDER_MIN;

describe('parseStoredContextLimit: mount-time restore validates only the lower bound', () => {
  it('accepts finite integers at or above the slider minimum', () => {
    expect(parseStoredContextLimit('32768')).toBe(32768);
    expect(parseStoredContextLimit('200000')).toBe(200000);
    expect(parseStoredContextLimit('1048576')).toBe(1048576);
  });

  it('rejects anything below the minimum (old/foreign/corrupt value)', () => {
    expect(parseStoredContextLimit('32767')).toBeNull();
    expect(parseStoredContextLimit('0')).toBeNull();
    expect(parseStoredContextLimit('-100000')).toBeNull();
  });

  it('rejects non-integers and non-numeric junk as "follow model"', () => {
    expect(parseStoredContextLimit('500.5')).toBeNull();
    expect(parseStoredContextLimit('abc')).toBeNull();
    expect(parseStoredContextLimit('')).toBeNull();
    expect(parseStoredContextLimit(null)).toBeNull();
    expect(parseStoredContextLimit(undefined)).toBeNull();
    expect(parseStoredContextLimit('NaN')).toBeNull();
    // Number('') is 0 and Number('  ') is 0 — both below min, caught above.
    expect(parseStoredContextLimit('   ')).toBeNull();
  });

  it('honors a caller-supplied minimum', () => {
    expect(parseStoredContextLimit('4096', 4096)).toBe(4096);
    expect(parseStoredContextLimit('4095', 4096)).toBeNull();
  });

  it('slider minimum matches the backend context hard floor (32768)', () => {
    // The floor must track contextRouter's KHY_CONTEXT_HARD_FLOOR default;
    // if the backend floor moves, this constant moves with it.
    expect(MIN).toBe(32768);
  });

  it('storage key stays the underscore-style khy_*_theme sibling', () => {
    expect(CTX_LIMIT_STORAGE_KEY).toBe('khy_ai_context_window_limit');
  });
});

describe('reconcileContextLimitWithMaxKnown: upper-bound recheck when maxKnown arrives', () => {
  it('keeps a null limit null (follow-model users are untouched)', () => {
    expect(reconcileContextLimitWithMaxKnown(null, 1048576)).toBeNull();
    expect(reconcileContextLimitWithMaxKnown(null, 0)).toBeNull();
  });

  it('does nothing while maxKnown is not ready (0 = old daemon / not sent)', () => {
    expect(reconcileContextLimitWithMaxKnown(500000, 0)).toBe(500000);
    expect(reconcileContextLimitWithMaxKnown(500000, undefined)).toBe(500000);
    expect(reconcileContextLimitWithMaxKnown(500000, -1)).toBe(500000);
  });

  it('clamps a stored limit that exceeds the (possibly shrunk) table', () => {
    expect(reconcileContextLimitWithMaxKnown(1048576, 200000)).toBe(200000);
    expect(reconcileContextLimitWithMaxKnown(1000000, 500000)).toBe(500000);
  });

  it('keeps a stored limit that still fits, including the equal boundary', () => {
    expect(reconcileContextLimitWithMaxKnown(200000, 1048576)).toBe(200000);
    expect(reconcileContextLimitWithMaxKnown(200000, 200000)).toBe(200000);
    expect(reconcileContextLimitWithMaxKnown(32768, 32768)).toBe(32768);
  });

  it('discards everything when maxKnown itself degenerates below the minimum', () => {
    // A max-known below the slider floor means the slider is unusable; any
    // persisted value would also be unusable, so drop back to follow-model.
    expect(reconcileContextLimitWithMaxKnown(500000, 20000)).toBeNull();
    expect(reconcileContextLimitWithMaxKnown(32768, 32767)).toBeNull();
    expect(reconcileContextLimitWithMaxKnown(32768, MIN - 1)).toBeNull();
  });
});

describe('sliderDisplayLimit: default thumb rests at the current denominator, not the floor', () => {
  it('an explicitly set limit always wins (no silent rewrite)', () => {
    expect(sliderDisplayLimit(500000, 200000, 1048576)).toBe(500000);
    expect(sliderDisplayLimit(32768, 999999, 1048576)).toBe(32768);
  });

  it('follow-model default shows the current denominator when it fits', () => {
    expect(sliderDisplayLimit(null, 200000, 1048576)).toBe(200000);
    expect(sliderDisplayLimit(null, 128000, 1048576)).toBe(128000);
  });

  it('clamps the denominator into [min, maxKnown] when it falls outside', () => {
    expect(sliderDisplayLimit(null, 10000, 1048576)).toBe(32768);
    expect(sliderDisplayLimit(null, 5000000, 1048576)).toBe(1048576);
  });

  it('falls back to the minimum when nothing is known (stats absent / maxKnown 0)', () => {
    expect(sliderDisplayLimit(null, null, 1048576)).toBe(32768);
    expect(sliderDisplayLimit(null, 0, 1048576)).toBe(32768);
    expect(sliderDisplayLimit(null, 200000, 0)).toBe(32768);
    expect(sliderDisplayLimit(null, undefined, undefined)).toBe(32768);
  });
});
