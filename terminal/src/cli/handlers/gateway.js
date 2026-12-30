/**
 * gateway.js — AI Gateway CLI management commands
 *
 * Provides interactive management of the AI gateway system: status,
 * configuration, relay setup, model discovery, key management,
 * and debug-prompt inspection.
 *
 * @module handlers/gateway
 */
'use strict';

// ── Imports ──

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const readline = require('readline');

const chalkModule = require('chalk');
const chalk = chalkModule.default || chalkModule;

const { PRIMARY: MODELS } = require('../../../../core/runtime/node/backend/src/constants/models');
const {
  OLLAMA_HOST: OLLAMA_HOST_DEFAULT,
  getAiBackendUrl,
} = require('../../../../core/runtime/node/backend/src/constants/serviceDefaults');
const { parseApiKeyEntries, extractPrimaryApiKey } = require('../../../../core/runtime/node/backend/src/services/apiKeyFormat');
const {
  buildGatewayManageFeatureLabel,
  buildGatewayRelayFeatureLabel,
  getFeatureFamilyPrefix,
  joinFeatureKey,
} = require('../../../../core/runtime/node/backend/src/services/featureKeyBuilder');
const _envFile = require('../../../../core/runtime/node/backend/src/services/gatewayEnvFile');
const { resolveDataPath, getLegacyDataHome } = require('../../../../core/runtime/node/backend/src/utils/dataHome');
const _sleep = require('../../../../core/runtime/node/backend/src/utils/sleep'); // single-source sleep ([MGMT-RPT-020] REQ-2026-010)
const {
  printSuccess,
  printError,
  printInfo,
  printTable,
  ICON_GATEWAY,
  stripAnsi,
  displayWidth,
  padToWidth,
  truncateToWidth,
  safeTerminalString,
} = require('../formatters');
const { truncateWidth } = require('../truncateDisplayWidthBudget');

// 模型可用性判定 / 可靠性裁剪 / 展示文案的单一真源——桌面端（Electron host）与
// 终端（CLI / Ink TUI）共用。此前终端在此内联实现、桌面端完全不判可用性，导致
// 两边「这个模型可不可选」不一致。必须早于下方各叶子的 DI 注入（它们要拿这些符号）。
const {
  STRICT_OPERATIONAL_ADAPTERS,
  shouldTreatGenerationFailureAsWarning,
  isAdapterOperational,
  _filterModelsByReliability,
  _compactReasonText,
  _isTimeoutLikeReason,
  _isAuthOrInstallLikeReason,
  _isTransientProbeLikeReason,
  _classifyHiddenReason,
  _shouldRetryProbeByDebounce,
  isVisionModel,
  plainSourceTag,
  plainConnectionTag,
  plainUpstreamTag,
} = require('../../../../core/runtime/node/backend/src/services/gateway/modelOperationality');

// 首选通道配置诊断 + 探测时限/深测缓存已随模型采集一并迁入 modelEntryCollection；
// 本文件的其它路径（handleGatewayPreferRemote 等）与各叶子 DI 仍按原名使用。
const {
  resolvePreferredAdapterIssue: _resolvePreferredAdapterIssue,
  getAdapterProbeTimeoutMs: _getAdapterProbeTimeoutMs,
  getAdapterModelListTimeoutMs: _getAdapterModelListTimeoutMs,
  _getDeepProbeCache,
  _setDeepProbeCache,
} = require('../../../../core/runtime/node/backend/src/services/gateway/modelEntryCollection');
// Model-name SSOT: relay default flows from constants/models.js
// (env RELAY_API_MODEL still overrides first).

// AI 管理台守护进程生命周期子系统已抽为同目录叶子；按同名 re-import 保契约不变（零反向依赖）。
const {
  handleGatewayManage,
  handleAiServer,
  _resolveAiManageApiBaseUrl,
  _parseIntWithMin,
} = require('./gatewayManageDaemon');

// 供应商 / API Key / 账号池 / 自定义供应商交互子系统已抽为同目录叶子；按同名 re-import 保契约不变。
// 叶子对宿主仅两处函数级回依赖（promptWithReplGuard / _resolveEnvPathForDiscoverModels）经 DI 注入，无环。
const {
  handleGatewayDiscoverModels,
  handleGatewayModels,
  handleGatewayKey,
  handleGatewayAdd,
  handleGatewayPool,
  _addCustomProviderInteractive,
  setGatewayProviderKeyPoolDeps,
} = require('./gatewayProviderKeyPool');
setGatewayProviderKeyPoolDeps({ promptWithReplGuard, _resolveEnvPathForDiscoverModels });

// AI 模型选择 / 探测 / 供应商切换子系统已抽为同目录叶子；按同名 re-import 保命令契约不变。
// require 早于下方 config-editor DI（其 setter 需 buildGatewayModelChoices/handleGatewaySelectModel 引用）；
// 叶子对宿主 24 处函数级 + STRICT_OPERATIONAL_ADAPTERS 值经 DI 注入（见下方 setGatewayModelChoicesDeps），无环。
const {
  buildGatewayModelChoices,
  applyGatewayModelSelection,
  handleGatewaySelectModel,
  buildVendorModelChoices,
  handleModelSwitchByVendor,
  getLastSelectableKeys,
  isSelectableNow,
  setGatewayModelChoicesDeps,
} = require('./gatewayModelChoices');
// 网关配置编辑子系统已抽为同目录叶子；按同名 re-import 保 handleGatewayConfig 契约不变。
// 叶子对宿主 10 处函数级回依赖经 DI 注入（含 provider-key 叶子的 _addCustomProviderInteractive），无环。
const { handleGatewayConfig, setGatewayConfigEditorDeps } = require('./gatewayConfigEditor');
setGatewayConfigEditorDeps({
  promptWithReplGuard,
  _parseJsonObject,
  _mergeJsonEnvVar,
  _removeJsonEnvVarKey,
  _safeJsonLine,
  _writeEnvMap,
  _unsetEnvKeys,
  buildGatewayModelChoices,
  handleGatewaySelectModel,
  _addCustomProviderInteractive,
});

// relay / 通道检测 / 连通测试 / 工具探测 / 采样自检子系统已抽为同目录叶子；按同名 re-import 保契约不变。
// 叶子对宿主 4 处函数级回依赖（promptWithReplGuard / _compactReasonText / _getGatewayHomeRiskSnapshot / _writeEnvMap）经 DI 注入，无环。
const {
  handleGatewayRelay,
  handleGatewayDetect,
  handleGatewayTest,
  _isGatewaySamplePromptInjected,
  _readGatewaySampleRunSummary,
  _summarizeGatewaySampleCounts,
  handleGatewayProbeTools,
  handleGatewaySample,
  setGatewayRuntimeProbesDeps,
} = require('./gatewayRuntimeProbes');
setGatewayRuntimeProbesDeps({
  promptWithReplGuard,
  _compactReasonText,
  _getGatewayHomeRiskSnapshot,
  _writeEnvMap,
});

// gateway status 展示子系统已抽为同目录叶子；按同名 re-import 保 `gateway status` 契约不变。
// 叶子对宿主 17 处函数级回依赖经 DI 注入（均为已提升的函数声明），无环。
const { handleGatewayStatus, setGatewayStatusViewDeps } = require('./gatewayStatusView');
setGatewayStatusViewDeps({
  _getGatewayHomeRiskSnapshot,
  shouldTreatGenerationFailureAsWarning,
  shouldTreatConnectivityFailureAsWarning,
  _resolvePreferredAdapterIssue,
  _appendGatewayProtocolRiskDetail,
  getGatewayDebugPromptSnapshot,
  _printGatewayStatusTable,
  _buildGatewayLanguageConsistencyText,
  _buildGatewayTraceCommandHint,
  _printLatencyAutoTuneSnapshot,
  maybeAutoSyncSwitchCenterForGateway,
  _resolvePreferredRouteSnapshot,
  _collectConfiguredEndpointObjects,
  _parseProviderFilterFromOptions,
  _filterEndpointObjectsByProvider,
  withTimeout,
  _resolveEnvPathForGateway,
  _resolveProtocolLabel,
});

// 一次性注入 model-choices 叶子的宿主回依赖（函数声明均已提升 + STRICT_OPERATIONAL_ADAPTERS 已定义于上）。
setGatewayModelChoicesDeps({
  promptWithReplGuard,
  _getDeepProbeCache,
  _setDeepProbeCache,
  _getAdapterProbeTimeoutMs,
  _getAdapterModelListTimeoutMs,
  shouldTreatGenerationFailureAsWarning,
  _compactReasonText,
  _isTimeoutLikeReason,
  _isTransientProbeLikeReason,
  _classifyHiddenReason,
  _shouldRetryProbeByDebounce,
  _formatModelSourceTag,
  _formatConnectionTag,
  _formatUpstreamTag,
  _formatVisionTag,
  _resolvePreferredAdapterIssue,
  _filterModelsByReliability,
  maybeAutoSyncSwitchCenterForGateway,
  getTokenInfoForSelection,
  askLine,
  recoverGatewayPromptInput,
  withTimeout,
  isAdapterOperational,
  persistGatewayPreference,
  STRICT_OPERATIONAL_ADAPTERS,
});
const AI_MANAGE_RUNTIME_FILE = resolveDataPath('ai_manage_runtime.json');
const AI_MANAGE_RUNTIME_FILE_LEGACY = path.join(getLegacyDataHome(), 'ai_manage_runtime.json');
const AI_MANAGE_READY_TIMEOUT_MS = Math.max(
  20000,
  parseInt(process.env.AI_MANAGE_READY_TIMEOUT_MS || '65000', 10) || 65000
);
const AI_MANAGE_HEALTH_WAIT_MS = Math.max(
  5000,
  parseInt(process.env.AI_MANAGE_HEALTH_WAIT_MS || '18000', 10) || 18000
);
const AI_MANAGE_HEALTH_POLL_MS = Math.max(
  200,
  parseInt(process.env.AI_MANAGE_HEALTH_POLL_MS || '600', 10) || 600
);
const AI_MANAGE_DAEMON_SCRIPT = path.resolve(__dirname, '../../../core/scripts/ai-manage-daemon.js');
const KHY_GATEWAY_DEBUG_PROMPT_DEFAULT_FILE = resolveDataPath(
  'logs',
  'khy_gateway_prompt_debug.log'
);

const _isPathWithin = require('../../../../core/runtime/node/backend/src/utils/isPathWithin');

function _getGatewayHomeRiskSnapshot(options = {}) {
  const activeAdapterType = String(options.activeAdapterType || '')
    .trim()
    .toLowerCase();
  const envHome = String(process.env.HOME || '').trim();
  const resolvedHome = envHome || os.homedir() || '';
  const tmpDir = String(os.tmpdir() || '').trim();
  const isTempHome = !!resolvedHome && !!tmpDir && _isPathWithin(tmpDir, resolvedHome);
  const hint = isTempHome
    ? `当前 HOME=${resolvedHome} 位于临时目录；Codex CLI 在临时 HOME 下可能出现 tls handshake eof / reconnect 假故障。`
    : '';
  const recommendation = isTempHome ? '建议改回真实用户主目录后再采样。' : '';
  return {
    homeDir: resolvedHome,
    tmpDir,
    isTempHome,
    hint,
    recommendation,
    activeAdapterAffected: activeAdapterType === 'codex',
  };
}

async function promptWithReplGuard(questions = []) {
  // When the Ink TUI owns the terminal, raw inquirer would topple the managed
  // UI (stdin stays TTY so the non-TTY guards miss it). Route through the
  // native uiPrompt bridge instead; it transparently falls back to real
  // inquirer when the TUI is inactive or a question uses an unsupported
  // feature, so classic-REPL behaviour is unchanged.
  const { isTuiActive, promptCompat } = require('../uiPrompt');
  if (isTuiActive()) {
    return await promptCompat(questions);
  }
  const inquirer = require('inquirer');
  const hadGuard = global.__KHY_INQUIRER_ACTIVE__ === true;
  global.__KHY_INQUIRER_ACTIVE__ = true;
  try {
    return await inquirer.prompt(questions);
  } finally {
    // Defer clearing the guard by one macrotask. When inquirer tears down its
    // readline it can fire a 'close' event on the REPL's readline slightly
    // after prompt() resolves; the REPL close-guard must still see the flag as
    // active, otherwise that stray close is misread as Ctrl+D and exits KHY.
    if (!hadGuard) {
      setImmediate(() => {
        global.__KHY_INQUIRER_ACTIVE__ = false;
      });
    }
  }
}

function shouldTreatConnectivityFailureAsWarning(adapterType, reasonText = '') {
  const type = String(adapterType || '').toLowerCase();
  const reason = String(reasonText || '').trim();
  if (!reason) {
    return false;
  }
  // Local inference channels should stay strict on connectivity failures.
  if (type === 'localllm' || type === 'ollama') {
    return false;
  }
  // Auth/install/configuration failures are real blockers.
  if (_isAuthOrInstallLikeReason(reason)) {
    return false;
  }
  // Timeout/process/network-like probe failures are treated as transient warnings.
  return _isTransientProbeLikeReason(reason);
}

function _formatModelSourceTag(model = {}) {
  const plain = plainSourceTag(model);
  if (!plain) {
    return '';
  }
  // 「未证实」标注(modelListTruth 的 unverified 标记):该通道无上游证据,这条只是本地猜测
  // (静态目录 / 本机扫描 / env 逗号串)。黄标签把「猜测」与「事实」在选择器里一眼分开。
  return model.unverified === true ? chalk.yellow(plain) : chalk.dim(plain);
}

function _formatConnectionTag(model = {}) {
  const plain = plainConnectionTag(model);
  if (!plain) {
    return '';
  }
  const mode = String(model.connectionMode || '')
    .trim()
    .toLowerCase();
  const map = {
    direct: chalk.cyan,
    bridge: chalk.yellow,
    proxy: chalk.dim,
    local: chalk.green,
    auto: chalk.magenta,
  };
  const paint = map[mode];
  return paint ? paint(plain) : chalk.dim(plain);
}

function _formatUpstreamTag(model = {}) {
  const plain = plainUpstreamTag(model);
  return plain ? chalk.dim(plain) : '';
}

