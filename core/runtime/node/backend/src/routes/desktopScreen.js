'use strict';

/**
 * desktopScreen.js — 电脑屏幕 API（[DESIGN-ARCH-249]「万物皆 API」）。
 *
 * 读（GET layout/inspect/icons/windows）+ 操作（POST /act 派发 actuate、POST /batch
 * 顺序多步）：任何消费者（脚本/CI/外部程序）无需识图即可结构化拿到屏幕分布并操控。
 *
 * 响应契约（§12 统一信封）：成功 { success:true, code:'OK', message, data }；
 * 异常 { success:false, code, message, hint, status }——按 code 处置、按 hint 自愈。
 *
 * 安全边界：
 *   1) 操作端点全部委派 DesktopController，统一过 safetyGate——门未开诚实
 *      GATE_DENIED(403)，绝不静默放行。
 *   2) KHY_DESKTOP_CONTROL 主开关与审批管线语义不变：HTTP 暴露不改变授权来源。
 *   3) 挂载路径来自 server.js 常量，无硬编码 host:port（RUNTIME-001）。
 */

const express = require('express');
const router = express.Router();

const { authMiddleware } = require('../middleware/auth');
const { DesktopController } = require('../services/desktopControl');
const { deriveDesktopRegions } = require('../services/domain/desktop/desktopControl/desktopLayoutRegions');
const { ok, fail, invalidArg, gateDenied } = require('../services/apiEnvelope');

router.use(authMiddleware);

function controllerOf(req) {
  return new DesktopController({
    sessionId: `http:${String(req.user && req.user.id || 'anon')}:${Date.now()}`,
  });
}

function sendOk(res, data, message) {
  return res.json(ok(data, message));
}

function sendFail(res, envelope) {
  return res.status(envelope.status).json(envelope);
}

// GET /api/desktop-screen/layout — 页面分布 regions（不依赖识图/OCR/截图字节）。
router.get('/layout', async (req, res) => {
  const controller = controllerOf(req);
  try {
    const inspectResult = await controller.inspect({
      clickableOnly: req.query.clickableOnly === 'true',
      app: req.query.app || undefined,
    });
    if (!inspectResult || inspectResult.success === false) {
      return sendFail(res, gateDenied(inspectResult && inspectResult.reason || 'KHY_DESKTOP_CONTROL 未开启'));
    }
    const screenSize = parseScreenSize(req.query.screenW, req.query.screenH);
    const layout = deriveDesktopRegions(inspectResult, {
      maxRegions: clampRegions(req.query.maxRegions),
      screenSize,
    });
    return sendOk(res, {
      platform: inspectResult.platform || null,
      backend: inspectResult.backend || null,
      regions: layout.regions,
      regionsAvailable: layout.regionsAvailable,
      regionsSource: layout.source,
      regionsSummary: layout.summary,
      elementCount: Array.isArray(inspectResult.elements) ? inspectResult.elements.length : 0,
    }, '页面分布已生成（不依赖识图/OCR）');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `layout 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/desktop-screen/inspect — 原始结构化元素清单（clickableOnly 可选）。
router.get('/inspect', async (req, res) => {
  const controller = controllerOf(req);
  try {
    const result = await controller.inspect({
      clickableOnly: req.query.clickableOnly === 'true',
      app: req.query.app || undefined,
    });
    if (!result || result.success === false) {
      return sendFail(res, gateDenied(result && result.reason || 'KHY_DESKTOP_CONTROL 未开启'));
    }
    return sendOk(res, {
      platform: result.platform || null,
      backend: result.backend || null,
      elements: result.elements || [],
      marks: result.marks || [],
      clickable: result.clickable || [],
      count: result.count || 0,
      clickableCount: result.clickableCount || 0,
      source: result.source || null,
    }, '元素清单已获取');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `inspect 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/desktop-screen/icons — 桌面图标清单（Windows SysListView32，无识图依赖）。
router.get('/icons', async (req, res) => {
  const controller = controllerOf(req);
  try {
    const result = await controller.desktopIcons({ clickableOnly: req.query.clickableOnly === 'true' });
    if (!result || result.success === false) {
      return sendFail(res, gateDenied(result && result.reason || 'KHY_DESKTOP_CONTROL 未开启'));
    }
    return sendOk(res, {
      platform: result.platform || null,
      elements: result.elements || [],
      marks: result.marks || [],
      count: result.count || 0,
      source: result.source || null,
    }, '桌面图标清单已获取');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `desktopIcons 失败：${(err && err.message) || err}` }));
  }
});

