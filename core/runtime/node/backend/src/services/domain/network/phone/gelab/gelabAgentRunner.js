'use strict';

const fs = require('fs');
const path = require('path');
const { resolveGelabConfig } = require('./gelabConfig');
const { translateAction } = require('./gelabActionMap');
const { str2action, describeAction } = require('./gelabActionGrammar');
const { createGelabGateway } = require('./gelabGateway');
const {
  MANAGER_SYSTEM,
  OPERATOR_SYSTEM,
  REFLECTOR_SYSTEM,
  buildManagerPrompt,
  buildOperatorPrompt,
  buildReflectionPrompt,
} = require('./gelabPrompt');

const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'waiting_user']);

function dataUrl(frame) {
  return `data:image/png;base64,${frame.png.toString('base64')}`;
}

function compactText(items, maxItems, maxChars) {
  const selected = [];
  let used = 0;
  for (let index = items.length - 1; index >= 0 && selected.length < maxItems; index -= 1) {
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const text = String(items[index] || '').slice(0, remaining);
    if (!text) continue;
    selected.push(text);
    used += text.length;
  }
  return selected.reverse().join('\n');
}

function normalizeReflection(value) {
  const reflection = value && ['progress', 'stuck', 'regress', 'unknown'].includes(value.verdict)
    ? value
    : { verdict: 'unknown', effective: null, reason: 'Reflector 返回非法结果', next: 'continue', noteDelta: '' };
  if (typeof reflection.effective !== 'boolean' && reflection.effective !== null) reflection.effective = null;
  if (!['continue', 'replan', 'call_user', 'abort'].includes(reflection.next)) reflection.next = 'continue';
  return reflection;
}

function normalizeManager(value) {
  if (!value || !['plan', 'complete', 'abort', 'call_user'].includes(value.state)) {
    throw new Error('Manager 返回非法状态');
  }
  return value;
}

function actuationStatus(code, aborted) {
  if (code === 'authorization_denied') return 'waiting_user';
  return code === 'aborted' || aborted ? 'cancelled' : 'failed';
}

function boundedWaitMs(requested, idleTimeoutMs, lastActivity, now) {
  return Math.max(1, Math.min(Number(requested) || 0, 30000, idleTimeoutMs - (now - lastActivity)));
}

function actionSignature(action) {
  const signature = { action: action.action };
  for (const key of ['point', 'point1', 'point2', 'value', 'return', 'tag', 'ms']) {
    if (action[key] !== undefined) signature[key] = action[key];
  }
  return JSON.stringify(signature);
}

function buildModelOptions(config, model, task, signal) {
  return {
    model,
    temperature: config.model.temperature,
    topP: config.model.topP,
    maxTokens: config.model.maxTokens,
    timeoutMs: config.model.timeoutMs,
    sessionId: task.sessionId,
    signal,
  };
}

function recordExperience(memoryStore, task, status, summary, onError) {
  try {
    memoryStore.recordOutcome({ goal: task.goal, app: task.app, summary, success: status === 'completed', ...(task.owner ? { owner: task.owner } : {}) });
  } catch (err) {
    onError(err);
  }
}

function redactPlan(subgoals, redact, fallback) {
  return {
    subgoal: redact(subgoals[0]?.goal || fallback),
    subgoals: subgoals.map((item) => ({
      ...item,
      goal: redact(item.goal),
      successHint: redact(item.successHint || ''),
    })),
  };
}

