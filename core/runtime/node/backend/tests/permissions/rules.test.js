'use strict';

// Redirect the rules file into an OS temp directory BEFORE requiring rules.js,
// because RULES_FILE is resolved once at module load from the data home. This
// keeps every persistence test off the real ~/.khy/permission-rules.json.
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-perm-rules-'));
const prevDataHome = process.env.KHY_DATA_HOME;
process.env.KHY_DATA_HOME = tempDir;

const rules = require('../../src/permissions/rules');

afterAll(() => {
  rules.reset();
  if (prevDataHome === undefined) {
    delete process.env.KHY_DATA_HOME;
  } else {
    process.env.KHY_DATA_HOME = prevDataHome;
  }
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // temp cleanup is best-effort
  }
});

beforeEach(() => {
  // reset() drops in-memory state and forces the next _load() to re-read disk;
  // ensuring the temp dir exists and removing the file gives each test a clean store.
  rules.reset();
  fs.mkdirSync(tempDir, { recursive: true });
  try {
    fs.rmSync(rules.RULES_FILE, { force: true });
  } catch {
    // no file yet
  }
});

describe('permissions/rules storage isolation', () => {
  test('RULES_FILE lives under the redirected temp data home', () => {
    expect(rules.RULES_FILE).toBe(path.join(tempDir, 'permission-rules.json'));
  });
});

describe('permissions/rules default state', () => {
  test('no rules means ask', () => {
    expect(rules.getAllRules()).toEqual([]);
    expect(rules.getRulesForTool('bash')).toEqual([]);
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('ask');
  });
});

describe('permissions/rules add and allow/deny decisions', () => {
  test('persistent allow rule is stored and matches', () => {
    rules.addAlwaysAllow('bash', null);

    const all = rules.getAllRules();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      toolName: 'bash',
      pattern: null,
      decision: 'allow',
      scope: 'persistent',
    });
    expect(typeof all[0].createdAt).toBe('string');
    expect(rules.getRulesForTool('bash')).toHaveLength(1);
    expect(rules.getRulesForTool('read')).toHaveLength(0);

    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('allow');
  });

  test('deny takes precedence over a broad allow rule', () => {
    rules.addAlwaysAllow('bash', null);
    rules.addAlwaysDeny('bash', 'rm -rf');

    expect(rules.checkPermission('bash', { command: 'rm -rf /' })).toBe('deny');
    // The broad allow still covers non-denied commands.
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('allow');
  });

  test('deny pattern is case-insensitive', () => {
    rules.addAlwaysDeny('bash', 'rm -rf');
    expect(rules.checkPermission('bash', { command: 'RM -RF /x' })).toBe('deny');
  });

  test('regex patterns anchor against the serialized param string', () => {
    rules.addAlwaysAllow('read', '\\.txt$');
    expect(rules.checkPermission('read', { file_path: 'notes.txt' })).toBe('allow');
    expect(rules.checkPermission('read', { file_path: 'notes.md' })).toBe('ask');
  });

  test('invalid regex falls back to literal substring matching', () => {
    // Unclosed group makes new RegExp throw; the catch uses String.includes.
    rules.addAlwaysDeny('bash', 'rm (');

    expect(rules.checkPermission('bash', { command: 'rm (foo)' })).toBe('deny');
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('ask');
  });

  test('rules for one tool do not affect another tool', () => {
    rules.addAlwaysDeny('bash', null);
    expect(rules.checkPermission('read', { file_path: 'x' })).toBe('ask');
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('deny');
  });
});

describe('permissions/rules param serialization priority', () => {
  test('command is serialized before file_path', () => {
    rules.addAlwaysDeny('bash', 'BADCMD');
    expect(
      rules.checkPermission('bash', { command: 'BADCMD run', file_path: 'good.txt' })
    ).toBe('deny');
  });

  test('cmd alias is used when command is absent', () => {
    rules.addAlwaysDeny('bash', 'BADCMD');
    expect(rules.checkPermission('bash', { cmd: 'BADCMD via cmd' })).toBe('deny');
  });

  test('file_path is matched when no command field exists', () => {
    rules.addAlwaysDeny('read', 'secret\\.txt');
    expect(rules.checkPermission('read', { file_path: 'secret.txt' })).toBe('deny');
  });

  test('path is used after file_path', () => {
    rules.addAlwaysDeny('write', 'config\\.json');
    expect(rules.checkPermission('write', { path: 'config.json' })).toBe('deny');
  });

  test('unknown param shapes fall back to JSON serialization', () => {
    rules.addAlwaysDeny('custom', 'uniquevalue123');
    expect(rules.checkPermission('custom', { foo: 'uniquevalue123' })).toBe('deny');
  });

  test('null params serialize to empty and only null-pattern rules match', () => {
    rules.addAlwaysDeny('bash', 'rm -rf');
    // Patterned deny cannot match an empty param string.
    expect(rules.checkPermission('bash', null)).toBe('ask');

    rules.clearRules();
    rules.addAlwaysDeny('bash', null);
    expect(rules.checkPermission('bash', null)).toBe('deny');
  });

  test('circular params fail soft to empty serialization without throwing', () => {
    const circular = {};
    circular.self = circular;
    rules.addAlwaysDeny('bash', null);
    // The null-pattern deny matches even the empty serialized string, so the
    // fail-soft serialization fallback still yields a fail-closed decision.
    expect(rules.checkPermission('bash', circular)).toBe('deny');
  });
});

