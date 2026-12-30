'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { FileSystemRepository } = require('../storage/FileSystemRepository');

const { applyCliArgs, createDataPaths, readConfig } = require('./dataPaths');

function fixture(t) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-datapaths-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const ext = path.join(tempRoot, 'external');
  const env = {
    APP_ENV: 'dev',
    APP_DATA_DIR: path.join(ext, 'data'),
    APP_CONFIG_DIR: path.join(ext, 'config'),
    APP_STRICT_DATA_HOME: '1',
  };
  return { tempRoot, ext, env, sourceRoot: path.join(tempRoot, 'repo') };
}

function codeOf(fn) {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return undefined;
}

test('missing APP_DATA_DIR / APP_CONFIG_DIR fails fast with code and hint', (t) => {
  const { env } = fixture(t);
  delete env.APP_DATA_DIR;
  assert.throws(
    () => readConfig([], env),
    (e) =>
      e.code === 'DATA_DIR_NOT_INJECTED' &&
      /APP_DATA_DIR/.test(e.message) &&
      /\.env\.example/.test(e.message)
  );
  env.APP_DATA_DIR = path.join(env.APP_CONFIG_DIR, '..', 'data');
  delete env.APP_CONFIG_DIR;
  assert.throws(
    () => readConfig([], env),
    (e) => e.code === 'DATA_DIR_NOT_INJECTED' && /APP_CONFIG_DIR/.test(e.message)
  );
});

test('CLI flags write back into env and win over existing values', (t) => {
  const { tempRoot, env } = fixture(t);
  const flagData = path.join(tempRoot, 'flag-data');
  readConfig(['--data-dir', flagData, '--config-dir', path.join(tempRoot, 'flag-config')], env);
  assert.equal(env.APP_DATA_DIR, flagData);
  assert.equal(env.APP_CONFIG_DIR, path.join(tempRoot, 'flag-config'));
});

test('data or config root inside source fails with DATA_DIR_INSIDE_SOURCE', (t) => {
  const { env, sourceRoot } = fixture(t);
  const inRepo = {
    ...env,
    APP_DATA_DIR: path.join(sourceRoot, 'in-repo-data'),
    APP_CONFIG_DIR: path.join(sourceRoot, 'in-repo-config'),
  };
  assert.equal(
    codeOf(() => createDataPaths(readConfig([], inRepo), { sourceRoot })),
    'DATA_DIR_INSIDE_SOURCE'
  );
  assert.equal(
    codeOf(() =>
      createDataPaths(
        readConfig([], {
          ...env,
          APP_LOG_DIR: path.join(sourceRoot, 'repo-logs'),
        }),
        { sourceRoot }
      )
    ),
    'DATA_DIR_INSIDE_SOURCE'
  );
});

test('path traversal and absolute legacyRoots are rejected', (t) => {
  const { env, sourceRoot } = fixture(t);
  const paths = createDataPaths(readConfig([], env), { sourceRoot });
  assert.equal(
    codeOf(() => paths.resolve('logs', '..', '..', 'escape')),
    'PATH_TRAVERSAL'
  );
  assert.equal(
    codeOf(() => paths.resolve('logs', '..\\..\\escape')),
    'PATH_TRAVERSAL'
  );
  assert.equal(
    codeOf(() =>
      readConfig([], {
        ...env,
        APP_LEGACY_DATA_ROOTS: JSON.stringify({ bad: '../outside' }),
      })
    ),
    'LEGACY_ROOTS_INVALID'
  );
  assert.equal(
    codeOf(() =>
      readConfig([], {
        ...env,
        APP_LEGACY_DATA_ROOTS: JSON.stringify({ bad: path.join(sourceRoot, 'abs') }),
      })
    ),
    'LEGACY_ROOTS_INVALID'
  );
  assert.equal(
    codeOf(() =>
      readConfig([], {
        ...env,
        APP_LEGACY_DATA_ROOTS: path.join(sourceRoot, 'legacy-map.json'),
      })
    ),
    'LEGACY_ROOTS_INVALID'
  );
});

