'use strict';

/**
 * teachByDemo/demoSession.js — 教学录屏会话：动作 + 语音转写 + 画笔批注 + 关键帧，
 * 停止后转成技能草稿并可选保存/试跑。
 *
 * 依赖注入：controller（DesktopController）、transcribe（可选 STT 替身，默认 voiceService）。
 */

const skillDraft = require('./skillDraft');

/**
 * 开始一次教学录屏会话。
 * @param {object} controller DesktopController 实例
 * @param {object} [opts] { name, params, stepDelay, skillsDir, transcribe }
 * @returns {{ok:true, sessionId, name, narrate, annotate, markFrame, captureFrame, transcribeAndNarrate, stop}|{ok:false, error:string}}
 */
function startDemoSession(controller, opts = {}) {
  if (!controller || typeof controller.startRecord !== 'function') {
    return { ok: false, error: '需要可录制的 DesktopController 实例。' };
  }
  let recorder;
  try {
    recorder = controller.startRecord({
      name: opts.name || 'Teach by Demo',
      params: opts.params,
      stepDelay: opts.stepDelay,
      shared: opts.shared === true,
    });
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
  if (!recorder) {
    return { ok: false, error: '启动录制失败（可能在录或门控关闭）。' };
  }

  async function transcribeAndNarrate(audioPath, meta = {}) {
    const file = String(audioPath || '').trim();
    if (!file) {
      return { ok: false, error: 'audioPath 为空。' };
    }
    try {
      const transcribe =
        opts.transcribe ||
        (async (p, language) => {
          const voiceService = require('../voiceService');
          return voiceService.transcribeAudio(p, language || 'zh');
        });
      const out = await transcribe(file, meta.language || 'zh');
      const text =
        typeof out === 'string'
          ? out
          : String((out && (out.text || out.transcript)) || '').trim();
      if (!text) {
        return { ok: false, error: '语音转写结果为空。' };
      }
      const r = controller.narrateDemo(text, { audioPath: file, language: meta.language || 'zh' });
      return r && r.success ? { ok: true, text, event: r.event } : { ok: false, error: (r && r.error) || '登记口述失败' };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  }

  async function stop(stopOpts = {}) {
    let workflow;
    try {
      workflow = controller.stopRecord();
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
    if (!workflow) {
      return { ok: false, error: '当前没有进行中的录屏会话。' };
    }
    const draft = skillDraft.generateSkillDraft(workflow, {
      ...stopOpts,
      name: stopOpts.name || workflow.name || opts.name || 'Teach by Demo',
      workflow,
    });
    let saved = null;
    if (stopOpts.save !== false) {
      saved = skillDraft.saveSkillDraft(draft, {
        skillsDir: stopOpts.skillsDir || opts.skillsDir,
      });
    }
    return { ok: true, workflow, draft, saved };
  }

  return {
    ok: true,
    sessionId: recorder.sessionId,
    name: recorder.name,
    recorder,
    narrate: (text, meta) => controller.narrateDemo(text, meta || {}),
    annotate: (annotation) => controller.annotateDemo(annotation || {}),
    markFrame: (frame) => controller.markDemoFrame(frame || {}),
    captureFrame: (frameOpts) => controller.captureDemoFrame(frameOpts || {}),
    transcribeAndNarrate,
    stop,
  };
}

/** 通过 DesktopControlTool 路由一个 planReplay 步骤（保持与模型相同的门禁/超时/参数语义）。 */
function _runStepViaTool(step, controller, deps) {
  const Tool = deps.DesktopControlTool || require('../../tools/DesktopControlTool');
  const tool = new Tool();
  const args = { ...(step && step.args ? step.args : {}) };
  if (!args.action) {
    args.action = '';
  }
  return tool.execute(args, { controller, sessionId: deps.sessionId });
}

/**
 * 试跑技能草稿/录制图：
 *   - 默认 dry-run：只编译成有序重放步骤（planReplay），不触碰系统；
 *   - deps.controller + opts.dryRun=false 时逐步执行，支持 stopOnError/signal。
 * @param {object} draftOrWorkflow
 * @param {object} [opts] { params, dryRun=true, stopOnError=true, signal }
 * @param {object} [deps] { controller, DesktopControlTool }
 */
async function trialRunDemo(draftOrWorkflow, opts = {}, deps = {}) {
  const graph =
    draftOrWorkflow && draftOrWorkflow.workflow ? draftOrWorkflow.workflow : draftOrWorkflow;
  const { planReplay } = require('../domain/visualControl/replayPlanner');
  const planned = planReplay(graph, { params: opts.params || {} });
  if (!planned.ok) {
    return {
      ok: false,
      dryRun: true,
      error: (planned.warnings || []).join('; ') || '无法生成重放计划。',
      steps: planned.steps || [],
      warnings: planned.warnings || [],
    };
  }
  const dryRun = opts.dryRun !== false || !deps.controller;
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      steps: planned.steps,
      warnings: planned.warnings || [],
    };
  }

  const signal = opts.signal || null;
  const stopOnError = opts.stopOnError !== false;
  const results = [];
  for (let i = 0; i < planned.steps.length; i += 1) {
    if (signal && signal.aborted) {
      return {
        ok: false,
        dryRun: false,
        aborted: true,
        stoppedAt: i,
        results,
        warnings: planned.warnings || [],
      };
    }
    const step = planned.steps[i];
    if (step.skipped) {
      results.push({ index: i, step, skipped: step.skipped });
      continue;
    }
    let r;
    try {
      r = await _runStepViaTool(step, deps.controller, deps);
    } catch (err) {
      r = { success: false, error: (err && err.message) || String(err) };
    }
    results.push({ index: i, step, result: r });
    if (!r || r.success === false) {
      if (stopOnError) {
        return {
          ok: false,
          dryRun: false,
          failedAt: i,
          error: (r && r.error) || '试跑步骤失败',
          results,
          warnings: planned.warnings || [],
        };
      }
    }
  }
  return {
    ok: results.every((x) => x.skipped || !x.result || x.result.success !== false),
    dryRun: false,
    executed: results.filter((x) => !x.skipped).length,
    results,
    warnings: planned.warnings || [],
  };
}

module.exports = {
  startDemoSession,
  trialRunDemo,
  _internals: { _runStepViaTool },
};
