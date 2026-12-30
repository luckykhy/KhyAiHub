'use strict';

/**
 * ScreenPlanner — turns a natural-language instruction + ScreenSnapshot into:
 *   1. a coarse outline (once per task, <=5 intent-only steps, no coordinates)
 *   2. one strict JSON action per fine step (node.ref > OCR line > coordinate)
 *
 * The model is called through the existing AI gateway via an injected generate
 * function; nothing here rewrites the agent loop. Screenshot base64 is never
 * placed in prompts — only text node metadata and OCR lines.
 */

const { createGelabGateway } = require('../../domain/network/phone/gelab/gelabGateway');
const { isCredentialNode, isCredentialText, isSensitivePackage } = require('./screenPolicy');

const ACTIONS = new Set(['tap', 'type', 'scroll', 'back', 'home', 'wait', 'finish', 'ask_user']);
const TOP_KEYS = new Set([
  'action', 'target', 'reason', 'text', 'direction', 'amount', 'ms', 'status', 'summary', 'question',
]);
const TARGET_KEYS = new Set(['type', 'ref', 'x', 'y']);

const SCREEN_PLANNER_SYSTEM = [
  '你是一个手机屏幕自动化规划器，只为 khy-os 产出严格 JSON 协议，不输出任何自然语言解释。',
  '动作协议字段：',
  '{"action":"tap","target":{"type":"node|ocr|coordinate","ref":"","x":0,"y":0},"reason":""}',
  '{"action":"type","text":"","target":{"type":"node","ref":""},"reason":""}',
  '{"action":"scroll","direction":"up|down|left|right","amount":"half|full","reason":""}',
  '{"action":"back","reason":""} / {"action":"home","reason":""} / {"action":"wait","ms":1000,"reason":""}',
  '{"action":"finish","status":"complete|failed","summary":"可核查事实","reason":""}',
  '{"action":"ask_user","question":"","reason":""}',
  '硬性规则：',
  '1. tap 必须带 target；type 必须带 target.type=node、ref、text；禁止无目标动作。',
  '2. 目标优先级：node.ref 优先；无可用节点再用 OCR 行（ocrLines 的 ref 或文本）；最后才用坐标。',
  '3. 支付/银行/券商类前台应用，以及密码/验证码输入框，必须输出 ask_user，不得尝试操作。',
  '4. 任务完成或确认失败时输出 finish，summary 写可核查事实，不要写模糊总结。',
  '5. 只输出一个 JSON 对象，不要 markdown 代码围栏，不要多余字段。',
  '6. 每次只执行一个动作；“上一步结果”若 no_effect/stale_target，说明界面没按预期变化，请重新观察并调整。',
].join('\n');

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function compactNode(node, index) {
  if (!node || typeof node !== 'object') return null;
  const password = node.password === true;
  const text = password ? '[密码框内容已隐藏]' : asString(node.text).slice(0, 160);
  const desc = password ? '' : asString(node.contentDescription).slice(0, 120);
  return {
    ref: asString(node.ref || node.nodeId || `n${index}`),
    text,
    desc,
    className: asString(node.className).slice(0, 80),
    clickable: node.clickable === true,
    enabled: node.enabled !== false,
    editable: node.editable === true,
    password,
    scrollable: node.scrollable === true,
    bounds: node.boundsInScreen || node.bounds || null,
    packageName: asString(node.packageName).slice(0, 80),
  };
}

function tokenizeHint(hint) {
  return Array.from(new Set(
    String(hint || '')
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff]+/i)
      .filter((token) => token.length >= 2),
  )).slice(0, 40);
}