/**
 * 为具备识图(视觉)能力的模型渲染「👁 视觉」徽章,让用户在 `/model` 列表里一眼认出
 * glm-4.6v-flash 这类视觉理解模型。判定复用单一真源 modelOperationality.isVisionModel
 * (它再复用 visionCapability.isVisionCapableModel，覆盖 GLM glm-4.6v 子串 +
 * KHY_VISION_MODELS + modern hints)。门控关 / 判不出 / 异常 → ''
 * (逐字节回退:行不含徽章)。绝不抛。
 * @param {object} model 至少含 id;可含 modality
 * @returns {string}
 */
function _formatVisionTag(model = {}) {
  return isVisionModel(model) ? chalk.magenta('视觉') : '';
}

function _normalizeGatewayStatusCellText(value) {
  return safeTerminalString(String(value || ''))
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve the terminal width the status table may occupy.
 *
 * effectiveCols() is the single source of truth for render width, but it reads
 * process.stdout.columns and falls back to a fixed 80 when the size is unknown
 * — which is exactly the case for `khy gateway status | head` (piped stdout,
 * columns === undefined). The COLUMNS env a user sets in that situation was
 * silently ignored, so a 200-column request still rendered into an 80-column
 * budget: every column collapsed to its hard minimum and the 详情 column (the
 * one carrying the real reason a channel is unusable) was truncated to 4 chars,
 * hiding it behind 「未检测...」. An explicit reading therefore wins over the
 * fallback; a real TTY / REPL keeps the rail-narrowed effectiveCols value.
 *
 * @returns {number} usable columns, floored at 33
 */
function _resolveGatewayStatusTerminalWidth() {
  const explicitCandidates = [
    process.stdout && process.stdout.columns,
    process.env.COLUMNS,
    process.env.KHY_TERM_FALLBACK_COLS,
  ];
  for (const candidate of explicitCandidates) {
    const n = Number(candidate);
    if (Number.isFinite(n) && n > 0) {
      return Math.max(33, Math.floor(n));
    }
  }
  // 洋葱下沉：终端尺寸真源已从 cli/tui/ 归位到 utils/terminal/（通用能力，
  // 非视觉皮专属）。直连逻辑侧，切断「逻辑层 → 视觉皮」的倒挂边。
  return Math.max(33, Number(require('../../../../core/runtime/node/backend/src/utils/terminal/effectiveCols').effectiveCols(80)));
}

function _buildGatewayStatusColumnWidths() {
  // Single source of truth for render width (effectiveCols degrades to full
  // terminal width in the classic REPL where the rail is off).
  const terminalWidth = _resolveGatewayStatusTerminalWidth();
  // 无框版式(与 printTable 的 minimal 默认同节奏)的固定开销 = 缩进 2 + 6 个列距 ×2。
  // 旧值 29 是按满格网格估的,而且算错了 5 列 —— 表格右边缘比终端窄 5 列。
  const fixedChars = 2 + (7 - 1) * 2; // = 14: indent + inter-column gaps
  const contentBudget = Math.max(6, terminalWidth - fixedChars);

  const preferred = [6, 14, 10, 8, 14, 14, 16];
  // 优先级列下限取 6(表头「优先级」的显示宽度):下限 4 时表头被截成 '…',
  // 一列数据顶着 '…' 表头,读者认不出这列是什么。
  const softMinimum = [6, 10, 6, 6, 10, 8, 10];
  const hardMinimum = [3, 4, 3, 3, 6, 4, 4];
  const widths = preferred.slice();
  // 详情列（index 6）最后缩减，确保其他列可见。
  // 协议列（index 5）次优先缩减。
  const shrinkOrder = [0, 2, 3, 4, 5, 1, 6];

  const sumWidths = () => widths.reduce((sum, w) => sum + w, 0);
  const shrinkToMinimum = (minSet) => {
    let total = sumWidths();
    for (const idx of shrinkOrder) {
      if (total <= contentBudget) {
        break;
      }
      const canShrink = Math.max(0, widths[idx] - minSet[idx]);
      if (canShrink <= 0) {
        continue;
      }
      const delta = Math.min(canShrink, total - contentBudget);
      widths[idx] -= delta;
      total -= delta;
    }
  };

  shrinkToMinimum(softMinimum);
  shrinkToMinimum(hardMinimum);

  // Extreme narrow fallback: continue shrinking down to 1-char columns.
  let total = sumWidths();
  if (total > contentBudget) {
    for (const idx of shrinkOrder) {
      while (total > contentBudget && widths[idx] > 1) {
        widths[idx] -= 1;
        total -= 1;
      }
      if (total <= contentBudget) {
        break;
      }
    }
  }

  if (total < contentBudget) {
    // Absorb the slack into 详情, but cap the column: on a 300+ column terminal
    // an uncapped grow produces a table so wide the other six columns fall out
    // of the reading path. Leftover width stays unused instead.
    const DETAIL_MAX = 80;
    const grow = Math.min(contentBudget - total, Math.max(0, DETAIL_MAX - widths[6]));
    widths[6] += grow;
  }

  return widths;
}

function _truncatePlainByWidth(text, maxWidth) {
  const source = String(text || '');
  if (maxWidth <= 0) {
    return '';
  }
  if (displayWidth(source) <= maxWidth) {
    return source;
  }
  // Delegate to the shared width-budget leaf: the ellipsis is counted inside
  // the budget, so the truncated cell never exceeds the column width.
  return truncateWidth(source, maxWidth, (ch) => displayWidth(ch));
}

function _renderGatewayStatusCell(value, width, colorizer) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const plain = _normalizeGatewayStatusCellText(stripAnsi(String(value || '')));
  const trimmed =
    safeWidth >= 4 ? truncateToWidth(plain, safeWidth) : _truncatePlainByWidth(plain, safeWidth);
  const styled = typeof colorizer === 'function' ? colorizer(trimmed) : trimmed;
  return padToWidth(styled, safeWidth);
}

function _appendGatewayProtocolRiskDetail(detail = '', risk = null) {
  const baseDetail = String(detail || '').trim();
  if (!risk) {
    return baseDetail;
  }
  const protocolDetail = risk.risky ? '协议风险: 上游可覆盖' : '协议: KHY 优先';
  return baseDetail ? `${baseDetail} · ${protocolDetail}` : protocolDetail;
}

function _resolveGatewayDebugPromptLogFile(options = {}) {
  const explicit = String(options.file || options.logFile || '').trim();
  if (explicit) {
    return explicit;
  }
  const envFile = String(process.env.KHY_GATEWAY_DEBUG_PROMPT_FILE || '').trim();
  if (envFile) {
    return envFile;
  }
  return KHY_GATEWAY_DEBUG_PROMPT_DEFAULT_FILE;
}

function _parseGatewayPromptDebugBlock(block = '') {
  const lines = String(block || '')
    .split(/\r?\n/)
    .map((line) => String(line || '').trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return null;
  }

  const header = lines[0];
  const headerMatch = header.match(/^\[(.+?)\]\s+adapter=([^\s]+)\s+provider="([^"]*)"$/);
  const entry = {
    timestamp: headerMatch?.[1] || '',
    adapter: headerMatch?.[2] || '',
    provider: headerMatch?.[3] || '',
    hasSystem: false,
    systemLength: 0,
    promptLength: 0,
    capsuleMode: '',
    promptCapsules: [],
    capsuleReasons: [],
    systemPreview: '',
    promptPreview: '',
    raw: block,
  };

  for (const line of lines.slice(1)) {
    if (line.startsWith('system_preview=')) {
      entry.systemPreview = line.slice('system_preview='.length).trim();
      continue;
    }
    if (line.startsWith('prompt_preview=')) {
      entry.promptPreview = line.slice('prompt_preview='.length).trim();
      continue;
    }
    const tokenRegex = /([a-z_]+)=("[^"]*"|\S+)/gi;
    let match = null;
    while ((match = tokenRegex.exec(line))) {
      const key = String(match[1] || '').toLowerCase();
      const value = String(match[2] || '').replace(/^"|"$/g, '');
      if (key === 'has_system') {
        entry.hasSystem = value === '1' || value === 'true';
      }
      if (key === 'system_length') {
        entry.systemLength = Math.max(0, parseInt(value, 10) || 0);
      }
      if (key === 'prompt_length') {
        entry.promptLength = Math.max(0, parseInt(value, 10) || 0);
      }
      if (key === 'capsule_mode') {
        entry.capsuleMode = value;
      }
      if (key === 'prompt_capsules') {
        entry.promptCapsules =
          value && value !== '-'
            ? value
                .split(',')
                .map((x) => String(x || '').trim())
                .filter(Boolean)
            : [];
      }
      if (key === 'capsule_reasons') {
        entry.capsuleReasons =
          value && value !== '-'
            ? value
                .split(',')
                .map((x) => String(x || '').trim())
                .filter(Boolean)
            : [];
      }
    }
  }

  return entry;
}

function _readGatewayPromptDebugEntries(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return String(raw || '')
    .split(/\n\s*\n/g)
    .map((chunk) => _parseGatewayPromptDebugBlock(chunk))
    .filter(Boolean);
}

function _formatGatewayPromptDebugWhen(timestamp = '') {
  const text = String(timestamp || '').trim();
  if (!text) {
    return '-';
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    return text;
  }
  return new Date(parsed).toLocaleString('zh-CN', { hour12: false });
}

function getGatewayDebugPromptSnapshot(options = {}) {
  const filePath = _resolveGatewayDebugPromptLogFile(options);
  const tail = Math.min(50, _parseIntWithMin(options.tail ?? options.n, 5, 1));
  const debugEnabled = String(process.env.KHY_GATEWAY_DEBUG_PROMPT || '').trim() === '1';
  const envFile = String(process.env.KHY_GATEWAY_DEBUG_PROMPT_FILE || '').trim();
  const configured = !!String(options.file || options.logFile || '').trim() || !!envFile;
  const exists = fs.existsSync(filePath);
  const recommendedCommand = `KHY_GATEWAY_DEBUG_PROMPT=1 KHY_GATEWAY_DEBUG_PROMPT_FILE=${filePath} khy gateway status`;
  const allEntries = exists ? _readGatewayPromptDebugEntries(filePath) : [];
  const { adapterFilter, entries } = _filterGatewayPromptDebugEntries(allEntries, options);
  const shownEntries = tail > 0 ? entries.slice(-tail) : entries;
  const latest = entries.length > 0 ? entries[entries.length - 1] : null;

  return {
    ok: true,
    debugEnabled,
    fileConfigured: configured,
    file: filePath,
    exists,
    adapterFilter,
    totalEntriesCount: allEntries.length,
    entriesCount: entries.length,
    showing: shownEntries.length,
    latest: latest
      ? {
          timestamp: latest.timestamp,
          adapter: latest.adapter,
          provider: latest.provider,
          hasSystem: latest.hasSystem,
          systemLength: latest.systemLength,
          promptLength: latest.promptLength,
          capsuleMode: latest.capsuleMode,
          promptCapsules: latest.promptCapsules,
          capsuleReasons: latest.capsuleReasons,
          systemPreview: latest.systemPreview,
          promptPreview: latest.promptPreview,
        }
      : null,
    entries: shownEntries,
    recommendedCommand,
  };
}

function _buildGatewayPromptDebugEntryKey(entry = {}) {
  return [
    String(entry.timestamp || ''),
    String(entry.adapter || ''),
    String(entry.provider || ''),
    String(entry.systemLength || 0),
    String(entry.promptLength || 0),
    String(entry.promptPreview || ''),
  ].join('|');
}

function _buildGatewayPromptDebugWhyFullText(entry = {}) {
  const mode = String(entry.capsuleMode || '').trim();
  const reasons = Array.isArray(entry.capsuleReasons) ? entry.capsuleReasons : [];
  const reasonByMode = {
    forced_full: 'forceAllPromptSections=true',
    disabled_full: 'KHY_ON_DEMAND_PROMPT_SECTIONS=off',
    default_full: 'missing_user_message',
    continuation_fallback: 'continuation_turn',
    short_request_fallback: 'short_request_guard',
  };
  const expected = reasonByMode[mode];
  if (!expected) {
    return '';
  }
  if (reasons.includes(expected)) {
    return expected;
  }
  return expected || reasons[0] || '';
}

function _printGatewayPromptDebugEntries(entries = [], options = {}) {
  const showCapsules = !!(options.capsules || options['show-capsules'] || options.showCapsules);
  const showWhyFull = !!(options.whyFull || options['why-full'] || options.whyfull);
  entries.forEach((entry, index) => {
    const progress = `${index + 1}/${entries.length}`;
    console.log(
      chalk.cyan(
        `  [${progress}] ${_formatGatewayPromptDebugWhen(entry.timestamp)} · ${entry.adapter || '-'} · ${entry.provider || '-'}`
      )
    );
    console.log(
      chalk.dim(
        `    system: ${entry.systemLength} chars · has_system=${entry.hasSystem ? '1' : '0'}`
      )
    );
    console.log(chalk.dim(`    prompt: ${entry.promptLength} chars`));
    if (showCapsules) {
      const capsuleList =
        Array.isArray(entry.promptCapsules) && entry.promptCapsules.length > 0
          ? entry.promptCapsules.join(', ')
          : '(none)';
      const reasonList =
        Array.isArray(entry.capsuleReasons) && entry.capsuleReasons.length > 0
          ? entry.capsuleReasons.join(', ')
          : '(none)';
      console.log(chalk.dim(`    capsule_mode: ${entry.capsuleMode || 'unknown'}`));
      console.log(chalk.dim(`    prompt_capsules: ${safeTerminalString(capsuleList)}`));
      console.log(chalk.dim(`    capsule_reasons: ${safeTerminalString(reasonList)}`));
    }
    const whyFullText = _buildGatewayPromptDebugWhyFullText(entry);
    if (showWhyFull && whyFullText) {
      console.log(chalk.dim(`    why_full: ${safeTerminalString(whyFullText)}`));
    }
    console.log(
      chalk.dim(`    system_preview: ${safeTerminalString(entry.systemPreview || '(empty)')}`)
    );
    console.log(
      chalk.dim(`    prompt_preview: ${safeTerminalString(entry.promptPreview || '(empty)')}`)
    );
    console.log('');
  });
}

