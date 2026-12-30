'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  SCHEMA_VERSION,
  createRecord,
  validateRecord,
  mergeLatest,
  serializeRecord,
} = require('./envelope');
const { appendJsonl, readJsonlSync } = require('./jsonl');
const {
  factId,
  contentHash,
  appendMemoryFact,
  readMemoryFacts,
  latestFacts,
  findFactByFilename,
} = require('./memoryFact');
const { isDualWriteEnabled, appendEntityRecord, hashId } = require('./entityLog');
const { safeSegment, writeSessionTurn } = require('./sessionTurn');
const { appendPlanStepEvents } = require('./planStep');
const { withTaskEventRecorder } = require('./taskEvents');
const { appendWorkflowRunEvent } = require('./workflowRun');
const {
  buildMemoryIndex,
  writeMemoryIndex,
  writeRecordIndex,
  sqliteAvailable,
} = require('./projection');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

test('envelope: createRecord fills identity and freezes', () => {
  const record = createRecord(
    'memory_fact',
    { id: 'mf_x', op: 'create' },
    { ts: '2026-12-05T00:00:00.000Z' }
  );
  assert.equal(record.entity, 'memory_fact');
  assert.equal(record.id, 'mf_x');
  assert.equal(record.schema_version, SCHEMA_VERSION);
  assert.equal(record.ts, '2026-12-05T00:00:00.000Z');
  assert.equal(Object.isFrozen(record), true);
  assert.deepEqual(validateRecord(record, { entity: 'memory_fact', required: ['op'] }), {
    ok: true,
    errors: [],
  });
});

test('envelope: reserved fields cannot be overridden', () => {
  assert.throws(
    () => createRecord('memory_fact', { id: 'mf_x', entity: 'other' }, { ts: 't' }),
    /reserved key "entity"/
  );
});

test('envelope: validation reports missing fields', () => {
  const result = validateRecord({ entity: 'memory_fact', id: '' }, { required: ['op'] });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('id')));
  assert.ok(result.errors.some((e) => e.includes('schema_version')));
  assert.ok(result.errors.some((e) => e.includes('op')));
});

test('envelope: mergeLatest keeps last write and applies retract', () => {
  const merged = mergeLatest([
    { id: 'a', op: 'create', body: 'v1' },
    { id: 'b', op: 'create', body: 'b1' },
    { id: 'a', op: 'update', body: 'v2' },
    { id: 'b', op: 'retract' },
    { id: 'c', op: 'create', body: 'c1' },
  ]);
  assert.deepEqual(Array.from(merged.keys()), ['a', 'c']);
  assert.equal(merged.get('a').body, 'v2');
});

test('envelope: serializeRecord rejects over-64KB lines', () => {
  const record = createRecord(
    'memory_fact',
    { id: 'mf_big', body: 'x'.repeat(70 * 1024) },
    { ts: 't' }
  );
  assert.throws(() => serializeRecord(record), /max is 65536/);
});

test('jsonl: append and read round-trip, malformed lines are reported', () => {
  const dir = tmpDir('khy-jsonl-');
  try {
    const file = path.join(dir, 'nested', 'events.jsonl');
    appendJsonl(file, createRecord('memory_fact', { id: 'a', op: 'create' }, { ts: 't1' }));
    appendJsonl(file, createRecord('memory_fact', { id: 'b', op: 'create' }, { ts: 't2' }));
    fs.appendFileSync(file, '{not json}\n', 'utf8');
    const result = readJsonlSync(file);
    assert.equal(result.records.length, 2);
    assert.deepEqual(result.records.map((r) => r.id), ['a', 'b']);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].line, 3);
  } finally {
    rmrf(dir);
  }
});

