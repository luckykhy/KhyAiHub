'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

// portableAdapter pulls in a provider extension, node-stream-zip and the update
// index protocol at load time. Stub all three before requiring it so no real
// download / unzip / provider lookup happens, then restore the cache.
const providerPath = require.resolve('../../extensions/extensions/providerModule');
const indexPath = require.resolve('../../../updateIndexProtocol');
const zipPath = require.resolve('node-stream-zip');

const saved = {
  provider: require.cache[providerPath],
  index: require.cache[indexPath],
  zip: require.cache[zipPath],
};

const providerCtl = {
  normalizeTarget: (p, a) => ({ platform: p, arch: a }),
  verifyArtifactManifest: async () => ({ ok: true, manifest: { version: '9.9.9', source: { commit: 'c' } } }),
  runHealthCheck: async () => ({ ok: true }),
};
const indexCtl = { ok: true, errors: [] };
const zipCtl = { entries: async () => ({}), extracted: [], closed: false, write: null };

require.cache[providerPath] = {
  id: providerPath,
  filename: providerPath,
  loaded: true,
  paths: [],
  exports: {
    requireFromProvider: () => ({
      normalizeTarget: (p, a) => providerCtl.normalizeTarget(p, a),
      verifyArtifactManifest: (r) => providerCtl.verifyArtifactManifest(r),
      runHealthCheck: (o) => providerCtl.runHealthCheck(o),
    }),
  },
};
require.cache[indexPath] = {
  id: indexPath,
  filename: indexPath,
  loaded: true,
  paths: [],
  exports: { validateUpdateIndex: () => ({ ok: indexCtl.ok, errors: indexCtl.errors }) },
};
require.cache[zipPath] = {
  id: zipPath,
  filename: zipPath,
  loaded: true,
  paths: [],
  exports: {
    async: function () {
      return {
        entries: () => zipCtl.entries(),
        extract: (n, t) => {
          zipCtl.extracted.push([n, t]);
          if (zipCtl.write && zipCtl.write[n] !== undefined) {
            fs.mkdirSync(path.dirname(t), { recursive: true });
            fs.writeFileSync(t, zipCtl.write[n]);
          }
          return Promise.resolve();
        },
        close: () => {
          zipCtl.closed = true;
          return Promise.resolve();
        },
      };
    },
  },
};

const pa = require('./portableAdapter');
const { SWAP_SCRIPT_BODY } = require('./windowsSwapScript');

let TMP;
function tmp() {
  if (!TMP) TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-b46-portable-'));
  return TMP;
}
function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function fakeResponse(chunks, meta = {}) {
  const { ok = true, status = 200, readable = true } = meta;
  let i = 0;
  const body = readable
    ? {
        getReader() {
          return {
            read() {
              if (i < chunks.length) return Promise.resolve({ value: chunks[i++], done: false });
              return Promise.resolve({ done: true });
            },
            cancel() {
              return Promise.resolve();
            },
          };
        },
      }
    : {};
  return { ok, status, body };
}

