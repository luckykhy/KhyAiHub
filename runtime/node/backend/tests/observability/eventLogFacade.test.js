'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// The backend observability/eventLog.js is a lazy facade over the shared
// @khy/core JSONL event log, injecting the host events directory. These tests
// drive the real facade + real core log/bus against a throwaway KHY_EVENTLOG_DIR
// (no module mocking), covering append normalization, persistence, read
// filtering/limit/ordering, replay, snapshot, fan-out and fail-soft disable.

const eventLog = require('../../src/observability/eventLog');

describe('observability/eventLog facade', () => {
  let tmpDir;
  let savedDir;
  let savedEnabled;
  let savedShard;
  const unsubscribers = [];

  beforeAll(() => {
    savedDir = process.env.KHY_EVENTLOG_DIR;
    savedEnabled = process.env.KHY_EVENTLOG_ENABLED;
    savedShard = process.env.KHY_EVENTLOG_SHARD;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-evlog-'));
    process.env.KHY_EVENTLOG_DIR = tmpDir;
    delete process.env.KHY_EVENTLOG_ENABLED;
    delete process.env.KHY_EVENTLOG_SHARD;
  });

  afterAll(() => {
    if (savedDir === undefined) delete process.env.KHY_EVENTLOG_DIR;
    else process.env.KHY_EVENTLOG_DIR = savedDir;
    if (savedEnabled === undefined) delete process.env.KHY_EVENTLOG_ENABLED;
    else process.env.KHY_EVENTLOG_ENABLED = savedEnabled;
    if (savedShard === undefined) delete process.env.KHY_EVENTLOG_SHARD;
    else process.env.KHY_EVENTLOG_SHARD = savedShard;

    while (unsubscribers.length) {
      const un = unsubscribers.pop();
      try {
        if (typeof un === 'function') un();
      } catch {
        /* cleanup best-effort */
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* temp cleanup best-effort */
    }
  });

  afterEach(() => {
    while (unsubscribers.length) {
      const un = unsubscribers.pop();
      try {
        if (typeof un === 'function') un();
      } catch {
        /* cleanup best-effort */
      }
    }
  });

  test('append normalizes the entry and persists it, read returns it', () => {
    const entry = eventLog.append({
      type: 'agent.test',
      source: 'basic',
      traceId: 'trace-basic-1',
      payload: { n: 1 },
    });

    expect(entry.seq).toBeGreaterThan(0);
    expect(typeof entry.ts).toBe('string');
    expect(entry.type).toBe('agent.test');
    expect(entry.source).toBe('basic');
    expect(entry.traceId).toBe('trace-basic-1');

    const all = eventLog.read({});
    expect(Array.isArray(all)).toBe(true);
    expect(all.some((e) => e.source === 'basic' && e.traceId === 'trace-basic-1')).toBe(true);
  });

  test('out-of-contract types normalize to unknown while accepted types pass through', () => {
    const bogus = eventLog.append({ type: 'totally.bogus.type', source: 'norm' });
    const prefixed = eventLog.append({ type: 'agent.foo', source: 'norm' });
    const exact = eventLog.append({ type: 'usage.record', source: 'norm' });
    const noType = eventLog.append({ source: 'norm' });

    expect(bogus.type).toBe('unknown');
    expect(prefixed.type).toBe('agent.foo');
    expect(exact.type).toBe('usage.record');
    expect(noType.type).toBe('unknown');

    const readBack = eventLog.read({ source: 'norm' });
    const types = readBack.map((e) => e.type).sort();
    expect(types).toEqual(['agent.foo', 'unknown', 'unknown', 'usage.record']);
  });

  test('read filters by type, source and traceId', () => {
    eventLog.append({ type: 'task.created', source: 'filter-a', traceId: 'tr-1' });
    eventLog.append({ type: 'task.updated', source: 'filter-b', traceId: 'tr-2' });
    eventLog.append({ type: 'task.created', source: 'filter-a', traceId: 'tr-3' });

    const byType = eventLog.read({ type: 'task.created' });
    expect(byType.length).toBeGreaterThanOrEqual(2);
    expect(byType.every((e) => e.type === 'task.created')).toBe(true);

    const bySource = eventLog.read({ source: 'filter-b' });
    expect(bySource).toHaveLength(1);
    expect(bySource[0].traceId).toBe('tr-2');

    const byTrace = eventLog.read({ traceId: 'tr-3' });
    expect(byTrace).toHaveLength(1);
    expect(byTrace[0].source).toBe('filter-a');
  });

  test('read filters by since/until time range and orders chronologically', () => {
    eventLog.append({ ts: '2026-01-01T00:00:00.000Z', type: 'agent.time', source: 'timefilter', payload: { d: 1 } });
    eventLog.append({ ts: '2026-01-02T00:00:00.000Z', type: 'agent.time', source: 'timefilter', payload: { d: 2 } });
    eventLog.append({ ts: '2026-01-03T00:00:00.000Z', type: 'agent.time', source: 'timefilter', payload: { d: 3 } });

    const since = eventLog.read({
      source: 'timefilter',
      since: '2026-01-01T12:00:00.000Z',
    });
    expect(since.map((e) => e.payload.d)).toEqual([2, 3]);

    const until = eventLog.read({
      source: 'timefilter',
      until: '2026-01-02T12:00:00.000Z',
    });
    expect(until.map((e) => e.payload.d)).toEqual([1, 2]);
  });

  test('read limit truncates to the earliest N ordered events', () => {
    const limited = eventLog.read({ source: 'timefilter', limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited[0].payload.d).toBe(1);
    expect(limited[1].payload.d).toBe(2);
  });

  test('replay invokes the callback per event in order and returns the events', () => {
    eventLog.append({ type: 'agent.r', source: 'replay-test', payload: { i: 1 } });
    eventLog.append({ type: 'agent.r', source: 'replay-test', payload: { i: 2 } });

    const out = [];
    const returned = eventLog.replay({ source: 'replay-test' }, (e) => out.push(e.payload.i));

    expect(Array.isArray(returned)).toBe(true);
    expect(returned).toHaveLength(2);
    expect(out).toEqual([1, 2]);

    // A throwing replay callback must not abort the replay or propagate.
    expect(() =>
      eventLog.replay({ source: 'replay-test' }, () => {
        throw new Error('replay callback boom');
      })
    ).not.toThrow();
  });

  test('snapshot appends a snapshot event with task state and traceId', () => {
    const snap = eventLog.snapshot('task-xyz', { step: 3 }, { source: 'snap-test' });

    expect(snap.type).toBe('snapshot');
    expect(snap.traceId).toBe('task-xyz');
    expect(snap.payload.taskId).toBe('task-xyz');
    expect(snap.payload.state).toEqual({ step: 3 });

    const back = eventLog.read({ type: 'snapshot', source: 'snap-test' });
    expect(back.length).toBeGreaterThanOrEqual(1);
    expect(back[0].payload.state).toEqual({ step: 3 });
  });

  test('facade publish/subscribe share the real bus', () => {
    const received = [];
    const un = eventLog.subscribe('agent.facade-ping', (e) => received.push(e));
    unsubscribers.push(un);

    const ev = { type: 'agent.facade-ping', source: 'pub-test' };
    const returned = eventLog.publish(ev);

    expect(returned).toBe(ev);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual(ev);
  });

  test('CHANNEL getter is exposed and bus getter delegates to the core barrel', () => {
    expect(eventLog.CHANNEL).toBeDefined();
    expect(eventLog.CHANNEL.ALL).toBe('event');

    // The eventLog facade `bus` getter delegates to the same core barrel
    // `eventBus` named export, which is currently undefined (the core eventBus
    // module exports the singleton as `bus`; the live emitter is
    // `core.eventLog.bus`). Append/read/publish/subscribe are the working
    // surface and are covered above; this pins delegation identity.
    const coreEvents = require('@khy/core/server/events');
    let facadeBus;
    expect(() => {
      facadeBus = eventLog.bus;
    }).not.toThrow();
    expect(facadeBus).toBe(coreEvents.eventBus);
  });

  test('getEventsDir returns the resolved events directory', () => {
    const dir = eventLog.getEventsDir();
    expect(typeof dir).toBe('string');
    expect(dir.length).toBeGreaterThan(0);
    expect(path.resolve(dir)).toBe(path.resolve(tmpDir));
  });

  test('trace shard mode writes a trace-<id>.jsonl file and read fast-paths it', () => {
    process.env.KHY_EVENTLOG_SHARD = 'trace';
    try {
      eventLog.append({
        type: 'agent.trace',
        source: 'trace-shard',
        traceId: 'trace-shard-1',
        payload: { ok: true },
      });

      const shardFile = path.join(tmpDir, 'trace-trace-shard-1.jsonl');
      expect(fs.existsSync(shardFile)).toBe(true);

      const byTrace = eventLog.read({ traceId: 'trace-shard-1' });
      expect(byTrace).toHaveLength(1);
      expect(byTrace[0].source).toBe('trace-shard');
      expect(byTrace[0].traceId).toBe('trace-shard-1');
    } finally {
      delete process.env.KHY_EVENTLOG_SHARD;
    }
  });

  test('when disk writes are disabled, append still fans out but persists nothing', () => {
    process.env.KHY_EVENTLOG_ENABLED = '0';
    const busEvents = [];
    const un = eventLog.subscribeAll((e) => {
      if (e.source === 'disabled-marker') busEvents.push(e);
    });
    unsubscribers.push(un);

    try {
      const entry = eventLog.append({ type: 'agent.x', source: 'disabled-marker', payload: {} });
      expect(entry).toBeDefined();
      expect(entry.type).toBe('agent.x');
      // Real-time fan-out is unconditional even with disk off.
      expect(busEvents).toHaveLength(1);

      const onDisk = eventLog.read({ source: 'disabled-marker' });
      expect(onDisk).toEqual([]);
    } finally {
      un();
      const idx = unsubscribers.indexOf(un);
      if (idx >= 0) unsubscribers.splice(idx, 1);
      delete process.env.KHY_EVENTLOG_ENABLED;
    }
  });

  test('host getEventsDir fallback resolves through the injected dataHome when env override is absent', () => {
    const saved = process.env.KHY_EVENTLOG_DIR;
    delete process.env.KHY_EVENTLOG_DIR;
    try {
      const dir = eventLog.getEventsDir();
      expect(typeof dir).toBe('string');
      expect(dir.length).toBeGreaterThan(0);
      // The host dataHome pins a telemetry/events domain directory.
      expect(dir).toContain('events');
    } finally {
      if (saved === undefined) delete process.env.KHY_EVENTLOG_DIR;
      else process.env.KHY_EVENTLOG_DIR = saved;
    }
  });
});
