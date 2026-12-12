'use strict';

/**
 * componentRelease.js — Independent component releases (magpie privacy-filter parity).
 *
 * Optional heavy components ship under their own tag prefix as prereleases
 * (never Latest), with SHA256SUMS the main program pins and verifies.
 */

const crypto = require('crypto');

function isComponentTag(tag, prefix) {
  const p = prefix || 'pf-';
  return typeof tag === 'string' && tag.startsWith(p + 'v');
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function parseSums(text) {
  const map = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^([0-9a-f]{64})\s+(.+)$/i);
    if (m) map[m[2].trim()] = m[1].toLowerCase();
  }
  return map;
}

function verifySha256(fileName, buffer, sumsText) {
  const sums = parseSums(sumsText);
  const expected = sums[fileName];
  if (!expected) return { ok: false, reason: 'no pinned sha for ' + fileName };
  const actual = sha256Of(buffer);
  return { ok: actual === expected, expected, actual };
}

function releasePolicy(tag) {
  const component = isComponentTag(tag);
  return { component, prerelease: component, latest: !component };
}

module.exports = { isComponentTag, sha256Of, parseSums, verifySha256, releasePolicy };