describe('permissions/rules removeRule', () => {
  test('removes an existing tool-wide rule and reports true', () => {
    rules.addAlwaysAllow('bash', null);
    expect(rules.getAllRules()).toHaveLength(1);

    expect(rules.removeRule('bash', null)).toBe(true);
    expect(rules.getAllRules()).toHaveLength(0);
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('ask');
  });

  test('returns false when nothing matches', () => {
    expect(rules.removeRule('bash', null)).toBe(false);
    rules.addAlwaysAllow('bash', 'npm *');
    expect(rules.removeRule('bash', 'yarn *')).toBe(false);
    expect(rules.removeRule('read', null)).toBe(false);
  });

  test('removes only the matching pattern, leaving sibling rules', () => {
    rules.addAlwaysAllow('bash', 'npm *');
    rules.addAlwaysDeny('bash', 'rm -rf');

    expect(rules.removeRule('bash', 'npm *')).toBe(true);
    const remaining = rules.getRulesForTool('bash');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].decision).toBe('deny');
    expect(remaining[0].pattern).toBe('rm -rf');
  });
});

describe('permissions/rules clearRules', () => {
  test('clears every rule by default', () => {
    rules.addAlwaysAllow('bash', null);
    rules.addAlwaysDeny('read', 'secret');
    expect(rules.getAllRules()).toHaveLength(2);

    rules.clearRules();
    expect(rules.getAllRules()).toHaveLength(0);
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('ask');
  });

  test('sessionOnly keeps persistent rules and drops session rules', () => {
    rules.addAlwaysAllow('bash', null, { scope: 'persistent' });
    rules.addAlwaysAllow('read', null, { scope: 'session' });
    expect(rules.getAllRules()).toHaveLength(2);

    rules.clearRules({ sessionOnly: true });
    const remaining = rules.getAllRules();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].toolName).toBe('bash');
    expect(remaining[0].scope).toBe('persistent');
  });
});

describe('permissions/rules persistence and reload', () => {
  test('persistent rules survive a reset/reload; session rules do not', () => {
    rules.addAlwaysAllow('bash', null, { scope: 'persistent' });
    rules.addAlwaysDeny('bash', 'rm -rf', { scope: 'persistent' });
    rules.addAlwaysAllow('read', null, { scope: 'session' });

    // Simulate a process restart: in-memory state dropped, _loaded reset.
    rules.reset();

    expect(rules.checkPermission('bash', { command: 'rm -rf x' })).toBe('deny');
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('allow');
    expect(rules.getRulesForTool('bash')).toHaveLength(2);
    // Session rule was never written to disk.
    expect(rules.getRulesForTool('read')).toHaveLength(0);
  });

  test('persistent rules are written to the rules file', () => {
    rules.addAlwaysAllow('bash', null);
    expect(fs.existsSync(rules.RULES_FILE)).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(rules.RULES_FILE, 'utf-8'));
    expect(onDisk.version).toBe(1);
    expect(Array.isArray(onDisk.rules)).toBe(true);
    expect(onDisk.rules).toHaveLength(1);
    expect(onDisk.rules[0].scope).toBe('persistent');
  });

  test('corrupt rules file fails closed to no rules', () => {
    fs.writeFileSync(rules.RULES_FILE, 'this is not valid json {{{', 'utf-8');
    rules.reset();

    expect(rules.getAllRules()).toEqual([]);
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('ask');
  });

  test('non-array rules data is treated as empty', () => {
    fs.writeFileSync(
      rules.RULES_FILE,
      JSON.stringify({ version: 1, rules: 'not-an-array' }),
      'utf-8'
    );
    rules.reset();

    expect(rules.getAllRules()).toEqual([]);
  });

  test('saving recreates a missing parent directory', () => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    expect(fs.existsSync(tempDir)).toBe(false);

    rules.addAlwaysAllow('bash', null, { scope: 'persistent' });

    expect(fs.existsSync(rules.RULES_FILE)).toBe(true);
    rules.reset();
    expect(rules.checkPermission('bash', { command: 'ls' })).toBe('allow');
  });
});
