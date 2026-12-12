/**
 * catalog.js — 视觉操控能力目录编排器（T-V1）。
 *
 * 刻意**不**自声明纯叶子：本文件做真实的运行时探测（构造 DesktopController、
 * 读浏览器会话活性、解析 gelab 配置），探测经参数注入、可替身、fail-soft——
 * 与能力面契约的分工见 catalogShape.js（形状真源，纯叶子）。
 *
 * 三条执行线：
 *   desktop  desktopControl + computerUse（safetyGate fail-closed）
 *   browser  WebBrowser + browser/*（T-V7 起才有 KHY_BROWSER_CONTROL，此处只报现状）
 *   phone    PhoneGuiAgent + gelab（createAuthorization 逐动作授权）
 */

'use strict';

const { shapeCatalog } = require('./catalogShape');

function _modeOfGate() {
  // 与 safetyGate._envMode 同语义（off/on/ask/strict；空=off）。
  const raw = String(process.env.KHY_DESKTOP_CONTROL || '').trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(raw)) return 'on';
  if (raw === 'ask') return 'ask';
  if (raw === 'strict') return 'strict';
  return 'off';
}

function _probeDesktop(deps) {
  const controller = deps.desktopController || null;
  try {
    const caps = controller.capabilities();
    return {
      line: 'desktop',
      available: !!(caps && caps.success),
      mode: _modeOfGate(),
      detail: caps && caps.summary
        ? `canSee=${!!caps.summary.canSee} canActuate=${!!caps.summary.canActuate}`
        : '',
      tools: ['DesktopControl', 'ComputerUse'],
      reason: caps && caps.success ? '' : 'capabilities() 未成功返回',
    };
  } catch (e) {
    return { line: 'desktop', available: false, reason: `探测失败: ${(e && e.message) || e}` };
  }
}

function _probeBrowser(deps) {
  try {
    const session = deps.browserSession;
    if (!session || typeof session.isActive !== 'function') {
      return { line: 'browser', available: false, reason: 'browserSession 未注入' };
    }
    const active = !!session.isActive();
    return {
      line: 'browser',
      // 会话活着 = 线可用；未持有会话时线仍存在（engine 按需拉起），只是 inactive。
      available: true,
      mode: active ? 'session-active' : 'lazy',
      detail: active ? '当前持有 Playwright 会话' : '未持有会话（按需启动）',
      tools: ['WebBrowser'],
      reason: '',
    };
  } catch (e) {
    return { line: 'browser', available: false, reason: `探测失败: ${(e && e.message) || e}` };
  }
}

function _probePhone(deps) {
  try {
    const gelab = deps.gelabConfig;
    if (!gelab || typeof gelab.resolveGelabConfig !== 'function') {
      return { line: 'phone', available: false, reason: 'gelabConfig 未注入' };
    }
    const cfg = gelab.resolveGelabConfig();
    const enabled = !!(cfg && cfg.enabled !== false);
    const bridge = deps.phoneBridge;
    let device = '';
    if (bridge && typeof bridge.resolvePhoneBridgeConfig === 'function') {
      const bc = bridge.resolvePhoneBridgeConfig();
      device = bc && bc.serial ? String(bc.serial) : '';
    }
    return {
      line: 'phone',
      available: enabled,
      mode: enabled ? 'on' : 'off',
      detail: device ? `serial=${device}` : 'serial 未配置（可用 KHY_PHONE_BRIDGE_SERIAL 指定）',
      tools: ['PhoneGuiAgent', 'AndroidUi', 'PhoneBridge'],
      reason: enabled ? '' : 'gelab 配置未启用',
    };
  } catch (e) {
    return { line: 'phone', available: false, reason: `探测失败: ${(e && e.message) || e}` };
  }
}

/**
 * 产出统一能力目录。任何单线探测失败只降级该线，不影响其他线。
 *
 * @param {object} [deps] 测试注入 { desktopController, browserSession, gelabConfig, phoneBridge }
 * @returns {{enabled, lines: Array, summary: {availableCount, total}}}
 */
function buildCatalog(deps = {}) {
  const probes = [];
  for (const probe of [_probeDesktop, _probeBrowser, _probePhone]) {
    try {
      probes.push(probe(deps));
    } catch (e) {
      probes.push({ line: 'unknown', available: false, reason: `编排失败: ${(e && e.message) || e}` });
    }
  }
  return shapeCatalog(probes);
}

module.exports = { buildCatalog };
