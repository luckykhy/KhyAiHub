'use strict';

/**
 * usageReport.js — 月度省钱报告纯叶子(零 IO · 确定性 · 绝不抛)。
 *
 * 价格解析由调用方注入(modelPricing 的显式价表:精确模型 > 家族正则 > provider 粗价),
 * 本叶子不读盘、不硬编码牌价。缺牌价/订阅制包月模型如实标「无牌价可比」，
 * 只要有一个不可比模型就不算省钱额 —— 不拿部分牌价对比全部实付。
 */

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function isValidMonth(month) {
  return typeof month === 'string' && MONTH_RE.test(month);
}

function _str(v) {
  return v == null ? '' : String(v);
}

function _num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 解析 `khy usage report [--month YYYY-MM]` 参数。
 * 省略 --month 时用 currentMonth(调用方传入,保持叶子确定性)。
 */
function parseReportArgs(args = [], options = {}, currentMonth = '') {
  const list = Array.isArray(args)
    ? args.map((a) => _str(a).trim()).filter(Boolean)
    : [];
  if (list[0] && list[0].toLowerCase() === 'report') {
    list.shift();
  }

  const optMonth =
    options && typeof options === 'object' && options.month != null
      ? _str(options.month).trim()
      : '';
  let month = optMonth;
  let sawFlag = false;

  for (let i = 0; i < list.length; i++) {
    const tok = list[i];
    if (tok === '--month') {
      if (sawFlag) return { valid: false, month: null, error: 'duplicate-month' };
      const val = list[i + 1];
      if (!val || val.startsWith('--')) {
        return { valid: false, month: null, error: 'missing-month-value' };
      }
      month = val;
      sawFlag = true;
      i += 1;
    } else if (tok.startsWith('--month=')) {
      if (sawFlag) return { valid: false, month: null, error: 'duplicate-month' };
      month = tok.slice('--month='.length).trim();
      sawFlag = true;
    } else {
      return { valid: false, month: null, error: 'unexpected-arg', arg: tok };
    }
  }

  if (!month && sawFlag) {
    return { valid: false, month: null, error: 'missing-month-value' };
  }
  if (!month) {
    if (!isValidMonth(currentMonth)) {
      return { valid: false, month: null, error: 'missing-month' };
    }
    month = currentMonth;
  }
  if (!isValidMonth(month)) {
    return { valid: false, month: null, error: 'bad-month' };
  }
  return { valid: true, month, error: null };
}

function _rowToComparable(row, resolvePrice) {
  const provider = _str(row.provider);
  const model = _str(row.model);
  const inputTokens = _num(row.inputTokens);
  const outputTokens = _num(row.outputTokens);
  const totalTokens = _num(row.totalTokens) || inputTokens + outputTokens;
  const requests = _num(row.requests);
  const costUSD = _num(row.costUSD);
  const cacheReadTokens = _num(row.cacheReadTokens);
  const cacheWriteTokens = _num(row.cacheWriteTokens);

  let state = 'unknown';
  let price = null;
  let via = 'none';
  let subscription = false;
  try {
    const prov = typeof resolvePrice === 'function' ? resolvePrice(provider) : null;
    if (prov && prov.state === 'flat') {
      subscription = true;
    }
    // 「直连官方牌价」按模型本身解析，与当前走哪条通道无关：订阅通道
    // (kiro/cursor/trae)调用同一模型时，按官方 token 牌价对照才有意义。
    const m = typeof resolvePrice === 'function' ? resolvePrice(model || provider) : null;
    if (m && typeof m === 'object') {
      state = _str(m.state) || 'unknown';
      price = m.price || null;
      via = m.via || 'none';
    }
    if (state === 'unknown' && subscription) {
      state = 'flat';
      via = (prov && prov.via) || 'provider';
    }
  } catch {
    state = 'unknown';
    price = null;
  }

  const hasOfficialPrice =
    (state === 'priced' || state === 'free') &&
    price &&
    Number.isFinite(Number(price.input)) &&
    Number.isFinite(Number(price.output));
  const officialUSD = hasOfficialPrice
    ? (inputTokens * Number(price.input) + outputTokens * Number(price.output)) / 1e6
    : null;

  return {
    provider,
    model,
    requests,
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUSD,
    officialUSD,
    state,
    via,
    subscription,
    comparable: !!hasOfficialPrice,
  };
}

