'use strict';

/**
 * crossAppRunner — 跨应用编排执行器（[DESIGN-ARCH-249] §10）。
 *
 * 一个请求跨多个应用的交互：steps:[{domain, action, params}]，按 nativeApiRegistry
 * 的域路由到各域执行器（filesystem / memory / os-desktop-ui 已接线；
 * 其余域诚实回报 executor 未接线，绝不伪造执行）。
 *
 * 纯编排 + 惰性依赖：domain→executor 映射在此，执行器按需 require。
 */

const fs = require('fs');
const path = require('path');

const MAX_FILE_BYTES = 2 * 1024 * 1024;

function isWired(domain) {
  return domain === 'filesystem' || domain === 'memory' || domain === 'os-desktop-ui';
}

/**
 * 执行单步。
 * @param {object} step {domain, action, params}
 * @returns {Promise<object>} {ok, domain, action, result?, error?}
 */
async function runStep(step) {
  const domain = String((step && step.domain) || '').trim();
  const action = String((step && step.action) || '').trim();
  const params = (step && step.params) || {};
  if (!domain || !action) {
    return { ok: false, domain, action, error: 'step 需要 domain 与 action' };
  }
  if (!isWired(domain)) {
    return {
      ok: false,
      domain,
      action,
      error: `域 ${domain} 的执行器未接线（发现面见 /api/native-apis）；已接线域：filesystem / memory / os-desktop-ui`,
    };
  }
  try {
    let result;
    if (domain === 'filesystem') {
      result = await runFilesystemStep(action, params);
    } else if (domain === 'memory') {
      result = await runMemoryStep(action, params);
    } else {
      result = await runDesktopStep(action, params);
    }
    return { ok: result.success !== false, domain, action, result };
  } catch (err) {
    return { ok: false, domain, action, error: String((err && err.message) || err) };
  }
}

async function runFilesystemStep(action, params) {
  const abs = path.resolve(String(params.path || '').trim());
  if (!abs) return { success: false, error: 'filesystem 需要 params.path' };
  if (action === 'read') {
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return { success: false, error: `文件不存在：${abs}` };
    }
    if (!stat.isFile()) return { success: false, error: `不是文件：${abs}` };
    if (stat.size > MAX_FILE_BYTES) return { success: false, error: `文件过大（>${MAX_FILE_BYTES} 字节）` };
    return { success: true, action, path: abs, content: fs.readFileSync(abs, 'utf-8') };
  }
  if (action === 'write') {
    const content = typeof params.content === 'string' ? params.content : '';
    if (Buffer.byteLength(content, 'utf-8') > MAX_FILE_BYTES) {
      return { success: false, error: `内容过大（>${MAX_FILE_BYTES} 字节）` };
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, abs);
    return { success: true, action, path: abs };
  }
  if (action === 'delete') {
    try {
      fs.unlinkSync(abs);
      return { success: true, action, path: abs };
    } catch (err) {
      return { success: false, error: `删除失败：${(err && err.message) || err}` };
    }
  }
  return { success: false, error: `filesystem 未知 action：${action}（read/write/delete）` };
}

async function runMemoryStep(action, params) {
  const { readMemoryFacade, writeMemoryFacade, deleteMemoryFacade } = require('./memoryBridge');
  if (action === 'read') {
    const result = await readMemoryFacade({ query: String(params.query || ''), limit: params.limit });
    return result.success === true ? result : { success: false, error: result.error || '记忆读取失败' };
  }
  if (action === 'write') {
    const result = await writeMemoryFacade({ type: params.type, name: params.name, content: params.content });
    return result.success === true ? result : { success: false, error: result.error || '记忆写入失败' };
  }
  if (action === 'delete') {
    const result = await deleteMemoryFacade({ type: params.type, name: params.name });
    return result.success === true ? result : { success: false, error: result.error || '记忆删除失败' };
  }
  return { success: false, error: `memory 未知 action：${action}（read/write/delete）` };
}

async function runDesktopStep(action, params) {
  const { DesktopController } = require('./desktopControl');
  const controller = new DesktopController({ sessionId: `cross-app:${Date.now()}` });
  const map = {
    inspect: () => controller.inspect(params),
    listWindows: () => controller.listWindows(),
    desktopIcons: () => controller.desktopIcons(params),
    click: () => controller.click(Number(params.x), Number(params.y)),
    type: () => controller.type(String(params.text || '')),
    clickElement: () => controller.clickElement(params.target, { app: params.app }),
  };
  const fn = map[action];
  if (!fn) return { success: false, error: `os-desktop-ui 未知 action：${action}` };
  return await fn();
}

/**
 * 顺序执行一批跨应用步骤（不改既有状态直到该步成功；失败步记录并继续，
 * stopOnError 时中断）。
 * @param {object[]} steps
 * @param {object} [opts] { stopOnError }
 */
async function runCrossApp(steps, opts = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const results = [];
  for (const step of list) {
    const r = await runStep(step);
    results.push(r);
    if (!r.ok && opts.stopOnError) break;
  }
  const okCount = results.filter((r) => r.ok).length;
  return {
    success: results.some((r) => r.ok) || results.length === 0,
    total: results.length,
    ok: okCount,
    failed: results.length - okCount,
    results,
  };
}

module.exports = {
  runCrossApp,
  runStep,
  isWired,
  _internals: { runFilesystemStep, runMemoryStep, runDesktopStep },
};
