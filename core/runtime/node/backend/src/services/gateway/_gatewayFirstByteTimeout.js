'use strict';

/**
 * _gatewayFirstByteTimeout.js — 网关的**首包超时**与「已开始输出即失败不重试」两条策略。
 *
 * 对标 mcode 的双时限：首个响应 300s、流空闲 60min（SSE 心跳不计入）。
 * Khy 此前**两条都没有**（全仓 grep 0 命中）：只有每适配器 idle 看门狗
 * （`aiGatewayGenerateMethod.createAdapterIdleTimeout`）与墙钟硬死线
 * （`_gatewayHardDeadline`）。idle 看门狗靠 `_touchGatewayActivity()` 在每个 chunk
 * 上重置，**首包之前没有任何活动可 touch** —— 于是一个连不上游的适配器可以挂到
 * idle 阈值才被兜住，而 idle 阈值本身又被状态输出反复重置（硬死线文件头记录过这个病）。
 *
 * 本叶子提供两个正交判据，都是**纯决策**（网络执行留在 aiGatewayGenerateMethod，
 * 与 visionCapabilityProbe / toolCallingProbe 同一分工）：
 *
 *   1) 首包超时：从 attempt 起手开始计时的墙钟，**不被任何活动重置**，只在
 *      `markFirstByte()` 之后永久解除。到点 reject 一个带 `errorType:'first_byte_timeout'`
 *      的 Error，沿用既有错误分类（`classifyError` / `isRetryableError` 认得 timeout）。
 *   2) 已输出不重试：`sawVisibleOutput=true` 时跳过同适配器重试，直接落 `break`
 *      走向下一个适配器 —— 重试一个已经吐出半截答案的 attempt 只会让用户看到
 *      两份互相矛盾的开头（mcode 同款语义）。
 *
 * 两条各自带灰度开关，默认值刻意不同：
 *   KHY_GATEWAY_FIRST_BYTE_TIMEOUT     默认 **on** —— 它只在"今天会一直挂住"的
 *                                      路径上生效，与既有的 KHY_GATEWAY_HARD_TIMEOUT
 *                                      默认 on 同一条理由。
 *   KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT 默认 **off** —— 它会改变"流到一半失败"的
 *                                      重试语义，风险更高，要人显式打开。
 * 两个门关时对应函数一律返 null / false，调用方逐字节回退今日行为。
 *
 * 契约：除读 env 与注入的时钟外零副作用、绝不抛。时钟经参数注入以便测试用确定性时钟。
 *
 * @module services/gateway/_gatewayFirstByteTimeout
 */

const OFF_VALUES = ['0', 'false', 'off', 'no'];

// Small tasks (greetings, short Q&A) should fail over quickly when an upstream
// accepts the connection but never emits a first token. Normal/large requests
// keep the wider budgets.
const FIRST_BYTE_TIMEOUT_DEFAULTS = { large: 600000, small: 30000, normal: 300000 };
const FIRST_BYTE_TIMEOUT_MIN = 5000;
const FIRST_BYTE_TIMEOUT_MAX = 1800000;

const _env = require('../../utils/resolveEnv');

function _isEnabled(name, env) {
  const e = _env(env);
  try {
    const flagRegistry = require('../flagRegistry');
    return flagRegistry.isFlagEnabled(name, e);
  } catch {
    const raw = e && e[name];
    if (raw === undefined || raw === null) {
      return true;
    }
    return !OFF_VALUES.includes(String(raw).trim().toLowerCase());
  }
}

function _clamp(n) {
  if (!Number.isFinite(n) || n <= 0) {
    return null;
  }
  if (n < FIRST_BYTE_TIMEOUT_MIN) {
    return FIRST_BYTE_TIMEOUT_MIN;
  }
  if (n > FIRST_BYTE_TIMEOUT_MAX) {
    return FIRST_BYTE_TIMEOUT_MAX;
  }
  return n;
}

/** 首包超时总开关。默认 on;关 → createFirstByteTimeout 返 null。 */
function isFirstByteTimeoutEnabled(env) {
  return _isEnabled('KHY_GATEWAY_FIRST_BYTE_TIMEOUT', env);
}