function _parseGatewayPromptDebugIntervalMs(value, fallback = 1000) {
  const parsed = parseInt(String(value ?? fallback), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.min(10000, parsed);
}

function _parseGatewayPromptDebugCycles(value) {
  const parsed = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0;
  }
  return Math.min(100000, parsed);
}

function _normalizeGatewayPromptDebugAdapterFilter(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function _filterGatewayPromptDebugEntries(entries = [], options = {}) {
  const adapterFilter = String(options.adapter ?? options.type ?? '').trim();
  const normalizedFilter = _normalizeGatewayPromptDebugAdapterFilter(adapterFilter);
  const sourceEntries = Array.isArray(entries) ? entries : [];
  if (!normalizedFilter) {
    return {
      adapterFilter: '',
      entries: sourceEntries,
    };
  }

  return {
    adapterFilter,
    entries: sourceEntries.filter(
      (entry) => _normalizeGatewayPromptDebugAdapterFilter(entry?.adapter) === normalizedFilter
    ),
  };
}

const PROTOCOL_LABELS = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  responses: 'Responses',
  codewhisperer: 'CodeWhisperer',
  codex: 'Codex',
  'cli-stream-json': 'CLI Stream',
  'trae-native': 'Trae Native',
  direct: 'Direct',
  manual: 'Manual',
};

function _resolveProtocolLabel(adapterType) {
  try {
    const { getProtocolForAdapter } = require('../../../../core/runtime/node/backend/src/services/gateway/adapters/_protocolRegistry');
    const protocol = getProtocolForAdapter(String(adapterType || '').toLowerCase(), null, {});
    return PROTOCOL_LABELS[protocol] || protocol || '—';
  } catch {
    return '—';
  }
}

function _printGatewayStatusTable(rows = []) {
  const headers = ['优先级', '适配器', '类型', '状态', '连通', '协议', '详情'];
  const widths = _buildGatewayStatusColumnWidths();
  const GAP = '  ';
  // 无框版式:表头 + 一条细线 + 缩进列 —— 与 printTable 的 minimal 默认同一节奏。
  // 原实现手画 7 列满格 Unicode 网格,同一条 `khy gateway status` 里上半屏是网格、
  // 下半屏的 printTable 是空白分栏,眼睛先看到的是线。
  const rule =
    '  ' + '─'.repeat(widths.reduce((sum, w) => sum + w, 0) + GAP.length * (headers.length - 1));
  const rowLine = (cells) =>
    '  ' +
    cells.map((cell, i) => padToWidth(String(cell == null ? '' : cell), widths[i])).join(GAP);

  console.log(rowLine(headers.map((header, i) => _renderGatewayStatusCell(header, widths[i], chalk.cyan))));
  console.log(chalk.dim(rule));

  for (const row of rows) {
    const protocolText = row.protocol || '—';
    const protocolColor = row.protocolColor || chalk.dim;
    const cells = [
      _renderGatewayStatusCell(row.priority, widths[0]),
      _renderGatewayStatusCell(row.adapter, widths[1]),
      _renderGatewayStatusCell(row.type, widths[2]),
      _renderGatewayStatusCell(row.status.text, widths[3], row.status.color),
      _renderGatewayStatusCell(row.connectivity.text, widths[4], row.connectivity.color),
      _renderGatewayStatusCell(protocolText, widths[5], protocolColor),
      _renderGatewayStatusCell(row.detail, widths[6]),
    ];
    console.log(rowLine(cells));
  }
}

function _buildGatewayLanguageConsistencyText(summary = null) {
  if (!summary || summary.ok === false) {
    return summary?.summary || '当前尚无语言一致性摘要';
  }
  const sample = String(summary.textSample || '').trim();
  return `${summary.summary}${sample ? `；sample=${sample}` : ''}`;
}

function _buildGatewayTraceCommandHint(requestId = '') {
  const rid = String(requestId || '').trim();
  return rid ? `khy gateway trace ${rid}` : 'khy gateway trace';
}

function _printLatencyAutoTuneSnapshot() {
  try {
    const tuner = require('../../../../core/runtime/node/backend/src/services/chatLatencyAutoTuner');
    if (!tuner || typeof tuner.getAutoTuneSnapshot !== 'function') {
      return;
    }
    const runtimeIsKhy =
      String(process.env.KHY_RUNTIME_MODE || '')
        .trim()
        .toLowerCase() === 'khy';
    const profile = runtimeIsKhy ? 'khy_chat_interactive' : 'default_chat';
    const snapshot = tuner.getAutoTuneSnapshot(profile);
    const summary = snapshot && snapshot.summary ? snapshot.summary : null;
    if (!summary) {
      return;
    }
    const count = Math.max(0, parseInt(String(summary.count || 0), 10) || 0);
    if (count <= 0) {
      return;
    }

    const p50 = Math.max(0, parseInt(String(summary.p50 || 0), 10) || 0);
    const p95 = Math.max(0, parseInt(String(summary.p95 || 0), 10) || 0);
    const failures = Math.max(0, parseInt(String(summary.failureCount || 0), 10) || 0);
    const noFirst = Math.max(0, parseInt(String(summary.noFirstTokenCount || 0), 10) || 0);
    const failureRate = count > 0 ? Math.round((failures / count) * 100) : 0;
    const noFirstRate = count > 0 ? Math.round((noFirst / count) * 100) : 0;
    const preset =
      String(snapshot.lastProfile || '') === profile
        ? String(snapshot.lastPreset || '').trim() || 'pending'
        : 'pending';
    const decisionReason = String(snapshot?.lastDecision?.reason || '').trim();
    const adaptiveTag = String(snapshot?.lastDecision?.adaptiveTag || '').trim();
    const reasonSuffix = decisionReason
      ? `（${decisionReason}${adaptiveTag ? ` · ${adaptiveTag}` : ''}）`
      : '';

    const autoRaw = String(process.env.KHY_CHAT_AUTOTUNE || '')
      .trim()
      .toLowerCase();
    const autoEnabled = autoRaw
      ? !['false', '0', 'off', 'no'].includes(autoRaw)
      : profile === 'khy_chat_interactive';
    const conf = snapshot?.currentConfig || {};
    const preflightMs = Math.max(0, parseInt(String(conf.KHY_PREFLIGHT_MAX_MS || 0), 10) || 0);
    const preflightProbeMs = Math.max(
      0,
      parseInt(String(conf.KHY_PREFLIGHT_ADAPTER_TIMEOUT_MS || 0), 10) || 0
    );
    const preflightCandidates = Math.max(
      0,
      parseInt(String(conf.KHY_PREFLIGHT_MAX_CANDIDATES || 0), 10) || 0
    );
    const rateWaitMs = Math.max(
      0,
      parseInt(String(conf.GATEWAY_RATE_LIMIT_MAX_WAIT_MS || 0), 10) || 0
    );

    printInfo(
      `首包延迟统计(${profile}): P50/P95=${p50}/${p95}ms，失败率 ${failureRate}%（${failures}/${count}），无首包 ${noFirstRate}%`
    );
    printInfo(
      `自动调参状态: ${autoEnabled ? '已启用' : '已关闭'}，当前档位: ${preset}${reasonSuffix}`
    );
    printInfo(
      `自动调参参数: preflight ${preflightMs}ms / probe ${preflightProbeMs}ms / candidates ${preflightCandidates} / retry-wait ${rateWaitMs}ms`
    );
  } catch {
    /* best effort */
  }
}

async function maybeAutoSyncSwitchCenterForGateway(source = 'gateway') {
  try {
    const proxyHandlers = require('./proxy');
    if (!proxyHandlers || typeof proxyHandlers.maybeAutoSyncSwitchCenter !== 'function') {
      return null;
    }
    // switch-center 已收敛为 trae-only（windsurf 适配器退役）
    const inferredProvider = 'trae';
    return await proxyHandlers.maybeAutoSyncSwitchCenter({
      quiet: true,
      source,
      provider: process.env.SWITCH_CENTER_AUTO_PROVIDER || 'auto',
      preferredProvider: inferredProvider,
    });
  } catch {
    return null;
  }
}

// 收敛到 utils/maskToken 单一真源(逐字节委托,调用点不变)
const maskTokenValue = require('../../../../core/runtime/node/backend/src/utils/maskToken');

function parseProviderFromModelId(modelId, adapter = '') {
  const raw = String(modelId || '').trim();
  if (!raw) {
    return null;
  }

  const adapterKey = String(adapter || '')
    .trim()
    .toLowerCase();
  if (adapterKey === 'api') {
    const apiTriplet = raw.match(/^api:([a-z0-9_-]+):(.+)$/i);
    if (apiTriplet) {
      return apiTriplet[1].toLowerCase();
    }
    const providerPair = raw.match(/^([a-z0-9_-]+):(.+)$/i);
    if (providerPair) {
      return providerPair[1].toLowerCase();
    }
  }

  const generic = raw.match(/^([a-z0-9_-]+)[:/](.+)$/i);
  return generic ? generic[1].toLowerCase() : null;
}

function _resolveApiProviderLabel(providerKey = '') {
  const key = String(providerKey || '')
    .trim()
    .toLowerCase();
  if (!key) {
    return '';
  }
  const customMap = _getCustomProviderMap();
  const custom = customMap.get(key);
  if (custom?.name) {
    return custom.name;
  }
  return API_PROVIDER_DISPLAY_NAMES[key] || key;
}

function _resolvePreferredRouteSnapshot() {
  const preferredAdapter = String(process.env.GATEWAY_PREFERRED_ADAPTER || '')
    .trim()
    .toLowerCase();
  const preferredModel = String(process.env.GATEWAY_PREFERRED_MODEL || '').trim();
  if (!preferredAdapter || preferredAdapter === 'auto') {
    return null;
  }

  if (preferredAdapter === 'api') {
    const provider =
      parseProviderFromModelId(preferredModel, 'api') ||
      String(process.env.GATEWAY_API_POOL_PROVIDER || '')
        .trim()
        .toLowerCase() ||
      '';
    const modelPart = String(preferredModel || '')
      .replace(/^api:[a-z0-9_-]+:/i, '')
      .replace(/^[a-z0-9_-]+:/i, '')
      .trim();
    const providerLabel = _resolveApiProviderLabel(provider);
    const routeLabel = providerLabel
      ? `${providerLabel}/${modelPart || '(未设置模型)'}`
      : preferredModel || '(未设置模型)';
    return {
      adapter: preferredAdapter,
      model: preferredModel,
      provider,
      routeLabel,
    };
  }

  if (preferredAdapter === 'relay_api') {
    const model = preferredModel || String(process.env.RELAY_API_MODEL || '').trim();
    return {
      adapter: preferredAdapter,
      model,
      provider: 'custom',
      routeLabel: `custom/${model || '(未设置模型)'}`,
    };
  }

  return {
    adapter: preferredAdapter,
    model: preferredModel,
    provider: preferredAdapter,
    routeLabel: preferredModel ? `${preferredAdapter}/${preferredModel}` : preferredAdapter,
  };
}

const API_PROVIDER_DISPLAY_NAMES = Object.freeze({
  sensenova: 'SenseNova',
  deepseek: 'DeepSeek',
  qwen: '通义千问',
  glm: '智谱 GLM',
  doubao: '豆包',
  wenxin: '百度文心',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  trae: 'Trae API',
  relay: 'API 中转',
  codex: 'Codex API',
});

