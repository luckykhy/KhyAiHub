'use strict';

// 归位 2026-09-28（[DESIGN-LAY-008] P2 第 20 批）：真身在 D3 共享底座 utils/ansiSanitizer/。
// 本壳只保留路径兼容，不承载任何逻辑；改逻辑请改真身。
module.exports = require('../../../core/runtime/node/backend/src/utils/ansiSanitizer/index');
