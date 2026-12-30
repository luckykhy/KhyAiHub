'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// cpuProfiler.js is the thin side-effect shell around profilerCore. The pure
// guards (disabled / busy), state getters and listProfiles filesystem behavior
// are testable without a real capture; the success path below drives a REAL
// in-process node:inspector session (built-in, no native/network deps) and real
// disk writes under an isolated temp KHY_DATA_HOME. Nothing here mocks the
// module under test.

describe('observability/cpuProfiler shell', () => {
  let tmpDir;
  let origDataHome;
  let origProjectHome;
  let cp;

  beforeEach(() => {
    origDataHome = process.env.KHY_DATA_HOME;
    origProjectHome = process.env.KHY_PROJECT_DATA_HOME;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-cpu-'));
    process.env.KHY_DATA_HOME = tmpDir;
    process.env.KHY_PROJECT_DATA_HOME = path.join(tmpDir, 'project');

    jest.resetModules();
    cp = require('../../src/observability/cpuProfiler');
  });

  afterEach(() => {
    try {
      if (cp && cp._state) {
        cp._state.active = false;
        cp._state.session = null;
        cp._state.profileId = '';
        cp._state.startedAt = 0;
      }
    } catch {
      /* state reset best-effort */
    }
    jest.resetModules();

    if (origDataHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = origDataHome;
    if (origProjectHome === undefined) delete process.env.KHY_PROJECT_DATA_HOME;
    else process.env.KHY_PROJECT_DATA_HOME = origProjectHome;

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* temp cleanup best-effort */
    }
  });

  test('starts inactive with no active profile id', () => {
    expect(cp.isActive()).toBe(false);
    expect(cp.activeProfileId()).toBe('');
    expect(cp._state.active).toBe(false);
  });

  test('captureProfile returns disabled reason when profiling is off', async () => {
    const result = await cp.captureProfile({
      durationMs: 100,
      env: { KHY_PROFILING_ENABLED: '0' },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('disabled');
    expect(result.error).toContain('KHY_PROFILING_ENABLED');
    expect(cp.isActive()).toBe(false);
  });

  test('captureProfile returns busy reason when a capture is already active', async () => {
    cp._state.active = true;
    cp._state.profileId = 'cpu-busy-fixture';

    const result = await cp.captureProfile({
      durationMs: 100,
      env: { KHY_PROFILING_ENABLED: '1' },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('busy');
    expect(result.error).toContain('cpu-busy-fixture');
    // The busy guard must not leave the shell thinking it owns a session.
    expect(cp._state.session).toBeNull();
  });

  test('listProfiles lists .cpuprofile files newest-first with sizes and respects limit', () => {
    const dir = cp.getProfilesDir();
    expect(typeof dir).toBe('string');

    fs.writeFileSync(path.join(dir, 'cpu-2026-01-01T00-00-00-000Z.cpuprofile'), '{}');
    fs.writeFileSync(path.join(dir, 'cpu-2026-01-02T00-00-00-000Z.cpuprofile'), '{}');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a profile');

    const list = cp.listProfiles(20);
    expect(list).toHaveLength(2);
    expect(list.every((p) => p.name.endsWith('.cpuprofile'))).toBe(true);
    expect(list[0].name).toContain('2026-01-02');
    expect(list[1].name).toContain('2026-01-01');
    expect(list[0].sizeBytes).toBeGreaterThan(0);
    expect(path.isAbsolute(list[0].path)).toBe(true);

    const one = cp.listProfiles(1);
    expect(one).toHaveLength(1);
    expect(one[0].name).toContain('2026-01-02');
  });

  test('listProfiles fails soft to an empty array when the directory cannot be read', () => {
    // Block the profiles leaf with a regular file so readdirSync on it throws.
    const dataHome = require('../../src/utils/dataHome');
    const monitorDir = dataHome.getDataDir('monitor');
    fs.writeFileSync(path.join(monitorDir, 'profiles'), 'blocker');

    // getProfilesDir still returns the (now file) path; the readdir catch in
    // listProfiles converts the ENOTDIR into [].
    expect(Array.isArray(cp.listProfiles())).toBe(true);
    expect(cp.listProfiles()).toEqual([]);
  });

  test('real captureProfile writes a cpuprofile + metadata and resets active state', async () => {
    let activeDuring = false;
    let idDuring = '';

    const result = await cp.captureProfile({
      durationMs: 120,
      trigger: 'jest-real-capture',
      env: { KHY_PROFILING_ENABLED: '1' },
      onProgress: () => {
        activeDuring = cp.isActive();
        idDuring = cp.activeProfileId();
      },
    });

    expect(result.ok).toBe(true);
    expect(result.profileId).toMatch(/^cpu-/);
    expect(activeDuring).toBe(true);
    expect(idDuring).toBe(result.profileId);

    // finally block resets shell state even on success.
    expect(cp.isActive()).toBe(false);
    expect(cp.activeProfileId()).toBe('');

    expect(fs.existsSync(result.profilePath)).toBe(true);
    expect(fs.existsSync(result.metaPath)).toBe(true);
    expect(result.profilePath.endsWith(`${result.profileId}.cpuprofile`)).toBe(true);

    const meta = JSON.parse(fs.readFileSync(result.metaPath, 'utf8'));
    expect(meta.profileId).toBe(result.profileId);
    expect(meta.trigger).toBe('jest-real-capture');
    expect(meta.nodeCount).toBeGreaterThan(0);
    expect(meta.sampleCount).toBeGreaterThan(0);
    expect(meta.pid).toBe(process.pid);

    const list = cp.listProfiles(50);
    expect(list.some((p) => p.path === result.profilePath)).toBe(true);
  }, 20000);
});
