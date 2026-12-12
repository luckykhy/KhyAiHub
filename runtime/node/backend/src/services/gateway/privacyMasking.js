'use strict';

/**
 * privacyMasking.js — Privacy masking for prompts (magpie parity, fail-closed).
 *
 * Swaps secret values for deterministic placeholders before a request leaves the
 * machine, and swaps them back in the reply. Values are held in memory only;
 * the returned text never contains the original secret.
 *
 * Fail-closed: if masking cannot run, mask() returns { ok:false } and the
 * caller must NOT send the request as written.
 */

function hashShort(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0').slice(0, 8);
}

const RULES = [
  // private key blocks
  { type: 'PRIVATE_KEY', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  // common API key prefixes
  { type: 'API_KEY', re: /\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g },
  // JWT
  { type: 'JWT', re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g },
  // email
  { type: 'EMAIL', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

function luhn(num) {
  let sum = 0, alt = false;
  for (let i = num.length - 1; i >= 0; i--) {
    let n = parseInt(num[i], 10);
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}

function findCardNumbers(text) {
  const out = [];
  const re = /\b\d{13,19}\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (luhn(m[0])) out.push({ index: m.index, value: m[0] });
  }
  return out;
}

function createMasker(options) {
  const opts = options || {};
  const vault = new Map(); // placeholder -> original
  const enabledKinds = opts.enabledKinds || null; // null = all

  function kindEnabled(type) {
    if (!enabledKinds) return true;
    return enabledKinds.includes(type);
  }

  function mask(text) {
    if (typeof text !== 'string') return { ok: false, error: 'input not string' };
    try {
      let out = text;
      const counts = {};
      // rule-based
      for (const rule of RULES) {
        if (!kindEnabled(rule.type)) continue;
        out = out.replace(rule.re, (match) => {
          const ph = '{{' + rule.type + '_' + hashShort(match) + '}}';
          vault.set(ph, match);
          counts[rule.type] = (counts[rule.type] || 0) + 1;
          return ph;
        });
      }
      // card numbers (Luhn)
      if (kindEnabled('CARD')) {
        const cards = findCardNumbers(out);
        // replace from end to keep indices valid
        for (let i = cards.length - 1; i >= 0; i--) {
          const c = cards[i];
          const ph = '{{CARD_' + hashShort(c.value) + '}}';
          vault.set(ph, c.value);
          out = out.slice(0, c.index) + ph + out.slice(c.index + c.value.length);
          counts.CARD = (counts.CARD || 0) + 1;
        }
      }
      return { ok: true, text: out, counts };
    } catch (e) {
      return { ok: false, error: String(e && e.message ? e.message : e) };
    }
  }

  function unmask(text) {
    if (typeof text !== 'string') return text;
    let out = text;
    for (const [ph, orig] of vault.entries()) {
      out = out.split(ph).join(orig);
    }
    return out;
  }

  return { mask, unmask, vault };
}

module.exports = { createMasker, hashShort, luhn };
