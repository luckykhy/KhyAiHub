'use strict';

/**
 * agentPlanState — 阶段化规划状态（纯叶子，无 IO、无 React、确定性）。
 *
 * 目的：抑制模型在用户意图已明确后仍反复输出确认性思考、把线性 CoT 拆成多行
 * 重复步骤。状态字段与提示词/渲染层共用同一份真源：
 *   { confirmed_facts, current_stage, stage_transitions, plan_steps }
 *
 * 阶段固定为三阶段：CLARIFYING -> THINKING -> ANSWERING。
 * 约束：
 *   - 一旦 `confirmed_facts` 非空（用户意图已确认），禁止停留在/再次进入 CLARIFYING；
 *   - 与已确认结论高度相似（> 0.85）、纯确认句式、澄清完成后的追问类思考直接抑制；
 *   - 规划步骤用阶段链 + DAG 依赖（depends_on）表达，澄清完成后直接推进到
 *     THINKING / ANSWERING；
 *   - 展开的回答细节不属于思考步骤，不计入步骤数。
 */

const STAGES = Object.freeze({
  CLARIFYING: 'CLARIFYING',
  THINKING: 'THINKING',
  ANSWERING: 'ANSWERING',
  // 兼容旧键名（值统一为大写阶段名）
  CLARIFY: 'CLARIFYING',
  THINK: 'THINKING',
  ANSWER: 'ANSWERING',
});
const STAGE_ORDER = [STAGES.CLARIFYING, STAGES.THINKING, STAGES.ANSWERING];
const STAGE_RANK = Object.freeze({
  [STAGES.CLARIFYING]: 0,
  [STAGES.THINKING]: 1,
  [STAGES.ANSWERING]: 2,
});
const SIMILARITY_THRESHOLD = 0.85;
const CONFIRM_ONLY_MAX_CHARS = 60;

const CONFIRM_ONLY_RE =
  /^(?:(?:好的|明白|收到|了解|ok|okay|sure|got it)[,，。.!！\s]*)?(?:(?:用户|the user)\s*(?:已明确|已经|is asking|wants|asked|is asking about)|intent\s+is\s+clear|已明确|无需再确认|不用再确认|确认(?:用户)?意图|再次确认|clarif\w*\s+the\s+(?:question|intent|request))/i;
const CLARIFY_RE =
  /(?:clarif|澄清|明确(?:问题|需求|意图)|确认(?:问题|需求|意图)|理解(?:问题|需求|意图))/i;
const CLARIFY_INTENT_RE =
  /(?:澄清|clarif\w*|确认(?:用户的?)?(?:问题|需求|意图)|明确(?:用户的?)?(?:问题|需求|意图)|询问用户|问用户|需要(?:先)?问|先确认(?:一下)?(?:需求|意图|问题))/i;
const QUESTION_ASK_RE =
  /(?:请问|你想|你希望|你要|是否需要|要不要|能否|可以告诉|你想做|which|what do you|would you|do you want|can you (?:tell|clarify))/i;
const CLEAR_INTENT_RE =
  /(?:请|帮我|把|将|创建|新建|写入|编辑|修改|删除|移除|重命名|实现|重构|修复|优化|测试|运行|搜索|查询|解释|说明|总结|分析|对比|生成|翻译|列出|检查|部署|安装|配置|升级)/;
const ANSWER_RE = /(?:final answer|最终回答|回答如下|结论[：:]|完成[，。]|已(?:经)?(?:完成|修复|创建|修改|删除))/i;

const STAGE_TOKEN_RE =
  /^(?:CLARIFYING|CLARIFY|CLARIFICATION|THINKING|THINK|PLANNING|PLAN|ANSWERING|ANSWER|RESPONSE|澄清|思考|规划|回答|答复)$/i;

