import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { computeRequestDigest, type CollaborationRequestV2 } from '@khy/core'
import { ElicitationPanel } from '../src/renderer/components/message/ElicitationPanel'
import type { CollaborationRequest } from '../src/shared/collaboration'

const digest = 'b'.repeat(64)

export const approvalRequest: CollaborationRequest = {
  version: 1,
  subtype: 'can_use_tool',
  kind: 'approval',
  requestId: 'req-approval',
  correlationId: { turnId: 'turn-1', runId: 'run-1', taskId: 'task-1', callId: 'call-1' },
  subject: {
    tool: 'Bash', target: 'rm -rf build', argsDigest: digest, risk: 'critical',
    irreversible: true, policyVersion: 'collaboration-v1',
  },
  presentation: {
    title: '确认删除构建目录',
    summary: '该操作不可逆，需要精确确认。',
    diffPreview: '- build/output.js\n+ (deleted)',
  },
  actions: [
    { id: 'allow-once', label: '允许本次', decision: 'allow', scope: 'once', recommended: true, dangerous: true, requiresTyped: true },
    { id: 'allow-task', label: '本任务同类允许', decision: 'allow', scope: 'task' },
    { id: 'deny', label: '拒绝', decision: 'deny', scope: 'once', dangerous: true },
  ],
  items: [],
  questions: [],
  requireTyped: true,
  expiresAt: 4102444800000,
}

export const clarificationRequest: CollaborationRequest = {
  ...approvalRequest,
  kind: 'clarification',
  requestId: 'req-clarification',
  subject: { ...approvalRequest.subject, tool: 'AskUserQuestion', target: 'user-choice', risk: 'safe', irreversible: false },
  presentation: { title: '请选择实施方式', summary: '这些选择会决定后续实现路径。' },
  actions: [
    { id: 'answer', label: '提交答案', decision: 'answer', scope: 'once', recommended: true },
    { id: 'discuss', label: '先讨论', decision: 'discuss', scope: 'once' },
    { id: 'deny', label: '取消', decision: 'deny', scope: 'once' },
  ],
  questions: [{
    questionId: 'q1',
    header: '实施方式',
    description: '可以多选，推荐项已标出。',
    question: '这次希望包含哪些验证？',
    options: [
      { id: 'unit', label: '单元测试', description: '覆盖纯函数与状态机', preview: 'tests/*.test.cjs' },
      { id: 'ssr', label: 'SSR 布局测试', description: '不引入 jsdom' },
    ],
    multiSelect: true,
    recommendedOptionId: 'unit',
    allowCustom: true,
  }],
  requireTyped: false,
}

export const batchRequest: CollaborationRequest = {
  ...approvalRequest,
  kind: 'batch',
  requestId: 'req-batch',
  subject: { ...approvalRequest.subject, tool: '_batch', target: 'workspace', risk: 'mixed', irreversible: false },
  presentation: { title: '确认执行本批 2 项操作', summary: '可只批准部分项目。' },
  actions: [
    { id: 'allow-all', label: '允许本批', decision: 'allow', scope: 'once', recommended: true },
    { id: 'deny-all', label: '拒绝本批', decision: 'deny', scope: 'once', dangerous: true },
  ],
  items: [
    { itemId: 'item-1', callId: 'call-1', toolName: 'Write', action: 'write', resource: 'src/a.ts', risk: 'medium', redlines: [], fingerprint: digest },
    { itemId: 'item-2', callId: 'call-2', toolName: 'Bash', action: 'execute', resource: 'npm test', risk: 'high', redlines: [], fingerprint: digest },
  ],
  requireTyped: false,
}

const v2Correlation = { sessionId: 'session-1', turnId: 'turn-1', runId: 'run-1', taskId: 'task-1', callId: 'call-1' }
const v2Binding = {
  tool: 'Bash',
  target: { kind: 'command' as const, command: 'rm -rf build' },
  argsDigest: digest,
  policyVersion: 'collaboration-v2',
  risk: 'critical' as const,
  irreversible: true,
  redlines: [],
}