test('envelope: round-trips the four existing append-only ledger shapes', () => {
  // 取样自 eventLog / traceAudit / deliveryLedger / installLedger 的既有字段形状，
  // 只验证信封能无损承载并逐字节回读，不改这些既有写入器。
  const samples = [
    {
      entity: 'platform_event',
      fields: { id: 'evt_1', type: 'gateway', source: 'eventLog', traceId: 'tr_1', payload: { ok: true } },
    },
    {
      entity: 'tool_call_event',
      fields: {
        id: 'span_1',
        session_id: 's1',
        trace_id: 'tr_1',
        span_id: 'sp1',
        tool: 'Read',
        status: 'ok',
      },
    },
    {
      entity: 'delivery_event',
      fields: { event_id: 'd1', task_id: 't1', status: 'done', closure: 'conclude' },
    },
    {
      entity: 'install_side_effect',
      fields: { event_id: 'i1', action: 'install', target: 'pkg', scope: 'user' },
    },
  ];
  for (const sample of samples) {
    const record = createRecord(sample.entity, { id: sample.fields.event_id || sample.fields.id, ...sample.fields }, {
      ts: '2026-12-05T00:00:00.000Z',
    });
    const roundTrip = JSON.parse(serializeRecord(record));
    assert.deepEqual(roundTrip, record);
    assert.equal(validateRecord(roundTrip, { entity: sample.entity }).ok, true);
  }
});

test('memoryFact: same key yields one stable id; events append in order', () => {
  const dir = tmpDir('khy-facts-');
  try {
    const key = 'user 原子测试';
    const first = appendMemoryFact({
      memoryDir: dir,
      key,
      op: 'create',
      type: 'user',
      name: '原子测试',
      description: '第一版',
      body: 'body-1',
      filename: 'user/test.md',
      writer: 'test',
      ts: '2026-12-05T00:00:00.000Z',
    });
    const second = appendMemoryFact({
      memoryDir: dir,
      key,
      op: 'update',
      type: 'user',
      name: '原子测试',
      description: '第二版',
      body: 'body-2',
      filename: 'user/test.md',
      writer: 'test',
      ts: '2026-12-05T00:01:00.000Z',
    });
    assert.equal(first.id, second.id);
    assert.equal(first.id, factId(key));
    assert.notEqual(first.content_hash, second.content_hash);
    assert.equal(second.content_hash, contentHash('第二版', 'body-2'));

    const { records, errors } = readMemoryFacts({ memoryDir: dir, type: 'user' });
    assert.equal(errors.length, 0);
    assert.equal(records.length, 2);
    const { facts } = latestFacts(dir);
    assert.equal(facts.get(first.id).body, 'body-2');
    assert.equal(findFactByFilename({ memoryDir: dir, filename: 'user/test.md' }).body, 'body-2');
  } finally {
    rmrf(dir);
  }
});

test('memoryFact: invalid type is rejected before any write', () => {
  const dir = tmpDir('khy-facts-bad-');
  try {
    assert.throws(
      () =>
        appendMemoryFact({
          memoryDir: dir,
          key: 'user x',
          type: '../escape',
          name: 'x',
          writer: 'test',
        }),
      /type must match/
    );
    assert.equal(fs.existsSync(path.join(dir, 'facts')), false);
  } finally {
    rmrf(dir);
  }
});

test('projection: memory-index is rebuilt purely from facts', () => {
  const dir = tmpDir('khy-index-');
  try {
    appendMemoryFact({
      memoryDir: dir,
      key: 'user b',
      type: 'user',
      name: 'B',
      description: 'b',
      body: 'b',
      filename: 'user/b.md',
      writer: 'test',
      ts: '2026-12-05T00:00:00.000Z',
    });
    appendMemoryFact({
      memoryDir: dir,
      key: 'user a',
      type: 'user',
      name: 'A',
      description: 'a2',
      body: 'a2',
      filename: 'user/a.md',
      writer: 'test',
      ts: '2026-12-05T00:01:00.000Z',
    });
    const doc = buildMemoryIndex(dir);
    assert.equal(doc.version, 1);
    assert.equal(doc.source, 'memory_fact');
    assert.equal(doc.entries.length, 2);
    assert.deepEqual(doc.entries.map((e) => e.name), ['A', 'B']);
    assert.equal(doc.entries[0].description, 'a2');

    const outFile = path.join(dir, '..', `memory-index-${process.pid}.json`);
    const result = writeMemoryIndex({ memoryDir: dir, outFile });
    assert.equal(result.count, 2);
    assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).entries.length, 2);
    rmrf(outFile);
  } finally {
    rmrf(dir);
  }
});

