'use strict';

/**
 * Mobile Studio host (ADR-0006): PC-side mirror and sync planning for phone
 * projects. The phone owns the source; this module keeps a PC copy under the
 * project data home and answers `dev:project.sync.request` with a pure
 * three-way plan. File bytes still move over the existing `file:*` frames.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  MOBILE_PROJECT_LIMITS,
  MOBILE_PROJECT_FRAME_TYPES,
  MOBILE_PROJECT_EXCLUDED_DIRS,
  MOBILE_PROJECT_EXCLUDED_PATTERNS,
  MOBILE_PROJECT_EXCLUDED_EXTENSIONS,
} = require('@khy/core/contracts');
const { assertPhoneWriteAllowed } = require('./mobileStudioSession');

class MobileStudioError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MobileStudioError';
    this.code = code;
  }
}

const EXCLUDED_DIR_SET = new Set(MOBILE_PROJECT_EXCLUDED_DIRS);
const SAFE_FILE_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function isSafeProjectId(raw) {
  return typeof raw === 'string' && SAFE_ID_RE.test(raw);
}

function assertSafeProjectId(raw) {
  if (!isSafeProjectId(raw)) {
    throw new MobileStudioError('PROJECT_INVALID', '项目标识不合法');
  }
  return raw;
}

function isExcludedDir(name) {
  return EXCLUDED_DIR_SET.has(name) || name === '.khy-snapshots';
}

function isExcludedFromSync(relPath) {
  const parts = String(relPath || '').split('/');
  if (parts.some(isExcludedDir)) return true;
  const name = (parts[parts.length - 1] || '').toLowerCase();
  if (name === MOBILE_PROJECT_LIMITS.MANIFEST_NAME) return true;
  if (MOBILE_PROJECT_EXCLUDED_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
  for (const prefix of MOBILE_PROJECT_EXCLUDED_PATTERNS) {
    if (name === prefix || name.startsWith(`${prefix}.`)) return true;
  }
  return false;
}

function normalizeRelativePath(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) throw new MobileStudioError('PROJECT_INVALID', '路径不能为空');
  if (s.includes('\u0000')) throw new MobileStudioError('PROJECT_INVALID', '路径包含非法字符');
  s = s.replace(/\\/g, '/');
  if (s.startsWith('/') || /^[a-zA-Z]:/.test(s)) {
    throw new MobileStudioError('PROJECT_INVALID', '必须使用项目内相对路径');
  }
  while (s.startsWith('./')) s = s.slice(2);
  if (s.endsWith('/')) s = s.slice(0, -1);
  const parts = s.split('/');
  if (!parts.length || parts.some((x) => !x || x === '.' || x === '..')) {
    throw new MobileStudioError('PROJECT_INVALID', '路径不能包含 . 或 .. 段');
  }
  if (s.length > MOBILE_PROJECT_LIMITS.MAX_RELATIVE_PATH_LENGTH) {
    throw new MobileStudioError('PROJECT_INVALID', '路径过长');
  }
  if (parts[parts.length - 1] === MOBILE_PROJECT_LIMITS.MANIFEST_NAME) {
    throw new MobileStudioError('PROJECT_INVALID', '不能直接修改项目元数据文件');
  }
  for (const part of parts) {
    if (part.length > 100 || !SAFE_FILE_RE.test(part)) {
      throw new MobileStudioError('PROJECT_INVALID', `非法文件名：${part}`);
    }
  }
  return s;
}

function normalizeHash(value) {
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

function normalizeHashMap(source) {
  if (source === undefined || source === null) return {};
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new MobileStudioError('PROJECT_INVALID', 'manifest 必须是对象');
  }
  const out = {};
  for (const [rawPath, rawHash] of Object.entries(source)) {
    if (isExcludedFromSync(String(rawPath).replace(/\\/g, '/'))) continue;
    const rel = normalizeRelativePath(rawPath);
    out[rel] = normalizeHash(rawHash);
  }
  return out;
}

/**
 * Pure three-way sync plan. Mirrors
 * apk/khy-os-client-app/lib/core/projects/project_sync.dart.
 */