function _num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeStage(stage) {
  if (stage == null) return '';
  const raw = String(stage).trim();
  if (!raw) return '';
  const up = raw.toUpperCase();
  if (up === 'CLARIFYING' || up === 'CLARIFY' || up === 'CLARIFICATION' || up === 'CLARIFYING/CLARIFY') {
    return STAGES.CLARIFYING;
  }
  if (
    up === 'THINKING' ||
    up === 'THINK' ||
    up === 'PLANNING' ||
    up === 'PLAN' ||
    up === 'PLAN/THINK'
  ) {
    return STAGES.THINKING;
  }
  if (up === 'ANSWERING' || up === 'ANSWER' || up === 'RESPONSE' || up === 'DELIVERY') {
    return STAGES.ANSWERING;
  }
  if (/澄清|明确需求|确认需求|询问/.test(raw)) return STAGES.CLARIFYING;
  if (/思考|规划|计划|分析|推理/.test(raw)) return STAGES.THINKING;
  if (/回答|答复|交付|结论/.test(raw)) return STAGES.ANSWERING;
  return '';
}

function normalizeText(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[.,;:!?，。；：！？、'"“”‘’()`~～\[\]{}<>《》…—\-_/\\|]+/g, '');
}

function _bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i += 1) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

function textSimilarity(a, b) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  if (x === y) return 1;
  let dice = 0;
  if (x.length < 2 || y.length < 2) {
    dice = x === y ? 1 : 0;
  } else {
    const ax = _bigrams(x);
    const ay = _bigrams(y);
    let overlap = 0;
    for (const [g, n] of ax) {
      const m = ay.get(g);
      if (m) overlap += Math.min(n, m);
    }
    dice = (2 * overlap) / (x.length - 1 + (y.length - 1));
  }
  let contain = 0;
  if (x.includes(y) || y.includes(x)) {
    contain = 0.1 + 0.9 * (Math.min(x.length, y.length) / Math.max(x.length, y.length));
  }
  return Math.max(dice, contain);
}

function isSimilarText(a, b, threshold = SIMILARITY_THRESHOLD) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return textSimilarity(x, y) >= threshold;
}

function inferConfirmedFacts(userMessage, opts = {}) {
  const text = String(userMessage == null ? '' : userMessage).trim();
  if (!text) return [];
  if (opts.intentConfirmed === false) return [];
  // 明确的动作型/长句请求视为意图已明确；极短寒暄/纯疑问不强行确认。
  const compact = text.replace(/\s+/g, '');
  if (CLEAR_INTENT_RE.test(text) && compact.length >= 4) {
    return [text.slice(0, 200)];
  }
  if (compact.length >= 24 && !/^(?:请问|what|how|why|who|when|where|which)\b/i.test(text)) {
    return [text.slice(0, 200)];
  }
  return [];
}

function _dedupeFacts(facts) {
  const out = [];
  for (const raw of Array.isArray(facts) ? facts : []) {
    const f = String(raw == null ? '' : raw).trim();
    if (!f) continue;
    if (out.some((x) => x === f || isSimilarText(x, f))) continue;
    out.push(f);
  }
  return out;
}

function createPlanState(meta = {}) {
  const facts = _dedupeFacts(
    Array.isArray(meta.confirmed_facts)
      ? meta.confirmed_facts
      : inferConfirmedFacts(meta.userMessage, meta)
  );
  let stage = normalizeStage(meta.stage);
  if (!stage) stage = facts.length > 0 ? STAGES.THINKING : STAGES.CLARIFYING;
  // 硬约束：confirmed_facts 非空时不允许停留在 CLARIFYING。
  if (facts.length > 0 && stage === STAGES.CLARIFYING) stage = STAGES.THINKING;
  const state = {
    confirmed_facts: facts,
    current_stage: stage,
    stage_transitions: Array.isArray(meta.stage_transitions) ? meta.stage_transitions.slice() : [],
    plan_steps: [],
    plan_edges: [],
    seen_thinking: [],
    suppressed_count: 0,
    started_at: _num(meta.at, Date.now()),
  };
  if (Array.isArray(meta.plan_steps) && meta.plan_steps.length > 0) {
    const dag = buildPlanDag(meta.plan_steps, { confirmedFacts: facts });
    state.plan_steps = dag.steps;
    state.plan_edges = dag.edges;
  }
  return state;
}

