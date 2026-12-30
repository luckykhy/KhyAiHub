'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { UPDATE } = require('../../../../constants/serviceDefaults');

// L2 (plan §6.2): GitHub redirects release assets to these hosts. Any other final
// host means the bytes no longer come from the artifact we planned against, so the
// member path is abandoned instead of trusting them.
const RELEASE_ASSET_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const SHA256 = /^[a-f0-9]{64}$/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
const USER_AGENT = 'khy-os-updater/1';

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function originOf(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

function hostOf(value) {
  try {
    return new URL(String(value)).host;
  } catch {
    return '';
  }
}

function finalHostAllowed(finalUrl, indexOrigin) {
  let url;
  try {
    url = new URL(String(finalUrl));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (indexOrigin && url.origin === indexOrigin) return true;
  return RELEASE_ASSET_HOSTS.has(url.host);
}

// L1 (plan §6.2/§6.5): the manifest and the members table must be declared on the
// index origin. This runs before the first request, so a members.url pointing
// elsewhere is never even fetched.
function declaredOriginError(artifact, indexUrl) {
  const indexOrigin = originOf(indexUrl || artifact.url);
  if (!indexOrigin) return '无法确定索引来源：索引或整包地址不是 HTTPS';
  for (const label of ['files', 'members']) {
    const block = artifact[label];
    if (!block) continue;
    const blockOrigin = originOf(block.url);
    if (!blockOrigin) return `${label}.url 不是 HTTPS`;
    if (blockOrigin !== indexOrigin) return `${label}.url 与索引跨源：${blockOrigin} ≠ ${indexOrigin}`;
  }
  return null;
}

function normalizeMembersTable(raw, artifact) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('成员表不是对象');
  const errors = [];
  if (raw.schemaVersion !== 1) errors.push(`成员表 schemaVersion 不是 1（${raw.schemaVersion}）`);
  if (raw.format !== 'khy-zip-members') errors.push(`成员表 format 不是 khy-zip-members（${raw.format}）`);
  const archive = raw.archive && typeof raw.archive === 'object' ? raw.archive : {};
  if (!Number.isSafeInteger(archive.size) || archive.size <= 0) errors.push('成员表 archive.size 无效');
  const archiveSha = String(archive.sha256 || '').toLowerCase();
  if (!SHA256.test(archiveSha)) errors.push('成员表 archive.sha256 无效');
  if (artifact) {
    // §6.5-1: the table must describe the very zip the index points at, otherwise
    // the offsets and digests belong to a different artifact.
    if (Number.isSafeInteger(archive.size) && Number.isSafeInteger(artifact.size) && archive.size !== artifact.size) {
      errors.push(`成员表 archive.size 与索引不一致（${archive.size} ≠ ${artifact.size}）`);
    }
    if (archiveSha && String(artifact.sha256 || '').toLowerCase() !== archiveSha) {
      errors.push('成员表 archive.sha256 与索引不一致');
    }
  }
  const members = [];
  const seen = new Set();
  if (!Array.isArray(raw.members) || raw.members.length === 0) {
    errors.push('成员表 members 为空');
  } else {
    for (const [position, item] of raw.members.entries()) {
      const label = `members[${position}]`;
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        errors.push(`${label} 不是对象`);
        continue;
      }
      const memberPath = typeof item.path === 'string' ? item.path : '';
      if (!memberPath || memberPath.includes('\\') || memberPath.startsWith('/') || memberPath.split('/').includes('..')) {
        errors.push(`${label}.path 非法：${memberPath || '<空>'}`);
        continue;
      }
      if (seen.has(memberPath)) {
        errors.push(`${label}.path 重复：${memberPath}`);
        continue;
      }
      seen.add(memberPath);
      if (item.method !== 0 && item.method !== 8) errors.push(`${label}.method 不受支持：${item.method}`);
      if (!Number.isSafeInteger(item.dataOffset) || item.dataOffset < 0) errors.push(`${label}.dataOffset 无效`);
      if (!Number.isSafeInteger(item.compressedSize) || item.compressedSize < 0) errors.push(`${label}.compressedSize 无效`);
      if (!Number.isSafeInteger(item.size) || item.size < 0) errors.push(`${label}.size 无效`);
      const memberSha = String(item.sha256 || '').toLowerCase();
      if (!SHA256.test(memberSha)) errors.push(`${label}.sha256 无效`);
      if (item.crc32 !== undefined && (!Number.isSafeInteger(item.crc32) || item.crc32 < 0 || item.crc32 > 0xffffffff)) {
        errors.push(`${label}.crc32 无效`);
      }
      members.push({
        path: memberPath,
        method: item.method,
        dataOffset: item.dataOffset,
        compressedSize: item.compressedSize,
        size: item.size,
        crc32: item.crc32,
        sha256: memberSha,
      });
    }
  }
  if (errors.length > 0) throw new Error(`成员表校验失败：${errors.join('；')}`);
  return { schemaVersion: 1, archive: { ...archive, sha256: archiveSha }, members };
}

