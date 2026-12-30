'use strict';

/**
 * interaction.js — pure builders for collaboration approvals and questions.
 * Tool execution stays in toolCalling; this module only turns already-classified
 * calls into transport-neutral requests and legacy-compatible mirrors.
 */

const { classify, batchKey, canRemember, REDLINE } = require('./collaborationPolicy');
const { fingerprint, stableStringify } = require('./approvalBroker');

let core = null;
try { core = require('@khy/core'); } catch { core = null; }

function fingerprintArgs(toolName, params, context = {}) {
  if (core && typeof core.fingerprintAction === 'function') {
    return core.fingerprintAction({
      tool: toolName,
      args: params || {},
      cwd: context.cwd,
      workspaceRoot: context.workspaceRoot,
      target: context.target,
    });
  }
  return fingerprint({ tool: toolName, params: params || {}, cwd: context.cwd, workspaceRoot: context.workspaceRoot });
}

function makeBinding(toolName, params, assessment, context = {}) {
  const argsDigest = fingerprintArgs(toolName, params, context);
  return {
    tool: toolName,
    target: assessment.target || '',
    argsDigest,
    risk: assessment.risk,
    irreversible: assessment.isDestructive === true,
    policyVersion: context.policyVersion || 'collaboration-v1',
    workspaceRoot: context.workspaceRoot || context.cwd || '',
    cwd: context.cwd || '',
    redlines: assessment.redlines || [],
    taskId: context.taskId || null,
    runId: context.runId || null,
    callId: context.callId || null,
  };
}

function approvalActions(assessment) {
  const actions = [
    { id: 'allow-once', label: '允许本次', description: '只执行当前这一批操作。', decision: 'allow', scope: 'once', recommended: true },
    { id: 'deny', label: '拒绝', description: '不执行，并保留拒绝原因。', decision: 'deny', scope: 'once', dangerous: true },
  ];
  for (const scope of ['task', 'always']) {
    if (!canRemember(assessment, scope)) continue;
    actions.splice(actions.length - 1, 0, {
      id: `allow-${scope}`,
      label: scope === 'task' ? '本任务同类允许' : '始终允许',
      description: scope === 'task' ? '同一任务内对同类低风险目标生效。' : '仅低风险写入，在当前项目内记住。',
      decision: 'allow',
      scope,
    });
  }
  return actions;
}

function buildApprovalRequest({ requestId, assessment, binding, expiresAt, title, summary }) {
  const redlines = assessment.redlines || [];
  const correlationId = {
    turnId: assessment.context.turnId,
    runId: assessment.context.runId,
    ...(assessment.context.taskId ? { taskId: assessment.context.taskId } : {}),
    callId: assessment.context.callId,
  };
  const request = {
    version: 1,
    type: 'control_request',
    requestId,
    subtype: 'can_use_tool',
    kind: 'approval',
    tool_name: assessment.toolName,
    correlationId,
    subject: {
      tool: assessment.toolName,
      target: binding.target || assessment.command || assessment.toolName,
      argsDigest: binding.argsDigest,
      risk: assessment.risk,
      irreversible: assessment.isDestructive,
      policyVersion: binding.policyVersion,
    },
    presentation: {
      title: title || `确认执行 ${assessment.toolName}`,
      summary: summary || assessment.command || binding.target || assessment.riskReason || '请确认本次操作',
    },
    risk: {
      level: assessment.risk,
      reasons: [assessment.riskReason].filter(Boolean),
      redlines,
      existingGate: redlines.some((entry) => entry !== REDLINE.UNKNOWN),
    },
    evidence: {
      action: assessment.isReadOnly ? 'read' : 'write',
      target: binding.target,
      command: assessment.command || undefined,
      workspaceRoot: binding.workspaceRoot,
    },
    actions: approvalActions(assessment),
    items: [{
      itemId: `${requestId}:1`,
      callId: binding.callId || assessment.context.callId,
      toolName: assessment.toolName,
      action: assessment.isReadOnly ? 'read' : 'write',
      resource: binding.target || assessment.command || assessment.toolName,
      risk: assessment.risk,
      redlines,
      fingerprint: fingerprint(binding),
      binding,
    }],
    questions: [],
    requireTyped: redlines.length > 0,
    typedConfirmation: redlines.length > 0 ? 'YES' : undefined,
    expiresAt,
    stage: assessment.stage,
    input: {
      command: assessment.command || undefined,
      path: binding.target || undefined,
      reason: assessment.riskReason,
      collaboration: { version: 1, kind: 'approval', requestId },
    },
  };
  if (core?.CollaborationRequestSchema) core.CollaborationRequestSchema.parse(request);
  return request;
}