const API_PROVIDER_ENV_KEYS = Object.freeze({
  sensenova: {
    key: 'SENSENOVA_API_KEY',
    endpoint: 'SENSENOVA_API_ENDPOINT',
    defaultEndpoint: 'https://token.sensenova.cn/v1',
  },
  deepseek: {
    key: 'DEEPSEEK_API_KEY',
    endpoint: 'DEEPSEEK_API_ENDPOINT',
    defaultEndpoint: 'https://api.deepseek.com/v1',
  },
  qwen: {
    key: 'QWEN_API_KEY',
    endpoint: 'QWEN_API_ENDPOINT',
    defaultEndpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  glm: {
    key: 'GLM_API_KEY',
    endpoint: 'GLM_API_ENDPOINT',
    defaultEndpoint: 'https://open.bigmodel.cn/api/paas/v4',
  },
  doubao: {
    key: 'DOUBAO_API_KEY',
    endpoint: 'DOUBAO_API_ENDPOINT',
    defaultEndpoint: 'https://ark.cn-beijing.volces.com/api/v3',
  },
  wenxin: {
    key: 'WENXIN_API_KEY',
    endpoint: 'WENXIN_API_ENDPOINT',
    defaultEndpoint: 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop',
  },
  openai: {
    key: 'OPENAI_API_KEY',
    endpoint: 'OPENAI_API_ENDPOINT',
    defaultEndpoint: 'https://api.openai.com/v1',
  },
  anthropic: {
    key: 'ANTHROPIC_API_KEY',
    endpoint: 'ANTHROPIC_API_ENDPOINT',
    defaultEndpoint: 'https://api.anthropic.com/v1',
  },
  // Trae 使用加密原生协议（adaptive-api.trae.ai），非 OpenAI 兼容；不设 api.trae.ai 默认端点（避免 404）。
  trae: { key: 'TRAE_API_KEY', endpoint: 'TRAE_API_ENDPOINT', defaultEndpoint: '' },
  relay: { key: 'RELAY_API_KEY', endpoint: 'RELAY_API_ENDPOINT', defaultEndpoint: '' },
  codex: { key: 'CODEX_API_KEY', endpoint: 'CODEX_API_ENDPOINT', defaultEndpoint: '' },
});

// Shared env-file patcher (single source of truth, also used by the runtime
// admin API via customProviderRegistrar). The thin wrappers below preserve the
// existing call sites/signatures while delegating to the shared module.

function _parseJsonObject(raw, fallback = {}) {
  return _envFile.parseJsonObject(raw, fallback);
}

function _mergeJsonEnvVar(envKey, newEntries, _writeEnvMapUnused) {
  // 3rd arg kept for backward compat; the shared writer is self-contained.
  return _envFile.mergeJsonEnvVar(envKey, newEntries);
}

function _removeJsonEnvVarKey(envKey, keyToRemove, _writeEnvMapUnused) {
  return _envFile.removeJsonEnvVarKey(envKey, keyToRemove);
}

function _safeJsonLine(obj) {
  try {
    return JSON.stringify(obj || {});
  } catch {
    return '{}';
  }
}

function _normalizeEndpointForDisplay(raw = '') {
  const text = String(raw || '').trim();
  if (!text) {
    return '(not set)';
  }
  return text.replace(/\/+$/g, '');
}

function _getCustomProviderMap() {
  const out = new Map();
  try {
    const customRegistry = require('../../../../core/runtime/node/backend/src/services/customProviderRegistry');
    const providers = customRegistry.listProviders();
    for (const item of providers) {
      const key = String(item?.poolKey || '')
        .trim()
        .toLowerCase();
      if (!key) {
        continue;
      }
      out.set(key, {
        name: String(item?.name || '').trim() || key,
        endpoint: String(item?.endpoint || '').trim(),
        defaultModel: String(item?.defaultModel || '').trim(),
      });
    }
  } catch {
    /* best effort */
  }
  return out;
}

function _collectConfiguredEndpointRows() {
  const envDefaultModelMap = _parseJsonObject(process.env.GATEWAY_API_POOL_DEFAULT_MODEL_MAP, {});
  const customProviderMap = _getCustomProviderMap();
  const byKey = new Map(); // provider::endpoint -> row
  const keySeen = new Set(); // provider::endpoint::key

  const addEntry = (providerRaw, endpointRaw, keyRaw, sourceRaw) => {
    const provider = String(providerRaw || '')
      .trim()
      .toLowerCase();
    if (!provider) {
      return;
    }
    const endpoint = _normalizeEndpointForDisplay(endpointRaw);
    const source = String(sourceRaw || '').trim() || 'unknown';
    const keyText = String(keyRaw || '').trim();
    if (!keyText) {
      return;
    }

    const rowKey = `${provider}::${endpoint}`;
    const keySig = `${rowKey}::${keyText}`;
    if (keySeen.has(keySig)) {
      return;
    }
    keySeen.add(keySig);

    let row = byKey.get(rowKey);
    if (!row) {
      const customMeta = customProviderMap.get(provider);
      const displayName = customMeta?.name || API_PROVIDER_DISPLAY_NAMES[provider] || provider;
      const defaultModel =
        String(
          envDefaultModelMap[provider] ||
            customMeta?.defaultModel ||
            (provider === 'relay' ? process.env.RELAY_API_MODEL : '') ||
            ''
        ).trim() || '—';
      row = {
        provider,
        displayName,
        endpoint,
        defaultModel,
        keyCount: 0,
        sources: new Set(),
      };
      byKey.set(rowKey, row);
    }
    row.keyCount += 1;
    row.sources.add(source);
  };

  // 1) From api key pool file (~/.khyquant/api_keys.json)
  try {
    // Portable-aware app home; fallback to legacy path when unavailable.
    let poolFile;
    try {
      const { getAppHome } = require('../../../../core/runtime/node/backend/src/utils/dataHome');
      poolFile = path.join(getAppHome(), 'api_keys.json');
    } catch {
      poolFile = path.join(os.homedir(), '.khyquant', 'api_keys.json');
    }
    if (fs.existsSync(poolFile)) {
      const parsed = JSON.parse(fs.readFileSync(poolFile, 'utf-8'));
      const providerMap = parsed && typeof parsed === 'object' ? parsed : {};
      for (const [provider, rawEntries] of Object.entries(providerMap)) {
        const normalizedProvider = String(provider || '')
          .trim()
          .toLowerCase();
        const entries = parseApiKeyEntries(rawEntries, { endpoint: '', priority: 0, label: '' });
        for (const entry of entries) {
          addEntry(normalizedProvider, entry.endpoint, entry.key, 'api_keys.json');
        }
      }
    }
  } catch {
    /* best effort */
  }

  // 2) From env single-key / multi-key fallback
  for (const [provider, cfg] of Object.entries(API_PROVIDER_ENV_KEYS)) {
    const keyInput = process.env[cfg.key];
    if (!String(keyInput || '').trim()) {
      continue;
    }
    const endpoint = process.env[cfg.endpoint] || cfg.defaultEndpoint || '';
    const entries = parseApiKeyEntries(keyInput, { endpoint, priority: 0, label: 'env' });
    for (const entry of entries) {
      addEntry(provider, entry.endpoint || endpoint, entry.key, '.env');
    }
  }

  const rows = [...byKey.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((item) => [
      `${item.displayName}${item.displayName.toLowerCase() === item.provider ? '' : ` (${item.provider})`}`,
      item.endpoint,
      String(item.keyCount),
      item.defaultModel,
      [...item.sources].sort().join(', '),
    ]);
  return rows;
}

function _collectConfiguredEndpointObjects() {
  const envDefaultModelMap = _parseJsonObject(process.env.GATEWAY_API_POOL_DEFAULT_MODEL_MAP, {});
  const customProviderMap = _getCustomProviderMap();
  const byKey = new Map(); // provider::endpoint -> row
  const keySeen = new Set(); // provider::endpoint::key

  const addEntry = (providerRaw, endpointRaw, keyRaw, sourceRaw) => {
    const provider = String(providerRaw || '')
      .trim()
      .toLowerCase();
    if (!provider) {
      return;
    }
    const endpoint = _normalizeEndpointForDisplay(endpointRaw);
    const source = String(sourceRaw || '').trim() || 'unknown';
    const keyText = String(keyRaw || '').trim();
    if (!keyText) {
      return;
    }

    const rowKey = `${provider}::${endpoint}`;
    const keySig = `${rowKey}::${keyText}`;
    if (keySeen.has(keySig)) {
      return;
    }
    keySeen.add(keySig);

    let row = byKey.get(rowKey);
    if (!row) {
      const customMeta = customProviderMap.get(provider);
      const displayName = customMeta?.name || API_PROVIDER_DISPLAY_NAMES[provider] || provider;
      const defaultModel =
        String(
          envDefaultModelMap[provider] ||
            customMeta?.defaultModel ||
            (provider === 'relay' ? process.env.RELAY_API_MODEL : '') ||
            ''
        ).trim() || '—';
      row = {
        provider,
        displayName,
        endpoint,
        keyCount: 0,
        defaultModel,
        sources: new Set(),
      };
      byKey.set(rowKey, row);
    }
    row.keyCount += 1;
    row.sources.add(source);
  };

  try {
    // Portable-aware app home; fallback to legacy path when unavailable.
    let poolFile;
    try {
      const { getAppHome } = require('../../../../core/runtime/node/backend/src/utils/dataHome');
      poolFile = path.join(getAppHome(), 'api_keys.json');
    } catch {
      poolFile = path.join(os.homedir(), '.khyquant', 'api_keys.json');
    }
    if (fs.existsSync(poolFile)) {
      const parsed = JSON.parse(fs.readFileSync(poolFile, 'utf-8'));
      const providerMap = parsed && typeof parsed === 'object' ? parsed : {};
      for (const [provider, rawEntries] of Object.entries(providerMap)) {
        const normalizedProvider = String(provider || '')
          .trim()
          .toLowerCase();
        const entries = parseApiKeyEntries(rawEntries, { endpoint: '', priority: 0, label: '' });
        for (const entry of entries) {
          addEntry(normalizedProvider, entry.endpoint, entry.key, 'api_keys.json');
        }
      }
    }
  } catch {
    /* best effort */
  }

  // 收集代码级内置 key（_getBuiltinProviderKeys — env-var sourced）
  try {
    const pool = require('../../../../core/runtime/node/backend/src/services/apiKeyPool');
    const builtinKeys = pool._getBuiltinProviderKeys ? pool._getBuiltinProviderKeys() : {};
    for (const [provider, cfg] of Object.entries(builtinKeys)) {
      addEntry(provider, cfg.endpoint, cfg.key, 'built-in');
    }
  } catch {
    /* best effort */
  }

  for (const [provider, cfg] of Object.entries(API_PROVIDER_ENV_KEYS)) {
    const keyInput = process.env[cfg.key];
    if (!String(keyInput || '').trim()) {
      continue;
    }
    const endpoint = process.env[cfg.endpoint] || cfg.defaultEndpoint || '';
    const entries = parseApiKeyEntries(keyInput, { endpoint, priority: 0, label: 'env' });
    for (const entry of entries) {
      addEntry(provider, entry.endpoint || endpoint, entry.key, '.env');
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider))
    .map((item) => ({
      provider: item.provider,
      displayName: item.displayName,
      endpoint: item.endpoint,
      keys: item.keyCount,
      defaultModel: item.defaultModel,
      sources: [...item.sources].sort(),
    }));
}

function _parseProviderFilterFromOptions(options = {}) {
  const raw = String(options.provider || options.providers || '').trim();
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((s) =>
      String(s || '')
        .trim()
        .toLowerCase()
    )
    .filter(Boolean);
}

function _normalizeProviderToken(text = '') {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
}

function _filterEndpointObjectsByProvider(endpointObjects = [], providerFilters = []) {
  if (!Array.isArray(providerFilters) || providerFilters.length === 0) {
    return endpointObjects;
  }
  const filters = providerFilters.map(_normalizeProviderToken).filter(Boolean);
  if (filters.length === 0) {
    return endpointObjects;
  }

  return endpointObjects.filter((item) => {
    const providerKey = _normalizeProviderToken(item?.provider || '');
    const displayName = _normalizeProviderToken(item?.displayName || '');
    return filters.some((f) => providerKey.includes(f) || displayName.includes(f));
  });
}

function getPoolHint(provider) {
  if (!provider) {
    return null;
  }
  try {
    const pool = require('../../../../core/runtime/node/backend/src/services/apiKeyPool');
    pool.init();
    const entries = pool.getPoolStatus(provider);
    if (!entries || entries.length === 0) {
      return null;
    }
    const previews = entries
      .slice(0, 2)
      .map((e) => e.keyPreview)
      .join(', ');
    const more = entries.length > 2 ? ` +${entries.length - 2}` : '';
    return `池中 ${entries.length} 把 key (${previews}${more})`;
  } catch {
    return null;
  }
}

function getTokenInfoForSelection(selected) {
  const adapter = String(selected?.adapter || '').toLowerCase();
  const model = selected?.model || '';

  if (!adapter) {
    return { source: 'unknown', detail: '未知适配器' };
  }

  if (adapter === 'cursor2api') {
    try {
      const svc = require('../../../../core/runtime/node/backend/src/services/cursor2apiIntegrationService');
      const cfg = svc.loadConfig();
      const token = process.env.CURSOR2API_TOKEN || cfg.authToken || '';
      return token
        ? { source: 'CURSOR2API_TOKEN', detail: maskTokenValue(token) }
        : { source: 'CURSOR2API_TOKEN', detail: '未设置' };
    } catch {
      return { source: 'CURSOR2API_TOKEN', detail: '读取失败' };
    }
  }

  if (adapter === 'relay_api') {
    const token = process.env.RELAY_API_KEY || '';
    if (token) {
      return { source: 'RELAY_API_KEY', detail: maskTokenValue(token) };
    }
    const poolHint = getPoolHint('relay');
    return { source: 'RELAY_API_KEY', detail: poolHint || '未设置' };
  }

  if (adapter === 'api') {
    const provider = parseProviderFromModelId(model, adapter);
    const envMap = {
      sensenova: 'SENSENOVA_API_KEY',
      openai: 'OPENAI_API_KEY',
      anthropic: 'ANTHROPIC_API_KEY',
      deepseek: 'DEEPSEEK_API_KEY',
      qwen: 'QWEN_API_KEY',
      glm: 'GLM_API_KEY',
      doubao: 'DOUBAO_API_KEY',
      wenxin: 'WENXIN_API_KEY',
      trae: 'TRAE_API_KEY',
      relay: 'RELAY_API_KEY',
    };
    const envKey = provider ? envMap[provider] : null;
    if (envKey && process.env[envKey]) {
      return { source: envKey, detail: maskTokenValue(process.env[envKey]) };
    }
    const poolHint = getPoolHint(provider);
    if (provider) {
      return { source: provider, detail: poolHint || '未设置' };
    }
    return { source: 'api', detail: '该模型未包含 provider 前缀，无法定位 token' };
  }

  if (
    ['cli', 'claude', 'codex', 'cursor', 'kiro', 'trae', 'warp', 'vscode'].includes(
      adapter
    )
  ) {
    return { source: 'local-login', detail: '本地 IDE/CLI 登录态（非显式 API token）' };
  }

  if (adapter === 'ollama' || adapter === 'localllm') {
    return { source: 'local-model', detail: '本地模型通道（无需 token）' };
  }

  if (adapter === 'relay' || adapter === 'clipboard') {
    return { source: 'manual-relay', detail: '网页/剪贴板中转（无需 API token）' };
  }

  return { source: adapter, detail: '未定义 token 映射' };
}

function getSharedReadline() {
  try {
    const toolCalling = require('../../../../core/runtime/node/backend/src/services/toolCalling');
    const provider = toolCalling.getReadlineProvider ? toolCalling.getReadlineProvider() : null;
    return typeof provider === 'function' ? provider() : provider;
  } catch {
    return null;
  }
}

function askLine(promptText) {
  return new Promise((resolve) => {
    const shared = getSharedReadline();
    if (shared && typeof shared.question === 'function') {
      shared.question(promptText, (answer) => resolve(answer));
      return;
    }
    const temp = readline.createInterface({ input: process.stdin, output: process.stdout });
    temp.question(promptText, (answer) => {
      temp.close();
      resolve(answer);
    });
  });
}

function recoverGatewayPromptInput() {
  try {
    if (typeof process.stdin.setRawMode === 'function' && process.stdin.isRaw) {
      process.stdin.setRawMode(false);
    }
  } catch {
    /* ignore */
  }
  try {
    process.stdin.resume();
  } catch {
    /* ignore */
  }
}

async function withTimeout(promise, ms, label = 'operation') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}


function _resolveEnvPathsForGateway() {
  return _envFile.resolveEnvPaths();
}

function _patchEnvContent(content, envMap = {}, unsetKeys = []) {
  return _envFile.patchEnvContent(content, envMap, unsetKeys);
}

function _writeEnvPatch(envMap = {}, unsetKeys = [], options = {}) {
  return _envFile.writeEnvPatch(envMap, unsetKeys, options);
}

function persistGatewayPreference(selected) {
  // 「Auto」选择(/goal「khy 在模型列表下设置一个 auto 模型」):写 adapter=auto 哨兵并**清空**
  // GATEWAY_PREFERRED_MODEL(而非把字面 'auto' 写进 model),运行时逐请求经 autoSelectModel 自动选型。
  // 门控关时 isAutoSelection 恒 false → 走原分支(字节回退)。
  try {
    const autoSelect = require('../../../../core/runtime/node/backend/src/services/gateway/autoModelSelect');
    if (autoSelect.isEnabled() && autoSelect.isAutoSelection(selected)) {
      // ADAPTER=auto 哨兵本身即合规（RUNTIME-006 只约束「钉真实通道」），故此处保留 STRICT=true:
      // 钉选租约在 preferredAdapter==='auto' 时直接跳过(aiGatewayGenerateMethod 的 entryKey 判据),
      // 不会触发自动解钉。改它会动 auto 选型的语义,不在本次收敛范围。
      _writeEnvPatch(
        {
          GATEWAY_PREFERRED_ADAPTER: autoSelect.AUTO_SENTINEL,
          GATEWAY_PREFERRED_STRICT: 'true',
          // [DESIGN-ARCH-185] §7-⑪：四档共用同一个 auto 语义，差别只在这个档名字段。
          // 不把它写进 GATEWAY_PREFERRED_MODEL —— 那会让 autoSelectModel 的
          // `!== 'auto'` 判定与 RUNTIME-006 的钉选租约把它当成「钉了真实模型」处理。
          ...(selected && typeof selected.mode === 'string' && selected.mode
            ? { GATEWAY_ROUTING_MODE: selected.mode }
            : {}),
        },
        ['GATEWAY_PREFERRED_MODEL']
      );
      return;
    }
  } catch {
    /* fail-soft: fall through to canonical persistence */
  }
  // RUNTIME-006:钉真实通道必须同时写 STRICT=false —— 语义是「首选但不抑制级联回退」。
  // 写 'true' 会让 strictPreferredOnly 为真 → 该通道连续 2 次不可用即触发
  // aiGatewayGenerateMethod 的「钉选租约」把 .env 自动改回 adapter=auto,
  // 用户刚钉的通道被静默抹掉(事故史 codex→windsurf→windsurf→api→api→claude 的复发机制)。
  // 本命令是规则 grants 指定的唯一合法钉选入口,故此处必须产出合规值。
  const envMap = {
    GATEWAY_PREFERRED_ADAPTER: selected.adapter,
    GATEWAY_PREFERRED_STRICT: 'false',
  };
  if (selected.model) {
    envMap.GATEWAY_PREFERRED_MODEL = selected.model;
  }
  const unsetKeys = selected.model ? [] : ['GATEWAY_PREFERRED_MODEL'];
  _writeEnvPatch(envMap, unsetKeys);
}

function _resolveEnvPathForGateway() {
  const { canonicalPath } = _resolveEnvPathsForGateway();
  return canonicalPath;
}

function _resolveEnvPathForDiscoverModels() {
  const fs = require('fs');
  const path = require('path');
  const { canonicalPath } = _resolveEnvPathsForGateway();
  const candidates = [canonicalPath, path.resolve(__dirname, '../../../../.env')];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

function _writeEnvMap(envMap = {}, options = {}) {
  return _writeEnvPatch(envMap, [], options);
}

function _unsetEnvKeys(keys = [], options = {}) {
  return _writeEnvPatch({}, keys, options);
}

async function handleGatewayTuneLocal(args = [], options = {}) {
  const hw = require('../../../../core/runtime/node/backend/src/services/hardwareProfileService');
  const modeArg = String(args[0] || options.mode || 'auto')
    .trim()
    .toLowerCase();
  const mode = ['auto', 'fast', 'balanced', 'quality'].includes(modeArg) ? modeArg : 'auto';
  const apply =
    !!options.apply ||
    modeArg === 'apply' ||
    String(args[1] || '')
      .trim()
      .toLowerCase() === 'apply' ||
    String(args[1] || '')
      .trim()
      .toLowerCase() === '--apply' ||
    String(args[2] || '')
      .trim()
      .toLowerCase() === '--apply';
  const rec = hw.recommendLocalAiTuning(mode);
  const rows = Object.entries(rec.env).map(([k, v]) => [k, String(v)]);

  console.log('');
  console.log(`  ${ICON_GATEWAY} ${chalk.cyan.bold('本地 AI 智能调优')}`);
  console.log('');
  printInfo(`硬件画像: ${rec.profile}`);
  printInfo(`推荐档位: ${rec.label} (${rec.mode})`);
  printInfo(`依据: ${rec.reason}`);
  console.log('');
  printTable(['配置项', '推荐值'], rows);
  console.log('');

  if (apply) {
    const envPath = _writeEnvMap(rec.env, {});
    printSuccess(`已写入智能匹配配置: ${envPath}`);
    printInfo('新会话将自动生效；当前进程已更新环境变量');
    console.log('');
    return {
      applied: true,
      mode,
      profile: rec.profile,
      envPath,
      values: rec.env,
    };
  }

  printInfo('预览模式：未写入 .env');
  printInfo('应用命令: khy gateway tune-local ' + mode + ' apply');
  console.log('');
  return {
    applied: false,
    mode,
    profile: rec.profile,
    values: rec.env,
  };
}

async function handleGatewayPreferRemote(options = {}) {
  const asJson = !!options.json;
  const silent = !!options.silent;
  const probeOnlyAvailable = !!options.probeOnlyAvailable;
  const logInfo = (...args) => {
    if (!silent) {
      printInfo(...args);
    }
  };
  const logError = (...args) => {
    if (!silent) {
      printError(...args);
    }
  };
  const logSuccess = (...args) => {
    if (!silent) {
      printSuccess(...args);
    }
  };

  const gateway = require('../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
  if (!gateway.isInitialized()) {
    await gateway.init();
  }

  const statuses = gateway.getStatus().filter((s) => s.enabled);
  const localTypes = new Set(['localllm', 'ollama']);
  const remoteStatuses = statuses.filter((s) => {
    if (localTypes.has(String(s.type || '').toLowerCase())) {
      return false;
    }
    if (probeOnlyAvailable && !s.available) {
      return false;
    }
    return true;
  });
  if (remoteStatuses.length === 0) {
    const payload = {
      switched: false,
      selected: null,
      reason: 'no-remote-channel',
      tested: 0,
    };
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            action: 'prefer-remote',
            ...payload,
            message: '未找到远程通道（API/桥接/CLI）',
          },
          null,
          2
        )
      );
      return payload;
    }
    logError('未找到远程通道（API/桥接/CLI）');
    logInfo('可运行 khy gateway config 配置 API 或桥接通道');
    return payload;
  }

  const requestedProbeTimeoutMs = Number(options.probeTimeoutMs);
  const probeTimeoutDefaultMs =
    parseInt(process.env.KHY_MODEL_PROBE_TIMEOUT_MS || '8000', 10) || 8000;
  const probeTimeoutBaseMs = Number.isFinite(requestedProbeTimeoutMs)
    ? requestedProbeTimeoutMs
    : probeTimeoutDefaultMs;
  const probeTimeoutMs = Math.max(
    Number.isFinite(requestedProbeTimeoutMs) ? 1000 : 4000,
    probeTimeoutBaseMs
  );
  const requestedGenerationProbeTimeoutMs = Number(options.probeGenerationTimeoutMs);
  const generationProbeTimeoutDefaultMs =
    parseInt(process.env.KHY_MODEL_PROBE_GENERATION_TIMEOUT_MS || '25000', 10) || 25000;
  const generationProbeTimeoutBaseMs = Number.isFinite(requestedGenerationProbeTimeoutMs)
    ? requestedGenerationProbeTimeoutMs
    : generationProbeTimeoutDefaultMs;
  const generationProbeTimeoutMs = Math.max(probeTimeoutMs, generationProbeTimeoutBaseMs);
  if (!asJson) {
    logInfo(`探测远程通道可用性（单通道超时 ${Math.round(probeTimeoutMs / 1000)}s）...`);
  }

  const testResults = {};
  await Promise.all(
    remoteStatuses.map(async (s) => {
      const adapterType = String(s.type || '').toLowerCase();
      const requireGenerationProbe = STRICT_OPERATIONAL_ADAPTERS.has(adapterType);
      const adapterProbeTimeoutMs = _getAdapterProbeTimeoutMs(adapterType, probeTimeoutMs);
      const adapterGenerationProbeTimeoutMs = Math.max(
        adapterProbeTimeoutMs,
        generationProbeTimeoutMs
      );
      try {
        testResults[s.type] = await withTimeout(
          gateway.testAdapter(s.type, {
            quick: !requireGenerationProbe,
            timeoutMs: adapterProbeTimeoutMs,
            probeGenerationTimeoutMs: adapterGenerationProbeTimeoutMs,
          }),
          Math.max(adapterProbeTimeoutMs + 1000, adapterGenerationProbeTimeoutMs + 1000),
          `${s.type} probe`
        );
      } catch (err) {
        testResults[s.type] = {
          connectivity: {
            success: false,
            latencyMs: adapterProbeTimeoutMs,
            error: err && err.message ? err.message : 'probe failed',
          },
        };
      }
    })
  );

  const rankByAdapter = {
    api: 100,
    relay_api: 95,
    cursor2api: 90,
    cli: 85,
    claude: 80,
    codex: 78,
    cursor: 76,
    kiro: 74,
    trae: 72,
    vscode: 66,
    warp: 64,
    relay: 50,
  };

  const candidates = [];
  for (const s of remoteStatuses) {
    const test = testResults[s.type];
    if (!isAdapterOperational(s, test, STRICT_OPERATIONAL_ADAPTERS)) {
      continue;
    }

    const generationWarn = !!(
      test?.generation &&
      !test.generation.success &&
      shouldTreatGenerationFailureAsWarning(s.type)
    );
    let selectedModel = null;
    try {
      const modelListTimeoutMs = _getAdapterModelListTimeoutMs(
        s.type,
        Math.max(3000, probeTimeoutMs)
      );
      const models = await withTimeout(
        gateway.listModels(s.type),
        modelListTimeoutMs,
        `${s.type} listModels`
      );
      if (Array.isArray(models) && models.length > 0) {
        const filteredModels = _filterModelsByReliability(s, test, models).models;
        const preferred = filteredModels.find((m) => m && m.isDefault) || filteredModels[0];
        selectedModel = preferred ? preferred.id : null;
      }
    } catch {
      /* keep null */
    }

    const baseRank = Number(rankByAdapter[s.type] || 40);
    const warnPenalty = generationWarn ? 15 : 0;
    const latencyPenalty = Math.min(
      20,
      Math.round((Number(test?.connectivity?.latencyMs || 0) || 0) / 200)
    );
    const score = baseRank - warnPenalty - latencyPenalty;

    candidates.push({
      adapter: s.type,
      model: selectedModel,
      score,
      latencyMs: Number(test?.connectivity?.latencyMs || 0) || 0,
      warn: generationWarn,
      detail: generationWarn ? test?.generation?.error || 'generation warn' : '',
    });
  }

  if (candidates.length === 0) {
    const payload = {
      switched: false,
      selected: null,
      reason: 'no-operational-remote',
      tested: remoteStatuses.length,
    };
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            action: 'prefer-remote',
            ...payload,
            message: '未找到可用远程通道',
          },
          null,
          2
        )
      );
      return payload;
    }
    logError('未找到可用远程通道');
    logInfo('可运行 khy gateway status 查看失败详情，或 khy gateway config 配置 API/桥接');
    return payload;
  }

  candidates.sort((a, b) => b.score - a.score || a.latencyMs - b.latencyMs);
  const selected = candidates[0];
  persistGatewayPreference(selected);
  try {
    gateway.syncModelSwitch(selected.model || null);
  } catch {
    /* best effort */
  }
  try {
    await gateway.refreshAdapters();
  } catch {
    /* best effort */
  }

  const tokenInfo = getTokenInfoForSelection(selected);
  const payload = {
    switched: true,
    selected,
    tokenInfo,
    tested: remoteStatuses.length,
    reason: 'switched',
  };
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'prefer-remote',
          ...payload,
          fromDoctor: !!options.fromDoctor,
        },
        null,
        2
      )
    );
    return payload;
  }

  const warnText = selected.warn ? `（实测告警: ${selected.detail || 'generation warn'}）` : '';
  logSuccess(
    `已切换默认远程通道: ${selected.adapter}${selected.model ? ` · ${selected.model}` : ''}`
  );
  logInfo(`探测得分: ${selected.score} · 延迟: ${selected.latencyMs}ms ${warnText}`);
  logInfo(`Token: ${tokenInfo.source} → ${tokenInfo.detail}`);

  if (options.fromDoctor) {
    logInfo('已根据 doctor 诊断自动避开本地受限通道');
  }

  return payload;
}