test('projection: memory-index.db 与 record-index.db 删库后逐行重建相等', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite unavailable');
    return;
  }
  const dir = tmpDir('khy-index-db-');
  const outDir = tmpDir('khy-index-db-out-');
  try {
    appendMemoryFact({
      memoryDir: dir,
      key: 'user a',
      type: 'user',
      name: 'A',
      description: 'a1',
      body: 'a1',
      filename: 'user/a.md',
      writer: 'test',
      ts: '2026-12-05T00:00:00.000Z',
    });
    appendMemoryFact({
      memoryDir: dir,
      key: 'user a',
      type: 'user',
      name: 'A',
      description: 'a2',
      body: 'a2',
      filename: 'user/a.md',
      writer: 'test',
      ts: '2026-12-05T00:01:00.000Z',
    });
    appendMemoryFact({
      memoryDir: dir,
      key: 'project b',
      type: 'project',
      name: 'B',
      description: 'b',
      body: 'b',
      filename: 'project/b.md',
      writer: 'test',
      ts: '2026-12-05T00:02:00.000Z',
    });

    const { DatabaseSync } = require('node:sqlite');
    const memoryDb = path.join(outDir, 'memory-index.db');
    const first = writeMemoryIndex({ memoryDir: dir, outFile: memoryDb, format: 'sqlite' });
    assert.equal(first.format, 'sqlite');
    assert.equal(first.count, 2);

    let db = new DatabaseSync(memoryDb);
    const rowsBefore = db
      .prepare('SELECT id, name, type, description FROM memory_entries ORDER BY type, name')
      .all();
    db.close();
    assert.deepEqual(
      rowsBefore.map((row) => [row.type, row.name, row.description]),
      [
        ['project', 'B', 'b'],
        ['user', 'A', 'a2'],
      ]
    );

    fs.unlinkSync(memoryDb);
    writeMemoryIndex({ memoryDir: dir, outFile: memoryDb, format: 'sqlite' });
    db = new DatabaseSync(memoryDb);
    const rowsAfter = db
      .prepare('SELECT id, name, type, description FROM memory_entries ORDER BY type, name')
      .all();
    db.close();
    assert.deepEqual(rowsAfter, rowsBefore);

    const recordDb = path.join(outDir, 'record-index.db');
    const recordResult = writeRecordIndex({ memoryDir: dir, outFile: recordDb });
    assert.equal(recordResult.count, 3); // 三次 append = 三行版本事件
    db = new DatabaseSync(recordDb);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM record_index').get().c, 3);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM record_fts WHERE record_fts MATCH 'a2'").get().c,
      1
    );
    db.close();
  } finally {
    rmrf(dir);
    rmrf(outDir);
  }
});

test('projection: dataHome 给定 record-index 扫描 T1 全部 JSONL', (t) => {
  if (!sqliteAvailable()) {
    t.skip('node:sqlite unavailable');
    return;
  }
  const dataHome = tmpDir('khy-index-home-');
  const memoryDir = path.join(dataHome, 'T1-domains', 'memory', 'memory');
  const outDir = tmpDir('khy-index-home-out-');
  try {
    appendMemoryFact({
      memoryDir,
      key: 'user a',
      type: 'user',
      name: 'A',
      description: 'a',
      body: 'a',
      filename: 'user/a.md',
      writer: 'test',
      ts: '2026-12-05T00:00:00.000Z',
    });
    appendEntityRecord({
      entity: 'approval_decision',
      filePath: path.join(dataHome, 'T1-domains', 'agents', 'approvals', 'decisions.jsonl'),
      id: 'ap_1',
      fields: { tool_key: 'Read', decision: 'allow' },
      ts: '2026-12-05T00:01:00.000Z',
    });

    const recordDb = path.join(outDir, 'record-index.db');
    const result = writeRecordIndex({ memoryDir, dataHome, outFile: recordDb });
    assert.equal(result.count, 2);

    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(recordDb);
    const entities = db
      .prepare('SELECT entity FROM record_index ORDER BY entity')
      .all()
      .map((row) => row.entity);
    db.close();
    assert.deepEqual(entities, ['approval_decision', 'memory_fact']);
  } finally {
    rmrf(dataHome);
    rmrf(outDir);
  }
});