function buildBatchRequest({ requestId, entries, expiresAt }) {
  const items = entries.map((entry, index) => ({
    itemId: `${requestId}:${index + 1}`,
    callId: entry.binding.callId || entry.assessment.context.callId,
    toolName: entry.assessment.toolName,
    action: entry.assessment.isReadOnly ? 'read' : 'write',
    resource: entry.binding.target || entry.assessment.command || entry.assessment.toolName,
    risk: entry.assessment.risk,
    redlines: entry.assessment.redlines,
    fingerprint: fingerprint(entry.binding),
    diffSummary: entry.diffSummary,
    binding: entry.binding,
  }));
  const first = entries[0];
  const request = {
    version: 1,
    type: 'control_request',
    requestId,
    subtype: 'can_use_tool',
    kind: 'batch',
    tool_name: '_batch',
    correlationId: {
      turnId: first?.assessment.context.turnId,
      runId: first?.assessment.context.runId,
      ...(first?.assessment.context.taskId ? { taskId: first.assessment.context.taskId } : {}),
    },
    subject: {
      tool: '_batch',
      target: first?.binding.workspaceRoot || first?.binding.target || 'workspace',
      argsDigest: fingerprint(items.map((item) => item.fingerprint)),
      risk: 'mixed',
      irreversible: false,
      policyVersion: first?.binding.policyVersion || 'collaboration-v1',
    },
    presentation: {
      title: `确认执行本批 ${items.length} 项操作`,
      summary: items.map((item) => item.resource).filter(Boolean).slice(0, 6).join('；') || '请确认本批操作',
    },
    risk: { level: 'mixed', reasons: ['按风险与作用域分组的任务内操作'], redlines: [], existingGate: false },
    evidence: { action: 'batch', target: first?.binding.workspaceRoot, workspaceRoot: first?.binding.workspaceRoot },
    actions: [
      { id: 'allow-all', label: '允许本批', description: '执行本批已列出的操作。', decision: 'allow', scope: 'once', recommended: true },
      { id: 'deny-all', label: '拒绝本批', description: '本批操作全部不执行。', decision: 'deny', scope: 'once', dangerous: true },
    ],
    items,
    questions: [],
    expiresAt,
    stage: first?.assessment.stage,
    input: { items: items.map(({ itemId, toolName, resource }) => ({ itemId, toolName, resource })), collaboration: { version: 1, kind: 'batch', requestId } },
  };
  if (core?.CollaborationRequestSchema) core.CollaborationRequestSchema.parse(request);
  return request;
}

function normalizeQuestions(input = {}) {
  const questions = Array.isArray(input.questions) && input.questions.length
    ? input.questions
    : input.question
      ? [{ question: input.question, header: input.header, options: input.options, multiSelect: input.multiSelect }]
      : [];
  return questions.map((question, index) => ({
    questionId: String(question.id || question.questionId || `q${index + 1}`),
    header: String(question.header || '').slice(0, 12),
    description: question.description ? String(question.description) : undefined,
    question: String(question.question || ''),
    options: (Array.isArray(question.options) ? question.options : []).map((option, optionIndex) => ({
      id: String(option.id || `o${optionIndex + 1}`),
      label: String(option.label || option),
      description: option.description ? String(option.description) : undefined,
      preview: option.preview ? String(option.preview) : undefined,
    })),
    multiSelect: !!question.multiSelect,
    recommendedOptionId: question.recommendedOptionId,
    allowCustom: question.allowCustom !== false,
  }));
}

function buildQuestionRequest({ requestId, input, correlationId, expiresAt }) {
  const questions = normalizeQuestions(input);
  const scope = {
    turnId: correlationId?.turnId || correlationId?.runId || 'turn',
    runId: correlationId?.runId || 'run',
    ...(correlationId?.taskId ? { taskId: correlationId.taskId } : {}),
    callId: correlationId?.callId || requestId,
  };
  const request = {
    version: 1,
    type: 'control_request',
    requestId,
    subtype: 'can_use_tool',
    kind: 'clarification',
    tool_name: 'AskUserQuestion',
    correlationId: scope,
    subject: {
      tool: 'AskUserQuestion',
      target: 'user-choice',
      argsDigest: fingerprintArgs('AskUserQuestion', input, { cwd: correlationId?.cwd, workspaceRoot: correlationId?.workspaceRoot }),
      risk: 'safe',
      irreversible: false,
      policyVersion: input.policyVersion || 'collaboration-v1',
    },
    presentation: {
      title: input.title || '需要你确认几个关键选择',
      summary: questions[0]?.question || '请回答当前问题',
    },
    actions: [{ id: 'answer', label: '提交答案', decision: 'answer', scope: 'once', recommended: true }],
    items: [],
    questions,
    expiresAt,
    stage: input.stage,
    input: { ...input, questions, collaboration: { version: 1, kind: 'clarification', requestId } },
  };
  if (core?.CollaborationRequestSchema) core.CollaborationRequestSchema.parse(request);
  return request;
}

function v2Core() {
  if (!core || typeof core.InternalCollaborationRequestV2Schema?.parse !== 'function') {
    throw new TypeError('collaboration v2 core is unavailable');
  }
  return core;
}

function textValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function riskLevelV2(value) {
  const candidate = textValue(value).toLowerCase();
  if (Object.values(core.RiskLevel).includes(candidate)) return candidate;
  throw new TypeError(`unsupported collaboration risk: ${value === undefined ? 'missing' : String(value)}`);
}

function highestRiskV2(values) {
  const levels = values.map(riskLevelV2);
  const rank = { safe: 0, low: 1, medium: 2, high: 3, critical: 4 };
  return levels.reduce((highest, value) => rank[value] > rank[highest] ? value : highest, 'safe');
}

function redlinesV2(value) {
  const entries = Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : [];
  return [...new Set(entries.map((entry) => {
    const candidate = textValue(entry).toLowerCase();
    return Object.values(core.RedlineCode).includes(candidate) ? candidate : core.RedlineCode.OTHER;
  }))];
}