test('logDir / tmpDir take precedence over archiveDir / transientDir', (t) => {
  const { ext, env, sourceRoot } = fixture(t);
  const logRoot = path.join(ext, 'log-root');
  const tmpRoot = path.join(ext, 'tmp-root');
  const archiveRoot = path.join(ext, 'archive-root');
  const transientRoot = path.join(ext, 'transient-root');
  const paths = createDataPaths(
    readConfig([], {
      ...env,
      APP_LOG_DIR: logRoot,
      APP_TMP_DIR: tmpRoot,
      APP_ARCHIVE_DIR: archiveRoot,
      APP_TRANSIENT_DIR: transientRoot,
    }),
    { sourceRoot }
  );
  assert.equal(paths.resolve('logs'), path.resolve(logRoot));
  assert.equal(paths.resolve('logs', 'a.log'), path.join(logRoot, 'a.log'));
  assert.equal(paths.resolve('tmp'), path.resolve(tmpRoot));
  assert.equal(paths.resolve('audit-trajectory'), path.join(archiveRoot, 'audit-trajectory'));
  assert.equal(paths.resolve('diag'), path.join(transientRoot, 'diag'));
});

test('external roots are complete roots and never get APP_ENV appended', (t) => {
  const { ext, env, sourceRoot } = fixture(t);
  const archiveRoot = path.join(ext, 'archive-root');
  const transientRoot = path.join(ext, 'transient-root');
  const paths = createDataPaths(
    readConfig([], {
      ...env,
      APP_ARCHIVE_DIR: archiveRoot,
      APP_TRANSIENT_DIR: transientRoot,
    }),
    { sourceRoot }
  );
  assert.equal(paths.resolve('logs'), path.join(archiveRoot, 'logs'));
  assert.equal(paths.resolve('diag'), path.join(transientRoot, 'diag'));
  assert.equal(paths.resolve('logs').includes(`${path.sep}dev${path.sep}`), false);
});

test('config and secrets dirs enforce 0700 on POSIX and writable probe succeeds', (t) => {
  const { ext, env, sourceRoot } = fixture(t);
  const secretsDir = path.join(ext, 'secrets');
  const paths = createDataPaths(readConfig([], { ...env, APP_SECRETS_DIR: secretsDir }), {
    sourceRoot,
  });
  const info = paths.init();
  assert.equal(info.secretsDir, path.resolve(secretsDir));
  assert.equal(fs.existsSync(path.join(info.configDir, '.khy-write-probe-' + process.pid)), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(info.configDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(info.secretsDir).mode & 0o777, 0o700);
  }
});

test('createDataPaths does not create any directory until init()', (t) => {
  const { env, sourceRoot } = fixture(t);
  const paths = createDataPaths(readConfig([], env), { sourceRoot });
  assert.equal(fs.existsSync(paths.root), false);
  assert.equal(fs.existsSync(paths.configDir), false);
  paths.init();
  assert.equal(fs.statSync(paths.root).isDirectory(), true);
  assert.equal(fs.statSync(paths.configDir).isDirectory(), true);
  assert.equal(fs.existsSync(paths.resolve('T0-authoritative/state')), true);
});

test('FileSystemRepository round-trips JSON and buffers atomically', (t) => {
  const { env, sourceRoot } = fixture(t);
  const paths = createDataPaths(readConfig([], env), { sourceRoot });
  paths.init();
  const repo = new FileSystemRepository(paths);
  repo.writeJsonAtomic('cache', { ok: true }, 'sample.json');
  assert.deepEqual(repo.readJson('cache', 'sample.json'), { ok: true });
  repo.writeBufferAtomic('uploads', Buffer.from('hello'), 'a.txt');
  assert.equal(repo.readBuffer('uploads', 'a.txt').toString(), 'hello');
  assert.deepEqual(repo.list('uploads'), ['a.txt']);
  assert.equal(repo.exists('uploads', 'a.txt'), true);
  repo.remove('uploads', 'a.txt');
  assert.equal(repo.exists('uploads', 'a.txt'), false);
});

test('secretsDir defaults to <APP_CONFIG_DIR>/<APP_ENV>/secrets', (t) => {
  const { env, sourceRoot } = fixture(t);
  const paths = createDataPaths(readConfig([], env), { sourceRoot });
  assert.equal(paths.secretsDir, path.join(paths.configDir, 'secrets'));
});

test('applyCliArgs injects env without triggering fail-fast validation', (t) => {
  const env = { APP_ENV: 'prod' };
  const argv = ['--data-dir', '/external/data', '--config-dir', '/external/config'];
  assert.equal(applyCliArgs(argv, env), env);
  assert.equal(env.APP_DATA_DIR, '/external/data');
  assert.equal(env.APP_CONFIG_DIR, '/external/config');
});
