'use strict';

/**
 * dualBrain/interjectionRouter.js — 中途插话的 4+1 向分流（纯函数，零 IO）。
 *
 * 对标 RokBot dualBrain 的 continue / redirect / pause / answer（+ NEW_TASK）：
 * 用户在运行中的插话不再被一律当作「方向修正」，先确定性分类再生成给模型的
 * 处理指示，避免把「暂停」误当「继续改」、把「回答追问」误当新指令。
 *
 * 门控：KHY_DUAL_BRAIN_ROUTER（默认开；0/false/off/no 退回旧的纯拼接格式）。
 */

const KIND_META = Object.freeze({
  continue: { label: '继续', directive: '用户确认按当前方向继续：保持原计划执行，不要改变目标，也不要重复已完成步骤。' },
  redirect: { label: '调整方向', directive: '用户调整了当前任务的方向：按用户最新指示修改方案并继续，不要沿用旧方向。' },
  pause: { label: '暂停', directive: '用户要求暂停当前工作：立即停止发起新的工具调用，仅汇报已完成进度、未完成项与暂停点，等待下一步指示。' },
  answer: { label: '回答', directive: '用户在回答你此前的追问：直接采信该回答作为条件继续执行，不要重复提问，也不要再等确认。' },
  new_task: { label: '新任务', directive: '用户切换到了新任务：先用一两句话收尾并记录当前任务状态，再开始处理用户的新请求。' },
});

const PAUSE_RE = /^(暂停|停|停下|先停|先暂停|停一下|停止|停掉|别做了|别继续|不要继续|别跑了|等一下|等等|停一停)/i;
const PAUSE_EN_RE = /^(pause|stop|halt|cancel|wait|hold on|hold)\b/i;
const NEW_TASK_RE = /^(新任务|新问题|另一个任务|另一个问题|换个任务|换个话题|先做另一个|先处理另一个|换个事|先不管这个)/i;
const NEW_TASK_EN_RE = /^(new task|another task|switch topic|different task|change topic)\b/i;
const CONTINUE_RE = /^(继续|接着|往下|继续吧|可以继续|好了继续|搞定继续|请继续|继续执行|接着做|接着干|就这样继续)/i;
const CONTINUE_EN_RE = /^(continue|go on|carry on|proceed|resume|keep going)\b/i;
const ANSWER_RE = /^(?:是|是的|对的|对|好|好的|行|可以|没问题|同意|确认|嗯|对呀|不是|不|不要|用|选|就用|按这个|就这个|就这样|用这个|选这个)(?:$|[\s,，。.!！?？~～])/i;
const ANSWER_EN_RE = /^(?:ok|okay|yes|no|yep|nope|sure|confirm|approved|use\b|go with\b|option\s*[a-z0-9])/i;
const REDIRECT_RE = /(改用|换成|改为|改成|不对|错了|不是这个|重定向|改一下|换一种|反过来|别用|不要用|不是让你)/i;

function _flagEnabled(env, key, defaultOn = true) {
  const e = env || process.env;
  const raw = String(e[key] == null ? '' : e[key]).trim().toLowerCase();
  if (raw === '') {
    return defaultOn;
  }
  return !['0', 'false', 'off', 'no'].includes(raw);
}

function isRouterEnabled(env) {
  return _flagEnabled(env, 'KHY_DUAL_BRAIN_ROUTER', true);
}

/** 短句（去掉标点后 ≤ MAX_SHORT）才可能是「回答」，长段落仍按方向修正。 */
const MAX_SHORT = 32;

/**
 * 确定性插话分类。永不抛错：未知输入按 redirect 处理。
 * @param {string} raw
 * @returns {{kind:string,label:string,directive:string,confidence:number}}
 */
function classifyInterjection(raw) {
  const text = String(raw == null ? '' : raw)
    .replace(/^[\s"'“”‘’(\[【]+/, '')
    .trim();
  if (!text) {
    return { kind: 'redirect', label: KIND_META.redirect.label, directive: KIND_META.redirect.directive, confidence: 0.2 };
  }
  const first = text.split(/[。！!？?\n]/)[0].trim() || text;
  const compact = text.replace(/[\s,，。.!！?？~～]+/g, '').trim();

  if (PAUSE_RE.test(text) || PAUSE_EN_RE.test(text)) {
    return { kind: 'pause', label: KIND_META.pause.label, directive: KIND_META.pause.directive, confidence: 0.9 };
  }
  if (NEW_TASK_RE.test(text) || NEW_TASK_EN_RE.test(text) || /(先做个?别的|另一个任务|换个任务)/.test(compact)) {
    return { kind: 'new_task', label: KIND_META.new_task.label, directive: KIND_META.new_task.directive, confidence: 0.85 };
  }
  if (CONTINUE_RE.test(text) || CONTINUE_EN_RE.test(text)) {
    return { kind: 'continue', label: KIND_META.continue.label, directive: KIND_META.continue.directive, confidence: 0.85 };
  }
  const looksShort = text.length <= MAX_SHORT;
  if (
    looksShort &&
    (ANSWER_RE.test(first) || ANSWER_EN_RE.test(first) || /(选|用).{0,12}(吧|就行|好了|吧）)$/.test(compact))
  ) {
    return { kind: 'answer', label: KIND_META.answer.label, directive: KIND_META.answer.directive, confidence: 0.7 };
  }
  const c = REDIRECT_RE.test(text) ? 0.85 : 0.6;
  return { kind: 'redirect', label: KIND_META.redirect.label, directive: KIND_META.redirect.directive, confidence: c };
}

/**
 * 把插话队列编译成给模型的注入块。保留旧块头 `[用户方向修正 — ...]`
 * 以兼容既有断言/提示词；门控关闭时退回原来的纯拼接。
 * @param {string[]} messages
 * @param {object} [opts] { env, routing }
 */
function buildSteerBlock(messages, opts = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .map((m) => String(m == null ? '' : m).trim())
    .filter(Boolean);
  if (!list.length) {
    return '';
  }
  const routing = opts.routing == null ? isRouterEnabled(opts.env) : !!opts.routing;
  if (!routing) {
    return `[用户方向修正 — 请仔细阅读并调整后续方案]\n${list.join('\n')}\n[方向修正结束]`;
  }
  const lines = ['[用户方向修正 — 请仔细阅读并调整后续方案]'];
  for (const text of list) {
    const route = classifyInterjection(text);
    lines.push(`[插话类型: ${route.kind} · ${route.label}]`);
    lines.push(`用户：${text}`);
    lines.push(`处理指示：${route.directive}`);
  }
  lines.push('[方向修正结束]');
  return lines.join('\n');
}

/** 队列批量分类（供宿主/审计/测试使用）。 */
function routeInterjections(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((m) => String(m == null ? '' : m).trim())
    .filter(Boolean)
    .map((text) => ({ text, ...classifyInterjection(text) }));
}

module.exports = {
  KIND_META,
  classifyInterjection,
  routeInterjections,
  buildSteerBlock,
  isRouterEnabled,
  _internals: { _flagEnabled, PAUSE_RE, CONTINUE_RE, NEW_TASK_RE, ANSWER_RE, REDIRECT_RE },
};
