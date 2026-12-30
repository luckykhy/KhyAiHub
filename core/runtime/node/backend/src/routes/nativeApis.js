'use strict';

/**
 * nativeApis.js — 「万物皆 API」原生 API 发现路由（[DESIGN-ARCH-249] §5/§12）。
 *
 * 原则：跨应用的项目本来就有 API 就直接用原生 API；屏幕 API 只是兜底。
 * 本路由回答「目标域该走哪条原生 API、屏幕 API 是不是/为何兜底」——
 * 纯元数据读取（nativeApiRegistry 纯数据），零 IO、零门控依赖。
 *
 * 响应契约（§12 统一信封）：成功 { success:true, code:'OK', message, data }；
 * 异常 { success:false, code, message, hint, status }。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const { listNativeApis, resolveNativeApi } = require('../services/nativeApiRegistry');
const { ok, fail } = require('../services/apiEnvelope');

router.use(authMiddleware);

// GET /api/native-apis — 全表（按 priority 排序）。
router.get('/', (req, res) => {
  try {
    const domains = listNativeApis();
    return res.json(ok(
      { principle: '原生 API 优先：目标域有原生 API 就直接用；屏幕 API 仅在无原生 API 时兜底', count: domains.length, domains },
      '原生 API 路由表已获取',
    ));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `native-apis 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/native-apis/:domain — 单域查询（子串匹配；未命中诚实 404，不猜）。
router.get('/:domain', (req, res) => {
  try {
    const hit = resolveNativeApi(req.params.domain);
    if (!hit) {
      return res.status(404).json(fail('NOT_FOUND', {
        ctx: `未登记该域的原生 API 路由：${req.params.domain}`,
        hint: `已知域：${listNativeApis().map((d) => d.domain).join(', ')}`,
      }));
    }
    return res.json(ok({ domain: hit }, '域路由已获取'));
  } catch (err) {
    return res.status(500).json(fail('INTERNAL_ERROR', { ctx: `native-apis 查询失败：${(err && err.message) || err}` }));
  }
});

module.exports = router;
