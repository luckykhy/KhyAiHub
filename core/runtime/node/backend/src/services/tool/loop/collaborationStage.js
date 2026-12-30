'use strict';

const STAGES = Object.freeze(['observe', 'assist', 'enforce']);

function resolveCollaborationStage(value, env = process.env) {
  const candidate = String(value || env.KHY_HUMAN_AGENT_STAGE || 'observe');
  return STAGES.includes(candidate) ? candidate : 'observe';
}

module.exports = { STAGES, resolveCollaborationStage };
