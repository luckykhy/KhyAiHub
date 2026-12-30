'use strict';

/**
 * apiTestRunner.js — 一键 API 连通性测试的**薄执行壳**。
 *
 * 复用边界（硬性）：请求只经既有 AI Gateway 的 `generate` / `verifyToolCalling`
 * 发出 —— 与主对话、CLI、网页端同一条 Provider / Model Router / 适配器链路。
 * 本模块**不**自建 HTTP 客户端、不读密钥、不拼上游 URL，因此不存在「第二套请求系统」。
 *
 * 三种测试类型（刻意分开，绝不互相冒充）：
 *   · text   —— 一次最小非流式生成（"Reply with exactly: OK"）。
 *   · stream —— 同一条生成但要求流式；**必须真的观察到 ≥1 个文本分片**才算通过。
 *               上游返回完整响应（无分片）→ 判失败并说明原因，不能把文本成功
 *               误判成流式能力正常。
 *   · tool   —— 复用网关既有的 verifyToolCalling 实测（native / text / unknown）。
 *               只有 native 才算通过；text / unknown 都如实降级。
 *
 * 安全：返回值只含供应商/模型/状态/耗时/错误，**永不**带 API Key 或请求头。
 * fail-soft：任何异常都收敛成一条失败结果，绝不抛给 IPC 层。
 */

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_ERROR_CHARS = 800;

const TEXT_PROMPT = 'Reply with exactly: OK';
const STREAM_PROMPT = 'Count from 1 to 5, one number per line.';
const TEST_TYPES = Object.freeze(['text', 'stream', 'tool']);

function _clip(value, max) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function _timeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(4_000, Math.floor(n)));
}

function _withAuxiliary(options) {
  try {
    const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
    return withAuxiliaryOptions(options);
  } catch {
    return options;
  }
}

/** 从网关结果里尽力取 HTTP 状态码（可获取时）。 */
function _httpStatusOf(result) {
  if (!result || typeof result !== 'object') return null;
  const direct = Number(result.status || result.httpStatus || 0);
  if (direct > 0) return direct;
  const attempts = Array.isArray(result.attempts) ? result.attempts : [];
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const a = attempts[i];
    const s = Number((a && (a.status || a.httpStatus || a.statusCode)) || 0);
    if (s > 0) return s;
  }
  return null;
}

function _errorOf(result) {
  if (!result || typeof result !== 'object') return '';
  return _clip(result.error || result.errorType || '', MAX_ERROR_CHARS);
}

/**
 * 严格探针选项：单次尝试、不级联、不自动放宽。
 * 与 gateway.verifyModel 的探针口径一致（同一组选项，避免两套「最小请求」漂移）。
 */
function _strictOptions({ provider, model, timeoutMs, maxTokens, extra }) {
  return _withAuxiliary({
    preferredAdapter: provider,
    preferredModel: model,
    model,
    preferredStrict: true,
    maxTotalAttempts: 1,
    maxRetryDelayBudgetMs: 1000,
    maxTokens,
    temperature: 0,
    top_p: 1,
    thinking: false,
    timeoutMs,
    firstResponseTimeoutMs: timeoutMs,
    disableProviderFallback: true,
    strictAutoRelaxOnProcess: false,
    ...(extra || {}),
  });
}

function _baseResult({ provider, model, testType, startedAt }) {
  return {
    ok: false,
    provider,
    model,
    testType,
    httpStatus: null,
    latencyMs: null,
    durationMs: Math.max(0, Date.now() - startedAt),
    verdict: 'unknown',
    error: '',
    detail: '',
  };
}

async function _runText({ gateway, provider, model, timeoutMs, startedAt }) {
  const out = _baseResult({ provider, model, testType: 'text', startedAt });
  const t0 = Date.now();
  try {
    const result = await gateway.generate(
      TEXT_PROMPT,
      _strictOptions({ provider, model, timeoutMs, maxTokens: 16 })
    );
    out.latencyMs = Date.now() - t0;
    out.httpStatus = _httpStatusOf(result);
    const text = String((result && (result.content || result.text || result.thinking)) || '').trim();
    const success = !result || result.success !== false;
    if (success && text) {
      out.ok = true;
      out.verdict = 'ok';
      out.detail = _clip(text, 200);
    } else {
      out.verdict = success ? 'empty' : 'failed';
      out.error = _errorOf(result) || (success ? '上游返回空内容' : '生成失败');
    }
  } catch (err) {
    out.latencyMs = Date.now() - t0;
    out.verdict = 'failed';
    out.error = _clip((err && err.message) || String(err), MAX_ERROR_CHARS);
  }
  out.durationMs = Math.max(0, Date.now() - startedAt);
  return out;
}

