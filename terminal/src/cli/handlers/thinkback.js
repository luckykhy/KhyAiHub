'use strict';

/**
 * thinkback.js — `/thinkback` 命令薄壳:khy-native 使用回顾(对齐 Claude Code `/thinkback`)。
 *
 * 真正的「背后逻辑」(门控 + 聚合数据 → 回顾行)在纯叶子 thinkbackReport.js;本薄壳只做 IO:
 *   1. 门控 + 解析 `--days N`(默认 30);
 *   2. 取本地使用数据(tokenUsageService.getUsageHistory 按日聚合)与习惯画像
 *      (usageHabitService.getHabitSummary);
 *   3. 注入 ccFormatTokens(与 khy 其余 token 面同一 SSOT)→ 叶子构造回顾行 → 打印。
 *
 * **诚实边界(核心)**:CC 的 /thinkback 是 plugin/marketplace + 终端动画 + Statsig 门的
 * 「Year in Review」;khy **不复刻**云端/动画层,只对**本地既有使用数据**做确定性、离线、
 * 可复现的回顾——无模型也可用,绝不外发数据。数据不足 → 如实提示,绝不编造。
 *
 * 门控 KHY_THINKBACK 默认开;关 → 命令不接管(printInfo 提示后返回,镜像 handlers 家族)。
 *
 * 用法:
 *   /thinkback            (默认近 30 天)
 *   /thinkback --days 7   (近 7 天;1..365)
 *
 * `--days` 由 parseInput 捕获进 options(不在 args),故解析优先级:
 * options.days → args raw-scan(REPL 裸参数形态)。非法/缺值/超上限不再静默换默认,
 * 而是如实提示(hci-r42:此前 CLI `--days` 永不生效且静默按 30)。
 */

const { printInfo, printError } = require('../formatters');
const thinkbackReport = require('../thinkbackReport');

const _DEFAULT_DAYS = 30;
const _MAX_DAYS = 365;

/** 从 args 裸扫描 --days/-d 的值(REPL 历史形态;CLI 的值在 options 里)。 */
function _scanDaysRaw(subCommand, args) {
  const all = [subCommand, ...(Array.isArray(args) ? args : [])]
    .map((a) => String(a == null ? '' : a))
    .filter((a) => a.length > 0);
  for (let i = 0; i < all.length; i += 1) {
    const tok = all[i];
    if ((tok === '--days' || tok === '-d') && i + 1 < all.length) {
      return all[i + 1];
    }
    const m = /^--days=(.*)$/.exec(tok);
    if (m) {
      return m[1];
    }
  }
  return null;
}

/** 值 → {days, notice}:非法/缺值 → 默认 30 并留提示;超上限 → 钳到 365 并提示。 */
function _finalizeDays(raw) {
  if (raw == null) {
    return { days: _DEFAULT_DAYS, notice: null };
  }
  const text = String(raw).trim();
  if (text === '' || text === 'true') {
    return {
      days: _DEFAULT_DAYS,
      notice: `--days 缺少值(有效范围 1..${_MAX_DAYS}),按默认 ${_DEFAULT_DAYS} 天展示`,
    };
  }
  const n = Math.floor(Number(text));
  if (!Number.isFinite(n) || n < 1) {
    return {
      days: _DEFAULT_DAYS,
      notice: `--days 值「${text}」无效(有效范围 1..${_MAX_DAYS}),按默认 ${_DEFAULT_DAYS} 天展示`,
    };
  }
  if (n > _MAX_DAYS) {
    return { days: _MAX_DAYS, notice: `--days ${n} 超出上限,按 ${_MAX_DAYS} 天展示` };
  }
  return { days: n, notice: null };
}

/** 解析 --days:options.days 优先(parseInput 通道),缺则 args raw-scan。 */
function _resolveDays(subCommand, args, options) {
  const opt = options && options.days;
  if (opt !== undefined) {
    return _finalizeDays(opt === true ? 'true' : String(opt));
  }
  return _finalizeDays(_scanDaysRaw(subCommand, args));
}

/** 纯值解析(向后兼容旧调用;提示语义见 _resolveDays)。 */
function _parseDays(subCommand, args) {
  return _resolveDays(subCommand, args, {}).days;
}

/** token 格式器:注入 ccFormatTokens(fail-soft → 朴素整数串)。 */
function _tokenFormatter() {
  try {
    const { ccFormatEnabled, ccFormatTokens } = require('../ccFormat');
    if (ccFormatEnabled(process.env)) {
      return (n) => {
        const out = ccFormatTokens(Number(n));
        return out || String(Math.floor(Number(n) || 0));
      };
    }
  } catch {
    /* fail-soft */
  }
  return (n) => String(Math.floor(Number(n) || 0));
}

/**
 * @param {string} subCommand 第一个位置参数
 * @param {string[]} args 其余参数
 * @returns {Promise<boolean>}
 */
async function handleThinkback(subCommand, args = [], options = {}) {
  if (!thinkbackReport.thinkbackEnabled(process.env)) {
    printInfo('使用回顾功能已关闭(KHY_THINKBACK)。');
    return true;
  }

  const { days, notice } = _resolveDays(subCommand, args, options);
  if (notice) {
    printInfo(notice);
  }

  let history = [];
  try {
    history = require('../../../../core/runtime/node/backend/src/services/tokenUsageService').getUsageHistory(days) || [];
  } catch (e) {
    printError(`读取使用数据失败:${e && e.message ? e.message : e}`);
  }

  let habits = {};
  try {
    habits = require('../../../../core/runtime/node/backend/src/services/usageHabitService').getHabitSummary() || {};
  } catch {
    /* best-effort:习惯画像可选 */
  }

  const periodLabel = `近 ${days} 天`;
  let lines = [];
  try {
    lines = thinkbackReport.buildThinkbackReport({ history, habits, periodLabel }, process.env, {
      fmtTokens: _tokenFormatter(),
    });
  } catch (e) {
    printError(`生成使用回顾失败:${e && e.message ? e.message : e}`);
    return true;
  }

  for (const l of lines) {
    printInfo(l);
  }
  return true;
}

module.exports = { handleThinkback, _parseDays, _resolveDays };
