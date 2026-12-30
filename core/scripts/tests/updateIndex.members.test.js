'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createUpdateIndex, validateUpdateIndex } = require('../release/update-index');
const { requireExtensionModule } = require('../lib/ext-run');

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const BASE_URL = 'https://releases.example.test/v1.2.3';

// Minimal zip writer: the member-table generator partly lives outside this change, and
// its fixture must not depend on an external archiver or network.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

function crc32(buffer) {
  let value = -1;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ -1) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const raw = Buffer.from(entry.data);
    const method = entry.method === 0 ? 0 : 8;
    const body = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, body);
    centralParts.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, end]);
}

function prefixedZipBytes(method) {
  const root = 'portable-runtime-1.4.0-win-x64/';
  return buildZip([
    { path: `${root}MANIFEST.json`, method, data: JSON.stringify({ files: [] }) },
    { path: `${root}runtime/khy/bundle.mjs`, method, data: 'export const version = "1.4.0";\n' },
    { path: `${root}BUILD-INFO.json`, method, data: '{}' },
  ]);
}

// Reads the archive back so a broken fixture fails here instead of being blamed on the
// generator that consumes it.
function readZipEntries(buffer) {
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const local = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const body = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.push({ path: name, method, data: method === 8 ? zlib.inflateRawSync(body) : body });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-update-members-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const name = 'portable-runtime-1.2.3-win-x64';
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'BUILD-INFO.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'portable-runtime',
    version: '1.2.3',
    sourceCommit: COMMIT,
    target: { platform: 'win32', arch: 'x64' },
  }));
  const archive = path.join(root, `${name}.zip`);
  fs.writeFileSync(archive, prefixedZipBytes(8));
  return { root, archive };
}

function generate(root) {
  return createUpdateIndex({
    artifactsRoot: root,
    baseUrl: BASE_URL,
    channel: 'stable',
    version: '1.2.3',
    commit: COMMIT,
    publishedAt: '2026-12-01T08:00:00.000Z',
  });
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

test('synthesized zip fixtures round-trip in STORED and DEFLATE form', () => {
  for (const method of [0, 8]) {
    const entries = readZipEntries(prefixedZipBytes(method));
    assert.deepEqual(entries.map(entry => entry.path), [
      'portable-runtime-1.4.0-win-x64/MANIFEST.json',
      'portable-runtime-1.4.0-win-x64/runtime/khy/bundle.mjs',
      'portable-runtime-1.4.0-win-x64/BUILD-INFO.json',
    ]);
    assert.ok(entries.every(entry => entry.method === method));
    assert.equal(entries[1].data.toString('utf8'), 'export const version = "1.4.0";\n');
  }
});

test('index without sidecars keeps the legacy shape and validates', t => {
  const { root } = fixture(t);
  const index = generate(root);
  const entry = index.portable[0];
  assert.deepEqual(Object.keys(entry).sort(),
    ['commit', 'kind', 'sha256', 'size', 'target', 'url', 'version']);
  assert.equal('files' in entry, false);
  assert.equal('members' in entry, false);
  assert.deepEqual(validateUpdateIndex(index, { channel: 'stable', version: '1.2.3', commit: COMMIT }),
    { ok: true, errors: [] });
});

test('sidecars present are written with url, size and digest', t => {
  const { root, archive } = fixture(t);
  const zipSha12 = sha256(fs.readFileSync(archive)).slice(0, 12);
  const manifest = Buffer.from(JSON.stringify({ files: [] }));
  const membersGz = zlib.gzipSync(Buffer.from(JSON.stringify({ members: [] })));
  fs.writeFileSync(path.join(root, `manifest-${zipSha12}.json`), manifest);
  fs.writeFileSync(path.join(root, `members-${zipSha12}.json.gz`), membersGz);

  const index = generate(root);
  const entry = index.portable[0];
  assert.deepEqual(entry.files, {
    url: `${BASE_URL}/manifest-${zipSha12}.json`,
    size: manifest.length,
    sha256: sha256(manifest),
  });
  assert.deepEqual(entry.members, {
    url: `${BASE_URL}/members-${zipSha12}.json.gz`,
    size: membersGz.length,
    sha256: sha256(membersGz),
  });
  assert.deepEqual(validateUpdateIndex(index, { channel: 'stable', version: '1.2.3', commit: COMMIT }),
    { ok: true, errors: [] });
});

test('only the sidecars that exist are written', t => {
  const { root, archive } = fixture(t);
  const zipSha12 = sha256(fs.readFileSync(archive)).slice(0, 12);
  fs.writeFileSync(path.join(root, `members-${zipSha12}.json.gz`), zlib.gzipSync('members'));

  const entry = generate(root).portable[0];
  assert.equal('files' in entry, false);
  assert.match(entry.members.url, new RegExp(`members-${zipSha12}\\.json\\.gz$`));
});

test('members.url over http is rejected', t => {
  const { root } = fixture(t);
  const index = generate(root);
  index.portable[0].members = {
    url: 'http://releases.example.test/v1.2.3/members-aaaaaaaaaaaa.json.gz',
    size: 10,
    sha256: 'a'.repeat(64),
  };
  const result = validateUpdateIndex(index);
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /portable\[0\]\.members\.url must use HTTPS/);
});

test('members.sha256 that is not 64 lowercase hex is rejected', t => {
  const { root } = fixture(t);
  const index = generate(root);
  index.portable[0].members = {
    url: `${BASE_URL}/members-aaaaaaaaaaaa.json.gz`,
    size: 10,
    sha256: 'A'.repeat(64),
  };
  const result = validateUpdateIndex(index);
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /portable\[0\]\.members\.sha256 is missing or invalid/);

  index.portable[0].members.sha256 = 'a'.repeat(63);
  assert.match(validateUpdateIndex(index).errors.join('\n'), /members\.sha256/);
});

