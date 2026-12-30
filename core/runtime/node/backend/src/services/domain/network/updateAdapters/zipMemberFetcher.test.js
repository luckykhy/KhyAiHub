'use strict';

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { UPDATE } = require('../../../../constants/serviceDefaults');
const fetcher = require('./zipMemberFetcher');

// The fetcher talks to the network and writes the member cache. Every test here
// drives it through the same opts seams the other adapters use (fetch / fs) and
// serves a self-synthesised zip, so nothing leaves the machine.

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-zip-members-'));
after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
let seq = 0;
function cacheDir() {
  return path.join(TMP, `cache-${++seq}`);
}

const PATHS = {
  bundle: 'runtime/khy/bundle.mjs',
  info: 'BUILD-INFO.json',
  sums: 'SHA256SUMS',
  big: 'core/runtime/node/node.exe',
};

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// Fixture CRC: the module compares against zlib.crc32, so the table has to carry
// real zip CRCs. Local implementation keeps the fixture independent of the
// runtime version the test happens to run on.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buffer) {
  let c = -1;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// Minimal zip writer: local headers, central directory, EOCD. The fetcher only
// consumes the member table, but building a real archive keeps dataOffset /
// compressedSize / crc32 honest instead of hand-waving them.
function buildZip(entries) {
  const parts = [];
  const central = [];
  const members = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    const method = entry.method === 0 ? 0 : 8;
    const stored = method === 8 ? zlib.deflateRawSync(content) : content;
    const crc = crc32(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, stored);

    members.push({
      path: entry.path,
      method,
      localHeaderOffset: offset,
      dataOffset: offset + 30 + name.length,
      compressedSize: stored.length,
      size: content.length,
      crc32: crc,
      sha256: sha256(content),
    });
    offset += 30 + name.length + stored.length;

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(stored.length, 20);
    record.writeUInt32LE(content.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(members[members.length - 1].localHeaderOffset, 42);
    central.push(record, name);
  }
  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return { archive: Buffer.concat([...parts, directory, eocd]), members };
}

function baseFixture(options = {}) {
  const contents = {
    big: options.bigContent || Buffer.alloc(64 * 1024, 0x5a),
    bundle: options.bundleContent || Buffer.from('// khy bundle\n' + 'export const x = 1;\n'.repeat(64)),
    info: options.infoContent || Buffer.from('{"version":"1.4.0"}'),
    sums: options.sumsContent || Buffer.from(`${'a'.repeat(64)}  runtime/khy/bundle.mjs\n`),
  };
  const built = buildZip([
    { path: PATHS.bundle, content: contents.bundle, method: 8 },
    { path: PATHS.info, content: contents.info, method: 8 },
    { path: PATHS.sums, content: contents.sums, method: 0 },
    { path: PATHS.big, content: contents.big, method: 0 },
  ]);
  const members = options.mutateMembers ? options.mutateMembers(built.members) : built.members;
  const table = {
    schemaVersion: 1,
    format: 'khy-zip-members',
    target: { platform: 'win32', arch: 'x64' },
    archive: {
      filename: 'portable-runtime-1.4.0-win-x64.zip',
      size: built.archive.length,
      sha256: sha256(built.archive),
      rootPrefix: 'portable-runtime-1.4.0-win-x64/',
    },
    members,
  };
  const tableGz = zlib.gzipSync(Buffer.from(JSON.stringify(table)));
  const artifact = {
    kind: 'portable-runtime',
    target: { platform: 'win32', arch: 'x64' },
    version: '1.4.0',
    commit: 'c'.repeat(40),
    url: 'https://github.com/o/r/releases/download/v1.4.0/portable-runtime-1.4.0-win-x64.zip',
    size: built.archive.length,
    sha256: sha256(built.archive),
    files: {
      url: 'https://github.com/o/r/releases/download/v1.4.0/manifest-abcdef123456.json',
      size: 4096,
      sha256: sha256(Buffer.from('manifest')),
    },
    members: {
      url: 'https://github.com/o/r/releases/download/v1.4.0/members-abcdef123456.json.gz',
      size: tableGz.length,
      sha256: sha256(tableGz),
    },
  };
  // Only bundle + big match the live tree; info has drifted and sums is new. That
  // keeps the gate ratio tiny so the happy path is about verification, not sizing.
  const liveManifest = {
    schemaVersion: 1,
    kind: 'portable-runtime',
    files: [
      { path: PATHS.big, size: contents.big.length, sha256: sha256(contents.big) },
      { path: PATHS.bundle, size: contents.bundle.length, sha256: sha256(contents.bundle) },
      { path: PATHS.info, size: 1, sha256: sha256(Buffer.from('old info')) },
    ],
  };
  return {
    archive: built.archive,
    members: built.members,
    table,
    tableGz,
    artifact,
    liveManifest,
    contents,
    indexUrl: 'https://github.com/o/r/releases/latest/download/update-index-stable.json',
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

function makeServer(fixture, options = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (options.onCall) {
      const handled = await options.onCall({ url, init, calls, fixture });
      if (handled) return handled;
    }
    if (url === fixture.artifact.members.url) return assetResponse(fixture.tableGz, { url });
    const range = init && init.headers && (init.headers.Range || init.headers.range);
    if (!range) throw new Error(`unexpected request without Range: ${url}`);
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(range));
    if (!match) throw new Error(`bad Range header: ${range}`);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = options.total === undefined ? fixture.archive.length : options.total;
    return assetResponse(fixture.archive.subarray(start, end + 1), {
      status: options.status === undefined ? 206 : options.status,
      url: options.finalUrl || fixture.artifact.url,
      headers: { 'content-range': `bytes ${start}-${end}/${total}` },
    });
  };
  return { fetchImpl, calls };
}