// §5.2-4: the gate that decides whether the member path is worth it at all. The
// numbers here are the reason `fallbackReason` exists — otherwise a silent return
// to whole-zip would look like a network hiccup.
function downloadGate(toFetch, plannedCompressedBytes, archiveSize) {
  const ratio = plannedCompressedBytes / archiveSize;
  if (ratio > UPDATE.ZIP_MEMBER_FALLBACK_RATIO) {
    return `计划下载 ${plannedCompressedBytes} B 占整包 ${archiveSize} B 的 ${ratio.toFixed(2)}，超过阈值 ${UPDATE.ZIP_MEMBER_FALLBACK_RATIO}`;
  }
  if (toFetch.length > UPDATE.ZIP_MEMBER_FALLBACK_COUNT) {
    return `待下成员 ${toFetch.length} 个，超过上限 ${UPDATE.ZIP_MEMBER_FALLBACK_COUNT}`;
  }
  const single = toFetch.find(member => member.compressedSize > UPDATE.ZIP_MEMBER_MAX_SINGLE_BYTES);
  if (single) {
    return `成员 ${single.path} 压缩后 ${single.compressedSize} B，超过单成员上限 ${UPDATE.ZIP_MEMBER_MAX_SINGLE_BYTES} B`;
  }
  const unsupported = toFetch.find(member => member.method !== 0 && member.method !== 8);
  if (unsupported) return `成员 ${unsupported.path} 的压缩方法 ${unsupported.method} 不受支持`;
  return null;
}

function planMembers(table, liveManifest) {
  const archiveSize = table.archive.size;
  const live = new Map();
  const liveFiles = liveManifest && Array.isArray(liveManifest.files) ? liveManifest.files : [];
  for (const file of liveFiles) {
    if (file && typeof file.path === 'string') live.set(file.path, file);
  }
  const reused = [];
  const toFetch = [];
  let assemblyBytes = 0;
  let reusedBytes = 0;
  for (const member of table.members) {
    assemblyBytes += member.size;
    const current = live.get(member.path);
    if (current && current.size === member.size && String(current.sha256 || '').toLowerCase() === member.sha256) {
      reused.push(member.path);
      reusedBytes += member.size;
    } else {
      toFetch.push(member);
    }
  }
  const plannedCompressedBytes = toFetch.reduce((sum, member) => sum + member.compressedSize, 0);
  const transfer = {
    mode: 'members',
    plannedCompressedBytes,
    downloadedBytes: 0,
    memberRequests: 0,
    reusedBytes,
    assemblyBytes,
    changedCount: toFetch.length,
    fallbackReason: null,
  };
  const fallbackReason = downloadGate(toFetch, plannedCompressedBytes, archiveSize);
  if (fallbackReason) transfer.fallbackReason = fallbackReason;
  return { ok: !fallbackReason, fallbackReason, reused, toFetch, transfer };
}

