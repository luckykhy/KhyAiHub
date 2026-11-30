'use strict';

/**
 * phoneBridgeConfig.coverage.test.js — jest coverage for the phone bridge
 * config leaf (src/services/domain/network/phone/phoneBridgeConfig.js).
 *
 * The colocated `phoneBridgeConfig.test.js` is a `node:test` suite, so jest
 * never runs it (jest.config.js excludes node:test files by runner marker).
 * This file is the jest-side coverage of the same zero-IO leaf: every resolver,
 * every picker and every pure helper, with the adb probe and `os.homedir()`
 * injected so nothing touches the real filesystem or the real home directory.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const cfg = require('../../../../../src/services/domain/network/phone/phoneBridgeConfig');
const defaults = require('../../../../../src/constants/serviceDefaults');

const D = path.delimiter;

afterEach(() => {
  jest.restoreAllMocks();
});

// ── resolveAdbExecutable ────────────────────────────────────────────────────

describe('resolveAdbExecutable', () => {
  it('prefers the explicit KHY_PHONE_BRIDGE_ADB override over any probe', () => {
    const probe = jest.fn(() => true);
    expect(
      cfg.resolveAdbExecutable(
        { KHY_PHONE_BRIDGE_ADB: '  /opt/adb-custom  ' },
        { hasExecutable: probe }
      )
    ).toBe('/opt/adb-custom');
    expect(probe).not.toHaveBeenCalled();
  });

  it('returns the bare fallback when no probe is injected', () => {
    expect(cfg.resolveAdbExecutable({ PATH: '/usr/bin' }, {})).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
  });

  it('resolves the first PATH directory that holds an adb executable', () => {
    const seen = [];
    const probe = (candidate) => {
      seen.push(candidate);
      return candidate === path.join('/tools', cfg.ADB_EXECUTABLE_NAMES[1]);
    };
    const resolved = cfg.resolveAdbExecutable(
      { PATH: [`/first${D}/tools`].join(D) },
      { hasExecutable: probe, homedir: '/home/u' }
    );
    expect(resolved).toBe(path.join('/tools', cfg.ADB_EXECUTABLE_NAMES[1]));
    // PATH directories are probed before the SDK locations, and each directory
    // is tried with every platform executable name.
    expect(seen[0]).toBe(path.join('/first', cfg.ADB_EXECUTABLE_NAMES[0]));
    expect(seen[1]).toBe(path.join('/first', cfg.ADB_EXECUTABLE_NAMES[1]));
    expect(seen[2]).toBe(path.join('/tools', cfg.ADB_EXECUTABLE_NAMES[0]));
    // The scan stops at the first hit, so the SDK directories are never reached.
    expect(seen).toHaveLength(4);
  });

  it('falls back to Path when PATH is absent', () => {
    const probe = jest.fn((candidate) => candidate === path.join('/win-tools', cfg.ADB_EXECUTABLE_NAMES[0]));
    expect(
      cfg.resolveAdbExecutable({ Path: '/win-tools' }, { hasExecutable: probe, homedir: '' })
    ).toBe(path.join('/win-tools', cfg.ADB_EXECUTABLE_NAMES[0]));
  });

  it('returns [] path directories when neither PATH nor Path is set', () => {
    const probe = jest.fn(() => false);
    expect(cfg.resolveAdbExecutable({}, { hasExecutable: probe, homedir: '/home/u' })).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
    // Only SDK candidates were probed; no empty-string candidate from a missing PATH.
    expect(probe.mock.calls.every((c) => typeof c[0] === 'string' && c[0].length > 0)).toBe(true);
  });

  it('probes ANDROID_HOME and ANDROID_SDK_ROOT platform-tools dirs', () => {
    const probe = jest.fn((candidate) => candidate === path.join('/sdk2', 'platform-tools', cfg.ADB_EXECUTABLE_NAMES[0]));
    expect(
      cfg.resolveAdbExecutable(
        { ANDROID_HOME: '/sdk1', ANDROID_SDK_ROOT: '/sdk2' },
        { hasExecutable: probe, homedir: '' }
      )
    ).toBe(path.join('/sdk2', 'platform-tools', cfg.ADB_EXECUTABLE_NAMES[0]));
  });

  it('treats a throwing probe as a miss and keeps scanning', () => {
    const probe = jest.fn((candidate) => {
      if (candidate.includes('boom')) throw new Error('EACCES');
      return true;
    });
    const resolved = cfg.resolveAdbExecutable(
      { PATH: `/boom${D}/good` },
      { hasExecutable: probe, homedir: '' }
    );
    expect(resolved).toBe(path.join('/good', cfg.ADB_EXECUTABLE_NAMES[0]));
  });

  it('survives an os.homedir() that throws', () => {
    const spy = jest.spyOn(os, 'homedir').mockImplementation(() => {
      throw new Error('no home');
    });
    const probe = jest.fn(() => false);
    expect(cfg.resolveAdbExecutable({}, { hasExecutable: probe })).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
    expect(spy).toHaveBeenCalled();
  });

  it('ignores a non-true probe return value', () => {
    const probe = jest.fn(() => 'yes');
    expect(cfg.resolveAdbExecutable({ PATH: '/x' }, { hasExecutable: probe, homedir: '' })).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
  });

  it('prefers the options.homedir SDK dir over the real os.homedir()', () => {
    const spy = jest.spyOn(os, 'homedir').mockReturnValue('/real/home');
    const probe = jest.fn((candidate) => candidate.startsWith(path.join('/fake', 'home')));
    const resolved = cfg.resolveAdbExecutable({}, { hasExecutable: probe, homedir: '/fake/home' });
    expect(resolved.startsWith(path.join('/fake', 'home'))).toBe(true);
    expect(resolved).not.toContain('real');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('resolveAdbExecutableProbed / defaultExecutableProbe', () => {
  it('defaultExecutableProbe answers true for a real file and false otherwise', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-cfg-probe-'));
    const file = path.join(dir, 'adb.exe');
    fs.writeFileSync(file, 'x', 'utf8');
    expect(cfg.defaultExecutableProbe(file)).toBe(true);
    expect(cfg.defaultExecutableProbe(path.join(dir, 'missing.exe'))).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolveAdbExecutableProbed keeps an injected probe and falls back otherwise', () => {
    const probe = jest.fn(() => false);
    expect(cfg.resolveAdbExecutableProbed({ PATH: '/a' }, { hasExecutable: probe, homedir: '' })).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
    expect(probe).toHaveBeenCalled();

    // No probe injected → the real fs probe runs; a bogus PATH yields the bare name.
    expect(cfg.resolveAdbExecutableProbed({ PATH: '/definitely/not/here' }, { homedir: '' })).toBe(
      defaults.PHONE_BRIDGE_ADB_FALLBACK
    );
  });
});

// ── resolveDeviceSerial ─────────────────────────────────────────────────────

describe('resolveDeviceSerial', () => {
  it('env explicit wins over the detected serial', () => {
    expect(
      cfg.resolveDeviceSerial(
        { KHY_PHONE_BRIDGE_SERIAL: ' 10.0.0.5:5555 ' },
        { detectedSerial: '10.0.0.9:5555' }
      )
    ).toBe('10.0.0.5:5555');
  });

  it('uses the IO layer conclusion when env is silent', () => {
    expect(cfg.resolveDeviceSerial({}, { detectedSerial: ' adb-XYZ._adb-tls-connect._tcp ' })).toBe(
      'adb-XYZ._adb-tls-connect._tcp'
    );
  });

  it('falls back to the shared default constant', () => {
    expect(cfg.resolveDeviceSerial({}, {})).toBe(defaults.PHONE_BRIDGE_DEFAULT_SERIAL);
  });
});

// ── pickDeviceSerial ────────────────────────────────────────────────────────

describe('pickDeviceSerial', () => {
  it('reports none for an empty / non-array device list', () => {
    expect(cfg.pickDeviceSerial()).toEqual({ ok: false, serial: '', source: 'none' });
    expect(cfg.pickDeviceSerial({ devices: 'nope' })).toEqual({ ok: false, serial: '', source: 'none' });
    expect(cfg.pickDeviceSerial({ devices: [] })).toEqual({ ok: false, serial: '', source: 'none' });
  });

  it('ignores entries that are not in device state', () => {
    const res = cfg.pickDeviceSerial({
      devices: [{ serial: '1.2.3.4:5555', state: 'offline' }, { serial: '', state: 'device' }],
    });
    expect(res).toEqual({ ok: false, serial: '', source: 'none' });
  });

  it('treats a missing state as not-device', () => {
    expect(cfg.pickDeviceSerial({ devices: [{ serial: '1.2.3.4:5555' }] })).toEqual({
      ok: false,
      serial: '',
      source: 'none',
    });
  });

  it('picks the single IP:port entry', () => {
    expect(cfg.pickDeviceSerial({ devices: [{ serial: '192.168.2.46:36973', state: 'device' }] })).toEqual({
      ok: true,
      serial: '192.168.2.46:36973',
      source: 'adb-devices',
    });
  });

  it('picks the single mDNS instance entry, merged by instance base name', () => {
    expect(
      cfg.pickDeviceSerial({ devices: [{ serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' }] })
    ).toEqual({ ok: true, serial: 'adb-XYZ._adb-tls-connect._tcp', source: 'adb-devices-mdns-same-instance' });
  });

  it('reports adb-devices-mdns when a lone mDNS twin maps to an off-list endpoint', () => {
    expect(
      cfg.pickDeviceSerial({
        devices: [{ serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' }],
        mdnsMap: { 'adb-XYZ._adb-tls-connect._tcp': '192.168.2.46:36973' },
      })
    ).toEqual({ ok: true, serial: 'adb-XYZ._adb-tls-connect._tcp', source: 'adb-devices-mdns' });
  });

  it('picks a plain USB serial', () => {
    expect(cfg.pickDeviceSerial({ devices: [{ serial: 'R58M12ABCDE', state: 'device' }] })).toEqual({
      ok: true,
      serial: 'R58M12ABCDE',
      source: 'adb-devices',
    });
  });

  it('merges an IP entry and its mapped mDNS twin into one identity, IP preferred', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: '192.168.2.46:36973', state: 'device' },
        { serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' },
      ],
      mdnsMap: { 'adb-XYZ._adb-tls-connect._tcp': '192.168.2.46:36973' },
    });
    expect(res).toEqual({ ok: true, serial: '192.168.2.46:36973', source: 'adb-devices' });
  });

  it('prefers the IP form when an extra unmapped twin leaves the count ambiguous', () => {
    // One IP endpoint (identity 1), one twin mapped to a second endpoint
    // (identity 2), one twin with no mapping at all: 1 IP + 1 unmapped twin,
    // so the IP form wins instead of declaring two phones.
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: '192.168.2.46:36973', state: 'device' },
        { serial: 'adb-ONE._adb-tls-connect._tcp', state: 'device' },
        { serial: 'adb-TWO._adb-tls-connect._tcp', state: 'device' },
      ],
      mdnsMap: { 'adb-ONE._adb-tls-connect._tcp': '192.168.2.99:5555' },
    });
    expect(res).toEqual({ ok: true, serial: '192.168.2.46:36973', source: 'adb-devices-prefer-ip' });
  });

  it('is ambiguous across two distinct IP endpoints', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: '192.168.2.46:36973', state: 'device' },
        { serial: '192.168.2.99:5555', state: 'device' },
      ],
    });
    expect(res).toEqual({ ok: false, serial: '', source: 'ambiguous' });
  });

  it('is ambiguous when the mdns map points a twin at a different host', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: '192.168.2.46:36973', state: 'device' },
        { serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' },
      ],
      mdnsMap: { 'adb-XYZ._adb-tls-connect._tcp': '192.168.2.99:5555' },
    });
    expect(res.source).toBe('ambiguous');
  });

  it('merges duplicate mDNS transports of the same instance base name', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: 'adb-XYZ (2)._adb-tls-connect._tcp', state: 'device' },
        { serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' },
      ],
    });
    expect(res).toEqual({
      ok: true,
      serial: 'adb-XYZ._adb-tls-connect._tcp',
      source: 'adb-devices-mdns-same-instance',
    });
  });

  it('is ambiguous when two mDNS entries have different instance base names', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: 'adb-AAA._adb-tls-connect._tcp', state: 'device' },
        { serial: 'adb-BBB._adb-tls-connect._tcp', state: 'device' },
      ],
    });
    expect(res).toEqual({ ok: false, serial: '', source: 'ambiguous' });
  });

  it('ignores a non-object mdnsMap', () => {
    const res = cfg.pickDeviceSerial({
      devices: [
        { serial: 'adb-XYZ._adb-tls-connect._tcp', state: 'device' },
        { serial: 'adb-KLM._adb-tls-connect._tcp', state: 'device' },
      ],
      mdnsMap: 'garbage',
    });
    expect(res.source).toBe('ambiguous');
  });
});

// ── pickMdnsSerial ──────────────────────────────────────────────────────────

describe('pickMdnsSerial', () => {
  it('accepts a single connect instance', () => {
    expect(cfg.pickMdnsSerial(['192.168.2.46:36973'])).toEqual({
      ok: true,
      serial: '192.168.2.46:36973',
      candidates: ['192.168.2.46:36973'],
      source: 'adb-mdns',
    });
  });

  it('deduplicates and trims instances', () => {
    expect(cfg.pickMdnsSerial([' 192.168.2.46:36973 ', '192.168.2.46:36973', ''])).toEqual({
      ok: true,
      serial: '192.168.2.46:36973',
      candidates: ['192.168.2.46:36973'],
      source: 'adb-mdns',
    });
  });

  it('treats multiple ports on one host as one device and sorts the candidates', () => {
    const res = cfg.pickMdnsSerial(['192.168.2.46:42359', '192.168.2.46:36973']);
    expect(res).toEqual({
      ok: true,
      serial: '192.168.2.46:36973',
      candidates: ['192.168.2.46:36973', '192.168.2.46:42359'],
      source: 'adb-mdns-same-host',
    });
  });

  it('refuses to guess across hosts', () => {
    expect(cfg.pickMdnsSerial(['192.168.2.46:36973', '192.168.2.99:5555'])).toEqual({
      ok: false,
      serial: '',
      candidates: [],
      source: 'ambiguous',
    });
  });

  it('reports none for an empty / non-array list', () => {
    expect(cfg.pickMdnsSerial([])).toEqual({ ok: false, serial: '', candidates: [], source: 'none' });
    expect(cfg.pickMdnsSerial(undefined)).toEqual({
      ok: false,
      serial: '',
      candidates: [],
      source: 'none',
    });
  });
});

// ── parsePortSpec ───────────────────────────────────────────────────────────

describe('parsePortSpec', () => {
  it('expands a comma list with ranges', () => {
    expect(cfg.parsePortSpec('5555,30000-30002')).toEqual([5555, 30000, 30001, 30002]);
  });

  it('returns a copy of the fallback for an empty spec', () => {
    const fallback = [5555];
    const out = cfg.parsePortSpec('   ', fallback);
    expect(out).toEqual([5555]);
    expect(out).not.toBe(fallback);
  });

  it('returns the fallback when nothing valid parsed', () => {
    expect(cfg.parsePortSpec('abc,0,70000,99999-1', [5555])).toEqual([5555]);
  });

  it('drops empty pieces and out-of-range ports but keeps the valid ones', () => {
    expect(cfg.parsePortSpec(' 80 , , 0 , 65535 , 65536 ', [1])).toEqual([80, 65535]);
  });

  it('defaults the fallback to an empty array', () => {
    expect(cfg.parsePortSpec('', )).toEqual([]);
    expect(cfg.parsePortSpec(null)).toEqual([]);
  });

  it('sorts and dedupes', () => {
    expect(cfg.parsePortSpec('4000,3000,3000,3001-3002')).toEqual([3000, 3001, 3002, 4000]);
  });
});

// ── splitHostPort ───────────────────────────────────────────────────────────

describe('splitHostPort', () => {
  it('splits an IPv4:port serial', () => {
    expect(cfg.splitHostPort('192.168.2.46:36973')).toEqual({ host: '192.168.2.46', port: 36973 });
  });

  it('returns null for a non-IPv4 serial (mDNS instance name)', () => {
    expect(cfg.splitHostPort('adb-XYZ._adb-tls-connect._tcp')).toBeNull();
  });

  it('returns null for empty / whitespace / non-string input', () => {
    expect(cfg.splitHostPort('')).toBeNull();
    expect(cfg.splitHostPort('   ')).toBeNull();
    expect(cfg.splitHostPort(undefined)).toBeNull();
  });

  it('returns null for a port out of range', () => {
    expect(cfg.splitHostPort('1.2.3.4:0')).toBeNull();
    expect(cfg.splitHostPort('1.2.3.4:70000')).toBeNull();
  });

  it('returns null when the octet count is wrong', () => {
    expect(cfg.splitHostPort('1.2.3:5555')).toBeNull();
  });
});

// ── pickScannedAdbPort ──────────────────────────────────────────────────────

describe('pickScannedAdbPort', () => {
  it('accepts exactly one open port', () => {
    expect(cfg.pickScannedAdbPort([36973])).toEqual({ ok: true, port: 36973, source: 'scanned-single' });
  });

  it('dedupes, drops non-positive values and sorts', () => {
    expect(cfg.pickScannedAdbPort([36973, 0, -1, 36973, 5555])).toEqual({
      ok: false,
      port: 0,
      source: 'scanned-ambiguous',
    });
  });

  it('reports none when nothing is open', () => {
    expect(cfg.pickScannedAdbPort([])).toEqual({ ok: false, port: 0, source: 'scanned-none' });
    expect(cfg.pickScannedAdbPort('nope')).toEqual({ ok: false, port: 0, source: 'scanned-none' });
  });
});

// ── sameSubnet ──────────────────────────────────────────────────────────────

describe('sameSubnet', () => {
  it('is true inside one /24', () => {
    expect(cfg.sameSubnet('192.168.2.46', '192.168.2.10')).toBe(true);
  });

  it('is false across a different third octet', () => {
    expect(cfg.sameSubnet('192.168.2.46', '192.168.3.10')).toBe(false);
  });

  it('is false for empty input', () => {
    expect(cfg.sameSubnet('', '192.168.2.10')).toBe(false);
    expect(cfg.sameSubnet('192.168.2.46', '  ')).toBe(false);
  });

  it('is false for a malformed address', () => {
    expect(cfg.sameSubnet('192.168.2', '192.168.2.10')).toBe(false);
  });
});

// ── discoveryFile ───────────────────────────────────────────────────────────

describe('discoveryFile', () => {
  it('honours the explicit KHY_PHONE_DISCOVERY_FILE override', () => {
    expect(cfg.discoveryFile({ KHY_PHONE_DISCOVERY_FILE: ' D:/tmp/disc.json ' }, {})).toBe(
      'D:/tmp/disc.json'
    );
  });

  it('derives <userDataDir>/.khyquant/phone/discovery.json', () => {
    expect(cfg.discoveryFile({}, { userDataDir: '/data/khy' })).toBe(
      path.join('/data/khy', '.khyquant', 'phone', 'discovery.json')
    );
  });

  it('returns an empty string when no home can be resolved', () => {
    jest.spyOn(os, 'homedir').mockImplementation(() => {
      throw new Error('no home');
    });
    expect(cfg.discoveryFile({}, {})).toBe('');
  });

  it('falls back to os.homedir() when userDataDir is absent', () => {
    jest.spyOn(os, 'homedir').mockReturnValue('/home/khy');
    expect(cfg.discoveryFile({}, { userDataDir: '   ' })).toBe(
      path.join('/home/khy', '.khyquant', 'phone', 'discovery.json')
    );
  });
});

// ── port / url / mailbox / timeout resolvers ────────────────────────────────

describe('scalar resolvers', () => {
  it('resolveHttpPort honours the env override and rejects garbage', () => {
    expect(cfg.resolveHttpPort({ KHY_PHONE_BRIDGE_PORT: '9001' })).toBe(9001);
    expect(cfg.resolveHttpPort({ KHY_PHONE_BRIDGE_PORT: '0' })).toBe(defaults.PHONE_BRIDGE_DEFAULT_PORT);
    expect(cfg.resolveHttpPort({ KHY_PHONE_BRIDGE_PORT: 'abc' })).toBe(
      defaults.PHONE_BRIDGE_DEFAULT_PORT
    );
    expect(cfg.resolveHttpPort({})).toBe(defaults.PHONE_BRIDGE_DEFAULT_PORT);
  });

  it('buildLoopbackBaseUrl interpolates the port and host', () => {
    expect(cfg.buildLoopbackBaseUrl(8896)).toBe('http://127.0.0.1:8896');
    expect(cfg.buildLoopbackBaseUrl(8896, '127.0.0.2')).toBe('http://127.0.0.2:8896');
    expect(cfg.buildLoopbackBaseUrl('nope')).toBe(
      `http://127.0.0.1:${defaults.PHONE_BRIDGE_DEFAULT_PORT}`
    );
    expect(cfg.buildLoopbackBaseUrl(8896, '  ')).toBe('http://127.0.0.1:8896');
  });

  it('resolveMailboxDir honours the env override', () => {
    expect(cfg.resolveMailboxDir({ KHY_PHONE_BRIDGE_MAILBOX_DIR: ' /sdcard/mb ' })).toBe('/sdcard/mb');
    expect(cfg.resolveMailboxDir({})).toBe(defaults.PHONE_BRIDGE_MAILBOX_DIR);
  });

  it('resolveTokenRemotePath prefers the explicit path', () => {
    expect(cfg.resolveTokenRemotePath({ KHY_PHONE_BRIDGE_TOKEN_PATH: '/x/token.txt' })).toBe(
      '/x/token.txt'
    );
  });

  it('resolveTokenRemotePath derives from an overridden mailbox dir', () => {
    expect(
      cfg.resolveTokenRemotePath({ KHY_PHONE_BRIDGE_MAILBOX_DIR: '/sdcard/other' })
    ).toBe('/sdcard/other/token.txt');
  });

  it('resolveTokenRemotePath uses the shared default when nothing is overridden', () => {
    expect(cfg.resolveTokenRemotePath({})).toBe(defaults.PHONE_BRIDGE_TOKEN_REMOTE_PATH);
  });

  it('resolveTimeouts reads every knob and clamps bad values', () => {
    const t = cfg.resolveTimeouts({
      KHY_PHONE_BRIDGE_HTTP_TIMEOUT_MS: '1234',
      KHY_PHONE_BRIDGE_ADB_TIMEOUT_MS: '2345',
      KHY_PHONE_BRIDGE_RETRY_COUNT: '0',
      KHY_PHONE_BRIDGE_MAILBOX_POLL_MS: '77',
      KHY_PHONE_BRIDGE_MAILBOX_TIMEOUT_MS: '88',
    });
    expect(t).toEqual({
      httpTimeoutMs: 1234,
      adbTimeoutMs: 2345,
      retryCount: 0,
      mailboxPollMs: 77,
      mailboxTimeoutMs: 88,
    });
  });

  it('resolveTimeouts falls back to the shared defaults', () => {
    const t = cfg.resolveTimeouts({
      KHY_PHONE_BRIDGE_HTTP_TIMEOUT_MS: '-1',
      KHY_PHONE_BRIDGE_ADB_TIMEOUT_MS: 'x',
      KHY_PHONE_BRIDGE_RETRY_COUNT: '-3',
      KHY_PHONE_BRIDGE_MAILBOX_POLL_MS: '0',
      KHY_PHONE_BRIDGE_MAILBOX_TIMEOUT_MS: '',
    });
    expect(t).toEqual({
      httpTimeoutMs: defaults.PHONE_BRIDGE_HTTP_TIMEOUT_MS,
      adbTimeoutMs: defaults.PHONE_BRIDGE_ADB_TIMEOUT_MS,
      retryCount: defaults.PHONE_BRIDGE_RETRY_COUNT,
      mailboxPollMs: defaults.PHONE_BRIDGE_MAILBOX_POLL_MS,
      mailboxTimeoutMs: defaults.PHONE_BRIDGE_MAILBOX_TIMEOUT_MS,
    });
  });
});

// ── resolvePhoneBridgeConfig ────────────────────────────────────────────────

describe('resolvePhoneBridgeConfig', () => {
  it('assembles the full picture from env and options', () => {
    const resolved = cfg.resolvePhoneBridgeConfig(
      {
        KHY_PHONE_BRIDGE_SERIAL: '10.0.0.7:5555',
        KHY_PHONE_BRIDGE_PORT: '9100',
        KHY_PHONE_BRIDGE_LOCAL_PORT: '9101',
        KHY_PHONE_BRIDGE_MAILBOX_DIR: '/sdcard/mb',
        KHY_PHONE_BRIDGE_ADB: '/usr/local/bin/adb',
      },
      {}
    );
    expect(resolved).toMatchObject({
      adbExecutable: '/usr/local/bin/adb',
      serial: '10.0.0.7:5555',
      serialSource: 'env',
      httpPort: 9100,
      localPort: 9101,
      loopbackHost: '127.0.0.1',
      baseUrl: 'http://127.0.0.1:9100',
      mailboxDir: '/sdcard/mb',
      tokenRemotePath: '/sdcard/mb/token.txt',
      statusRemotePath: '/sdcard/mb/status.json',
    });
    expect(resolved.httpTimeoutMs).toBe(defaults.PHONE_BRIDGE_HTTP_TIMEOUT_MS);
  });

  it('marks a detected serial as auto and an untouched one as default', () => {
    const auto = cfg.resolvePhoneBridgeConfig({}, { detectedSerial: '10.0.0.8:5555' });
    expect(auto.serialSource).toBe('auto');
    expect(auto.serial).toBe('10.0.0.8:5555');

    const dflt = cfg.resolvePhoneBridgeConfig({}, {});
    expect(dflt.serialSource).toBe('default');
  });

  it('defaults localPort to the http port', () => {
    expect(cfg.resolvePhoneBridgeConfig({ KHY_PHONE_BRIDGE_PORT: '9200' }, {}).localPort).toBe(9200);
  });
});