function rangeCalls(calls) {
  return calls.filter(call => call.init && call.init.headers && (call.init.headers.Range || call.init.headers.range));
}

function inputFor(fixture, cache) {
  return {
    artifact: fixture.artifact,
    indexUrl: fixture.indexUrl,
    liveManifest: fixture.liveManifest,
    cacheDir: cache,
  };
}

describe('zipMemberFetcher — 夹具自检', () => {
  test('合成的 zip 的 crc32 与 zlib.crc32 一致（crc 第二道才可信）', () => {
    const fixture = baseFixture();
    if (typeof zlib.crc32 !== 'function') return;
    const contentOf = {
      [PATHS.bundle]: fixture.contents.bundle,
      [PATHS.info]: fixture.contents.info,
      [PATHS.sums]: fixture.contents.sums,
      [PATHS.big]: fixture.contents.big,
    };
    for (const member of fixture.members) {
      assert.equal(member.crc32, zlib.crc32(contentOf[member.path]) >>> 0, member.path);
    }
  });
});

describe('zipMemberFetcher — L2 host 判定', () => {
  test('三名 CDN host 与同源放行，其余拒绝', () => {
    const indexOrigin = 'https://github.com';
    assert.equal(fetcher._finalHostAllowed('https://github.com/o/r/releases/download/v1/a.zip', indexOrigin), true);
    assert.equal(fetcher._finalHostAllowed('https://objects.githubusercontent.com/x', indexOrigin), true);
    assert.equal(fetcher._finalHostAllowed('https://release-assets.githubusercontent.com/x', indexOrigin), true);
    assert.equal(fetcher._finalHostAllowed('https://mirror.example.com/o/r/a.zip', 'https://mirror.example.com'), true);
    assert.equal(fetcher._finalHostAllowed('https://evil.example/a.zip', indexOrigin), false);
    assert.equal(fetcher._finalHostAllowed('http://github.com/a.zip', indexOrigin), false);
    assert.equal(fetcher._finalHostAllowed('', indexOrigin), false);
  });
});