test('entityLog: gate defaults off; enabled appends a valid record', () => {
  assert.equal(isDualWriteEnabled('KHY_RECORD_CAPTURE_DUALWRITE', {}), false);
  assert.equal(isDualWriteEnabled('KHY_RECORD_CAPTURE_DUALWRITE', { KHY_RECORD_CAPTURE_DUALWRITE: '1' }), true);
  assert.equal(isDualWriteEnabled('KHY_RECORD_CAPTURE_DUALWRITE', { KHY_RECORD_CAPTURE_DUALWRITE: 'off' }), false);

  const dir = tmpDir('khy-entitylog-');
  try {
    const file = path.join(dir, 'events.jsonl');
    const id = hashId('ev', 'seed');
    appendEntityRecord({
      entity: 'approval_decision',
      filePath: file,
      id,
      fields: { tool_key: 'Read', decision: 'allow' },
      ts: '2026-12-05T00:00:00.000Z',
    });
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].entity, 'approval_decision');
    assert.equal(records[0].id, id);
    assert.equal(records[0].schema_version, 1);
  } finally {
    rmrf(dir);
  }
});

test('sessionTurn: writes one turn header atomically', () => {
  const dir = tmpDir('khy-turn-');
  try {
    const file = writeSessionTurn({
      dir,
      receipt: {
        id: 'r_1',
        sessionId: 's1',
        requestId: 'req1',
        status: 'completed',
        goal: 'g',
        plan: 'p',
        startedAt: '2026-12-05T00:00:00.000Z',
        finalizedAt: '2026-12-05T00:01:00.000Z',
        durationMs: 60000,
        counts: { tools: 1, ok: 1, failed: 0 },
        artifacts: { summary: 'done' },
      },
    });
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(record.entity, 'session_turn');
    assert.equal(record.id, 'r_1');
    assert.equal(record.session_id, 's1');
    assert.equal(record.status, 'completed');
    assert.equal(record.duration_ms, 60000);
    assert.equal(record.artifacts_summary, 'done');
    assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp-')), false);
    assert.equal(safeSegment('../x', 'fallback'), '.._x');
  } finally {
    rmrf(dir);
  }
});

test('planStep: appends status events and merges latest per step', () => {
  const dir = tmpDir('khy-planstep-');
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    const steps = [
      { id: 1, description: '第一步', status: 'pending' },
      { id: 2, description: '第二步', status: 'pending' },
    ];
    assert.equal(appendPlanStepEvents({ dir, slug: 'p1', steps, ts: '2026-12-05T00:00:00.000Z' }), 2);
    steps[0].status = 'completed';
    assert.equal(appendPlanStepEvents({ dir, slug: 'p1', steps, ts: '2026-12-05T00:01:00.000Z' }), 2);

    const { records } = readJsonlSync(path.join(dir, 'steps.jsonl'));
    assert.equal(records.length, 4);
    const merged = mergeLatest(records);
    assert.equal(merged.size, 2);
    assert.equal(merged.get(records[2].id).status, 'completed');
    assert.equal(merged.get(records[0].id).plan_id, 'p1');
  } finally {
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    rmrf(dir);
  }
});