/**
 * 解析首包超时毫秒。优先级：调用方显式 > env KHY_GATEWAY_FIRST_BYTE_TIMEOUT_MS >
 * 任务规模默认。全部 clamp[5000, 1800000]。
 *
 * 注意：默认取 300s（mcode 口径），因此它**只在每适配器 idle 阈值更长或被关掉时**
 * 才真正兜底 —— 若某适配器的 idle 阈值是 60s，先触发的是 idle 看门狗。
 * 这是两个正交机制的正常关系，不是本叶子失效。
 */
function resolveFirstByteTimeoutMs(opts) {
  const o = opts || {};
  const e = _env(o.env);
  const fromOptions = _clamp(Number(o.optionsTimeoutMs));
  if (fromOptions != null) {
    return fromOptions;
  }
  const rawEnv = e && e.KHY_GATEWAY_FIRST_BYTE_TIMEOUT_MS;
  if (rawEnv !== undefined && rawEnv !== null && String(rawEnv).trim() !== '') {
    const clamped = _clamp(Number.parseInt(String(rawEnv).trim(), 10));
    if (clamped != null) {
      return clamped;
    }
  }
  const scale = o.taskScale || {};
  if (scale.isLargeTask) {
    return FIRST_BYTE_TIMEOUT_DEFAULTS.large;
  }
  if (scale.isSmallTask) {
    return FIRST_BYTE_TIMEOUT_DEFAULTS.small;
  }
  return FIRST_BYTE_TIMEOUT_DEFAULTS.normal;
}

/**
 * 只有真实适配器内容才算首包。notice/heartbeat/status 是通道元数据，空 text/thinking
 * 也不是模型内容；若用它们解除首包超时，上游随后静默时就会一直等到更长的 idle 阈值。
 */
function isFirstByteProgressChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') {
    return false;
  }
  const type = String(chunk.type || '').trim().toLowerCase();
  const hasText = (value) => typeof value === 'string' && value.trim().length > 0;
  if (type === 'text') {
    return hasText(chunk.text);
  }
  if (type === 'thinking' || type === 'reasoning_delta') {
    return hasText(chunk.text) || hasText(chunk.thinking) || hasText(chunk.reasoning);
  }
  if (type === 'tool_use' || type === 'tool_use_end') {
    return !!(
      chunk.name ||
      chunk.tool ||
      chunk.input ||
      chunk.id ||
      chunk.toolUseId ||
      chunk.toolCall
    );
  }
  if (!type) {
    return hasText(chunk.content) || hasText(chunk.reply);
  }
  return false;
}

/** 首包超时错误即使没有 HTTP status，也必须能跨密钥池继续切换供应商。 */
function isFirstByteTimeoutError(err) {
  return !!err && (err.errorType === 'first_byte_timeout' || Number(err.firstByteTimeoutMs) > 0);
}

/**
 * 创建首包看门狗。门控关 → 返 null（调用方不挂这条 race 臂，逐字节回退今日行为）。
 *
 * @param {object} [opts]
 * @param {string} [opts.adapterKey]
 * @param {number} [opts.timeoutMs] - 调用方显式超时（透传给 resolveFirstByteTimeoutMs 的
 *        optionsTimeoutMs，clamp[5000, 1800000]）；省略 → env → 任务规模默认
 * @param {{isLargeTask?:boolean, isSmallTask?:boolean}} [opts.taskScale]
 * @param {{abort:(reason?:string)=>void}} [opts.attemptAbort]
 * @param {object} [opts.env]
 * @param {() => number} [opts.nowFn] 时钟注入(默认 Date.now)
 * @param {(reason:string)=>void} [opts.onFire] 到点回调(发状态行用, best-effort)
 * @returns {{timeoutPromise:Promise<never>, markFirstByte:()=>void, stop:()=>void,
 *            sawOutput:()=>boolean, firstByteAt:()=>number|null, timeoutMs:number}|null}
 */
