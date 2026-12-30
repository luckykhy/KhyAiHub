'use strict';

/**
 * collaborationPolicy.js — product-level collaboration policy over the existing
 * risk gate. It never executes tools and never weakens the canonical permission
 * pipeline; it only classifies what the user should see and whether a proposal
 * may be enforced in the current rollout stage.
 */

const path = require('path');
const { classifyCommandRisk } = require('../../commandRiskClassifier');

const STAGES = Object.freeze({ OBSERVE: 'observe', ASSIST: 'assist', ENFORCE: 'enforce' });
const COLLABORATION_CONTEXT = Symbol.for('khy.collaboration.context');
const MODES = Object.freeze({ CONFIRM: 'confirm', AUTO_EDIT: 'autoEdit', PLAN: 'plan', FULL_ACCESS: 'fullAccess' });
const DECISIONS = Object.freeze({ ALLOW: 'allow', ASK: 'ask', DENY: 'deny' });

const REDLINE = Object.freeze({
  DELETE: 'delete',
  INSTALL: 'install',
  OUTSIDE_WORKSPACE: 'outside-workspace',
  EGRESS: 'egress',
  COMMIT: 'commit',
  PUSH: 'push',
  PUBLISH: 'publish',
  SYSTEM_CONFIG: 'system-config',
  UNKNOWN: 'unknown',
});

const FILE_TARGET_KEYS = [
  'file_path',
  'filePath',
  'path',
  'target',
  'directory',
  'dir',
  'cwd',
  'workspaceRoot',
];
const COMMAND_KEYS = ['command', 'cmd', 'script', 'code'];

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]+/g, '');
}

function firstString(params, keys) {
  for (const key of keys) {
    if (typeof params?.[key] === 'string' && params[key].trim()) return params[key].trim();
  }
  return '';
}

function isPathInside(root, target) {
  if (!root || !target) return false;
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (!relative) return true;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  return true;
}

function targetOf(params) {
  return firstString(params, FILE_TARGET_KEYS);
}

function commandOf(params) {
  return firstString(params, COMMAND_KEYS);
}

