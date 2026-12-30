'use strict';

/**
 * phoneBridgeMailbox.coverage.test.js — jest coverage for the phone bridge
 * file-mailbox fallback channel
 * (src/services/domain/network/phone/phoneBridgeMailbox.js).
 *
 * The colocated `phoneBridgeMailbox.test.js` is a `node:test` suite, so jest
 * never runs it (jest.config.js excludes node:test files by runner marker).
 * Here the IO half (fs + adb push/cat/rm) is injected, so the decision half —
 * ids, file names, payload shape, deadline arithmetic, result parsing and the
 * read-then-delete consumption rule — is asserted against real behaviour with
 * no device and no real clock.
 */

const os = require('os');
const path = require('path');

const mb = require('../../../../../src/services/domain/network/phone/phoneBridgeMailbox');

const MAILBOX_DIR = '/sdcard/bridge-amoobridge';

function makeFs() {
  const written = new Map();
  const log = [];
  return {
    written,
    log,
    mkdirSync: jest.fn(),
    writeFileSync: jest.fn((file, data) => {
      written.set(file, data);
      log.push({ file, data });
    }),
    readFileSync: jest.fn((file) => {
      if (!written.has(file)) {
        const err = new Error(`ENOENT: ${file}`);
        err.code = 'ENOENT';
        throw err;
      }
      return written.get(file);
    }),
    unlinkSync: jest.fn((file) => {
      if (!written.has(file)) {
        const err = new Error(`ENOENT: ${file}`);
        err.code = 'ENOENT';
        throw err;
      }
      written.delete(file);
    }),
  };
}

function makeHarness(overrides = {}) {
  const fsImpl = overrides.fs || makeFs();
  const calls = [];
  const transport = overrides.transport || {
    push: jest.fn(async () => ({ ok: true })),
    run: jest.fn(async (argv) =>
      argv[1] === 'cat' ? { ok: true, stdout: '{"ok":true,"out":"ls"}' } : { ok: true, stdout: '' }
    ),
  };
  const sleeps = [];
  let clock = 1000;
  const harness = {
    fsImpl,
    calls,
    sleeps,
    transport,
    now: overrides.now || (() => {
      const value = clock;
      clock += 50;
      return value;
    }),
    create: (extra = {}) =>
      mb.createPhoneBridgeMailbox({
        config: { mailboxDir: MAILBOX_DIR, mailboxPollMs: 10, mailboxTimeoutMs: 100 },
        transport,
        fs: fsImpl,
        os: { tmpdir: () => 'C:\\tmp' },
        path,
        now: harness.now,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        createId: () => 'khyfixedid',
        ...extra,
      }),
  };
  return harness;
}

// ── pure helpers ────────────────────────────────────────────────────────────

describe('createMailboxId', () => {
  it('uses the injected random hex verbatim', () => {
    expect(mb.createMailboxId('abcdef')).toBe('khyabcdef');
    expect(mb.createMailboxId('  abcdef  ')).toBe('khyabcdef');
  });

  it('derives a random 6-byte hex id when none is injected', () => {
    expect(mb.createMailboxId()).toMatch(/^khy[0-9a-f]{12}$/);
    expect(mb.createMailboxId('   ')).toMatch(/^khy[0-9a-f]{12}$/);
    expect(mb.createMailboxId(42)).toMatch(/^khy[0-9a-f]{12}$/);
  });
});

describe('buildMailboxFileNames', () => {
  it('builds the cmd_/result_ pair for a well-formed id', () => {
    expect(mb.buildMailboxFileNames('khyabc')).toEqual({
      cmdFileName: 'cmd_khyabc.json',
      resultFileName: 'result_khyabc.json',
    });
  });

  it('strips every character the bridge id grammar rejects', () => {
    expect(mb.buildMailboxFileNames('a b/c.d:e')).toEqual({
      cmdFileName: 'cmd_abcde.json',
      resultFileName: 'result_abcde.json',
    });
  });

  it('treats a nullish id as an empty id', () => {
    expect(mb.buildMailboxFileNames(null)).toEqual({
      cmdFileName: 'cmd_.json',
      resultFileName: 'result_.json',
    });
  });
});

