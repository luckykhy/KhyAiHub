/**
 * 反馈进化：把「踩」的原因码聚合成回答偏好，注入系统提示词。
 *
 * 三层，故意分开：
 *   1. 采集  —— messageFeedbackStore（一行一个判断，可改判）
 *   2. 归纳  —— 本文件的 deriveRules（纯函数，输入计数、输出规则，可单测）
 *   3. 注入  —— buildLearnedBlockSync（同步读快照文件，热路径零 IO 抖动）
 *
 * 为什么归纳只吃**原因码计数**、不吃用户写的自由文本：
 *   提示词是全局的（一次组装，服务所有会话）。把某个人写的补充说明拼进去，
 *   等于把他的私人内容带进别人的对话。所以自由文本只留在库里给管理员复盘，
 *   进提示词的只有「原因码 → 固定规则模板」这一条确定性通道。
 *
 * 为什么注入点要读**快照文件**而不是现查 DB：
 *   makeSystemPrompt 是每轮都走的同步热路径。同步函数里查不了 DB，也不该查。
 *   快照由点评写入 / 打开统计面板 / 定时兜底触发刷新，落在 dataHome 下，
 *   既能被人工打开核对（状态透明），也让注入路径退化成一次内存命中。
 *
 * 为什么快照落盘而不是只放内存：
 *   重启后立刻能注入，不必等第一条点评；也让「系统到底从我的反馈里学到了什么」
 *   有一个可以 cat 出来的真源。
 *
 * @pattern Strategy
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FLAG = 'KHY_FEEDBACK_EVOLVE';

// 原因码是前后端共享的枚举：前端 MessageFeedbackDialog 的选项文案与这里一一对应。
// 改这里必须同步改前端，否则用户点的标签会落成后端不认识、永远推导不出规则的孤儿码。
const REASON_CODES = Object.freeze({
  off_topic: {
    label: '答非所问',
    rule: '先正面回答用户真正问的那一点，再补充背景；不要把它替换成相邻或更宽泛的话题。',
  },
  wrong_fact: {
    label: '事实或结论有误',
    rule: '给出结论前先自查事实、数值与前提；不确定时明确标注不确定，不要用肯定的语气包装猜测。',
  },
  too_verbose: {
    label: '太啰嗦',
    rule: '默认先给结论和可执行步骤，删掉铺垫、复述与重复；需要展开时再分层补充。',
  },
  broken_code: {
    label: '代码跑不通',
    rule: '给出的代码要能被直接运行：补全依赖与导入、标出文件路径、不要用省略号代替实现。',
  },
  refused: {
    label: '该答却拒答',
    rule: '除非明确触及安全或权限边界，否则不要以「无法协助」收尾；先给出可行的替代做法。',
  },
  too_slow: {
    label: '等太久',
    rule: '需要长任务时先说清预计步骤与耗时，并把可直接交付的部分尽早给出，不要憋到最后一次性输出。',
  },
  other: {
    label: '其他',
    rule: '',
  },
});

const REASON_CODE_LIST = Object.freeze(Object.keys(REASON_CODES));

const DEFAULT_WINDOW_DAYS = 90;
const MIN_REASON_COUNT = 3;
const MAX_RULES = 6;
const SNAPSHOT_TTL_MS = 10 * 60 * 1000;
const SNAPSHOT_VERSION = 1;

let _snapshotCache = null;
let _snapshotCacheAt = 0;
let _refreshing = null;

function isEnabled(env = process.env) {
  try {
    return require('./flagRegistry').isFlagEnabled(FLAG, env || process.env);
  } catch {
    return false;
  }
}

function _snapshotPath() {
  const { getDataDir } = require('../utils/dataHome');
  return path.join(getDataDir('feedback'), 'learned-preferences.json');
}

function _readSnapshotRaw() {
  try {
    const file = _snapshotPath();
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function _writeSnapshot(snapshot) {
  try {
    const file = _snapshotPath();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 由原因码计数推导规则。纯函数：不读盘、不查库，喂什么算什么。
 *
 * @param {Record<string, number>} counts 原因码 → 出现次数
 * @param {object} [opts]
 * @param {number} [opts.minCount] 一条规则至少需要几次同类负反馈
 * @param {number} [opts.maxRules] 最多几条规则
 * @returns {Array<{code:string,label:string,count:number,text:string}>}
 */
function deriveRules(counts, opts = {}) {
  const minCount = Number(opts.minCount) > 0 ? Number(opts.minCount) : MIN_REASON_COUNT;
  const maxRules = Number(opts.maxRules) > 0 ? Number(opts.maxRules) : MAX_RULES;
  const entries = Object.entries(counts || {})
    .map(([code, count]) => ({ code, count: Number(count) || 0 }))
    .filter((item) => item.count >= minCount)
    .filter((item) => REASON_CODES[item.code] && REASON_CODES[item.code].rule)
    // 次数降序；同次数按码名排序，保证同一份计数永远推出同一份规则（可复算）。
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
    .slice(0, maxRules);

  return entries.map((item) => ({
    code: item.code,
    label: REASON_CODES[item.code].label,
    count: item.count,
    text: REASON_CODES[item.code].rule,
  }));
}

