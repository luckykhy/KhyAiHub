// Shim: resolve to backend CLI bootstrap via Node module resolution
const path = require('path');

function findBackendCli() {
  // 1. pip bundled: handlers/ -> software/khyquant/handlers/ -> khy_quant/bundled/services/backend/src/cli/
  const bundled = path.resolve(__dirname, '..', 'khy_quant', 'bundled', 'services', 'backend', 'src', 'cli', 'bootstrap.js');
  try { if (require('fs').existsSync(bundled)) return require(bundled); } catch {}
  // 2. source dev: handlers/ -> repo root (5 ups) -> terminal/src/cli/bootstrap.js
  const devCandidates = [
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'terminal', 'src', 'cli', 'bootstrap.js'),
    path.resolve(__dirname, '..', '..', '..', '..', 'core', 'runtime', 'node', 'backend', 'src', 'cli', 'bootstrap.js'),
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'services', 'backend', 'src', 'cli', 'bootstrap.js'),
  ];
  for (const dev of devCandidates) {
    try { if (require('fs').existsSync(dev)) return require(dev); } catch {}
  }
  // 3. fallback no-op (log warning in debug mode)
  try { if (process.env.DEBUG) console.warn('[khyquant] bootstrap fallback: backend CLI not found'); } catch {}
  return { bootstrap: async () => {}, muteDbLogs: () => {}, restoreDbLogs: () => {} };
}

module.exports = findBackendCli();
