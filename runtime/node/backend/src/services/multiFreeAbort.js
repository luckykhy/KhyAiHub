'use strict';

const {
  createAbortError,
  isAbortLikeError,
} = require('./gateway/adapters/_abortHelpers');

function requestSignal(options = {}) {
  return options.signal || options.abortSignal || null;
}

function cancelledResult() {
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