// §3.4-4: sort by dataOffset, merge across small gaps, never exceed one request
// budget. Merging alone cannot honour the cap when a single member is bigger than it
// (the download gate allows up to ZIP_MEMBER_MAX_SINGLE_BYTES = 16 MiB), so such a
// member is split into consecutive parts and downloadPending reassembles them before
// verification. Zero-length members carry no bytes and are handled without a request.
function buildRanges(members) {
  const gap = UPDATE.ZIP_MEMBER_MERGE_GAP_BYTES;
  const maxBytes = UPDATE.ZIP_MEMBER_MAX_REQUEST_BYTES;
  const ranges = [];
  const sorted = [...members]
    .filter(member => member.compressedSize > 0)
    .sort((a, b) => a.dataOffset - b.dataOffset);
  for (const member of sorted) {
    for (let cursor = 0; cursor < member.compressedSize; cursor += maxBytes) {
      const length = Math.min(maxBytes, member.compressedSize - cursor);
      const start = member.dataOffset + cursor;
      const end = start + length - 1;
      const last = ranges[ranges.length - 1];
      if (last && start - (last.end + 1) <= gap && end - last.start + 1 <= maxBytes) {
        last.end = end;
        last.members.push(member);
      } else {
        ranges.push({ start, end, members: [member] });
      }
    }
  }
  return ranges;
}

function parseContentRange(headers) {
  const raw = headers && typeof headers.get === 'function' ? headers.get('content-range') : null;
  if (!raw) return null;
  const match = CONTENT_RANGE.exec(String(raw).trim());
  if (!match) return null;
  return { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) };
}

async function readBody(response, init = {}) {
  // Idle timeout, reset by every received chunk (RUNTIME-003): a member transfer
  // that keeps producing bytes is not killed for being slow.
  const idleTimeoutMs = Number(init.idleTimeoutMs || UPDATE.DOWNLOAD_IDLE_TIMEOUT_MS);
  const onChunk = typeof init.onChunk === 'function' ? init.onChunk : null;
  const chunks = [];
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    for (;;) {
      let timer;
      let packet;
      try {
        packet = await Promise.race([
          reader.read(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`下载空闲超时（${Math.ceil(idleTimeoutMs / 1000)}s）`)), idleTimeoutMs);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
      } catch (error) {
        try { await reader.cancel(error.message); } catch { /* best effort */ }
        throw error;
      } finally {
        clearTimeout(timer);
      }
      if (packet.done) break;
      const chunk = Buffer.from(packet.value);
      chunks.push(chunk);
      if (onChunk) onChunk(chunk);
    }
  } else if (typeof response.arrayBuffer === 'function') {
    const chunk = Buffer.from(await response.arrayBuffer());
    chunks.push(chunk);
    if (onChunk) onChunk(chunk);
  } else {
    throw new Error('响应体不可读');
  }
  return Buffer.concat(chunks);
}

async function discardBody(response) {
  try {
    if (response && response.body && typeof response.body.cancel === 'function') await response.body.cancel();
  } catch {
    /* best effort */
  }
}

