'use strict';

/**
 * authMethodLabel.js — 启动横幅「认证方式」按适配器求真（纯叶子）。
 *
 * ## 为什么需要这个文件
 *
 * `ink-components/App.js` 的 bannerProps 把这一项写成**字面量**：
 *   props.authMethod = 'API 密钥';
 * 而 `cli/bannerDataService.js:154-166` 与 `cli/repl/startupHeader.js:239-253`
 * **早就**按适配器分档判这个词（relay/clipboard → 中继；oauth → OAuth；
 * ollama/local → 本地；其余 → API 密钥）。三处各写一份、且横幅这一份是硬编码，
 * 于是 ollama / localLLM / relay / relay_api / clipboard / oauth 用户看到的启动横幅
 * 说自己的认证方式是「API 密钥」——自相矛盾，且把人往错的方向排障。
 *
 * 本叶子不改那两处（它们是对的），只把同一套有序分支收成一处，供横幅调用。
 * 判据顺序必须与 bannerDataService 逐字节一致，否则同一台机器上横幅和状态栏
 * 会对认证方式说出两种话。
 *
 * ## 契约
 *
 * 纯叶子：零 IO、零 require、确定性、绝不抛。非字符串入参 → 回落 'API 密钥'
 * （与 bannerDataService 的初值同）。
 *
 * @module cli/tui/utils/authMethodLabel
 */

const _OFF = new Set(['0', 'false', 'off', 'no']);

/** 门控 KHY_TUI_BANNER_AUTH_METHOD（默认开）。本地 CANON 判定，绝不抛。 */
function _enabled(env = process.env) {
  try {
    const raw = String((env && env.KHY_TUI_BANNER_AUTH_METHOD) ?? '')
      .trim()
      .toLowerCase();
    return !_OFF.has(raw);
  } catch {
    return true;
  }
}

/** bannerDataService.js:155 的初值。 */
const DEFAULT_LABEL = 'API 密钥';

/**
 * 按适配器名解析认证方式标签。
 *
 * 有序分支与 bannerDataService.js:157-163 同口径（顺序即优先级）：
 *   /relay|clipboard/i → 中继
 *   /oauth/i           → OAuth
 *   /ollama|local/i     → 本地
 *   其余                → API 密钥
 *
 * @param {*} adapterName 适配器名（任意大小写；非字符串 → 回落默认标签）
 * @param {object} [env]
 * @returns {string}
 */
function resolveAuthMethodLabel(adapterName, env = process.env) {
  if (!_enabled(env)) {
    return DEFAULT_LABEL;
  }
  let name;
  try {
    name = typeof adapterName === 'string' ? adapterName : String(adapterName ?? '');
  } catch {
    return DEFAULT_LABEL;
  }
  try {
    if (/relay|clipboard/i.test(name)) {
      return '中继';
    }
    if (/oauth/i.test(name)) {
      return 'OAuth';
    }
    if (/ollama|local/i.test(name)) {
      return '本地';
    }
  } catch {
    /* 正则异常 → 回落默认标签 */
  }
  return DEFAULT_LABEL;
}

module.exports = { resolveAuthMethodLabel, DEFAULT_LABEL };