async function handleGatewayDebugPrompt(args = [], options = {}) {
  const action = String(args[0] || 'show')
    .trim()
    .toLowerCase();
  const asJson = !!options.json;
  const snapshot = getGatewayDebugPromptSnapshot(options);
  const {
    debugEnabled,
    fileConfigured: configured,
    file: filePath,
    exists,
    adapterFilter,
    totalEntriesCount,
    entriesCount,
    showing,
    entries: shownEntries,
    recommendedCommand,
  } = snapshot;
  const adapterHint = adapterFilter ? `，adapter=${adapterFilter}` : '';

  if (action === 'help') {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            action: 'help',
            command: 'gateway debug-prompt',
            usage:
              'gateway debug-prompt [show|live|clear] [--tail 5] [--adapter codex] [--capsules] [--why-full] [--json] [--file /path/to/log]',
            recommendedCommand,
          },
          null,
          2
        )
      );
      return;
    }
    printInfo(
      '用法: gateway debug-prompt [show|live|clear] [--tail 5] [--adapter codex] [--capsules] [--why-full] [--json] [--file /path/to/log]'
    );
    printInfo(`建议命令: ${recommendedCommand}`);
    return;
  }

  if (action === 'live' || action === 'watch' || action === 'follow') {
    const intervalMs = _parseGatewayPromptDebugIntervalMs(
      options.interval ?? options['poll-ms'] ?? options.pollMs,
      1000
    );
    const cycles = _parseGatewayPromptDebugCycles(
      options.cycles ?? options.count ?? options.iterations
    );

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ...snapshot,
            mode: 'live',
            intervalMs,
            cycles: cycles || null,
          },
          null,
          2
        )
      );
      return;
    }

    const baselineSummary = adapterFilter
      ? `最近 ${showing}/${entriesCount} 条匹配基线记录，原始总计 ${totalEntriesCount} 条`
      : `最近 ${showing}/${entriesCount || 0} 条基线记录`;
    printInfo(
      `正在轮询 KHY prompt 调试日志（文件: ${filePath}${adapterHint}，间隔: ${intervalMs}ms，${baselineSummary}）`
    );
    printInfo(
      `实时监听方式: ${cycles > 0 ? `执行 ${cycles} 次轮询后退出` : '持续监听，按 Ctrl+C 退出'}`
    );

    const baselineEntries = snapshot.entries;
    let seenKeys = new Set(baselineEntries.map((entry) => _buildGatewayPromptDebugEntryKey(entry)));
    let seenCount = entriesCount;
    let seenTotalCount = totalEntriesCount;

    if (!configured && !exists) {
      printInfo(`当前未配置调试落盘；可直接执行: ${recommendedCommand}`);
      return;
    }

    if (!exists) {
      printInfo(
        `KHY prompt 调试日志尚未生成，监听已就绪；请先触发一次请求生成日志，建议命令: ${recommendedCommand}`
      );
    } else if (baselineEntries.length > 0) {
      printInfo(
        `正在展示当前基线记录 ${baselineEntries.length}/${entriesCount}${adapterFilter ? `（adapter=${adapterFilter}，原始总计 ${totalEntriesCount} 条）` : ''}`
      );
      console.log('');
      _printGatewayPromptDebugEntries(baselineEntries, options);
    } else {
      printInfo(
        adapterFilter
          ? `KHY prompt 调试日志已创建，但当前 adapter=${adapterFilter} 尚无匹配记录，监听将等待新请求写入: ${filePath}`
          : `KHY prompt 调试日志已创建，但当前尚无记录，监听将等待新请求写入: ${filePath}`
      );
    }

    let round = 0;
    while (cycles <= 0 || round < cycles) {
      round += 1;
      if (intervalMs > 0) {
        await _sleep(intervalMs);
      }

      const current = getGatewayDebugPromptSnapshot(options);
      const currentEntries = current.entries;

      if (current.totalEntriesCount < seenTotalCount) {
        printInfo(
          `检测到 KHY prompt 调试日志已重置（当前原始总计 ${current.totalEntriesCount} 条，上一轮 ${seenTotalCount} 条），已重建监听基线`
        );
        seenKeys = new Set();
      }

      const newEntries = currentEntries.filter(
        (entry) => !seenKeys.has(_buildGatewayPromptDebugEntryKey(entry))
      );
      if (newEntries.length > 0) {
        printInfo(
          adapterFilter
            ? `检测到新的 KHY 注入记录（新增 ${newEntries.length} 条，第 ${round}/${cycles || '∞'} 次轮询，累计匹配 ${current.entriesCount} 条，原始总计 ${current.totalEntriesCount} 条）`
            : `检测到新的 KHY 注入记录（新增 ${newEntries.length} 条，第 ${round}/${cycles || '∞'} 次轮询，累计 ${current.entriesCount} 条）`
        );
        console.log('');
        _printGatewayPromptDebugEntries(newEntries, options);
      }

      seenKeys = new Set(currentEntries.map((entry) => _buildGatewayPromptDebugEntryKey(entry)));
      seenCount = current.entriesCount;
      seenTotalCount = current.totalEntriesCount;
    }

    if (cycles > 0) {
      printInfo(
        adapterFilter
          ? `KHY prompt 实时监听已完成（轮询 ${cycles} 次，累计匹配 ${seenCount} 条记录，原始总计 ${seenTotalCount} 条）`
          : `KHY prompt 实时监听已完成（轮询 ${cycles} 次，累计 ${seenCount} 条记录）`
      );
    }
    return;
  }

  if (action === 'clear' || action === 'truncate' || action === 'reset') {
    const canCreate = configured || exists;
    if (!canCreate) {
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              cleared: false,
              reason: 'not_configured',
              file: filePath,
              recommendedCommand,
            },
            null,
            2
          )
        );
      } else {
        printInfo(`KHY prompt 调试日志未配置，当前无可清理文件: ${filePath}`);
        printInfo(`先开启落盘: ${recommendedCommand}`);
      }
      return;
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '', 'utf8');
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            cleared: true,
            file: filePath,
          },
          null,
          2
        )
      );
    } else {
      printSuccess(`已清空 KHY prompt 调试日志: ${filePath}`);
    }
    return;
  }

  if (asJson) {
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  printInfo(
    `KHY prompt 调试状态: 调试开关=${debugEnabled ? '已开启' : '未开启'}，日志路径=${exists ? '已找到' : '未找到'}，累计请求=${entriesCount}${adapterFilter ? `（adapter=${adapterFilter}，原始总计 ${totalEntriesCount} 条）` : ''}`
  );
  printInfo(`KHY prompt 调试文件: ${filePath}`);

  if (!configured && !exists) {
    printInfo(`当前未配置调试落盘；可直接执行: ${recommendedCommand}`);
    return;
  }

  if (!exists) {
    printInfo(
      `KHY prompt 调试日志尚未生成，请先执行一次实际请求后再查看；建议命令: ${recommendedCommand}`
    );
    return;
  }

  if (entriesCount === 0) {
    printInfo(
      adapterFilter
        ? `KHY prompt 调试日志已创建，但尚未发现 adapter=${adapterFilter} 的请求记录: ${filePath}`
        : `KHY prompt 调试日志已创建，但尚未写入请求记录: ${filePath}`
    );
    return;
  }

  printInfo(
    `正在展示最近 ${showing}/${entriesCount} 条 KHY 注入记录${adapterFilter ? `（adapter=${adapterFilter}，原始总计 ${totalEntriesCount} 条）` : ''}`
  );
  console.log('');
  _printGatewayPromptDebugEntries(shownEntries, options);
}

