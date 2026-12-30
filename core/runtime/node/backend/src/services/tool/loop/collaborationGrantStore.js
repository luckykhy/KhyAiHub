'use strict';

/**
 * Project-local persistence for low-risk, non-destructive "always" grants.
 * Secrets and raw parameters are never stored; only the normalized action class
 * and owner/project scope are retained.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function filePath() {
  const { getDataHome } = require('../../../utils/dataHome');
  return path.join(getDataHome(), 'collaboration-grants.json');
}

function projectKey(userId, workspaceRoot) {
  return crypto.createHash('sha256').update(`${userId || ''}\u0000${workspaceRoot || ''}`).digest('hex');
}

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.grants)) return [];
    return parsed.grants.filter((grant) => {
      if (!grant || typeof grant.key !== 'string' || !['task', 'always'].includes(grant.scope)) return false;
      const binding = grant.binding;
      const owner = grant.owner;
      if (!binding || !owner || typeof owner.userId !== 'string' || !owner.userId ||
          typeof binding.workspaceRoot !== 'string' || !binding.workspaceRoot) return false;
      if (binding.irreversible !== false || (Array.isArray(binding.redlines) && binding.redlines.length) ||
          !['safe', 'low', 'medium'].includes(binding.risk)) return false;
      if (grant.scope === 'task' && (typeof owner.taskId !== 'string' || !owner.taskId || binding.taskId !== owner.taskId)) return false;
      return true;
    });
  } catch {
    return [];
  }
}

function save(grants) {
  const target = filePath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, grants }, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
}

function upsert(grant) {
  const grants = load().filter((entry) => entry.key !== grant.key);
  grants.push(grant);
  save(grants);
}

function revoke(key) {
  save(load().filter((entry) => entry.key !== key));
}

module.exports = { filePath, projectKey, load, upsert, revoke };