describe('buildMailboxRemotePaths', () => {
  it('joins the mailbox dir with both file names', () => {
    expect(mb.buildMailboxRemotePaths(MAILBOX_DIR, 'khy1')).toEqual({
      cmdRemotePath: `${MAILBOX_DIR}/cmd_khy1.json`,
      resultRemotePath: `${MAILBOX_DIR}/result_khy1.json`,
    });
  });

  it('tolerates an empty mailbox dir', () => {
    expect(mb.buildMailboxRemotePaths('', 'khy1').cmdRemotePath).toBe('/cmd_khy1.json');
  });
});

describe('buildMailboxCmdPayload', () => {
  it('keeps the payload id and filename in agreement', () => {
    expect(mb.buildMailboxCmdPayload({ id: 'khy1', tool: 'exec', args: { cmd: 'ls' } })).toEqual({
      id: 'khy1',
      tool: 'exec',
      args: { cmd: 'ls' },
    });
  });

  it('coerces missing fields and rejects a non-object args', () => {
    expect(mb.buildMailboxCmdPayload({})).toEqual({ id: '', tool: '', args: {} });
    expect(mb.buildMailboxCmdPayload({ id: 7, tool: 8, args: 'nope' })).toEqual({
      id: '7',
      tool: '8',
      args: {},
    });
  });

  it('serializes to a JSON string', () => {
    expect(mb.serializeMailboxCmdPayload({ id: 'khy1', tool: 'exec', args: {} })).toBe(
      '{"id":"khy1","tool":"exec","args":{}}'
    );
  });
});

describe('computeMailboxDeadline', () => {
  it('computes an integer attempt count that cannot spin forever', () => {
    expect(mb.computeMailboxDeadline({ startedAtMs: 1000, timeoutMs: 1000, pollMs: 250 })).toEqual({
      deadlineMs: 2000,
      pollMs: 250,
      maxAttempts: 4,
    });
  });

  it('rounds a partial poll up and never returns fewer than one attempt', () => {
    expect(mb.computeMailboxDeadline({ startedAtMs: 0, timeoutMs: 100, pollMs: 30 }).maxAttempts).toBe(4);
    expect(mb.computeMailboxDeadline({ startedAtMs: 0, timeoutMs: 1, pollMs: 1000 }).maxAttempts).toBe(1);
  });

  it('falls back to 30s/500ms for unusable knobs', () => {
    expect(mb.computeMailboxDeadline({ startedAtMs: 5, timeoutMs: 0, pollMs: -1 })).toEqual({
      deadlineMs: 30005,
      pollMs: 500,
      maxAttempts: 60,
    });
    expect(mb.computeMailboxDeadline({ startedAtMs: 5, timeoutMs: 'x', pollMs: null }).maxAttempts).toBe(60);
  });
});

describe('parseMailboxResult', () => {
  it('rejects a non-string and a blank body', () => {
    expect(mb.parseMailboxResult(null)).toEqual({ ok: false, error: '信箱尚未返回结果' });
    expect(mb.parseMailboxResult('   ')).toEqual({ ok: false, error: '信箱尚未返回结果' });
  });

  it('reports the JSON error for an unparseable body', () => {
    const res = mb.parseMailboxResult('{oops');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('信箱返回的不是合法 JSON：');
  });

  it('rejects an array or scalar body', () => {
    expect(mb.parseMailboxResult('[1,2]')).toEqual({ ok: false, error: '信箱返回的不是一个对象' });
    expect(mb.parseMailboxResult('42')).toEqual({ ok: false, error: '信箱返回的不是一个对象' });
  });

  it('surfaces a bridge-side ok:false together with the receipt', () => {
    const res = mb.parseMailboxResult('{"ok":false,"error":"tool missing"}');
    expect(res).toEqual({
      ok: false,
      error: 'tool missing',
      result: { ok: false, error: 'tool missing' },
    });
  });

  it('defaults the error text when a bridge-side failure carries none', () => {
    expect(mb.parseMailboxResult('{"ok":false}').error).toBe('桥接返回失败');
  });

  it('accepts a successful receipt', () => {
    expect(mb.parseMailboxResult('{"ok":true,"out":"hi"}')).toEqual({
      ok: true,
      result: { ok: true, out: 'hi' },
    });
  });
});

