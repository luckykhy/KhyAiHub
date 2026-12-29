'use strict';

/**
 * screen_api — the only new tool for "手机屏幕即 API".
 *
 * It exposes the phone Bridge's three primitives (observe / act / cancel) and a
 * single natural-language entry (`run`) that drives ScreenPlanner's outline +
 * strict JSON steps through the existing phone bridge credential. It does not
 * touch the existing agent loop; the parent planner receives verifiable steps.
 */

const { BaseTool } = require('../_baseTool');
const { createGelabGateway } = require('../../services/domain/network/phone/gelab/gelabGateway');
const { createScreenApiPhoneClient } = require('../../services/crossPlatform/screenApi/screenApiClient');
const { createScreenPlanner } = require('../../services/crossPlatform/screenApi/screenPlanner');
const { runScreenTask, DEFAULT_MAX_STEPS } = require('../../services/crossPlatform/screenApi/screenApiRunner');
const { derivePageRegions } = require('../../services/crossPlatform/screenApi/pageLayoutRegions');

const TOOL_ACTIONS = new Set(['run', 'observe', 'act', 'cancel', 'status', 'layout']);
const PHONE_ACTIONS = new Set(['tap', 'type', 'scroll', 'back', 'home', 'wait', 'finish', 'ask_user']);

let activeRun = null;
let lastRunSummary = null;

function resolveModel(gateway, explicit, env, contextModel) {
  if (explicit && explicit !== 'auto') return String(explicit).trim();
  if (contextModel && contextModel !== 'auto') return String(contextModel).trim();
  if (env.KHY_SCREEN_API_MODEL && env.KHY_SCREEN_API_MODEL !== 'auto') return String(env.KHY_SCREEN_API_MODEL).trim();
  if (env.GATEWAY_PREFERRED_MODEL) return String(env.GATEWAY_PREFERRED_MODEL).trim();
  try {
    const state = gateway.getActiveAdapter?.();
    if (state && state.activeModel && state.activeModel !== 'auto') return String(state.activeModel).trim();
  } catch {
    /* fall through to auto */
  }
  return 'auto';
}

function stripScreenshot(snapshot, includeScreenshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const copy = { ...snapshot };
  const hasShot = typeof copy.screenshotBase64 === 'string' && copy.screenshotBase64.length > 0;
  if (!includeScreenshot) {
    delete copy.screenshotBase64;
    copy.screenshotIncluded = false;
    copy.screenshotAvailable = copy.screenshotAvailable === true || hasShot;
  } else {
    copy.screenshotIncluded = hasShot;
  }
  return copy;
}

function actionFromParams(params) {
  if (params && typeof params.actionJson === 'string' && params.actionJson.trim()) {
    try {
      return JSON.parse(params.actionJson);
    } catch (err) {
      return { error: `actionJson 不是合法 JSON：${err.message}` };
    }
  }
  const source = params && params.screenAction && typeof params.screenAction === 'object'
    ? params.screenAction
    : params;
  if (!source || typeof source !== 'object') return { error: 'act 需要 actionJson 或动作字段' };
  const action = {};
  for (const key of ['action', 'target', 'reason', 'text', 'direction', 'amount', 'ms', 'status', 'summary', 'question']) {
    if (source[key] !== undefined) action[key] = source[key];
  }
  if (!action.action) return { error: 'act 缺少动作字段 action' };
  return action;
}

class ScreenApiTool extends BaseTool {
  static toolName = 'screen_api';
  static category = 'system';
  static risk = 'high';
  static aliases = ['ScreenApi', 'phone_screen_api', '手机屏幕即API'];
  static searchHint = 'drive Android phone screen via accessibility snapshot + OCR + structured tap/type/scroll actions';
  static shouldDefer = true;
  static maxResultSizeChars = 30000;

  isReadOnly(input = {}) {
    const action = input && input.action;
    return action === 'observe' || action === 'status' || action === 'layout';
  }

  isConcurrencySafe() {
    return false;
  }

  isDestructive(input = {}) {
    const action = input && input.action;
    return action === 'run' || action === 'act' || action === 'cancel' || PHONE_ACTIONS.has(action);
  }

  prompt() {
    return '- 手机屏幕即 API：让 KhyAiHub 通过手机 Bridge 读取当前屏幕（节点树+离线 OCR）并按严格 JSON 动作操作手机界面。\n'
      + '- 用户给自然语言指令时用 action="run" + instruction；ScreenPlanner 只产出 node.ref/OCR/兜底坐标动作，返回每步 reason 与 action_result。\n'
      + '- 不要用于本机桌面操作、文件/命令或已由其他工具覆盖的对话；截图内容不回传模型，只传节点文字/OCR 行。\n'
      + '- 支付/银行/券商界面及密码/验证码框会自动触发 ask_user；手机悬浮停止按钮可随时取消。\n'
      + '- 需要精确单步时可用 action="observe"/"act"/"cancel"；需要先 khy phone pair 配对。\n'
      + '- 页面分布（不依赖识图/OCR）：action="layout" 返回 regions（label/role/bounds/nodeRefs/clickableRefs），优先手机无障碍树分组，退化时后端从 treeNodes 合并，再退化为屏幕网格；可传 maxRegions（1–24）。';
  }