test('taskEvents: proxy records mutations and checkpoints without touching the store', () => {
  const tasksDir = tmpDir('khy-taskevents-');
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    const store = {
      task: { id: 't1', status: 'queued' },
      getTask(id) {
        return id === 't1' ? this.task : null;
      },
      createTask() {
        this.task = { id: 't1', status: 'queued' };
        return this.task;
      },
      startTask() {
        this.task.status = 'running';
        return { ok: true };
      },
      saveCheckpoint(_id, stepNo) {
        return { checkpointId: 'ck1', stepNo, progressPct: 50, stateRef: 'blob://x' };
      },
    };
    const wrapped = withTaskEventRecorder(store, { tasksDir });
    assert.notEqual(wrapped, store);
    wrapped.createTask({ title: 'x' });
    wrapped.startTask('t1');
    wrapped.saveCheckpoint('t1', 2);

    const eventsDir = path.join(tasksDir, 'events');
    const eventFiles = fs.readdirSync(eventsDir).filter((n) => n.endsWith('.jsonl'));
    assert.equal(eventFiles.length, 1);
    const { records } = readJsonlSync(path.join(eventsDir, eventFiles[0]));
    assert.equal(records.length, 2);
    assert.deepEqual(records.map((r) => r.seq), [1, 2]);
    assert.equal(records[0].type, 'task.createTask');
    assert.equal(records[1].status, 'running');

    const checkpoints = readJsonlSync(path.join(tasksDir, 'checkpoints.jsonl')).records;
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].checkpoint_id, 'ck1');
    assert.equal(checkpoints[0].step_no, 2);
    assert.equal(checkpoints[0].progress_pct, 50);
  } finally {
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    rmrf(tasksDir);
  }
});

test('taskEvents: gate off returns the exact target object', () => {
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    const target = { getTask() {} };
    assert.equal(withTaskEventRecorder(target), target);
  } finally {
    if (prevGate !== undefined) process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
  }
});

test('workflowRun: gate off returns null; gate on appends a node event', () => {
  const dir = tmpDir('khy-workflow-run-');
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    assert.equal(
      appendWorkflowRunEvent({ runsDir: dir, runId: 42, entry: { nodeId: 'n1', status: 'ok' } }),
      null
    );

    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    const record = appendWorkflowRunEvent({
      runsDir: dir,
      runId: 42,
      entry: { nodeId: 'n1', status: 'ok', seq: 1, summary: 'done' },
      ts: '2026-12-05T00:00:00.000Z',
    });
    assert.equal(record.entity, 'workflow_run');
    assert.equal(record.run_id, '42');
    assert.equal(record.node_id, 'n1');
    assert.equal(record.seq, 1);
    const file = path.join(dir, '42', 'events.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].summary, 'done');
  } finally {
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    rmrf(dir);
  }
});