describe('harvestSummary', () => {
  it('prefers out, then text, stdout, error, then the whole body', () => {
    expect(mb.harvestSummary('khy1', { out: 'a', text: 'b', stdout: 'c', error: 'd' }).preview).toBe('a');
    expect(mb.harvestSummary('khy1', { text: 'b', stdout: 'c' }).preview).toBe('b');
    expect(mb.harvestSummary('khy1', { stdout: 'c' }).preview).toBe('c');
    expect(mb.harvestSummary('khy1', { error: 'd' }).preview).toBe('d');
    expect(mb.harvestSummary('khy1', { level: 3 }).preview).toBe('{"level":3}');
  });

  it('flattens whitespace and caps the preview at PREVIEW_MAX_CHARS', () => {
    const res = mb.harvestSummary('khy1', { out: `  ${'y'.repeat(mb.PREVIEW_MAX_CHARS + 40)}\n\n` });
    expect(res.preview).toHaveLength(mb.PREVIEW_MAX_CHARS);
    expect(res.preview.startsWith('y')).toBe(true);
  });

  it('redacts a token before it lands in the summary', () => {
    const secret = 'f'.repeat(32);
    expect(mb.harvestSummary('khy1', { out: `k=${secret}` }).preview).toBe('k=[redacted-token]');
  });

  it('reports ms only when it is a finite number', () => {
    expect(mb.harvestSummary('khy1', { ms: 12 }).ms).toBe(12);
    expect(mb.harvestSummary('khy1', { ms: 'abc' }).ms).toBeNull();
    expect(mb.harvestSummary('khy1', {}).ms).toBeNull();
  });

  it('reports ok:false as not-ok and keeps state when present', () => {
    const res = mb.harvestSummary('khy1', { ok: false, tool: 'exec', state: 'done' });
    expect(res).toEqual({ id: 'khy1', tool: 'exec', ok: false, state: 'done', ms: null, preview: '{"ok":false,"tool":"exec","state":"done"}' });
  });

  it('tolerates a nullish parsed body', () => {
    expect(mb.harvestSummary('khy1', null)).toEqual({
      id: 'khy1',
      tool: '',
      ok: true,
      state: null,
      ms: null,
      preview: '',
    });
  });
});

// ── createPhoneBridgeMailbox: call() ────────────────────────────────────────