// GET /api/desktop-screen/windows — 顶层窗口枚举（low 风险只读）。
router.get('/windows', async (req, res) => {
  const controller = controllerOf(req);
  try {
    const result = await controller.listWindows();
    if (!result || result.success === false) {
      return sendFail(res, gateDenied(result && result.reason || 'KHY_DESKTOP_CONTROL 未开启'));
    }
    return sendOk(res, {
      platform: result.platform || null,
      backend: result.backend || null,
      windows: String(result.stdout || '').trim(),
      installHints: result.installHints || [],
    }, '窗口枚举已获取');
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `listWindows 失败：${(err && err.message) || err}` }));
  }
});

// ── 操作端点（actuate，2026-12-29 用户要求每个 API 都有增删改查）──────────────

// POST /api/desktop-screen/act — 单步 actuate 派发（op + 参数）。
router.post('/act', async (req, res) => {
  const controller = controllerOf(req);
  const body = (req && req.body) || {};
  const op = String(body.op || '').trim();
  if (!op) {
    return sendFail(res, invalidArg('act 需要 body.op'));
  }
  try {
    let result;
    switch (op) {
      case 'click':
        result = await controller.click(Number(body.x), Number(body.y));
        break;
      case 'doubleClick':
        result = await controller.doubleClick(Number(body.x), Number(body.y));
        break;
      case 'rightClick':
        result = await controller.rightClick(Number(body.x), Number(body.y));
        break;
      case 'drag':
        result = await controller.drag(Number(body.x), Number(body.y), Number(body.x2), Number(body.y2));
        break;
      case 'scroll':
        result = await controller.scroll(Number(body.dx) || 0, Number(body.dy) || 0);
        break;
      case 'move':
        result = await controller.move(Number(body.x), Number(body.y));
        break;
      case 'type':
        result = await controller.type(String(body.text || ''));
        break;
      case 'typeKeystrokes':
        result = await controller.typeKeystrokes(String(body.text || ''), { delayMs: body.delayMs });
        break;
      case 'key':
        result = await controller.key(String(body.key || ''));
        break;
      case 'hotkey':
        result = await controller.hotkey(Array.isArray(body.keys) ? body.keys : []);
        break;
      case 'clickElement':
        result = await controller.clickElement(body.target, { kind: body.kind, app: body.app, background: body.background });
        break;
      case 'setElementValue':
        result = await controller.setElementValue(body.target, String(body.value == null ? '' : body.value), { app: body.app });
        break;
      case 'fillForm':
        result = await controller.fillForm({ fields: body.fields, submit: body.submit, app: body.app, background: body.background });
        break;
      case 'activate':
        result = await controller.activate(String(body.app || body.name || body.target || ''));
        break;
      case 'closeWindow':
        result = await controller.closeWindow(String(body.app || body.name || body.target || ''));
        break;
      case 'minimizeWindow':
        result = await controller.minimizeWindow(String(body.app || body.name || body.target || ''));
        break;
      default:
        return sendFail(res, invalidArg(`未知 op：${op}；可用：click/doubleClick/rightClick/drag/scroll/move/type/typeKeystrokes/key/hotkey/clickElement/setElementValue/fillForm/activate/closeWindow/minimizeWindow`));
    }
    if (!result || result.success === false) {
      return sendFail(res, gateDenied(result && result.reason || 'actuate 被闸门拒绝'));
    }
    return sendOk(res, { op, result }, `动作 ${op} 已执行`);
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `${op} 失败：${(err && err.message) || err}` }));
  }
});

// POST /api/desktop-screen/batch — 顺序执行一批桌面动作（每步各自过 safetyGate）。
router.post('/batch', async (req, res) => {
  const controller = controllerOf(req);
  const body = (req && req.body) || {};
  const steps = Array.isArray(body.steps) ? body.steps : [];
  if (steps.length === 0) {
    return sendFail(res, invalidArg('batch 需要 body.steps 数组'));
  }
  if (steps.length > 50) {
    return sendFail(res, fail('TOO_LARGE', { ctx: `batch 步数 ${steps.length} > 50` }));
  }
  try {
    const result = await controller.runBatch(steps, {
      stopOnError: body.stopOnError !== false,
      maxSteps: body.maxSteps,
    });
    if (!result || result.success === false) {
      return sendFail(res, gateDenied(result && result.reason || 'actuate 被闸门拒绝'));
    }
    return sendOk(res, { steps: steps.length, result }, `批量 ${steps.length} 步已执行`);
  } catch (err) {
    return sendFail(res, fail('UPSTREAM_ERROR', { ctx: `batch 失败：${(err && err.message) || err}` }));
  }
});

function clampRegions(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 12;
  return Math.max(1, Math.min(24, Math.trunc(n)));
}

function parseScreenSize(wRaw, hRaw) {
  const w = Number(wRaw);
  const h = Number(hRaw);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return { w: Math.trunc(w), h: Math.trunc(h) };
}

module.exports = router;
