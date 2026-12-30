'use strict';

/**
 * claudeAuthStatus — Claude Code CLI 的「已安装 / 已认证 / 可用」区分（P1）。
 *
 * 背景（2026-12-15）：claudeAdapter.detect() 只检查 `claude` 二进制是否存在，
 * 已安装但已登出的 CLI 仍显示「可用」，真 Auto 会选中它并吃 401。
 *
 * 判据：`claude auth status` 是官方提供的**零模型调用**认证查询，输出
 *   { "loggedIn": true, "authMethod": "oauth_token", ... }
 * 本叶子只负责调用它并缓存（默认 60s），不做任何模型请求、不写盘。
 *
 * 失败/超时/老版本 CLI 不支持该子命令 → 返回 null（unknown）。调用方必须把
 * unknown 当作「不可证伪」保守处理（保持旧的二进制存在判据），绝不误杀。
 *
 * @module services/gateway/adapters/claudeAuthStatus
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;

let _cache = { at: 0, value: null, inflight: null };

function _parse(raw) {
  const text = String(raw || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return null;
  }
  try {
    const obj = JSON.parse(text.slice(start, end + 1));
    if (!obj || typeof obj !== 'object') {
      return null;
    }
    const loggedIn =
      obj.loggedIn === true ? true : obj.loggedIn === false ? false : null;
    return {
      loggedIn,
      method: String(obj.authMethod || ''),
      provider: String(obj.apiProvider || ''),
      at: Date.now(),
    };
  } catch {
    return null;
  }
}

function _fresh(force) {
  if (!force && _cache.value && Date.now() - _cache.at < CACHE_TTL_MS) {
    return _cache.value;
  }
  return undefined;
}

/**
 * 同步读取认证状态（首次约 100–500ms，之后 60s 走缓存）。
 * @param {boolean} [force]
 * @returns {{loggedIn:boolean|null, method:string, provider:string, at:number}|null}
 */
function readSync(force = false) {
  const cached = _fresh(force);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const res = spawnSync('claude', ['auth', 'status'], {
      timeout: DEFAULT_TIMEOUT_MS,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res && !res.error) {
      const parsed = _parse(res.stdout);
      if (parsed) {
        _cache = { at: Date.now(), value: parsed, inflight: null };
        return parsed;
      }
    }
  } catch {
    /* unknown */
  }
  // 失败不覆盖已有缓存（避免一次抖动把「已登录」洗成未知），也不写负缓存。
  return _cache.value || null;
}

/**
 * 异步读取认证状态（gateway init 用，避免阻塞事件循环）。
 * @param {boolean} [force]
 * @returns {Promise<{loggedIn:boolean|null, method:string, provider:string, at:number}|null>}
 */
function readAsync(force = false) {
  const cached = _fresh(force);
  if (cached !== undefined) {
    return Promise.resolve(cached);
  }
  if (_cache.inflight) {
    return _cache.inflight;
  }
  const task = new Promise((resolve) => {
    let child;
    let out = '';
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      if (value) {
        _cache = { at: Date.now(), value, inflight: null };
      } else {
        _cache.inflight = null;
      }
      resolve(value || _cache.value || null);
    };
    try {
      child = spawn('claude', ['auth', 'status'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(null);
    }, DEFAULT_TIMEOUT_MS);
    child.stdout.on('data', (d) => {
      out += String(d);
    });
    child.on('error', () => finish(null));
    child.on('close', () => finish(_parse(out)));
  });
  _cache.inflight = task;
  return task;
}

function getCached() {
  return _cache.value || null;
}

function resetCache() {
  _cache = { at: 0, value: null, inflight: null };
}

/**
 * 当前 ANTHROPIC_BASE_URL 是否指向 Khy 本机代理（自引用）。
 * 自引用的 base 会被 bridge 子进程剥离；此时 direct 模式拿到的 token 往往
 * 不是官方 Anthropic key → 必然 401。应优先走 bridge（CLI 自己的 OAuth）。
 * @param {string} raw
 * @returns {boolean}
 */
function isSelfProxyBaseUrl(raw) {
  const base = String(raw || '').trim();
  if (!base) {
    return false;
  }
  try {
    const { resolveLocalProxyBaseUrl, resolveAnthropicBaseUrl } = require('../../../utils/proxyBaseUrl');
    const candidates = [resolveLocalProxyBaseUrl(), resolveAnthropicBaseUrl()].filter(Boolean);
    const originOf = (u) => {
      try {
        const parsed = new URL(String(u).trim());
        let host = String(parsed.hostname || '').toLowerCase();
        if (host === 'localhost' || host === '::1' || host === '[::]') {
          host = '127.0.0.1';
        }
        const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
        return `${host}:${port}`;
      } catch {
        return '';
      }
    };
    const self = new Set(candidates.map(originOf).filter(Boolean));
    return self.has(originOf(base));
  } catch {
    return false;
  }
}

function isKhyProxyToken(raw) {
  return /^khy-/i.test(String(raw || '').trim());
}

/**
 * 读取 Claude CLI 自己的 settings.json 里的 env（便携版用 CLAUDE_CONFIG_DIR 指定）。
 * 只读、fail-soft。
 * @returns {object|null}
 */
function _readClaudeSettingsEnv() {
  const dir = String(
    process.env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CODE_CONFIG_DIR || ''
  ).trim();
  if (!dir) {
    return null;
  }
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    return obj && obj.env && typeof obj.env === 'object' ? obj.env : null;
  } catch {
    return null;
  }
}

/**
 * 判断 Claude CLI 的认证是否**只**依赖 Khy 本机代理：
 *   - base URL 指向本机代理（130.0.0.1:9100 等）；
 *   - 凭证是 `khy-` 前缀的代理 token（env 或 settings.json 任一来源）。
 *
 * 这种组合下：direct 会把 khy token 发给官方 Anthropic → 401；bridge 会剥掉
 * base 但保留 token → 401。两种腿都不可用，应如实标记「不可用」，而不是在
 * 真 Auto 里选中它吃 401。
 *
 * 真实 Anthropic API key（sk-ant-…）或独立 OAuth 不命中此判据。
 *
 * @param {object} [env]
 * @returns {{baseUrl:string, tokenSource:string, selfProxy:boolean, khyToken:boolean,
 *   onlyHostProxyAuth:boolean}}
 */
function resolveHostProxyAuth(env = process.env) {
  const e = env || {};
  const settings = _readClaudeSettingsEnv() || {};
  const baseUrl = String(e.ANTHROPIC_BASE_URL || settings.ANTHROPIC_BASE_URL || '').trim();
  const envToken = String(e.ANTHROPIC_AUTH_TOKEN || e.ANTHROPIC_API_KEY || '').trim();
  const settingsToken = String(
    settings.ANTHROPIC_AUTH_TOKEN || settings.ANTHROPIC_API_KEY || ''
  ).trim();
  const token = envToken || settingsToken;
  const tokenSource = envToken ? 'env' : settingsToken ? 'settings' : '';
  const selfProxy = isSelfProxyBaseUrl(baseUrl);
  const khyToken = isKhyProxyToken(token);
  return {
    baseUrl,
    tokenSource,
    selfProxy,
    khyToken,
    onlyHostProxyAuth: selfProxy && khyToken,
  };
}

module.exports = {
  readSync,
  readAsync,
  getCached,
  resetCache,
  isSelfProxyBaseUrl,
  isKhyProxyToken,
  resolveHostProxyAuth,
  _parse,
  CACHE_TTL_MS,
};