function clonePlanState(state) {
  return {
    ...state,
    confirmed_facts: Array.isArray(state.confirmed_facts) ? state.confirmed_facts.slice() : [],
    stage_transitions: Array.isArray(state.stage_transitions) ? state.stage_transitions.slice() : [],
    plan_steps: Array.isArray(state.plan_steps)
      ? state.plan_steps.map((s) => ({ ...s, depends_on: Array.isArray(s.depends_on) ? s.depends_on.slice() : [] }))
      : [],
    plan_edges: Array.isArray(state.plan_edges) ? state.plan_edges.map((e) => ({ ...e })) : [],
    seen_thinking: Array.isArray(state.seen_thinking) ? state.seen_thinking.slice() : [],
  };
}

function hasConfirmedFacts(state) {
  return !!(state && Array.isArray(state.confirmed_facts) && state.confirmed_facts.length > 0);
}

function transitionStage(state, stage, meta = {}) {
  const base = state || createPlanState({ confirmed_facts: [] });
  const target = normalizeStage(stage);
  if (!target || !STAGE_ORDER.includes(target)) {
    return { state: base, accepted: false, reason: 'unknown-stage' };
  }
  if (target === STAGES.CLARIFYING && hasConfirmedFacts(base)) {
    return { state: base, accepted: false, reason: 'intent-already-confirmed' };
  }
  const from = normalizeStage(base.current_stage) || STAGES.CLARIFYING;
  if (from === target) {
    return { state: base, accepted: true, reason: 'same-stage' };
  }
  if (STAGE_RANK[target] < STAGE_RANK[from]) {
    return { state: base, accepted: false, reason: 'stage-regression' };
  }
  const next = clonePlanState(base);
  next.stage_transitions.push({
    from,
    to: target,
    at: _num(meta.at, Date.now()),
    ...(meta.reason ? { reason: meta.reason } : {}),
  });
  next.current_stage = target;
  return { state: next, accepted: true, reason: 'transitioned' };
}

function addConfirmedFact(state, fact, meta = {}) {
  const next = clonePlanState(state || createPlanState({ confirmed_facts: [] }));
  const f = String(fact == null ? '' : fact).trim();
  if (!f) return next;
  const dup = next.confirmed_facts.some((x) => x === f || isSimilarText(x, f));
  if (!dup) next.confirmed_facts.push(f);
  const cur = normalizeStage(next.current_stage) || STAGES.CLARIFYING;
  if (next.confirmed_facts.length > 0 && cur === STAGES.CLARIFYING) {
    const moved = transitionStage(next, STAGES.THINKING, {
      at: meta.at,
      reason: meta.reason || 'fact-confirmed',
    });
    if (moved.accepted) return moved.state;
    next.current_stage = STAGES.THINKING;
  }
  return next;
}

/**
 * 澄清完成：写入已确认事实并直接推进到 THINKING（或 opts.answer 时直接 ANSWERING）。
 * 返回 `{ state, accepted, reason }` 与 transitionStage 同形。
 */
function advanceAfterClarify(state, opts = {}) {
  let base = state || createPlanState({ confirmed_facts: [] });
  if (opts.fact) base = addConfirmedFact(base, opts.fact, { at: opts.at, reason: opts.reason });
  if (!hasConfirmedFacts(base)) {
    return { state: base, accepted: false, reason: 'no-confirmed-facts' };
  }
  const target = opts.answer ? STAGES.ANSWERING : STAGES.THINKING;
  const cur = normalizeStage(base.current_stage) || STAGES.THINKING;
  if (cur === target) return { state: base, accepted: true, reason: 'same-stage' };
  return transitionStage(base, target, {
    at: opts.at,
    reason: opts.reason || 'clarify-complete',
  });
}

