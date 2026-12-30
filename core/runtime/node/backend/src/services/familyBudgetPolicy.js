'use strict';

/**
 * Pure daily-budget policy for family profiles.
 *
 * Budgets are advisory only. `exceeded` never means "block"; callers may use it
 * to render a warning while allowing the request to continue.
 */

const DEFAULT_WARN_RATIO = 0.8;

function _limit(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.floor(number);
}

function _ratio(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_WARN_RATIO;
  return Math.min(1, number);
}

function _dimension(used, limit, warnRatio) {
  const normalizedUsed = Math.max(0, Number(used) || 0);
  const normalizedLimit = _limit(limit);
  if (normalizedLimit === 0) {
    return { used: normalizedUsed, limit: 0, ratio: 0, state: 'unlimited' };
  }
  const ratio = normalizedUsed / normalizedLimit;
  const state = ratio >= 1 ? 'exceeded' : ratio >= warnRatio ? 'warn' : 'ok';
  return { used: normalizedUsed, limit: normalizedLimit, ratio, state };
}

function evaluateBudget({ budget, usage, warnRatio } = {}) {
  const ratio = _ratio(warnRatio === undefined ? budget && budget.warnRatio : warnRatio);
  const daily = budget && budget.daily ? budget.daily : budget || {};
  const actual = usage || {};
  let costLimit = Number(daily.costMicroUsd) || 0;
  if (costLimit <= 0 && Number(daily.dailyCostUsd) > 0) {
    costLimit = Math.round(Number(daily.dailyCostUsd) * 1_000_000);
  }
  if (costLimit <= 0 && Number(daily.usd) > 0) {
    costLimit = Math.round(Number(daily.usd) * 1_000_000);
  }
  const dimensions = {
    costUsd: _dimension(actual.costMicroUsd, costLimit, ratio),
    tokens: _dimension(actual.totalTokens, daily.tokens ?? daily.dailyTokens, ratio),
    requests: _dimension(actual.requestCount, daily.requests ?? daily.dailyRequests, ratio),
  };
  const states = Object.values(dimensions).map((item) => item.state);
  const state = states.includes('exceeded')
    ? 'exceeded'
    : states.includes('warn')
      ? 'warn'
      : 'ok';
  return {
    state,
    action: 'notify_allow',
    warnRatio: ratio,
    dimensions,
    messages: Object.entries(dimensions)
      .filter(([, item]) => item.state === 'warn' || item.state === 'exceeded')
      .map(([name, item]) => ({ dimension: name, ...item })),
  };
}

function dayKeyInTimezone(value, timeZone) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError('invalid date');
  let zone = String(timeZone || 'UTC').trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(date);
  } catch {
    zone = 'UTC';
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const byType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${byType.year}-${byType.month}-${byType.day}`;
}

module.exports = {
  DEFAULT_WARN_RATIO,
  evaluateBudget,
  dayKeyInTimezone,
};
