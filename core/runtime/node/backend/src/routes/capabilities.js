'use strict';

/**
 * capabilities.js — 能力清单 API + 可点击演示页（[DESIGN-ARCH-249] 万物 API 范式）。
 *
 *   GET  /api/capabilities/demo        自包含 HTML 演示页（公开只读：真实目录 +
 *                                      委托决策 + 契约，不连手机、不发请求、无密钥）
 *   GET  /api/capabilities             能力目录（?q= 检索 / ?layer= 过滤）
 *   GET  /api/capabilities/scenarios   指南 §11 场景速查（自然语言 → 能力）
 *   POST /api/capabilities/plan        统一委托计划（授权/确认/委托/降级/拒绝）
 *
 * 响应契约（§12 统一信封）：成功 { success:true, code:'OK', message, data }；
 * 异常 { success:false, code, message, hint, status }。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const { ok, fail, invalidArg } = require('../services/apiEnvelope');
const catalog = require('../services/domain/network/amoo/amooCapabilityCatalog');
const planner = require('../services/domain/network/amoo/amooCapabilityPlan');
const scenarios = require('../services/domain/network/amoo/amooCapabilityScenarios');
const demo = require('../services/domain/network/amoo/amooCapabilityDemo');

// 演示页：纯只读、自包含（不引用外部脚本、不访问网络、不携带密钥），因此放在
// 鉴权之前，方便在浏览器里直接打开点场景演示。真正执行设备的端点仍走鉴权。
router.get('/demo', (req, res) => {
  try {
    res.type('html').send(demo.renderDemoHtml());
  } catch (err) {
    res.status(500).type('text/plain').send(`演示页渲染失败：${(err && err.message) || err}`);
  }
});

router.use(authMiddleware);

// GET /api/capabilities — 能力目录 / 检索。
router.get('/', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const layer = String(req.query.layer || '').trim().toLowerCase();
    if (q) {
      const matches = catalog.matchCapabilities(q, { limit: 10, ...(layer ? { layer } : {}) });
      return res.json(ok({ query: q, count: matches.length, capabilities: matches }, '能力检索结果'));
    }
    const capabilities = catalog.listCapabilities(layer ? { layer } : {});
    return res.json(ok({ count: capabilities.length, capabilities }, '能力目录已获取'));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `capabilities 查询失败：${(err && err.message) || err}` }));
  }
});

// GET /api/capabilities/scenarios — 指南 §11 场景速查（自然语言实操）。
router.get('/scenarios', (req, res) => {
  try {
    const list = scenarios.listScenarios();
    return res.json(ok({ count: list.length, scenarios: list }, '场景速查已获取'));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `scenarios 查询失败：${(err && err.message) || err}` }));
  }
});

// POST /api/capabilities/plan — 统一委托计划（真实 planDelegation 逻辑）。
router.post('/plan', (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const request = typeof body.request === 'string' ? body.request.trim() : '';
    const capabilityId = typeof body.capabilityId === 'string' ? body.capabilityId.trim() : '';
    if (!request && !capabilityId) {
      return res.status(400).json(invalidArg('需要 request（自然语言）或 capabilityId（点分能力标识）'));
    }
    const plan = planner.planDelegation({
      request,
      capabilityId,
      ready: body.ready,
      confirmed: body.confirmed === true,
      amooAvailable: body.amooAvailable,
      localAvailable: body.localAvailable,
      manualAvailable: body.manualAvailable,
    });
    return res.json(ok({ plan, planText: planner.renderPlanText(plan) }, '委托计划已生成'));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `plan 生成失败：${(err && err.message) || err}` }));
  }
});

module.exports = router;
