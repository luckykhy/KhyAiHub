'use strict';

// Re-export facade: the terminal-capability logic lives in utils/terminal/mouseMode.js
// so the generic terminal layer does not depend on the TUI visual shell.
module.exports = require('../../../../core/runtime/node/backend/src/utils/terminal/mouseMode');
