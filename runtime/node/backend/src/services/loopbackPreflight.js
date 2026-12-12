'use strict';

/**
 * loopbackPreflight.js — 本机回环端点的请求前快速预检。
 *
 * WHY: 2026-12-10 人报障「发送后迟迟无响应，无论成败都该快速有回应」。实测根因：
 * amoo-api 桥接端点（127.0.0.1:8899，adb forward → 手机侧 Amoo 服务）出现
 * 「TCP 可连但永不回数据」的挂起态 —— callOpenAI 的单次 HTTP 超时是 120s、
 * 网关 attempt 级 idle 超时 60s、重试预算 6 次，钉选严格模式只能在同一通道内
 * 重试 → 用户等了几分钟才见到失败卡。拒绝型失败（ECONNREFUSED）秒级返回，
 * 挂起型失败才是拖时间的元凶。
 *
 * 预检语义：对回环端点先发一个 GET /v1/models（多数 OpenAI 兼容服务都实现；
 * 未实现的返回 404 也算「服务在应答」→ 放行）。只有**连接失败**与**超时**
 * 判为不可用 → 立即抛出带可操作指引的错误，不进正式请求、不烧重试预算。
 *
 * 边界（诚实声明）：
 *   - 只对回环（127.0.0.1 / localhost / [::1]）生效；远程端点网络形态复杂
 *     （慢但活着），一刀切预检会误杀，保持现状。
 *   - 挂起检测有盲区：预检通过后、正式请求前服务才挂的情况兜不住，那仍由
 *     既有 120s/60s 超时兜底。
 *   - 门控 KHY_LOOPBACK_PREFLIGHT（默认开），KHY_LOOPBACK_PREFLIGHT_TIMEOUT_MS
 *     控预检超时（默认 3000）。门关/解析异常 → 逐字节回退无预检行为。
 *
 * Contract: 纯函数 + 单次网络 IO；预检**通过**时静默返回，失败时 throw
 * Error（message 含端点与建议动作）。
 *
 * @module services/loopbackPreflight
 */

const FLAG_ON_VALUES = ['1', 'true', 'yes', 'on', 'enabled'];
const DEFAULT_TIMEOUT_MS = 3000;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '0.0.0.0';
}

function gateOn(env) {
  const raw = env.KHY_LOOPBACK_PREFLIGHT;
  if (raw == null || !String(raw).trim()) return true;
  return FLAG_ON_VALUES.includes(String(raw).trim().toLowerCase());
}

function timeoutMs(env) {
  const parsed = parseInt(env.KHY_LOOPBACK_PREFLIGHT_TIMEOUT_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/**
 * 回环端点预检。端点非回环或门关 → 直接放行（返回 false，未做预检）。
 * 预检不可用 → throw（调用方据此快速失败）。内部实现异常 → 放行并 console
 * 一次性告警（fail-open：预检自身故障不得挡住正常请求）。
 *
 * @param {string} baseUrl 形如 http://127.0.0.1:8899（已剥 /v1，与 callOpenAI 同口径）
 * @param {object} [env] 注入 env（测试用），缺省 process.env
 * @returns {Promise<boolean>} true = 做了预检且失败已抛出之外的场景（实际不会返回 true 路径，
 *   预检失败直接 throw）；false = 未触发预检（非回环/门关）。
 */
async function preflightLoopbackEndpoint(baseUrl, env = process.env) {
  let url;
  try {
    url = new URL(String(baseUrl || ''));
  } catch {
    return false; // 非法 URL 交给既有请求路径自己报错，与今日行为一致
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (!isLoopbackHost(url.hostname)) return false;
  if (!gateOn(env)) return false;

  const probeUrl = `${baseUrl.replace(/\/$/, '')}/v1/models`;
  const budget = timeoutMs(env);
  try {
    const { request: nativeRequest } = require('../utils/nativeHttp');
    await nativeRequest(probeUrl, { timeoutMs: budget, maxBytes: 65536 });
    return false; // 有 HTTP 应答（含 404/5xx）= 服务在响应 → 放行
  } catch (err) {
    // 预检模块自身异常（如 nativeHttp 缺失）≠ 端点不可用 → fail-open 放行
    if (!err || !(String(err.code || '').startsWith('E') || /timed out|Request timed out/i.test(String(err.message || '')))) {
      console.warn(`[loopbackPreflight] 预检实现异常，放行：${err && err.message}`);
      return false;
    }
    throw new Error(
      `本机桥接端点 ${baseUrl} 预检无响应（${budget}ms 超时或连接失败）：` +
        `该端点背后的服务大概率已挂起或未启动。请检查对应本机服务/设备桥接后重试，` +
        `或在模型选择器换用其它通道。`
    );
  }
}

module.exports = { preflightLoopbackEndpoint, isLoopbackHost, gateOn, timeoutMs, DEFAULT_TIMEOUT_MS };