function computeProjectSyncPlan({ local, remote, base } = {}) {
  const l = normalizeHashMap(local);
  const r = normalizeHashMap(remote);
  const b = normalizeHashMap(base);
  const paths = Array.from(new Set([...Object.keys(l), ...Object.keys(r), ...Object.keys(b)])).sort();
  const pull = [];
  const push = [];
  const deleteLocal = [];
  const deleteRemote = [];
  const conflicts = [];
  const unchanged = [];

  for (const p of paths) {
    const lh = Object.prototype.hasOwnProperty.call(l, p) ? l[p] : null;
    const rh = Object.prototype.hasOwnProperty.call(r, p) ? r[p] : null;
    const bh = Object.prototype.hasOwnProperty.call(b, p) ? b[p] : null;
    if (lh === rh) {
      unchanged.push(p);
      continue;
    }
    if (lh === bh) {
      if (rh === null) deleteLocal.push(p);
      else pull.push(p);
      continue;
    }
    if (rh === bh) {
      if (lh === null) deleteRemote.push(p);
      else push.push(p);
      continue;
    }
    conflicts.push({ path: p, local: lh, remote: rh, base: bh });
  }

  return { pull, push, deleteLocal, deleteRemote, conflicts, unchanged };
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function walkFiles(rootDir, options = {}) {
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : MOBILE_PROJECT_LIMITS.MAX_SYNC_FILES;
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new MobileStudioError('PROJECT_INVALID', `项目镜像不允许符号链接：${entry.name}`);
      }
      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name)) continue;
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      out.push(full);
      if (out.length > maxFiles) {
        throw new MobileStudioError('PROJECT_INVALID', '项目文件数超过同步上限');
      }
    }
  }
  return out;
}

function readProjectHashes(rootDir, options = {}) {
  const out = {};
  for (const file of walkFiles(rootDir, options)) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    if (isExcludedFromSync(rel)) continue;
    out[rel] = sha256Buffer(fs.readFileSync(file));
  }
  return out;
}

function writeAtomic(target, content) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });
  fs.renameSync(tmp, target);
}

function resolveDefaultProjectsRoot() {
  try {
    const { getProjectDataDir } = require('../../../utils/dataHome');
    return getProjectDataDir('mobile-studio', 'projects');
  } catch {
    return null;
  }
}

