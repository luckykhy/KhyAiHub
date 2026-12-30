'use strict';

/**
 * esmImport — resolve a package from the shared backend dependency root and
 * load its ESM entry with a file URL.
 *
 * Why: terminal/src/cli moved out of the backend package in the 2026-12
 * restructure, so bare `import('ink')` / `import('ora')` from ESM ignores
 * NODE_PATH and looks only at terminal/node_modules (which does not exist).
 * CJS `require.resolve` honors the launcher/bootstrap NODE_PATH (and the
 * explicit fallback below), then ESM dynamic import loads the resolved file.
 */

const path = require('path');
const { pathToFileURL } = require('url');
const { createRequire } = require('module');

function _repoDependencyRoots() {
  // terminal/src/cli/esmImport.js → repo root is three levels up.
  const repo = path.resolve(__dirname, '..', '..', '..');
  return [
    path.join(repo, 'core', 'runtime', 'node', 'backend', 'node_modules'),
    path.join(repo, 'node_modules'),
    path.join(repo, 'desktop', 'node_modules'),
    path.join(repo, 'web', 'ai-frontend', 'node_modules'),
  ];
}

function resolveNodeDependency(specifier) {
  try {
    return require.resolve(specifier);
  } catch {
    /* NODE_PATH may be absent for direct source invocations */
  }
  for (const root of _repoDependencyRoots()) {
    try {
      // createRequire rooted beside the dependency tree makes bare-specifier
      // exports-map resolution work (packages like ink expose '.' via exports
      // and have no classic main field, so require.resolve(<abs dir>) fails).
      return createRequire(path.join(root, 'noop.js')).resolve(specifier);
    } catch {
      /* try next root */
    }
  }
  throw new Error(`Cannot resolve dependency '${specifier}' from terminal/src/cli (checked backend/root node_modules)`);
}

async function importFromNodeDeps(specifier) {
  const entry = resolveNodeDependency(specifier);
  return import(pathToFileURL(entry).href);
}

module.exports = { resolveNodeDependency, importFromNodeDeps };
