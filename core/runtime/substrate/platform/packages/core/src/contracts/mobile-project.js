'use strict';

/**
 * Mobile project workspace contract shared by phone and PC.
 *
 * Keep limits and names mechanically mirrorable into
 * apk/khy-os-client-app/lib/core/projects/project_contract.dart. The phone owns
 * the project directory; the PC keeps a mirror under its data home.
 */

const MOBILE_PROJECT_SCHEMA_VERSION = 1;

const MOBILE_PROJECT_FRAME_TYPES = Object.freeze({
  DEV_PROJECT_SYNC_REQUEST: 'dev:project.sync.request',
  DEV_PROJECT_SYNC_PLAN: 'dev:project.sync.plan',
  DEV_PROJECT_SYNC_PULL: 'dev:project.sync.pull',
  DEV_PROJECT_SYNC_COMMIT: 'dev:project.sync.commit',
  DEV_SESSION_LEASE_REQUEST: 'dev:session.lease.request',
  DEV_SESSION_LEASE_GRANT: 'dev:session.lease.grant',
  DEV_SESSION_HANDOFF: 'dev:session.handoff',
  DEV_BUILD_REQUEST: 'dev:build.request',
  DEV_BUILD_EVENT: 'dev:build.event',
  DEV_BUILD_RESULT: 'dev:build.result',
});

const MOBILE_PROJECT_FRAME_PREFIX = 'dev:';

const MOBILE_PROJECT_LIMITS = Object.freeze({
  SCHEMA_VERSION: MOBILE_PROJECT_SCHEMA_VERSION,
  MANIFEST_NAME: 'project.json',
  MAX_PROJECT_ID_LENGTH: 64,
  MAX_RELATIVE_PATH_LENGTH: 240,
  MAX_EDIT_FILES: 40,
  MAX_EDIT_TOTAL_CHARS: 450000,
  MAX_SNAPSHOTS: 10,
  MAX_READ_BYTES: 262144,
  MAX_SYNC_FILES: 5000,
});

const MOBILE_PROJECT_EXCLUDED_DIRS = Object.freeze([
  '.git', 'node_modules', 'build', 'dist', 'out', '.gradle', '.idea',
  '.dart_tool', '.next', '.cache', '.khy-snapshots',
]);

const MOBILE_PROJECT_EXCLUDED_PATTERNS = Object.freeze([
  '.env', 'credentials', 'secrets', 'local.properties', 'id_rsa', 'id_ed25519',
]);

const MOBILE_PROJECT_EXCLUDED_EXTENSIONS = Object.freeze([
  '.pem', '.key', '.keystore', '.jks', '.p12', '.pfx',
]);

const MOBILE_PROJECT_ALLOWED_TEXT_EXTENSIONS = Object.freeze([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.json', '.md', '.txt', '.svg', '.vue', '.yaml', '.yml', '.xml', '.toml',
  '.ini', '.conf', '.csv', '.webmanifest',
]);

module.exports = {
  MOBILE_PROJECT_SCHEMA_VERSION,
  MOBILE_PROJECT_FRAME_TYPES,
  MOBILE_PROJECT_FRAME_PREFIX,
  MOBILE_PROJECT_LIMITS,
  MOBILE_PROJECT_EXCLUDED_DIRS,
  MOBILE_PROJECT_EXCLUDED_PATTERNS,
  MOBILE_PROJECT_EXCLUDED_EXTENSIONS,
  MOBILE_PROJECT_ALLOWED_TEXT_EXTENSIONS,
};