describe('zipMemberFetcher — _buildRanges', () => {
  const member = (offset, size) => ({
    path: `p-${offset}`,
    method: 0,
    dataOffset: offset,
    compressedSize: size,
    size,
    sha256: 'b'.repeat(64),
  });
  test('间隙在阈值内合并，超过则拆开', () => {
    const gap = UPDATE.ZIP_MEMBER_MERGE_GAP_BYTES;
    assert.equal(fetcher._buildRanges([member(0, 10), member(10 + gap, 10)]).length, 1);
    assert.equal(fetcher._buildRanges([member(0, 10), member(11 + gap, 10)]).length, 2);
  });
  test('单请求不超过上限', () => {
    const max = UPDATE.ZIP_MEMBER_MAX_REQUEST_BYTES;
    const ranges = fetcher._buildRanges([member(0, max), member(max, 10)]);
    assert.equal(ranges.length, 2);
    for (const range of ranges) assert.ok(range.end - range.start + 1 <= max);
  });
  test('单个成员大于上限 → 拆成多段请求，覆盖区间仍然连续', () => {
    const max = UPDATE.ZIP_MEMBER_MAX_REQUEST_BYTES;
    const size = max + 1024 * 1024;
    const ranges = fetcher._buildRanges([member(1000, size)]);
    assert.equal(ranges.length, 2);
    for (const range of ranges) {
      assert.ok(range.end - range.start + 1 <= max, `请求 ${range.start}-${range.end} 超过上限`);
      assert.equal(range.members.length, 1);
      assert.equal(range.members[0].compressedSize, size);
    }
    assert.equal(ranges[0].start, 1000);
    assert.equal(ranges[1].start, ranges[0].end + 1);
    assert.equal(ranges.at(-1).end, 1000 + size - 1);
  });
  test('按 dataOffset 排序，乱序输入不影响结果', () => {
    const far = UPDATE.ZIP_MEMBER_MERGE_GAP_BYTES + 100;
    const ranges = fetcher._buildRanges([member(far, 10), member(0, 10)]);
    assert.equal(ranges.length, 2);
    assert.equal(ranges[0].start, 0);
    assert.equal(ranges[1].start, far);
  });
});

describe('zipMemberFetcher — planMembers 下载闸', () => {
  const live = { files: [] };
  const tableOf = (members, archiveSize) => ({
    schemaVersion: 1,
    archive: { size: archiveSize, sha256: 'a'.repeat(64) },
    members,
  });

  test('计划下载比例超阈值 → 回落并给原因', () => {
    const archiveSize = 10000;
    const planned = Math.floor(archiveSize * UPDATE.ZIP_MEMBER_FALLBACK_RATIO) + 1;
    const plan = fetcher.planMembers(
      tableOf([{ path: 'runtime/khy/bundle.mjs', method: 8, dataOffset: 0, compressedSize: planned, size: planned, sha256: 'b'.repeat(64) }], archiveSize),
      live
    );
    assert.equal(plan.ok, false);
    assert.ok(plan.fallbackReason);
    assert.equal(plan.transfer.plannedCompressedBytes, planned);
  });

  test('待下成员数超阈值 → 回落', () => {
    const count = UPDATE.ZIP_MEMBER_FALLBACK_COUNT + 1;
    const members = Array.from({ length: count }, (_, i) => ({
      path: `f/${i}`,
      method: 0,
      dataOffset: i,
      compressedSize: 1,
      size: 1,
      sha256: 'b'.repeat(64),
    }));
    const plan = fetcher.planMembers(tableOf(members, 1024 * 1024 * 1024), live);
    assert.equal(plan.ok, false);
    assert.equal(plan.transfer.changedCount, count);
    assert.match(plan.fallbackReason, /待下成员/);
  });

  test('单个待下成员压缩体积超上限 → 回落', () => {
    const size = UPDATE.ZIP_MEMBER_MAX_SINGLE_BYTES + 1;
    const plan = fetcher.planMembers(
      tableOf([{ path: 'core/runtime/node/node.exe', method: 8, dataOffset: 0, compressedSize: size, size: size, sha256: 'b'.repeat(64) }], size * 10),
      live
    );
    assert.equal(plan.ok, false);
    assert.match(plan.fallbackReason, /node\.exe/);
  });

  test('复用按 path + size + sha256 判定，指标口径正确', () => {
    const members = [
      { path: 'a', method: 0, dataOffset: 0, compressedSize: 10, size: 20, sha256: 'c'.repeat(64) },
      { path: 'b', method: 8, dataOffset: 30, compressedSize: 40, size: 50, sha256: 'd'.repeat(64) },
      { path: 'c', method: 0, dataOffset: 90, compressedSize: 5, size: 6, sha256: 'e'.repeat(64) },
    ];
    const manifest = { files: [
      { path: 'a', size: 20, sha256: 'c'.repeat(64) },
      { path: 'b', size: 50, sha256: 'd'.repeat(64) },
      { path: 'c', size: 6, sha256: 'f'.repeat(64) },
    ] };
    const plan = fetcher.planMembers(tableOf(members, 10000), manifest);
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.reused, ['a', 'b']);
    assert.equal(plan.toFetch.length, 1);
    assert.equal(plan.transfer.reusedBytes, 70);
    assert.equal(plan.transfer.assemblyBytes, 76);
    assert.equal(plan.transfer.plannedCompressedBytes, 5);
    assert.equal(plan.transfer.changedCount, 1);
  });
});

