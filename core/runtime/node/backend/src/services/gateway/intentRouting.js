'use strict';

/**
 * intentRouting.js — Intent routing: pick target model/group per turn.
 *
 * A small classifier (rule-based or pluggable model fn) reads the user message
 * and returns a label (e.g. 'code','test','chat','complex'). The router maps
 * labels to targets (model id or group id) and falls back to a default.
 *
 * Pure module: classifier is injectable so tests can use deterministic rules.
 */

function createIntentRouter(options) {
  const opts = options || {};
  const rules = Array.isArray(opts.rules) ? opts.rules : [];
  // rules: [{ test: RegExp | fn, label: string }]
  const mapping = opts.mapping || {}; // label -> target
  const defaultTarget = opts.defaultTarget || null;
  const classifier = typeof opts.classifier === 'function' ? opts.classifier : null;

  function classify(text) {
    if (typeof classifier === 'function') {
      try { return classifier(text); } catch { return 'chat'; }
    }
    const t = String(text || '');
    for (const r of rules) {
      if (typeof r.test === 'function' && r.test(t)) return r.label;
      if (r.test instanceof RegExp && r.test.test(t)) return r.label;
    }
    // heuristic fallbacks
    if (/test|spec|unit/i.test(t)) return 'test';
    if (/code|implement|refactor|function/i.test(t)) return 'code';
    if (/explain|what is|how to/i.test(t)) return 'chat';
    return 'chat';
  }

  function route(text) {
    const label = classify(text);
    const target = Object.prototype.hasOwnProperty.call(mapping, label) ? mapping[label] : defaultTarget;
    return { label, target };
  }

  return { classify, route, mapping, defaultTarget };
}

module.exports = { createIntentRouter };
