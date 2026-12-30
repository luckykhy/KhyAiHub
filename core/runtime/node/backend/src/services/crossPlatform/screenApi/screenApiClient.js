'use strict';

/**
 * PC half of the screen_api Bridge: the only three calls the phone exposes are
 * observe(), act(actionJson), cancel(). Every request is signed with the
 * existing phone-bridge credential and wakes a frozen StepOS bridge first.
 */

function createScreenApiPhoneClient(options = {}) {
  const env = options.env || process.env;
  let bridge = options.bridge || null;
  if (!bridge) {
    bridge = require('../../domain/network/phone').getPhoneBridgeClient(env);
  }
  const request = options.request
    || (bridge && typeof bridge.screenApiRequest === 'function'
      ? bridge.screenApiRequest.bind(bridge)
      : null);
  if (typeof request !== 'function') {
    throw new Error('当前 phoneBridgeClient 不支持 screenApiRequest：请升级后重试');
  }
  const observeTimeoutMs = Number(options.observeTimeoutMs) > 0 ? Number(options.observeTimeoutMs) : 15000;
  const actTimeoutMs = Number(options.actTimeoutMs) > 0 ? Number(options.actTimeoutMs) : 15000;
  const cancelTimeoutMs = Number(options.cancelTimeoutMs) > 0 ? Number(options.cancelTimeoutMs) : 10000;

  async function call(pathname, payload, timeoutMs, callOptions = {}) {
    const res = await request(pathname, payload, { ...callOptions, timeoutMs });
    if (!res || res.ok !== true) {
      return {
        ok: false,
        status: (res && res.status) || 0,
        code: (res && res.code) || 'screen_api_request_failed',
        error: (res && res.error) || '手机 screen_api 调用失败',
        detail: res && res.detail,
      };
    }
    return { ok: true, status: res.status || 200, result: res.result, raw: res };
  }

  return {
    observe(args = {}, callOptions = {}) {
      return call('/screen_api/observe', args || {}, observeTimeoutMs, callOptions);
    },
    act(action, callOptions = {}) {
      if (!action || typeof action !== 'object') {
        return Promise.resolve({
          ok: false,
          code: 'invalid_arguments',
          error: 'act 需要一个严格 JSON 动作对象',
        });
      }
      return call('/screen_api/act', action, actTimeoutMs, callOptions);
    },
    cancel(reason = 'cancel', callOptions = {}) {
      return call('/screen_api/cancel', { reason: String(reason || 'cancel').slice(0, 120) }, cancelTimeoutMs, callOptions);
    },
    bridge,
  };
}

module.exports = { createScreenApiPhoneClient };
