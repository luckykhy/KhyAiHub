/**
 * Route-mode picker pure logic (aiRouteMode.js).
 *
 * The picker lets the user choose how the backend's auto mode should treat a
 * request (extreme / perf / economy, empty = backend default). The tricky
 * parts — what may be restored from localStorage, what gets persisted on a
 * pick, what the payload fragment looks like on the wire — are pure and pinned
 * here. The whitelist is the ONLY literal mode list allowed on the browser
 * side: restore-time guard against junk in storage; the send side never strips
 * unknown modes, the backend card decides (unrecognized → auto + a status line
 * naming it).
 *
 * Run: npx vitest run src/views/aiRouteMode.test.js
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ROUTE_MODE_STORAGE_KEY,
  KNOWN_ROUTE_MODES,
  ROUTE_MODE_OPTIONS,
  parseStoredRouteMode,
  routeModePayload,
  restoreRouteMode,
  persistRouteMode,
} from './aiRouteMode';

describe('storage key and whitelist shape', () => {
  it('storage key keeps the khy-* localStorage sibling convention', () => {
    expect(ROUTE_MODE_STORAGE_KEY).toBe('khy-route-mode');
  });

  it('the whitelist is exactly the backend card mode keys, deduplicated', () => {
    // The card (routing-modes.json) owns the tier names; when a tier is added
    // or removed there, this list, ROUTE_MODE_OPTIONS and the picker follow.
    expect(KNOWN_ROUTE_MODES).toEqual(['auto', 'extreme', 'perf', 'economy']);
    expect(new Set(KNOWN_ROUTE_MODES).size).toBe(KNOWN_ROUTE_MODES.length);
  });

  it('the picker options are the whitelist tiers plus the empty follow-default sentinel', () => {
    expect(ROUTE_MODE_OPTIONS.map((o) => o.value)).toEqual(['', 'extreme', 'perf', 'economy']);
    expect(ROUTE_MODE_OPTIONS.map((o) => o.label)).toEqual(['自动', '极致', '性能', '经济']);
    for (const o of ROUTE_MODE_OPTIONS) {
      if (o.value) expect(KNOWN_ROUTE_MODES).toContain(o.value);
    }
  });
});

describe('parseStoredRouteMode: mount-time restore guards against junk', () => {
  it('accepts the four card mode names, normalizing case and whitespace', () => {
    expect(parseStoredRouteMode('auto')).toBe('auto');
    expect(parseStoredRouteMode('extreme')).toBe('extreme');
    expect(parseStoredRouteMode('perf')).toBe('perf');
    expect(parseStoredRouteMode('economy')).toBe('economy');
    expect(parseStoredRouteMode(' EXTREME ')).toBe('extreme');
    expect(parseStoredRouteMode('Economy')).toBe('economy');
  });

  it('returns empty (follow backend default) for anything unknown or missing', () => {
    expect(parseStoredRouteMode('')).toBe('');
    expect(parseStoredRouteMode('   ')).toBe('');
    // "standard" does not exist as a tier — economy is the closest semantics,
    // but the literal must not be smuggled through.
    expect(parseStoredRouteMode('standard')).toBe('');
    expect(parseStoredRouteMode('gpt-4o')).toBe('');
    expect(parseStoredRouteMode('极致')).toBe('');
    expect(parseStoredRouteMode(null)).toBe('');
    expect(parseStoredRouteMode(undefined)).toBe('');
    expect(parseStoredRouteMode(42)).toBe('');
    expect(parseStoredRouteMode({})).toBe('');
  });
});

describe('routeModePayload: empty mode omits the field so the backend default applies', () => {
  it('wraps a known mode (including the explicit auto tier)', () => {
    expect(routeModePayload('extreme')).toEqual({ routeMode: 'extreme' });
    expect(routeModePayload(' PERF ')).toEqual({ routeMode: 'perf' });
    expect(routeModePayload('auto')).toEqual({ routeMode: 'auto' });
  });

  it('returns an empty fragment for empty/junk modes — no routeMode field on the wire', () => {
    // The view sends the payload only when a mode is picked; a missing field
    // is what makes the daemon fall back to its current default mode.
    expect(routeModePayload('')).toEqual({});
    expect(routeModePayload(null)).toEqual({});
    expect(routeModePayload('standard')).toEqual({});
  });
});

describe('restoreRouteMode / persistRouteMode: the picker storage adapters', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubStorage(map, { fail = false } = {}) {
    const boom = () => {
      throw new Error('storage unavailable');
    };
    vi.stubGlobal('localStorage', {
      getItem: (k) => (fail ? boom() : map.get(k) ?? null),
      setItem: (k, v) => (fail ? boom() : map.set(k, v)),
      removeItem: (k) => (fail ? boom() : map.delete(k)),
    });
    return map;
  }

  it('restore returns empty when localStorage is unavailable (node / privacy mode)', () => {
    // No stub: the bare node environment has no localStorage at all.
    expect(restoreRouteMode()).toBe('');
  });

  it('restore parses the persisted value through the same guard as parseStoredRouteMode', () => {
    stubStorage(new Map([[ROUTE_MODE_STORAGE_KEY, ' EXTREME ']]));
    expect(restoreRouteMode()).toBe('extreme');
    stubStorage(new Map([[ROUTE_MODE_STORAGE_KEY, 'standard']]));
    expect(restoreRouteMode()).toBe('');
    stubStorage(new Map());
    expect(restoreRouteMode()).toBe('');
  });

  it('persist writes a known mode and clears the key when the default is picked', () => {
    const store = stubStorage(new Map());
    persistRouteMode('perf');
    expect(store.get(ROUTE_MODE_STORAGE_KEY)).toBe('perf');
    persistRouteMode('');
    expect(store.has(ROUTE_MODE_STORAGE_KEY)).toBe(false);
  });

  it('neither helper throws when storage explodes — the turn keeps working', () => {
    stubStorage(new Map(), { fail: true });
    expect(() => persistRouteMode('extreme')).not.toThrow();
    expect(restoreRouteMode()).toBe('');
  });
});
