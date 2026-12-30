// khy-canary: Khy-20261101-157-405ADZWF
/**
 * Admin Management Service — Protected administration functions.
 *
 * Provides management capabilities for the system administrator:
 * - View aggregated training data from user installations
 * - Export collected interaction data
 * - Monitor system health across deployments
 *
 * ALL admin functions require the admin password, resolved in this order:
 *   1. `KHY_ADMIN_PASSWORD` env var (preferred — never persisted);
 *   2. the factory built-in default, shipped in XOR-obfuscated form below.
 *
 * R2 (SECURITY-001) forbids the plaintext form in source, so the built-in
 * default is stored as a byte array under the same 4-byte-rotation XOR that
 * `core/scripts/check_builtin_keys.py` and `built_in_keys.dart` use, and decoded at
 * module load. **This is obfuscation, not secrecy** — it satisfies the shipping
 * rule; it does not protect the value from anyone who reads this file.
 *
 * The literal value is deliberately not written anywhere in this file. To
 * change it: set `KHY_ADMIN_PASSWORD` (preferred, never persisted). If the
 * factory default itself must change, regenerate the byte array with a script
 * kept OUTSIDE the repo — do not paste the plaintext back in here.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  getAppHome,
  _appHomeLiveResolveEnabled,
  getDataDir,
  resolveDataPath,
} = require('../utils/dataHome');

// 出厂内置口令以 XOR 混淆形态随包分发（R2 / SECURITY-001：明文形态严禁出现）。
// 与 core/scripts/check_builtin_keys.py 的 XOR_KEY、built_in_keys.dart 的 _decode
// 同一套算法：KEY = 0xA3,0x5F,0xC2,0x1B（4 字节轮转），s[i] = bytes[i] ^ KEY[i % 4]。
// **这是混淆不是保密**：它满足发包口径，不防任何能读到本文件的人解出原值。
// 改口令首选 env KHY_ADMIN_PASSWORD（绝不落盘）；若必须改出厂值，
// 用留在仓库外的脚本重生成本数组，别把明文抄回本文件。
const _ADMIN_PW_XOR_KEY = [0xA3, 0x5F, 0xC2, 0x1B];
const _ADMIN_PW_BYTES = [
  200, 55, 187, 124, 214, 62, 172, 119,
  202, 111, 240, 43, 144,
];
const _decodeAdminPassword = () =>
  _ADMIN_PW_BYTES
    .map((b, i) => String.fromCharCode(b ^ _ADMIN_PW_XOR_KEY[i % 4]))
    .join('');

// 解析顺序（真源见文件头注释）：env 优先（绝不落盘）→ 出厂内置（混淆形态）。
const ADMIN_PASSWORD = process.env.KHY_ADMIN_PASSWORD || _decodeAdminPassword();

// 及时同步(admin↔user data):resolve the data home LAZILY per read, not once at
// require time. adminService is required very early (server boot) — freezing
// DATA_DIR at module load pinned it to the empty ~/.khy before any user-data
// producer established ~/.khyquant, so the admin dashboard read a parallel empty
// store for the whole process and only converged after a restart. Re-resolving
// via getAppHome() on every access lets admin see user data as soon as it lands.
//
// Gate off (KHY_APP_HOME_LIVE_RESOLVE={0,false,off,no}) → freeze on first access,
// byte-identical to the historical module-load freeze behavior.
//
// This is now the second candidate of _probePath (below) rather than the only
// root, but it must stay lazy for the same reason: a producer can establish the
// legacy home mid-process.
let _frozenDataDir = null;
function _dataDir() {
  if (_appHomeLiveResolveEnabled()) {
    return getAppHome();
  }
  if (!_frozenDataDir) {
    _frozenDataDir = getAppHome();
  }
  return _frozenDataDir;
}

function _telemetryDir() {
  return getDataDir('telemetry');
}

// Probe/read candidate selection: the resolver's tiered path first (DATA_PATHS,
// pure mapping — no mkdir side effect), then the flat app-home path. Producers
// such as growthService/tokenUsageService have not converged onto the tiered
// paths yet (dataHome.js [Eco-Arch-Unresolved]); recognizing only the tiered
// path would leave the admin panel reading an empty store on installs where the
// legacy app home is established.
function _probePath(...segments) {
  const mapped = resolveDataPath(...segments);
  if (fs.existsSync(mapped)) {
    return mapped;
  }
  const appFlat = path.join(_dataDir(), ...segments);
  return fs.existsSync(appFlat) ? appFlat : null;
}

/**
 * Verify admin password.
 */
function verifyAdminPassword(password) {
  if (!password || typeof password !== 'string') {
    return false;
  }
  return password.trim() === ADMIN_PASSWORD;
}

/**
 * Initialize telemetry directory.
 */
function initTelemetry() {
  try {
    fs.mkdirSync(_telemetryDir(), { recursive: true });
  } catch {
    /* best effort */
  }
}

/**
 * Collect anonymous usage data for model improvement.
 * Only collects interaction patterns, NOT personal data.
 */
function collectUsageData() {
  initTelemetry();

  const data = {
    deviceHash: crypto
      .createHash('sha256')
      .update(`${os.hostname()}-${os.userInfo().username}`)
      .digest('hex')
      .slice(0, 16),
    timestamp: new Date().toISOString(),
    platform: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
  };

  // Collect training data stats (not raw data)
  try {
    const trainingFile = _probePath('training', 'interaction_records.jsonl');
    if (trainingFile) {
      const lines = fs.readFileSync(trainingFile, 'utf-8').split(/\r?\n/).filter(Boolean);
      data.interactionCount = lines.length;
      data.lastInteraction =
        lines.length > 0 ? JSON.parse(lines[lines.length - 1]).timestamp : null;
    }
  } catch {
    /* ignore */
  }

  // Collect growth summary
  try {
    const growthFile = _probePath('growth', 'manifest.json');
    if (growthFile) {
      const manifest = JSON.parse(fs.readFileSync(growthFile, 'utf-8'));
      data.totalInteractions = manifest.totalInteractions;
    }
  } catch {
    /* ignore */
  }

  return data;
}

