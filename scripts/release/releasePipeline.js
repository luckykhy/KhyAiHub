'use strict';

/**
 * releasePipeline.js — Release completeness, Latest arbitration, notes watch.
 *
 * Magpie release.yml parity:
 *  - A release is complete only when every expected asset is present.
 *  - Latest goes to the highest version only (rerun of an older tag must not steal it).
 *  - Missing Chinese notes => file (once) an issue so a human sees it.
 */

function checkAssetCompleteness(actualAssets, expectedCount) {
  const actual = Array.isArray(actualAssets) ? actualAssets : [];
  const expected = (typeof expectedCount === 'number') ? expectedCount : actual.length;
  return {
    complete: actual.length >= expected,
    actual: actual.length,
    expected,
    missing: Math.max(0, expected - actual.length),
  };
}

function parseVersionTag(tag) {
  const m = String(tag || '').match(/^v(\d+(?:\.\d+)*)$/);
  if (!m) return null;
  return m[1].split('.').map(Number);
}

function compareTags(a, b) {
  const pa = parseVersionTag(a) || [];
  const pb = parseVersionTag(b) || [];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

function pickLatestTag(tags, candidate) {
  const valid = (tags || []).filter(t => parseVersionTag(t));
  const all = candidate && parseVersionTag(candidate) ? [...new Set([...valid, candidate])] : valid;
  if (!all.length) return null;
  return all.slice().sort(compareTags).pop();
}

function shouldMarkLatest(candidate, tags) {
  const top = pickLatestTag(tags, candidate);
  return top === candidate;
}

function needsNotesIssue(notesBody) {
  const s = String(notesBody || '');
  return !s.includes('<!-- lang:zh -->');
}

function buildNotesIssueBody(tag) {
  return tag + ' went out with English notes alone. '
    + 'Until Chinese notes are written, apps set to Chinese show commit subjects. '
    + 'The notes writer retries hourly once the notes service answers; hand-written notes below a <!-- lang:zh --> marker are kept.';
}

module.exports = {
  checkAssetCompleteness,
  parseVersionTag,
  compareTags,
  pickLatestTag,
  shouldMarkLatest,
  needsNotesIssue,
  buildNotesIssueBody,
};
