'use strict';

/**
 * Pure policy for F-12 sensitive Android data on the PC side. Keeps the same
 * limits/validation rules as Android SensitiveDataPolicy and Dart
 * SensitiveDataPolicy so a query rejected on one end is rejected everywhere.
 * No I/O, no timers, no environment reads: unit tests import it directly.
 */
const { LIMITS } = require('@khy/core/contracts');

const KINDS = Object.freeze(['sms', 'contacts', 'calls', 'calendar']);
const DEFAULT_ENABLED = false;
const DEFAULT_LIMIT = Number(LIMITS.DATA_QUERY_DEFAULT_LIMIT) > 0
  ? Number(LIMITS.DATA_QUERY_DEFAULT_LIMIT) : 50;
const MAX_LIMIT = Number(LIMITS.DATA_QUERY_MAX_LIMIT) > 0
  ? Number(LIMITS.DATA_QUERY_MAX_LIMIT) : 200;
const MAX_RESULT_ITEMS = Number(LIMITS.DATA_RESULT_MAX_ITEMS) > 0
  ? Number(LIMITS.DATA_RESULT_MAX_ITEMS) : 200;
const MAX_SEARCH_LENGTH = 100;
const MAX_PACKAGE_LENGTH = 128;
const MAX_QUERY_ID_LENGTH = 128;

const PACKAGE_PATTERN = /^[A-Za-z0-9_.]+$/;

const PERMISSIONS = Object.freeze({
  sms: 'android.permission.READ_SMS',
  contacts: 'android.permission.READ_CONTACTS',
  calls: 'android.permission.READ_CALL_LOG',
  calendar: 'android.permission.READ_CALENDAR',
});

const LABELS = Object.freeze({
  sms: '短信',
  contacts: '联系人',
  calls: '通话记录',
  calendar: '日历',
});

function normalizeKind(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function isSupportedKind(raw) {
  return KINDS.includes(normalizeKind(raw));
}

function labelFor(raw) {
  return LABELS[normalizeKind(raw)] || '未知类型';
}

function permissionFor(raw) {
  return PERMISSIONS[normalizeKind(raw)] || '';
}

function isPackageNameValid(pkg) {
  if (typeof pkg !== 'string') return false;
  const trimmed = pkg.trim();
  if (!trimmed || trimmed.length > MAX_PACKAGE_LENGTH) return false;
  return PACKAGE_PATTERN.test(trimmed);
}

function isPackageAllowed(allowedPackages, pkg) {
  const allowed = Array.isArray(allowedPackages)
    ? allowedPackages
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
    : [];
  if (allowed.length === 0) return true;
  const normalized = typeof pkg === 'string' ? pkg.trim().toLowerCase() : '';
  if (!normalized) return false;
  return allowed.includes(normalized);
}

function parseInteger(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) return null;
    if (!Number.isSafeInteger(raw)) return null;
    return raw;
  }
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!/^-?\d+$/.test(text)) return null;
    const value = Number(text);
    return Number.isSafeInteger(value) ? value : null;
  }
  return null;
}

function queryFailure(code, reason, message) {
  return { ok: false, code, reason, message };
}