function canEnterStage(state, stage) {
  const target = normalizeStage(stage);
  if (!target || !STAGE_ORDER.includes(target)) return false;
  if (target === STAGES.CLARIFYING) return !hasConfirmedFacts(state);
  return true;
}

function isClarificationOnly(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return false;
  if (CLARIFY_INTENT_RE.test(s)) return true;
  return /[?？]\s*$/.test(s) && QUESTION_ASK_RE.test(s);
}

/**
 * 规划器输出前的重复思考判定。返回 `{ suppress, reason }`。
 * 意图已确认后：纯确认句、再次澄清/追问用户、与已确认事实相似的思考一律抑制。
 */
function shouldSuppressThinking(state, thinkingText) {
  const text = String(thinkingText == null ? '' : thinkingText).trim();
  if (!text) return { suppress: true, reason: 'empty' };
  const s = state || createPlanState({ confirmed_facts: [] });
  const norm = normalizeText(text);
  const confirmed = Array.isArray(s.confirmed_facts) ? s.confirmed_facts : [];
  if (confirmed.length > 0) {
    if (norm.length <= CONFIRM_ONLY_MAX_CHARS && CONFIRM_ONLY_RE.test(text)) {
      return { suppress: true, reason: 'confirm-only' };
    }
    if (isClarificationOnly(text) || classifyStage(text) === STAGES.CLARIFYING) {
      return { suppress: true, reason: 'clarify-after-confirmed' };
    }
    for (const fact of confirmed) {
      if (isSimilarText(fact, text)) {
        return { suppress: true, reason: 'similar-to-confirmed-fact' };
      }
    }
  }
  for (const seen of Array.isArray(s.seen_thinking) ? s.seen_thinking : []) {
    if (isSimilarText(seen, text)) {
      // 流式前缀不误杀：只有文本长度达到旧思考的 85% 以上才视为重复。
      if (norm.length >= normalizeText(seen).length * 0.85) {
        return { suppress: true, reason: 'similar-to-previous-thinking' };
      }
    }
  }
  return { suppress: false, reason: '' };
}

/** 接受一条思考；被抑制时返回原 state 与 suppressed=true。 */
function acceptThinking(state, thinkingText, meta = {}) {
  let base = state || createPlanState({ confirmed_facts: [] });
  // 防御：状态若在意图确认后仍滞留在 CLARIFYING，先推进到 THINKING。
  if (hasConfirmedFacts(base) && normalizeStage(base.current_stage) === STAGES.CLARIFYING) {
    const moved = transitionStage(base, STAGES.THINKING, {
      at: meta.at,
      reason: 'fact-confirmed',
    });
    if (moved.accepted) base = moved.state;
  }
  const verdict = shouldSuppressThinking(base, thinkingText);
  if (verdict.suppress) {
    const next = clonePlanState(base);
    next.suppressed_count = _num(next.suppressed_count, 0) + 1;
    return { state: next, suppressed: true, reason: verdict.reason };
  }
  const next = clonePlanState(base);
  next.seen_thinking.push(String(thinkingText).slice(0, 400));
  return { state: next, suppressed: false, reason: '' };
}

function classifyStage(text) {
  const s = String(text || '');
  if (CLARIFY_RE.test(s)) return STAGES.CLARIFYING;
  if (ANSWER_RE.test(s)) return STAGES.ANSWERING;
  return STAGES.THINKING;
}

