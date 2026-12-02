#!/usr/bin/env node
'use strict';

/**
 * 成员表生成器（[DESIGN-ARCH-232] §3.3）。
 *
 * 输入必须是最终上传的那只 zip：客户端按 members[].dataOffset 发 Range，
 * 而这个偏移只能从本地头现算——中央目录里那个偏移指向本地头，不是数据。
 * 自己解析而不是引 zip 库：成员偏移这类字段不在本拓展的依赖面上，
 * 而 EOCD + 中央目录只有几十行（PROCESS-013 零新依赖）。
 *
 * 成员表是 MANIFEST.files[] 的派生，不是第二真源：同 path 的 sha256 对不上
 * 就拒绝产出。宁可这一版只发整包，也不能发出与产物不同步的表。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { normalizeTarget } = require('./artifact-manifest');

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const SUPPORTED_METHODS = new Set([0, 8]);
const SCHEMA_VERSION = 1;
const FORMAT = 'khy-zip-members';
const MANIFEST_NAME = 'MANIFEST.json';
const HASH_CHUNK_BYTES = 1024 * 1024;

function readExact(fd, offset, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const got = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (got <= 0) throw new Error(`zip 读取越界（offset=${offset} length=${length}）`);
    read += got;
  }
  return buffer;
}

function sha256FileHandle(fd, size) {
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(size, 1)));
  let position = 0;
  while (position < size) {
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
    if (read <= 0) throw new Error(`zip 读取提前结束（offset=${position}）`);
    hash.update(chunk.subarray(0, read));
    position += read;
  }
  return hash.digest('hex');
}

function readCentralDirectoryRecord(fd, fileSize) {
  const tailSize = Math.min(fileSize, EOCD_MIN_BYTES + MAX_COMMENT_BYTES);
  const tail = readExact(fd, fileSize - tailSize, tailSize);
  for (let cursor = tail.length - EOCD_MIN_BYTES; cursor >= 0; cursor -= 1) {
    if (tail.readUInt32LE(cursor) !== EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(cursor + 20);
    if (cursor + EOCD_MIN_BYTES + commentLength !== tail.length) continue;
    return tail.subarray(cursor);
  }
  throw new Error('不是有效的 zip：未找到中央目录结尾记录（EOCD）');
}

function parseCentralDirectory(fd, fileSize) {
  const eocd = readCentralDirectoryRecord(fd, fileSize);
  if (eocd.readUInt16LE(4) !== 0 || eocd.readUInt16LE(6) !== 0) {
    throw new Error('分卷 zip 不受支持');
  }
  const entryCount = eocd.readUInt16LE(10);
  const directorySize = eocd.readUInt32LE(12);
  const directoryOffset = eocd.readUInt32LE(16);
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    // zip64 的偏移字段是 8 字节，这里按 4 字节读会静默取到半截数值。
    throw new Error('zip64 不受支持：该版本只能整包发布');
  }
  const directory = readExact(fd, directoryOffset, directorySize);
  const entries = [];
  let records = 0;
  let cursor = 0;
  while (cursor < directory.length) {
    if (directory.length - cursor < CENTRAL_HEADER_BYTES || directory.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new Error(`中央目录第 ${entries.length + 1} 条记录损坏`);
    }
    const flags = directory.readUInt16LE(cursor + 8);
    const method = directory.readUInt16LE(cursor + 10);
    const crc32 = directory.readUInt32LE(cursor + 16);
    const compressedSize = directory.readUInt32LE(cursor + 20);
    const size = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    const localHeaderOffset = directory.readUInt32LE(cursor + 42);
    const recordLength = CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength;
    if (directory.length - cursor < recordLength) throw new Error(`中央目录第 ${entries.length + 1} 条记录被截断`);
    // Windows PowerShell 5.1 的 Compress-Archive 有可能写反斜杠；规范化后
    // path 才与 MANIFEST.files[] 同一坐标系（§3.3-2）。
    const name = directory.subarray(cursor + CENTRAL_HEADER_BYTES, cursor + CENTRAL_HEADER_BYTES + nameLength)
      .toString('utf8')
      .replace(/\\/g, '/');
    cursor += recordLength;
    records += 1;
    if (name.endsWith('/')) continue;
    if (flags & 0x1) throw new Error(`成员 ${name} 已加密，不受支持`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error(`成员 ${name} 使用 zip64 字段，不受支持`);
    }
    if (!SUPPORTED_METHODS.has(method)) {
      throw new Error(`成员 ${name} 的压缩方法 ${method} 不受支持（只认 0 stored / 8 deflate）`);
    }
    entries.push({ name, flags, method, crc32, compressedSize, size, localHeaderOffset });
  }
  if (records !== entryCount) {
    throw new Error(`中央目录声明 ${entryCount} 条记录，实际解析到 ${records} 条`);
  }
  return entries;
}

function memberDataOffset(fd, entry) {
  const header = readExact(fd, entry.localHeaderOffset, LOCAL_HEADER_BYTES);
  if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new Error(`成员 ${entry.name} 的本地头签名不对`);
  }
  // 两个长度只在本地头里可信：中央目录的 extra 与本地头可以不同。
  return entry.localHeaderOffset + LOCAL_HEADER_BYTES + header.readUInt16LE(26) + header.readUInt16LE(28);
}

function memberContent(fd, entry, dataOffset) {
  const compressed = readExact(fd, dataOffset, entry.compressedSize);
  let content;
  try {
    content = entry.method === 8 ? zlib.inflateRawSync(compressed) : compressed;
  } catch (error) {
    throw new Error(`成员 ${entry.name} 解压失败（method 8）：${error.message}`);
  }
  if (content.length !== entry.size) {
    throw new Error(`成员 ${entry.name} 解压后 ${content.length} 字节，与中央目录 ${entry.size} 不一致`);
  }
  if (typeof zlib.crc32 === 'function' && (zlib.crc32(content) >>> 0) !== entry.crc32) {
    throw new Error(`成员 ${entry.name} 的 crc32 与中央目录不一致`);
  }
  return content;
}

function resolveRootPrefix(names) {
  const roots = new Set();
  for (const name of names) {
    const slash = name.indexOf('/');
    if (slash === -1) {
      throw new Error(`zip 成员 ${name} 不在任何顶层目录下（0 层前缀）：该版本只能整包发布`);
    }
    roots.add(name.slice(0, slash));
  }
  if (roots.size !== 1) {
    throw new Error(`zip 顶层目录必须唯一，实际 ${roots.size} 个（${[...roots].sort().join(', ')}）：该版本只能整包发布`);
  }
  return `${[...roots][0]}/`;
}

function assertManifestAgrees(members, manifest) {
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error('MANIFEST.json 缺少 files[]：无法证明成员表与产物同源，拒绝产出');
  }
  const byPath = new Map(members.map(member => [member.path, member]));
  const problems = [];
  for (const file of manifest.files) {
    const member = byPath.get(file.path);
    if (!member) {
      problems.push(`zip 内缺少 ${file.path}`);
      continue;
    }
    if (member.sha256 !== file.sha256) {
      problems.push(`sha256 不一致 ${file.path}：成员表 ${member.sha256} / MANIFEST ${file.sha256}`);
    }
    if (member.size !== file.size) {
      problems.push(`size 不一致 ${file.path}：成员表 ${member.size} / MANIFEST ${file.size}`);
    }
  }
  if (problems.length) {
    const shown = problems.slice(0, 20).join('\n- ');
    const more = problems.length > 20 ? `\n- …共 ${problems.length} 条` : '';
    throw new Error(`成员表与 MANIFEST.json 不同步，拒绝产出：\n- ${shown}${more}`);
  }
}

function generateMemberTable(options) {
  const zipPath = path.resolve(options.zipPath);
  const target = normalizeTarget(options.platform || process.platform, options.arch || (process.arch === 'arm64' ? 'arm64' : 'x64'));
  const outDir = path.resolve(options.outDir || path.dirname(zipPath));
  const stat = fs.statSync(zipPath);
  if (!stat.isFile()) throw new Error(`不是文件: ${zipPath}`);

  const fd = fs.openSync(zipPath, 'r');
  let members;
  let rootPrefix;
  let manifestBuffer;
  let archiveSha256;
  try {
    archiveSha256 = sha256FileHandle(fd, stat.size);
    const entries = parseCentralDirectory(fd, stat.size);
    if (!entries.length) throw new Error('zip 没有任何成员');
    rootPrefix = resolveRootPrefix(entries.map(entry => entry.name));

    members = [];
    for (const entry of entries) {
      if (!entry.name.startsWith(rootPrefix)) {
        throw new Error(`成员 ${entry.name} 不在唯一顶层目录 ${rootPrefix} 下`);
      }
      const dataOffset = memberDataOffset(fd, entry);
      const content = memberContent(fd, entry, dataOffset);
      if (entry.name === `${rootPrefix}${MANIFEST_NAME}`) manifestBuffer = content;
      members.push({
        path: entry.name.slice(rootPrefix.length),
        method: entry.method,
        localHeaderOffset: entry.localHeaderOffset,
        dataOffset,
        compressedSize: entry.compressedSize,
        size: entry.size,
        crc32: entry.crc32,
        sha256: crypto.createHash('sha256').update(content).digest('hex'),
      });
    }
  } finally {
    fs.closeSync(fd);
  }

  if (!manifestBuffer) {
    throw new Error(`zip 的顶层目录 ${rootPrefix} 下没有 ${MANIFEST_NAME}：该版本只能整包发布`);
  }
  const seen = new Set();
  for (const member of members) {
    if (seen.has(member.path)) throw new Error(`zip 内成员路径重复: ${member.path}`);
    seen.add(member.path);
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBuffer.toString('utf8'));
  } catch (error) {
    throw new Error(`zip 内的 ${MANIFEST_NAME} 不是合法 JSON：${error.message}`);
  }
  assertManifestAgrees(members, manifest);

  const zipSha12 = archiveSha256.slice(0, 12);
  const table = {
    schemaVersion: SCHEMA_VERSION,
    format: FORMAT,
    target,
    archive: {
      filename: path.basename(zipPath),
      size: stat.size,
      sha256: archiveSha256,
      rootPrefix,
    },
    members,
  };
  const membersPath = path.join(outDir, `members-${zipSha12}.json.gz`);
  const manifestPath = path.join(outDir, `manifest-${zipSha12}.json`);
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(membersPath, zlib.gzipSync(`${JSON.stringify(table, null, 2)}\n`));
  fs.writeFileSync(manifestPath, manifestBuffer);

  return {
    zipPath,
    zipSha12,
    rootPrefix,
    memberCount: members.length,
    assemblyBytes: members.reduce((sum, member) => sum + member.size, 0),
    membersPath,
    membersSize: fs.statSync(membersPath).size,
    manifestPath,
    manifestSize: fs.statSync(manifestPath).size,
  };
}

function parseArgs(argv) {
  const options = { zipPath: '', outDir: '', platform: '', arch: '', help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`${token} 缺少值`);
      return next;
    };
    if (token === '--zip') options.zipPath = value();
    else if (token === '--out') options.outDir = value();
    else if (token === '--platform') options.platform = value();
    else if (token === '--arch') options.arch = value();
    else if (token === '--help' || token === '-h') options.help = true;
    else throw new Error(`未知参数: ${token}`);
  }
  if (!options.help && !options.zipPath) throw new Error('--zip <文件> 是必需参数');
  return options;
}

function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log([
      '用法: node zip-member-table.js --zip <最终 zip> [选项]',
      '  --out <dir>        产物目录（默认与 zip 同目录）',
      '  --platform <name>  目标平台（默认本机）',
      '  --arch <name>      目标架构（默认本机）',
    ].join('\n'));
    return 0;
  }
  const result = generateMemberTable(options);
  console.log(`Members:  ${result.memberCount}（顶层前缀 ${result.rootPrefix}）`);
  console.log(`Bytes:    ${result.assemblyBytes} 解压后`);
  console.log(`Table:    ${result.membersPath} (${result.membersSize} B)`);
  console.log(`Manifest: ${result.manifestPath} (${result.manifestSize} B)`);
  return 0;
}

module.exports = {
  parseArgs,
  parseCentralDirectory,
  resolveRootPrefix,
  generateMemberTable,
  main,
};

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`[zip-members] ${error.message}`);
    process.exitCode = 1;
  }
}