function createMobileStudioHost(options = {}) {
  const projectsRoot = path.resolve(
    options.projectsRoot || resolveDefaultProjectsRoot() || path.join(process.cwd(), '.khy-mobile-studio-projects')
  );
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();

  function projectDir(projectId, { create = false } = {}) {
    const id = assertSafeProjectId(String(projectId || '').trim());
    const dir = path.resolve(projectsRoot, id);
    if (dir !== projectsRoot && !dir.startsWith(projectsRoot + path.sep)) {
      throw new MobileStudioError('PROJECT_INVALID', '项目路径越界');
    }
    if (create) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function ensureProject(projectId, { name } = {}) {
    const id = assertSafeProjectId(String(projectId || '').trim());
    const dir = projectDir(id, { create: true });
    const manifestPath = path.join(dir, MOBILE_PROJECT_LIMITS.MANIFEST_NAME);
    if (!fs.existsSync(manifestPath)) {
      writeAtomic(manifestPath, JSON.stringify({
        id,
        name: String(name || id),
        kind: 'web',
        entry: 'index.html',
        template: 'blank',
        createdAt: clock(),
        updatedAt: clock(),
      }, null, 2));
    }
    return dir;
  }

  function listProjects() {
    if (!fs.existsSync(projectsRoot)) return [];
    const out = [];
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !isSafeProjectId(entry.name)) continue;
      const manifestPath = path.join(projectsRoot, entry.name, MOBILE_PROJECT_LIMITS.MANIFEST_NAME);
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (manifest && manifest.id === entry.name) out.push(manifest);
      } catch {
        // Malformed mirrors are skipped instead of breaking the project list.
      }
    }
    out.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    return out;
  }

  function readHashes(projectId) {
    const dir = projectDir(projectId);
    return readProjectHashes(dir, options);
  }

  function syncPlan(projectId, { local, base } = {}) {
    const dir = ensureProject(projectId);
    const remote = readProjectHashes(dir, options);
    const plan = computeProjectSyncPlan({ local, remote, base });
    return { project_id: projectId, remote, plan };
  }

  function writeFile(projectId, rawPath, content) {
    const rel = normalizeRelativePath(rawPath);
    if (isExcludedFromSync(rel)) {
      throw new MobileStudioError('PROJECT_INVALID', `同步不包含此路径：${rel}`);
    }
    const dir = ensureProject(projectId);
    const target = path.resolve(dir, ...rel.split('/'));
    if (!target.startsWith(dir + path.sep)) {
      throw new MobileStudioError('PROJECT_INVALID', '路径越出项目镜像');
    }
    writeAtomic(target, content);
    return sha256Buffer(Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
  }

  function deleteFile(projectId, rawPath) {
    const rel = normalizeRelativePath(rawPath);
    const dir = projectDir(projectId);
    const target = path.resolve(dir, ...rel.split('/'));
    if (!target.startsWith(dir + path.sep)) {
      throw new MobileStudioError('PROJECT_INVALID', '路径越出项目镜像');
    }
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    return rel;
  }

  function stateFile(projectId) {
    const id = assertSafeProjectId(String(projectId || '').trim());
    const dir = path.join(projectsRoot, '.state');
    return path.join(dir, `${id}.json`);
  }

  function readBase(projectId) {
    const file = stateFile(projectId);
    if (!fs.existsSync(file)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const base = raw && typeof raw === 'object' && raw.base && typeof raw.base === 'object'
        ? raw.base
        : {};
      const out = {};
      for (const [key, value] of Object.entries(base)) {
        if (typeof value === 'string' && value) out[normalizeRelativePath(key)] = value;
      }
      return out;
    } catch {
      return {};
    }
  }

  function writeBase(projectId, base) {
    const file = stateFile(projectId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, JSON.stringify({ base: base || {}, updatedAt: clock() }, null, 2));
    return base || {};
  }

  function cleanBaseMap(base) {
    const normalized = normalizeHashMap(base);
    const out = {};
    for (const [key, value] of Object.entries(normalized)) {
      if (typeof value === 'string' && value) out[key] = value;
    }
    return out;
  }

  function commitSync(projectId, input = {}) {
    const id = assertSafeProjectId(String(projectId || '').trim());
    const dir = ensureProject(id);
    const base = cleanBaseMap(input.base);
    const pushed = Array.isArray(input.pushed)
      ? input.pushed.map((p) => normalizeRelativePath(p))
      : [];
    const deleted = Array.isArray(input.deleted)
      ? input.deleted.map((p) => normalizeRelativePath(p))
      : [];
    const deviceId = String(input.deviceId || '').trim();
    const safeDevice = deviceId || 'local';
    const receivedRoot = input.receivedRoot
      ? path.resolve(input.receivedRoot, safeDevice, `sync-${id}`)
      : null;

    for (const rel of pushed) {
      const expected = base[rel];
      if (!expected) {
        throw new MobileStudioError('PROJECT_INVALID', `提交缺少基线哈希：${rel}`);
      }
      const target = path.resolve(dir, ...rel.split('/'));
      if (!target.startsWith(dir + path.sep)) {
        throw new MobileStudioError('PROJECT_INVALID', '路径越出项目镜像');
      }
      const source = receivedRoot
        ? path.resolve(receivedRoot, ...rel.split('/'))
        : null;
      let bytes = null;
      if (source && source.startsWith(receivedRoot + path.sep) && fs.existsSync(source)) {
        bytes = fs.readFileSync(source);
      } else if (fs.existsSync(target)) {
        if (sha256Buffer(fs.readFileSync(target)) !== expected) {
          throw new MobileStudioError('HASH_MISMATCH', `推送文件校验失败：${rel}`);
        }
        continue;
      } else {
        throw new MobileStudioError('PROJECT_INVALID', `未找到待提交的推送文件：${rel}`);
      }
      if (sha256Buffer(bytes) !== expected) {
        throw new MobileStudioError('HASH_MISMATCH', `推送文件校验失败：${rel}`);
      }
      writeAtomic(target, bytes);
    }
    for (const rel of deleted) {
      const target = path.resolve(dir, ...rel.split('/'));
      if (!target.startsWith(dir + path.sep)) {
        throw new MobileStudioError('PROJECT_INVALID', '路径越出项目镜像');
      }
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    }
    if (receivedRoot && fs.existsSync(receivedRoot)) {
      try { fs.rmSync(receivedRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    writeBase(id, base);
    return { ok: true, base };
  }

  return {
    projectsRoot,
    projectDir,
    ensureProject,
    listProjects,
    readHashes,
    syncPlan,
    writeFile,
    deleteFile,
    readBase,
    writeBase,
    commitSync,
  };
}

function buildSyncPlanFrame(projectId, result, replyTo) {
  const frame = {
    type: MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_PLAN,
    project_id: result.project_id,
    plan: result.plan,
    remote: result.remote,
  };
  if (replyTo) frame.reply_to = String(replyTo);
  return frame;
}

function installMobileStudioHandlers(router, options = {}) {
  const host = options.host || createMobileStudioHost(options);
  const errorFrame = options.errorFrame || router.errorFrame;
  const getSessionService = typeof options.getSessionService === 'function'
    ? options.getSessionService
    : () => options.sessionService || null;
  const handler = (context, msg) => {
    try {
      if (msg.type === MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_REQUEST) {
        assertPhoneWriteAllowed(getSessionService(), msg.project_id);
        const result = host.syncPlan(msg.project_id, { local: msg.local, base: msg.base });
        context.send(buildSyncPlanFrame(msg.project_id, result, msg.msg_id));
        return;
      }
      if (msg.type === MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_COMMIT) {
        assertPhoneWriteAllowed(getSessionService(), msg.project_id);
        const result = host.commitSync(msg.project_id, {
          base: msg.base,
          pushed: msg.pushed,
          deleted: msg.deleted,
          deviceId: context.deviceId,
          receivedRoot: options.receivedRoot,
        });
        context.send({
          type: MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_COMMIT,
          project_id: msg.project_id,
          base: result.base,
          ok: true,
          ...(msg.msg_id ? { reply_to: String(msg.msg_id) } : {}),
        });
        return;
      }
      if (typeof context.send === 'function') {
        context.send(errorFrame(msg, 'FEATURE_UNSUPPORTED', `当前版本未启用能力帧：${msg.type}`));
      }
    } catch (err) {
      const code = (err && err.code) || 'INTERNAL';
      const message = (err && err.message) || '同步失败';
      if (typeof context.send === 'function') {
        context.send(errorFrame(msg, code, message));
      }
    }
  };
  const types = [
    MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_REQUEST,
    MOBILE_PROJECT_FRAME_TYPES.DEV_PROJECT_SYNC_COMMIT,
  ];
  for (const type of types) router.registerHandler(type, handler);
  return {
    host,
    unregister() {
      for (const type of types) router.unregisterHandler(type);
    },
  };
}

module.exports = {
  MobileStudioError,
  isSafeProjectId,
  assertSafeProjectId,
  isExcludedDir,
  isExcludedFromSync,
  normalizeRelativePath,
  normalizeHashMap,
  computeProjectSyncPlan,
  readProjectHashes,
  createMobileStudioHost,
  buildSyncPlanFrame,
  installMobileStudioHandlers,
};