test('projectMemoryService: prune is hard-disabled while record migration is on', () => {
  const dataHome = tmpDir('khy-datahome-prune-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevProjectHome = process.env.KHY_PROJECT_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_PROJECT_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/projectMemoryService')];
    const svc = require('../services/projectMemoryService');
    const root = svc.getProjectsDir();
    assert.ok(root.startsWith(dataHome), `projects dir must be under temp home, got ${root}`);
    fs.mkdirSync(root, { recursive: true });
    for (let i = 0; i < 55; i += 1) {
      const dir = path.join(root, `p${String(i).padStart(2, '0')}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ path: `/p/${i}` }), 'utf8');
    }
    assert.equal(svc.pruneProjects(50), 0);
    assert.equal(fs.readdirSync(root).length, 55);

    delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    assert.equal(svc.pruneProjects(50), 5);
    assert.equal(fs.readdirSync(root).length, 50);
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevProjectHome === undefined) delete process.env.KHY_PROJECT_DATA_HOME;
    else process.env.KHY_PROJECT_DATA_HOME = prevProjectHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/projectMemoryService')];
    rmrf(dataHome);
  }
});

test('planModeService: dual-writes steps.jsonl when a plan is saved', () => {
  const dataHome = tmpDir('khy-datahome-p-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/planModeService')];
    const plans = require('../services/planModeService');
    const saved = plans.savePlan(
      { steps: [{ id: 1, description: '读文件', status: 'pending' }] },
      '原子计划测试'
    );
    const file = path.join(dataHome, 'plans', saved.slug, 'steps.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].entity, 'plan_step');
    assert.equal(records[0].plan_id, saved.slug);
    assert.equal(records[0].status, 'pending');
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/planModeService')];
    rmrf(dataHome);
  }
});

test('receiptService: dual-writes a turn header on finalize', () => {
  const dataHome = tmpDir('khy-datahome-r-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/receiptService')];
    const receipts = require('../services/receiptService');
    receipts.startReceipt({ sessionId: 's1', requestId: 'req1', goal: '测试目标' });
    receipts.appendToolCall({ sessionId: 's1', tool: 'Read', result: { ok: true } });
    receipts.finalizeReceipt({ sessionId: 's1', status: 'completed', summary: 'done' });

    const turnsRoot = path.join(dataHome, 'T1-domains', 'sessions', 'turns');
    const files = fs.readdirSync(turnsRoot, { recursive: true }).filter((name) => String(name).endsWith('.json'));
    assert.equal(files.length, 1);
    const record = JSON.parse(fs.readFileSync(path.join(turnsRoot, files[0]), 'utf8'));
    assert.equal(record.entity, 'session_turn');
    assert.equal(record.session_id, 's1');
    assert.equal(record.request_id, 'req1');
    assert.equal(record.status, 'completed');
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/receiptService')];
    rmrf(dataHome);
  }
});

test('instructionReviewStore: dual-writes pending and discarded events', () => {
  const dataHome = tmpDir('khy-datahome-i-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/instructionReviewStore')];
    delete require.cache[require.resolve('../services/instructionFileService')];
    const store = require('../services/instructionReviewStore');
    const enqueued = store.enqueue({
      note: '测试约定：提交前跑门禁',
      target: 'khy',
      scope: 'project',
      source: 'test',
      now: new Date('2026-12-05T00:00:00.000Z'),
    });
    assert.equal(enqueued.success, true);
    assert.equal(store.discard(enqueued.id).success, true);

    const file = path.join(dataHome, 'T1-domains', 'ai', 'instruction-review', 'instructions.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 2);
    assert.equal(records[0].id, enqueued.id);
    assert.equal(records[0].status, 'pending');
    assert.equal(records[1].status, 'discarded');
    assert.equal(records[1].id, enqueued.id);
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/instructionReviewStore')];
    rmrf(dataHome);
  }
});

test('approvalLedger: dual-writes one decision event', () => {
  const dataHome = tmpDir('khy-datahome-a-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/approvalLedger')];
    const ledger = require('../services/approvalLedger');
    ledger.record({ key: 'Read', decision: 'allow', risk: 'safe', stamp: '2026-12-05T00:00:00.000Z' });

    const file = path.join(dataHome, 'T1-domains', 'agents', 'approvals', 'decisions.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].tool_key, 'Read');
    assert.equal(records[0].decision, 'allow');
    assert.equal(records[0].risk, 'safe');
    assert.equal(records[0].decided_by, 'user');
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/approvalLedger')];
    rmrf(dataHome);
  }
});

test('skillCurator: dual-writes one usage event', () => {
  const dataHome = tmpDir('khy-datahome-s-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/skillCuratorService')];
    const curator = require('../services/skillCuratorService');
    curator.recordUsage('demo-skill', 'user');

    const file = path.join(dataHome, 'T1-domains', '_unsorted', 'growth', 'skill_usage.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].skill_id, 'demo-skill');
    assert.equal(records[0].outcome, 'used');
    assert.equal(records[0].source, 'user');
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/skillCuratorService')];
    rmrf(dataHome);
  }
});

test('knowledgeTeaching: dual-writes one knowledge item on extraction', () => {
  const dataHome = tmpDir('khy-datahome-k-');
  const prevHome = process.env.KHY_DATA_HOME;
  const prevGate = process.env.KHY_RECORD_CAPTURE_DUALWRITE;
  try {
    process.env.KHY_DATA_HOME = dataHome;
    process.env.KHY_RECORD_CAPTURE_DUALWRITE = '1';
    delete require.cache[require.resolve('../utils/dataHome')];
    delete require.cache[require.resolve('../services/knowledgeTeachingService')];
    const kt = require('../services/knowledgeTeachingService');
    const entry = kt.extractKnowledge(
      '均线 RSI MACD 是什么',
      '均线是指一定时间周期内收盘价的平均值，RSI 是相对强弱指标，MACD 是趋势指标。注意：均线需要结合成交量判断，不能单独使用。'
    );
    assert.ok(entry && entry.id);

    const file = path.join(dataHome, 'T1-domains', '_unsorted', 'growth', 'knowledge.jsonl');
    const { records } = readJsonlSync(file);
    assert.equal(records.length, 1);
    assert.equal(records[0].id, entry.id);
    assert.equal(records[0].category, entry.category);
    assert.ok(records[0].fact.includes('均线'));
    assert.match(records[0].content_hash, /^sha256:[0-9a-f]{64}$/);
  } finally {
    if (prevHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = prevHome;
    if (prevGate === undefined) delete process.env.KHY_RECORD_CAPTURE_DUALWRITE;
    else process.env.KHY_RECORD_CAPTURE_DUALWRITE = prevGate;
    delete require.cache[require.resolve('../services/knowledgeTeachingService')];
    rmrf(dataHome);
  }
});

test('memdir: dual-write creates one id across writers and retract on delete', () => {
  const memoryDir = tmpDir('khy-memory-');
  const prevMemoryDir = process.env.KHY_MEMORY_DIR;
  const prevDual = process.env.KHY_RECORD_MEMORY_DUALWRITE;
  const prevRead = process.env.KHY_RECORD_MEMORY_V2;
  try {
    process.env.KHY_MEMORY_DIR = memoryDir;
    process.env.KHY_RECORD_MEMORY_DUALWRITE = '1';
    delete process.env.KHY_RECORD_MEMORY_V2;
    delete require.cache[require.resolve('../memdir/memdir')];
    const memdir = require('../memdir/memdir');

    const first = memdir.saveMemory('user', '原子测试', '第一版正文', {
      description: '第一版',
      updated: '2026-12-05T00:00:00.000Z',
    });
    const second = memdir.saveMemory('user', '原子测试', '第二版正文', {
      description: '第二版',
      updated: '2026-12-05T00:01:00.000Z',
    });
    assert.equal(first.filename, second.filename);

    const { records, errors } = readMemoryFacts({ memoryDir, type: 'user' });
    assert.equal(errors.length, 0);
    assert.equal(records.length, 2);
    assert.equal(records[0].op, 'create');
    assert.equal(records[1].op, 'update');
    assert.equal(records[0].id, records[1].id);
    assert.equal(records[1].body, '第二版正文');
    assert.equal(records[1].legacy_filename, first.filename);

    process.env.KHY_RECORD_MEMORY_V2 = '1';
    const viaFacts = memdir.readMemory(first.filename);
    const viaMd = fs.readFileSync(path.join(memoryDir, first.filename), 'utf8');
    assert.equal(viaFacts.exists, true);
    assert.equal(viaFacts.body, '第二版正文');
    assert.ok(viaMd.includes('第二版正文'));

    delete process.env.KHY_RECORD_MEMORY_V2;
    assert.equal(memdir.deleteMemory(first.filename), true);
    const after = readMemoryFacts({ memoryDir, type: 'user' });
    assert.equal(after.records.at(-1).op, 'retract');
    const { facts } = latestFacts(memoryDir);
    assert.equal(facts.size, 0);
    assert.equal(fs.existsSync(path.join(memoryDir, first.filename)), false);
  } finally {
    if (prevMemoryDir === undefined) delete process.env.KHY_MEMORY_DIR;
    else process.env.KHY_MEMORY_DIR = prevMemoryDir;
    if (prevDual === undefined) delete process.env.KHY_RECORD_MEMORY_DUALWRITE;
    else process.env.KHY_RECORD_MEMORY_DUALWRITE = prevDual;
    if (prevRead === undefined) delete process.env.KHY_RECORD_MEMORY_V2;
    else process.env.KHY_RECORD_MEMORY_V2 = prevRead;
    delete require.cache[require.resolve('../memdir/memdir')];
    rmrf(memoryDir);
  }
});
