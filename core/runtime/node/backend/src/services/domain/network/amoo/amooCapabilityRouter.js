'use strict';

/**
 * amooCapabilityRouter.js — pure logic: multi-provider capability routing with
 * ordered fallback, timeout, and a per-provider circuit breaker (guide §13.2).
 *
 * The upper layers (business / UI / workflows) only see `capability + params`
 * and a normalized `{value, via, degraded, tried}` result. Providers are plain
 * objects: `{name, priority, supports(capability), invoke(capability, params, opts)}`.
 * Nothing here performs IO or knows about Amoo, adb, or HTTP — the real
 * AmooProvider / LocalProvider / ManualGuideProvider are wired in by the caller,
 * which is also what makes the fallback chain testable without a phone.
 *
 * Non-negotiable from guide §13.2 / §13.10:
 *   - parameter errors and permission denials are NON-retryable and never trigger
 *     a fallback (switching provider cannot fix them);
 *   - user cancellation is re-thrown as-is;
 *   - a provider that keeps failing (default 3 in a row) is skipped for a cooldown
 *     (default 60s) instead of being hammered on every call.
 *
 * @module services/domain/network/amoo/amooCapabilityRouter
 */

class NonRetryableError extends Error {
  constructor(message, code = 'NON_RETRYABLE') {
    super(message || code);
    this.name = 'NonRetryableError';
    this.code = code;
  }
}

class UserCancelledError extends Error {
  constructor(message = 'user cancelled') {
    super(message);
    this.name = 'UserCancelledError';
  }
}

class TimeoutError extends Error {
  constructor(message = 'timeout') {
    super(message);
    this.name = 'TimeoutError';
  }
}

class NoProviderError extends Error {
  constructor(capability) {
    super(`no provider for capability: ${capability}`);
    this.name = 'NoProviderError';
    this.capability = capability;
  }
}

class AllProvidersFailedError extends Error {
  constructor(capability, details = []) {
    super(`all providers failed for ${capability}${details.length ? ` (${details.join('; ')})` : ''}`);
    this.name = 'AllProvidersFailedError';
    this.capability = capability;
    this.details = details.slice();
  }
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new TimeoutError(`timeout ${ms}ms`));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function _isProvider(value) {
  return !!value
    && typeof value === 'object'
    && typeof value.name === 'string'
    && value.name.trim() !== ''
    && typeof value.supports === 'function'
    && typeof value.invoke === 'function';
}

function _supports(provider, capability) {
  try {
    return provider.supports(capability) === true;
  } catch {
    return false;
  }
}

class CapabilityRouter {
  /**
   * @param {Array<{name:string, priority:number, supports:Function, invoke:Function}>} providers
   * @param {{failThreshold?:number, cooldownMs?:number, timeoutMs?:number, now?:Function}} [options]
   */
  constructor(providers = [], options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const list = Array.isArray(providers) ? providers.filter(_isProvider) : [];
    this.providers = list
      .map((provider, order) => ({ provider, order }))
      .sort((a, b) => {
        const pa = Number.isFinite(Number(a.provider.priority)) ? Number(a.provider.priority) : 0;
        const pb = Number.isFinite(Number(b.provider.priority)) ? Number(b.provider.priority) : 0;
        return (pa - pb) || (a.order - b.order);
      })
      .map((entry) => entry.provider);
    this.failThreshold = Number.isFinite(opts.failThreshold) && opts.failThreshold > 0
      ? Math.floor(opts.failThreshold) : 3;
    this.cooldownMs = Number.isFinite(opts.cooldownMs) && opts.cooldownMs >= 0
      ? opts.cooldownMs : 60000;
    this.defaultTimeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs : 15000;
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.breakers = new Map();
  }

  /** Names of providers that currently support the capability (even if breaker is open). */
  availableFor(capability) {
    return this.providers
      .filter((provider) => _supports(provider, capability))
      .map((provider) => provider.name);
  }

  isOpen(name) {
    const breaker = this.breakers.get(name);
    return !!breaker && breaker.openUntil > this.now();
  }

  breakerSnapshot() {
    const out = {};
    for (const [name, breaker] of this.breakers.entries()) {
      out[name] = {
        fails: breaker.fails,
        openUntil: breaker.openUntil,
        open: breaker.openUntil > this.now(),
      };
    }
    return out;
  }

  resetBreakers() {
    this.breakers.clear();
  }

  _recordFailure(name) {
    const prev = this.breakers.get(name) || { fails: 0, openUntil: 0 };
    const fails = prev.fails + 1;
    const openUntil = fails >= this.failThreshold ? this.now() + this.cooldownMs : prev.openUntil;
    this.breakers.set(name, { fails, openUntil });
  }

  _recordSuccess(name) {
    this.breakers.delete(name);
  }

  /**
   * @param {string} capability
   * @param {object} [params]
   * @param {{timeoutMs?:number, confirmed?:boolean, sessionId?:string}} [opts]
   * @returns {Promise<{value:*, via:string, degraded:boolean, tried:string[]}>}
   */
  async invoke(capability, params = {}, opts = {}) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs : this.defaultTimeoutMs;
    const candidates = this.providers.filter((provider) => _supports(provider, capability));
    if (candidates.length === 0) throw new NoProviderError(capability);

    const tried = [];
    const failures = [];

    for (const provider of candidates) {
      if (this.isOpen(provider.name)) {
        failures.push(`${provider.name}: circuit-open`);
        continue;
      }
      tried.push(provider.name);
      try {
        const value = await withTimeout(
          Promise.resolve().then(() => provider.invoke(capability, params, options)),
          timeoutMs,
        );
        this._recordSuccess(provider.name);
        return { value, via: provider.name, degraded: tried.length > 1, tried };
      } catch (err) {
        if (err instanceof NonRetryableError || err instanceof UserCancelledError) throw err;
        const error = err instanceof Error ? err : new Error(String(err));
        this._recordFailure(provider.name);
        failures.push(`${provider.name}: ${error.message}`);
      }
    }

    throw new AllProvidersFailedError(capability, failures);
  }
}

function createCapabilityRouter(providers, options) {
  return new CapabilityRouter(providers, options);
}

module.exports = {
  NonRetryableError,
  UserCancelledError,
  TimeoutError,
  NoProviderError,
  AllProvidersFailedError,
  CapabilityRouter,
  createCapabilityRouter,
};
