'use strict';

/**
 * attestation.js — Build attestation helpers (magpie parity).
 *
 * Every release asset carries a GitHub Actions build attestation; users verify
 * with `gh attestation verify <file> -R <repo>`.
 */

function verifyCommand(file, repo) {
  return 'gh attestation verify ' + file + ' -R ' + repo;
}

function parseAttestations(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/(\S+)\s+verified/);
    if (m) out.push(m[1]);
  }
  return out;
}

function hasAttestation(file, verifiedFiles) {
  return Array.isArray(verifiedFiles) && verifiedFiles.includes(file);
}

module.exports = { verifyCommand, parseAttestations, hasAttestation };
