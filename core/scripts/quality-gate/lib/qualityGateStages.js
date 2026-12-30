'use strict';

const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const STAGES = Object.freeze({
  agentRules: { target: 'agent-rules', script: 'core/scripts/ci/check-agent-rules.js', args: ['--changed'] },
  codeStandards: { target: 'code-standards', script: 'core/scripts/ci/check-code-standards.js', args: [] },
  securityHeaders: { target: 'security-headers', script: 'core/scripts/ci/check-security-headers.js', args: [] },
  authSession: { target: 'auth-session', script: 'core/scripts/ci/check-auth-session.js', args: [] },
  apiContracts: { target: 'api-contracts', script: 'core/scripts/ci/check-api-contracts.js', args: [] },
  aiGateway: { target: 'ai-gateway', script: 'core/scripts/ci/check-ai-gateway.js', args: [] },
  dataLifecycle: { target: 'data-lifecycle', script: 'core/scripts/ci/check-data-lifecycle.js', args: [] },
  opsHealth: { target: 'ops-health', script: 'core/scripts/ci/check-ops-health.js', args: [] },
  notifyWebhook: { target: 'notify-webhook', script: 'core/scripts/ci/check-notify-webhook.js', args: [] },
  uploadSafety: { target: 'upload-safety', script: 'core/scripts/ci/check-upload-safety.js', args: [] },
  frontendDesignTokens: { target: 'frontend-design-tokens', script: 'core/scripts/ci/check-frontend-design-tokens.js', args: [] },
  aesthetics: { target: 'aesthetics', script: 'core/scripts/ci/check-aesthetics.js', args: [] },
  providerContract: { target: 'provider-contract', script: 'core/scripts/quality-gate/provider-contract.js', args: [] },
  workflowRegression: { target: 'workflow-regression', script: 'core/scripts/quality-gate/workflow-regression.js', args: [] },
  coverage: { target: 'backend-coverage', script: 'core/scripts/quality-gate/coverage.js', args: [] },
  versionSync: { target: 'version-sync', script: 'core/scripts/ci/check-version-sync.js', args: [] },
  scriptTests: {
    target: 'script-tests',
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    args: ['run', 'test:scripts'],
  },
});

const MODE_STAGES = Object.freeze({
  pr: [
    STAGES.agentRules,
    STAGES.codeStandards,
    STAGES.securityHeaders,
    STAGES.authSession,
    STAGES.apiContracts,
    STAGES.aiGateway,
    STAGES.dataLifecycle,
    STAGES.opsHealth,
    STAGES.uploadSafety,
    STAGES.frontendDesignTokens,
    STAGES.aesthetics,
    STAGES.providerContract,
    STAGES.workflowRegression,
    STAGES.coverage,
  ],
  release: [
    STAGES.agentRules,
    STAGES.codeStandards,
    STAGES.securityHeaders,
    STAGES.authSession,
    STAGES.apiContracts,
    STAGES.aiGateway,
    STAGES.dataLifecycle,
    STAGES.opsHealth,
    STAGES.notifyWebhook,
    STAGES.uploadSafety,
    STAGES.frontendDesignTokens,
    STAGES.aesthetics,
    STAGES.providerContract,
    STAGES.workflowRegression,
    STAGES.coverage,
    STAGES.versionSync,
    STAGES.scriptTests,
  ],
});

function parseMode(argv) {
  const args = argv.slice(2);
  const modeIndex = args.indexOf('--mode');
  if (modeIndex === -1 || !args[modeIndex + 1] || args.length !== 2) {
    throw new Error('usage: node core/scripts/quality-gate/index.js --mode pr|release');
  }
  const mode = args[modeIndex + 1];
  if (!Object.hasOwn(MODE_STAGES, mode)) {
    throw new Error(`invalid mode "${mode}"; expected pr or release`);
  }
  return mode;
}

function selectStages(mode) {
  if (!Object.hasOwn(MODE_STAGES, mode)) throw new Error(`unknown quality-gate mode: ${mode}`);
  return MODE_STAGES[mode].map((stage) => ({ ...stage, args: [...stage.args] }));
}

function resolveStageCommand(stage) {
  if (stage.script) {
    return { command: process.execPath, args: [path.join(REPO_ROOT, stage.script), ...stage.args] };
  }
  return { command: stage.command, args: [...stage.args] };
}

module.exports = { REPO_ROOT, parseMode, selectStages, resolveStageCommand };
