'use strict';

const { BaseTool } = require('../_baseTool');
const { resolveGelabConfig } = require('../../services/domain/network/phone/gelab/gelabConfig');
const { createGelabScreenSource } = require('../../services/domain/network/phone/gelab/gelabScreenSource');
const { createGelabActuator } = require('../../services/domain/network/phone/gelab/gelabActuator');
const { createGelabGateway } = require('../../services/domain/network/phone/gelab/gelabGateway');
const { createGelabAgentRunner } = require('../../services/domain/network/phone/gelab/gelabAgentRunner');
const { createGelabMemoryStore } = require('../../services/domain/network/phone/gelab/gelabMemoryStore');
const { createAdbBinaryTransport } = require('../../services/domain/network/phone/phoneAdbBinaryTransport');
const { resolveAdbExecutableProbed, resolvePhoneBridgeConfig } = require('../../services/domain/network/phone/phoneBridgeConfig');
const { buildAdbArgv } = require('../../services/domain/network/phone/phoneBridgePolicy');

const ACTIONS = ['plan', 'start', 'status', 'cancel'];
const runnersByTask = new Map();
let activeTask = null;

function ownerKey(context) {
  const userId = context?.traceContext?.userId || context?.userId || 'local';
  const sessionId = context?.traceContext?.sessionId || context?.sessionId || 'no-session';
  return `${userId}:${sessionId}`;
}

function rememberRunner(taskId, entry) {
  if (runnersByTask.size >= 50) {
    for (const [existingId, existing] of runnersByTask) {
      if (existingId === activeTask?.taskId) continue;
      if (existing.runner.getStatus(existingId).result) {
        runnersByTask.delete(existingId);
        break;
      }
    }
  }
  runnersByTask.set(taskId, entry);
}

function resolveModel(gateway, explicit, env, contextModel) {
  if (explicit && explicit !== 'auto') return String(explicit).trim();
  if (contextModel && contextModel !== 'auto') return String(contextModel).trim();
  if (env.KHY_GELAB_MODEL && env.KHY_GELAB_MODEL !== 'auto') return String(env.KHY_GELAB_MODEL).trim();
  if (env.GATEWAY_PREFERRED_MODEL) return String(env.GATEWAY_PREFERRED_MODEL).trim();
  try {
    const state = gateway.getActiveAdapter?.();
    if (state?.activeModel && state.activeModel !== 'auto') return String(state.activeModel).trim();
  } catch {
    // Let the gateway resolve auto routing.
  }
  return 'auto';
}

function createAuthorization(context, goal, serial) {
  return async (actionParams) => {
    const { requestPermission, lastPermissionRule } = require('../../services/tool/toolCallingPermissions');
    const onControlRequest = context?.traceContext?.onControlRequest || context?.onControlRequest || null;
    const params = {
      action: 'start',
      goal,
      serial,
      taskId: actionParams.taskId,
      stepNo: actionParams.stepNo,
      deviceAction: actionParams.deviceAction,
      description: actionParams.description,
      intent: actionParams.intent,
      sensitive: actionParams.sensitive === true,
      [Symbol.for('khy.permission.require-fresh')]: true,
    };
    const decision = await requestPermission('PhoneGuiAgent', params, onControlRequest);
    if (decision !== 'allow' && decision !== 'allow-session' && decision !== 'allow-always') return 'deny';
    const rule = String(lastPermissionRule(params) || '');
    if (!rule.startsWith('user-')) return 'deny';
    return decision;
  };
}

class PhoneGuiAgentTool extends BaseTool {
  static toolName = 'PhoneGuiAgent';
  static category = 'system';
  static risk = 'high';
  static aliases = ['phone_gui_agent', 'android_visual_agent', '手机视觉智能体'];
  static searchHint = '用截图驱动通用 Android 手机：观察、规划、点击、滑动、输入、反思并总结；不是 XML 控件树自动化';
  static shouldDefer = true;
  static maxResultSizeChars = 20000;

  isReadOnly(input) {
    return input?.action === 'plan' || input?.action === 'status';
  }