function sealV2<T extends CollaborationRequestV2>(request: T): T {
  const sealed = { ...request } as T
  sealed.requestDigest = computeRequestDigest(sealed)
  return sealed
}

export const approvalRequestV2: CollaborationRequestV2 = sealV2({
  version: 2,
  subtype: 'can_use_tool',
  kind: 'approval',
  requestId: 'req-approval-v2',
  requestDigest: '0'.repeat(64),
  correlationId: v2Correlation,
  binding: v2Binding,
  presentation: {
    title: '确认删除构建目录',
    summary: '该操作不可逆，需要精确确认。',
    diffPreview: [{ kind: 'text', text: '- build/output.js\n+ (deleted)' }],
  },
  actions: approvalRequest.actions,
  items: [{
    itemId: 'item-1', callId: 'call-1', toolName: 'Bash', action: 'execute',
    resource: { kind: 'command', command: 'rm -rf build' }, effect: 'execute', risk: 'critical',
    redlines: [], fingerprint: digest,
  }],
  questions: [],
  typedConfirmation: { required: true, phrase: 'YES' },
  expiresAt: 4102444800000,
})

export const clarificationRequestV2: CollaborationRequestV2 = sealV2({
  version: 2,
  subtype: 'can_use_tool',
  kind: 'clarification',
  requestId: 'req-clarification-v2',
  requestDigest: '0'.repeat(64),
  correlationId: v2Correlation,
  presentation: { title: '请选择实施方式', summary: '这些选择会决定后续实现路径。' },
  actions: clarificationRequest.actions,
  items: [],
  questions: [{
    questionId: 'q1',
    header: '实施方式',
    description: '可以多选，推荐项已标出。',
    question: '这次希望包含哪些验证？',
    options: [
      { id: 'unit', label: '单元测试', description: '覆盖纯函数与状态机', preview: { kind: 'text', text: 'tests/*.test.cjs' } },
      { id: 'ssr', label: 'SSR 布局测试', description: '不引入 jsdom' },
    ],
    multiSelect: true,
    recommendedOptionId: 'unit',
    allowCustom: true,
  }],
  expiresAt: 4102444800000,
})

export const batchRequestV2: CollaborationRequestV2 = sealV2({
  version: 2,
  subtype: 'can_use_tool',
  kind: 'batch',
  requestId: 'req-batch-v2',
  requestDigest: '0'.repeat(64),
  correlationId: v2Correlation,
  binding: { ...v2Binding, tool: '_batch', target: { kind: 'workspace', path: 'workspace' }, risk: 'high', irreversible: false },
  presentation: { title: '确认执行本批 2 项操作', summary: '可只批准部分项目。' },
  actions: batchRequest.actions,
  items: [
    { itemId: 'item-1', callId: 'call-1', toolName: 'Write', action: 'write', resource: { kind: 'file', path: 'src/a.ts' }, effect: 'write', risk: 'medium', redlines: [], fingerprint: digest },
    { itemId: 'item-2', callId: 'call-2', toolName: 'Bash', action: 'execute', resource: { kind: 'command', command: 'npm test' }, effect: 'execute', risk: 'high', redlines: [], fingerprint: digest },
  ],
  questions: [],
  expiresAt: 4102444800000,
})

export function renderApproval() {
  return renderToStaticMarkup(<ElicitationPanel request={approvalRequest} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderClarification() {
  return renderToStaticMarkup(<ElicitationPanel request={clarificationRequest} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderBatch() {
  return renderToStaticMarkup(<ElicitationPanel request={batchRequest} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderApprovalV2() {
  return renderToStaticMarkup(<ElicitationPanel request={approvalRequestV2} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderClarificationV2() {
  return renderToStaticMarkup(<ElicitationPanel request={clarificationRequestV2} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderBatchV2() {
  return renderToStaticMarkup(<ElicitationPanel request={batchRequestV2} onRespond={() => {}} onDismiss={() => {}} />)
}

export function renderSubmittingV2() {
  return renderToStaticMarkup(<ElicitationPanel request={approvalRequestV2} onRespond={() => {}} onDismiss={() => {}} submitting />)
}