function _parseDepends(value) {
  const out = [];
  for (const part of String(value || '').split(/[,，\s]+/)) {
    const n = Number.parseInt(part.replace(/[^0-9]/g, ''), 10);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * 从 `<execution_plan>` 文本解析步骤（编号、可选 [阶段]/[工具] 前缀、
 * `← depends_on: 1`、`parallel_group: A`）。无编号行忽略。
 */
function parsePlanLines(text) {
  const raw = String(text == null ? '' : text);
  const block = raw.match(/<execution_plan>([\s\S]*?)<\/execution_plan>/i);
  const body = (block ? block[1] : raw) || '';
  const steps = [];
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\.\s*(.+)$/);
    if (!m) continue;
    const id = Number.parseInt(m[1], 10);
    let rest = m[2].trim();
    let depends = [];
    const depMatch = rest.match(/(?:←|<-|--|\(|（)?\s*(?:depends_on|dependsOn|deps|after)\s*[:=]\s*([0-9,，\s]+)\s*[)）]?/i);
    if (depMatch) {
      depends = _parseDepends(depMatch[1]);
      rest = rest.replace(depMatch[0], '').trim();
    }
    let parallelGroup = null;
    const pgMatch = rest.match(/(?:←|\(|（)\s*parallel_group\s*[:=]\s*([A-Za-z0-9_-]+)\s*[)）]?/i);
    if (pgMatch) {
      parallelGroup = pgMatch[1];
      rest = rest.replace(pgMatch[0], '').trim();
    }
    let stage = '';
    const tokens = [];
    let temp = rest;
    // 头部可能连续出现 [P0] / [THINKING] / [read] 等方括号标签。
    for (let guard = 0; guard < 4; guard += 1) {
      const tagMatch = temp.match(/^\[([^\]]+)\]\s*/);
      if (!tagMatch) break;
      tokens.push(tagMatch[1].trim());
      temp = temp.slice(tagMatch[0].length).trim();
    }
    for (const tok of tokens) {
      if (/^P\d$/i.test(tok)) continue;
      if (STAGE_TOKEN_RE.test(tok)) {
        stage = normalizeStage(tok);
        break;
      }
    }
    const description = temp || rest;
    steps.push({
      id,
      stage: stage || classifyStage(description),
      description,
      depends_on: depends,
      parallel_group: parallelGroup,
      status: 'pending',
    });
  }
  return steps;
}

/**
 * 把步骤规范化为带依赖的 DAG：
 *   - 显式 depends_on 优先；
 *   - 否则以阶段链表达依赖：首个 THINKING 依赖上一个阶段全部步骤，
 *     首个 ANSWERING 依赖上一个阶段全部步骤；
 *   - 同一 parallel_group 的并行步骤只依赖该组入口的前置依赖（不互等）；
 *   - confirmed_facts 非空时丢弃 CLARIFYING 步骤并把依赖改接到其前置。
 */
