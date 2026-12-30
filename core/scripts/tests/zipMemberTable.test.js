'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { requireExtensionModule } = require('../lib/ext-run');

const _ext = requireExtensionModule('khy-portable', { file: 'zip-member-table.js' });
if (!_ext) {
  test('拓展 khy-portable 未安装，本文件的被测对象随它一起消失', (ctx) =>
    ctx.skip('core/delivery/extension/scripts/khy-portable/ 不在磁盘上；放回该目录即恢复，无需注册步骤'));
  return;
}
const { generateMemberTable } = _ext;

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const crc32 = buffer => zlib.crc32(buffer) >>> 0;

/**
 * 手写一个最小 zip（本地头 + 中央目录 + EOCD）。不写数据描述符：
 * 本用例要验的正是「dataOffset 由本地头现算」，而 extra 只放在本地头里，
 * 中央目录的 extra 故意留空，这样任何拿中央目录凑偏移的实现都会算错。
 */
function buildZip(specs) {
  const records = [];
  const offsets = [];
  const locals = [];
  const centrals = [];
  let position = 0;

  for (const spec of specs) {
    const raw = Buffer.isBuffer(spec.data) ? spec.data : Buffer.from(spec.data, 'utf8');
    const method = spec.method === undefined ? 8 : spec.method;
    const compressed = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const localExtra = spec.localExtra || Buffer.alloc(0);
    const name = Buffer.from(spec.name, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    const localRecord = Buffer.concat([local, name, localExtra, compressed]);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc32(raw), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(position, 42);
    centrals.push(Buffer.concat([central, name]));

    offsets.push({
      name: spec.name,
      localHeaderOffset: position,
      dataOffset: position + 30 + name.length + localExtra.length,
    });
    locals.push(localRecord);
    records.push(localRecord);
    position += localRecord.length;
  }

  const directory = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(specs.length, 8);
  eocd.writeUInt16LE(specs.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(position, 16);
  eocd.writeUInt16LE(0, 20);
  return { buffer: Buffer.concat([...records, directory, eocd]), offsets };
}

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy zip members-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeZip(t, buffer, name = 'portable-runtime-1.4.0-win-x64.zip') {
  const root = tempDir(t);
  const zipPath = path.join(root, name);
  fs.writeFileSync(zipPath, buffer);
  return { root, zipPath };
}

const PREFIX = 'portable-runtime-1.4.0-win-x64/';

function manifestFor(files) {
  return `${JSON.stringify({
    schemaVersion: 1,
    kind: 'portable-runtime',
    target: { platform: 'win32', arch: 'x64' },
    files: files.map(file => ({ path: file.path, size: file.size, sha256: file.sha256 })),
  }, null, 2)}\n`;
}

test('stored and deflated members are listed with stripped paths, real data offsets, and hashes', t => {
  const bundle = Buffer.from('console.log("khy runtime bundle");\n'.repeat(3), 'utf8');
  const buildInfo = Buffer.from('{"kind":"portable-runtime"}\n', 'utf8');
  const sums = Buffer.from(`${sha256(buildInfo)}  BUILD-INFO.json\n`, 'utf8');
  const manifest = Buffer.from(manifestFor([
    { path: 'runtime/khy/bundle.mjs', size: bundle.length, sha256: sha256(bundle) },
    { path: 'BUILD-INFO.json', size: buildInfo.length, sha256: sha256(buildInfo) },
  ]), 'utf8');
  const { buffer, offsets } = buildZip([
    { name: `${PREFIX}`, data: '', method: 0 },
    { name: `${PREFIX}runtime/khy/bundle.mjs`, data: bundle, method: 8 },
    { name: `${PREFIX}BUILD-INFO.json`, data: buildInfo, method: 0 },
    // 本地头带 4 字节 extra、中央目录不带：dataOffset 只能从本地头算。
    { name: `${PREFIX}MANIFEST.json`, data: manifest, method: 8, localExtra: Buffer.from([0x55, 0x54, 0x01, 0x00]) },
    { name: `${PREFIX}SHA256SUMS`, data: sums, method: 0 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  const result = generateMemberTable({ zipPath, platform: 'win32', arch: 'x64', outDir: root });
  const table = JSON.parse(zlib.gunzipSync(fs.readFileSync(result.membersPath)).toString('utf8'));

  assert.equal(table.schemaVersion, 1);
  assert.equal(table.format, 'khy-zip-members');
  assert.deepEqual(table.target, { platform: 'win32', arch: 'x64' });
  assert.deepEqual(table.archive, {
    filename: 'portable-runtime-1.4.0-win-x64.zip',
    size: buffer.length,
    sha256: sha256(buffer),
    rootPrefix: PREFIX,
  });

  const expected = offsets.filter(offset => offset.name !== PREFIX);
  assert.deepEqual(table.members.map(member => member.path), [
    'runtime/khy/bundle.mjs',
    'BUILD-INFO.json',
    'MANIFEST.json',
    'SHA256SUMS',
  ]);
  assert.deepEqual(table.members.map(member => member.method), [8, 0, 8, 0]);
  for (const [index, member] of table.members.entries()) {
    assert.equal(member.localHeaderOffset, expected[index].localHeaderOffset);
    assert.equal(member.dataOffset, expected[index].dataOffset);
  }
  assert.equal(table.members[0].size, bundle.length);
  assert.equal(table.members[0].sha256, sha256(bundle));
  assert.equal(table.members[0].crc32, crc32(bundle));
  assert.equal(table.members[2].sha256, sha256(manifest));
  assert.ok(table.members.every(member => member.compressedSize > 0));

  // 两个发布资产：成员表 gz 与 MANIFEST 原件（改名不重编码）。
  assert.match(path.basename(result.membersPath), /^members-[a-f0-9]{12}\.json\.gz$/);
  assert.match(path.basename(result.manifestPath), /^manifest-[a-f0-9]{12}\.json$/);
  assert.equal(path.basename(result.membersPath).slice(8, 20), sha256(buffer).slice(0, 12));
  assert.deepEqual(fs.readFileSync(result.manifestPath), manifest);
  assert.equal(result.rootPrefix, PREFIX);
  assert.equal(result.memberCount, 4);
  assert.equal(result.assemblyBytes, bundle.length + buildInfo.length + manifest.length + sums.length);
});

test('a member whose sha256 disagrees with MANIFEST.json is refused and nothing is written', t => {
  const payload = Buffer.from('payload that the manifest lies about\n', 'utf8');
  const manifest = Buffer.from(manifestFor([
    { path: 'runtime/khy/bundle.mjs', size: payload.length, sha256: sha256(Buffer.from('other bytes')) },
  ]), 'utf8');
  const { buffer } = buildZip([
    { name: `${PREFIX}runtime/khy/bundle.mjs`, data: payload, method: 8 },
    { name: `${PREFIX}MANIFEST.json`, data: manifest, method: 8 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, platform: 'win32', arch: 'x64', outDir: root }),
    /成员表与 MANIFEST\.json 不同步[\s\S]*runtime\/khy\/bundle\.mjs/,
  );
  assert.deepEqual(fs.readdirSync(root).sort(), ['portable-runtime-1.4.0-win-x64.zip']);
});

test('a manifest file missing from the zip is refused', t => {
  const present = Buffer.from('present\n', 'utf8');
  const manifest = Buffer.from(manifestFor([
    { path: 'present.txt', size: present.length, sha256: sha256(present) },
    { path: 'absent.txt', size: 4, sha256: sha256(Buffer.from('none')) },
  ]), 'utf8');
  const { buffer } = buildZip([
    { name: `${PREFIX}present.txt`, data: present, method: 0 },
    { name: `${PREFIX}MANIFEST.json`, data: manifest, method: 8 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, outDir: root }),
    /zip 内缺少 absent\.txt/,
  );
});

test('a zip with no top-level directory is refused', t => {
  const manifest = Buffer.from(manifestFor([]), 'utf8');
  const { buffer } = buildZip([
    { name: 'MANIFEST.json', data: manifest, method: 8 },
    { name: 'BUILD-INFO.json', data: '{}', method: 0 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, outDir: root }),
    /0 层前缀/,
  );
});

test('a zip whose payload sits several directories deep is refused', t => {
  const manifest = Buffer.from(manifestFor([]), 'utf8');
  const { buffer } = buildZip([
    { name: 'portable-x/nested/MANIFEST.json', data: manifest, method: 8 },
    { name: 'portable-x/nested/runtime.txt', data: 'x', method: 0 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, outDir: root }),
    /没有 MANIFEST\.json/,
  );
});

test('a zip with two top-level directories is refused', t => {
  const manifest = Buffer.from(manifestFor([]), 'utf8');
  const { buffer } = buildZip([
    { name: 'portable-a/MANIFEST.json', data: manifest, method: 8 },
    { name: 'portable-b/file.txt', data: 'x', method: 0 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, outDir: root }),
    /顶层目录必须唯一/,
  );
});

test('an unsupported compression method is refused', t => {
  const manifest = Buffer.from(manifestFor([]), 'utf8');
  const { buffer } = buildZip([
    { name: `${PREFIX}MANIFEST.json`, data: manifest, method: 8 },
    { name: `${PREFIX}legacy.bin`, data: 'bzip2-ish', method: 12 },
  ]);
  const { root, zipPath } = writeZip(t, buffer);

  assert.throws(
    () => generateMemberTable({ zipPath, outDir: root }),
    /压缩方法 12 不受支持/,
  );
});