function hasUnparseableChain(command) {
  return /(\|\||&&|[|;\n`]|\$\()/.test(command);
}

function commandRedlines(command) {
  const redlines = new Set();
  const normalized = command.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return redlines;

  if (/\bgit\s+commit\b/.test(normalized)) redlines.add(REDLINE.COMMIT);
  if (/\bgit\s+push\b/.test(normalized)) redlines.add(REDLINE.PUSH);
  if (/\bgit\s+reset\s+--hard\b|\bgit\s+clean\b/.test(normalized)) redlines.add(REDLINE.DELETE);
  if (/\b(npm|pnpm|yarn)\s+(install|add|ci)\b|\bpip3?\s+install\b|\bapt(?:-get)?\s+install\b|\bwinget\s+install\b|\bchoco\s+install\b/.test(normalized)) {
    redlines.add(REDLINE.INSTALL);
  }
  if (/\b(curl|wget|invoke-webrequest|invoke-restmethod)\b/.test(normalized)) {
    if (/\b(-x|--request|method|post|put|patch|delete)\b/i.test(command) || /(^|\s)(post|put|patch|delete)(\s|$)/i.test(command) || /(^|\s)(-d|--data|--post-data|--post-file)(=|\s)/i.test(command)) {
      redlines.add(REDLINE.EGRESS);
    }
  }
  if (/\b(npm\s+publish|pnpm\s+publish|yarn\s+publish|scp|rsync)\b/.test(normalized)) redlines.add(REDLINE.PUBLISH);
  if (/(^|[\s;&])(rm|rmdir|del|erase)([\s;&]|$)/i.test(command)) redlines.add(REDLINE.DELETE);

  return redlines;
}

function toolRedlines(toolName, params, ctx) {
  const redlines = new Set();
  const name = normalizeName(toolName);
  const target = targetOf(params);
  const workspaceRoot = ctx.workspaceRoot || ctx.cwd;

  if (/\b(delete|remove|unlink|rmdir|trash)\b/.test(name)) redlines.add(REDLINE.DELETE);
  if (/\b(install|addpackage|packageadd)\b/.test(name)) redlines.add(REDLINE.INSTALL);
  if (/\b(upload|publish|sendemail|sendsms|webhook|postmessage)\b/.test(name)) redlines.add(REDLINE.EGRESS);
  if (/\b(gitcommit|commit)\b/.test(name)) redlines.add(REDLINE.COMMIT);
  if (/\b(gitpush|push)\b/.test(name)) redlines.add(REDLINE.PUSH);
  if (/\b(systemsetting|setconfig|registrywrite)\b/.test(name)) redlines.add(REDLINE.SYSTEM_CONFIG);

  const command = commandOf(params);
  if (command) {
    for (const redline of commandRedlines(command)) redlines.add(redline);
    if (hasUnparseableChain(command)) redlines.add(REDLINE.UNKNOWN);
    if (/\bgit\s+add\s+(-A|--all)(\s|$)/i.test(command)) redlines.add(REDLINE.UNKNOWN);
    if (workspaceRoot) {
      for (const match of command.matchAll(/(?:^|\s)\d*>>?\s*([^\s;&|]+)/g)) {
        const redirectTarget = match[1].replace(/^['"]|['"]$/g, '');
        if (redirectTarget && !isPathInside(workspaceRoot, redirectTarget)) redlines.add(REDLINE.OUTSIDE_WORKSPACE);
      }
    }
  }

  if (target && workspaceRoot && !isPathInside(workspaceRoot, target)) {
    redlines.add(REDLINE.OUTSIDE_WORKSPACE);
  }

  return redlines;
}

function fallbackRisk(toolName, params) {
  const name = normalizeName(toolName);
  const command = commandOf(params);
  if (command) {
    try {
      const assessed = classifyCommandRisk(command);
      return { riskLevel: assessed.risk, isReadOnly: assessed.isReadOnly, isDestructive: assessed.isDestructive, stepType: assessed.isDestructive ? 'human-gate' : 'flexible', reason: assessed.reason };
    } catch {
      return { riskLevel: 'high', isReadOnly: false, isDestructive: false, stepType: 'human-gate', reason: 'command classifier unavailable' };
    }
  }
  if (/^(read|readfile|glob|grep|ls|list|websearch|webfetch|gitstatus)$/.test(name)) {
    return { riskLevel: 'low', isReadOnly: true, isDestructive: false, stepType: 'hardened', reason: 'read-only tool' };
  }
  if (/^(write|writefile|edit|editfile|multiedit|applypatch)$/.test(name)) {
    return { riskLevel: 'medium', isReadOnly: false, isDestructive: true, stepType: 'human-gate', reason: 'write tool' };
  }
  return { riskLevel: 'high', isReadOnly: false, isDestructive: false, stepType: 'human-gate', reason: 'unknown tool' };
}

function classify(toolName, params = {}, context = {}) {
  const ctx = {
    mode: context.mode || MODES.FULL_ACCESS,
    stage: STAGES[String(context.stage || '').toUpperCase()] || STAGES.OBSERVE,
    cwd: context.cwd || process.cwd(),
    workspaceRoot: context.workspaceRoot || context.cwd || process.cwd(),
    taskId: context.taskId || null,
    runId: context.runId || 'run',
    turnId: context.turnId || context.runId || 'turn',
    callId: context.callId || 'call',
    ...(Number(context.wireVersion || context.collaborationWireVersion) === 2 ? { wireVersion: 2 } : {}),
  };

  let risk;
  if (typeof context.assessRisk === 'function') {
    try { risk = context.assessRisk(toolName, params, context.descriptor || null); } catch { risk = fallbackRisk(toolName, params); }
  } else {
    risk = fallbackRisk(toolName, params);
  }

  const redlines = toolRedlines(toolName, params, ctx);
  const command = commandOf(params);
  if (command && !redlines.has(REDLINE.UNKNOWN)) {
    try {
      const commandRisk = classifyCommandRisk(command);
      if (commandRisk.risk === 'critical' || commandRisk.isDestructive) redlines.add(REDLINE.DELETE);
    } catch {
      redlines.add(REDLINE.UNKNOWN);
    }
  }

  const isReadOnly = risk.isReadOnly === true && redlines.size === 0;
  let decision = DECISIONS.ALLOW;
  if (ctx.mode === MODES.PLAN && !isReadOnly) {
    decision = DECISIONS.DENY;
  } else if (redlines.size > 0) {
    decision = DECISIONS.ASK;
  } else if (!isReadOnly) {
    if (ctx.mode === MODES.FULL_ACCESS || ctx.mode === MODES.AUTO_EDIT) decision = DECISIONS.ALLOW;
    else decision = DECISIONS.ASK;
  }

  const enforced = ctx.stage === STAGES.ENFORCE;
  return {
    toolName,
    decision,
    proposedDecision: decision,
    enforced,
    stage: ctx.stage,
    mode: ctx.mode,
    risk: risk.riskLevel,
    riskReason: risk.reason,
    isReadOnly,
    isDestructive: risk.isDestructive === true,
    redlines: Array.from(redlines),
    target: targetOf(params),
    command,
    scope: redlines.size ? ['once'] : isReadOnly ? [] : ['once', 'task', 'always'],
    context: ctx,
  };
}

function batchKey(assessment) {
  const action = assessment.isReadOnly ? 'read' : assessment.redlines.length ? 'redline' : 'write';
  return [assessment.risk, action, assessment.context.workspaceRoot].join('|');
}

function canRemember(assessment, scope) {
  if (!['task', 'always'].includes(scope)) return true;
  return assessment.redlines.length === 0 && assessment.isReadOnly === false && assessment.isDestructive !== true && ['safe', 'low', 'medium'].includes(assessment.risk);
}

module.exports = {
  STAGES,
  MODES,
  DECISIONS,
  REDLINE,
  COLLABORATION_CONTEXT,
  classify,
  batchKey,
  canRemember,
  isPathInside,
  _internal: { commandRedlines, hasUnparseableChain, normalizeName },
};
