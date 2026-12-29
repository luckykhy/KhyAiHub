'use strict';

/**
 * desktopControl/backgroundActuator.js — 后台元素级动作（DESIGN-ARCH-056 背景 CUA）。
 *
 * 与 inputController 的「前台坐标注入」互补：不解手鼠标、不抢焦点，
 * 直接用无障碍原生模式触发控件：
 *   - Windows：UIA InvokePattern / ValuePattern（scripts/win-uia-act.ps1）
 *   - macOS：AXPress / AXValue（System Events JXA）
 * 不支持或元素缺定位标识时诚实返回 unsupported=true，由门面决定回退前台坐标输入。
 *
 * 本模块只负责「怎么在后台动这个元素」，是否放行仍由门面 → safetyGate 前置裁决。
 */

const { execFile } = require('child_process');
const registry = require('./backendRegistry');

const DEFAULT_TIMEOUT_MS = 10000;

function _platformOf(opts) {
  return (opts && opts.platform) || process.platform;
}

function _resolveBackend(platform, deps = {}) {
  if (deps.backend) {
    return deps.backend;
  }
  if (typeof deps.resolveBackend === 'function') {
    return deps.resolveBackend(platform, 'invoke');
  }
  const list = registry.backendsFor(platform, 'invoke');
  return list.length ? list[0] : null;
}

function _runBuilt(built, deps = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const runner = deps.execFile || execFile;
  return new Promise((resolve) => {
    runner(built.cmd, built.args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          error: (err && err.message) || String(err),
          stderr: String(stderr || ''),
          stdout: String(stdout || ''),
        });
      } else {
        resolve({ ok: true, stdout: String(stdout || '') });
      }
    });
  });
}

function _parseResult(stdout) {
  const s = String(stdout || '').trim();
  if (!s) {
    return null;
  }
  try {
    const data = JSON.parse(s);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

function _hasLocator(element) {
  return !!(element && element.locator && typeof element.locator === 'object');
}

function isSupported(platform, deps = {}) {
  const p = platform || process.platform;
  const backend = _resolveBackend(p, deps);
  return !!(backend && backend.ops && (backend.ops.invoke || backend.ops.setValue));
}

/**
 * 后台触发元素主操作（点击/提交/切换）。失败返回 success:false + unsupported 标记，可回退前台。
 * @param {object} element 规范化元素（须带 locator）
 * @param {object} [opts] { platform, targetName, timeoutMs }
 * @param {object} [deps] { execFile, backend, resolveBackend }
 */
async function invoke(element, opts = {}, deps = {}) {
  const platform = _platformOf(opts);
  const backend = _resolveBackend(platform, deps);
  if (!backend || !backend.ops || typeof backend.ops.invoke !== 'function') {
    return {
      success: false,
      unsupported: true,
      background: true,
      error: `平台 ${platform} 未提供后台元素激活后端（回退前台坐标输入）。`,
    };
  }
  if (!_hasLocator(element)) {
    return {
      success: false,
      unsupported: true,
      background: true,
      error: '元素缺少无障碍定位标识（rid/aid/window），无法后台激活（回退前台坐标输入）。',
    };
  }
  const built = backend.ops.invoke(element, opts);
  if (!built) {
    return {
      success: false,
      unsupported: true,
      background: true,
      backend: backend.id,
      error: `后台后端 ${backend.id} 不支持「invoke」。`,
    };
  }
  const res = await _runBuilt(built, deps, opts.timeoutMs);
  if (!res.ok) {
    return {
      success: false,
      background: true,
      backend: backend.id,
      error: res.error,
      stderr: res.stderr,
    };
  }
  const data = _parseResult(res.stdout);
  if (data && data.ok === true) {
    return {
      success: true,
      action: 'invoke',
      method: data.method || 'background-invoke',
      background: true,
      backend: backend.id,
      locator: element.locator,
      elementName: data.name || element.name || '',
    };
  }
  const err =
    (data && (data.error || data.message)) ||
    (res.stdout && res.stdout.trim()) ||
    '后台元素激活未返回成功结果';
  return {
    success: false,
    background: true,
    backend: backend.id,
    error: String(err),
    ...(data && data.error === 'element-not-found' ? { elementNotFound: true } : {}),
  };
}

/**
 * 后台写入文本（UIA ValuePattern / AXValue），不聚焦不点击。
 * @param {object} element
 * @param {string|number} value
 * @param {object} [opts]
 * @param {object} [deps]
 */
async function setValue(element, value, opts = {}, deps = {}) {
  const platform = _platformOf(opts);
  const backend = _resolveBackend(platform, deps);
  const str = value == null ? '' : String(value);
  if (!backend || !backend.ops || typeof backend.ops.setValue !== 'function') {
    return {
      success: false,
      unsupported: true,
      background: true,
      error: `平台 ${platform} 未提供后台写值后端（回退前台点击+输入）。`,
    };
  }
  if (!_hasLocator(element)) {
    return {
      success: false,
      unsupported: true,
      background: true,
      error: '元素缺少无障碍定位标识，无法后台写值（回退前台点击+输入）。',
    };
  }
  const built = backend.ops.setValue(element, str, opts);
  if (!built) {
    return {
      success: false,
      unsupported: true,
      background: true,
      backend: backend.id,
      error: `后台后端 ${backend.id} 不支持「setValue」。`,
    };
  }
  const res = await _runBuilt(built, deps, opts.timeoutMs);
  if (!res.ok) {
    return {
      success: false,
      background: true,
      backend: backend.id,
      error: res.error,
      stderr: res.stderr,
    };
  }
  const data = _parseResult(res.stdout);
  if (data && data.ok === true) {
    return {
      success: true,
      action: 'setvalue',
      method: data.method || 'background-setvalue',
      background: true,
      backend: backend.id,
      locator: element.locator,
      valueLength: str.length,
    };
  }
  const err =
    (data && (data.error || data.message)) ||
    (res.stdout && res.stdout.trim()) ||
    '后台写值未返回成功结果';
  return {
    success: false,
    background: true,
    backend: backend.id,
    error: String(err),
    ...(data && data.error === 'element-not-found' ? { elementNotFound: true } : {}),
  };
}

module.exports = {
  invoke,
  setValue,
  isSupported,
  _internals: { _resolveBackend, _runBuilt, _parseResult, _hasLocator },
};
