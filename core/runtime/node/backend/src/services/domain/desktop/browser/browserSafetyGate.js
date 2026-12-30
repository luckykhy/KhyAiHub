/**
 * browserSafetyGate.js — 浏览器操控的安全闸（T-V7，S1 观察者起步）。
 *
 * 五档：off | observe（默认）| on | ask | strict
 *   off      完全不放行操控动作（fail-closed）
 *   observe  放行 + 写台账（S1：有闸等于观察，不阻断）
 *   on       放行（预算上限照旧）
 *   ask      需要 ctx.io.approve(op) 或 env KHY_BROWSER_APPROVED=1 才放行
 *   strict   ask 的更严版本：未显式批准一律拒绝（含预算超限）
 *
 * 双约束（闭合 G-6「只数次数不限速」）：
 *   KHY_BROWSER_MAX_ACTIONS     会话内动作总数（默认 500）
 *   KHY_BROWSER_MAX_OPS_PER_10S 10 秒滑动窗口内的动作数（默认 30）
 *
 * evaluate（任意 JS）默认禁用（Q11 的安全默认），显式 KHY_BROWSER_EVALUATE=1 才开。
 *
 * 台账：works/data/khy/T1-domains/telemetry/ruleguard/browser-control.jsonl
 * （与 violations.jsonl 同目录；AGENTS.md 所说的 ruleguard 台账根，经 DATA-LOCATIONS 登记）。
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MODES = Object.freeze(['off', 'observe', 'on', 'ask', 'strict']);

const READ_OPS = new Set([
  'goto', 'screenshot', 'getText', 'getContent', 'waitFor', 'locate', 'snapshotForAI',
  'listTabs', 'switchTab', 'newTab', 'closeSession', 'getTitle', 'getUrl',
]);
const ACTUATE_OPS = new Set([
  'click', 'fill', 'type', 'press', 'scroll', 'autoScroll', 'jumpToIndex',
  'selectOption', 'actByRef', 'evaluate', 'dragAndDrop',
]);

function currentMode(env) {
  const raw = String((env || process.env || {}).KHY_BROWSER_CONTROL || '')
    .trim()
    .toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'no') {
    return 'off';
  }
  if (raw === 'on' || raw === '1' || raw === 'true' || raw === 'yes') {
    return 'on';
  }
  if (raw === 'ask') {
    return 'ask';
  }
  if (raw === 'strict') {
    return 'strict';
  }
  return 'observe';
}

function _num(env, key, fallback) {
  const n = Number((env || process.env || {})[key]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function classify(op) {
  if (READ_OPS.has(op)) {
    return 'read';
  }
  if (ACTUATE_OPS.has(op)) {
    return 'actuate';
  }
  return 'unknown';
}

function ledgerFile() {
  try {
    const { getProjectDataDir } = require('../../../../utils/dataHome');
    return path.join(getProjectDataDir('ruleguard'), 'browser-control.jsonl');
  } catch {
    return '';
  }
}

class BrowserSafetyGate {
  constructor(opts = {}) {
    this.env = opts.env || process.env;
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.approve = typeof opts.approve === 'function' ? opts.approve : opts.io && opts.io.approve;
    this._ledger = opts.ledgerFile !== undefined ? opts.ledgerFile : ledgerFile();
    this._count = 0;
    this._ops = []; // 滑动窗口时间戳
  }

  get mode() {
    return currentMode(this.env);
  }

  inspect() {
    return {
      mode: this.mode,
      actions: this._count,
      maxActions: _num(this.env, 'KHY_BROWSER_MAX_ACTIONS', 500),
      opsInWindow: this._windowCount(),
      maxOpsPer10s: _num(this.env, 'KHY_BROWSER_MAX_OPS_PER_10S', 30),
      evaluateEnabled: String(this.env.KHY_BROWSER_EVALUATE || '').trim() === '1',
    };
  }

  _windowCount() {
    const now = this.now();
    this._ops = this._ops.filter((t) => now - t <= 10_000);
    return this._ops.length;
  }

  _record(op, decision) {
    if (!this._ledger) {
      return;
    }
    try {
      fs.mkdirSync(path.dirname(this._ledger), { recursive: true });
      fs.appendFileSync(
        this._ledger,
        JSON.stringify({ at: new Date(this.now()).toISOString(), op, allow: decision.allow, mode: decision.mode, reason: decision.reason || '' }) + '\n',
        'utf8'
      );
    } catch {
      /* 台账写失败不得改变放行结果 */
    }
  }

  /**
   * @param {string} op WebBrowser 动作名
   * @param {object} [ctx] { io: { approve } } 可覆盖实例注入的 approve
   * @returns {{allow: boolean, mode: string, reason?: string, classified: string}}
   */
  authorize(op, ctx = {}) {
    const mode = this.mode;
    const classified = classify(op);
    const decide = (allow, reason) => ({ allow, mode, reason, classified });

    if (classified === 'read') {
      return decide(true);
    }

    // evaluate 默认禁用（Q11 安全默认）。
    if (op === 'evaluate' && String(this.env.KHY_BROWSER_EVALUATE || '').trim() !== '1') {
      const d = decide(false, 'KHY_BROWSER_EVALUATE 未开启（evaluate 任意 JS 默认禁用）');
      this._record(op, d);
      return d;
    }

    if (mode === 'off') {
      const d = decide(false, 'KHY_BROWSER_CONTROL=off（fail-closed）');
      this._record(op, d);
      return d;
    }

    // 预算：总数 + 滑动窗口（observe 只记录不拦）。
    const maxActions = _num(this.env, 'KHY_BROWSER_MAX_ACTIONS', 500);
    const maxOps = _num(this.env, 'KHY_BROWSER_MAX_OPS_PER_10S', 30);
    const overActions = this._count >= maxActions;
    const overOps = this._windowCount() >= maxOps;

    if ((overActions || overOps) && mode !== 'observe') {
      const d = decide(
        false,
        overActions
          ? `KHY_BROWSER_MAX_ACTIONS 超限（${this._count}/${maxActions}）`
          : `KHY_BROWSER_MAX_OPS_PER_10S 超限（${this._windowCount()}/${maxOps}）`
      );
      this._record(op, d);
      return d;
    }

    if (mode === 'ask' || mode === 'strict') {
      const approver = (ctx.io && typeof ctx.io.approve === 'function' ? ctx.io.approve : this.approve);
      const approvedByEnv = String(this.env.KHY_BROWSER_APPROVED || '').trim() === '1';
      let ok = approvedByEnv;
      if (!ok && typeof approver === 'function') {
        try {
          ok = approver({ op, mode, classified }) === true;
        } catch {
          ok = false;
        }
      }
      if (!ok) {
        const d = decide(false, mode === 'strict' ? 'strict 档未显式批准' : 'ask 档未获批准');
        this._record(op, d);
        return d;
      }
    }

    // 放行：记预算（observe 也记，样本量是毕业依据）。
    this._count += 1;
    this._ops.push(this.now());
    const d = decide(true);
    this._record(op, d);
    return d;
  }
}

module.exports = {
  MODES,
  READ_OPS,
  ACTUATE_OPS,
  classify,
  currentMode,
  BrowserSafetyGate,
};