function validateQuery(raw, options = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const kind = normalizeKind(input.kind);
  if (!isSupportedKind(kind)) {
    return queryFailure(
      'DATA_KIND_UNSUPPORTED',
      'kind_unsupported',
      `不支持的数据类型 "${input.kind === undefined || input.kind === null ? '' : input.kind}"：`
        + '仅支持 sms/contacts/calls/calendar；请改用支持的类型后重试',
    );
  }

  const rawQueryId = input.query_id !== undefined ? input.query_id : input.queryId;
  let queryId = '';
  if (rawQueryId !== undefined && rawQueryId !== null) {
    if (typeof rawQueryId !== 'string' && typeof rawQueryId !== 'number') {
      return queryFailure('VALIDATION_ERROR', 'query_id_invalid',
        '查询编号无效：query_id 必须是文本；请修正 query_id 后重试');
    }
    queryId = String(rawQueryId).trim();
    if (queryId.length > MAX_QUERY_ID_LENGTH) {
      return queryFailure('VALIDATION_ERROR', 'query_id_invalid',
        `查询编号过长（${queryId.length} 字符，上限 ${MAX_QUERY_ID_LENGTH}）：请缩短 query_id 后重试`);
    }
  }
  if (options.requireQueryId && !queryId) {
    return queryFailure('VALIDATION_ERROR', 'query_id_required',
      '数据查询失败：缺少 query_id，无法把结果对回原请求；请在请求中携带 query_id 后重试');
  }

  let limit = DEFAULT_LIMIT;
  const rawLimit = input.limit;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const parsed = parseInteger(rawLimit);
    if (parsed === null || parsed < 1 || parsed > MAX_LIMIT) {
      return queryFailure('VALIDATION_ERROR', 'limit_out_of_range',
        `查询条数上限无效（limit=${rawLimit}）：必须为 1..${MAX_LIMIT} 的整数`
          + `（默认 ${DEFAULT_LIMIT}）；请修正 limit 后重试`);
    }
    limit = parsed;
  }

  let sinceMs = null;
  const rawSince = input.since_ms !== undefined ? input.since_ms : input.sinceMs;
  if (rawSince !== undefined && rawSince !== null && rawSince !== '') {
    const parsed = parseInteger(rawSince);
    if (parsed === null || parsed < 0) {
      return queryFailure('VALIDATION_ERROR', 'since_ms_invalid',
        `查询起始时间无效（since_ms=${rawSince}）：必须为非负毫秒时间戳；请修正 since_ms 后重试`);
    }
    sinceMs = parsed;
  }

  let search = '';
  const rawSearch = input.search;
  if (rawSearch !== undefined && rawSearch !== null) {
    if (typeof rawSearch !== 'string' && typeof rawSearch !== 'number') {
      return queryFailure('VALIDATION_ERROR', 'search_invalid',
        '搜索关键字无效：search 必须是文本；请修正 search 后重试');
    }
    search = String(rawSearch).trim();
    if (search.includes('\u0000')) {
      return queryFailure('VALIDATION_ERROR', 'search_invalid',
        '搜索关键字无效：不能包含空字符；请修正 search 后重试');
    }
    if (search.length > MAX_SEARCH_LENGTH) {
      return queryFailure('VALIDATION_ERROR', 'search_too_long',
        `搜索关键字过长（${search.length} 字符，上限 ${MAX_SEARCH_LENGTH}）：请缩短关键字后重试`);
    }
  }

  let pkg = '';
  const rawPackage = input.package;
  if (rawPackage !== undefined && rawPackage !== null) {
    if (typeof rawPackage !== 'string') {
      return queryFailure('VALIDATION_ERROR', 'package_invalid',
        '包名过滤无效：package 必须是文本；请修正 package 后重试');
    }
    pkg = rawPackage.trim();
    if (pkg && !isPackageNameValid(pkg)) {
      return queryFailure('VALIDATION_ERROR', 'package_invalid',
        `包名过滤无效（package=${pkg}）：长度不得超过 ${MAX_PACKAGE_LENGTH} `
          + '且只能包含字母、数字、下划线和点；请修正 package 后重试');
    }
    const allowed = options && options.allowedPackages ? options.allowedPackages : [];
    if (pkg && !isPackageAllowed(allowed, pkg)) {
      return queryFailure('VALIDATION_ERROR', 'package_not_allowed',
        `包名过滤 ${pkg} 不在允许的包名白名单中；请改用白名单内的包名或留空后重试`);
    }
  }

  return {
    ok: true,
    query: {
      kind,
      query_id: queryId,
      limit,
      since_ms: sinceMs,
      package: pkg,
      search,
    },
  };
}

function validateClear(raw, confirmOverride) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawKind = typeof raw === 'string' ? raw : input.kind;
  const kind = normalizeKind(rawKind);
  if (!isSupportedKind(kind)) {
    return {
      ok: false,
      kind,
      code: 'DATA_KIND_UNSUPPORTED',
      reason: 'kind_unsupported',
      message: `清除本机缓存失败：不支持的数据类型 "${rawKind === undefined || rawKind === null ? '' : rawKind}"`
        + '（仅支持 sms/contacts/calls/calendar）；请改用支持的类型后重试',
    };
  }
  const confirm = arguments.length >= 2 ? confirmOverride : input.confirm;
  if (confirm !== true) {
    return {
      ok: false,
      kind,
      code: 'VALIDATION_ERROR',
      reason: 'confirm_required',
      message: '清除本机缓存失败：必须显式确认（confirm=true），且只会清理 App 本机缓存/镜像，'
        + '不会删除系统短信、联系人、通话记录或日历；请在界面确认后重试',
    };
  }
  return { ok: true, kind };
}

function normalizePermission(value) {
  if (value === true) return 'granted';
  if (value === false) return 'denied';
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'granted' || text === 'allowed' || text === 'ok') return 'granted';
    if (text === 'denied' || text === 'rejected' || text === 'deny') return 'denied';
  }
  return 'unknown';
}

module.exports = {
  KINDS,
  DEFAULT_ENABLED,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_RESULT_ITEMS,
  MAX_SEARCH_LENGTH,
  MAX_PACKAGE_LENGTH,
  MAX_QUERY_ID_LENGTH,
  PERMISSIONS,
  normalizeKind,
  isSupportedKind,
  labelFor,
  permissionFor,
  isPackageNameValid,
  isPackageAllowed,
  validateQuery,
  validateClear,
  normalizePermission,
};