async function handleGatewayTrace(args = [], options = {}) {
  const asJson = !!options.json;
  const requestId = String(args[0] || options.requestId || '').trim();
  const traceAudit = require('../../../../core/runtime/node/backend/src/services/traceAuditService');
  if (!traceAudit || typeof traceAudit.getRequestTraceSummary !== 'function') {
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            reason: 'trace_audit_unavailable',
            summary: '审计服务未启用，无法复盘 requestId',
          },
          null,
          2
        )
      );
    } else {
      printError('审计服务未启用，无法复盘 requestId');
    }
    return;
  }

  const summary = traceAudit.getRequestTraceSummary({
    requestId: requestId || null,
    sessionId: options.sessionId || null,
    limit: options.limit || 1000,
    role: 'admin',
  });

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (!summary || summary.ok === false) {
    printInfo(summary?.summary || '暂无可复盘的 requestId');
    return;
  }

  printInfo('');
  console.log(chalk.bold('  Request Trace'));
  printTable(
    ['属性', '值'],
    [
      ['Request ID', summary.requestId || '─'],
      ['Session ID', summary.sessionId || '─'],
      ['链路摘要', summary.summary || '─'],
      ['交付断点', summary.delivery?.brokenStage || '─'],
      ['起始事件', summary.firstEvent ? `${summary.firstEvent.type} @ ${summary.firstEvent.timestamp}` : '─'],
      ['最后事件', summary.lastEvent ? `${summary.lastEvent.type} @ ${summary.lastEvent.timestamp}` : '─'],
    ].filter(([, v]) => v !== '─')
  );

  if (summary.language?.status === 'mismatch') {
    printInfo('');
    printTable(
      ['语言', '值'],
      [
        ['检测', summary.language.detectedLanguage || '─'],
        ['期望', summary.language.expectedLanguage || '─'],
        ['样本', summary.language.textSample || '─'],
      ]
    );
  }

  if (summary.timeline?.length) {
    printInfo('');
    console.log(chalk.bold('  事件时间线'));
    printTable(
      ['时间', '阶段', '类型', '来源'],
      summary.timeline.map((item) => [
        item.timestamp || '─',
        item.stage || '─',
        item.type || '─',
        item.source || '─',
      ])
    );
  }
  printInfo('');
}

/**
 * Built-in API providers for the Key pool. The catalog + non-interactive
 * key-apply logic are the single source of truth at the service layer
 * (services/gateway/builtinProviderConfig) so an agent-callable tool can reuse
 * them without importing this cli handler. This handler keeps the interactive
 * shell (inquirer / TUI overlay) and delegates the writes.
 */
const {
  BUILTIN_PROVIDERS,
  listBuiltinProviders,
  applyBuiltinProviderKey,
} = require('../../../../core/runtime/node/backend/src/services/gateway/builtinProviderConfig');

/**
 * Build provider choices for the native TUI Key-config overlay. Each choice's
 * value is the provider descriptor; the label carries a ●/○ marker showing
 * whether a key is already configured (pool or env).
 */
function getProviderKeyChoices() {
  let pool = null;
  try {
    pool = require('../../../../core/runtime/node/backend/src/services/apiKeyPool');
    pool.init();
  } catch {
    pool = null;
  }
  return BUILTIN_PROVIDERS.map((p) => {
    let configured = false;
    if (pool && p.poolKey) {
      try {
        configured = (pool.getPoolStatus(p.poolKey) || []).length > 0;
      } catch {
        /* ignore */
      }
    }
    if (!configured && p.envKey) {
      configured = !!process.env[p.envKey];
    }
    return { name: `${configured ? '●' : '○'} ${p.name}`, value: { ...p } };
  });
}

/**
 * Persist a provider API key (pool + env + route map). Pure logic shared with
 * the TUI overlay; mirrors the classic provider-keys "add" path but without any
 * inquirer prompts. Common path only: default endpoint, no custom providers.
 *
 * @param {object} params - { provider, keyInput, priority?, label?, model?, endpoint? }
 * @param {object} cbs    - { onNotice, onError }
 */
async function applyProviderKey(params = {}, { onNotice = () => {}, onError = () => {} } = {}) {
  const provider = params.provider;
  if (!provider) {
    onError('未指定厂商');
    return { ok: false };
  }
  const keyInput = params.keyInput;
  if (!keyInput || !String(keyInput).trim()) {
    onError('未输入 API Key');
    return { ok: false };
  }

  // Delegate the pool/env/route writes to the service single source of truth;
  // this handler only provides the interactive notice/error shell.
  let result;
  try {
    result = applyBuiltinProviderKey({
      provider,
      keyInput,
      priority: params.priority,
      label: params.label || '',
      endpoint: params.endpoint != null ? params.endpoint : provider.defaultEndpoint,
      model: params.model || '',
    });
  } catch (e) {
    onError(e && e.message ? e.message : String(e));
    return { ok: false };
  }

  if (result.token) {
    onNotice(`${provider.name} Token 已保存`);
    return { ok: true, token: true };
  }

  if (result.added > 0) {
    onNotice(`已添加到 ${provider.name} Key 池 (${result.added} 个)`);
  }
  if (result.duplicate > 0) {
    onNotice(`跳过重复 Key: ${result.duplicate} 个`);
  }
  if (result.model && provider.poolKey) {
    onNotice(`${provider.name} 已配置: ${result.model}`);
  }

  return {
    ok: true,
    added: result.added,
    duplicate: result.duplicate,
    primaryKey: result.primaryKey,
  };
}

/** Current network-proxy status for the native overlay header. */
function getProxyConfigInfo() {
  try {
    const proxyConfig = require('../../../../core/runtime/node/backend/src/services/proxyConfigService');
    const status = proxyConfig.getStatus();
    return {
      active: !!status.active,
      url: status.url || '',
      warning: status.compatibilityWarning || '',
    };
  } catch {
    return { active: false, url: '', warning: '' };
  }
}

/**
 * Apply a proxy action (detect / http / off). Pure logic shared with the TUI
 * overlay; the subscription management sub-tree stays in the classic flow.
 *
 * @param {object} params - { action: 'detect'|'http'|'off', port? }
 * @param {object} cbs    - { onNotice, onError }
 */
async function applyProxyAction(params = {}, { onNotice = () => {}, onError = () => {} } = {}) {
  let proxyConfig;
  try {
    proxyConfig = require('../../../../core/runtime/node/backend/src/services/proxyConfigService');
  } catch {
    onError('代理服务不可用');
    return { ok: false };
  }
  const action = params.action;

  if (action === 'off') {
    proxyConfig.disableProxy();
    onNotice('代理已关闭');
    return { ok: true };
  }
  if (action === 'detect') {
    onNotice('正在检测 Clash...');
    const r = await proxyConfig.autoDetectAndEnable();
    if (r.success) {
      onNotice(`已检测并启用: ${r.proxy.url}`);
      return { ok: true };
    }
    onError(r.error || '检测失败');
    return { ok: false };
  }
  if (action === 'http') {
    const port = String(params.port || '7890').trim();
    if (!/^\d+$/.test(port)) {
      onError('请输入端口数字');
      return { ok: false };
    }
    const r = await proxyConfig.enableProxy({ type: 'http', host: '127.0.0.1', port });
    if (r.success) {
      onNotice(`代理已启用: ${r.proxy.url}`);
      return { ok: true };
    }
    onError(r.error || '启用失败');
    return { ok: false };
  }
  onError('未知代理操作');
  return { ok: false };
}

/**
 * Interactive gateway configuration.
 */
/**
 * 收集「已配置」的 provider 标识(poolKey + presets id 别名),供引导标注 ✓ 已配置。
 * best-effort,绝不抛。
 */
