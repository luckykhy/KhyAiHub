'use strict';

/**
 * Orchestrates one screen_api task: observe → outline once → per-step
 * ScreenPlanner JSON action → phone act → compare/re-observe. It does NOT
 * replace KhyAiHub's agent loop; it is the internal loop of the single
 * screen_api tool and returns verifiable steps to the parent planner.
 */

const { createHash } = require('node:crypto');

const DEFAULT_MAX_STEPS = 12;

function hashText(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function actionKeyOf(action) {
  const key = { action: action && action.action };
  if (action && action.target) {
    key.target = {
      type: action.target.type || '',
      ref: action.target.type === 'coordinate' ? '' : (action.target.ref || ''),
      x: action.target.type === 'coordinate' ? action.target.x : undefined,
      y: action.target.type === 'coordinate' ? action.target.y : undefined,
    };
  }
  if (action && action.direction) key.direction = action.direction;
  if (action && action.amount) key.amount = action.amount;
  if (action && action.action === 'type') key.textHash = hashText(action.text || '');
  return JSON.stringify(key);
}

function compactResult(result) {
  if (!result || typeof result !== 'object') return { ok: false, status: 'empty_result' };
  return {
    ok: result.ok === true,
    status: result.status || '',
    code: result.code || '',
    action: result.action || '',
    reason: result.reason || '',
    changed: result.changed === true,
    via: result.via || '',
    message: String(result.message || '').slice(0, 240),
    summary: String(result.summary || '').slice(0, 300),
    taskStatus: result.taskStatus || '',
  };
}

function compactHistory(steps) {
  return steps.slice(-4).map((step) => ({
    step: step.step,
    action: step.action && step.action.action,
    target: step.action && step.action.target ? step.action.target : null,
    reason: String(step.reason || '').slice(0, 160),
    status: step.action_result && step.action_result.status,
    changed: step.action_result && step.action_result.changed === true,
    code: step.action_result && step.action_result.code,
  }));
}

function observeFailureResult(obs) {
  return {
    success: false,
    status: 'failed',
    code: (obs && obs.code) || 'observe_failed',
    error: `读取手机屏幕失败：${(obs && obs.error) || '未知错误'}`,
    summary: `读取手机屏幕失败：${(obs && obs.error) || '未知错误'}`,
    steps: [],
  };
}

function cancelledFromPhone(result, steps) {
  return {
    success: false,
    status: 'CANCELLED',
    code: 'cancelled',
    summary: (result && result.summary) || '任务已取消，执行层在动作边界停止',
    steps,
    executed: (result && result.executed) || [],
    incomplete: (result && result.incomplete) || ['任务已取消，后续动作未执行'],
  };
}

async function runScreenTask(options = {}) {
  const instruction = String(options.instruction || '').trim();
  if (!instruction) {
    return { success: false, status: 'failed', code: 'instruction_required', error: 'run 需要自然语言 instruction' };
  }
  const client = options.client;
  const planner = options.planner;
  if (!client || typeof client.observe !== 'function' || typeof client.act !== 'function') {
    return { success: false, status: 'failed', code: 'client_required', error: '缺少 screen_api 手机客户端' };
  }
  if (!planner || typeof planner.planOutline !== 'function' || typeof planner.planStep !== 'function') {
    return { success: false, status: 'failed', code: 'planner_required', error: '缺少 ScreenPlanner' };
  }
  const signal = options.signal;
  const maxSteps = Math.max(1, Math.min(50, Number(options.maxSteps) || DEFAULT_MAX_STEPS));
  const model = options.model || 'auto';
  const sessionId = options.sessionId;
  const onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
  const logger = typeof options.logger === 'function' ? options.logger : () => {};
  const steps = [];
  const history = [];
  let outline = [];
  let outlineMeta = null;
  let lastSnapshot = null;
  let lastResult = null;
  let lastActionKey = '';
  let noProgressStreak = 0;
  let planStepIndex = 0;
  let currentAction = null;

  const emit = (type, payload = {}) => {
    try {
      onEvent({ type, at: Date.now(), taskId: options.taskId || '', ...payload });
    } catch {
      /* progress callbacks must not break the task */
    }
  };
  const aborted = () => Boolean(signal && signal.aborted);
  const cancelPhone = async (reason) => {
    try {
      const res = await client.cancel(reason, { wake: true });
      return res && res.ok ? res.result : null;
    } catch {
      return null;
    }
  };
  const finishCancelled = async (reason, currentSteps) => {
    const phoneCancel = await cancelPhone(reason);
    return {
      success: false,
      status: 'CANCELLED',
      code: 'cancelled',
      summary: (phoneCancel && phoneCancel.summary) || '任务已取消',
      steps: currentSteps,
      executed: (phoneCancel && phoneCancel.executed) || [],
      incomplete: (phoneCancel && phoneCancel.incomplete) || ['任务被取消，后续动作未执行'],
    };
  };

  try {
    if (aborted()) return await finishCancelled('aborted_before_start', steps);
    emit('status', { state: 'observing', step: 0 });
    const firstObs = await client.observe({ newSession: true }, { wake: true });
    if (!firstObs.ok || !firstObs.result) return observeFailureResult(firstObs);
    lastSnapshot = firstObs.result;
    if (lastSnapshot.ok === false) {
      return {
        success: false,
        status: 'failed',
        code: lastSnapshot.code || 'observe_failed',
        error: lastSnapshot.message || '手机端未能读取当前屏幕',
        summary: lastSnapshot.message || '手机端未能读取当前屏幕',
        steps: [],
      };
    }

    emit('status', { state: 'planning_outline', step: 0 });
    const outlineResult = await planner.planOutline({
      instruction,
      snapshot: lastSnapshot,
      model,
      signal,
      sessionId,
    });
    outline = outlineResult.value.outline;
    outlineMeta = { taskType: outlineResult.value.taskType || '', modelInfo: outlineResult.modelInfo || null };
    emit('outline', { outline, taskType: outlineMeta.taskType });

    for (let loopIndex = 0; loopIndex < maxSteps; loopIndex += 1) {
      if (aborted()) return await finishCancelled('aborted', steps);
      const outlineStep = outline[Math.min(planStepIndex, Math.max(0, outline.length - 1))] || null;
      emit('status', { state: 'planning_step', step: steps.length + 1, planStepIndex });
      const planned = await planner.planStep({
        instruction,
        outline,
        stepIndex: planStepIndex,
        snapshot: lastSnapshot,
        lastResult,
        history: compactHistory(steps),
        model,
        signal,
        sessionId,
      });
      let action = projectedAction(planned.value);
      if (!action.reason) action.reason = outlineStep ? outlineStep.intent : instruction;
      emit('action', { step: steps.length + 1, action });
      currentAction = action;
      planStepIndex += 1;

      if (action.action === 'ask_user') {
        const ack = await client.act(action);
        const step = {
          step: steps.length + 1,
          outlineStep,
          action,
          reason: action.reason,
          action_result: ack.ok ? ack.result : { ok: false, status: ack.code || 'transport_error', message: ack.error || '' },
          ts: Date.now(),
        };
        steps.push(step);
        emit('step', step);
        const phoneCancel = await cancelPhone('ask_user');
        return {
          success: false,
          status: 'ask_user',
          code: 'ask_user',
          question: action.question,
          summary: action.question,
          outline,
          taskType: outlineMeta.taskType,
          steps,
          phoneCancel: phoneCancel || null,
        };
      }

      if (action.action === 'finish') {
        const ack = await client.act(action);
        const result = ack.ok ? ack.result : { ok: false, status: ack.code || 'transport_error', message: ack.error || '' };
        const step = {
          step: steps.length + 1,
          outlineStep,
          action,
          reason: action.reason,
          action_result: result,
          ts: Date.now(),
        };
        steps.push(step);
        emit('step', step);
        currentAction = null;
        return {
          success: ack.ok && action.status === 'complete',
          status: action.status === 'complete' ? 'completed' : 'failed',
          code: action.status === 'complete' ? 'complete' : 'failed',
          summary: action.summary,
          outline,
          taskType: outlineMeta.taskType,
          steps,
          finish: result,
          modelInfo: outlineMeta.modelInfo || null,
        };
      }

      const actRes = await client.act(action);
      const result = actRes.ok
        ? actRes.result
        : {
            ok: false,
            status: 'transport_error',
            code: actRes.code || 'screen_api_transport_failed',
            message: actRes.error || '手机 screen_api 调用失败',
            changed: false,
          };
      currentAction = null;
      const step = {
        step: steps.length + 1,
        outlineStep,
        action,
        reason: action.reason,
        action_result: result,
        ts: Date.now(),
      };
      steps.push(step);
      emit('step', step);
      lastResult = result;

      if (result.status === 'CANCELLED') {
        return cancelledFromPhone(result, steps);
      }
      if (result.status === 'ask_user') {
        const phoneCancel = await cancelPhone('ask_user');
        return {
          success: false,
          status: 'ask_user',
          code: 'ask_user',
          guard: result.guard || '',
          question: result.question || result.message || '',
          summary: result.message || result.question || '需要用户确认',
          outline,
          taskType: outlineMeta.taskType,
          steps,
          phoneCancel: phoneCancel || null,
        };
      }

      const key = actionKeyOf(action);
      const noProgress = result.status === 'no_effect' || result.ok === false;
      if (noProgress && key === lastActionKey) {
        noProgressStreak += 1;
      } else if (noProgress) {
        noProgressStreak = 1;
      } else {
        noProgressStreak = 0;
      }
      lastActionKey = key;

      if (noProgress && noProgressStreak >= 2) {
        emit('status', { state: 'auto_wait_reobserve', step: steps.length + 1 });
        const waitAction = {
          action: 'wait',
          ms: 1000,
          reason: '连续同动作且界面无变化，自动等待后重感知',
        };
        const waitRes = await client.act(waitAction);
        const waitResult = waitRes.ok && waitRes.result
          ? waitRes.result
          : { ok: false, status: 'transport_error', message: waitRes.error || 'wait 失败' };
        const waitStep = {
          step: steps.length + 1,
          outlineStep,
          action: waitAction,
          reason: waitAction.reason,
          action_result: waitResult,
          auto: true,
          ts: Date.now(),
        };
        steps.push(waitStep);
        emit('step', waitStep);
        if (noProgressStreak >= 4) {
          const phoneCancel = await cancelPhone('stuck_no_change');
          return {
            success: false,
            status: 'failed',
            code: 'stuck_no_change',
            error: `连续同动作且界面无变化，已自动等待并重感知仍无进展：${actionKeyOf(action)}`,
            summary: `连续同动作且界面无变化，已自动等待并重感知仍无进展`,
            outline,
            taskType: outlineMeta.taskType,
            steps,
            phoneCancel: phoneCancel || null,
          };
        }
      }

      if (loopIndex === maxSteps - 1) break;
      if (aborted()) return await finishCancelled('aborted', steps);
      emit('status', { state: 'reobserving', step: steps.length + 1 });
      const nextObs = await client.observe({}, { wake: true });
      if (!nextObs.ok || !nextObs.result) {
        return {
          success: false,
          status: 'failed',
          code: 'observe_failed',
          error: `动作后重新观察失败：${(nextObs && nextObs.error) || '未知错误'}`,
          summary: '动作后重新观察失败',
          outline,
          taskType: outlineMeta.taskType,
          steps,
        };
      }
      lastSnapshot = nextObs.result;
      if (lastSnapshot.ok === false) {
        return {
          success: false,
          status: 'failed',
          code: lastSnapshot.code || 'observe_failed',
          error: lastSnapshot.message || '动作后未能读取屏幕',
          summary: lastSnapshot.message || '动作后未能读取屏幕',
          outline,
          taskType: outlineMeta.taskType,
          steps,
        };
      }
      if (lastSnapshot.taskStatus === 'CANCELLED') {
        return {
          success: false,
          status: 'CANCELLED',
          code: 'cancelled',
          summary: lastSnapshot.summary || '任务已取消',
          outline,
          taskType: outlineMeta.taskType,
          steps,
          executed: lastResult && lastResult.executed ? lastResult.executed : [],
          incomplete: lastResult && lastResult.incomplete ? lastResult.incomplete : ['任务已取消，后续动作未执行'],
        };
      }
    }

    const phoneCancel = await cancelPhone('max_steps');
    return {
      success: false,
      status: 'failed',
      code: 'max_steps',
      error: `达到最大步数 ${maxSteps}，任务仍未 finish`,
      summary: (phoneCancel && phoneCancel.summary) || `达到最大步数 ${maxSteps}，任务未完成`,
      outline,
      taskType: outlineMeta.taskType,
      steps,
      phoneCancel: phoneCancel || null,
    };
  } catch (err) {
    const abortedErr = aborted() || (err && err.code === 'aborted');
    const message = String((err && err.message) || err).slice(0, 400);
    if (abortedErr) {
      return await finishCancelled('aborted', steps);
    }
    logger(`[screen-api] 任务失败：${message}`);
    const phoneCancel = await cancelPhone('runner_error');
    return {
      success: false,
      status: 'failed',
      code: (err && err.code) || 'runner_failed',
      error: message,
      summary: `屏幕任务失败：${message}`,
      outline,
      taskType: outlineMeta ? outlineMeta.taskType : '',
      steps,
      phoneCancel: phoneCancel || null,
    };
  }
}

function projectedAction(value) {
  // Only copy the protocol fields; validation already rejected unknown keys,
  // this also drops any test-only/planner metadata before sending to the phone.
  const action = { action: value.action, reason: value.reason || '' };
  if (value.target) action.target = value.target;
  if (value.text !== undefined) action.text = value.text;
  if (value.direction !== undefined) action.direction = value.direction;
  if (value.amount !== undefined) action.amount = value.amount;
  if (value.ms !== undefined) action.ms = value.ms;
  if (value.status !== undefined) action.status = value.status;
  if (value.summary !== undefined) action.summary = value.summary;
  if (value.question !== undefined) action.question = value.question;
  return action;
}

module.exports = {
  DEFAULT_MAX_STEPS,
  actionKeyOf,
  compactResult,
  compactHistory,
  runScreenTask,
};
