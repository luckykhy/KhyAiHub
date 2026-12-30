'use strict';

/**
 * playbook.js — 自然语言 → API 翻译手册路由（[DESIGN-ARCH-249] §13）。
 *
 * 手册本身也是 API（万物皆 API）：手机智能体拉取后按意图匹配出该调哪个端点。
 * GET /api/playbook/nl-to-api  拉全表（8 意图）
 * GET /api/playbook/nl-to-api/:intent  拉单条（子串匹配；未命中 NOT_FOUND+已知意图清单）
 *
 * 响应契约（§12 统一信封）。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const { listPlaybook, resolvePlaybook } = require('../services/nlApiPlaybook');
const { ok, fail } = require('../services/apiEnvelope');

router.use(authMiddleware);

// GET /api/playbook/nl-to-api — 全表。
router.get('/nl-to-api', (req, res) => {
  try {
    const entries = listPlaybook();
    return res.json(ok(
      { principle: '自然语言意图 → 按 keywords 匹配 → 调 calls[].api；响应按 §12 信封', count: entries.length, entries },
      'NL→API 翻译手册已获取',
    ));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `playbook 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/playbook/nl-to-api/:intent — 单条（子串匹配）。
router.get('/nl-to-api/:intent', (req, res) => {
  try {
    const intent = String(req.params.intent || '').trim();
    if (!intent) {
      return res.status(400).json(fail('INVALID_ARG', { ctx: '需要 :intent 路径参数' }));
    }
    const hit = resolvePlaybook(intent);
    if (hit.length === 0) {
      return res.status(404).json(fail('NOT_FOUND', {
        ctx: `未命中意图：${intent}`,
        hint: `已知意图：${listPlaybook().map((e) => e.intent).join(', ')}`,
      }));
    }
    return res.json(ok({ matches: hit }, '意图已匹配'));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `playbook 查询失败：${(err && err.message) || err}` }));
  }
});

module.exports = router;