describe('createPhoneBridgeMailbox.call', () => {
  it('refuses to run without a transport', async () => {
    const api = makeHarness().create({ transport: null });
    await expect(api.call('exec', {})).resolves.toEqual({
      ok: false,
      channel: 'mailbox',
      error: '信箱通道未注入 transport',
    });
  });

  it('refuses a half-injected transport', async () => {
    const api = makeHarness().create({ transport: { push: async () => ({ ok: true }) } });
    await expect(api.call('exec', {})).resolves.toMatchObject({
      ok: false,
      error: '信箱通道未注入 transport',
    });
  });

  it('rejects a payload above the 512KB cap before any IO', async () => {
    const h = makeHarness();
    const api = h.create();
    const res = await api.call('write', { data: 'x'.repeat(mb.MAX_MAILBOX_PAYLOAD_BYTES + 10) });
    expect(res).toEqual({
      ok: false,
      channel: 'mailbox',
      error: '信箱载荷超过 512KB 上限，请改用 HTTP 主通道',
    });
    expect(h.transport.push).not.toHaveBeenCalled();
    expect(h.fsImpl.writeFileSync).not.toHaveBeenCalled();
  });

  it('pushes the cmd file, polls the result and consumes the receipt', async () => {
    const h = makeHarness();
    const res = await h.create().call('exec', { cmd: 'ls' });
    expect(res).toEqual({ ok: true, channel: 'mailbox', attempts: 1, result: { ok: true, out: 'ls' } });

    const [pushedLocal, pushedRemote] = h.transport.push.mock.calls[0];
    expect(pushedRemote).toBe(`${MAILBOX_DIR}/cmd_khyfixedid.json`);
    // The finally block removes the scratch file, so read the write log.
    expect(h.fsImpl.log).toEqual([
      { file: pushedLocal, data: '{"id":"khyfixedid","tool":"exec","args":{"cmd":"ls"}}' },
    ]);

    // The poll reads exactly the result file this id is waiting for.
    expect(h.transport.run).toHaveBeenCalledWith(
      ['shell', 'cat', `${MAILBOX_DIR}/result_khyfixedid.json`],
      { timeoutMs: 1000 }
    );
    // Read + verified → the consumer's cleanup fires with all three residue files.
    expect(h.transport.run).toHaveBeenLastCalledWith(
      ['shell', 'rm', '-f',
        `${MAILBOX_DIR}/result_khyfixedid.json`,
        `${MAILBOX_DIR}/processing_khyfixedid.json`,
        `${MAILBOX_DIR}/cmd_khyfixedid.json`],
      { timeoutMs: 15000 }
    );
    // The scratch file is always removed.
    expect(h.fsImpl.unlinkSync).toHaveBeenCalledWith(pushedLocal);
  });

  it('reports a bridge-side ok:false as a consumed receipt, not a dead channel', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) =>
      argv[1] === 'cat'
        ? { ok: true, stdout: '{"ok":false,"error":"no such tool"}' }
        : { ok: true, stdout: '' }
    );
    const res = await h.create().call('exec', {});
    expect(res).toMatchObject({ ok: false, channel: 'mailbox', error: 'no such tool', attempts: 1 });
    expect(h.transport.run).toHaveBeenLastCalledWith(
      ['shell', 'rm', '-f',
        `${MAILBOX_DIR}/result_khyfixedid.json`,
        `${MAILBOX_DIR}/processing_khyfixedid.json`,
        `${MAILBOX_DIR}/cmd_khyfixedid.json`],
      { timeoutMs: 15000 }
    );
  });

  it('surfaces the push error verbatim', async () => {
    const h = makeHarness();
    h.transport.push.mockResolvedValue({ ok: false, error: 'no space left on device' });
    const res = await h.create().call('exec', {});
    expect(res).toEqual({ ok: false, channel: 'mailbox', error: 'no space left on device' });
    expect(h.fsImpl.unlinkSync).toHaveBeenCalled();
  });

  it('falls back to a generic push error when none is given', async () => {
    const h = makeHarness();
    h.transport.push.mockResolvedValue({ ok: false });
    await expect(h.create().call('exec', {})).resolves.toMatchObject({ error: '信箱命令推送失败' });
  });

  it('polls again after an empty read and gives up at the deadline', async () => {
    const h = makeHarness({ now: () => 1000 });
    h.transport.run.mockImplementation(async (argv) =>
      argv[1] === 'cat' ? { ok: true, stdout: '   ' } : { ok: true, stdout: '' }
    );
    const res = await h.create().call('exec', {});
    expect(res.ok).toBe(false);
    expect(res.channel).toBe('mailbox');
    expect(res.error).toContain('信箱在 100ms 内没有返回结果（已等待 10 次轮询）');
    expect(res.error).toContain('HTTP 主通道不受此影响');
    expect(h.sleeps).toEqual(Array(9).fill(10));
    expect(h.transport.run.mock.calls.filter((c) => c[0][1] === 'cat')).toHaveLength(10);
  });

  it('breaks out of the poll loop once the deadline has passed', async () => {
    const h = makeHarness(); // the clock advances 50ms per read
    h.transport.run.mockImplementation(async (argv) =>
      argv[1] === 'cat' ? { ok: true, stdout: '' } : { ok: true, stdout: '' }
    );
    const res = await h.create().call('exec', {});
    expect(res.error).toContain('已等待 10 次轮询');
    expect(h.transport.run.mock.calls.filter((c) => c[0][1] === 'cat')).toHaveLength(1);
    expect(h.sleeps).toEqual([10]);
  });

  it('honours a callOptions timeout override', async () => {
    const h = makeHarness({ now: () => 0 });
    let cats = 0;
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] !== 'cat') return { ok: true, stdout: '' };
      cats += 1;
      return cats < 2 ? { ok: true, stdout: '' } : { ok: true, stdout: '{"ok":true}' };
    });
    const res = await h.create().call('exec', {}, { timeoutMs: 40 });
    expect(res).toMatchObject({ ok: true, attempts: 2 });
    expect(h.sleeps).toEqual([10]);
  });

  it('aborts immediately when the caller signal is already aborted', async () => {
    const h = makeHarness();
    const signal = { aborted: true };
    const res = await h.create().call('exec', {}, { signal });
    expect(res).toEqual({ ok: false, channel: 'mailbox', error: '信箱等待被取消' });
    // The push already happened; the abort is honoured before the first poll.
    expect(h.transport.run.mock.calls.filter((c) => c[0][1] === 'cat')).toHaveLength(0);
  });

  it('returns an unparseable body without deleting it unread', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) =>
      argv[1] === 'cat' ? { ok: true, stdout: 'not json' } : { ok: true, stdout: '' }
    );
    const res = await h.create().call('exec', {});
    expect(res.ok).toBe(false);
    expect(res.error).toContain('信箱返回的不是合法 JSON：');
    expect(res.attempts).toBe(1);
    // No rm at all: the receipt was never verified, so it stays on the device.
    expect(h.transport.run.mock.calls.some((c) => c[0][1] === 'rm')).toBe(false);
  });

  it('never throws when the transport explodes', async () => {
    const h = makeHarness();
    h.transport.push.mockRejectedValue(new Error('adb died'));
    const res = await h.create().call('exec', {});
    expect(res).toEqual({ ok: false, channel: 'mailbox', error: '信箱通道异常：adb died' });
    expect(h.fsImpl.unlinkSync).toHaveBeenCalled();
  });

  it('survives a scratch dir that cannot be created', async () => {
    const h = makeHarness();
    h.fsImpl.mkdirSync.mockImplementation(() => {
      throw new Error('EPERM');
    });
    const res = await h.create().call('exec', {});
    expect(res).toEqual({ ok: false, channel: 'mailbox', error: '信箱通道异常：EPERM' });
  });

  it('exposes the id factory and the remote path builder', () => {
    const api = makeHarness().create();
    expect(api.createId()).toBe('khyfixedid');
    expect(api.buildMailboxRemotePaths(MAILBOX_DIR, 'khyfixedid')).toEqual({
      cmdRemotePath: `${MAILBOX_DIR}/cmd_khyfixedid.json`,
      resultRemotePath: `${MAILBOX_DIR}/result_khyfixedid.json`,
    });
  });
});

