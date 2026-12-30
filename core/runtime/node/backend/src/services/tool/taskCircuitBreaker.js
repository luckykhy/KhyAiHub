'use strict';

/**
 * taskCircuitBreaker.js — 工具执行器外层的任务级熔断与重试分型。
 *
 * 三类失败分别处理：
 *   - 瞬时性（5xx / 网络超时 / 文件占用）：允许重试，指数退避 1s,2s,4s，上限 3 次
 *   - 同类失败（同一工具 + 同一目标 + 同一错误码连续 2 次）：立即熔断，不重试
 *   - 参数微调式重试（换引号/换分隔符/加 -f）：签名归一后视为同类，计入上限
 *
 * 三维阈值来自 agent.budget：
 *   - 尝试次数：单工具 <= maxToolAttempts (8)
 *   - 预算：token / 耗时超限中断，过半告警
 *   - 进展信号：连续 3 次调用无新文件/无新错误信息/无状态变化 -> 熔断
 *
 * 半开恢复：冷却 60s 放行一次试探调用；失败冷却翻倍。
 */

const fs = require('fs');
const path = require('path');
const { loadAgentBudget } = require('./agentBudgetConfig');

const TRANSIENT_RE = /(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EBUSY|EEXIST|timeout|timed out|超时|locked|占用|5\d\d|429|408)/i;
const PERMISSION_RE = /(EACCES|EPERM|permission denied|access denied|拒绝|权限|forbidden|401|403)/i;
const TARGET_MISSING_RE = /(ENOENT|not found|no such file|不存在|找不到|cannot find)/i;
const PARAMETER_RE = /(EINVAL|invalid|validation|参数|argument|unexpected token|unknown option|bad request|400)/i;

function _str(v) {
  return String(v == null ? '' : v).trim();
}

function failureText(result, error) {
  const r = result && typeof result === 'object' ? result : {};
  const err = error || r.error || r.message || '';
  if (typeof err === 'string') {
    return err;
  }
  if (err && typeof err === 'object') {
    return `${err.code || ''} ${err.message || ''}`.trim();
  }
  return _str(err);
}

function extractStatusCode(result, error) {
  const r = result && typeof result === 'object' ? result : {};
  const e = error && typeof error === 'object' ? error : {};
  const n = Number(r.statusCode || r.status || e.statusCode || e.status);
  return Number.isFinite(n) ? n : 0;
}

function classifyFailureCategory(result, error) {
  const status = extractStatusCode(result, error);
  const text = failureText(result, error);
  if (status === 401 || status === 403 || PERMISSION_RE.test(text)) {
    return 'permission';
  }
  if (status === 404 || TARGET_MISSING_RE.test(text)) {
    return 'target_missing';
  }
  if (status >= 500 || status === 408 || status === 429 || TRANSIENT_RE.test(text)) {
    return 'transient';
  }
  if (status === 400 || PARAMETER_RE.test(text)) {
    return 'parameter';
  }
  return 'parameter';
}

function isTransientFailure(result, error) {
  return classifyFailureCategory(result, error) === 'transient';
}

function extractErrorCode(result, error) {
  const r = result && typeof result === 'object' ? result : {};
  const e = error && typeof error === 'object' ? error : {};
  const code = _str(r.errorCode || r.code || e.code || (r.error && r.error.code));
  if (code) {
    return code.toUpperCase();
  }
  const status = extractStatusCode(result, error);
  if (status) {
    return `HTTP_${status}`;
  }
  const text = failureText(result, error).slice(0, 80).replace(/\d+/g, '#');
  return _str(text) || 'UNKNOWN';
}