describe('zipMemberFetcher — fetchMembers 回落与校验', () => {
  test('注入 200 → 回落且 fallbackReason 有值', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, { status: 200 });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'zip');
    assert.match(result.fallbackReason, /HTTP 200/);
    assert.equal(result.transfer.fallbackReason, result.fallbackReason);
    assert.equal(rangeCalls(server.calls).length, 1);
  });

  test('注入 206 但成员 sha 不符 → 丢弃该成员并回落', async () => {
    const fixture = baseFixture({
      mutateMembers: members => members.map(member => (
        member.path === PATHS.info ? { ...member, sha256: 'f'.repeat(64) } : member
      )),
    });
    const cache = cacheDir();
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(inputFor(fixture, cache), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'zip');
    assert.match(result.fallbackReason, /sha256 不符/);
    assert.match(result.fallbackReason, /BUILD-INFO\.json/);
    // Nothing from the failed member may reach the cache.
    const cached = fs.existsSync(cache) ? fs.readdirSync(cache) : [];
    assert.equal(cached.includes('f'.repeat(64)), false);
    assert.equal(cached.length, 0);
  });

  test('注入 206 且 sha 正确 → 落缓存且不二次请求', async () => {
    const fixture = baseFixture();
    const cache = cacheDir();
    const server = makeServer(fixture);
    const first = await fetcher.fetchMembers(inputFor(fixture, cache), { fetch: server.fetchImpl });

    assert.equal(first.ok, true);
    assert.equal(first.mode, 'members');
    assert.equal(first.transfer.changedCount, 2);
    assert.equal(first.transfer.reusedBytes, fixture.contents.big.length + fixture.contents.bundle.length);
    assert.equal(first.transfer.assemblyBytes, fixture.members.reduce((sum, member) => sum + member.size, 0));
    // info + sums are adjacent in the archive, so one merged request covers both.
    assert.equal(first.transfer.memberRequests, 1);
    assert.equal(rangeCalls(server.calls).length, 1);
    assert.ok(first.transfer.downloadedBytes > 0);
    assert.ok(first.transfer.freeSpaceBytes > 0);

    const big = first.members.find(member => member.path === PATHS.big);
    assert.equal(big.source, 'live');
    assert.equal(big.livePath, PATHS.big);
    const bundle = first.members.find(member => member.path === PATHS.bundle);
    assert.equal(bundle.source, 'live');

    const info = first.members.find(member => member.path === PATHS.info);
    assert.equal(info.source, 'download');
    assert.equal(fs.readFileSync(info.cachePath, 'utf8'), fixture.contents.info.toString());
    const sums = first.members.find(member => member.path === PATHS.sums);
    assert.equal(fs.readFileSync(sums.cachePath, 'utf8'), fixture.contents.sums.toString());

    const second = await fetcher.fetchMembers(inputFor(fixture, cache), { fetch: server.fetchImpl });
    assert.equal(second.ok, true);
    assert.equal(second.transfer.memberRequests, 0);
    // Only the members table was refetched; no archive byte was requested twice.
    assert.equal(rangeCalls(server.calls).length, 1);
    assert.equal(second.members.find(member => member.path === PATHS.info).source, 'cache');
    assert.equal(second.members.find(member => member.path === PATHS.sums).source, 'cache');
  });

  test('Content-Range 总量不符 → 回落', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, { total: fixture.archive.length + 1 });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /Content-Range/);
  });

  test('members.url 跨源 → 不发请求', async () => {
    const fixture = baseFixture();
    const artifact = { ...fixture.artifact, members: { ...fixture.artifact.members, url: 'https://evil.example/members.json.gz' } };
    const cache = cacheDir();
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(
      { artifact, indexUrl: fixture.indexUrl, liveManifest: fixture.liveManifest, cacheDir: cache },
      { fetch: server.fetchImpl }
    );
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'zip');
    assert.match(result.fallbackReason, /跨源/);
    assert.equal(server.calls.length, 0);
    assert.equal(fs.existsSync(cache), false);
  });

  test('响应最终 host 不在三名 → 回落', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, { finalUrl: 'https://evil.example/o/r/portable.zip' });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /不在允许范围/);
    assert.match(result.fallbackReason, /evil\.example/);
  });

  test('磁盘不足 → 中止并报需要/可用，不算回落', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture);
    const fsImpl = Object.assign({}, fs, { statfsSync: () => ({ bavail: 1, bsize: 4096 }) });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl, fs: fsImpl });
    assert.equal(result.ok, false);
    assert.match(result.error, /磁盘不足：需要 .+，可用 .+/);
    assert.equal(result.fallbackReason, undefined);
    assert.equal(rangeCalls(server.calls).length, 0);
  });

  test('_checkFreeSpace：量不到 ≠ 够用，measured=false 才是如实读数', () => {
    const required = 2 * 1000 + UPDATE.ZIP_MEMBER_MIN_FREE_BYTES;
    assert.deepEqual(fetcher._checkFreeSpace(1000, null), { ok: true, measured: false, requiredBytes: required, freeBytes: null });
    assert.deepEqual(fetcher._checkFreeSpace(1000, NaN), { ok: true, measured: false, requiredBytes: required, freeBytes: null });
    assert.deepEqual(fetcher._checkFreeSpace(1000, required - 1), { ok: false, measured: true, requiredBytes: required, freeBytes: required - 1 });
    assert.deepEqual(fetcher._checkFreeSpace(1000, required), { ok: true, measured: true, requiredBytes: required, freeBytes: required });
  });

  test('磁盘余量测不到（statfs 缺失 / 抛错 / 非有限值）→ 继续下载但把警告写进 transfer', async () => {
    const probes = [
      ['缺失', Object.assign({}, fs, { statfsSync: undefined })],
      ['EPERM', Object.assign({}, fs, { statfsSync: () => { const error = new Error('denied'); error.code = 'EPERM'; throw error; } })],
      ['NaN', Object.assign({}, fs, { statfsSync: () => ({ bavail: NaN, bsize: 4096 }) })],
    ];
    for (const [label, fsImpl] of probes) {
      const fixture = baseFixture();
      const server = makeServer(fixture);
      const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl, fs: fsImpl });
      // 不中止（否则量不到磁盘的平台整条更新都不可用），但不能静默：freeSpaceBytes
      // 与 spaceWarning 一起进 transfer，再由 state.json / `khy update status` 露出。
      assert.equal(result.ok, true, `${label}: ${result.error || result.fallbackReason}`);
      assert.equal(result.transfer.freeSpaceBytes, null, label);
      assert.match(result.transfer.spaceWarning, /磁盘余量未能测量/, label);
      assert.ok(rangeCalls(server.calls).length > 0, label);
    }
  });

  test('同内容换路径可复用：新路径命中 live 已有 sha，不再请求', async () => {
    const renamePath = 'runtime/khy/bundle-renamed.mjs';
    const fixture = baseFixture({
      mutateMembers: members => {
        const bundle = members.find(member => member.path === PATHS.bundle);
        return [...members, { ...bundle, path: renamePath }];
      },
    });
    const cache = cacheDir();
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(inputFor(fixture, cache), { fetch: server.fetchImpl });
    assert.equal(result.ok, true);
    const renamed = result.members.find(member => member.path === renamePath);
    assert.equal(renamed.source, 'live');
    assert.equal(renamed.livePath, PATHS.bundle);
    assert.equal(renamed.cachePath, undefined);
    // info + sums still need one request; the renamed member adds none.
    assert.equal(rangeCalls(server.calls).length, 1);
  });

  test('单个待下成员超过单请求上限 → 拆成多次 Range，拼回后仍按 sha 校验并落缓存', async () => {
    const max = UPDATE.ZIP_MEMBER_MAX_REQUEST_BYTES;
    // 20 MiB 复用（live 已同 sha）+ 9 MiB 待下：计划比 0.31 才过得了下载闸，
    // 而 9 MiB 又超过 8 MiB 的单请求上限——这正是「合并管不住单个大成员」的情形。
    const filler = Buffer.alloc(20 * 1024 * 1024, 0x11);
    const oversized = Buffer.alloc(max + 1024 * 1024, 0x22);
    const built = buildZip([
      { path: 'filler.bin', content: filler, method: 0 },
      { path: 'core/runtime/node/big.bin', content: oversized, method: 0 },
    ]);
    const tableGz = zlib.gzipSync(Buffer.from(JSON.stringify({
      schemaVersion: 1,
      format: 'khy-zip-members',
      archive: { size: built.archive.length, sha256: sha256(built.archive) },
      members: built.members,
    })));
    const fixture = {
      archive: built.archive,
      tableGz,
      artifact: {
        kind: 'portable-runtime',
        target: { platform: 'win32', arch: 'x64' },
        version: '1.4.0',
        commit: 'c'.repeat(40),
        url: 'https://github.com/o/r/releases/download/v1.4.0/portable-runtime-1.4.0-win-x64.zip',
        size: built.archive.length,
        sha256: sha256(built.archive),
        members: {
          url: 'https://github.com/o/r/releases/download/v1.4.0/members-abcdef123456.json.gz',
          size: tableGz.length,
          sha256: sha256(tableGz),
        },
      },
      liveManifest: { files: [{ path: 'filler.bin', size: filler.length, sha256: sha256(filler) }] },
      indexUrl: 'https://github.com/o/r/releases/latest/download/update-index-stable.json',
    };
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });

    assert.equal(result.ok, true, result.fallbackReason);
    const calls = rangeCalls(server.calls);
    assert.equal(calls.length, Math.ceil(oversized.length / max));
    for (const call of calls) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(String(call.init.headers.Range));
      assert.ok(Number(match[2]) - Number(match[1]) + 1 <= max, `Range ${call.init.headers.Range} 超过单请求上限`);
    }
    const entry = result.members.find(member => member.path === 'core/runtime/node/big.bin');
    assert.equal(entry.source, 'download');
    assert.equal(entry.path, 'core/runtime/node/big.bin');
    assert.equal(fs.readFileSync(entry.cachePath).length, oversized.length);
    assert.deepEqual(fs.readFileSync(entry.cachePath), oversized);
  });

  test('crc32 不符（第二道校验）→ 回落', async () => {
    if (typeof zlib.crc32 !== 'function') return;
    const fixture = baseFixture({
      mutateMembers: members => members.map(member => (
        member.path === PATHS.info ? { ...member, crc32: (member.crc32 ^ 0xffffffff) >>> 0 } : member
      )),
    });
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /crc32 不符/);
  });

  test('响应读取无进展 → 空闲超时回落（超时由收到字节重置，不是硬 kill）', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, {
      onCall: ({ url, init }) => {
        if (init.headers && init.headers.Range) {
          const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
          const start = Number(match[1]);
          const end = Number(match[2]);
          return {
            ok: true,
            status: 206,
            url: fixture.artifact.url,
            headers: { get: name => (String(name).toLowerCase() === 'content-range' ? `bytes ${start}-${end}/${fixture.archive.length}` : null) },
            body: {
              getReader() {
                return {
                  read() {
                    return new Promise(() => {});
                  },
                  cancel() {
                    return Promise.resolve();
                  },
                };
              },
            },
          };
        }
        return null;
      },
    });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), {
      fetch: server.fetchImpl,
      downloadIdleTimeoutMs: 5,
    });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /空闲超时/);
  });

  test('成员表指向另一只 zip → 回落', async () => {
    const fixture = baseFixture();
    const artifact = { ...fixture.artifact, sha256: 'a'.repeat(64) };
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(
      { artifact, indexUrl: fixture.indexUrl, liveManifest: fixture.liveManifest, cacheDir: cacheDir() },
      { fetch: server.fetchImpl }
    );
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /archive\.sha256 与索引不一致/);
    assert.equal(rangeCalls(server.calls).length, 0);
  });

  test('成员表自身大小与索引登记不符 → 回落', async () => {
    const fixture = baseFixture();
    const artifact = { ...fixture.artifact, members: { ...fixture.artifact.members, size: fixture.tableGz.length + 1 } };
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(
      { artifact, indexUrl: fixture.indexUrl, liveManifest: fixture.liveManifest, cacheDir: cacheDir() },
      { fetch: server.fetchImpl }
    );
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /成员表大小不符：期望 \d+ B，实际 \d+ B/);
    assert.equal(rangeCalls(server.calls).length, 0);
  });

  test('成员表自身 sha256 与索引登记不符 → 回落', async () => {
    const fixture = baseFixture();
    const artifact = { ...fixture.artifact, members: { ...fixture.artifact.members, sha256: 'a'.repeat(64) } };
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(
      { artifact, indexUrl: fixture.indexUrl, liveManifest: fixture.liveManifest, cacheDir: cacheDir() },
      { fetch: server.fetchImpl }
    );
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /成员表 sha256 不符/);
    assert.equal(rangeCalls(server.calls).length, 0);
  });

  test('Content-Range 缺失 → 回落', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, {
      onCall: ({ init }) => {
        if (!init || !init.headers || !init.headers.Range) return null;
        // 206 但不带 Content-Range：无法证明服务端给的就是请求的那段字节。
        return assetResponse(Buffer.alloc(0), { status: 206, url: fixture.artifact.url });
      },
    });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /缺少可解析的 Content-Range/);
  });

  test('Content-Range 起止与请求不符 → 回落', async () => {
    const fixture = baseFixture();
    const server = makeServer(fixture, {
      onCall: ({ init }) => {
        if (!init || !init.headers || !init.headers.Range) return null;
        const match = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
        const start = Number(match[1]);
        const end = Number(match[2]);
        return assetResponse(fixture.archive.subarray(start, end + 1), {
          status: 206,
          url: fixture.artifact.url,
          headers: { 'content-range': `bytes ${start + 1}-${end}/${fixture.archive.length}` },
        });
      },
    });
    const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
    assert.equal(result.ok, false);
    assert.match(result.fallbackReason, /Content-Range \d+-\d+\/\d+ 与请求 \d+-\d+\/\d+ 不符/);
  });

  test('零字节成员不发请求，按空内容校验后落缓存', async () => {
    const empty = Buffer.alloc(0);
    const table = {
      schemaVersion: 1,
      format: 'khy-zip-members',
      archive: { size: 4096, sha256: 'a'.repeat(64) },
      members: [{ path: 'runtime/empty.marker', method: 0, dataOffset: 0, compressedSize: 0, size: 0, sha256: sha256(empty) }],
    };
    const tableGz = zlib.gzipSync(Buffer.from(JSON.stringify(table)));
    const artifact = {
      kind: 'portable-runtime',
      target: { platform: 'win32', arch: 'x64' },
      version: '1.4.0',
      commit: 'c'.repeat(40),
      url: 'https://github.com/o/r/releases/download/v1.4.0/portable.zip',
      size: 4096,
      sha256: 'a'.repeat(64),
      members: {
        url: 'https://github.com/o/r/releases/download/v1.4.0/members-empty.json.gz',
        size: tableGz.length,
        sha256: sha256(tableGz),
      },
    };
    const fixture = { archive: Buffer.alloc(4096), tableGz, artifact };
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(
      { artifact, indexUrl: 'https://github.com/o/r/releases/latest/download/update-index-stable.json', liveManifest: { files: [] }, cacheDir: cacheDir() },
      { fetch: server.fetchImpl }
    );
    assert.equal(result.ok, true, result.fallbackReason);
    assert.equal(rangeCalls(server.calls).length, 0);
    const entry = result.members.find(member => member.path === 'runtime/empty.marker');
    assert.equal(entry.source, 'download');
    assert.equal(fs.readFileSync(entry.cachePath).length, 0);
    assert.equal(path.basename(entry.cachePath), sha256(empty));
  });

  test('损坏的缓存条目被剔除后重新下载', async () => {
    const fixture = baseFixture();
    const cache = cacheDir();
    fs.mkdirSync(cache, { recursive: true });
    const info = fixture.members.find(member => member.path === PATHS.info);
    const stale = path.join(cache, info.sha256);
    fs.writeFileSync(stale, 'corrupted-cache-entry');
    const server = makeServer(fixture);
    const result = await fetcher.fetchMembers(inputFor(fixture, cache), { fetch: server.fetchImpl });
    assert.equal(result.ok, true, result.fallbackReason);
    assert.equal(result.members.find(member => member.path === PATHS.info).source, 'download');
    assert.deepEqual(fs.readFileSync(stale), fixture.contents.info);
  });

  test('成员表 path 非法或重复 → 回落，且不发 Range 请求', async () => {
    for (const [label, mutate, expected] of [
      ['非法', members => [...members, { ...members[0], path: 'runtime\\khy\\bundle.mjs' }], /path 非法/],
      ['重复', members => [...members, { ...members[0] }], /path 重复/],
    ]) {
      const fixture = baseFixture({ mutateMembers: mutate });
      const server = makeServer(fixture);
      const result = await fetcher.fetchMembers(inputFor(fixture, cacheDir()), { fetch: server.fetchImpl });
      assert.equal(result.ok, false, label);
      assert.match(result.fallbackReason, expected, label);
      assert.equal(rangeCalls(server.calls).length, 0, label);
    }
  });
});