/**
 * 汇总一个月的省钱报告。totals 来自月桶，modelRows 来自按月模型明细。
 * @param {object} input
 * @param {string} input.month YYYY-MM
 * @param {object|null} input.totals 月桶 {requests,inputTokens,outputTokens,totalTokens,cacheReadTokens,cacheWriteTokens,costUSD}
 * @param {Array|null} input.modelRows 按月模型明细数组
 * @param {function} [input.resolvePrice] (id) => {state, price, via}
 * @param {number} [input.usdToCny]
 * @param {string} [input.now] ISO 时间戳(调用方传入)
 */
function buildMonthlyReport(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const month = _str(src.month);
  const rate = _num(src.usdToCny) > 0 ? _num(src.usdToCny) : 7.25;
  const totalsRaw = src.totals && typeof src.totals === 'object' ? src.totals : {};
  const totals = {
    requests: _num(totalsRaw.requests),
    inputTokens: _num(totalsRaw.inputTokens),
    outputTokens: _num(totalsRaw.outputTokens),
    totalTokens: _num(totalsRaw.totalTokens),
    cacheReadTokens: _num(totalsRaw.cacheReadTokens),
    cacheWriteTokens: _num(totalsRaw.cacheWriteTokens),
    costUSD: _num(totalsRaw.costUSD),
  };
  totals.costCNY = totals.costUSD * rate;

  const modelRows = Array.isArray(src.modelRows)
    ? src.modelRows.filter((r) => r && typeof r === 'object')
    : [];
  const rows = modelRows
    .map((r) => {
      const row = _rowToComparable(r, src.resolvePrice);
      row.costCNY = row.costUSD * rate;
      row.officialCNY = row.officialUSD == null ? null : row.officialUSD * rate;
      return row;
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

  const hasModelBreakdown = rows.length > 0;
  const empty = totals.requests === 0 && totals.totalTokens === 0 && !hasModelBreakdown;

  const unpricedModels = rows
    .filter((r) => !r.comparable)
    .map((r) => ({ provider: r.provider, model: r.model, state: r.state }));

  const pricedRows = rows.filter((r) => r.comparable);
  const pricedOfficialCNY = pricedRows.reduce((sum, r) => sum + (r.officialCNY || 0), 0);

  let officialCNY = null;
  let savedCNY = null;
  let note = 'ok';

  if (empty) {
    note = 'empty';
  } else if (!hasModelBreakdown) {
    // 旧数据没有模型维度：不编造牌价对比，只给实付。
    note = 'no-model-breakdown';
  } else if (unpricedModels.length > 0) {
    note = 'partial-pricing';
    officialCNY = pricedOfficialCNY;
  } else {
    officialCNY = pricedOfficialCNY;
    savedCNY = officialCNY - totals.costCNY;
  }

  return {
    schemaVersion: 1,
    month,
    generatedAt: _str(src.now),
    usdToCny: rate,
    totals,
    rows,
    hasModelBreakdown,
    pricedOfficialCNY,
    officialCNY,
    actualCNY: totals.costCNY,
    savedCNY,
    unpricedModels,
    note,
  };
}

function _fmtInt(n) {
  const v = Math.round(_num(n));
  return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function _fmtCNY(n) {
  const v = _num(n);
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  return `${v < 0 ? '-' : ''}¥${abs.toFixed(digits)}`;
}

function _priceStateText(row) {
  if (row.comparable) {
    const base = `牌价 ${_fmtCNY(row.officialCNY)}`;
    return row.subscription ? `${base}(订阅通道，实付不含包月费)` : base;
  }
  if (row.state === 'flat') return '无牌价可比(订阅制包月)';
  if (row.state === 'assumed') return '无牌价可比(仅粗价)';
  return '无牌价可比(未知模型)';
}

function _parseErrorText(parsed) {
  switch (parsed && parsed.error) {
    case 'bad-month':
      return '月份格式无效，请用 YYYY-MM（示例: 2026-09）。';
    case 'missing-month-value':
    case 'missing-month':
      return '缺少月份，请用 --month YYYY-MM（示例: 2026-09）。';
    case 'duplicate-month':
      return '--month 只能指定一次。';
    case 'unexpected-arg':
      return `无法识别的参数: ${_str(parsed.arg)}。用法: khy usage report --month YYYY-MM`;
    default:
      return '参数错误。用法: khy usage report --month YYYY-MM';
  }
}

function buildReportErrorText(parsed) {
  return _parseErrorText(parsed);
}

/**
 * 纯文本渲染月度报告（无 chalk，便于测试与重定向）。
 */
function renderMonthlyReport(report) {
  const r = report && typeof report === 'object' ? report : {};
  const totals = r.totals || {};
  const lines = [];
  lines.push(`  月度省钱报告 · ${_str(r.month) || '未知月份'}`);
  lines.push(
    `  用量: ${_fmtInt(totals.requests)} 次请求 · ${_fmtInt(totals.totalTokens)} tokens` +
      `(输入 ${_fmtInt(totals.inputTokens)} / 输出 ${_fmtInt(totals.outputTokens)})`
  );

  if (Array.isArray(r.rows) && r.rows.length > 0) {
    lines.push('');
    lines.push('  按模型/供应商:');
    for (const row of r.rows) {
      const label = row.provider && row.provider !== row.model
        ? `${row.model} (${row.provider})`
        : row.model || row.provider || '未知';
      lines.push(
        `    ${label}: ${_fmtInt(row.requests)} 次 · ` +
          `${_fmtInt(row.inputTokens)} 输入 / ${_fmtInt(row.outputTokens)} 输出 · ` +
          `实付 ${_fmtCNY(row.costCNY)} · ${_priceStateText(row)}`
      );
    }
  }

  lines.push('');
  if (r.note === 'empty') {
    lines.push('  该月无用量记录。');
    lines.push('  直连官方牌价应付: —');
    lines.push('  实际花费: ¥0.00');
    lines.push('  本月省下: —');
    return lines.join('\n');
  }

  if (r.note === 'no-model-breakdown') {
    lines.push('  该月无按模型明细（历史数据早于按模型记账），只能给出实际花费。');
    lines.push('  直连官方牌价应付: 无法计算（无按模型明细）');
    lines.push(`  实际花费: ${_fmtCNY(r.actualCNY)}`);
    lines.push('  本月省下: 无法计算');
    return lines.join('\n');
  }

  if (r.note === 'partial-pricing') {
    const names = (r.unpricedModels || [])
      .map((m) => (m.provider && m.provider !== m.model ? `${m.model} (${m.provider})` : m.model || m.provider))
      .filter(Boolean);
    lines.push(
      `  直连官方牌价应付: ${_fmtCNY(r.pricedOfficialCNY)}（仅可比模型，另有 ${names.length} 个无牌价可比）`
    );
    if (names.length) lines.push(`    无牌价可比模型: ${names.join(', ')}`);
    lines.push(`  实际花费: ${_fmtCNY(r.actualCNY)}`);
    lines.push('  本月省下: 无法比较（存在无牌价可比模型，不编造省钱额）');
    return lines.join('\n');
  }

  lines.push(`  直连官方牌价应付: ${_fmtCNY(r.officialCNY)}`);
  lines.push(`  实际花费: ${_fmtCNY(r.actualCNY)}`);
  if (_num(r.savedCNY) >= 0) {
    lines.push(`  本月省下: ${_fmtCNY(r.savedCNY)}`);
  } else {
    lines.push(`  本月多花: ${_fmtCNY(Math.abs(_num(r.savedCNY)))}`);
  }
  return lines.join('\n');
}

module.exports = {
  isValidMonth,
  parseReportArgs,
  buildMonthlyReport,
  renderMonthlyReport,
  buildReportErrorText,
};
