'use strict';

/**
 * memoryDiscipline.js — Memory three disciplines (magpie parity).
 *
 * 1) User-owned files: hash mismatch vs last-written-by-us => user's, never overwrite.
 * 2) Unknown != empty: unreadable meta/index => { ok:false }, write nothing.
 * 3) Journal first: multi-file changes are journaled before any write;
 *    a cut-off change is finished by the next read.
 *
 * Pure helpers; callers own the actual fs I/O.
 */

function hashContent(s) {
  let h = 5381;
  const t = String(s || '');
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, '0') + ':' + t.length;
}

/** lastWrittenHashes: { fileId -> hash }; currentHashes: { fileId -> content } */
function isUserOwned(fileId, currentContent, lastWrittenHashes) {
  if (!lastWrittenHashes || !(fileId in lastWrittenHashes)) return false;
  return hashContent(currentContent) !== lastWrittenHashes[fileId];
}

function readOrUnknown(readFn) {
  try {
    const v = readFn();
    if (v == null) return { ok: false, reason: 'unreadable' };
    return { ok: true, value: v };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function createJournal() {
  const entries = []; // { id, files, state: 'pending'|'applied' }
  let seq = 0;
  return {
    begin(files) {
      const id = 'j' + (++seq);
      entries.push({ id, files: (files || []).slice(), state: 'pending' });
      return id;
    },
    markApplied(id) {
      const e = entries.find(x => x.id === id);
      if (e) e.state = 'applied';
    },
    pending() { return entries.filter(e => e.state === 'pending'); },
    finishPending(applyFn) {
      const done = [];
      for (const e of entries) {
        if (e.state !== 'pending') continue;
        if (typeof applyFn === 'function') applyFn(e);
        e.state = 'applied';
        done.push(e.id);
      }
      return done;
    },
    entries,
  };
}

module.exports = { hashContent, isUserOwned, readOrUnknown, createJournal };