function _collectConfiguredProviderIds() {
  const ids = new Set();
  const POOLKEY_TO_PRESET = { glm: 'zhipu' };
  const add = (k) => {
    if (!k) {
      return;
    }
    const lk = String(k).toLowerCase();
    ids.add(lk);
    if (POOLKEY_TO_PRESET[lk]) {
      ids.add(POOLKEY_TO_PRESET[lk]);
    }
  };
  try {
    const pool = require('../../../../core/runtime/node/backend/src/services/apiKeyPool');
    try {
      pool.init();
    } catch {
      /* already initialised */
    }
    const providers = typeof pool.getProviders === 'function' ? pool.getProviders() : [];
    for (const pv of Array.isArray(providers) ? providers : []) {
      try {
        if ((pool.getPoolStatus(pv) || []).length > 0) {
          add(pv);
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* pool optional */
  }
  try {
    for (const p of listBuiltinProviders()) {
      if (p && p.envKey && process.env[p.envKey] && p.poolKey) {
        add(p.poolKey);
      }
    }
  } catch {
    /* ignore */
  }
  return Array.from(ids);
}

/**
 * `khy gateway guide`(别名 `gateway help`)—— 打印新手引导(三步 / 配置方式 /
 * 去哪申请 API Key),并对已配置的供应商标注 ✓ 已配置。内容来自单一真源
 * services/gateway/gatewayGuide,与首启向导、Web 引导同义。
 */
async function handleGatewayGuide(options = {}) {
  const guide = require('../../../../core/runtime/node/backend/src/services/gateway/gatewayGuide');
  const configured = _collectConfiguredProviderIds();
  const built = guide.buildGuide({ configured });
  if (options && options.json) {
    console.log(JSON.stringify(built, null, 2));
    return;
  }
  // Coalesce the multi-line guide into one stdout write (empty array → print nothing, as before).
  const guideLines = guide.renderGuide(built, { c: chalk });
  if (guideLines.length) {
    require('../bulkLines').printLines(guideLines.join('\n'));
  }
}

/**
 * Display supported protocol conversion formats.
 */
function handleGatewayProtocols(options = {}) {
  const { getSupportedProtocols, PROTOCOLS } = require('../../../../core/runtime/node/backend/src/services/gateway/protocolConverter/index');
  const asJson = !!options.json;

  const protocols = getSupportedProtocols();
  const endpoints = {
    [PROTOCOLS.OPENAI]: '/v1/chat/completions',
    [PROTOCOLS.ANTHROPIC]: '/v1/messages',
    [PROTOCOLS.GEMINI]: '/v1beta/models/:model:generateContent',
    [PROTOCOLS.GROK]: '/v1/chat/completions (Grok)',
    [PROTOCOLS.CODEX]: '/v1/responses',
  };
  const rows = protocols.map((p) => ({
    protocol: p,
    endpoint: endpoints[p] || '—',
    direction: 'bidirectional',
  }));

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'protocols',
          count: rows.length,
          protocols: rows,
          summary: '任意协议间可互转（通过 Canonical 中间格式）',
        },
        null,
        2
      )
    );
    return;
  }

  console.log('');
  console.log(`  ${ICON_GATEWAY} ${chalk.cyan.bold('协议转换支持')}`);
  console.log('');

  const tableRows = rows.map((row) => [row.protocol, row.endpoint, chalk.green('✓ 双向')]);

  printTable(['协议', '端点', '转换方向'], tableRows);

  console.log('');
  printInfo('任意协议间可互转（通过 Canonical 中间格式）');
  printInfo('代理服务自动检测输入协议，以原协议格式返回');
  console.log('');
}

/**
 * `khy gateway vertex [--project P --location L --model M [--stream]]` ——
 * 把纯叶子 vertexRequestShaping 的 URL 成形能力接到人面前:告诉用户 Google Vertex AI
 * 该在网关表单里填什么 baseUrl、用什么鉴权、请求体是什么格式。
 *
 * 为什么是这个接线点(而非改 relay 热路径):Vertex 复用 Gemini 线格式请求体,唯一不同是
 * 端点 URL 与鉴权。叶子(gateway/vertexRequestShaping.js)是这套 URL 成形的确定性单一真源,
 * 但此前**零消费者**——能力存在却没接到任何人面前。这里给它一个真实 CLI 消费者:纯只读、
 * 不发请求、不碰 relay,门关(KHY_VERTEX_REQUEST_SHAPING=0)时叶子返回 {ok:false} 即回退到
 * 通用模板提示,不改任何其他行为。
 */
function handleGatewayVertex(args = [], options = {}) {
  const shaping = require('../../../../core/runtime/node/backend/src/services/gateway/vertexRequestShaping');
  const asJson = !!(options && options.json);
  const spec = {
    project: options.project || options.p || '',
    location: options.location || options.l || 'us-central1',
    model: options.model || options.m || '',
    streaming: !!(options.stream || options.streaming),
  };
  const plan = shaping.describeVertexRequest(spec);

  if (asJson) {
    console.log(JSON.stringify({ ok: plan.ok, action: 'vertex', spec, plan }, null, 2));
    return plan;
  }

  console.log('');
  console.log(`  ${ICON_GATEWAY} ${chalk.cyan.bold('Google Vertex AI 端点成形')}`);
  console.log('');
  if (!plan.ok) {
    if (plan.reason === 'disabled') {
      printInfo('Vertex 成形当前被 KHY_VERTEX_REQUEST_SHAPING=0 关闭；置 1（或清空）后重试。');
    } else {
      printInfo('缺少必填参数，用法：');
      printInfo(
        '  khy gateway vertex --project <GCP项目> --location <地域, 默认 us-central1> --model <模型名>'
      );
      printInfo(
        '例：khy gateway vertex --project my-proj --location us-central1 --model gemini-2.0-flash'
      );
      if (plan.reason && plan.reason.startsWith('missing-')) {
        printInfo(`（缺少：${plan.reason.slice('missing-'.length)}）`);
      }
    }
    console.log('');
    return plan;
  }

  printTable(
    ['字段', '值'],
    [
      ['baseUrl（填入网关表单）', plan.baseUrl],
      ['完整端点 URL', plan.url],
      ['HTTP 方法段', plan.method],
      ['鉴权（keyField）', `${plan.keyField} → Authorization: Bearer <token>`],
      ['请求体格式', `${plan.bodyFormat}（复用 Gemini 线格式，单一真源）`],
    ]
  );
  console.log('');
  printInfo('key 处粘贴 `gcloud auth print-access-token` 的输出（OAuth2 access token）。');
  printInfo('网关会在此 baseUrl 后自动拼 `/models/<model>:generateContent`。');
  console.log('');
  return plan;
}

/**
 * OAuth token management.
 */
async function handleGatewayOAuth(action, provider, options = {}) {
  const oauth = require('../../../../core/runtime/node/backend/src/services/gateway/oauthManager');
  oauth.init();
  const asJson = !!options.json;

  if (action === 'refresh' && provider) {
    const token = await oauth.refreshToken(provider);
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: !!token,
            action: 'refresh',
            provider,
            refreshed: !!token,
            message: token
              ? `${provider} token 已刷新`
              : `${provider} 刷新失败 — 请检查 refresh_token 配置`,
          },
          null,
          2
        )
      );
      return;
    }
    printInfo(`正在刷新 ${provider} token...`);
    if (token) {
      printSuccess(`${provider} token 已刷新`);
    } else {
      printError(`${provider} 刷新失败 — 请检查 refresh_token 配置`);
    }
    return;
  }

  // Default: status
  const allStatus = oauth.getAllStatus();
  if (asJson) {
    const providers = Object.entries(allStatus).map(([key, status]) => ({
      providerKey: key,
      provider: status.provider || key,
      valid: !!status.valid,
      registered: !!status.registered,
      hasRefreshToken: !!status.hasRefreshToken,
      expiresIn: Number(status.expiresIn || 0),
      error: status.error || '',
    }));
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'status',
          count: providers.length,
          providers,
        },
        null,
        2
      )
    );
    return;
  }
  console.log('');
  console.log(`  ${ICON_GATEWAY} ${chalk.cyan.bold('OAuth Token 状态')}`);
  console.log('');

  for (const [key, status] of Object.entries(allStatus)) {
    const icon = status.valid
      ? chalk.green('●')
      : status.registered
        ? chalk.yellow('●')
        : chalk.dim('○');
    const expiry =
      status.expiresIn > 0 ? chalk.dim(`(${Math.round(status.expiresIn / 60)}min)`) : '';
    const error = status.error ? chalk.red(` · ${truncateToWidth(String(status.error), 40)}`) : '';
    const refresh = status.hasRefreshToken ? chalk.dim(' [refresh]') : '';
    console.log(
      `  ${icon} ${chalk.white(status.provider || key)} ${status.valid ? chalk.green('有效') : status.registered ? chalk.yellow('已过期') : chalk.dim('未配置')} ${expiry}${refresh}${error}`
    );
  }

  console.log('');
  printInfo('使用 gateway oauth refresh <provider> 强制刷新');
  console.log('');
}

/**
 * `khy gateway reset-failures [adapter]` — manually reset adapter failure state
 * (in-memory fast-fail mirrors + persisted health store). Without an adapter
 * argument it resets every registered adapter; with one it resets only that
 * adapter. User-facing output is Chinese per project convention.
 */