async function downloadMembersTable(block, opts = {}) {
  const fetchImpl = opts.fetch || global.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('成员表下载需要 fetch');
  if (!block || !/^https:\/\//i.test(String(block.url || ''))) throw new Error('成员表 URL 必须使用 HTTPS');
  const response = await fetchImpl(block.url, {
    headers: { Accept: 'application/json, application/gzip', 'Accept-Encoding': 'identity', 'User-Agent': USER_AGENT },
    signal: opts.signal,
  });
  if (!response || !response.ok) throw new Error(`成员表请求失败：HTTP ${response && response.status}`);
  let body;
  try {
    body = await readBody(response, { idleTimeoutMs: opts.downloadIdleTimeoutMs });
  } catch (error) {
    throw new Error(`成员表读取失败：${error.message}`);
  }
  if (body.length !== block.size) throw new Error(`成员表大小不符：期望 ${block.size} B，实际 ${body.length} B`);
  if (sha256Of(body) !== String(block.sha256).toLowerCase()) throw new Error('成员表 sha256 不符');
  const plain = body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b ? zlib.gunzipSync(body) : body;
  try {
    return JSON.parse(plain.toString('utf8'));
  } catch (error) {
    throw new Error(`成员表不是合法 JSON：${error.message}`);
  }
}

function inflateMember(member, compressed) {
  if (member.compressedSize === 0) return Buffer.alloc(0);
  if (member.method === 8) return zlib.inflateRawSync(compressed);
  return Buffer.from(compressed);
}

function verifyMember(member, compressed) {
  let content;
  try {
    content = inflateMember(member, compressed);
  } catch (error) {
    return { ok: false, reason: `成员 ${member.path} 解压失败：${error.message}` };
  }
  if (content.length !== member.size) {
    return { ok: false, reason: `成员 ${member.path} 解压后大小不符（${content.length} ≠ ${member.size}）` };
  }
  if (sha256Of(content) !== member.sha256) return { ok: false, reason: `成员 ${member.path} sha256 不符` };
  // crc32 only exists from Node 22.2; older runtimes get sha256 alone rather than
  // a TypeError at the one place that is supposed to be a cheap second gate.
  if (typeof zlib.crc32 === 'function' && Number.isSafeInteger(member.crc32)) {
    const actual = zlib.crc32(content) >>> 0;
    if (actual !== (member.crc32 >>> 0)) return { ok: false, reason: `成员 ${member.path} crc32 不符` };
  }
  return { ok: true, content };
}

function memberCachePath(cacheDir, sha256) {
  return path.join(cacheDir, sha256);
}

function writeCache(fsImpl, file, content) {
  const temporary = `${file}.${process.pid}.tmp`;
  fsImpl.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fsImpl.writeFileSync(temporary, content);
    fsImpl.renameSync(temporary, file);
  } catch (error) {
    try { fsImpl.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

function cachedMemberValid(fsImpl, cacheDir, member) {
  const file = memberCachePath(cacheDir, member.sha256);
  try {
    if (!fsImpl.existsSync(file)) return false;
    // A crash can leave a renamed blob that never fully flushed; verify before
    // reuse or a corrupted member would flow into the staging tree unopposed.
    if (sha256Of(fsImpl.readFileSync(file)) === member.sha256) return true;
    fsImpl.rmSync(file, { force: true });
  } catch {
    /* unreadable cache entry is a cache miss */
  }
  return false;
}

// The staging directory does not exist yet on the first call, so an error on the deepest
// path walks up to the nearest measurable ancestor. Any other error is treated the same
// way: the outcome is "could not measure here", never "plenty of room".
function probeFreeBytes(fsImpl, dir) {
  if (typeof fsImpl.statfsSync !== 'function') return null;
  let current = path.resolve(dir);
  for (;;) {
    try {
      const stats = fsImpl.statfsSync(current);
      const free = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(free) ? free : null;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

// measured=false is not a pass: §5.2-5 wants "too little disk → abort", and that check
// cannot run when statfs is unavailable. Refusing to update in that case would take the
// whole updater down on a platform/filesystem that merely cannot report free space, so
// the run continues — but the caller must carry `spaceWarning` into the transfer detail
// instead of letting freeSpaceBytes:null look like a clean measurement.
function checkFreeSpace(assemblyBytes, freeBytes) {
  const requiredBytes = assemblyBytes * 2 + UPDATE.ZIP_MEMBER_MIN_FREE_BYTES;
  if (!Number.isFinite(freeBytes)) return { ok: true, measured: false, requiredBytes, freeBytes: null };
  return { ok: freeBytes >= requiredBytes, measured: true, requiredBytes, freeBytes };
}

function formatBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function baseTransfer() {
  return {
    mode: 'members',
    plannedCompressedBytes: 0,
    downloadedBytes: 0,
    memberRequests: 0,
    reusedBytes: 0,
    assemblyBytes: 0,
    changedCount: 0,
    fallbackReason: null,
    spaceWarning: null,
  };
}

function fallback(transfer, reason) {
  return { ok: false, mode: 'zip', fallbackReason: reason, transfer: { ...transfer, mode: 'zip', fallbackReason: reason } };
}

async function downloadPending(context) {
  const { fsImpl, fetchImpl, opts, artifact, table, indexOrigin, cacheDir, pending, transfer } = context;
  if (pending.length === 0) return null;
  if (!/^https:\/\//i.test(String(artifact.url || ''))) return '整包地址不是 HTTPS';
  const idleTimeoutMs = Number(opts.downloadIdleTimeoutMs || UPDATE.DOWNLOAD_IDLE_TIMEOUT_MS);
  const startedAt = Date.now();
  // A member split across requests (buildRanges) is only verified once every part has
  // arrived; nothing is written to the cache before that.
  const partial = new Map();
  for (const range of buildRanges(pending)) {
    let response;
    try {
      response = await fetchImpl(artifact.url, {
        headers: {
          Range: `bytes=${range.start}-${range.end}`,
          'Accept-Encoding': 'identity',
          'User-Agent': USER_AGENT,
        },
        signal: opts.signal,
      });
    } catch (error) {
      return `成员请求失败：${error.message}`;
    }
    transfer.memberRequests += 1;
    // L2 is decided before the body is consumed: checking after reading would mean
    // bytes from an unknown host were already ingested.
    if (!finalHostAllowed(response && response.url, indexOrigin)) {
      await discardBody(response);
      return `成员响应最终来源 ${hostOf(response && response.url) || '<未知>'} 不在允许范围`;
    }
    if (!response || response.status !== 206) {
      // §3.4-5: a 200 means Range was dropped along the way; retrying the direct
      // link would fetch the same archive twice, so fall back instead.
      await discardBody(response);
      return `成员请求返回 HTTP ${response && response.status}，要求 206`;
    }
    const contentRange = parseContentRange(response.headers);
    if (!contentRange) {
      await discardBody(response);
      return '成员响应缺少可解析的 Content-Range';
    }
    if (contentRange.start !== range.start || contentRange.end !== range.end || contentRange.total !== table.archive.size) {
      await discardBody(response);
      return `Content-Range ${contentRange.start}-${contentRange.end}/${contentRange.total} 与请求 ${range.start}-${range.end}/${table.archive.size} 不符`;
    }
    let buffer;
    try {
      buffer = await readBody(response, {
        idleTimeoutMs,
        onChunk: chunk => {
          transfer.downloadedBytes += chunk.length;
          if (typeof opts.onProgress === 'function') {
            const elapsed = Math.max((Date.now() - startedAt) / 1000, 0.001);
            opts.onProgress({
              size: transfer.downloadedBytes,
              total: transfer.plannedCompressedBytes,
              rate: Math.round(transfer.downloadedBytes / elapsed),
            });
          }
        },
      });
    } catch (error) {
      return `成员响应读取失败：${error.message}`;
    }
    const expected = range.end - range.start + 1;
    if (buffer.length !== expected) return `成员响应字节数不符：期望 ${expected}，实际 ${buffer.length}`;
    for (const member of range.members) {
      // Only the part of the member covered by this request; ranges may be finer than
      // one member (see buildRanges), so the slice is clipped on both sides.
      const from = Math.max(range.start, member.dataOffset);
      const to = Math.min(range.end, member.dataOffset + member.compressedSize - 1);
      const slice = buffer.subarray(from - range.start, to - range.start + 1);
      const parts = partial.get(member) || [];
      parts.push(slice);
      partial.set(member, parts);
      const received = parts.reduce((sum, part) => sum + part.length, 0);
      if (received < member.compressedSize) continue;
      partial.delete(member);
      if (received > member.compressedSize) return `成员 ${member.path} 收到的字节数超过声明`;
      const verified = verifyMember(member, Buffer.concat(parts, member.compressedSize));
      // Nothing from an unverified member is written: "discard and fall back".
      if (!verified.ok) return verified.reason;
      writeCache(fsImpl, memberCachePath(cacheDir, member.sha256), verified.content);
    }
  }
  for (const member of pending) {
    if (member.compressedSize > 0) continue;
    const verified = verifyMember(member, Buffer.alloc(0));
    if (!verified.ok) return verified.reason;
    writeCache(fsImpl, memberCachePath(cacheDir, member.sha256), verified.content);
  }
  return null;
}

async function fetchMembers(input = {}, opts = {}) {
  const fsImpl = opts.fs || fs;
  const fetchImpl = opts.fetch || global.fetch;
  const artifact = input.artifact || {};
  if (!artifact.members) {
    // §3.2: an index without a members block is a normal whole-zip update, not an
    // error and not a fallback.
    return { ok: false, mode: 'zip', unavailable: true };
  }
  if (!input.cacheDir) throw new Error('成员缓存目录未提供：cacheDir 必须由调用方传入');
  if (typeof fetchImpl !== 'function') throw new Error('成员下载需要 fetch');
  const startedAt = Date.now();
  const transfer = baseTransfer();

  const originError = declaredOriginError(artifact, input.indexUrl);
  if (originError) return fallback(transfer, originError);
  const indexOrigin = originOf(input.indexUrl || artifact.url);

  let table;
  try {
    table = normalizeMembersTable(await downloadMembersTable(artifact.members, opts), artifact);
  } catch (error) {
    return fallback(transfer, error.message);
  }

  const plan = planMembers(table, input.liveManifest);
  Object.assign(transfer, plan.transfer);
  if (!plan.ok) return fallback(transfer, plan.fallbackReason);

  const freeBytes = probeFreeBytes(fsImpl, opts.freeSpaceRoot || input.cacheDir);
  const space = checkFreeSpace(transfer.assemblyBytes, freeBytes);
  transfer.freeSpaceBytes = space.freeBytes;
  if (!space.measured) {
    // §5.2-5 的磁盘闸没量到，不等于量过且够用。这条警告随 transfer 落进
    // STAGED.json / state.json，并由 `khy update status` 打出来——不静默放行。
    transfer.spaceWarning = '磁盘余量未能测量（statfs 不可用），本次跳过磁盘前置检查';
  }
  if (!space.ok) {
    // §5.2-5: too little disk is an abort, not a fallback — the whole-zip route
    // needs the same volume, so pretending members failed would only hide the cause.
    return {
      ok: false,
      mode: 'members',
      error: `磁盘不足：需要 ${formatBytes(space.requiredBytes)}，可用 ${formatBytes(space.freeBytes)}`,
      transfer,
    };
  }

  const reusedSet = new Set(plan.reused);
  const providers = new Map();
  // Seed with reused live files first: a member at a new path whose content already
  // sits in the live tree (rename) is then served without any request (§5.5-1).
  for (const member of table.members) {
    if (reusedSet.has(member.path) && !providers.has(member.sha256)) {
      providers.set(member.sha256, { source: 'live', livePath: member.path });
    }
  }
  const entries = [];
  const pending = [];
  for (const member of table.members) {
    if (reusedSet.has(member.path)) {
      entries.push({ member, source: 'live' });
      continue;
    }
    let provider = providers.get(member.sha256);
    if (!provider) {
      if (cachedMemberValid(fsImpl, input.cacheDir, member)) {
        provider = { source: 'cache', cachePath: memberCachePath(input.cacheDir, member.sha256) };
      } else {
        provider = { source: 'download' };
        pending.push(member);
      }
      providers.set(member.sha256, provider);
    }
    entries.push({ member, source: provider.source });
  }

  const failed = await downloadPending({
    fsImpl,
    fetchImpl,
    opts,
    artifact,
    table,
    indexOrigin,
    cacheDir: input.cacheDir,
    pending,
    transfer,
  });
  if (failed) return fallback(transfer, failed);

  const members = entries.map(({ member, source }) => {
    const entry = { path: member.path, size: member.size, sha256: member.sha256, source };
    if (source === 'live') entry.livePath = providers.get(member.sha256).livePath;
    else entry.cachePath = memberCachePath(input.cacheDir, member.sha256);
    return entry;
  });
  transfer.elapsedMs = Date.now() - startedAt;
  return { ok: true, mode: 'members', members, transfer };
}

module.exports = {
  fetchMembers,
  planMembers,
  downloadMembersTable,
  _buildRanges: buildRanges,
  _checkFreeSpace: checkFreeSpace,
  _finalHostAllowed: finalHostAllowed,
  _formatBytes: formatBytes,
  _normalizeMembersTable: normalizeMembersTable,
};
