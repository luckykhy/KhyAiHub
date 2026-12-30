'use strict';

/**
 * routeDecisionStore.js — route-decision.jsonl 的 IO 壳（P0 观察器）。
 *
 * 为什么单独一个文件：routeTicket 是纯叶子（零 IO、确定性），落盘点必须另放一层，
 * 否则票据模块会被迫 require fs/dataHome，测试也就无法用确定性输入跑。
 *
 * 落点：<dataHome>/T1-domains/telemetry/ruleguard/route-decision.jsonl
 *   —— 与 auto-route.jsonl 同目录、同档，读的人只需看一个文件夹。
 *   env KHY_ROUTE_DECISION_FILE 可覆盖（测试注入临时路径用）。
 *
 * 门控：KHY_ROUTE_DECISION_OBSERVE（default-on，仅 0/false/off/no 关）。
 *   关 → 所有 record* 立即返回，不建目录、不写盘、不影响请求。
 *
 * 契约：任何 IO 异常都 fail-soft；观察落盘绝不影响生成。
 *
 * @module services/gateway/routeDecisionStore
 */

const fs = require('fs');
const path = require('path');

const MAX_BYTES = 4 * 1024 * 1024;
// 落地阶段真源（PROCESS-008）：P0 观察器，只记录不阻断。
// FEATURE-OWNERSHIP.json 的 executorStage 拿它与登记表比对，漂移即报。
const ROUTE_DECISION_STAGE = 'S1';

function _pid() {
  return typeof process !== 'undefined' && process.pid ? String(process.pid) : 'na';
}

function _offValues() {
  return new Set(['0', 'false', 'off', 'no']);
}

function isEnabled(env = process.env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_ROUTE_DECISION_OBSERVE', env || process.env);
  } catch {
    /* fall through */
  }
  const raw = (env || process.env).KHY_ROUTE_DECISION_OBSERVE;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  return !_offValues().has(String(raw).trim().toLowerCase());
}

let _cachedPath = '';
let _cachedPathKey = '';

function _resolveFile(env) {
  try {
    const override = env && env.KHY_ROUTE_DECISION_FILE;
    if (override && typeof override === 'string') {
      const file = path.resolve(override);
      const key = `override:${file}`;
      if (_cachedPathKey !== key) {
        _cachedPath = file;
        _cachedPathKey = key;
      }
      return file;
    }
    const { getDataDir } = require('../../utils/dataHome');
    const dir = getDataDir('ruleguard');
    const file = path.join(dir, 'route-decision.jsonl');
    if (_cachedPathKey !== `data:${file}`) {
      _cachedPath = file;
      _cachedPathKey = `data:${file}`;
    }
    return file;
  } catch {
    // dataHome 不可用（裁剪过的测试 harness）：回落到仓库根，仍不硬编码绝对路径。
    try {
      return path.resolve(
        __dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        'works',
        'data',
        'khy',
        'ruleguard',
        'route-decision.jsonl'
      );
    } catch {
      return '';
    }
  }
}

function _archiveIfNeeded(file) {
  try {
    if (!fs.existsSync(file)) {
      return;
    }
    if (fs.statSync(file).size <= MAX_BYTES) {
      return;
    }
    const keep = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean);
    const half = Math.floor(keep.length / 2);
    if (half <= 0) {
      return;
    }
    // 与 autoModelRouting 同口径：先归档最早的一半，再重写热文件；归档失败则不裁剪。
    fs.appendFileSync(file + '.archive.jsonl', keep.slice(0, half).join('\n') + '\n', 'utf8');
    fs.writeFileSync(file, keep.slice(half).join('\n') + '\n', 'utf8');
  } catch {
    /* 裁剪失败照写不拦 */
  }
}

function _append(event, env) {
  try {
    if (!isEnabled(env || process.env)) {
      return false;
    }
    const file = _resolveFile(env || process.env);
    if (!file) {
      return false;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    _archiveIfNeeded(file);
    const row = {
      pid: _pid(),
      at: Date.now(),
      ...(event && typeof event === 'object' ? event : {}),
    };
    fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 一轮的选型票据。 */
function recordDecision(ticket, extra, env) {
  try {
    const t = ticket && typeof ticket === 'object' ? ticket : {};
    return _append(
      {
        ev: 'decision',
        v: t.v || 1,
        ...t,
        ...(extra && typeof extra === 'object' ? extra : {}),
      },
      env
    );
  } catch {
    return false;
  }
}

/** 本轮最终落点（成功/失败都写）。 */
function recordOutcome(outcome, env) {
  try {
    const o = outcome && typeof outcome === 'object' ? outcome : {};
    return _append({ ev: 'outcome', ...o }, env);
  } catch {
    return false;
  }
}

/** 请求内重排（失败后换模型/换通道）。 */
function recordRerank(change, env) {
  try {
    const c = change && typeof change === 'object' ? change : {};
    return _append({ ev: 'rerank', ...c }, env);
  } catch {
    return false;
  }
}

/** 冷却作用域判定（observe/apply）；ticketId 与本轮 join。 */
function recordCooldownScope(event, env) {
  try {
    const e = event && typeof event === 'object' ? event : {};
    return _append({ ev: 'cooldown_scope', ...e }, env);
  } catch {
    return false;
  }
}

/** 展示路快照（可选：页面/Banner 每次调用 getActiveAdapter 时记录，用于展示/实际对齐率）。 */
function recordDisplay(display, env) {
  try {
    const d = display && typeof display === 'object' ? display : {};
    return _append({ ev: 'display', ...d }, env);
  } catch {
    return false;
  }
}

/** 自描述。 */
function describeRouteDecisionStore() {
  return {
    gate: 'KHY_ROUTE_DECISION_OBSERVE',
    stage: ROUTE_DECISION_STAGE,
    file: '<dataHome>/T1-domains/telemetry/ruleguard/route-decision.jsonl',
    events: ['decision', 'outcome', 'rerank', 'cooldown_scope', 'display'],
    override: 'KHY_ROUTE_DECISION_FILE',
    maxBytes: MAX_BYTES,
  };
}

module.exports = {
  MAX_BYTES,
  ROUTE_DECISION_STAGE,
  isEnabled,
  recordDecision,
  recordOutcome,
  recordRerank,
  recordCooldownScope,
  recordDisplay,
  describeRouteDecisionStore,
  _resolveFile,
};