const INDEX_URL = `${BASE_URL}/update-index-stable.json`;

test('files.url on another origin than the index is rejected', t => {
  const { root } = fixture(t);
  const index = generate(root);
  index.portable[0].files = {
    url: 'https://cdn.example.test/manifest-aaaaaaaaaaaa.json',
    size: 10,
    sha256: 'b'.repeat(64),
  };
  const result = validateUpdateIndex(index, { indexUrl: INDEX_URL });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /portable\[0\]\.files\.url must share the index origin/);
});

test('L1 的基准是索引 URL，不是同条目 zip 的地址（发布侧与客户端同一把尺子）', t => {
  const { root } = fixture(t);
  const index = generate(root);
  // 资产与 zip 同源（发布 release 所在主机），但索引本身放在另一台主机上。
  // 客户端按索引 URL 判跨源（zipMemberFetcher.declaredOriginError），发布侧必须同判；
  // 否则 --verify 退出 0、上线后客户端回落整包——正是方案 §6.2 L1 要保证的那件事。
  index.portable[0].members = {
    url: `${BASE_URL}/members-aaaaaaaaaaaa.json.gz`,
    size: 10,
    sha256: 'b'.repeat(64),
  };
  const withIndexUrl = validateUpdateIndex(index, { indexUrl: 'https://cdn.example.test/update-index-stable.json' });
  assert.equal(withIndexUrl.ok, false);
  assert.match(withIndexUrl.errors.join('\n'), /portable\[0\]\.members\.url must share the index origin/);

  // 不告诉它索引在哪时只剩 zip 地址当基准：同一份索引会通过，但文案必须说
  // artifact origin —— 不能把「比的是 zip」说成「比的是索引」。
  assert.deepEqual(validateUpdateIndex(index), { ok: true, errors: [] });
  index.portable[0].files = {
    url: 'https://objects.githubusercontent.com/x/manifest-aaaaaaaaaaaa.json',
    size: 10,
    sha256: 'c'.repeat(64),
  };
  assert.match(validateUpdateIndex(index).errors.join('\n'), /portable\[0\]\.files\.url must share the artifact origin/);
});

test('files and members that are present but malformed are rejected as a whole', t => {
  const { root } = fixture(t);
  const index = generate(root);
  index.portable[0].files = 'manifest.json';
  index.portable[0].members = { url: `${BASE_URL}/members-aaaaaaaaaaaa.json.gz`, size: 0, sha256: 'c'.repeat(64) };
  const result = validateUpdateIndex(index);
  assert.equal(result.ok, false);
  const errors = result.errors.join('\n');
  assert.match(errors, /portable\[0\]\.files must be an object/);
  assert.match(errors, /portable\[0\]\.members\.size must be a positive integer/);
});

// The member-table generator lives inside the khy-portable extension
// ([DESIGN-TOOL-002]: deleting the directory uninstalls the capability), so it is
// resolved through lib/ext-run instead of a hard-coded path. Plan §8 M1 requires that a
// zip whose entries carry the top-level directory as prefix never yields members[].path
// that still carries it — the generator either strips the prefix or refuses to publish.
// Per-rule generator coverage (0-layer / multi-layer / method / MANIFEST sync) lives in
// core/scripts/tests/zipMemberTable.test.js; what is pinned here is the contract between the
// generator's output and the index that references it (§3.2 asset naming + §3.3-2 paths).
test('the generator strips the zip top-level prefix and the index points at its output', t => {
  const generator = requireExtensionModule('khy-portable', { file: 'zip-member-table.js' });
  if (!generator) {
    t.skip('拓展 khy-portable 不在磁盘上；放回 core/delivery/extension/scripts/khy-portable/ 即恢复本用例');
    return;
  }
  const { root, archive } = fixture(t);
  const { zipSha12, membersPath, manifestPath, rootPrefix } = generator.generateMemberTable({
    zipPath: archive,
    outDir: root,
  });

  assert.equal(rootPrefix, 'portable-runtime-1.4.0-win-x64/');
  const table = JSON.parse(zlib.gunzipSync(fs.readFileSync(membersPath)).toString('utf8'));
  assert.deepEqual(table.members.map(member => member.path), [
    'MANIFEST.json',
    'runtime/khy/bundle.mjs',
    'BUILD-INFO.json',
  ], 'members[].path 必须是剥掉顶层前缀后的 payload 相对路径（方案 §3.3-2）');
  assert.ok(table.members.every(member => !member.path.startsWith('portable-runtime-')));
  assert.equal(zipSha12, sha256(fs.readFileSync(archive)).slice(0, 12));
  assert.equal(path.basename(membersPath), `members-${zipSha12}.json.gz`);
  assert.equal(path.basename(manifestPath), `manifest-${zipSha12}.json`);

  // 索引吃到的就是这两份生成物：URL / size / sha256 逐字来自磁盘上的字节，
  // 且过 L1 同源校验（§3.2 命名 + §6.2 L1）。
  const index = generate(root);
  const entry = index.portable[0];
  const membersBytes = fs.readFileSync(membersPath);
  const manifestBytes = fs.readFileSync(manifestPath);
  assert.deepEqual(entry.members, {
    url: `${BASE_URL}/members-${zipSha12}.json.gz`,
    size: membersBytes.length,
    sha256: sha256(membersBytes),
  });
  assert.deepEqual(entry.files, {
    url: `${BASE_URL}/manifest-${zipSha12}.json`,
    size: manifestBytes.length,
    sha256: sha256(manifestBytes),
  });
  assert.deepEqual(validateUpdateIndex(index, { channel: 'stable', version: '1.2.3', commit: COMMIT }),
    { ok: true, errors: [] });
});
