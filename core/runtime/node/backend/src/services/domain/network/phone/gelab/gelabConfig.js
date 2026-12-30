'use strict';

const DEFAULT_MODEL = 'auto';

const DEFAULTS = Object.freeze({
  temperature: 0.1,
  topP: 0.95,
  maxTokens: 4096,
  imageWidth: 728,
  imageQuality: 60,
  timeoutMs: 120000,
  maxSteps: 100,
  idleTimeoutMs: 120000,
  stepDeadlineMs: 60000,
  captureDelayMs: 2000,
  screenRetries: 3,
  screenMinBytes: 2048,
  historySteps: 12,
  historyChars: 24000,
  noteChars: 2000,
  keepImages: 0,
  sessionTtlMs: 1800000,
  adbBackend: true,
  geometryRefreshSteps: 1,
  sensitiveGuard: true,
  verifyEachStep: true,
  feedback: true,
  longpressMaxMs: 10000,
});

function num(env, key, fallback, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function bool(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  if (['1', 'true', 'on', 'yes'].includes(value)) return true;
  return fallback;
}

function resolveGelabConfig(env = process.env) {
  const e = env || {};
  const model = {
    model: typeof e.KHY_GELAB_MODEL === 'string' && e.KHY_GELAB_MODEL.trim()
      ? e.KHY_GELAB_MODEL.trim()
      : DEFAULT_MODEL,
    temperature: num(e, 'KHY_GELAB_TEMPERATURE', DEFAULTS.temperature, 0, 2),
    topP: num(e, 'KHY_GELAB_TOP_P', DEFAULTS.topP, 0, 1),
    maxTokens: num(e, 'KHY_GELAB_MAX_TOKENS', DEFAULTS.maxTokens, 1, 32768),
    imageWidth: num(e, 'KHY_GELAB_IMAGE_WIDTH', DEFAULTS.imageWidth, 64, 2048),
    imageQuality: num(e, 'KHY_GELAB_IMAGE_QUALITY', DEFAULTS.imageQuality, 10, 100),
    timeoutMs: num(e, 'KHY_GELAB_TIMEOUT_MS', DEFAULTS.timeoutMs, 1000, 3600000),
  };
  const agent = {
    maxSteps: num(e, 'KHY_GELAB_MAX_STEPS', DEFAULTS.maxSteps, 1, 200),
    idleTimeoutMs: num(e, 'KHY_GELAB_IDLE_TIMEOUT_MS', DEFAULTS.idleTimeoutMs, 1000, 3600000),
    stepDeadlineMs: num(e, 'KHY_GELAB_STEP_DEADLINE_MS', DEFAULTS.stepDeadlineMs, 1000, 600000),
    captureDelayMs: num(e, 'KHY_GELAB_CAPTURE_DELAY_MS', DEFAULTS.captureDelayMs, 0, 30000),
    screenRetries: num(e, 'KHY_GELAB_SCREEN_RETRIES', DEFAULTS.screenRetries, 0, 10),
    screenMinBytes: num(e, 'KHY_GELAB_SCREEN_MIN_BYTES', DEFAULTS.screenMinBytes, 0, 1048576),
    historySteps: num(e, 'KHY_GELAB_HISTORY_STEPS', DEFAULTS.historySteps, 1, 100),
    historyChars: num(e, 'KHY_GELAB_HISTORY_CHARS', DEFAULTS.historyChars, 1000, 500000),
    noteChars: num(e, 'KHY_GELAB_NOTE_CHARS', DEFAULTS.noteChars, 0, 20000),
    keepImages: num(e, 'KHY_GELAB_KEEP_IMAGES', DEFAULTS.keepImages, 0, 10),
    sessionTtlMs: num(e, 'KHY_GELAB_SESSION_TTL_MS', DEFAULTS.sessionTtlMs, 60000, 86400000),
    adbBackend: bool(e, 'KHY_GELAB_ADB_BACKEND', DEFAULTS.adbBackend),
    geometryRefreshSteps: num(e, 'KHY_GELAB_GEOMETRY_REFRESH_STEPS', DEFAULTS.geometryRefreshSteps, 1, 100),
    sensitiveGuard: bool(e, 'KHY_GELAB_SENSITIVE_GUARD', DEFAULTS.sensitiveGuard),
    verifyEachStep: bool(e, 'KHY_GELAB_VERIFY_EACH_STEP', DEFAULTS.verifyEachStep),
    feedback: bool(e, 'KHY_GELAB_FEEDBACK', DEFAULTS.feedback),
    longpressMaxMs: num(e, 'KHY_GELAB_LONGPRESS_MAX_MS', DEFAULTS.longpressMaxMs, 200, 10000),
  };
  const phoneBridgeEnabled = bool(e, 'KHY_PHONE_BRIDGE', true);
  const gates = {
    enabled: phoneBridgeEnabled && bool(e, 'KHY_GELAB_AGENT', true),
    toolEnabled: phoneBridgeEnabled && bool(e, 'KHY_GELAB_AGENT', true) && bool(e, 'KHY_GELAB_AGENT_TOOL', true),
  };
  return { model, agent, gates };
}

module.exports = { resolveGelabConfig, DEFAULT_MODEL, GELAB_DEFAULTS: DEFAULTS };