  get inputSchema() {
    return {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          description: 'run（自然语言任务，默认）/ observe（快照）/ act（单步动作）/ cancel / status / layout（页面分布，不依赖识图）。Example: "run".',
        },
        instruction: {
          type: 'string',
          maxLength: 2000,
          description: 'run 的自然语言任务目标。Example: "打开设置并查看 WLAN 列表".',
        },
        actionJson: {
          type: 'string',
          maxLength: 4000,
          description: 'act 的严格 JSON 动作字符串（与手机协议一致）。Example: "{\\"action\\":\\"back\\"}".',
        },
        model: {
          type: 'string',
          maxLength: 200,
          description: 'run 的规划模型；省略时用当前会话模型或 auto。Example: "auto".',
        },
        maxSteps: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: `run 的最大步数（默认 ${DEFAULT_MAX_STEPS}）。Example: 10.`,
        },
        displayId: {
          type: 'integer',
          description: 'observe/act 的目标显示器 id，默认 0。Example: 0.',
        },
        newSession: {
          type: 'boolean',
          description: 'observe 是否开启新任务会话（默认 false）。Example: true.',
        },
        includeScreenshotBase64: {
          type: 'boolean',
          description: 'observe 是否在工具结果中包含截图 base64（默认 false，避免模型上下文被截断）。Example: false.',
        },
        maxRegions: {
          type: 'integer',
          minimum: 1,
          maximum: 24,
          description: 'layout 返回的区域数上限（默认 12，手机端最多 12，后端树合并可到 24）。Example: 9.',
        },
      },
      required: [],
    };
  }

  getActivityDescription(input = {}) {
    const action = input && input.action ? String(input.action) : 'run';
    const task = input && input.instruction ? `:${String(input.instruction).slice(0, 40)}` : '';
    return `手机屏幕API:${action}${task}`;
  }

  async _client() {
    return createScreenApiPhoneClient({ env: process.env });
  }

  async execute(params = {}, context = {}) {
    const env = process.env;
    const rawAction = typeof params.action === 'string' ? params.action.trim() : '';
    try {
      if (rawAction && PHONE_ACTIONS.has(rawAction)) {
        return await this._executeAct(params, context);
      }
      let action = rawAction;
      if (!action) action = params.instruction ? 'run' : 'observe';
      if (!TOOL_ACTIONS.has(action)) {
        return { success: false, error: `未知 action:${action}；可用：run / observe / act / cancel / status` };
      }
      if (action === 'observe') {
        const client = await this._client();
        const args = { newSession: params.newSession === true };
        if (params.displayId !== undefined) args.displayId = params.displayId;
        const res = await client.observe(args, { wake: true });
        if (!res.ok) return { success: false, action, error: res.error, code: res.code, detail: res.detail };
        return {
          success: res.result && res.result.ok === true,
          action,
          snapshot: stripScreenshot(res.result, params.includeScreenshotBase64 === true),
          ...(res.result && res.result.ok === false ? { error: res.result.message, code: res.result.code } : {}),
        };
      }
      if (action === 'act') {
        return await this._executeAct(params, context);
      }
      if (action === 'layout') {
        const client = await this._client();
        const args = { newSession: params.newSession === true };
        if (params.displayId !== undefined) args.displayId = params.displayId;
        const res = await client.observe(args, { wake: true });
        if (!res.ok) return { success: false, action, error: res.error, code: res.code, detail: res.detail };
        const snapshot = stripScreenshot(res.result, false);
        const layout = derivePageRegions(snapshot, { maxRegions: params.maxRegions });
        return {
          success: snapshot && snapshot.ok === true,
          action,
          layout: true,
          snapshot,
          regions: layout.regions,
          regionsAvailable: layout.regionsAvailable,
          regionsSource: layout.source,
          regionsSummary: layout.summary,
          ...(snapshot && snapshot.ok === false ? { error: snapshot.message, code: snapshot.code } : {}),
        };
      }
      if (action === 'status') {
        const res = await (await this._client()).observe({}, { wake: true });
        return {
          success: res.ok,
          action,
          running: Boolean(activeRun),
          activeTask: activeRun ? { taskId: activeRun.taskId, startedAt: activeRun.startedAt, state: activeRun.state } : null,
          phone: res.ok ? stripScreenshot(res.result, false) : null,
          lastRun: lastRunSummary,
          error: res.ok ? undefined : res.error,
          code: res.ok ? undefined : res.code,
        };
      }
      if (action === 'cancel') {
        let phoneCancel = null;
        try {
          const res = await (await this._client()).cancel(params.reason || 'tool_cancel');
          phoneCancel = res.ok ? res.result : { ok: false, error: res.error, code: res.code };
        } catch (err) {
          phoneCancel = { ok: false, error: String(err && err.message || err) };
        }
        if (activeRun) {
          try { activeRun.controller.abort(); } catch { /* ignore */ }
        }
        activeRun = null;
        return {
          success: true,
          action,
          status: 'CANCELLED',
          phone: phoneCancel,
          summary: (phoneCancel && phoneCancel.summary) || '已请求取消手机任务',
        };
      }
      // action === 'run'
      const instruction = String(params.instruction || '').trim();
      if (!instruction) return { success: false, action, error: 'run 需要自然语言 instruction' };
      if (activeRun) {
        return {
          success: false,
          action,
          error: `已有 screen_api 任务在运行（${activeRun.taskId}）；先 cancel 或等待完成`,
          code: 'busy',
        };
      }
      const gateway = require('../../services/gateway/aiGateway');
      const model = resolveModel(gateway, params.model, env, context?.traceContext?.model);
      const planner = createScreenPlanner({
        generate: (prompt, options) => gateway.generate(prompt, options),
        model,
        timeoutMs: Math.max(1000, Number(env.KHY_SCREEN_API_PLAN_TIMEOUT_MS) || 30000),
      });
      const client = await this._client();
      const controller = new AbortController();
      const externalSignal = context.signal;
      const onAbort = () => {
        try { controller.abort(); } catch { /* ignore */ }
      };
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onAbort, { once: true });
      }
      const taskId = String(params.taskId || `screen-${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
      activeRun = { taskId, controller, startedAt: Date.now(), state: 'running' };
      try {
        const result = await runScreenTask({
          client,
          planner,
          instruction,
          model,
          maxSteps: params.maxSteps || DEFAULT_MAX_STEPS,
          signal: controller.signal,
          sessionId: context?.traceContext?.sessionId || params.sessionId,
          taskId,
          logger: (line) => console.log(line),
          onEvent: (event) => {
            if (activeRun && activeRun.taskId === taskId) {
              activeRun.state = event.type === 'status' ? (event.state || activeRun.state) : activeRun.state;
            }
            if (typeof context.onProgress === 'function') context.onProgress(event);
            if (typeof context.onActivity === 'function') context.onActivity(event);
          },
        });
        const summary = compactRunResult(result, taskId);
        lastRunSummary = summary;
        return summary;
      } finally {
        if (activeRun && activeRun.taskId === taskId) activeRun = null;
        if (externalSignal) {
          try { externalSignal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      }
    } catch (err) {
      return {
        success: false,
        action: rawAction || 'run',
        code: (err && err.code) || 'screen_api_error',
        error: String((err && err.message) || err).slice(0, 400),
      };
    }
  }

  async _executeAct(params, context) {
    const action = actionFromParams(params);
    if (action.error) return { success: false, action: 'act', code: 'invalid_action', error: action.error };
    const client = await this._client();
    const res = await client.act(action, { wake: true });
    if (!res.ok) return { success: false, action: 'act', error: res.error, code: res.code, detail: res.detail };
    return {
      success: res.result && res.result.ok === true,
      action: 'act',
      result: res.result,
      ...(res.result && res.result.status ? { status: res.result.status } : {}),
    };
  }
}

function compactRunResult(result, taskId) {
  const out = { ...result, action: 'run', taskId };
  if (Array.isArray(out.steps)) {
    out.steps = out.steps.slice(-30);
  }
  if (typeof out.summary === 'string') out.summary = out.summary.slice(0, 1200);
  return out;
}

function gateEnabled(env = process.env) {
  try {
    return require('../../services/flagRegistry').isFlagEnabled('KHY_PHONE_BRIDGE_TOOL', env);
  } catch {
    const raw = env && env.KHY_PHONE_BRIDGE_TOOL;
    if (raw === undefined || raw === null) return true;
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
  }
}

if (!gateEnabled(process.env)) {
  module.exports = { _khyScreenApiDisabled: true };
} else {
  module.exports = new ScreenApiTool();
  module.exports.ScreenApiTool = ScreenApiTool;
  module.exports.stripScreenshot = stripScreenshot;
  module.exports.actionFromParams = actionFromParams;
  module.exports.resolveModel = resolveModel;
  module.exports.derivePageRegions = derivePageRegions;
}
