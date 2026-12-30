'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const dbManager = require('../../../src/services/messageCenter/db');
const schema = require('../../../src/services/messageCenter/schema');

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mc-schema-'));
  file = path.join(dir, 'message-center.db');
  process.env.KHY_MESSAGE_CENTER_DB = file;
  dbManager._resetForTest();
});

afterEach(() => {
  dbManager._resetForTest();
  delete process.env.KHY_MESSAGE_CENTER_DB;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('schema is created idempotently and survives reopen', () => {
  const db = dbManager.getDb();
  expect(db).toBeTruthy();
  schema.ensureSchema(db);
  schema.ensureSchema(db);
  expect(schema._userVersion(db)).toBe(schema.SCHEMA_VERSION);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  expect(tables).toEqual(expect.arrayContaining([
    'canonical_sessions',
    'session_identity_map',
    'messages',
    'session_read_state',
    'owner_replay_events',
    'device_replay_cursors',
    'notifications',
    'notification_preferences',
    'runtime_message_consumption',
    'message_center_tombstones',
  ]));
  dbManager.shutdown();
  const reopened = dbManager.getDb();
  expect(schema._userVersion(reopened)).toBe(schema.SCHEMA_VERSION);
});
