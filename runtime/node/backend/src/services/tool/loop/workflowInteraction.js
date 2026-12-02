'use strict';

/**
 * workflowInteraction.js — pure bridge between durable WorkflowRun checkpoints
 * and the collaboration envelope. The workflow state machine remains authoritative.
 */

const { buildQuestionRequest } = require('./interaction');

function requestId(runId, nodeId, revision = 0) {
  return `workflow:${runId}:${nodeId}:${revision}`;
}

function toCollaborationRequest(pending, context = {}) {
  if (!pending || pending.kind === 'quantum' || !pending.nodeId) return null;
  const options = Array.isArray(pending.options) && pending.options.length
    ? pending.options
    : ['继续'];
  const id = requestId(context.runId, pending.nodeId, context.revision || 0);
  return buildQuestionRequest({
    requestId: id,
    correlationId: {
      turnId: `workflow-${context.runId}`,
      runId: String(context.runId || 'workflow-run'),
      taskId: context.taskId,
      callId: `${pending.nodeId}:${context.revision || 0}`,
    },
    input: {
      title: '工作流需要你的回答',
      questions: [{
        questionId: `${pending.nodeId}:question`,
        header: '工作流',
        question: String(pending.question || '请选择'),
        options: options.map((option, index) => ({
          id: `option-${index + 1}`,
          label: String(option),
        })),
        multiSelect: false,
        allowCustom: true,
      }],
    },
  });
}

function toResumePayload(response) {
  if (!response || typeof response !== 'object') return null;
  if (response.decision === 'deny') return null;
  const answers = response.answers || {};
  const first = Object.values(answers)[0];
  const answer = Array.isArray(first) ? first.join(', ') : first == null ? '' : String(first);
  return { answer };
}

module.exports = { requestId, toCollaborationRequest, toResumePayload };