async function _runStream({ gateway, provider, model, timeoutMs, startedAt }) {
  const out = _baseResult({ provider, model, testType: 'stream', startedAt });
  const t0 = Date.now();
  let chunks = 0;
  let firstChunkMs = null;
  try {
    const result = await gateway.generate(
      STREAM_PROMPT,
      _strictOptions({
        provider,
        model,
        timeoutMs,
        maxTokens: 64,
        extra: {
          stream: true,
          onChunk: (chunk) => {
            // 只认真实文本分片：status / activity 是网关自造心跳，不算流式能力。
            if (chunk && chunk.type === 'text' && chunk.text) {
              chunks += 1;
              if (firstChunkMs === null) firstChunkMs = Date.now() - t0;
            }
          },
        },
      })
    );
    out.latencyMs = Date.now() - t0;
    out.httpStatus = _httpStatusOf(result);
    const success = !result || result.success !== false;
    if (success && chunks > 0) {
      out.ok = true;
      out.verdict = 'streaming';
      out.detail = `收到 ${chunks} 个流式文本分片，首片 ${firstChunkMs ?? '—'}ms`;
    } else if (success) {
      // 关键判据：完整响应 ≠ 流式可用。不能把文本成功冒充成流式成功。
      out.verdict = 'not-streaming';
      out.error = '上游返回了完整响应，但未观察到任何流式分片：不能据此认定流式能力正常';
    } else {
      out.verdict = 'failed';
      out.error = _errorOf(result) || '流式生成失败';
    }
  } catch (err) {
    out.latencyMs = Date.now() - t0;
    out.verdict = 'failed';
    out.error = _clip((err && err.message) || String(err), MAX_ERROR_CHARS);
  }
  out.durationMs = Math.max(0, Date.now() - startedAt);
  return out;
}

async function _runTool({ gateway, provider, model, startedAt }) {
  const out = _baseResult({ provider, model, testType: 'tool', startedAt });
  const t0 = Date.now();
  if (typeof gateway.verifyToolCalling !== 'function') {
    out.verdict = 'unsupported';
    out.error = '当前网关不提供工具调用实测入口：请升级核心后重试';
    out.durationMs = Math.max(0, Date.now() - startedAt);
    return out;
  }
  try {
    const res = await gateway.verifyToolCalling(provider, model, { force: true });
    out.latencyMs = Number.isFinite(Number(res && res.latencyMs))
      ? Math.max(0, Math.floor(Number(res.latencyMs)))
      : Date.now() - t0;
    const verdict = String((res && res.verdict) || 'unknown');
    out.verdict = verdict;
    if (verdict === 'native') {
      out.ok = true;
      out.detail = '模型返回了原生 tool_calls';
    } else if (verdict === 'text') {
      out.error = '模型返回了文本而非工具调用（已确证不支持原生工具调用）';
    } else if (verdict === 'route-rejects-tools') {
      out.error = '通道拒绝 tools：这是通道属性，不代表模型不支持';
    } else {
      out.error = _clip((res && (res.error || res.reason)) || '无法确证工具调用能力', MAX_ERROR_CHARS);
    }
  } catch (err) {
    out.latencyMs = Date.now() - t0;
    out.verdict = 'failed';
    out.error = _clip((err && err.message) || String(err), MAX_ERROR_CHARS);
  }
  out.durationMs = Math.max(0, Date.now() - startedAt);
  return out;
}

/**
 * 跑一次 API 连通性测试。
 *
 * @param {object} input
 * @param {object} input.gateway 既有的 AIGateway 实例（必须由宿主传入，本模块不自建）
 * @param {string} input.provider 适配器 / 供应商 key
 * @param {string} input.model 模型 id
 * @param {'text'|'stream'|'tool'} [input.testType]
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{ok:boolean, provider:string, model:string, testType:string,
 *   httpStatus:number|null, latencyMs:number|null, durationMs:number,
 *   verdict:string, error:string, detail:string}>}
 */
async function runApiTest(input = {}) {
  const startedAt = Date.now();
  const provider = String(input.provider || '').trim();
  const model = String(input.model || '').trim();
  const testType = TEST_TYPES.includes(input.testType) ? input.testType : 'text';
  const timeoutMs = _timeout(input.timeoutMs);

  if (!input.gateway || typeof input.gateway.generate !== 'function') {
    const out = _baseResult({ provider, model, testType, startedAt });
    out.verdict = 'unavailable';
    out.error = 'AI 网关尚未就绪：请等待核心启动完成后重试';
    return out;
  }
  if (!provider || !model) {
    const out = _baseResult({ provider, model, testType, startedAt });
    out.verdict = 'invalid';
    out.error = '请先选择供应商与模型';
    return out;
  }

  if (testType === 'stream') {
    return _runStream({ gateway: input.gateway, provider, model, timeoutMs, startedAt });
  }
  if (testType === 'tool') {
    return _runTool({ gateway: input.gateway, provider, model, startedAt });
  }
  return _runText({ gateway: input.gateway, provider, model, timeoutMs, startedAt });
}

module.exports = {
  runApiTest,
  TEST_TYPES,
  DEFAULT_TIMEOUT_MS,
  TEXT_PROMPT,
  STREAM_PROMPT,
};