/** Keep the prompt small while preserving every actionable node when possible. */
function selectRelevantNodes(snapshot, hint, maxNodes = 60) {
  const nodes = Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes : [];
  const tokens = tokenizeHint(hint);
  const scored = [];
  nodes.forEach((node, index) => {
    const compact = compactNode(node, index);
    if (!compact || !compact.ref) return;
    const hay = `${asString(node.text)} ${asString(node.contentDescription)} ${asString(node.viewIdResourceName)} ${asString(node.className)}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (hay.includes(token)) score += 4;
    }
    if (compact.clickable) score += 2;
    if (compact.editable) score += 2;
    if (compact.scrollable) score += 1;
    if (compact.text || compact.desc) score += 1;
    scored.push({ score, index, compact });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, maxNodes).map((item) => item.compact);
}

function compactOcrLines(snapshot, hint, maxLines = 60) {
  const lines = Array.isArray(snapshot && snapshot.ocrLines) ? snapshot.ocrLines : [];
  const tokens = tokenizeHint(hint);
  return lines
    .map((line, index) => {
      const text = asString(line && (line.text || line.value)).slice(0, 160);
      if (!text) return null;
      let score = 0;
      for (const token of tokens) {
        if (text.toLowerCase().includes(token)) score += 3;
      }
      return {
        score,
        index,
        line: {
          ref: asString(line.ref || `ocr:${index}`),
          text,
          center: line.center || { x: line.centerX, y: line.centerY },
          bounds: line.bounds || null,
        },
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maxLines)
    .map((item) => item.line);
}

function snapshotSummary(snapshot) {
  return {
    foregroundPackage: asString(snapshot && snapshot.foregroundPackage),
    treeQuality: asString(snapshot && snapshot.treeQuality) || 'partial',
    screenWidth: Number(snapshot && snapshot.screenWidth) || 0,
    screenHeight: Number(snapshot && snapshot.screenHeight) || 0,
    imageWidth: Number(snapshot && snapshot.imageWidth) || 0,
    imageHeight: Number(snapshot && snapshot.imageHeight) || 0,
    scale: Number(snapshot && snapshot.scale) || 1,
    scaleY: Number(snapshot && snapshot.scaleY) || Number(snapshot && snapshot.scale) || 1,
    taskStatus: asString(snapshot && snapshot.taskStatus) || 'unknown',
    treeNodeCount: Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes.length : 0,
    ocrLineCount: Array.isArray(snapshot && snapshot.ocrLines) ? snapshot.ocrLines.length : 0,
  };
}

function buildOutlinePrompt(instruction, snapshot) {
  const texts = [];
  for (const node of selectRelevantNodes(snapshot, instruction, 24)) {
    if (node.text) texts.push(`节点 ${node.ref}: ${node.text}`);
    else if (node.desc) texts.push(`节点 ${node.ref}: ${node.desc}`);
  }
  for (const line of compactOcrLines(snapshot, instruction, 16)) {
    texts.push(`OCR ${line.ref}: ${line.text}`);
  }
  return [
    '任务目标（用户自然语言）：',
    instruction,
    '',
    '当前屏幕摘要：',
    JSON.stringify(snapshotSummary(snapshot)),
    '',
    '可见文字样本：',
    texts.slice(0, 36).join('\n') || '（无）',
    '',
    '请只输出 JSON：',
    '{"taskType":"一句话任务类型","outline":[{"intent":"高层意图，只写意图不写坐标","doneWhen":"可核查完成条件"}]}',
    '要求：outline 1-5 步；只写意图，不要写坐标、不要写 node/ocr ref、不要写按键序列。',
  ].join('\n');
}

function buildStepPrompt({
  instruction,
  outline,
  stepIndex,
  snapshot,
  lastResult,
  history,
}) {
  const outlineStep = Array.isArray(outline)
    ? outline[Math.min(Math.max(0, stepIndex), Math.max(0, outline.length - 1))]
    : null;
  const hint = [
    instruction,
    outlineStep && outlineStep.intent,
    lastResult && lastResult.reason,
    lastResult && lastResult.target && lastResult.target.ref,
  ].filter(Boolean).join(' ');
  const compact = {
    ...snapshotSummary(snapshot),
    treeNodes: selectRelevantNodes(snapshot, hint, 60),
    ocrLines: compactOcrLines(snapshot, hint, 60),
  };
  const previous = {
    lastResult: lastResult
      ? {
          status: lastResult.status,
          action: lastResult.action,
          reason: lastResult.reason,
          changed: lastResult.changed,
          code: lastResult.code,
          message: lastResult.message,
          via: lastResult.via,
          summary: lastResult.summary,
        }
      : null,
    recentHistory: Array.isArray(history) ? history.slice(-4) : [],
  };
  return [
    '任务目标：',
    instruction,
    '',
    '粗粒度大纲：',
    JSON.stringify(outline || []),
    `当前细步序号：${stepIndex + 1}`,
    `当前对应大纲步骤：${JSON.stringify(outlineStep || null)}`,
    '',
    '当前屏幕（只含相关节点与 OCR 行，坐标均为截图图像空间）：',
    JSON.stringify(compact),
    '',
    '上一步结果与最近历史：',
    JSON.stringify(previous),
    '',
    '请只输出下一步动作 JSON 对象，字段只能是 action/target/reason/text/direction/amount/ms/status/summary/question；不要自然语言。',
    '如当前屏幕是支付/银行/券商或目标是密码/验证码输入框，必须输出 ask_user。',
    '如任务已完成/已确认失败，输出 finish。',
  ].join('\n');
}

function validateOutline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('outline 必须是 JSON 对象'), { code: 'invalid_outline' });
  }
  const rawList = Array.isArray(value.outline)
    ? value.outline
    : Array.isArray(value.steps) ? value.steps : null;
  if (!rawList || rawList.length === 0) {
    throw Object.assign(new Error('outline 必须包含 1-5 个高层步骤'), { code: 'invalid_outline' });
  }
  if (rawList.length > 5) {
    throw Object.assign(new Error('outline 超过 5 步上限'), { code: 'invalid_outline' });
  }
  const steps = rawList.map((raw, index) => {
    const item = typeof raw === 'string' ? { intent: raw } : raw;
    if (!item || typeof item !== 'object') {
      throw Object.assign(new Error(`outline 第 ${index + 1} 步格式无效`), { code: 'invalid_outline' });
    }
    const intent = asString(item.intent || item.goal || item.step).trim().slice(0, 200);
    if (!intent) {
      throw Object.assign(new Error(`outline 第 ${index + 1} 步缺少 intent`), { code: 'invalid_outline' });
    }
    if (/(?:target\s*[:=]|ref\s*[:=]|x\s*[:=]\s*\d|\d{2,4}\s*[,，]\s*\d{2,4})/i.test(intent)) {
      throw Object.assign(new Error(`outline 第 ${index + 1} 步只写意图，不得写坐标/ref`), { code: 'invalid_outline' });
    }
    const doneWhen = asString(item.doneWhen || item.done_when || item.completion).trim().slice(0, 200);
    return { intent, doneWhen };
  });
  return {
    taskType: asString(value.taskType || value.task_type).trim().slice(0, 80),
    outline: steps,
  };
}

function validateTarget(target, snapshot, action) {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw Object.assign(new Error(`${action} 缺少 target`), { code: 'invalid_action' });
  }
  for (const key of Object.keys(target)) {
    if (!TARGET_KEYS.has(key)) {
      throw Object.assign(new Error(`target 不允许字段：${key}`), { code: 'invalid_action' });
    }
  }
  const type = asString(target.type).trim();
  const ref = asString(target.ref).trim();
  const nodes = Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes : [];
  const ocrLines = Array.isArray(snapshot && snapshot.ocrLines) ? snapshot.ocrLines : [];
  if (type === 'node') {
    if (!ref) throw Object.assign(new Error('node target 必须给 ref'), { code: 'invalid_action' });
    const hit = nodes.find((n) => asString(n && n.ref) === ref);
    if (!hit) throw Object.assign(new Error(`node.ref 不在当前快照中：${ref}`), { code: 'invalid_action' });
    if (hit.enabled === false) throw Object.assign(new Error(`目标节点已禁用：${ref}`), { code: 'invalid_action' });
    return { type: 'node', ref };
  }
  if (type === 'ocr') {
    if (!ref) throw Object.assign(new Error('ocr target 必须给 ref 或文本'), { code: 'invalid_action' });
    const hit = ocrLines.find((l) => asString(l && l.ref) === ref || asString(l && l.text) === ref);
    if (!hit) throw Object.assign(new Error(`ocr ref 不在当前快照中：${ref}`), { code: 'invalid_action' });
    return { type: 'ocr', ref: asString(hit.ref || ref) };
  }
  if (type === 'coordinate') {
    const clickable = nodes.some((n) => n && (n.clickable === true || n.editable === true));
    const hasOcr = ocrLines.length > 0;
    if (clickable || hasOcr) {
      throw Object.assign(
        new Error('坐标是最后兜底：当前快照有可点击节点或 OCR 行时必须优先用 node.ref 或 OCR 行'),
        { code: 'coordinate_not_preferred' },
      );
    }
    const x = Number(target.x);
    const y = Number(target.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
      throw Object.assign(new Error('coordinate target 必须给非负数值 x / y'), { code: 'invalid_action' });
    }
    return { type: 'coordinate', x, y };
  }
  throw Object.assign(new Error('target.type 只能是 node / ocr / coordinate'), { code: 'invalid_action' });
}

function validateAction(value, snapshot) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('动作必须是 JSON 对象'), { code: 'invalid_action' });
  }
  for (const key of Object.keys(value)) {
    if (!TOP_KEYS.has(key)) {
      throw Object.assign(new Error(`动作协议不允许字段：${key}`), { code: 'invalid_action' });
    }
  }
  const action = asString(value.action).trim();
  if (!ACTIONS.has(action)) {
    throw Object.assign(new Error(`不支持的动作：${action || '(空)'}`), { code: 'invalid_action' });
  }
  const reason = asString(value.reason).trim().slice(0, 300);
  const out = { action, reason };

  if (action === 'tap') {
    out.target = validateTarget(value.target, snapshot, action);
  } else if (action === 'type') {
    if (!value.target || asString(value.target.type).trim() !== 'node') {
      throw Object.assign(new Error('type 必须带 target.type=node'), { code: 'invalid_action' });
    }
    if (typeof value.text !== 'string') {
      throw Object.assign(new Error('type 必须带字符串 text'), { code: 'invalid_action' });
    }
    if (value.text.length > 4096) {
      throw Object.assign(new Error('type.text 超过 4096 字符上限'), { code: 'invalid_action' });
    }
    out.target = validateTarget(value.target, snapshot, action);
    out.text = value.text;
    const targetNode = (Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes : [])
      .find((n) => asString(n && n.ref) === out.target.ref);
    if (targetNode && targetNode.editable !== true) {
      throw Object.assign(new Error(`type 目标不是可编辑输入框：${out.target.ref}`), { code: 'invalid_action' });
    }
  } else if (action === 'scroll') {
    const direction = asString(value.direction).trim();
    if (!['up', 'down', 'left', 'right'].includes(direction)) {
      throw Object.assign(new Error('scroll.direction 只能是 up/down/left/right'), { code: 'invalid_action' });
    }
    const amount = asString(value.amount).trim() || 'half';
    if (!['half', 'full'].includes(amount)) {
      throw Object.assign(new Error('scroll.amount 只能是 half/full'), { code: 'invalid_action' });
    }
    out.direction = direction;
    out.amount = amount;
  } else if (action === 'wait') {
    const ms = Number(value.ms);
    if (!Number.isFinite(ms) || ms < 0 || ms > 10000) {
      throw Object.assign(new Error('wait.ms 必须是 0..10000'), { code: 'invalid_action' });
    }
    out.ms = Math.floor(ms);
  } else if (action === 'finish') {
    const status = asString(value.status).trim();
    if (!['complete', 'failed'].includes(status)) {
      throw Object.assign(new Error('finish.status 只能是 complete/failed'), { code: 'invalid_action' });
    }
    const summary = asString(value.summary).trim().slice(0, 1000);
    if (!summary) throw Object.assign(new Error('finish 必须带可核查 summary'), { code: 'invalid_action' });
    out.status = status;
    out.summary = summary;
  } else if (action === 'ask_user') {
    const question = asString(value.question).trim().slice(0, 1000);
    if (!question) throw Object.assign(new Error('ask_user 必须带 question'), { code: 'invalid_action' });
    out.question = question;
  } else if ((action === 'back' || action === 'home') && value.target != null) {
    throw Object.assign(new Error(`${action} 不接受 target`), { code: 'invalid_action' });
  }
  return out;
}

/** Defense in depth: a planner that ignores the prompt must still not bypass the safety gate. */
function applySafety(action, snapshot) {
  if (!action || action.action === 'ask_user' || action.action === 'finish') return action;
  const pkg = asString(snapshot && snapshot.foregroundPackage);
  if (isSensitivePackage(pkg)) {
    return {
      action: 'ask_user',
      reason: action.reason || '',
      question: `当前前台应用属于支付/银行/券商类敏感界面（${pkg}）。已暂停自动执行，是否确认继续？`,
    };
  }
  if (action.action === 'tap' && action.target) {
    const nodes = Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes : [];
    if (action.target.type === 'node') {
      const node = nodes.find((n) => asString(n && n.ref) === action.target.ref);
      if (isCredentialNode(node)) {
        return {
          action: 'ask_user',
          reason: action.reason || '',
          question: '目标节点是密码或验证码输入框。自动操作已暂停，请本人确认后继续。',
        };
      }
    } else if (action.target.type === 'ocr') {
      const line = (snapshot.ocrLines || []).find((l) => asString(l && l.ref) === action.target.ref);
      if (line && isCredentialText(asString(line.text))) {
        return {
          action: 'ask_user',
          reason: action.reason || '',
          question: '目标 OCR 文本包含密码/验证码类内容。自动操作已暂停，请本人确认后继续。',
        };
      }
    }
  }
  if (action.action === 'type') {
    const nodes = Array.isArray(snapshot && snapshot.treeNodes) ? snapshot.treeNodes : [];
    const node = nodes.find((n) => asString(n && n.ref) === (action.target && action.target.ref));
    if (isCredentialNode(node)) {
      return {
        action: 'ask_user',
        reason: action.reason || '',
        question: '目标是密码或验证码输入框。自动输入已暂停，请本人确认后继续。',
      };
    }
  }
  return action;
}

function createScreenPlanner(options = {}) {
  const gateway = options.gateway && typeof options.gateway.json === 'function'
    ? options.gateway
    : createGelabGateway({ generate: options.generate });
  if (!gateway || typeof gateway.json !== 'function') {
    throw new Error('ScreenPlanner 需要可用的 gateway.generate 或 gateway.json');
  }
  const model = options.model || 'auto';
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
  const logger = typeof options.logger === 'function' ? options.logger : () => {};

  async function jsonWithRetry(prompt, ctx = {}, validate, correction) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const suffix = attempt === 0 ? '' : `\n${correction}：${lastError ? lastError.message : '输出不合法'}。请重新只输出合法 JSON。`;
      try {
        const result = await gateway.json(prompt + suffix, {
          model: ctx.model || model,
          temperature: 0.1,
          maxTokens: ctx.maxTokens || 1200,
          timeoutMs,
          sessionId: ctx.sessionId,
          signal: ctx.signal,
          system: SCREEN_PLANNER_SYSTEM,
        });
        const validated = validate(result.value);
        return {
          value: validated,
          raw: result.text,
          modelInfo: result.result && {
            provider: result.result.provider || '',
            model: result.result.model || '',
          },
        };
      } catch (err) {
        lastError = err;
        logger(`[screen-planner] attempt ${attempt + 1} 失败：${String(err && err.message || err).slice(0, 200)}`);
        if (err && err.code === 'aborted') throw err;
      }
    }
    throw lastError || Object.assign(new Error('规划器未返回合法 JSON'), { code: 'planner_failed' });
  }

  async function planOutline({ instruction, snapshot, ...ctx } = {}) {
    const text = asString(instruction).trim();
    if (!text) throw Object.assign(new Error('缺少用户指令 instruction'), { code: 'instruction_required' });
    const prompt = buildOutlinePrompt(text, snapshot || {});
    return jsonWithRetry(prompt, ctx, validateOutline, '上次大纲不合法');
  }

  async function planStep({
    instruction, outline, stepIndex, snapshot, lastResult, history, ...ctx
  } = {}) {
    const text = asString(instruction).trim();
    if (!text) throw Object.assign(new Error('缺少用户指令 instruction'), { code: 'instruction_required' });
    const prompt = buildStepPrompt({
      instruction: text,
      outline: outline || [],
      stepIndex: Number(stepIndex) || 0,
      snapshot: snapshot || {},
      lastResult: lastResult || null,
      history: history || [],
    });
    return jsonWithRetry(
      prompt,
      ctx,
      (value) => applySafety(validateAction(value, snapshot || {}), snapshot || {}),
      '上次动作不合法',
    );
  }

  return { planOutline, planStep };
}

module.exports = {
  SCREEN_PLANNER_SYSTEM,
  ACTIONS,
  buildOutlinePrompt,
  buildStepPrompt,
  selectRelevantNodes,
  compactOcrLines,
  validateOutline,
  validateAction,
  applySafety,
  createScreenPlanner,
};