function createGelabAgentRunner(deps = {}) {
  const config = deps.config || resolveGelabConfig(deps.env || process.env);
  const screenSource = deps.screenSource;
  const actuator = deps.actuator;
  const memoryStore = deps.memoryStore;
  const gateway = deps.gateway || createGelabGateway(deps.gatewayOptions || {});
  const sleep = deps.sleep || ((ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    }, { once: true });
  }));
  const clock = deps.clock || Date.now;
  const onEvent = typeof deps.onEvent === 'function' ? deps.onEvent : () => {};
  const runs = new Map();

  if (!screenSource || !actuator || !memoryStore) {
    throw new Error('screenSource, actuator and memoryStore are required');
  }

  function emit(taskId, type, payload = {}) {
    onEvent({ taskId, type, at: Date.now(), ...payload });
  }

  async function jsonWithRetry(prompt, options, system) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const suffix = attempt === 0 ? '' : '\n上次输出不是合法 JSON。请重新输出且只输出 JSON。';
        return await gateway.json(prompt + suffix, { ...options, system });
      } catch (err) {
        lastError = err;
        if (err.code === 'aborted' || options.signal?.aborted) throw err;
      }
    }
    throw lastError;
  }

  async function operatorWithRetry(prompt, options) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const suffix = attempt === 0 ? '' : `\n上次动作解析失败：${lastError ? lastError.message : '未知错误'}。请按字段文法重新输出。`;
        const result = await gateway.call(prompt + suffix, { ...options, system: OPERATOR_SYSTEM });
        const parsed = str2action(result.text);
        if (!parsed.ok) {
          const err = new Error(`${parsed.code}: ${parsed.error}`);
          err.code = 'invalid_action';
          throw err;
        }
        return parsed.action;
      } catch (err) {
        lastError = err;
        if (err.code === 'aborted' || options.signal?.aborted) throw err;
      }
    }
    throw lastError;
  }

  function persistArtifact(task, label, frame) {
    if (!task.saveArtifacts || !frame) return null;
    const dir = path.join(memoryStore.root, 'artifacts', task.taskId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${label}-${frame.frameId.slice(0, 12)}.png`);
    fs.writeFileSync(file, frame.png);
    return file;
  }

  async function runTask(task = {}) {
    const taskId = String(task.taskId || `phone-${clock()}`).replace(/[^A-Za-z0-9_.-]/g, '_');
    const goal = String(task.goal || '').trim();
    if (!goal) return { success: false, status: 'failed', error: 'goal_required', summary: '缺少任务目标' };
    if (!screenSource.serial) return { success: false, status: 'failed', error: 'device_serial_required', summary: '缺少设备 serial' };

    const controller = new AbortController();
    const externalSignal = task.signal;
    const onAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onAbort, { once: true });
    }
    const signal = controller.signal;
    const maxSteps = Math.min(200, Math.max(1, Number(task.maxSteps) || config.agent.maxSteps));
    const idleTimeoutMs = Number(task.idleTimeoutMs) || config.agent.idleTimeoutMs;
    const model = task.model || config.model.model;
    const history = [];
    const notes = [];
    const steps = [];
    let lastActivity = clock();
    let state = 'planning';
    let subgoals = [];
    let apps = [];
    let unchangedStreak = 0;
    let repeatedAction = '';
    let repeatedStreak = 0;
    let summary = '';

    const touch = () => { lastActivity = clock(); };
    const checkSignal = () => {
      if (signal.aborted) {
        const err = new Error('cancelled');
        err.code = 'aborted';
        throw err;
      }
      if (clock() - lastActivity > idleTimeoutMs) {
        const err = new Error('idle_timeout');
        err.code = 'idle_timeout';
        throw err;
      }
    };
    const modelOptions = () => buildModelOptions(config, model, task, signal);
    runs.set(taskId, { taskId, state, step: 0, startedAt: clock(), cancel: () => controller.abort() });
    emit(taskId, 'status', { state, step: 0, maxSteps, serial: screenSource.serial });

    const finish = (status, resultSummary) => {
      summary = memoryStore.redact(resultSummary || summary);
      state = status;
      recordExperience(memoryStore, task, status, summary, (err) => {
        emit(taskId, 'warning', { code: 'experience_write_failed', message: err.message });
      });
      const result = {
        success: status === 'completed',
        status,
        summary,
        steps: steps.slice(-50),
        notes: notes.slice(-20),
        notesPath: path.join(memoryStore.root, 'notes', `${taskId}.jsonl`),
      };
      runs.set(taskId, { taskId, state, step: steps.length, finishedAt: clock(), result });
      emit(taskId, 'finished', { state, step: steps.length, summary });
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
      return result;
    };

    try {
      touch();
      try {
        apps = await screenSource.listApps({ signal });
      } catch (err) {
        emit(taskId, 'warning', { code: 'app_list_unavailable', message: err.message });
      }
      touch();
      const experience = memoryStore.findRelevantExperience(goal, task.app, task.owner)
        .map((item) => `${item.lastOutcome === 'failed' ? '最近失败（避坑）' : '历史经验'}：${item.summary}`)
        .filter(Boolean).join('\n');

      for (let stepNo = 1; stepNo <= maxSteps; stepNo += 1) {
        checkSignal();
        runs.set(taskId, { taskId, state: 'planning', step: stepNo - 1, cancel: () => controller.abort() });
        const before = await screenSource.capture({ signal });
        touch();
        persistArtifact(task, `${stepNo}-before`, before);
        emit(taskId, 'frame', { state: 'observing', step: stepNo, frameId: before.frameId, width: before.width, height: before.height });

        const manager = await jsonWithRetry(
          buildManagerPrompt({ goal, subgoals, notes: compactText(notes, 50, config.agent.historyChars), history: compactText(history, config.agent.historySteps, config.agent.historyChars), apps, experience }),
          { ...modelOptions(), images: [dataUrl(before)] },
          MANAGER_SYSTEM,
        ).then((result) => normalizeManager(result.value));
        touch();
        if (manager.state === 'complete') return finish('completed', manager.reason || '任务完成');
        if (manager.state === 'abort') return finish('failed', manager.reason || 'Manager 终止任务');
        if (manager.state === 'call_user') return finish('waiting_user', manager.reason || '需要用户介入');
        subgoals = Array.isArray(manager.subgoals) ? manager.subgoals.filter((item) => item && item.goal).slice(0, 5) : [];
        const subgoal = subgoals[0]?.goal || goal;
        const safePlan = redactPlan(subgoals, memoryStore.redact, goal);
        emit(taskId, 'plan', { state, step: stepNo, ...safePlan });

        const action = await operatorWithRetry(
          buildOperatorPrompt({ goal, subgoal, notes: compactText(notes, 50, config.agent.historyChars), history: compactText(history, config.agent.historySteps, config.agent.historyChars), apps }),
          { ...modelOptions(), images: [dataUrl(before)] },
        );
        touch();
        const actionText = memoryStore.redact(describeAction(action));
        const signature = actionSignature(action);
        repeatedStreak = signature === repeatedAction ? repeatedStreak + 1 : 0;
        repeatedAction = signature;
        emit(taskId, 'action', { state: 'operating', step: stepNo, action: actionText });

        const plan = translateAction(action, {
          geometry: before,
          backend: 'adb',
          apps,
          limits: { longpressMaxMs: config.agent.longpressMaxMs },
        });
        if (!plan.ok) {
          history.push(`${actionText} → 拒绝：${plan.observation}`);
          notes.push(plan.observation);
          memoryStore.appendNote(taskId, { stepNo, type: 'action_refused', text: plan.observation });
          if (repeatedStreak >= 2) return finish('waiting_user', '同一非法动作重复出现，已停止');
          continue;
        }

        if (plan.control === 'complete') return finish('completed', plan.report || actionText);
        if (plan.control === 'abort') return finish('failed', plan.report || actionText);
        if (plan.control === 'info' || plan.control === 'call_user') {
          return finish('waiting_user', plan.question || plan.observation || '需要用户介入');
        }
        if (plan.control === 'wait') {
          await sleep(boundedWaitMs(plan.waitMs, idleTimeoutMs, lastActivity, clock()), signal);
          checkSignal();
          touch();
          history.push(`${actionText} → 已等待`);
          continue;
        }

        const actuation = await actuator.execute(plan, { taskId, stepNo, goal, intent: memoryStore.redact(action.explain || ''), signal });
        touch();
        if (!actuation.ok) {
          return finish(actuationStatus(actuation.code, signal.aborted), actuation.error || `动作执行失败：${actuation.code}`);
        }

        let after = null;
        let captureError = null;
        try {
          after = await screenSource.capture({ signal });
          touch();
          persistArtifact(task, `${stepNo}-after`, after);
        } catch (err) {
          if (err.code === 'aborted' || signal.aborted) throw err;
          captureError = err;
        }
        const frameChanged = after ? after.frameId !== before.frameId : null;
        if (frameChanged === false) unchangedStreak += 1;
        else unchangedStreak = 0;

        let reflection;
        if (captureError) {
          reflection = { verdict: 'unknown', effective: null, reason: `动作后截图失败：${captureError.message}`, next: unchangedStreak >= 2 ? 'replan' : 'continue', noteDelta: '' };
        } else {
          const images = [dataUrl(before), dataUrl(after)];
          const reflected = await jsonWithRetry(
            buildReflectionPrompt({ goal, subgoal, action: actionText, observation: plan.observation, history: compactText(history, 6, config.agent.historyChars) }),
            { ...modelOptions(), images },
            REFLECTOR_SYSTEM,
          ).then((result) => result.value);
          touch();
          reflection = reflected && ['progress', 'stuck', 'regress', 'unknown'].includes(reflected.verdict)
            ? reflected
            : { verdict: 'unknown', effective: null, reason: 'Reflector 返回非法结果', next: 'continue', noteDelta: '' };
        }
        reflection = normalizeReflection(reflection);

        const record = {
          stepNo,
          subgoal: memoryStore.redact(subgoal),
          action: actionText,
          executed: true,
          effective: reflection.effective,
          frameChanged,
          verdict: reflection.verdict,
          reason: memoryStore.redact(reflection.reason || ''),
        };
        steps.push(record);
        history.push(`${actionText} → ${reflection.verdict}: ${reflection.reason || '无说明'}`);
        if (reflection.noteDelta) {
          const note = memoryStore.redact(reflection.noteDelta).slice(0, config.agent.noteChars);
          notes.push(note);
          memoryStore.appendNote(taskId, { stepNo, type: 'note', text: note });
        }
        memoryStore.appendNote(taskId, record);
        emit(taskId, 'reflection', { state: 'reflecting', step: stepNo, ...record });

        if (reflection.next === 'call_user') return finish('waiting_user', reflection.reason || '需要用户介入');
        if (reflection.next === 'abort') return finish('failed', reflection.reason || '任务无法继续');
        if (reflection.next === 'replan' || repeatedStreak >= 2 || unchangedStreak >= 3) {
          subgoals = [];
          history.push('Manager 需要重新规划；不要重复同一动作。');
          if (repeatedStreak >= 2 || unchangedStreak >= 3) {
            return finish('waiting_user', reflection.reason || '连续无变化或重复动作，已停止等待用户处理');
          }
        }
      }
      checkSignal();
      return finish('failed', `已达到最大步数 ${maxSteps}，任务未完成`);
    } catch (err) {
      if (err.code === 'aborted' || signal.aborted) return finish('cancelled', '任务已取消');
      if (err.code === 'idle_timeout') return finish('failed', `空闲超时（${idleTimeoutMs}ms），任务已停止`);
      return finish('failed', `执行失败：${err.message}`);
    }
  }

  function getStatus(taskId) {
    const run = runs.get(taskId);
    if (!run) return { found: false, taskId };
    return { found: true, ...run, result: run.result ? { ...run.result, steps: run.result.steps.slice(-10), notes: run.result.notes.slice(-5) } : undefined };
  }

  function cancel(taskId) {
    const run = runs.get(taskId);
    if (!run) return { found: false, taskId };
    if (TERMINAL_STATES.has(run.state)) {
      return { found: true, taskId, cancelling: false, state: run.state, message: 'already_finished' };
    }
    if (typeof run.cancel === 'function') run.cancel();
    return { found: true, taskId, cancelling: true };
  }

  return { runTask, getStatus, cancel, runs };
}

module.exports = { createGelabAgentRunner, TERMINAL_STATES, dataUrl };