function buildPlanDag(rawSteps, opts = {}) {
  const confirmed = Array.isArray(opts.confirmedFacts) ? opts.confirmedFacts : [];
  const rawList = Array.isArray(rawSteps) ? rawSteps : [];
  let steps = rawList
    .map((raw, idx) => {
      if (typeof raw === 'string') {
        const parsed = parsePlanLines(`1. ${raw}`);
        const p = parsed[0];
        return {
          id: idx + 1,
          stage: p ? p.stage : classifyStage(raw),
          description: raw,
          depends_on: [],
          parallel_group: null,
          status: 'pending',
        };
      }
      if (!raw || typeof raw !== 'object') return null;
      const id = _num(raw.id, idx + 1);
      const description = String(raw.description || raw.text || raw.title || '').trim();
      const stage = normalizeStage(raw.stage) || classifyStage(description);
      const depends = Array.isArray(raw.depends_on)
        ? raw.depends_on.map((x) => _num(x, 0)).filter((x) => x > 0)
        : Array.isArray(raw.dependsOn)
          ? raw.dependsOn.map((x) => _num(x, 0)).filter((x) => x > 0)
          : [];
      return {
        id,
        stage,
        description,
        depends_on: Array.from(new Set(depends)),
        parallel_group: raw.parallel_group || raw.parallelGroup || null,
        status: raw.status || 'pending',
      };
    })
    .filter(Boolean);

  const dropped = new Set();
  if (confirmed.length > 0) {
    for (const s of steps) {
      if (s.stage === STAGES.CLARIFYING) dropped.add(s.id);
    }
  }
  if (dropped.size > 0) {
    const byId = new Map(steps.map((s) => [s.id, s]));
    for (const s of steps) {
      if (dropped.has(s.id)) continue;
      const deps = [];
      for (const d of s.depends_on) {
        if (dropped.has(d)) {
          const removed = byId.get(d);
          for (const rd of removed ? removed.depends_on : []) if (!deps.includes(rd)) deps.push(rd);
        } else if (!deps.includes(d)) {
          deps.push(d);
        }
      }
      s.depends_on = deps.filter((d) => !dropped.has(d) && d !== s.id);
    }
    steps = steps.filter((s) => !dropped.has(s.id));
  }

  // 阶段链依赖：阶段内首个步骤依赖上一阶段全部步骤（并行组共享同一前置，不互等）。
  const stageDepsDone = new Map();
  for (const s of steps) {
    if (s.depends_on.length > 0) continue;
    if (s.parallel_group) {
      const earlierSibling = steps.find(
        (x) =>
          x !== s &&
          x.parallel_group === s.parallel_group &&
          steps.indexOf(x) < steps.indexOf(s)
      );
      if (earlierSibling) {
        s.depends_on = (stageDepsDone.get(earlierSibling.id) || earlierSibling.depends_on || []).slice();
        stageDepsDone.set(s.id, s.depends_on.slice());
        continue;
      }
    }
    const idx = STAGE_ORDER.indexOf(s.stage);
    let prevStageSteps = [];
    if (idx > 0) {
      for (let i = idx - 1; i >= 0; i -= 1) {
        const found = steps.filter((x) => x.stage === STAGE_ORDER[i] && x.id !== s.id);
        if (found.length > 0) {
          prevStageSteps = found;
          break;
        }
      }
    }
    s.depends_on = prevStageSteps.map((x) => x.id);
    stageDepsDone.set(s.id, s.depends_on.slice());
  }

  const edges = [];
  for (const s of steps) {
    for (const d of s.depends_on) edges.push({ from: d, to: s.id });
  }
  return { steps, edges };
}

function setPlanSteps(state, rawSteps) {
  const base = state || createPlanState({ confirmed_facts: [] });
  const dag = buildPlanDag(rawSteps, { confirmedFacts: base.confirmed_facts || [] });
  const next = clonePlanState(base);
  next.plan_steps = dag.steps;
  next.plan_edges = dag.edges;
  return next;
}

function ingestExecutionPlan(state, text) {
  const steps = parsePlanLines(text);
  if (steps.length === 0) return state || createPlanState({ confirmed_facts: [] });
  return setPlanSteps(state, steps);
}

function completePlanStep(state, stepId, meta = {}) {
  const base = state || createPlanState({ confirmed_facts: [] });
  const id = _num(stepId, 0);
  if (!id) return { state: base, accepted: false, reason: 'unknown-step' };
  const next = clonePlanState(base);
  const step = next.plan_steps.find((s) => s.id === id);
  if (!step) return { state: base, accepted: false, reason: 'unknown-step' };
  const missing = (step.depends_on || []).filter((d) => {
    const dep = next.plan_steps.find((s) => s.id === d);
    return dep && dep.status !== 'done';
  });
  if (missing.length > 0) {
    return { state: base, accepted: false, reason: 'dependency-pending', pending: missing };
  }
  step.status = 'done';
  step.completed_at = _num(meta.at, Date.now());
  return { state: next, accepted: true, reason: 'done' };
}

function readyPlanSteps(state) {
  const steps = state && Array.isArray(state.plan_steps) ? state.plan_steps : [];
  const byId = new Map(steps.map((s) => [s.id, s]));
  return steps.filter(
    (s) =>
      s.status !== 'done' &&
      (s.depends_on || []).every((d) => {
        const dep = byId.get(d);
        return !dep || dep.status === 'done';
      })
  );
}