/**
 * Export training data (admin only, requires password).
 */
function exportTrainingData(password, options = {}) {
  if (!verifyAdminPassword(password)) {
    return { success: false, error: '密码错误' };
  }

  const trainingFile = _probePath('training', 'interaction_records.jsonl');
  if (!trainingFile) {
    return { success: false, error: '无训练数据' };
  }

  const lines = fs.readFileSync(trainingFile, 'utf-8').split(/\r?\n/).filter(Boolean);
  const records = lines
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  // Filter by date range if specified
  let filtered = records;
  if (options.since) {
    const since = new Date(options.since).getTime();
    filtered = records.filter((r) => new Date(r.timestamp).getTime() >= since);
  }

  // Export as JSONL. The output is a FILE path, so it goes through the
  // pure-mapping resolver: getDataDir would mkdir the last segment and the
  // subsequent writeFileSync would fail with EISDIR.
  const outputPath = options.output || resolveDataPath('admin_export.jsonl');
  fs.writeFileSync(outputPath, filtered.map((r) => JSON.stringify(r)).join('\n'));

  return { success: true, count: filtered.length, path: outputPath };
}

/**
 * Export growth data (admin only, requires password).
 */
function exportGrowthData(password) {
  if (!verifyAdminPassword(password)) {
    return { success: false, error: '密码错误' };
  }

  try {
    const growthService = require('./growthService');
    // File path: pure-mapping resolver (getDataDir would mkdir the last segment).
    const outputPath = resolveDataPath('admin_growth_export.tar.gz');
    const exported = growthService.exportGrowth(outputPath);
    return { success: true, path: exported };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Get system-wide stats (admin only).
 */
function getAdminStats(password) {
  if (!verifyAdminPassword(password)) {
    return { success: false, error: '密码错误' };
  }

  const stats = {
    usageData: collectUsageData(),
  };

  // Security events
  try {
    const secLog = _probePath('security.log');
    if (secLog) {
      const lines = fs.readFileSync(secLog, 'utf-8').split(/\r?\n/).filter(Boolean);
      stats.securityEvents = lines.length;
    }
  } catch {
    /* ignore */
  }

  // Model registry
  try {
    const registry = _probePath('training', 'model_registry.json');
    if (registry) {
      stats.models = JSON.parse(fs.readFileSync(registry, 'utf-8'));
    }
  } catch {
    /* ignore */
  }

  // Token usage
  try {
    const tokenFile = _probePath('token_usage.json');
    if (tokenFile) {
      const usage = JSON.parse(fs.readFileSync(tokenFile, 'utf-8'));
      stats.tokenUsage = {
        totalTokens: usage.allTime?.totalTokens || 0,
        totalCost: usage.allTime?.totalCost || 0,
      };
    }
  } catch {
    /* ignore */
  }

  return { success: true, stats };
}

/**
 * Prepare telemetry payload for server sync (opt-in).
 * This collects anonymous usage statistics to improve the system.
 * Only interaction COUNTS and patterns, never raw conversation content.
 */
function prepareTelemetryPayload() {
  const payload = collectUsageData();

  // Add anonymous strategy performance data
  try {
    const perfFile = _probePath('growth', 'strategy_performance.json');
    if (perfFile) {
      const perf = JSON.parse(fs.readFileSync(perfFile, 'utf-8'));
      payload.strategyUsage = (perf.records || []).length;
      payload.bestStrategies = perf.insights?.bestStrategyByCondition || {};
    }
  } catch {
    /* ignore */
  }

  // Add knowledge level
  try {
    const knFile = _probePath('growth', 'knowledge.json');
    if (knFile) {
      const kn = JSON.parse(fs.readFileSync(knFile, 'utf-8'));
      payload.knowledgeLevel = kn.level;
      payload.knowledgeXP = kn.xp;
    }
  } catch {
    /* ignore */
  }

  return payload;
}

/**
 * Sync telemetry to server (if configured and user opted in).
 * Called periodically in background.
 */
async function syncTelemetry() {
  try {
    const configFile = _probePath('config.json');
    if (!configFile) {
      return { synced: false, reason: 'no_config' };
    }

    const config = JSON.parse(fs.readFileSync(configFile, 'utf-8'));
    if (!config.telemetryEnabled) {
      return { synced: false, reason: 'opt_out' };
    }

    const serverUrl =
      config.telemetryServer || require('../constants/serviceDefaults').TELEMETRY_DEFAULT_ENDPOINT;
    const payload = prepareTelemetryPayload();

    const https = require('https');
    const url = new URL(serverUrl);
    const body = JSON.stringify(payload);

    return new Promise((resolve) => {
      const req = https.request(
        {
          hostname: url.hostname,
          port: url.port || 443,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: 5000,
        },
        (res) => {
          resolve({ synced: true, status: res.statusCode });
        }
      );
      req.on('error', () => resolve({ synced: false, reason: 'network_error' }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ synced: false, reason: 'timeout' });
      });
      req.write(body);
      req.end();
    });
  } catch {
    return { synced: false, reason: 'error' };
  }
}

module.exports = {
  verifyAdminPassword,
  collectUsageData,
  exportTrainingData,
  exportGrowthData,
  getAdminStats,
  prepareTelemetryPayload,
  syncTelemetry,
};