function createFirstByteTimeout(opts) {
  try {
    const o = opts || {};
    const e = _env(o.env);
    if (!isFirstByteTimeoutEnabled(e)) {
      return null;
    }
    const clock = typeof o.nowFn === 'function' ? o.nowFn : Date.now;
    // 调用方显式 timeoutMs 必须真的透传下去 —— 第一版漏了这一步，`{timeoutMs: 30}`
    // 被静默当成没传、落到 300s 默认，于是「短超时用例」永远等不到 reject
    // （表现为测试挂死，而不是断言失败）。resolveFirstByteTimeoutMs 读的是
    // optionsTimeoutMs，这里做一次显式映射，别再靠两个名字碰巧一致。
    const timeoutMs = resolveFirstByteTimeoutMs({
      optionsTimeoutMs: o.timeoutMs,
      taskScale: o.taskScale,
      env: e,
    });
    const adapterKey = String(o.adapterKey || 'adapter');
    const startedAt = clock();
    let stopped = false;
    let _firstByteAt = null;
    let timer = null;
    const reason = `adapter ${adapterKey} first-byte timeout (${timeoutMs}ms)`;

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        if (stopped || _firstByteAt != null) {
          return;
        }
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          if (o.attemptAbort && typeof o.attemptAbort.abort === 'function') {
            o.attemptAbort.abort(reason);
          }
        } catch {
          /* best effort */
        }
        try {
          if (typeof o.onFire === 'function') {
            o.onFire(reason);
          }
        } catch {
          /* observer only */
        }
        const err = new Error(reason);
        err.errorType = 'first_byte_timeout';
        err.adapterKey = adapterKey;
        err.firstByteTimeoutMs = timeoutMs;
        reject(err);
      }, timeoutMs);
      // unref：取消由 markFirstByte()/stop() 显式负责；不 unref 的话，一个建了却
      // 没被停掉的 300s 看门狗会把进程（以及测试运行器）挂住整整一个超时周期。
      timer.unref?.();
    });

    return {
      timeoutMs,
      timeoutPromise,
      markFirstByte() {
        if (_firstByteAt == null) {
          _firstByteAt = clock();
        }
        // 首包已到 → 看门狗没有存在意义，立刻撤掉定时器（不留一个 300s 的空转计时器）。
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
      sawOutput() {
        return _firstByteAt != null;
      },
      firstByteAt() {
        return _firstByteAt;
      },
      startedAt() {
        return startedAt;
      },
      stop() {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
    };
  } catch {
    return null; // fail-soft:构造失败 ⇒ 不挂这条臂(今日行为)
  }
}

/** 「已输出不重试」总开关。默认 off;开 → 见 shouldFailWithoutRetry。 */
function isNoRetryAfterOutputEnabled(env) {
  const e = _env(env);
  const raw = e && e.KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return false; // 默认 off —— 显式 opt-in
  }
  return !OFF_VALUES.includes(String(raw).trim().toLowerCase());
}

/**
 * 本轮是否应当「失败但不重试」。
 *
 * 门关 → 恒 `{skipRetry:false}`（逐字节回退今日重试口径）。
 * 门开 + 已吐出可见内容 → `skipRetry:true` 并给出可读原因；否则 false。
 *
 * @param {object} args
 * @param {boolean} args.sawVisibleOutput - 本次 attempt 是否已向用户吐出可见文本
 * @param {string} [args.errorType]
 * @param {Error} [args.err]
 * @param {object} [args.env]
 * @returns {{skipRetry:boolean, reason:string|null}}
 */
function shouldFailWithoutRetry(args) {
  const a = args || {};
  const env = a.env;
  if (!isNoRetryAfterOutputEnabled(env)) {
    return { skipRetry: false, reason: null };
  }
  if (!a.sawVisibleOutput) {
    return { skipRetry: false, reason: null };
  }
  const errType = String(a.errorType || (a.err && a.err.errorType) || 'unknown');
  return {
    skipRetry: true,
    reason:
      `已向用户输出可见内容，按 KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT 本轮失败不重试` +
      `（errorType=${errType}）；切换下一个适配器而非重试本适配器`,
  };
}

module.exports = {
  FIRST_BYTE_TIMEOUT_DEFAULTS,
  FIRST_BYTE_TIMEOUT_MIN,
  FIRST_BYTE_TIMEOUT_MAX,
  isFirstByteTimeoutEnabled,
  isFirstByteProgressChunk,
  isFirstByteTimeoutError,
  resolveFirstByteTimeoutMs,
  createFirstByteTimeout,
  isNoRetryAfterOutputEnabled,
  shouldFailWithoutRetry,
};
