'use strict';

/**
 * Terminal capability detection — the three-bit surface shared by the Ink TUI,
 * the classic readline REPL, one-shot (`khy ai "..."`) and piped output.
 *
 * Capabilities are deliberately only:
 *   interactive — can read keys (TTY in + TTY out, not CI, not pure-text, >= 40 cols)
 *   ansi        — can render colour/escape sequences (not KHY_NO_COLOR / NO_COLOR)
 *   wide        — usable width >= 100 columns
 *
 * KHY_PLAIN=1 collapses every bit to false (pure text mode); KHY_NO_COLOR turns
 * off colour only. The plain-text reason is returned separately so callers can
 * report *why* they are not using cursor control (never silently switch).
 */

const CI_ENV_KEYS = [
  'CI',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'JENKINS_URL',
  'TF_BUILD',
  'BUILDKITE',
  'CODEBUILD_BUILD_ID',
];

function _truthy(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function _isCi(env) {
  for (const k of CI_ENV_KEYS) {
    const v = env && env[k];
    if (v == null || v === '') continue;
    const s = String(v).trim().toLowerCase();
    if (s === '0' || s === 'false' || s === 'off' || s === 'no') continue;
    return k;
  }
  return '';
}

function _cols(env, stdout) {
  const raw =
    (stdout && Number(stdout.columns)) ||
    Number(env && env.COLUMNS) ||
    80;
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 80;
}

/**
 * Pure terminal capability detection.
 * @returns {{interactive: boolean, ansi: boolean, wide: boolean}}
 */
function detectCapabilities({ env = process.env, stdout = process.stdout, stdin = process.stdin } = {}) {
  const cols = _cols(env, stdout);
  const ttyOut = !!(stdout && stdout.isTTY);
  const ttyIn = stdin == null ? ttyOut : !!stdin.isTTY;
  const plain = _truthy(env && env.KHY_PLAIN);
  const noColor = env && env.KHY_NO_COLOR != null
    ? _truthy(env.KHY_NO_COLOR)
    : env && env.NO_COLOR != null;
  const ci = !!_isCi(env);
  const interactive = !plain && !ci && ttyOut && ttyIn && cols >= 40;
  const ansi = !plain && !noColor && ttyOut && !ci && cols >= 40;
  const wide = !plain && cols >= 100;
  return { interactive, ansi, wide };
}

/**
 * Explain why stdout must stay in pure-text mode, or '' when full TUI is fine.
 * Printed verbatim by startRepl (stderr, never machine-readable stdout).
 */
function explainPlainTextMode({ env = process.env, stdout = process.stdout, stdin = process.stdin } = {}) {
  if (_truthy(env && env.KHY_PLAIN)) {
    return 'KHY_PLAIN=1 强制纯文本输出';
  }
  if (!stdout || !stdout.isTTY) {
    return '标准输出不是交互终端（重定向或管道）';
  }
  const ciKey = _isCi(env);
  if (ciKey) {
    return `检测到 CI 环境（${ciKey}）`;
  }
  const cols = _cols(env, stdout);
  if (cols < 40) {
    return `终端宽度 ${cols} 列，小于 40 列下限`;
  }
  if (stdin && !stdin.isTTY) {
    return '标准输入不是交互终端';
  }
  return '';
}

module.exports = {
  CAPABILITY_KEYS: Object.freeze(['interactive', 'ansi', 'wide']),
  CI_ENV_KEYS: Object.freeze(CI_ENV_KEYS),
  detectCapabilities,
  explainPlainTextMode,
};