after(() => {
  delete require.cache[require.resolve('./portableAdapter')];
  if (saved.provider) require.cache[providerPath] = saved.provider;
  else delete require.cache[providerPath];
  if (saved.index) require.cache[indexPath] = saved.index;
  else delete require.cache[indexPath];
  if (saved.zip) require.cache[zipPath] = saved.zip;
  else delete require.cache[zipPath];
  if (TMP) {
    try {
      fs.rmSync(TMP, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe('portableAdapter — _rootFor', () => {
  test('cacheDir + portable + 安全化目标', () => {
    assert.equal(pa._rootFor({ target: { version: '1.2.3' } }, { cacheDir: '/c' }), path.join('/c', 'portable', '1.2.3'));
    assert.equal(pa._rootFor({ target: { commit: 'abc' } }, { cacheDir: '/c' }), path.join('/c', 'portable', 'abc'));
    assert.equal(pa._rootFor({}, { cacheDir: '/c' }), path.join('/c', 'portable', 'unknown'));
    assert.equal(pa._rootFor({ target: { version: 'a/b*' } }, { cacheDir: '/c' }), path.join('/c', 'portable', 'a_b_'));
  });
});

describe('portableAdapter — _resolveIndexUrl', () => {
  test('显式 indexUrl 必须 HTTPS', async () => {
    assert.equal(await pa._resolveIndexUrl('stable', { indexUrl: 'https://x/i.json' }), 'https://x/i.json');
    await assert.rejects(() => pa._resolveIndexUrl('stable', { indexUrl: 'http://x/i.json' }), /HTTPS/);
  });
  test('stable/dev 由 env 仓库派生 releases 地址（无字面量硬编码）', async () => {
    const env = { KHY_UPDATE_GITHUB_REPOSITORY: 'me/repo' };
    const s = await pa._resolveIndexUrl('stable', { env });
    assert.match(s, /releases\/latest\/download\/update-index-stable\.json$/);
    const d = await pa._resolveIndexUrl('dev', { env });
    assert.match(d, /releases\/download\/dev-channel\/update-index-dev\.json$/);
    // 无字面量硬编码：地址随 env 变，不含任何写死的第一方仓名。
    assert.ok(s.startsWith('https://github.com/me/repo/releases/'));
  });
  test('未配 env → 用默认分发仓，裸装也能检查更新', async () => {
    // 方案 §2.5 #1：裸装（不设任何 KHY_UPDATE_* env）必须能查到便携更新，
    // 默认仓因此不再为空串。地址仍由 repository 派生，不出现 github.com//releases。
    const repository = require('../../../../constants/serviceDefaults').UPDATE.GITHUB_REPOSITORY;
    assert.notEqual(repository, '');
    const s = await pa._resolveIndexUrl('stable', { env: {} });
    assert.equal(s, `https://github.com/${repository}/releases/latest/download/update-index-stable.json`);
    const d = await pa._resolveIndexUrl('dev', { env: {} });
    assert.equal(d, `https://github.com/${repository}/releases/download/dev-channel/update-index-dev.json`);
  });
  test('env 覆盖仓库地址', async () => {
    const r = await pa._resolveIndexUrl('stable', { env: { KHY_UPDATE_GITHUB_REPOSITORY: 'me/repo' } });
    assert.ok(r.includes('me/repo'));
  });
  test('preview 通道从 releases API 选带 preview 资产的 prerelease', async () => {
    const releases = [
      { prerelease: false, draft: false, assets: [] },
      {
        prerelease: true,
        draft: false,
        assets: [{ name: 'update-index-preview.json', browser_download_url: 'https://gh/preview.json' }],
      },
    ];
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => releases });
    const env = { KHY_UPDATE_GITHUB_REPOSITORY: 'me/repo' };
    const picked = await pa._resolveIndexUrl('preview', { fetch: fetchImpl, env });
    assert.equal(picked, 'https://gh/preview.json');
  });
  test('preview 无可用资产 → 抛', async () => {
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => [] });
    const env = { KHY_UPDATE_GITHUB_REPOSITORY: 'me/repo' };
    await assert.rejects(() => pa._resolveIndexUrl('preview', { fetch: fetchImpl, env }), /unavailable/);
  });
});

describe('portableAdapter — _selectArtifact', () => {
  const index = (platform, arch, extra = {}) => ({
    release: { version: '9.9.9', commit: 'c' },
    portable: [Object.assign({ kind: 'portable-runtime', target: { platform, arch }, version: '9.9.9', commit: 'c', url: 'https://x/a.zip' }, extra)],
  });
  test('唯一匹配返回该产物', () => {
    const t = providerCtl.normalizeTarget(process.platform, process.arch === 'arm64' ? 'arm64' : 'x64');
    const a = pa._selectArtifact(index(t.platform, t.arch), {});
    assert.equal(a.url, 'https://x/a.zip');
  });
  test('零匹配/多匹配 → 抛 no unique', () => {
    assert.throws(() => pa._selectArtifact({ release: {}, portable: [] }, {}), /no unique/);
    const t = providerCtl.normalizeTarget(process.platform, 'x64');
    const dup = { release: {}, portable: [
      { kind: 'portable-runtime', target: { platform: t.platform, arch: t.arch }, version: '1', commit: 'c', url: 'a' },
      { kind: 'portable-runtime', target: { platform: t.platform, arch: t.arch }, version: '1', commit: 'c', url: 'b' },
    ] };
    assert.throws(() => pa._selectArtifact(dup, {}), /no unique/);
  });
  test('产物版本与 release 不符 → 抛', () => {
    const t = providerCtl.normalizeTarget(process.platform, 'x64');
    const bad = index(t.platform, 'x64', { version: '0.0.1' });
    assert.throws(() => pa._selectArtifact(bad, {}), /does not match release/);
  });
});

describe('portableAdapter — _downloadFile', () => {
  test('非 HTTPS / 无 fetch / 无 body → 抛', async () => {
    await assert.rejects(() => pa._downloadFile('http://x/a', path.join(tmp(), 'd'), {}), /HTTPS/);
    await assert.rejects(() => pa._downloadFile('https://x/a', path.join(tmp(), 'd'), {}, { fetch: {} }), /requires fetch/);
    await assert.rejects(() => pa._downloadFile('https://x/a', path.join(tmp(), 'dfile'), {}, { fetch: async () => fakeResponse([], { readable: false }) }), /unreadable/);
  });
  test('成功写入 tmp 并 rename，校验 size+sha256', async () => {
    const chunk = Buffer.from('portable-bytes-xyz');
    const dest = path.join(tmp(), 'dl', 'a.zip');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const res = await pa._downloadFile('https://x/a.zip', dest, { size: chunk.length, sha256: sha(chunk) }, { fetch: async () => fakeResponse([chunk]) });
    assert.equal(res.size, chunk.length);
    assert.equal(res.sha256, sha(chunk));
    assert.equal(fs.existsSync(dest), true);
  });
  test('size/sha 不符 → 抛并清理', async () => {
    const chunk = Buffer.from('abc');
    const dest = path.join(tmp(), 'dl2', 'a.zip');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await assert.rejects(() => pa._downloadFile('https://x/a.zip', dest, { size: 999, sha256: sha(chunk) }, { fetch: async () => fakeResponse([chunk]) }), /size mismatch/);
    await assert.rejects(() => pa._downloadFile('https://x/a.zip', dest, { size: chunk.length, sha256: 'bad' }, { fetch: async () => fakeResponse([chunk]) }), /sha256 mismatch/);
    assert.equal(fs.existsSync(dest), false);
  });
  test('进度事件带 total（方案 §2.5 偏差 4：无分母的进度等于没有进度）', async () => {
    const chunks = [Buffer.from('abcdef'), Buffer.from('ghij')];
    const body = Buffer.concat(chunks);
    const dest = path.join(tmp(), 'dl3', 'a.zip');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const events = [];
    await pa._downloadFile('https://x/a.zip', dest, { size: body.length, sha256: sha(body) }, {
      fetch: async () => fakeResponse(chunks),
      onProgress: event => events.push(event),
    });
    assert.equal(events.length, 2);
    assert.equal(events[0].total, body.length);
    assert.equal(events[1].total, body.length);
    assert.equal(events[1].size, body.length);
  });
});

describe('portableAdapter — _extractZip（路径穿越防护）', () => {
  test('相对 .. 逃逸抛错', async () => {
    zipCtl.entries = async () => ({ '../evil': { name: '../evil' } });
    await assert.rejects(() => pa._extractZip('z.zip', tmp()), /escapes root/);
  });
  test('绝对名抛错', async () => {
    zipCtl.entries = async () => ({ '/abs/x': { name: '/abs/x' } });
    await assert.rejects(() => pa._extractZip('z.zip', tmp()), /escapes root/);
  });
  test('反斜杠归一后含 .. 也抛', async () => {
    zipCtl.entries = async () => ({ 'a\\..\\b': { name: 'a\\..\\b' } });
    await assert.rejects(() => pa._extractZip('z.zip', tmp()), /escapes root/);
  });
  test('合法条目被解出', async () => {
    zipCtl.entries = async () => ({ 'dir/f.txt': { name: 'dir/f.txt' } });
    zipCtl.extracted = [];
    zipCtl.closed = false;
    const dest = path.join(tmp(), 'ex');
    fs.mkdirSync(dest, { recursive: true });
    await pa._extractZip('z.zip', dest);
    assert.equal(zipCtl.extracted.length, 1);
    assert.equal(zipCtl.closed, true);
  });
});

describe('portableAdapter — 延迟交换调度', () => {
  test('_scheduleDeferredRollback 缺路径 → scheduled:false', () => {
    assert.equal(pa._scheduleDeferredRollback({ live: '', backup: '' }).scheduled, false);
    assert.equal(pa._scheduleDeferredRollback({ live: '/a', backup: '' }).scheduled, false);
  });
  test('委托给 opts.scheduleDeferredSwap（若提供）', () => {
    const out = pa._scheduleDeferredRollback({
      live: '/a/live',
      backup: '/a/bak',
    }, { scheduleDeferredSwap: ({ live, incoming, backup, parentPid }) => ({ delegated: true, live, incoming, backup, parentPid }) });
    assert.equal(out.delegated, true);
    assert.equal(out.live, '/a/live');
    // rollback: the existing backup becomes the incoming payload, and a fresh
    // rollback target is minted for the current live dir.
    assert.equal(out.incoming, '/a/bak');
    assert.match(out.backup, /khy-rollback/);
    assert.equal(typeof out.parentPid, 'number');
  });
  test('默认分支：写脚本到 live 同目录并以 argv 数组 spawn（空格/反斜杠路径各占独立参数，不拼接成命令串）', () => {
    const dir = path.join(tmp(), 'a dir with space');
    fs.mkdirSync(dir, { recursive: true });
    const live = path.join(dir, 'my live root');
    const spawnCalls = [];
    const fakeChild = { unref: () => {} };
    const res = pa._scheduleDeferredRollback(
      { live, backup: path.join(dir, 'old backup') },
      { spawn: (file, args) => { spawnCalls.push([file, args]); return fakeChild; } }
    );
    assert.equal(res.scheduled, true);
    assert.equal(spawnCalls[0][0], 'powershell.exe');
    const args = spawnCalls[0][1];
    // Every path must be its OWN argv element, never embedded in a longer
    // concatenated string — this is what keeps spaces/backslashes safe.
    assert.ok(args.includes('-File'));
    assert.ok(args.includes(live), 'live path must appear as a discrete argv token');
    assert.ok(args.includes(res.resultPath));
    const joined = args.filter((a) => typeof a === 'string' && (a.includes('-Live ') || a.includes(' -File ')));
    assert.equal(joined.length, 0);
    // The generated script body is the exact static constant, written under tmp.
    const scriptPath = args[args.indexOf('-File') + 1];
    assert.ok(scriptPath.startsWith(dir));
    assert.equal(fs.readFileSync(scriptPath, 'utf8'), SWAP_SCRIPT_BODY);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('portableAdapter — applyPortable 校验闸', () => {
  test('descriptor 非 portable/版本不符/root 缺失 → 软失败且不动 live', async () => {
    const t = tmp();
    const bad = path.join(t, 'bad.json');
    fs.writeFileSync(bad, JSON.stringify({ schemaVersion: 1, type: 'package', version: '9.9.9', root: t }));
    const r = await pa.applyPortable({ stagedPath: bad, target: { version: '9.9.9' }, source: { root: path.join(t, 'live') } });
    assert.equal(r.success, false);
    assert.match(r.error, /invalid/);

    const noRoot = path.join(t, 'noroot.json');
    fs.writeFileSync(noRoot, JSON.stringify({ schemaVersion: 1, type: 'portable', version: '9.9.9', root: path.join(t, 'missing-dir') }));
    const r2 = await pa.applyPortable({ stagedPath: noRoot, target: { version: '9.9.9' }, source: { root: path.join(t, 'live') } });
    assert.equal(r2.success, false);
  });

  test('copyState 的摘要随 applyPortable 返回（热备回落不能静默）', async () => {
    const t = path.join(tmp(), 'apply-copystate');
    const live = path.join(t, 'live');
    const staged = path.join(t, 'staged');
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, 'MANIFEST.json'), '{}');
    fs.mkdirSync(path.join(live, 'state'), { recursive: true });
    fs.writeFileSync(path.join(live, 'state', 'sessions.db'), 'live-db-bytes');
    fs.writeFileSync(path.join(live, 'keep.txt'), 'x');
    const descriptorPath = path.join(t, 'staged.json');
    fs.writeFileSync(descriptorPath, JSON.stringify({
      schemaVersion: 1,
      type: 'portable',
      version: '9.9.9',
      root: staged,
    }));

    const r = await pa.applyPortable(
      { stagedPath: descriptorPath, target: { version: '9.9.9' }, source: { root: live } },
      { healthCheck: async () => true, hotCopy: () => ({ ok: false, error: 'busy' }) }
    );

    assert.equal(r.success, true, r.error);
    // 摘要必须落在返回体里，才能进 state.json 并由 `khy update status` 露出来。
    assert.equal(r.stateCopy.sessionsDb, 'raw-fallback');
    assert.equal(r.stateCopy.hotCopyError, 'busy');
  });
});

describe('portableAdapter — checkPortable / stagePortable（索引无效路径）', () => {
  test('validateUpdateIndex 不过 → checkPortable indeterminate', async () => {
    indexCtl.ok = false;
    indexCtl.errors = ['bad field'];
    const r = await pa.checkPortable({ channel: 'stable' }, { indexUrl: 'https://x/i.json', fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
    assert.equal(r.indeterminate, true);
    assert.match(r.error, /invalid portable update index/);
    indexCtl.ok = true;
    indexCtl.errors = [];
  });
  test('fetch 抛错 → checkPortable indeterminate', async () => {
    const r = await pa.checkPortable({}, { indexUrl: 'https://x/i.json', fetch: async () => { throw new Error('net down'); } });
    assert.equal(r.indeterminate, true);
  });
  test('有效索引 → available 依 compareVersions', async () => {
    const t = providerCtl.normalizeTarget(process.platform, process.arch === 'arm64' ? 'arm64' : 'x64');
    const idx = { release: { version: '9.9.9', commit: 'c' }, portable: [{ kind: 'portable-runtime', target: { platform: t.platform, arch: t.arch }, version: '9.9.9', commit: 'c', url: 'https://x/a.zip' }] };
    const r = await pa.checkPortable({ version: '1.0.0', channel: 'stable' }, { indexUrl: 'https://x/i.json', fetch: async () => ({ ok: true, status: 200, json: async () => idx }) });
    assert.equal(r.available, true);
    assert.equal(r.targetVersion, '9.9.9');
  });
  test('stagePortable：索引无效 → 软失败', async () => {
    indexCtl.ok = false;
    const r = await pa.stagePortable({}, { index: {} });
    assert.equal(r.success, false);
    assert.match(r.error, /invalid portable update index/);
    indexCtl.ok = true;
  });
});

// ── 成员级增量（方案 [DESIGN-ARCH-232] §5.5 / §7.1）────────────────────────
// Fixtures are synthesised here: no network, no real zip. The fetcher only needs
// dataOffset/compressedSize/sha256 to line up with the bytes served for a Range,
// so a concatenation of stored/deflated member bodies is enough.
function buildMembersFixture(spec) {
  const parts = [];
  const members = [];
  let offset = 0;
  for (const item of spec) {
    const stored = item.method === 8 ? zlib.deflateRawSync(item.content) : item.content;
    members.push({
      path: item.path,
      method: item.method,
      dataOffset: offset,
      compressedSize: stored.length,
      size: item.content.length,
      sha256: sha(item.content),
    });
    parts.push(stored);
    offset += stored.length;
  }
  const archive = Buffer.concat(parts);
  return {
    archive,
    table: { schemaVersion: 1, format: 'khy-zip-members', archive: { size: archive.length, sha256: sha(archive) }, members },
  };
}

function assetResponse(buffer, meta = {}) {
  const status = meta.status === undefined ? 200 : meta.status;
  const headers = {};
  for (const [key, value] of Object.entries(meta.headers || {})) headers[key.toLowerCase()] = value;
  let sent = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    url: meta.url || '',
    headers: { get: name => headers[String(name).toLowerCase()] ?? null },
    body: {
      getReader() {
        return {
          read() {
            if (sent) return Promise.resolve({ done: true });
            sent = true;
            return Promise.resolve({ value: buffer, done: false });
          },
          cancel() {
            return Promise.resolve();
          },
        };
      },
    },
  };
}

function stageFixture() {
  const bundle = Buffer.from('// khy bundle\n' + 'export const x = 1;\n'.repeat(32));
  const node = Buffer.alloc(200 * 1024, 0x5a);
  const info = Buffer.from('{"version":"9.9.9"}');
  const manifest = Buffer.from('{"schemaVersion":1,"files":[]}');
  const built = buildMembersFixture([
    { path: 'runtime/khy/bundle.mjs', content: bundle, method: 8 },
    { path: 'core/runtime/node/node.exe', content: node, method: 0 },
    { path: 'BUILD-INFO.json', content: info, method: 8 },
    { path: 'MANIFEST.json', content: manifest, method: 0 },
  ]);
  const tableGz = zlib.gzipSync(Buffer.from(JSON.stringify(built.table)));
  const artifact = {
    kind: 'portable-runtime',
    target: providerCtl.normalizeTarget(process.platform, 'x64'),
    version: '9.9.9',
    commit: 'c',
    url: 'https://github.com/o/r/releases/download/v9.9.9/portable-runtime-9.9.9-win-x64.zip',
    size: built.archive.length,
    sha256: sha(built.archive),
    members: {
      url: 'https://github.com/o/r/releases/download/v9.9.9/members-abcdef123456.json.gz',
      size: tableGz.length,
      sha256: sha(tableGz),
    },
  };
  const liveManifest = {
    schemaVersion: 1,
    files: [
      { path: 'runtime/khy/bundle.mjs', size: bundle.length, sha256: sha(bundle) },
      { path: 'core/runtime/node/node.exe', size: node.length, sha256: sha(node) },
      // drifted on purpose: this member must be fetched, not reused
      { path: 'BUILD-INFO.json', size: 1, sha256: sha(Buffer.from('stale')) },
    ],
  };
  const contents = {
    'runtime/khy/bundle.mjs': bundle,
    'core/runtime/node/node.exe': node,
    'BUILD-INFO.json': info,
    'MANIFEST.json': manifest,
  };
  return { archive: built.archive, table: built.table, tableGz, artifact, liveManifest, contents };
}

function writeLiveTree(root, fixture) {
  for (const [relative, content] of Object.entries(fixture.contents)) {
    if (relative === 'MANIFEST.json') continue;
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  fs.writeFileSync(path.join(root, 'MANIFEST.json'), JSON.stringify(fixture.liveManifest));
}

function stageServer(fixture, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url === fixture.artifact.members.url) {
      if (options.membersStatus && options.membersStatus !== 200) return assetResponse(Buffer.alloc(0), { status: options.membersStatus });
      return assetResponse(fixture.tableGz, { status: 200, url });
    }
    const range = init.headers && init.headers.Range;
    if (!range) {
      if (options.zipBody) return assetResponse(options.zipBody, { status: 200, url });
      throw new Error(`unexpected request without Range: ${url}`);
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
    const start = Number(match[1]);
    const end = Number(match[2]);
    return assetResponse(fixture.archive.subarray(start, end + 1), {
      status: 206,
      url: fixture.artifact.url,
      headers: { 'content-range': `bytes ${start}-${end}/${fixture.archive.length}` },
    });
  };
  return { calls, fetchImpl };
}

function stageIndex(fixture) {
  return { release: { version: '9.9.9', commit: 'c' }, portable: [fixture.artifact] };
}

function payloadFile(root, relative) {
  return fs.readFileSync(path.join(root, ...relative.split('/')));
}

describe('portableAdapter — stagePortable 成员增量分支', () => {
  test('KHY_UPDATE_ZIP_MEMBERS=1：live 复用 + STORED/DEFLATE 组装进干净 payload', async () => {
    const fixture = stageFixture();
    const liveRoot = path.join(tmp(), 'live-members');
    writeLiveTree(liveRoot, fixture);
    const server = stageServer(fixture);
    const r = await pa.stagePortable({ root: liveRoot }, {
      index: stageIndex(fixture),
      cacheDir: path.join(tmp(), 'stage-members'),
      fetch: server.fetchImpl,
      env: { KHY_UPDATE_ZIP_MEMBERS: '1' },
    });
    assert.equal(r.success, true, r.error);
    const transfer = r.detail.transfer;
    assert.equal(transfer.mode, 'members');
    const reused = fixture.table.members
      .filter(member => member.path === 'runtime/khy/bundle.mjs' || member.path === 'core/runtime/node/node.exe')
      .reduce((sum, member) => sum + member.size, 0);
    const planned = fixture.table.members
      .filter(member => member.path !== 'runtime/khy/bundle.mjs' && member.path !== 'core/runtime/node/node.exe')
      .reduce((sum, member) => sum + member.compressedSize, 0);
    assert.equal(transfer.reusedBytes, reused);
    assert.equal(transfer.plannedCompressedBytes, planned);
    assert.equal(transfer.downloadedBytes, planned);
    assert.ok(transfer.memberRequests >= 1);
    assert.equal(transfer.assemblyBytes, fixture.table.members.reduce((sum, member) => sum + member.size, 0));
    assert.equal(transfer.fallbackReason, null);
    assert.equal(typeof transfer.elapsedMs, 'number');
    // The assembled tree IS the payload root (MANIFEST.json at its top), and every
    // member round-trips — STORED and DEFLATE both.
    assert.equal(fs.existsSync(path.join(r.detail.root, 'MANIFEST.json')), true);
    for (const [relative, content] of Object.entries(fixture.contents)) {
      assert.deepEqual(payloadFile(r.detail.root, relative), content, relative);
    }
    const fullZipRequests = server.calls.filter(call => call.url === fixture.artifact.url && !(call.init.headers && call.init.headers.Range));
    assert.equal(fullZipRequests.length, 0);
  });

  test('开关未设 → 整 zip 路径，transfer.mode=zip 且不报错', async () => {
    const fixture = stageFixture();
    const liveRoot = path.join(tmp(), 'live-zip');
    writeLiveTree(liveRoot, fixture);
    const server = stageServer(fixture, { zipBody: fixture.archive });
    zipCtl.entries = async () => ({ 'portable-runtime-9.9.9-win-x64/MANIFEST.json': { name: 'portable-runtime-9.9.9-win-x64/MANIFEST.json' } });
    zipCtl.write = { 'portable-runtime-9.9.9-win-x64/MANIFEST.json': fixture.contents['MANIFEST.json'] };
    zipCtl.extracted = [];
    const r = await pa.stagePortable({ root: liveRoot }, {
      index: stageIndex(fixture),
      cacheDir: path.join(tmp(), 'stage-zip'),
      fetch: server.fetchImpl,
      env: {},
    });
    zipCtl.write = null;
    zipCtl.entries = async () => ({});
    assert.equal(r.success, true, r.error);
    assert.equal(r.detail.transfer.mode, 'zip');
    assert.equal(r.detail.transfer.fallbackReason, null);
    assert.equal(r.detail.transfer.plannedCompressedBytes, fixture.artifact.size);
    assert.equal(r.detail.transfer.downloadedBytes, fixture.archive.length);
    assert.equal(server.calls.some(call => call.url === fixture.artifact.members.url), false);
  });

  test('成员表请求失败 → 回落整包并写明原因，不抛', async () => {
    const fixture = stageFixture();
    const liveRoot = path.join(tmp(), 'live-fallback');
    writeLiveTree(liveRoot, fixture);
    const server = stageServer(fixture, { membersStatus: 503, zipBody: fixture.archive });
    zipCtl.entries = async () => ({ 'portable-runtime-9.9.9-win-x64/MANIFEST.json': { name: 'portable-runtime-9.9.9-win-x64/MANIFEST.json' } });
    zipCtl.write = { 'portable-runtime-9.9.9-win-x64/MANIFEST.json': fixture.contents['MANIFEST.json'] };
    zipCtl.extracted = [];
    const r = await pa.stagePortable({ root: liveRoot }, {
      index: stageIndex(fixture),
      cacheDir: path.join(tmp(), 'stage-fallback'),
      fetch: server.fetchImpl,
      env: { KHY_UPDATE_ZIP_MEMBERS: 'true' },
    });
    zipCtl.write = null;
    zipCtl.entries = async () => ({});
    assert.equal(r.success, true, r.error);
    assert.equal(r.detail.transfer.mode, 'zip');
    assert.match(r.detail.transfer.fallbackReason, /成员表请求失败/);
  });

  test('成员组装中途失败 → 清掉组装树，整包回落仍成立', async () => {
    const base = stageFixture();
    // 让 MANIFEST.json 排在成员表最前面：组装失败发生在它落盘之后，残留的
    // payload/MANIFEST.json 才会让 locatePayload() 把组装树当成 payload 根。
    // zip 中央目录的顺序不受客户端控制，所以这个顺序是可达的（这次复审报告的那条）。
    const manifestMember = base.table.members.find(member => member.path === 'MANIFEST.json');
    const table = {
      ...base.table,
      members: [manifestMember, ...base.table.members.filter(member => member.path !== 'MANIFEST.json')],
    };
    const tableGz = zlib.gzipSync(Buffer.from(JSON.stringify(table)));
    const fixture = {
      ...base,
      table,
      tableGz,
      artifact: { ...base.artifact, members: { ...base.artifact.members, size: tableGz.length, sha256: sha(tableGz) } },
    };
    const liveRoot = path.join(tmp(), 'live-assembly-fail');
    writeLiveTree(liveRoot, fixture);
    // live 清单声明 node.exe 可复用，但磁盘上已经没了：assembleMembers 必然 ENOENT。
    fs.rmSync(path.join(liveRoot, 'runtime', 'node', 'node.exe'));
    const server = stageServer(fixture, { zipBody: fixture.archive });
    zipCtl.entries = async () => ({ 'portable-runtime-9.9.9-win-x64/MANIFEST.json': { name: 'portable-runtime-9.9.9-win-x64/MANIFEST.json' } });
    zipCtl.write = { 'portable-runtime-9.9.9-win-x64/MANIFEST.json': fixture.contents['MANIFEST.json'] };
    zipCtl.extracted = [];
    const cacheDir = path.join(tmp(), 'stage-assembly-fail');
    const r = await pa.stagePortable({ root: liveRoot }, {
      index: stageIndex(fixture),
      cacheDir,
      fetch: server.fetchImpl,
      env: { KHY_UPDATE_ZIP_MEMBERS: '1' },
    });
    zipCtl.write = null;
    zipCtl.entries = async () => ({});
    assert.equal(r.success, true, r.error);
    assert.equal(r.detail.transfer.mode, 'zip');
    assert.match(r.detail.transfer.fallbackReason, /成员组装失败/);

    const extractDir = path.join(cacheDir, 'portable', '9.9.9', 'payload');
    // 组装失败必须立刻清树；留着它，整包解到同目录后 locatePayload 会认错根。
    assert.equal(fs.existsSync(path.join(extractDir, 'MANIFEST.json')), false);
    assert.notEqual(path.resolve(r.detail.root), path.resolve(extractDir));
  });
});