// ── createPhoneBridgeMailbox: sweep() ───────────────────────────────────────

function lsOf(names) {
  return { ok: true, stdout: `${names.join('\n')}\n` };
}

describe('createPhoneBridgeMailbox.sweep', () => {
  it('reports a failed directory listing', async () => {
    const h = makeHarness();
    h.transport.run.mockResolvedValue({ ok: false, stderr: 'Permission denied' });
    const report = await h.create().sweep();
    expect(report).toEqual({
      ok: false,
      scanned: 0,
      harvested: [],
      deleted: [],
      kept: [],
      failed: [],
      error: '信箱目录列举失败：Permission denied',
    });
  });

  it('reports a listing that throws', async () => {
    const h = makeHarness();
    h.transport.run.mockRejectedValue(new Error('device offline'));
    const report = await h.create().sweep();
    expect(report.ok).toBe(false);
    expect(report.error).toBe('信箱目录列举异常：device offline');
  });

  it('is a no-op on a clean mailbox', async () => {
    const h = makeHarness();
    h.transport.run.mockResolvedValue(lsOf([]));
    const report = await h.create().sweep();
    expect(report).toEqual({ ok: true, scanned: 0, harvested: [], deleted: [], kept: [], failed: [] });
  });

  it('ignores entries with a path separator', async () => {
    const h = makeHarness();
    h.transport.run.mockResolvedValue(lsOf(['sub/result_khy1.json', 'result_khy1.json']));
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['sub/result_khy1.json', 'result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"ok":true,"out":"hi"}' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.scanned).toBe(1);
    expect(report.deleted).toEqual(['result_khy1.json']);
  });

  it('harvests a verified receipt and deletes its residue', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') {
        return lsOf(['result_khy1.json', 'processing_khy1.json', 'cmd_khy1.json', 'unrelated.txt']);
      }
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","tool":"exec","ok":true,"out":"done","ms":42}' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.ok).toBe(true);
    expect(report.scanned).toBe(4);
    expect(report.harvested).toEqual([
      { id: 'khy1', tool: 'exec', ok: true, state: null, ms: 42, preview: 'done' },
    ]);
    expect(report.deleted).toEqual(['result_khy1.json', 'processing_khy1.json', 'cmd_khy1.json']);
    expect(report.kept).toEqual([]);
    expect(h.transport.run).toHaveBeenLastCalledWith(
      ['shell', 'rm', '-f',
        `${MAILBOX_DIR}/result_khy1.json`,
        `${MAILBOX_DIR}/processing_khy1.json`,
        `${MAILBOX_DIR}/cmd_khy1.json`],
      { timeoutMs: 15000 }
    );
  });

  it('only lists a deletion plan in dry-run mode', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true,"out":"x"}' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep({ dryRun: true });
    expect(report.harvested).toHaveLength(1);
    expect(report.deleted).toEqual([]);
    expect(report.kept).toEqual([{ name: 'result_khy1.json', reason: 'dry_run_would_delete' }]);
    expect(h.transport.run.mock.calls.some((c) => c[0][1] === 'rm')).toBe(false);
  });

  it('keeps an unreadable result and skips its residue', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json', 'processing_khy1.json', 'cmd_khy1.json']);
      if (argv[1] === 'cat') return { ok: false, stderr: 'No such file' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.harvested).toEqual([]);
    expect(report.kept).toEqual([
      { name: 'result_khy1.json', reason: 'result_unreadable' },
      { name: 'processing_khy1.json', reason: 'processing_leftover_unconfirmed' },
      { name: 'cmd_khy1.json', reason: 'cmd_unprocessed' },
    ]);
  });

  it('keeps an empty result body', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '   ' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([{ name: 'result_khy1.json', reason: 'result_unreadable' }]);
  });

  it('keeps a result that is not a JSON object', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '["a"]' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([{ name: 'result_khy1.json', reason: 'result_not_json_object' }]);
  });

  it('keeps a result whose body id disagrees with its filename', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"someone-else","ok":true}' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([{ name: 'result_khy1.json', reason: 'result_id_mismatch' }]);
    expect(report.harvested).toEqual([]);
  });

  it('keeps a result whose cat throws', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') throw new Error('adb cat boom');
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([
      { name: 'result_khy1.json', reason: 'result_read_error: adb cat boom' },
    ]);
  });

  it('records a failed removal instead of claiming a deletion', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true,"out":"x"}' };
      if (argv[1] === 'rm') return { ok: false, error: 'rm refused' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.deleted).toEqual([]);
    expect(report.failed).toEqual([{ name: 'result_khy1.json', error: 'rm refused' }]);
  });

  it('falls back to a generic rm error', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true}' };
      if (argv[1] === 'rm') return { ok: true, stdout: '' };
      return { ok: true, stdout: '' };
    });
    // rm answers ok:true here; exercise the non-zero exit path instead.
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true}' };
      if (argv[1] === 'rm') return { ok: false, stderr: '' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.failed).toEqual([{ name: 'result_khy1.json', error: 'adb rm 未返回 0' }]);
  });

  it('catches a throwing rm', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true}' };
      if (argv[1] === 'rm') throw new Error('rm exploded');
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.failed).toEqual([{ name: 'result_khy1.json', error: 'rm exploded' }]);
  });

  it('keeps a processing_ leftover until the caller confirms it', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['processing_khy1.json']);
      return { ok: true, stdout: '' };
    });
    const kept = await h.create().sweep();
    expect(kept.kept).toEqual([{ name: 'processing_khy1.json', reason: 'processing_leftover_unconfirmed' }]);
    expect(kept.deleted).toEqual([]);

    const confirmed = await h.create().sweep({ confirmedProcessingIds: ['khy1'] });
    expect(confirmed.kept).toEqual([]);
    expect(confirmed.deleted).toEqual(['processing_khy1.json']);
    expect(h.transport.run).toHaveBeenLastCalledWith(
      ['shell', 'rm', '-f', `${MAILBOX_DIR}/processing_khy1.json`],
      { timeoutMs: 15000 }
    );
  });

  it('only plans a confirmed processing_ removal in dry-run', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['processing_khy1.json']);
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep({ confirmedProcessingIds: ['khy1'], dryRun: true });
    expect(report.deleted).toEqual([]);
    expect(report.kept).toEqual([{ name: 'processing_khy1.json', reason: 'dry_run_would_delete' }]);
  });

  it('reports a failed confirmed processing_ removal', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['processing_khy1.json']);
      if (argv[1] === 'rm') return { ok: false, stderr: 'busy' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep({ confirmedProcessingIds: ['khy1'] });
    expect(report.failed).toEqual([{ name: 'processing_khy1.json', error: 'busy' }]);
  });

  it('keeps a cmd_ leftover because the bridge may still execute it', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['cmd_khy1.json']);
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([{ name: 'cmd_khy1.json', reason: 'cmd_unprocessed' }]);
    expect(report.deleted).toEqual([]);
  });

  it('keeps a mailbox id that fails the bridge id grammar', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_bad!.json', 'processing_x y.json', 'cmd_ok.json']);
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report.kept).toEqual([
      { name: 'result_bad!.json', reason: 'result_id_shape' },
      { name: 'processing_x y.json', reason: 'processing_id_shape' },
      { name: 'cmd_ok.json', reason: 'cmd_unprocessed' },
    ]);
    expect(h.transport.run.mock.calls.filter((c) => c[0][1] === 'cat')).toHaveLength(0);
  });

  it('ignores a file whose extension is not .json', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.txt']);
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    expect(report).toMatchObject({ ok: true, scanned: 1, harvested: [], kept: [], deleted: [] });
  });

  it('filters confirmedProcessingIds through the id grammar', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['processing_khy1.json', 'processing_khy2.json']);
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep({
      confirmedProcessingIds: ['khy1', 'bad id', 42, null],
    });
    expect(report.deleted).toEqual(['processing_khy1.json']);
    expect(report.kept).toEqual([{ name: 'processing_khy2.json', reason: 'processing_leftover_unconfirmed' }]);
  });

  it('does not double-process an id that already had its result consumed', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async (argv) => {
      if (argv[1] === 'ls') return lsOf(['result_khy1.json', 'processing_khy1.json', 'cmd_khy1.json']);
      if (argv[1] === 'cat') return { ok: true, stdout: '{"id":"khy1","ok":true,"out":"x"}' };
      return { ok: true, stdout: '' };
    });
    const report = await h.create().sweep();
    // One rm only, covering all three residue files of that single id.
    expect(report.deleted).toEqual(['result_khy1.json', 'processing_khy1.json', 'cmd_khy1.json']);
    expect(h.transport.run.mock.calls.filter((c) => c[0][1] === 'rm')).toHaveLength(1);
  });

  it('defaults the mailbox dir when the config carries none', async () => {
    const h = makeHarness();
    h.transport.run.mockImplementation(async () => ({ ok: true, stdout: '' }));
    const api = mb.createPhoneBridgeMailbox({
      config: {},
      transport: h.transport,
      fs: h.fsImpl,
      os: { tmpdir: () => 'C:\\tmp' },
      path,
      now: () => 0,
      sleep: async () => {},
      createId: () => 'khyx',
    });
    await api.sweep();
    expect(h.transport.run).toHaveBeenCalledWith(
      ['shell', 'ls', '-1', '/sdcard/bridge-amoobridge'],
      { timeoutMs: 15000 }
    );
  });
});

