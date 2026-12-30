'use strict';

const ALLOWED_ARGV = Object.freeze([
  Object.freeze({ name: 'tap', pattern: /^input tap \d+ \d+$/ }),
  Object.freeze({ name: 'swipe', pattern: /^input swipe \d+ \d+ \d+ \d+ \d+$/ }),
  Object.freeze({ name: 'keyevent', pattern: /^input keyevent \d+$/ }),
  Object.freeze({ name: 'launch', pattern: /^monkey -p [A-Za-z0-9_.]+ -c android\.intent\.category\.LAUNCHER 1$/ }),
]);

const SENSITIVE_RE = /支付|付款|转账|删除|发送|提交|登录|密码|凭据|下单|购买|确认订单|confirm|pay|delete|send|submit|password|place\s+order|buy|purchase/i;

function awaitAuthorization(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = new Error('aborted');
    err.code = 'aborted';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      const err = new Error('aborted');
      err.code = 'aborted';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (err) => { cleanup(); reject(err); },
    );
  });
}

function isAllowedArgv(argv) {
  return Array.isArray(argv)
    && argv.every((part) => typeof part === 'string' && part.length > 0 && !/[\r\n\0]/.test(part))
    && ALLOWED_ARGV.some((rule) => rule.pattern.test(argv.join(' ')));
}

function createGelabActuator(options = {}) {
  const runStep = options.runStep;
  const authorizeAction = options.authorizeAction;
  if (typeof runStep !== 'function') throw new Error('runStep is required');
  if (typeof authorizeAction !== 'function') throw new Error('authorizeAction is required');

  async function execute(plan, context = {}) {
    if (!plan || plan.ok !== true || !Array.isArray(plan.steps)) {
      return { ok: false, code: 'invalid_plan', executed: 0, results: [] };
    }
    const results = [];
    for (let index = 0; index < plan.steps.length; index += 1) {
      const step = plan.steps[index];
      if (step.backend !== 'adb' || step.tool !== 'shell' || !isAllowedArgv(step.args?.argv)) {
        return {
          ok: false,
          code: 'step_not_allowed',
          executed: results.length,
          results,
          error: `第 ${index + 1} 步不在 ADB argv 白名单内`,
        };
      }
    }
    const sensitive = SENSITIVE_RE.test(`${plan.observation || ''} ${context.intent || ''} ${context.goal || ''}`);
    const intent = String(context.intent || '').trim();
    const authorization = await awaitAuthorization(authorizeAction({
      taskId: context.taskId,
      stepNo: context.stepNo,
      deviceAction: plan.steps.map((step) => step.args.argv),
      description: intent ? `${plan.observation} 意图：${intent}` : plan.observation,
      ...(intent ? { intent } : {}),
      sensitive,
    }), context.signal);
    if (!['allow', 'allow-session', 'allow-always'].includes(authorization)) {
      return {
        ok: false,
        code: 'authorization_denied',
        executed: 0,
        results,
        error: '设备动作未获授权',
      };
    }
    for (let index = 0; index < plan.steps.length; index += 1) {
      const step = plan.steps[index];
      const result = await runStep(step, { taskId: context.taskId, stepNo: context.stepNo, signal: context.signal });
      results.push(result);
      if (result && result.ok === false) {
        return { ok: false, code: result.code || 'adb_failed', executed: results.length, results, error: result.error };
      }
    }
    return { ok: true, executed: results.length, results };
  }

  return { execute };
}

module.exports = { createGelabActuator, isAllowedArgv, SENSITIVE_RE };