async function handleGatewayResetFailures(args = [], options = {}) {
  const gateway = require('../../../../core/runtime/node/backend/src/services/gateway/aiGateway');
  if (!gateway.isInitialized()) {
    await gateway.init();
  }

  const requestedKey = String(args[0] || '').trim() || null;
  const targetLabel = requestedKey ? `适配器 ${requestedKey}` : '全部适配器';
  printInfo(`重置网关失败状态: 开始清理 ${targetLabel} 的内存镜像与健康存储`);

  // Same default-on gate as aiGateway.js health-store selection
  // (GATEWAY_REDIS_HEALTH_ENABLED, default 'true').
  const redisHealthEnabled =
    String(process.env.GATEWAY_REDIS_HEALTH_ENABLED || 'true').toLowerCase() !== 'false';
  if (redisHealthEnabled) {
    printInfo(
      '提示: 当前启用了 Redis 健康存储，本次重置将同时清除 Redis 中的熔断/冷却状态，影响所有共享该 Redis 的实例'
    );
  }

  const result = await gateway.resetAdapterFailures(requestedKey);
  if (result.unknown) {
    const knownKeys = gateway
      .getStatus()
      .map((s) => s.key)
      .join(', ');
    printError(`重置网关失败状态: 未找到适配器 ${result.unknown}，未执行清理`);
    printInfo(`可用适配器: ${knownKeys}`);
    return result;
  }

  if (result.cleared.length > 0) {
    printSuccess(
      `重置网关失败状态: 已清除 ${result.cleared.length} 个适配器的失败记录（内存 + 健康存储）: ${result.cleared.join(', ')}`
    );
  }
  if (result.failed.length > 0) {
    printError(
      `重置网关失败状态: ${result.failed.length} 个适配器的健康存储清除失败（内存镜像已清）: ${result.failed.map((f) => `${f.key}(${f.error})`).join(', ')}`
    );
  }
  if (result.cleared.length === 0 && result.failed.length === 0) {
    printInfo('重置网关失败状态: 无可清理的适配器，未做任何变更');
  }
  return result;
}
// ── ZCode catalog import (T-026) ─────────────────────────────────────────────
// Maps ZCode desktop's zcode-builtin.json templateRules onto custom providers.
// Explicit-command only (never on any startup path); merge is idempotent.
//
// `--user` 换成读用户自己在 ZCode 里配好的那几家（~/.zcode/v2/provider_config.json）：
// 带真 key 与真端点，注册完立刻可选可调用 —— 这是「ZCode 里配的模型 khy 也要能用」
// 的那条路。两条路都只在这个显式命令里跑，绝不挂在启动路径上。
async function handleGatewayImportZcodeCatalog(args = [], options = {}) {
  const importer = require('../../../../core/runtime/node/backend/src/services/zcodeCatalogImporter');
  const dryRun = Boolean(options['dry-run']);
  const userMode = Boolean(options.user) || String(args[0] || '') === '--user';

  try {
    const summary = userMode
      ? importer.runZcodeUserImport({
          filePath: String(options['user-file'] || '').trim(),
          dryRun,
        })
      : importer.runZcodeCatalogImport({ filePath: String(options.file || args[0] || '').trim(), dryRun });
    const { providers, skipped, counts, errors } = summary;

    console.log('');
    console.log(
      `  ${ICON_GATEWAY} ${chalk.cyan.bold(
        userMode
          ? `ZCode 已配置 provider 导入${dryRun ? ' — 预览（不落盘）' : ''}`
          : dryRun
            ? 'ZCode 模型清单导入 — 预览（不落盘）'
            : 'ZCode 模型清单导入'
      )}`
    );
    console.log('');
    printInfo(`${userMode ? '用户配置' : '清单文件'}: ${summary.filePath}`);
    if (userMode) {
      printInfo(
        `已配置 provider ${counts.providerRules} 家 = 可导入 ${counts.mapped} 家` +
          `（其中带 key ${counts.withKey} 家） + 跳过 ${counts.skipped} 家`
      );
    } else {
      printInfo(
        `模板供应商 ${counts.templateRules} 家 = 可导入 ${counts.mapped} 家` +
          ` + 跳过 ${counts.skippedBuiltin + counts.skippedOther} 家；` +
          `账号套餐类 providerRules ${counts.providerRulesSkipped} 家不导入`
      );
    }
    console.log('');

    const rows = providers.map((p) => [
      p.poolKey,
      p.displayName,
      p.endpoint,
      p.service + (p.responsesWire ? '*' : ''),
      String(p.modelCount),
      dryRun ? '待注册' : p.status === 'updated' ? '更新(并集)' : '新注册',
    ]);
    printTable(['poolKey', '名称', 'endpoint', 'service', '模型数', '状态'], rows);

    const responsesCount = providers.filter((p) => p.responsesWire).length;
    if (responsesCount > 0) {
      printInfo(`标 * 的 ${responsesCount} 家为 openai-responses 线协议，按 openai wire 注册，实际可用性待验证`);
    }

    const builtinSkips = skipped.filter((s) => s.reason === 'builtin-collision');
    if (builtinSkips.length > 0) {
      printInfo(`跳过内置名冲突 ${builtinSkips.length} 家（Khy-OS 已有同名内置通道）: ${builtinSkips.map((s) => s.templateId).join(', ')}`);
    }
    const otherSkips = skipped.filter((s) => s.reason !== 'builtin-collision');
    for (const s of otherSkips) {
      printInfo(`跳过 ${s.templateId}: ${s.reason}`);
    }
    console.log('');

    if (dryRun) {
      // Inspection mode: list every model id per provider so nothing is
      // silently dropped by the mapping (e.g. OpenRouter's 70 entries).
      console.log('  将注册的模型（每行 4 个）:');
      for (const p of providers) {
        console.log(`    ${p.poolKey} (${p.models.length}):`);
        for (let i = 0; i < p.models.length; i += 4) {
          console.log(`      ${p.models.slice(i, i + 4).join(', ')}`);
        }
      }
      console.log('');
      printInfo('预览模式：未写入 custom_providers.json / .env');
      printInfo('去掉 --dry-run 实际导入');
      console.log('');
      return { ok: true, dryRun: true, ...summary };
    }

    if (errors.length > 0) {
      for (const err of errors) {
        printError(`导入 ${err.poolKey} 失败: ${err.message}`);
      }
      console.log('');
    }
    printSuccess(
      `导入完成: 新注册 ${counts.registeredNew} 家，更新(模型并集) ${counts.updatedExisting} 家` +
        (errors.length > 0 ? `，失败 ${counts.failed} 家` : '')
    );
    if (counts.updatedExisting > 0) {
      printInfo('已有 poolKey 只做模型并集，原有 API key 与默认模型未改动');
    }
    printInfo('无 key 的 provider 已入目录可见；用 khy gateway config 为其补充 API key');
    console.log('');
    return { ok: errors.length === 0, dryRun: false, ...summary };
  } catch (e) {
    printError(String((e && e.message) || e));
    console.log('');
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * `khy gateway route report|explain|replay` — 读 route-decision.jsonl。
 * 只读本地 telemetry，不触网、不改路由；P0-P3 的票据/指标/审计共用同一份数据。
 */
async function handleGatewayRoute(args = [], options = {}) {
  const action = String((Array.isArray(args) && args[0]) || 'report').toLowerCase();
  const json = !!(options && options.json) || (Array.isArray(args) && args.includes('--json'));
  try {
    const store = require('../../../../core/runtime/node/backend/src/services/gateway/routeDecisionStore');
    const report = require('../../../../core/runtime/node/backend/src/services/gateway/routeDecisionReport');
    const file = store._resolveFile(process.env);
    if (!file || !fs.existsSync(file)) {
      printInfo(`暂无路由票据：${file || '(路径不可用)'}（先跑一轮对话，再执行本命令）`);
      return;
    }
    const rows = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const decisions = rows.filter((r) => r.ev === 'decision');
    if (action === 'explain') {
      const ticketArg = Array.isArray(args)
        ? args.find((a) => typeof a === 'string' && a && a !== 'explain' && !a.startsWith('--'))
        : '';
      const row = ticketArg
        ? decisions.find((d) => String(d.ticketId || '') === ticketArg)
        : decisions[decisions.length - 1];
      if (!row) {
        printError(`未找到票据：${ticketArg || '(最近一条)'}；先跑一轮对话或 khy gateway route report`);
        return;
      }
      const payload = {
        ticketId: row.ticketId,
        turnId: row.turnId,
        at: row.at,
        mode: row.mode,
        pool: row.pool,
        decision: row.decision,
        runnerUp: row.runnerUp,
        ranked: Array.isArray(row.ranked) ? row.ranked.slice(0, 5) : [],
        legacy: row.legacy,
        display: row.display,
        compare: row.compare,
        sticky: row.sticky,
        quality: row.quality,
        cooldown: row.cooldown,
        applied: row.applied,
      };
      if (json) {
        printInfo(JSON.stringify(payload, null, 2));
        return;
      }
      printInfo(`票据 ${row.ticketId || '(无 id)'} · turn=${row.turnId || '-'} · at=${row.at || '-'}`);
      printInfo(
        `决策: ${row.decision ? `${row.decision.adapter}/${row.decision.model}` : '(空)'}` +
          `｜次选: ${row.runnerUp ? `${row.runnerUp.adapter}/${row.runnerUp.model}` : '-'}` +
          `｜applied=${row.applied === true}`
      );
      const _top = Array.isArray(row.ranked) ? row.ranked.slice(0, 5) : [];
      if (_top.length > 0) {
        printInfo('候选 top5:');
        _top.forEach((r, i) => {
          const tier = r && r.tier ? ` tier=${r.tier}` : '';
          const soft = r && Number.isFinite(Number(r.soft)) ? ` soft=${Number(r.soft).toFixed(4)}` : '';
          const score = r && Number.isFinite(Number(r.score)) ? ` score=${Number(r.score).toFixed(6)}` : '';
          const quality = r && r.qualityClass ? ` quality=${r.qualityClass}` : '';
          printInfo(
            `  ${i + 1}. ${(r && r.adapter) || '?'}/${(r && r.model) || '?'}${tier}${soft}${score}${quality}`
          );
        });
      }
      printInfo(
        `池: state=${row.pool && row.pool.state} source=${row.pool && row.pool.source} candidates=${row.pool && row.pool.candidateCount}`
      );
      printInfo(
        `展示: ${row.display ? `${row.display.adapter}/${row.display.model}` : '-'}` +
          `｜与决策一致=${row.compare && row.compare.display && row.compare.display.match}`
      );
      printInfo(
        `legacy: ${row.legacy ? `${row.legacy.adapter}/${row.legacy.model}` : '-'}` +
          `｜与决策一致=${row.compare && row.compare.legacy && row.compare.legacy.match}`
      );
      if (row.sticky) {
        printInfo(
          `粘滞: incumbent=${row.sticky.incumbent ? `${row.sticky.incumbent.adapter}/${row.sticky.incumbent.model}` : '-'}` +
            ` wouldChoose=${row.sticky.wouldChoose ? `${row.sticky.wouldChoose.adapter}/${row.sticky.wouldChoose.model}` : '-'}` +
            ` switched=${row.sticky.switched} reason=${row.sticky.reason}`
        );
      }
      if (row.quality) {
        printInfo(
          `质量域: wouldChoose=${row.quality.wouldChoose ? `${row.quality.wouldChoose.adapter}/${row.quality.wouldChoose.model}(${row.quality.wouldChoose.qualityClass || '?'})` : '-'}` +
            ` differs=${row.quality.differs} allowed=${JSON.stringify(row.quality.allowed || [])}`
        );
      }
      if (Array.isArray(row.cooldown) && row.cooldown.length) {
        printInfo(`冷却: ${JSON.stringify(row.cooldown)}`);
      }
      return;
    }

    const summary = report.summarize(rows);
    if (json) {
      printInfo(JSON.stringify(summary, null, 2));
      return;
    }
    const c = summary.counts || {};
    const f = summary.firstVsLater || {};
    const d = summary.display || {};
    const l = summary.legacy || {};
    const st = summary.sticky || {};
    const qu = summary.quality || {};
    const cs = summary.cooldownScope || {};
    const au = summary.audit || {};
    const oc = summary.outcome || {};
    if (action === 'replay') {
      printInfo(
        `replay 审计: tickets=${au.tickets || 0} duplicates=${au.duplicates || 0} missingOutcome=${au.missingOutcome || 0} coverage=${au.coverageRate == null ? 'n/a' : au.coverageRate} unstableHashes=${au.unstableHashes || 0}`
      );
      printInfo(`outcome: joined=${oc.joined || 0} ok=${oc.ok || 0} failed=${oc.failed || 0} actualMismatch=${oc.actualMismatch || 0}`);
      return;
    }
    printInfo(`route report: decision=${c.decisions || 0} outcome=${c.outcomes || 0} rerank=${c.reranks || 0}`);
    printInfo(`首问/后续: sessions=${f.sessions || 0} compared=${f.compared || 0} changes=${f.changes || 0} rate=${f.changeRate == null ? 'n/a' : f.changeRate}`);
    printInfo(`展示/实际: available=${d.available || 0} mismatches=${d.mismatches || 0} rate=${d.mismatchRate == null ? 'n/a' : d.mismatchRate}`);
    printInfo(`legacy/rank: available=${l.available || 0} divergences=${l.mismatches || 0} rate=${l.mismatchRate == null ? 'n/a' : l.mismatchRate}`);
    printInfo(`粘滞: available=${st.available || 0} holds=${st.holds || 0} switches=${st.switches || 0} wouldDiffer=${st.wouldDiffer || 0}`);
    printInfo(`质量域: available=${qu.available || 0} differs=${qu.differs || 0} rate=${qu.differRate == null ? 'n/a' : qu.differRate}`);
    printInfo(`冷却作用域: events=${cs.events || 0} observe=${cs.observe || 0} bypass=${cs.bypass || 0}`);
    printInfo(`样本文件: ${file}`);
  } catch (err) {
    printError(`路由报告读取失败: ${(err && err.message) || err}`);
  }
}

/**
 * `khy gateway custom-providers [list|add|remove]` — 自定义 OpenAI 兼容提供商管理。
 *
 * 薄封装 services/customProviderRegistry + customProviderRegistrar：
 *   list    列出全部自定义提供商（名称/端点/默认模型/模型数）
 *   add     注册新提供商（poolKey/name/endpoint/defaultModel/models/key）
 *   remove  按 poolKey 移除（连带密钥池与 env 路由）
 *
 * 注册全链路（密钥入池 + 元数据落盘 + env 路由合并）走 registrar，
 * 与 HTTP admin API 同一入口，两侧行为一致。
 */
async function handleGatewayCustomProviders(args = [], options = {}) {
  const sub = String(args[0] || 'list').toLowerCase();
  if (sub === 'help' || options.help) {
    printInfo([
      'khy gateway custom-providers — 自定义 OpenAI 兼容提供商',
      '',
      '用法:',
      '  custom-providers list                        列出全部自定义提供商',
      '  custom-providers add <poolKey> --name "名称" --endpoint URL --key API_KEY [--model 默认模型]',
      '  custom-providers remove <poolKey>             移除提供商（连带密钥与路由）',
    ].join('\n'));
    return;
  }

  const registry = require('../../../../core/runtime/node/backend/src/services/customProviderRegistry');
  const registrar = require('../../../../core/runtime/node/backend/src/services/customProviderRegistrar');

  if (sub === 'list' || sub === 'ls') {
    const providers = registry.listProviders();
    if (providers.length === 0) {
      printInfo('暂无自定义提供商。添加: khy gateway custom-providers add <poolKey> --name "名称" --endpoint URL --key API_KEY');
      return;
    }
    printTable(
      ['名称', '池键', '端点', '默认模型', '模型数'],
      providers.map((p) => [
        p.name,
        p.poolKey,
        p.endpoint || '—',
        p.defaultModel || '—',
        (p.models || []).length,
      ]),
    );
    return;
  }

  if (sub === 'add') {
    const poolKey = String(args[1] || options.poolKey || '').trim();
    const name = String(options.name || '').trim();
    const endpoint = String(options.endpoint || '').trim();
    const key = String(options.key || options.apiKey || '').trim();
    if (!poolKey || !name || !endpoint || !key) {
      printError('用法: custom-providers add <poolKey> --name "名称" --endpoint URL --key API_KEY [--model 默认模型]');
      return;
    }
    try {
      const entry = await registrar.registerCustomProvider({
        displayName: name,
        poolKey,
        endpoint,
        keyInput: key,
        defaultModel: String(options.model || options.defaultModel || '').trim() || undefined,
        extraModels: String(options.models || '').trim()
          ? options.models.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined,
      });
      printSuccess(`已注册自定义提供商: ${entry.displayName}（${entry.poolKey}）→ ${entry.endpoint}`);
      printInfo('新会话生效；模型选择器可从此提供商选模型');
    } catch (err) {
      printError(`注册失败: ${(err && err.message) || err}`);
    }
    return;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const poolKey = String(args[1] || '').trim();
    if (!poolKey) {
      printError('用法: custom-providers remove <poolKey>');
      return;
    }
    try {
      const removed = registry.removeProvider(poolKey);
      if (!removed) {
        printError(`提供商不存在: ${poolKey}`);
        return;
      }
      printSuccess(`已移除自定义提供商: ${poolKey}`);
    } catch (err) {
      printError(`移除失败: ${(err && err.message) || err}`);
    }
    return;
  }

  printError(`未知子命令: custom-providers ${sub}（可用: list / add / remove）`);
}

module.exports = {
  handleGatewayStatus,
  handleGatewayDebugPrompt,
  handleGatewayTrace,
  handleGatewaySample,
  getGatewayDebugPromptSnapshot,
  handleGatewayConfig,
  handleGatewayGuide,
  handleGatewayRelay,
  handleGatewayDetect,
  handleGatewaySelectModel,
  buildGatewayModelChoices,
  applyGatewayModelSelection,
  persistGatewayPreference,
  buildVendorModelChoices,
  handleModelSwitchByVendor,
  getLastSelectableKeys,
  isSelectableNow,
  handleGatewayPreferRemote,
  handleGatewayTest,
  handleGatewayResetFailures,
  handleGatewayProbeTools,
  handleGatewayManage,
  handleAiServer,
  handleGatewayProtocols,
  handleGatewayVertex,
  handleGatewayOAuth,
  handleGatewayDiscoverModels,
  handleGatewayTuneLocal,
  handleGatewayKey,
  handleGatewayModels,
  handleGatewayAdd,
  handleGatewayPool,
  handleGatewayImportZcodeCatalog,
  handleGatewayRoute,
  handleGatewayCustomProviders,
  listBuiltinProviders,
  getProviderKeyChoices,
  applyProviderKey,
  getProxyConfigInfo,
  applyProxyAction,
  __test__: {
    _resolveAiManageApiBaseUrl,
    getGatewayDebugPromptSnapshot,
    _isGatewaySamplePromptInjected,
    _getGatewayHomeRiskSnapshot,
    _readGatewaySampleRunSummary,
    _summarizeGatewaySampleCounts,
    promptWithReplGuard,
    _formatVisionTag,
  },
};