/** 规则 → 可注入的提示词段落。空规则返回空串（调用方据此逐字节不变）。 */
function buildLearnedBlock(rules) {
  const list = Array.isArray(rules) ? rules.filter((r) => r && r.text) : [];
  if (!list.length) return '';

  const lines = [
    '# 回答偏好（来自本平台用户的真实点评）',
    '',
    '下面这些不是硬规则，是同类负反馈反复出现后归纳出的偏好。与用户当次的明确指令冲突时，以当次指令为准。',
    '',
  ];
  for (const rule of list) {
    const times = Number(rule.count) || 0;
    lines.push(`- ${rule.text}（同类反馈 ${times} 次：${rule.label}）`);
  }
  return lines.join('\n');
}

/**
 * 热路径用的同步读：只读内存/快照文件，绝不查库。
 * 未开启、快照缺失、规则为空 → 返回空串，调用方拼出的提示词与改动前逐字节相同。
 */
function buildLearnedBlockSync() {
  if (!isEnabled()) return '';
  const now = Date.now();
  // 空串是合法缓存值（学到的规则被清空时），所以判空用 null 而不是 falsy，
  // 否则清空后每一轮都要重读一次快照文件。
  if (_snapshotCache !== null && now - _snapshotCacheAt < SNAPSHOT_TTL_MS) {
    return _snapshotCache;
  }
  const snapshot = _readSnapshotRaw();
  const block = snapshot ? buildLearnedBlock(snapshot.rules) : '';
  _snapshotCache = block;
  _snapshotCacheAt = now;
  return block;
}

function _resetAtOf(snapshot) {
  const raw = snapshot && snapshot.resetAt;
  const ts = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * 重算并落盘快照。点评写入后 fire-and-forget 调用；统计面板打开时也会触发。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.force] 忽略 TTL
 * @returns {Promise<object|null>} 快照；未开启时 null
 */
async function refreshSnapshot(opts = {}) {
  if (!isEnabled()) return null;
  if (_refreshing && !opts.force) return _refreshing;

  _refreshing = (async () => {
    const previous = _readSnapshotRaw();
    const resetAt = _resetAtOf(previous);
    const windowStart = Date.now() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60 * 1000;
    const since = Math.max(windowStart, resetAt);
    const days = Math.max((Date.now() - since) / (24 * 60 * 60 * 1000), 1 / 24);

    const store = require('./messageFeedbackStore');
    let counts = {};
    let degraded = '';
    try {
      counts = await store.countReasons({ days });
    } catch (err) {
      // 查库失败不写空快照：宁可继续用上一份规则，也不要把已学到的偏好抹掉。
      degraded = String((err && err.message) || 'aggregate_failed');
      return previous || null;
    }

    const rules = deriveRules(counts);
    const snapshot = {
      version: SNAPSHOT_VERSION,
      generatedAt: new Date().toISOString(),
      resetAt: resetAt ? new Date(resetAt).toISOString() : null,
      windowDays: DEFAULT_WINDOW_DAYS,
      minCount: MIN_REASON_COUNT,
      reasonCounts: counts,
      totalDown: Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0),
      rules,
      degraded,
    };
    _writeSnapshot(snapshot);
    _snapshotCache = buildLearnedBlock(rules);
    _snapshotCacheAt = Date.now();
    return snapshot;
  })();

  try {
    return await _refreshing;
  } finally {
    _refreshing = null;
  }
}

/** 状态面板读的完整视图：生效规则 + 阈值 + 上次归纳时间。 */
async function getState() {
  const enabled = isEnabled();
  const snapshot = _readSnapshotRaw();
  return {
    enabled,
    snapshotPath: _snapshotPath(),
    generatedAt: (snapshot && snapshot.generatedAt) || null,
    resetAt: (snapshot && snapshot.resetAt) || null,
    windowDays: (snapshot && snapshot.windowDays) || DEFAULT_WINDOW_DAYS,
    minCount: (snapshot && snapshot.minCount) || MIN_REASON_COUNT,
    reasonCounts: (snapshot && snapshot.reasonCounts) || {},
    totalDown: (snapshot && snapshot.totalDown) || 0,
    rules: (snapshot && Array.isArray(snapshot.rules) ? snapshot.rules : []).map((rule) => ({
      ...rule,
      label: (REASON_CODES[rule.code] && REASON_CODES[rule.code].label) || rule.label,
    })),
    block: buildLearnedBlockSync(),
  };
}

/**
 * 清空已学到的偏好并重新开始计数。
 *
 * 只删快照不够 —— 旧点评还在库里，下一次刷新会原样推导出同一批规则。
 * 所以写入 resetAt 作为水位线：之后只统计这条线之后的点评。
 */
async function reset() {
  const previous = _readSnapshotRaw() || {};
  const snapshot = {
    version: SNAPSHOT_VERSION,
    generatedAt: new Date().toISOString(),
    resetAt: new Date().toISOString(),
    windowDays: DEFAULT_WINDOW_DAYS,
    minCount: MIN_REASON_COUNT,
    reasonCounts: {},
    totalDown: 0,
    rules: [],
    degraded: '',
    note: previous.resetAt ? '再次清空' : '首次清空',
  };
  _writeSnapshot(snapshot);
  _snapshotCache = '';
  _snapshotCacheAt = Date.now();
  return snapshot;
}

module.exports = {
  FLAG,
  REASON_CODES,
  REASON_CODE_LIST,
  DEFAULT_WINDOW_DAYS,
  MIN_REASON_COUNT,
  isEnabled,
  deriveRules,
  buildLearnedBlock,
  buildLearnedBlockSync,
  refreshSnapshot,
  getState,
  reset,
  // 供测试注入/复位
  _snapshotPath,
  _invalidateCache() {
    _snapshotCache = null;
    _snapshotCacheAt = 0;
  },
};
