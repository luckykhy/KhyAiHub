'use strict';

const {
  createAbortError,
  isAbortLikeError,
} = require('./gateway/adapters/_abortHelpers');

function requestSignal(options = {}) {
  return options.signal || options.abortSignal || null;
}

// 只有「时限到了」触发的 abort 才算超时：fetchTimeout 的定时器用
// name='TimeoutError' 的 Error 作为 reason，网关的 idle/hard 看门狗用带
// 'timeout' 的字符串 reason；宿主要求停止（'aborted by host caller'）、
// 用户取消、语言纠正等仍是 cancelled。不区分的话流式请求超时会被误报成
// 「请求已取消」（errorType=cancelled），界面按「取消」而不是「超时」提示，
// 上层也无法按瞬态超时重试。
function isTimeoutAbortReason(reason) {
  if (!reason) return false;
  if (typeof reason === 'string') {
    if (/by host caller|user[\s-]?cancel/i.test(reason)) return false;
    return /timed?\s*out|timeout/i.test(reason);
  }
  if (typeof reason === 'object') {
    return (
      reason.name === 'TimeoutError' ||
      reason.code === 'ETIMEDOUT' ||
      reason.code === 'UND_ERR_CONNECT_TIMEOUT' ||
      reason.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      reason.code === 'UND_ERR_BODY_TIMEOUT'
    );
  }
  return false;
}

function cancelledResult(signal) {
  if (signal && signal.aborted && isTimeoutAbortReason(signal.reason)) {
    return {
      success: false,
      content: '',
      error: '请求超时：上游通道在时限内没有任何输出',
      errorType: 'timeout',
      cancelled: false,
      provider: 'none',
      attempts: [],
    };
  }
  return {
    success: false,
    content: '',
    error: '请求已取消',
    errorType: 'cancelled',
    cancelled: true,
    provider: 'none',
    attempts: [],
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(signal.reason, 'Request aborted');
  }
}

function waitForCallerAbort(promise, signal) {
  throwIfAborted(signal);
  if (!signal) {
    return promise;
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(createAbortError(signal.reason, 'Request aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

module.exports = {
  requestSignal,
  cancelledResult,
  throwIfAborted,
  waitForCallerAbort,
  isAbortLikeError,
};
