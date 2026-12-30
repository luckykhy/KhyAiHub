'use strict';

/**
 * tuiEventLog — append internal notifications to a log file (not shown in the
 * sidebar). Kept out of App.js so the render path has no IO and the line
 * ratchet does not move.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function eventLogPath(overridePath) {
  if (overridePath && String(overridePath).trim()) {
    return path.resolve(String(overridePath).trim());
  }
  return path.join(os.homedir(), '.khyquant', 'logs', 'tui-events.log');
}

/**
 * Append one JSON line. Never throws.
 * @param {object} record
 * @param {string} [overridePath]
 * @returns {string} path
 */
function logTuiEvent(record, overridePath) {
  const p = eventLogPath(overridePath);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.appendFileSync(
      p,
      JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n',
      'utf8'
    );
  } catch {
    /* logging must never break the UI */
  }
  return p;
}

module.exports = { eventLogPath, logTuiEvent };