function resourceRefV2(target, toolName = '', context = {}) {
  const api = v2Core();
  if (target && typeof target === 'object') {
    const parsed = api.ResourceRefSchema.safeParse(target);
    if (parsed.success) return parsed.data;
    throw new TypeError('invalid collaboration resource reference');
  }
  const value = textValue(target);
  if (/^https?:\/\//i.test(value)) {
    const parsed = api.ResourceRefSchema.safeParse({ kind: 'url', url: value });
    if (parsed.success) return parsed.data;
  }
  if (value === 'workspace') return { kind: 'workspace', path: value };
  const command = textValue(context.command);
  if (command && /shell|bash|command|exec|terminal/i.test(toolName)) {
    return { kind: 'command', command };
  }
  if (value && (/^(?:[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(value) || /[\\/]/.test(value) || /\.[a-z0-9]{1,12}$/i.test(value))) {
    return { kind: 'file', path: value };
  }
  // ResourceRef has no display-only variant. Keep an ambiguous target as a
  // workspace reference rather than inventing a file or lowering its risk.
  return { kind: 'workspace', path: value || textValue(context.workspaceRoot) || textValue(context.cwd) || 'workspace' };
}

function resourceString(resource) {
  if (resource.kind === 'command') return resource.command;
  if (resource.kind === 'url') return resource.url;
  return resource.path;
}

function effectV2(toolName, action, assessment = {}) {
  const explicit = textValue(action).toLowerCase();
  if (Object.values(core.ItemEffect).includes(explicit)) return explicit;
  if (explicit === 'delete' || assessment.redlines?.includes(REDLINE.DELETE)) return core.ItemEffect.DELETE;
  if (explicit === 'read' || assessment.isReadOnly === true) return core.ItemEffect.READ;
  if (['egress', 'network', 'fetch', 'upload'].includes(explicit)) return core.ItemEffect.NETWORK;
  if (['install', 'commit', 'push', 'publish', 'system-config', 'execute', 'shell', 'command', 'run'].includes(explicit)) {
    return core.ItemEffect.EXECUTE;
  }
  if (explicit === 'write' || /write|edit|patch/i.test(toolName)) return core.ItemEffect.WRITE;
  throw new TypeError(`unsupported collaboration effect: ${action === undefined ? 'missing' : String(action)}`);
}

function actionV2(toolName, assessment) {
  const explicit = textValue(assessment.action || assessment.effect).toLowerCase();
  if (explicit) return explicit;
  if (assessment.redlines?.includes(REDLINE.DELETE)) return 'delete';
  if (assessment.isReadOnly) return 'read';
  return 'write';
}

function evidenceV2(value) {
  const api = v2Core();
  if (typeof value === 'string') return { kind: 'text', text: value };
  const parsed = api.PresentationEvidenceSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (value && typeof value === 'object') {
    if (Array.isArray(value.files) && value.files.length && value.files.every((entry) => textValue(entry))) {
      return { kind: 'file-list', files: value.files.map(textValue) };
    }
    if (textValue(value.suite) && ['passed', 'failed', 'total'].every((key) => Number.isInteger(value[key]) && value[key] >= 0)) {
      const candidate = { kind: 'test-result', suite: value.suite, passed: value.passed, failed: value.failed, total: value.total };
      const testResult = api.PresentationEvidenceSchema.safeParse(candidate);
      if (testResult.success) return testResult.data;
    }
  }
  throw new TypeError('invalid collaboration presentation evidence');
}

function evidenceListV2(value) {
  if (value === undefined) return undefined;
  return (Array.isArray(value) ? value : [value]).map(evidenceV2);
}

function presentationV2({ title, summary, preview, details, diffPreview, diffSummary }, rawDetails) {
  const presentation = {
    title: textValue(title) || '请确认本次操作',
    summary: textValue(summary) || '请确认本次操作',
  };
  const previewEvidence = evidenceListV2(preview);
  const diffEvidence = evidenceListV2(diffPreview) ||
    (textValue(diffSummary) ? [{ kind: 'diff-summary', summary: diffSummary }] : undefined);
  const detailEvidence = evidenceListV2(details);
  if (previewEvidence) presentation.preview = previewEvidence;
  if (diffEvidence) presentation.diffPreview = diffEvidence;
  if (detailEvidence) presentation.details = detailEvidence;
  if (rawDetails !== undefined) {
    presentation.extensions = [{ version: 1, namespace: 'khy.interaction.details', data: rawDetails }];
  }
  return presentation;
}

function stableId(prefix, value) {
  return `${prefix}-${v2Core().fingerprintActionV2({ tool: 'interaction-id', args: { value }, policyVersion: 'interaction-id-v1' }).slice(0, 24)}`;
}

function bindingV2(toolName, assessment, binding, context = {}, target) {
  const api = v2Core();
  const policyVersion = textValue(binding.policyVersion || context.policyVersion) || 'collaboration-v2';
  const cwd = textValue(binding.cwd || context.cwd);
  const workspaceRoot = textValue(binding.workspaceRoot || context.workspaceRoot) || cwd;
  const argsDigest = api.fingerprintActionV2({
    tool: toolName,
    args: { legacyArgsDigest: binding.argsDigest },
    cwd,
    workspaceRoot,
    target: textValue(target),
    policyVersion,
  });
  return {
    tool: toolName,
    target: resourceRefV2(target ?? binding.target, toolName, { ...context, command: assessment.command }),
    argsDigest,
    ...(cwd ? { cwd } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    policyVersion,
    risk: riskLevelV2(assessment.risk),
    irreversible: assessment.isDestructive === true,
    redlines: redlinesV2(assessment.redlines),
    ...(textValue(binding.taskId || context.taskId) ? { taskId: textValue(binding.taskId || context.taskId) } : {}),
    ...(textValue(binding.runId || context.runId) ? { runId: textValue(binding.runId || context.runId) } : {}),
    ...(textValue(binding.callId || context.callId) ? { callId: textValue(binding.callId || context.callId) } : {}),
  };
}

function itemV2(requestId, index, entry) {
  const api = v2Core();
  const assessment = entry.assessment || {};
  const binding = entry.binding || {};
  const toolName = textValue(assessment.toolName || binding.tool);
  const action = actionV2(toolName, assessment);
  const resource = resourceRefV2(binding.target || assessment.command || assessment.target || entry.resource, toolName, {
    ...assessment.context,
    ...binding,
    command: assessment.command,
  });
  const policyVersion = textValue(binding.policyVersion) || 'collaboration-v2';
  const callId = textValue(binding.callId || assessment.context?.callId) ||
    stableId('call', { requestId, index, toolName, argsDigest: binding.argsDigest });
  const fingerprint = api.fingerprintActionV2({
    tool: toolName,
    args: { legacyArgsDigest: binding.argsDigest, ...(entry.params ? { params: entry.params } : {}) },
    cwd: textValue(binding.cwd),
    workspaceRoot: textValue(binding.workspaceRoot),
    target: resourceString(resource),
    policyVersion,
  });
  return {
    itemId: textValue(entry.itemId) || `${requestId}:${index + 1}`,
    callId,
    toolName,
    action,
    resource,
    effect: effectV2(toolName, action, assessment),
    risk: riskLevelV2(assessment.risk),
    redlines: redlinesV2(assessment.redlines),
    fingerprint,
    ...(textValue(entry.diffSummary) ? { diffSummary: entry.diffSummary } : {}),
  };
}

function parseRequestV2(request) {
  const api = v2Core();
  const candidate = { ...request };
  delete candidate.requestDigest;
  candidate.requestDigest = api.computeRequestDigest(candidate);
  return api.InternalCollaborationRequestV2Schema.parse(candidate);
}

function encodeRequestForHost(request, context = {}) {
  const api = v2Core();
  if (context.wireVersion === 2 || context.collaborationWireVersion === 2) {
    return api.CollaborationRequestV2Schema.parse(request);
  }
  if (typeof api.encodeLegacyRequestV2 === 'function') return api.encodeLegacyRequestV2(request);
  return request;
}

function buildApprovalRequestV2(options) {
  const api = v2Core();
  const { requestId, assessment, binding, expiresAt, title, summary, owner, presentation, details } = options;
  const context = { ...assessment.context, ...binding, ...owner };
  const target = binding.target || assessment.command || assessment.toolName;
  const actionBinding = bindingV2(assessment.toolName, assessment, binding, context, target);
  const item = itemV2(requestId, 0, { assessment, binding });
  const typedConfirmation = assessment.redlines?.length
    ? { required: true, phrase: 'YES' }
    : undefined;
  return parseRequestV2({
    version: api.COLLABORATION_V2_VERSION,
    subtype: 'can_use_tool',
    kind: 'approval',
    requestId,
    correlationId: {
      sessionId: textValue(context.sessionId) || textValue(context.turnId) || textValue(context.runId) || 'session',
      turnId: textValue(context.turnId) || textValue(context.runId) || 'turn',
      runId: textValue(context.runId) || 'run',
      ...(textValue(context.taskId) ? { taskId: context.taskId } : {}),
      ...(textValue(context.callId) ? { callId: context.callId } : {}),
    },
    binding: actionBinding,
    presentation: presentationV2({
      title: title || `确认执行 ${assessment.toolName}`,
      summary: summary || assessment.command || binding.target || assessment.riskReason,
      ...presentation,
    }, details),
    actions: approvalActions(assessment),
    items: [item],
    questions: [],
    ...(typedConfirmation ? { typedConfirmation } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(assessment.stage ? { stage: assessment.stage } : {}),
    fingerprintVersion: api.FINGERPRINT_VERSION,
  });
}

function buildBatchRequestV2({ requestId, entries, expiresAt, owner, presentation, details }) {
  const api = v2Core();
  if (!Array.isArray(entries) || entries.length < 2) throw new TypeError('a collaboration batch requires at least two items');
  const items = entries.map((entry, index) => itemV2(requestId, index, entry));
  const first = entries[0];
  const context = { ...first.assessment.context, ...first.binding, ...owner };
  const policyVersion = textValue(first.binding.policyVersion || context.policyVersion) || 'collaboration-v2';
  const workspaceRoot = textValue(first.binding.workspaceRoot || context.workspaceRoot) || textValue(context.cwd);
  const target = resourceRefV2(first.binding.workspaceRoot || first.binding.target || 'workspace', '_batch', context);
  const binding = {
    tool: '_batch',
    target,
    argsDigest: api.fingerprintActionV2({
      tool: '_batch',
      args: { items: items.map((item) => item.fingerprint) },
      cwd: textValue(first.binding.cwd),
      workspaceRoot,
      target: resourceString(target),
      policyVersion,
    }),
    ...(textValue(first.binding.cwd) ? { cwd: first.binding.cwd } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    policyVersion,
    risk: highestRiskV2(items.map((item) => item.risk)),
    irreversible: items.some((item, index) => entries[index].assessment.isDestructive === true),
    redlines: redlinesV2(items.flatMap((item) => item.redlines)),
    ...(textValue(context.taskId) ? { taskId: context.taskId } : {}),
    ...(textValue(context.runId) ? { runId: context.runId } : {}),
    ...(textValue(context.callId) ? { callId: context.callId } : {}),
  };
  return parseRequestV2({
    version: api.COLLABORATION_V2_VERSION,
    subtype: 'can_use_tool',
    kind: 'batch',
    requestId,
    correlationId: {
      sessionId: textValue(context.sessionId) || textValue(context.turnId) || textValue(context.runId) || 'session',
      turnId: textValue(context.turnId) || textValue(context.runId) || 'turn',
      runId: textValue(context.runId) || 'run',
      ...(textValue(context.taskId) ? { taskId: context.taskId } : {}),
      ...(textValue(context.callId) ? { callId: context.callId } : {}),
    },
    binding,
    presentation: presentationV2({
      title: `确认执行本批 ${items.length} 项操作`,
      summary: items.map((item) => resourceString(item.resource)).slice(0, 6).join('；') || '请确认本批操作',
      diffPreview: presentation?.diffPreview || (() => {
        const summaries = entries.map((entry) => textValue(entry.diffSummary)).filter(Boolean);
        return summaries.length ? [{ kind: 'diff-summary', summary: summaries.join('；') }] : undefined;
      })(),
      ...presentation,
    }, details),
    actions: [
      { id: 'allow-all', label: '允许本批', description: '执行本批已列出的操作。', decision: 'allow', scope: 'once', recommended: true },
      { id: 'deny-all', label: '拒绝本批', description: '本批操作全部不执行。', decision: 'deny', scope: 'once', dangerous: true },
    ],
    items,
    questions: [],
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(first.assessment.stage ? { stage: first.assessment.stage } : {}),
    fingerprintVersion: api.FINGERPRINT_VERSION,
  });
}

function questionsV2(input) {
  const rawQuestions = Array.isArray(input.questions) && input.questions.length
    ? input.questions
    : input.question ? [input] : [];
  return rawQuestions.map((raw, index) => {
    const questionId = textValue(raw.id || raw.questionId) || stableId('q', raw.question || index + 1);
    const header = textValue(raw.header) || `问题 ${index + 1}`;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options = rawOptions.map((option, optionIndex) => {
      const source = typeof option === 'object' && option !== null ? option : { label: String(option) };
      const label = textValue(source.label) || `选项 ${optionIndex + 1}`;
      return {
        id: textValue(source.id) || stableId('o', { questionId, label }),
        label,
        ...(source.description !== undefined ? { description: String(source.description) } : {}),
        ...(source.preview !== undefined ? { preview: evidenceV2(source.preview) } : {}),
      };
    });
    if (!options.length) throw new TypeError('a collaboration question requires at least one option');
    const recommendedOptionId = textValue(raw.recommendedOptionId) ||
      (raw.recommended === true || raw.recommendedOption === true ? options[0].id : undefined);
    if (recommendedOptionId && !options.some((option) => option.id === recommendedOptionId)) {
      throw new TypeError(`unknown recommended option id: ${recommendedOptionId}`);
    }
    return {
      questionId,
      header,
      ...(raw.description !== undefined ? { description: String(raw.description) } : {}),
      question: textValue(raw.question) || header,
      options,
      multiSelect: raw.multiSelect === true,
      ...(recommendedOptionId ? { recommendedOptionId } : {}),
      allowCustom: raw.allowCustom !== false,
    };
  });
}

function buildQuestionRequestV2({ requestId, input = {}, correlationId = {}, expiresAt, owner = {} }) {
  const api = v2Core();
  const questions = questionsV2(input);
  if (!questions.length) throw new TypeError('a clarification request requires at least one question');
  const context = { ...correlationId, ...owner };
  const rawDetails = input.details ?? input.presentation?.details;
  return parseRequestV2({
    version: api.COLLABORATION_V2_VERSION,
    subtype: 'can_use_tool',
    kind: 'clarification',
    requestId,
    correlationId: {
      sessionId: textValue(context.sessionId) || textValue(context.turnId) || textValue(context.runId) || 'session',
      turnId: textValue(context.turnId) || textValue(context.runId) || 'turn',
      runId: textValue(context.runId) || 'run',
      ...(textValue(context.taskId) ? { taskId: context.taskId } : {}),
      ...(textValue(context.callId) ? { callId: context.callId } : {}),
    },
    presentation: presentationV2({
      title: input.title || '需要你确认几个关键选择',
      summary: questions[0].question,
      preview: input.presentation?.preview,
      diffPreview: input.presentation?.diffPreview,
      details: input.presentation?.details,
    }, rawDetails),
    actions: [{ id: 'answer', label: '提交答案', decision: 'answer', scope: 'once', recommended: true }],
    items: [],
    questions,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(input.stage ? { stage: input.stage } : {}),
    fingerprintVersion: api.FINGERPRINT_VERSION,
  });
}

function assertKnownRiskV2(input) {
  const envelope = input && typeof input === 'object' ? input : {};
  const request = envelope.request && typeof envelope.request === 'object' ? envelope.request : envelope;
  const toolInput = request.input && typeof request.input === 'object' ? request.input : request;
  const kind = textValue(request.kind || envelope.request?.kind || toolInput.kind);
  const rawItems = Array.isArray(request.items) ? request.items : Array.isArray(toolInput.items) ? toolInput.items : [];
  const risks = [request.subject?.risk, toolInput.risk, toolInput.level, ...rawItems.map((item) => item?.risk)]
    .filter((value) => value !== undefined);
  for (const risk of risks) {
    const candidate = textValue(risk).toLowerCase();
    if (candidate === 'mixed' && kind === 'batch') continue;
    riskLevelV2(risk);
  }
  if ((kind === 'approval' || kind === 'batch') && risks.length === 0) {
    throw new TypeError('cannot upgrade an approval request without an explicit risk');
  }
}

function toV2Request(request, binding = {}, owner = {}) {
  const api = v2Core();
  assertKnownRiskV2(request);
  const context = { ...binding, ...owner };
  const legacyMixedRisk = request?.subject?.risk === 'mixed' || request?.request?.input?.risk === 'mixed';
  const upgraded = api.upgradeRequestToV2(request, context);
  if (request?.version !== api.COLLABORATION_V2_VERSION) {
    const rawRequest = request?.request && typeof request.request === 'object' ? request.request : request;
    const rawInput = rawRequest?.input && typeof rawRequest.input === 'object' ? rawRequest.input : rawRequest;
    const rawPresentation = rawRequest?.presentation && typeof rawRequest.presentation === 'object'
      ? rawRequest.presentation
      : rawInput;
    const rawItems = Array.isArray(rawRequest.items) ? rawRequest.items : Array.isArray(rawInput.items) ? rawInput.items : [];
    const rawTarget = rawRequest?.subject?.target || rawInput.target || rawInput.resource || rawInput.path || rawInput.command;
    if (upgraded.items.length) {
      upgraded.items = upgraded.items.map((item, index) => {
        const source = rawItems[index] || {};
        const target = source.resource || source.target || rawTarget;
        return { ...item, resource: resourceRefV2(target, item.toolName, { ...context, command: source.command || rawInput.command }) };
      });
    }
    if (upgraded.binding) {
      upgraded.binding.target = resourceRefV2(rawTarget, upgraded.binding.tool, { ...context, command: rawInput.command });
    }
    const presentation = { title: upgraded.presentation.title, summary: upgraded.presentation.summary };
    for (const field of ['preview', 'diffPreview']) {
      try {
        const evidence = evidenceListV2(rawPresentation[field]);
        if (evidence) presentation[field] = evidence;
      } catch { /* unsupported legacy previews are omitted, never made untyped */ }
    }
    if (rawPresentation.details !== undefined) {
      try {
        presentation.details = evidenceListV2(rawPresentation.details);
      } catch {
        presentation.extensions = [{ version: 1, namespace: 'khy.interaction.details', data: rawPresentation.details }];
      }
    }
    upgraded.presentation = presentation;
  }
  if (!upgraded.correlationId.callId && textValue(context.callId)) {
    upgraded.correlationId.callId = textValue(context.callId);
    if (upgraded.binding && !upgraded.binding.callId) upgraded.binding.callId = textValue(context.callId);
  }
  if (upgraded.correlationId.callId === 'legacy-call' && textValue(context.callId)) {
    upgraded.correlationId.callId = textValue(context.callId);
    if (upgraded.binding?.callId === 'legacy-call') upgraded.binding.callId = textValue(context.callId);
  }
  if (upgraded.kind === 'batch' && legacyMixedRisk) {
    upgraded.binding.risk = highestRiskV2(upgraded.items.map((item) => item.risk));
  }
  if (upgraded.kind === 'batch') {
    upgraded.items = upgraded.items.map((item) => ({
      ...item,
      fingerprint: api.fingerprintActionV2({
        tool: item.toolName,
        args: { action: item.action, resource: resourceString(item.resource) },
        target: resourceString(item.resource),
        policyVersion: upgraded.binding.policyVersion,
      }),
    }));
    upgraded.binding.argsDigest = api.fingerprintActionV2({
      tool: '_batch',
      args: { items: upgraded.items.map((item) => item.fingerprint) },
      cwd: upgraded.binding.cwd,
      workspaceRoot: upgraded.binding.workspaceRoot,
      target: resourceString(upgraded.binding.target),
      policyVersion: upgraded.binding.policyVersion,
    });
  }
  return parseRequestV2(upgraded);
}

function fromV2Request(request) {
  const api = v2Core();
  const canonical = api.InternalCollaborationRequestV2Schema.parse(request);
  if (api.computeRequestDigest(canonical) !== canonical.requestDigest) {
    throw new TypeError('requestDigest does not match the request content');
  }
  return api.downgradeRequestToV1(canonical);
}

function readAnswers(response) {
  if (!response || typeof response !== 'object') return {};
  let node = response;
  if (node.type === 'control_response' && node.response) node = node.response;
  const inner = node.response && typeof node.response === 'object' ? node.response : node;
  const behavior = inner.behavior || node.behavior;
  if (behavior === 'deny' || inner.decision === 'deny' || node.decision === 'deny') return { denied: true };
  const ui = inner.updatedInput || node.updatedInput || inner.response?.updatedInput;
  if (ui?.answers && typeof ui.answers === 'object') return { answers: ui.answers };
  if (inner.answers && typeof inner.answers === 'object') return { answers: inner.answers };
  return {};
}

function mapAnswersToToolResult(answers, canonicalQuestions, originalQuestions) {
  if (!answers || typeof answers !== 'object' || !Array.isArray(canonicalQuestions)) return answers;
  const byId = new Map(canonicalQuestions.map((question, index) => [question.questionId, originalQuestions[index] || question]));
  const output = {};
  for (const [key, value] of Object.entries(answers)) {
    const original = byId.get(key);
    if (!original) { output[key] = value; continue; }
    const options = Array.isArray(original.options) ? original.options : [];
    const labelOf = (answer) => {
      if (typeof answer !== 'string') return answer;
      const option = options.find((entry) => entry && typeof entry === 'object' && (entry.id === answer || entry.value === answer));
      return option && (option.label || option.value) || answer;
    };
    output[original.question || original.header || key] = Array.isArray(value) ? value.map(labelOf) : labelOf(value);
  }
  return output;
}

function normalizeToolName(name) {
  return String(name || '').toLowerCase().replace(/[\s_-]/g, '');
}

async function resolveInteractiveQuestions(toolResults, options = {}) {
  const {
    onControlRequest,
    env = process.env,
    originalUserMessage = '',
    intentFrame = null,
    parentAbort = { signal: null },
    collaboration = null,
    onSettled,
  } = options;

  if (require('../../unattendedAutoAnswer').isEnabled(env)) {
    for (const tr of toolResults) {
      const r = tr && tr.result;
      const isQuestion =
        r &&
        r.type === 'question' &&
        (Array.isArray(r.questions) || normalizeToolName(tr.tool) === 'askuserquestion');
      if (!isQuestion) continue;
      const questions = Array.isArray(r.questions) && r.questions.length
        ? r.questions
        : [{ question: r.question, options: r.options || [], multiSelect: !!r.multiSelect }];
      let intentCtx = null;
      try {
        let goalText = '';
        try {
          goalText = (require('../../goalStore').getActiveGoal(process.cwd()) || {}).text || '';
        } catch {
          goalText = '';
        }
        intentCtx = {
          goalText,
          intentAnchors: intentFrame && Array.isArray(intentFrame.detailAnchors) ? intentFrame.detailAnchors : [],
          originalMessage: originalUserMessage || '',
        };
      } catch {
        intentCtx = null;
      }
      let auto = null;
      try {
        auto = require('../../unattendedAutoAnswer').selectAutoAnswers(questions, env, intentCtx);
      } catch {
        auto = null;
      }
      if (auto && auto.answers && Object.keys(auto.answers).length > 0) {
        let output;
        try {
          output = require('../../answerDirectionSynthesis').buildAnswerFeedback({ answers: auto.answers, env });
        } catch {
          output = Object.entries(auto.answers).map(([qText, ans]) => `Q: ${qText}\nA: ${ans}`).join('\n\n');
        }
        let note = '';
        try {
          note = require('../../unattendedAutoAnswer').buildAutoAnswerNote(auto.picks);
        } catch {
          note = '';
        }
        tr.result = {
          success: true,
          output: note ? `${note}\n${output}` : output,
          answers: auto.answers,
          _questionResolved: true,
          _autoAnswered: true,
        };
      } else {
        tr.result = {
          success: true,
          _questionResolved: true,
          output:
            'Unattended auto-answer is enabled but this question had no selectable ' +
            'recommended option. Do NOT stall: choose the most reasonable default ' +
            'from what you already know, state the assumption explicitly, and proceed.',
        };
      }
    }
    return;
  }

  if (typeof onControlRequest === 'function') {
    for (const tr of toolResults) {
      const r = tr && tr.result;
      const isQuestion =
        r &&
        r.type === 'question' &&
        (Array.isArray(r.questions) || normalizeToolName(tr.tool) === 'askuserquestion');
      if (!isQuestion) continue;
      const questions = Array.isArray(r.questions) && r.questions.length
        ? r.questions
        : [{ question: r.question, options: r.options || [], multiSelect: !!r.multiSelect }];
      let contextNote = '';
      try {
        contextNote = require('../../questionQuality').buildQuestionContextNote(questions, {
          originalMessage: originalUserMessage || '',
          intentSummary: intentFrame && intentFrame.summary,
          env,
        }).note;
      } catch {
        contextNote = '';
      }
      let ctrlResp = null;
      let canonicalRequest = null;
      let canonicalQuestions = [];
      try {
        const requestId = `auq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        let controlRequest = {
          requestId,
          request: {
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            input: {
              ...(r.input || {}),
              questions,
              ...(contextNote ? { contextNote } : {}),
            },
          },
        };
        if (collaboration && collaboration.enabled) {
          const canonical = buildQuestionRequestV2({
            requestId,
            correlationId: collaboration,
            owner: collaboration,
            input: { ...(r.input || {}), questions, ...(contextNote ? { contextNote } : {}), stage: collaboration.stage },
          });
          canonicalRequest = canonical;
          canonicalQuestions = canonical.questions;
          controlRequest = encodeRequestForHost(canonical, collaboration);
        }
        ctrlResp = await require('../../controlRequestGuard').guardControlRequest(
          onControlRequest(controlRequest),
          {
            signal: parentAbort.signal,
            env,
            onSettled: () => onSettled?.(),
          }
        );
      } catch {
        ctrlResp = null;
      }
      if (canonicalRequest && ctrlResp && ctrlResp.version === 2) {
        try {
          ctrlResp = v2Core().validateResponseAgainstRequest(canonicalRequest, ctrlResp);
        } catch {
          ctrlResp = null;
        }
      }
      const parsed = readAnswers(ctrlResp);
      if (parsed.denied) {
        tr.result = {
          success: true,
          output: 'User declined to answer the question(s).',
          _questionResolved: true,
        };
        continue;
      }
      if (parsed.answers && Object.keys(parsed.answers).length > 0) {
        const answers = mapAnswersToToolResult(parsed.answers, canonicalQuestions, questions);
        let output;
        try {
          output = require('../../answerDirectionSynthesis').buildAnswerFeedback({ answers, env });
        } catch {
          output = Object.entries(answers).map(([qText, ans]) => `Q: ${qText}\nA: ${ans}`).join('\n\n');
        }
        tr.result = { success: true, output, answers, _questionResolved: true };
      }
    }
    return;
  }

  if (require('../../../utils/envFlagEnabled')(env.KHY_ASK_NOCHANNEL_STRICT, true)) {
    for (const tr of toolResults) {
      const r = tr && tr.result;
      const isQuestion =
        r &&
        r.type === 'question' &&
        (Array.isArray(r.questions) || normalizeToolName(tr.tool) === 'askuserquestion');
      if (!isQuestion) continue;
      const questions = Array.isArray(r.questions) && r.questions.length
        ? r.questions
        : [{ question: r.question, options: r.options || [], multiSelect: !!r.multiSelect }];
      const summary = questions.map((q, i) => {
        const opts = Array.isArray(q.options)
          ? q.options.map((o) => (typeof o === 'string' ? o : o.label)).filter(Boolean).join(' | ')
          : '';
        return `  ${i + 1}. ${q.question || ''}${opts ? `\n     options: ${opts}` : ''}`;
      }).join('\n');
      tr.result = {
        success: true,
        _questionResolved: true,
        output:
          'No interactive user channel is available in this context, so your ' +
          'question(s) cannot be answered live:\n' +
          `${summary}\n\n` +
          'Do NOT stall waiting for an answer. Choose the most reasonable ' +
          'default from the information you already have, state the assumption ' +
          'you are making explicitly, and proceed. If a decision genuinely ' +
          'cannot be made safely without the user, clearly flag it as an open ' +
          'item requiring user confirmation in your final summary rather than ' +
          'guessing on an irreversible action.',
      };
    }
  }
}

function planPreflight(toolCalls = [], context = {}) {
  const groups = new Map();
  for (let index = 0; index < (toolCalls || []).length; index += 1) {
    const call = toolCalls[index];
    if (!call || call.legacy || call.name === '_legacy_cmd') continue;
    const callContext = { ...context, callId: call.id || call.callId || `call-${index + 1}` };
    call._collaborationCallId = callContext.callId;
    let params = call.params || {};
    try {
      params = require('../../claudeCompat').normalizeToolParams(call.name, params);
      params = require('../toolParamNaming').expandParamAliases(params);
      const { rewriteWindowsDesktopPath } = require('../../../utils/pathCompat');
      for (const key of ['path', 'file_path', 'filePath', 'inputPath', 'outputPath', 'directory', 'dir']) {
        if (typeof params[key] === 'string' && params[key].trim()) params[key] = rewriteWindowsDesktopPath(params[key]);
      }
    } catch { /* keep raw params */ }
    const assessment = classify(call.name, params, callContext);
    if (assessment.decision !== 'ask' || assessment.redlines.length || assessment.isReadOnly) continue;
    const key = batchKey(assessment);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ call, assessment, binding: makeBinding(call.name, params, assessment, callContext) });
  }
  if (!groups.size) return null;
  const entries = Array.from(groups.values()).sort((a, b) => b.length - a.length)[0];
  const requestId = context.requestId || `batch_${fingerprint(entries.map((entry) => entry.binding))}`;
  return {
    interactive: context.stage === 'assist' || context.stage === 'enforce',
    entries,
    itemBindings: entries.map((entry, index) => ({ itemId: `${requestId}:${index + 1}`, binding: entry.binding })),
    request: buildBatchRequestV2({
      requestId,
      entries,
      expiresAt: context.expiresAt,
      owner: context,
    }),
  };
}

async function requestCollaborationApproval({ requestId, assessment, binding, broker, onControlRequest, owner, expiresAt, signal = null }) {
  if (!broker || typeof onControlRequest !== 'function') {
    return { decision: 'deny', scope: 'once', reason: 'no-interaction-channel' };
  }
  // The host-visible request and the broker must share one absolute deadline.
  // Missing expiresAt uses the broker's canonical TTL instead of creating an
  // unbounded wait when the host never answers.
  const canonicalExpiresAt = expiresAt === undefined ? broker.now() + broker.ttlMs : expiresAt;
  const request = buildApprovalRequestV2({ requestId, assessment, binding, expiresAt: canonicalExpiresAt, owner });
  const registered = broker.register({ request, binding, owner });
  if (typeof assessment.onCollaborationEvent === 'function') {
    assessment.onCollaborationEvent(require('./collaborationEvents').interactionRequested(request));
  }
  const wireRequest = encodeRequestForHost(request, { ...assessment.context, ...owner });
  const resolutionOwner = { ...broker.currentContext(), ...owner };
  const approvalSignal = signal || assessment.context?.abortSignal || assessment.context?.signal || null;
  const remainingMs = canonicalExpiresAt - broker.now();
  if (remainingMs <= 0 || approvalSignal?.aborted) {
    broker.resolve(requestId, null, resolutionOwner);
    return registered.promise;
  }
  let response;
  try {
    // Force the guard on for collaboration approvals: KHY_CONTROL_REQUEST_GUARD
    // is a legacy convenience switch and must not re-open an unbounded host wait.
    response = await require('../../controlRequestGuard').guardControlRequest(
      Promise.resolve().then(() => onControlRequest(wireRequest)),
      {
        signal: approvalSignal,
        timeoutMs: Math.min(remainingMs, 2147483647),
        env: { KHY_CONTROL_REQUEST_GUARD: '1' },
      }
    );
  } catch {
    response = null;
  }
  broker.resolve(requestId, response, resolutionOwner);
  return registered.promise;
}

module.exports = {
  makeBinding,
  buildApprovalRequest,
  buildBatchRequest,
  buildQuestionRequest,
  buildApprovalRequestV2,
  buildBatchRequestV2,
  buildQuestionRequestV2,
  toV2Request,
  fromV2Request,
  normalizeQuestions,
  readAnswers,
  resolveInteractiveQuestions,
  requestCollaborationApproval,
  planPreflight,
  stableStringify,
};
