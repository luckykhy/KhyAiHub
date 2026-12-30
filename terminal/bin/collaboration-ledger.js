#!/usr/bin/env node
'use strict';

/** Operator CLI for the authoritative collaboration ledger and its projection. */
const path = require('path');
const service = require('../../core/runtime/node/backend/src/services/collaborationLedgerService');

function usage() {
  return {
    verify: 'node bin/collaboration-ledger.js verify',
    rebuild: 'node bin/collaboration-ledger.js rebuild',
    'genesis-dry-run': 'node bin/collaboration-ledger.js genesis-dry-run [--file <legacy-json>]',
    'genesis-import': 'node bin/collaboration-ledger.js genesis-import --confirm [--file <legacy-json>]',
    timeline: 'node bin/collaboration-ledger.js timeline [--session <id>] [--task <id>] [--request <id>] [--limit <n>]',
    grants: 'node bin/collaboration-ledger.js grants [--user <id>] [--status <status>] [--scope <once|task|always>]',
    revoke: 'node bin/collaboration-ledger.js revoke <grantId> --user <id> --confirm',
  };
}

function parseArgs(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) options[key] = true;
      else { options[key] = next; index += 1; }
    } else options._.push(token);
  }
  return options;
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const command = options._[0];
  if (!command || command === 'help' || options.help) {
    process.stdout.write(`${JSON.stringify(usage(), null, 2)}\n`);
    return;
  }
  let result;
  switch (command) {
    case 'verify':
      result = service.verifyCollaborationLedger();
      break;
    case 'rebuild':
      result = service.rebuildCollaborationProjection();
      break;
    case 'genesis-dry-run':
      result = service.dryRunLegacyCollaboration(options.file ? { filePath: path.resolve(options.file) } : {});
      break;
    case 'genesis-import':
      if (options.confirm !== true) throw new Error('genesis-import requires --confirm');
      result = service.importLegacyCollaboration(options.file ? { filePath: path.resolve(options.file) } : {});
      break;
    case 'timeline':
      result = service.listCollaborationTimeline({
        sessionId: options.session,
        taskId: options.task,
        requestId: options.request,
        limit: Number(options.limit) || 100,
      });
      break;
    case 'grants':
      result = service.listCollaborationGrants({
        userId: options.user,
        status: options.status,
        scope: options.scope,
        limit: Number(options.limit) || 100,
      });
      break;
    case 'revoke': {
      const grantId = options._[1];
      if (!grantId || !options.user) throw new Error('revoke requires <grantId> and --user <id>');
      if (options.confirm !== true) throw new Error('revoke requires --confirm');
      result = service.revokeCollaborationGrant(grantId, { userId: String(options.user), host: 'cli' });
      break;
    }
    default:
      throw new Error(`unknown command: ${command}`);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result && result.ok === false) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}).finally(() => service.resetCollaborationRuntime());
