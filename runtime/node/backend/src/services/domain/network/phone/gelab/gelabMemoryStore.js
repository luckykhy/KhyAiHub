'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getDataDir } = require('../../../../../utils/dataHome');

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
  }
  if (typeof value !== 'string') return value;
  return value
    .replace(/(password|passwd|token|secret|authorization|密码|口令|密钥|验证码|otp)\s*[:=：]?\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\b\d{13,19}\b/g, '[CARD]')
    .replace(/\b\d{6}\b/g, '[OTP]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[EMAIL]');
}

function goalHash(goal) {
  return crypto.createHash('sha256').update(String(goal || '')).digest('hex').slice(0, 16);
}

function createGelabMemoryStore(options = {}) {
  const resolveDir = options.getDataDir || getDataDir;
  const ownerDigest = options.owner
    ? crypto.createHash('sha256').update(String(options.owner)).digest('hex').slice(0, 24)
    : null;
  const root = ownerDigest ? resolveDir('phone', 'gelab', ownerDigest) : resolveDir('phone', 'gelab');
  const notesDir = path.join(root, 'notes');
  const experienceFile = path.join(root, 'experience.json');
  fs.mkdirSync(notesDir, { recursive: true });

  function appendNote(taskId, note) {
    const safeId = String(taskId || 'task').replace(/[^A-Za-z0-9_.-]/g, '_');
    const record = { at: Date.now(), ...redact(note) };
    fs.appendFileSync(path.join(notesDir, `${safeId}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  function loadTaskNotes(taskId) {
    const safeId = String(taskId || 'task').replace(/[^A-Za-z0-9_.-]/g, '_');
    const file = path.join(notesDir, `${safeId}.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }

  function readExperience() {
    if (!fs.existsSync(experienceFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(experienceFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  }

  function findRelevantExperience(goal, app) {
    const query = String(goal || '').toLowerCase();
    return readExperience()
      .filter((item) => {
        if (app && item.app === app) return true;
        const text = String(item.summary || '').toLowerCase();
        return text && query && (query.includes(text.slice(0, 12)) || text.includes(query.slice(0, 12)));
      })
      .sort((a, b) => Number(b.successCount || 0) - Number(a.successCount || 0))
      .slice(0, 5);
  }

  function recordOutcome({ goal, app, summary, success }) {
    const items = readExperience();
    const hash = goalHash(`${app || ''}:${goal || ''}`);
    let item = items.find((entry) => entry.hash === hash);
    if (!item) {
      item = { hash, app: app || null, goal: redact(goal), summary: redact(summary), successCount: 0, failureCount: 0, lastUsedAt: 0 };
      items.push(item);
    }
    const hadSuccess = Number(item.successCount || 0) > 0;
    if (success) {
      item.successCount = Number(item.successCount || 0) + 1;
      item.summary = redact(summary || item.summary);
    } else {
      item.failureCount = Number(item.failureCount || 0) + 1;
      if (!hadSuccess) item.summary = redact(summary || item.summary);
    }
    item.lastOutcome = success ? 'success' : 'failed';
    item.lastUsedAt = Date.now();
    const tmp = `${experienceFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(items.slice(-200), null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, experienceFile);
    return item;
  }

  return { root, appendNote, loadTaskNotes, findRelevantExperience, recordOutcome, redact };
}

module.exports = { createGelabMemoryStore, redact, goalHash };
