'use strict';

/**
 * agentBudgetConfig.js — 读取 ~/.khyquant/config.json 的 agent.budget 节。
 *
 * 路径优先走 dataHome 单一解析器（getDataHome() 即 legacy ~/.khyquant），
 * 不在此文件硬编码 os.homedir()/.khyquant。配置缺失时返回安全默认值。
 */

const fs = require('fs');
const path = require('path');

const DEFAULTS = Object.freeze({
  maxToolAttempts: 8,
  maxTokens: 200000,
  maxDurationMs: 30 * 60 * 1000,
  warnRatio: 0.5,
  maxTransientRetries: 3,
  backoffBaseMs: 1000,
  sameFailureThreshold: 2,
  noProgressThreshold: 3,
  halfOpenCooldownMs: 60000,
  maxHalfOpenCooldownMs: 600000,
});

function _num(v, fallback, min) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < (min == null ? 0 : min)) {
    return fallback;
  }
  return n;
}

function configPath(dataHome) {
  const home = dataHome || (() => {
    try {
      return require('../../utils/dataHome').getDataHome();
    } catch {
      return process.env.KHY_DATA_HOME || path.join(process.cwd(), '.khy');
    }
  })();
  return path.join(home, 'config.json');
}

function normalizeBudget(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    maxToolAttempts: _num(r.maxToolAttempts, DEFAULTS.maxToolAttempts, 1),
    maxTokens: _num(r.maxTokens, DEFAULTS.maxTokens, 1),
    maxDurationMs: _num(r.maxDurationMs, DEFAULTS.maxDurationMs, 1),
    warnRatio: Math.min(0.99, _num(r.warnRatio, DEFAULTS.warnRatio, 0.01)),
    maxTransientRetries: _num(r.maxTransientRetries, DEFAULTS.maxTransientRetries, 0),
    backoffBaseMs: _num(r.backoffBaseMs, DEFAULTS.backoffBaseMs, 0),
    sameFailureThreshold: _num(r.sameFailureThreshold, DEFAULTS.sameFailureThreshold, 1),
    noProgressThreshold: _num(r.noProgressThreshold, DEFAULTS.noProgressThreshold, 1),
    halfOpenCooldownMs: _num(r.halfOpenCooldownMs, DEFAULTS.halfOpenCooldownMs, 1),
    maxHalfOpenCooldownMs: _num(r.maxHalfOpenCooldownMs, DEFAULTS.maxHalfOpenCooldownMs, 1),
  };
}

function loadAgentBudget(opts = {}) {
  const file = opts.configPath || configPath(opts.dataHome);
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    raw = null;
  }
  const section = raw && raw.agent && typeof raw.agent === 'object' ? raw.agent.budget : null;
  return normalizeBudget(section);
}

module.exports = {
  DEFAULTS,
  configPath,
  normalizeBudget,
  loadAgentBudget,
};