/** 归一化参数：去掉引号、统一路径分隔符、剔除微调标志（-f/--force）。 */
function normalizeParamValue(v) {
  if (v == null) {
    return '';
  }
  if (typeof v === 'string') {
    return v
      .replace(/["'`]/g, '')
      .replace(/\\/g, '/')
      .replace(/(^|\s)-{1,2}(?:f|force)(?=\s|$)/gi, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }
  if (Array.isArray(v)) {
    return v.map(normalizeParamValue);
  }
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) {
      out[k] = normalizeParamValue(v[k]);
    }
    return out;
  }
  return v;
}

function extractTarget(tool, params) {
  const p = params && typeof params === 'object' ? params : {};
  return normalizeParamValue(
    p.file_path || p.filePath || p.path || p.pattern || p.target || p.url || p.command || p.cmd || ''
  );
}

function callSignature(tool, params, errorCode) {
  const p = normalizeParamValue(params);
  let body;
  try {
    body = JSON.stringify(p, Object.keys(p).sort ? Object.keys(p).sort() : undefined);
  } catch {
    body = String(p);
  }
  return `${tool}|${extractTarget(tool, params)}|${body}|${errorCode || ''}`;
}

function failureSignature(tool, params, errorCode) {
  return `${tool}|${extractTarget(tool, params)}|${errorCode || 'UNKNOWN'}`;
}

function backoffFor(attempt, baseMs) {
  const n = Math.max(0, Number(attempt) || 0);
  return (Number(baseMs) >= 0 ? Number(baseMs) : 1000) * Math.pow(2, n);
}

function _defaultRecordDir() {
  try {
    return require('../../utils/dataHome').getDataDir('circuitBreaker');
  } catch {
    return path.join(process.cwd(), '.khy', 'circuitBreaker');
  }
}

class TaskCircuitBreaker {
  constructor(opts = {}) {
    this.taskId = String(opts.taskId || 'task');
    this.budget = opts.budget || loadAgentBudget(opts.config || {});
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
    this.recordDir = opts.recordDir || _defaultRecordDir();
    this.state = 'closed'; // closed | open | half_open
    this.openedAt = 0;
    this.cooldownMs = this.budget.halfOpenCooldownMs;
    this.probeInFlight = false;

    this.failuresByTool = new Map();
    this.consecutiveBySignature = new Map();
    this.transientRetries = new Map();
    this.tokenUsage = 0;
    this.elapsedMs = 0;
    this.warnings = [];
    this.totalCalls = 0;
    this.consecutiveNoProgress = 0;

    this.lastCommand = '';
    this.lastOutput = '';
    this.lastOutputHash = '';
    this.lastErrorText = '';
    this.failureCategory = '';
    this.paths = new Set();
    this.createdFiles = new Set();
    this.seenFiles = new Set();
    this.stateMarker = 'init';
    this.records = [];
  }

  _currentCooldownMs() {
    return this.state === 'open' ? Math.max(0, this.cooldownMs - (this.now() - this.openedAt)) : 0;
  }

  getStatus() {
    return {
      taskId: this.taskId,
      state: this.state,
      cooldownMs: this.cooldownMs,
      remainingMs: this._currentCooldownMs(),
      warnings: this.warnings.slice(),
      tokenUsage: this.tokenUsage,
      elapsedMs: this.elapsedMs,
      failureCategory: this.failureCategory || 'parameter',
    };
  }

  /** 尝试次数/预算/半开状态检查。返回 {blocked, warning, probe}。 */
  beforeCall(payload = {}) {
    const now = this.now();
    const tokens = Number(payload.tokens) || 0;
    const elapsed = Number(payload.elapsedMs) || 0;
    this.tokenUsage += tokens;
    this.elapsedMs += elapsed;
    this.totalCalls += 1;
    const tool = _str(payload.tool) || 'unknown';
    const _cmd = _str(payload.command || payload.tool);
    if (_cmd) {
      this.lastCommand = _cmd;
    }

    if (payload.progress && typeof payload.progress === 'object') {
      this._noteProgress(payload.progress);
    }

    let warning = null;
    const ratio = this.budget.maxTokens > 0 ? this.tokenUsage / this.budget.maxTokens : 0;
    const timeRatio = this.budget.maxDurationMs > 0 ? this.elapsedMs / this.budget.maxDurationMs : 0;
    const maxRatio = Math.max(ratio, timeRatio);
    if (maxRatio >= 1) {
      this.trip('budget_exhausted', { tool });
      return { blocked: true, warning: null, probe: false, reason: 'budget_exhausted' };
    }
    if (maxRatio >= this.budget.warnRatio) {
      warning = `预算已使用 ${Math.round(maxRatio * 100)}%`;
      this.warnings.push(warning);
    }

    if ((this.failuresByTool.get(tool) || 0) >= this.budget.maxToolAttempts) {
      if (this.state !== 'open') {
        this.trip('attempt_budget', { tool });
      }
    }

    if (this.state === 'open') {
      if (this._currentCooldownMs() > 0) {
        return { blocked: true, warning, probe: false, reason: 'circuit_open', remainingMs: this._currentCooldownMs() };
      }
      this.state = 'half_open';
      this.probeInFlight = false;
    }
    if (this.state === 'half_open') {
      if (this.probeInFlight) {
        return { blocked: true, warning, probe: false, reason: 'half_open_probe_in_flight' };
      }
      this.probeInFlight = true;
      return { blocked: false, warning, probe: true, reason: '' };
    }
    return { blocked: false, warning, probe: false, reason: '' };
  }

  _noteProgress(progress) {
    const p = progress && typeof progress === 'object' ? progress : {};
    const newFiles = Number(p.newFiles) || 0;
    const newErrorInfo = !!p.newErrorInfo;
    const stateChanged = !!p.stateChanged;
    if (newFiles > 0 || newErrorInfo || stateChanged) {
      this.consecutiveNoProgress = 0;
    } else {
      this.consecutiveNoProgress += 1;
    }
  }

  _inferProgress(payload, result, success) {
    const tool = _str(payload.tool);
    const params = payload.params || {};
    const file = extractTarget(tool, params);
    if (file) {
      this.paths.add(file);
    }
    if (payload.progress && typeof payload.progress === 'object') {
      return;
    }
    let stateChanged = false;
    let newErrorInfo = false;
    const isWrite = /^(write|writefile|write_file|edit|editfile|edit_file|createfile|create_file)$/i.test(tool);
    if (success) {
      const outSig = _str(
        (result && typeof result === 'object' && (result.output || result.content || result.result)) ||
          `${tool}:${Object.keys(params).sort().join(',')}`
      ).slice(0, 200);
      if (isWrite && file) {
        if (!this.seenFiles.has(file)) {
          this.seenFiles.add(file);
          this.createdFiles.add(file);
          stateChanged = true;
        }
      }
      if (outSig && outSig !== this.lastOutputHash) {
        this.lastOutputHash = outSig;
        stateChanged = true;
      }
    } else {
      const errText = failureText(result).slice(0, 200);
      if (errText && errText !== this.lastErrorText) {
        this.lastErrorText = errText;
        newErrorInfo = true;
      }
    }
    if (file && this.stateMarker !== `${tool}:${file}`) {
      this.stateMarker = `${tool}:${file}`;
      if (!success) {
        stateChanged = true;
      }
    }
    if (stateChanged || newErrorInfo) {
      this.consecutiveNoProgress = 0;
    } else {
      this.consecutiveNoProgress += 1;
    }
  }

  /**
   * 记录一次调用结果，返回处置意见 {success, retry, delayMs, tripped, reason, warning}。
   */
  afterCall(payload = {}, result, error) {
    const tool = _str(payload.tool) || 'unknown';
    const params = payload.params || {};
    const res = result && typeof result === 'object' ? result : {};
    const success = error ? false : res.success !== false && !res.denied;
    this._inferProgress(payload, res, success);

    if (success) {
      this.consecutiveBySignature.set(failureSignature(tool, params, '*'), 0);
      if (this.consecutiveNoProgress >= this.budget.noProgressThreshold) {
        this.trip('no_progress', { tool });
        return {
          success: false,
          retry: false,
          delayMs: 0,
          tripped: true,
          reason: 'no_progress',
          warning: null,
        };
      }
      if (this.state === 'half_open') {
        this.probeInFlight = false;
        this.state = 'closed';
        this.cooldownMs = this.budget.halfOpenCooldownMs;
        this.resetCounters();
      }
      return { success: true, retry: false, delayMs: 0, tripped: false, warning: null };
    }

    this.lastOutput = failureText(res, error).slice(0, 400);
    const category = classifyFailureCategory(res, error);
    const code = extractErrorCode(res, error);
    this.failureCategory = category;
    const toolFailures = (this.failuresByTool.get(tool) || 0) + 1;
    this.failuresByTool.set(tool, toolFailures);

    if (category === 'transient') {
      const tries = (this.transientRetries.get(tool) || 0) + 1;
      this.transientRetries.set(tool, tries);
      if (tries > this.budget.maxTransientRetries) {
        this.trip('transient_retries', { tool });
        return {
          success: false,
          retry: false,
          delayMs: 0,
          tripped: true,
          reason: 'transient_retries',
          category,
          errorCode: code,
          warning: null,
        };
      }
      return {
        success: false,
        retry: true,
        delayMs: backoffFor(tries - 1, this.budget.backoffBaseMs),
        tripped: false,
        reason: 'transient_retry',
        category,
        errorCode: code,
        warning: null,
      };
    }

    // 同类失败：同一工具 + 同一目标 + 同一错误码（含参数微调归一）
    const sig = failureSignature(tool, params, code);
    const sameCount = (this.consecutiveBySignature.get(sig) || 0) + 1;
    this.consecutiveBySignature.set(sig, sameCount);

    if (this.state === 'half_open') {
      this.probeInFlight = false;
      this.cooldownMs = Math.min(
        this.budget.maxHalfOpenCooldownMs,
        Math.max(this.budget.halfOpenCooldownMs, this.cooldownMs * 2)
      );
      this.openedAt = this.now();
      this.state = 'open';
      this._writeRecord('half_open_probe_failed', { tool, errorCode: code });
      return {
        success: false,
        retry: false,
        delayMs: 0,
        tripped: true,
        reason: 'half_open_probe_failed',
        category,
        errorCode: code,
      };
    }

    if (sameCount >= this.budget.sameFailureThreshold) {
      this.trip('same_failure', { tool, errorCode: code });
      return {
        success: false,
        retry: false,
        delayMs: 0,
        tripped: true,
        reason: 'same_failure',
        category,
        errorCode: code,
      };
    }

    if (toolFailures >= this.budget.maxToolAttempts) {
      this.trip('attempt_budget', { tool, errorCode: code });
      return { success: false, retry: false, delayMs: 0, tripped: true, reason: 'attempt_budget', category, errorCode: code };
    }

    if (this.consecutiveNoProgress >= this.budget.noProgressThreshold) {
      this.trip('no_progress', { tool, errorCode: code });
      return { success: false, retry: false, delayMs: 0, tripped: true, reason: 'no_progress', category, errorCode: code };
    }

    return {
      success: false,
      retry: false,
      delayMs: 0,
      tripped: false,
      reason: category,
      category,
      errorCode: code,
    };
  }

  resetCounters() {
    this.failuresByTool.clear();
    this.consecutiveBySignature.clear();
    this.transientRetries.clear();
    this.consecutiveNoProgress = 0;
  }

  trip(reason, ctx = {}) {
    if (this.state !== 'open') {
      this.state = 'open';
      this.openedAt = this.now();
      this.cooldownMs = this.budget.halfOpenCooldownMs;
    }
    this.probeInFlight = false;
    return this._writeRecord(reason, ctx);
  }

  _writeRecord(reason, ctx = {}) {
    const record = {
      taskId: this.taskId,
      reason: _str(reason),
      at: new Date(this.now()).toISOString(),
      state: this.state,
      cooldownMs: this.cooldownMs,
      lastCommand: this.lastCommand,
      lastOutput: this.lastOutput,
      paths: [...this.paths],
      createdFiles: [...this.createdFiles],
      failureCategory: ['permission', 'target_missing'].includes(this.failureCategory)
        ? this.failureCategory
        : 'parameter',
      failureKind: this.failureCategory || 'parameter',
      errorCode: _str(ctx.errorCode),
      tool: _str(ctx.tool),
      failuresByTool: Object.fromEntries(this.failuresByTool),
      tokenUsage: this.tokenUsage,
      elapsedMs: this.elapsedMs,
    };
    record.cleanupHint = record.createdFiles.length
      ? `本次新建文件可清理: ${record.createdFiles.join(', ')}`
      : '本次无新建文件';
    this.records.push(record);
    try {
      fs.mkdirSync(this.recordDir, { recursive: true });
      const file = path.join(this.recordDir, `trip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`);
      fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8');
      record.file = file;
    } catch {
      /* record failure must not break loop */
    }
    return record;
  }

  /**
   * 包裹一次工具调用：预算/熔断检查 + 瞬时重试 + 半开探测。
   */
  async execute(payload, fn) {
    const gate = this.beforeCall(payload);
    if (gate.blocked) {
      return {
        success: false,
        circuitOpen: true,
        error: `任务级熔断中(${gate.reason || 'circuit_open'})`,
        circuit: this.getStatus(),
      };
    }
    let attempt = 0;
    for (;;) {
      let result;
      let error = null;
      try {
        result = await fn();
      } catch (e) {
        error = e;
        result = { success: false, error: e && e.message ? e.message : String(e), errorCode: e && e.code };
      }
      const verdict = this.afterCall(payload, result, error);
      const nowPayload = payload;
      if (verdict.retry && attempt < this.budget.maxTransientRetries) {
        if (verdict.delayMs > 0) {
          await this.sleep(verdict.delayMs);
        }
        attempt += 1;
        // 重试前不再累计 beforeCall 预算，只更新时间
        continue;
      }
      if (verdict.warning) {
        result = Object.assign({}, result, { warning: verdict.warning });
      }
      return Object.assign({}, result, {
        _breaker: {
          state: this.state,
          retry: verdict.retry,
          tripped: verdict.tripped,
          reason: verdict.reason,
          category: verdict.category || this.failureCategory,
          errorCode: verdict.errorCode || '',
          attempts: attempt + 1,
        },
      });
    }
  }
}

function formatFuseReport(record) {
  const r = record && typeof record === 'object' ? record : {};
  const lines = [
    `[任务级熔断] reason=${r.reason || 'unknown'} tool=${r.tool || '-'}`,
    `  失败分类: ${r.failureCategory || '-'}`,
    `  最后命令: ${r.lastCommand || '-'}`,
    `  最后输出: ${String(r.lastOutput || '').slice(0, 200) || '-'}`,
    `  涉及路径: ${Array.isArray(r.paths) && r.paths.length ? r.paths.join(', ') : '-'}`,
    `  本次新建文件: ${Array.isArray(r.createdFiles) && r.createdFiles.length ? r.createdFiles.join(', ') : '无'}`,
    `  冷却: ${r.cooldownMs || 0}ms (半开状态放行一次试探)`,
  ];
  if (r.file) {
    lines.push(`  运行记录: ${r.file}`);
  }
  return lines.join('\n');
}

module.exports = {
  TaskCircuitBreaker,
  classifyFailureCategory,
  isTransientFailure,
  extractErrorCode,
  normalizeParamValue,
  extractTarget,
  failureSignature,
  backoffFor,
  formatFuseReport,
};