describe('module surface', () => {
  it('freezes the protocol constants', () => {
    expect(mb.MAILBOX_CMD_PREFIX).toBe('cmd_');
    expect(mb.MAILBOX_RESULT_PREFIX).toBe('result_');
    expect(mb.MAILBOX_JSON_SUFFIX).toBe('.json');
    expect(mb.MAX_MAILBOX_PAYLOAD_BYTES).toBe(512 * 1024);
    expect(mb.PREVIEW_MAX_CHARS).toBe(120);
  });

  it('writes the scratch file under a khy-phone-bridge subdirectory', async () => {
    const h = makeHarness();
    await h.create().call('exec', {});
    expect(h.fsImpl.log).toHaveLength(1);
    expect(h.fsImpl.log[0].file).toBe(path.join('C:\\tmp', 'khy-phone-bridge', 'cmd_khyfixedid.json'));
    expect(h.fsImpl.mkdirSync).toHaveBeenCalledWith(path.join('C:\\tmp', 'khy-phone-bridge'), {
      recursive: true,
    });
  });

  it('tolerates an unlink that throws', async () => {
    const h = makeHarness();
    h.fsImpl.unlinkSync.mockImplementation(() => {
      throw new Error('EBUSY');
    });
    await expect(h.create().call('exec', {})).resolves.toMatchObject({ ok: true });
  });

  it('uses os.tmpdir() by default for the scratch dir', async () => {
    const spy = jest.spyOn(os, 'tmpdir').mockReturnValue('C:\\real-tmp');
    const fsImpl = makeFs();
    const written = [];
    const api = mb.createPhoneBridgeMailbox({
      config: { mailboxDir: MAILBOX_DIR },
      transport: {
        push: jest.fn(async (local) => {
          written.push(local);
          return { ok: true };
        }),
        run: jest.fn(async (argv) =>
          argv[1] === 'cat' ? { ok: true, stdout: '{"ok":true}' } : { ok: true, stdout: '' }
        ),
      },
      fs: fsImpl,
      now: () => 0,
      sleep: async () => {},
      createId: () => 'khyreal',
    });
    await api.call('exec', {});
    expect(spy).toHaveBeenCalled();
    expect(written[0]).toBe(path.join('C:\\real-tmp', 'khy-phone-bridge', 'cmd_khyreal.json'));
    spy.mockRestore();
  });
});