  isConcurrencySafe() {
    return false;
  }

  isDestructive(input) {
    return input?.action === 'start' || input?.action === 'cancel';
  }

  prompt() {
    return '- Autonomous Android visual agent over generic ADB: screenshot → Manager/Operator → action → reflection → notes.\n'
      + '- Use for mobile GUI tasks that need seeing the screen; not for XML/ref automation (AndroidUi), desktop control, shell, or file operations.\n'
      + '- start returns a taskId immediately; poll status and use cancel to stop. It needs a goal and explicit serial (or KHY_PHONE_BRIDGE_SERIAL).\n'
      + '- Screenshots are sent to the configured vision model; local artifacts are opt-in. Writes require approval. Text is lowercase ASCII only; no APK/IME install, clipboard, or arbitrary shell.';
  }

  get inputSchema() {
    return {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS, example: 'start', description: 'plan/readiness, start/run, status/poll, or cancel/abort. Example: "start".' },
        goal: { type: 'string', maxLength: 2000, description: 'Natural-language mobile task for start. Example: "打开设置并查看 Wi-Fi 页面".' },
        serial: { type: 'string', maxLength: 128, description: 'Explicit adb device serial for start; defaults to KHY_PHONE_BRIDGE_SERIAL. Example: "emulator-5554".' },
        model: { type: 'string', maxLength: 200, description: 'Vision-capable gateway model for start; default is the current session model. Example: "auto".' },
        taskId: { type: 'string', maxLength: 128, description: 'Task id for status/cancel, or an optional id for start. Example: "phone-demo-1".' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum agent steps for start (default: 100). Example: 30.' },
        saveArtifacts: { type: 'boolean', description: 'Persist before/after screenshots under dataHome for start (default: false). Example: false.' },
      },
      required: ['action'],
    };
  }

  getActivityDescription(input) {
    return `手机视觉智能体:${input?.action || 'plan'}${input?.taskId ? ` ${input.taskId}` : ''}`;
  }

  async execute(params = {}, context = {}) {
    const action = params.action;
    if (!ACTIONS.includes(action)) return { success: false, error: `未知 action:${action}；可用：${ACTIONS.join(' / ')}` };
    const env = process.env;
    const config = resolveGelabConfig(env);
    if (!config.gates.toolEnabled) return { success: false, error: 'PhoneGuiAgent 工具已关闭：KHY_GELAB_AGENT_TOOL=off' };

    if (action === 'plan') {
      return {
        success: true,
        action,
        serialConfigured: Boolean(params.serial || env.KHY_PHONE_BRIDGE_SERIAL),
        model: resolveModel(null, params.model || config.model.model, env, context?.traceContext?.model),
        visionMode: 'gateway-auto',
        maxSteps: config.agent.maxSteps,
        textInput: 'lowercase-ascii-keyevents',
        privacy: '截图会发送到已配置的视觉模型；本地默认不保存截图。',
      };
    }
    if (action === 'status') {
      if (!params.taskId) return { success: false, error: 'status 需要 taskId' };
      const entry = runnersByTask.get(params.taskId);
      if (!entry || entry.owner !== ownerKey(context)) return { success: false, error: '找不到任务', taskId: params.taskId };
      return { success: true, action, ...entry.runner.getStatus(params.taskId) };
    }
    if (action === 'cancel') {
      if (!params.taskId) return { success: false, error: 'cancel 需要 taskId' };
      const entry = runnersByTask.get(params.taskId);
      if (!entry || entry.owner !== ownerKey(context)) return { success: false, error: '找不到任务', taskId: params.taskId };
      const result = entry.runner.cancel(params.taskId);
      return { success: result.cancelling === true, action, ...result };
    }

    const goal = String(params.goal || '').trim();
    const serial = String(params.serial || env.KHY_PHONE_BRIDGE_SERIAL || '').trim();
    if (!goal) return { success: false, error: 'start 需要 goal' };
    if (!serial) return { success: false, error: 'start 需要显式 serial 或 KHY_PHONE_BRIDGE_SERIAL；不会猜测设备' };
    if (activeTask) return { success: false, error: '已有 PhoneGuiAgent 任务在运行；首期同一进程只允许一个视觉手机任务', code: 'device_busy' };
    if (!config.gates.enabled) return { success: false, error: 'PhoneGuiAgent 已关闭：KHY_GELAB_AGENT=off' };

    try {
      const gateway = require('../../services/gateway/aiGateway');
      const contextModel = context?.traceContext?.model;
      const model = resolveModel(gateway, params.model || config.model.model, env, contextModel);
      if (activeTask) return { success: false, error: '已有 PhoneGuiAgent 任务在运行；首期同一进程只允许一个视觉手机任务', code: 'device_busy' };
      const taskId = String(params.taskId || `phone-${Date.now()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
      if (runnersByTask.has(taskId)) return { success: false, error: 'taskId 已存在；请使用新的 taskId', code: 'task_exists' };
      const deviceConfig = resolvePhoneBridgeConfig({ ...env, KHY_PHONE_BRIDGE_SERIAL: serial });
      const transport = createAdbBinaryTransport({
        adbExecutable: resolveAdbExecutableProbed(env),
        timeoutMs: config.agent.stepDeadlineMs,
        maxBytes: 16 * 1024 * 1024,
      });
      const screenSource = createGelabScreenSource({
        env,
        serial,
        transport,
        timeoutMs: config.agent.stepDeadlineMs,
        maxBytes: 16 * 1024 * 1024,
        minBytes: config.agent.screenMinBytes,
        retries: config.agent.screenRetries,
        settleDelayMs: config.agent.captureDelayMs,
      });
      const owner = ownerKey(context);
      const actuator = createGelabActuator({
        authorizeAction: createAuthorization(context, goal, serial),
        runStep: async (step, runContext) => {
          const result = await transport.runBinary(buildAdbArgv(deviceConfig, step.args.argv), {
            timeoutMs: config.agent.stepDeadlineMs,
            signal: runContext.signal,
          });
          if (result.ok) return result;
          return {
            ...result,
            code: result.timedOut ? 'adb_timeout' : result.aborted ? 'aborted' : 'adb_failed',
            error: result.error || result.stderr || 'ADB 命令失败',
          };
        },
      });
      const runner = createGelabAgentRunner({
        config: { ...config, model: { ...config.model, model } },
        screenSource,
        actuator,
        memoryStore: createGelabMemoryStore({ owner }),
        gateway: createGelabGateway({
          generate: (prompt, options) => gateway.generate(prompt, options),
        }),
        onEvent: (event) => {
          if (typeof context.onProgress === 'function') context.onProgress(event);
          if (typeof context.onActivity === 'function') context.onActivity(event);
        },
      });
      rememberRunner(taskId, { runner, owner: ownerKey(context) });
      activeTask = { taskId, serial };
      const runPromise = runner.runTask({
        taskId,
        goal,
        owner,
        serial,
        model,
        sessionId: context.traceContext?.sessionId || params.sessionId,
        signal: context.signal,
        maxSteps: params.maxSteps,
        saveArtifacts: params.saveArtifacts === true,
      });
      runPromise.then(
        () => { if (activeTask?.taskId === taskId) activeTask = null; },
        () => { if (activeTask?.taskId === taskId) activeTask = null; },
      );
      return { success: true, action, taskId, status: 'running', message: '任务已启动；用 status 轮询，cancel 取消。' };
    } catch (err) {
      return { success: false, action, error: `PhoneGuiAgent 启动失败：${err.message}`, code: err.code };
    }
  }
}

function gateEnabled(env = process.env) {
  return resolveGelabConfig(env).gates.toolEnabled;
}

if (!gateEnabled(process.env)) {
  module.exports = { _khyPhoneGuiAgentDisabled: true };
} else {
  module.exports = new PhoneGuiAgentTool();
  module.exports.PhoneGuiAgentTool = PhoneGuiAgentTool;
  module.exports.resolveModel = resolveModel;
  module.exports.createAuthorization = createAuthorization;
}