/** 只统计唯一逻辑思考步骤（Clarifying/Thinking），回答细节与工具不计入。 */
function countThinkingSteps(steps, threshold = SIMILARITY_THRESHOLD) {
  const out = [];
  for (const raw of Array.isArray(steps) ? steps : []) {
    if (!raw || typeof raw !== 'object') continue;
    const type = String(raw.type || '').toLowerCase();
    if (!(type.includes('think') || type.includes('clarif') || type === 'reasoning')) continue;
    const text = String(raw.title || raw.text || raw.summary || raw.description || '').trim();
    if (!text) continue;
    if (out.some((prev) => isSimilarText(prev, text, threshold))) continue;
    out.push(text);
  }
  return out.length;
}

/** 过滤规划器输出里的重复确认/澄清行；展开的阶段文本不计入步骤。 */
function filterPlanningOutput(state, output) {
  const base = state || createPlanState({ confirmed_facts: [] });
  const lines = String(output == null ? '' : output).split(/\r?\n/);
  const kept = [];
  let cur = base;
  let dropped = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      kept.push(line);
      continue;
    }
    const res = acceptThinking(cur, trimmed);
    cur = res.state;
    if (res.suppressed) {
      dropped += 1;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), state: cur, suppressed: dropped };
}

/**
 * 注入系统/用户提示词的阶段化规划指令。展开阶段文本（Think/Plan 的明细、
 * 回答细节）只帮助模型自己推进，不计入思考步骤数。
 */
function buildPlanStateDirective(state) {
  const s = state || createPlanState({ confirmed_facts: [] });
  const facts = Array.isArray(s.confirmed_facts) ? s.confirmed_facts : [];
  const stage = normalizeStage(s.current_stage) || (facts.length > 0 ? STAGES.THINKING : STAGES.CLARIFYING);
  const lines = [
    '# 阶段化规划 (PlanState)',
    `当前阶段: ${stage}（阶段顺序 CLARIFYING -> THINKING/PLAN -> ANSWERING；Clarify -> Think/Plan -> Answer）`,
    facts.length > 0
      ? `已确认事实: ${facts.map((f) => `- ${String(f).slice(0, 160)}`).join(' ')}`
      : '已确认事实: （暂无）',
    '规则:',
    '1. 用户意图已明确（confirmed_facts 非空）后，禁止再次进入 CLARIFYING、禁止留在澄清阶段，禁止重复输出「确认用户意图」类思考；直接进入 THINKING 或 ANSWERING。',
    '2. 同一结论只规划一次；不要用线性重复 CoT 复述已确认事实，禁止连续输出语义相同（相似度 > 0.85）的思考行；同类问题最多 Clarifying 一次。',
    '3. 规划步骤用阶段链或 DAG 表达依赖：每步标注 [CLARIFYING]/[THINKING]/[ANSWERING]，并写明 depends_on（如 "2. [THINKING] 检查 A ← depends_on: 1"）；可并行步骤使用 parallel_group；澄清完成后直接推进到 THINKING/ANSWERING，不再回头澄清。',
    '4. 阶段切换只发生一次且不回退；Answer 阶段不再重复计划；展开的回答细节与执行明细不计入思考步骤数，同一轮思考只算一个逻辑步骤。',
  ];
  return lines.join('\n');
}

module.exports = {
  STAGES,
  STAGE_ORDER,
  STAGE_RANK,
  SIMILARITY_THRESHOLD,
  CONFIRM_ONLY_MAX_CHARS,
  normalizeStage,
  normalizeText,
  textSimilarity,
  isSimilarText,
  isClarificationOnly,
  inferConfirmedFacts,
  createPlanState,
  clonePlanState,
  hasConfirmedFacts,
  addConfirmedFact,
  advanceAfterClarify,
  canEnterStage,
  transitionStage,
  shouldSuppressThinking,
  acceptThinking,
  filterPlanningOutput,
  classifyStage,
  parsePlanLines,
  buildPlanDag,
  setPlanSteps,
  ingestExecutionPlan,
  completePlanStep,
  readyPlanSteps,
  countThinkingSteps,
  buildPlanStateDirective,
};
