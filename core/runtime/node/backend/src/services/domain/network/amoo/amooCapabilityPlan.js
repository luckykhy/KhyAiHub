'use strict';

/**
 * amooCapabilityPlan.js — pure leaf: delegation decision for one capability request.
 *
 * It answers the question "given this request (or capability id) and what we
 * know is ready right now, should khy-os delegate to Amoo, ask the user to
 * authorize/confirm first, fall back locally, hand a manual guide, or refuse?"
 *
 * The decision order mirrors the integration guide:
 *   1. explicit refusals (guide ch.9 / ch.13.10) always win;
 *   2. resolve the capability (explicit id, else deterministic catalog match);
 *   3. authorization gate — forms B/C/D must be ready before use (guide §6.8 / ch.16);
 *   4. confirmation gate — irreversible actions return CONFIRM_REQUIRED with a
 *      preview first; the caller re-enters with confirmed:true;
 *   5. delegate to Amoo, or walk the fallback chain when Amoo is unavailable
 *      (local implementation only when the caller says it is actually available;
 *      otherwise manual guide; otherwise an honest "unsupported" — never fake it).
 *
 * Contract: zero IO, deterministic, never throws.
 *
 * @module services/domain/network/amoo/amooCapabilityPlan
 */

const catalog = require('./amooCapabilityCatalog');

const DEFAULT_READY = Object.freeze({ builtin: true, A: true, B: false, C: false, D: false });

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function capSummary(cap) {
  return {
    capability: cap.capability,
    name: cap.name,
    layer: cap.layer,
    accessForm: cap.accessForm,
    description: cap.description,
    risk: cap.risk,
    requiresConfirm: cap.requiresConfirm === true,
    constraints: Array.isArray(cap.constraints) ? cap.constraints.slice() : [],
    fallback: cap.fallback ? { ...cap.fallback } : { mode: 'none', note: '' },
  };
}

function authorizeHint(cap) {
  if (cap.accessForm === 'B') {
    return `首次使用「${cap.name}」需在手机上完成一次账号授权（按 Amoo 提示登录或同意授权范围），授权后长期可用。`;
  }
  if (cap.accessForm === 'C') {
    return `需在手机上已安装并登录对应应用；Amoo 负责把它拉起，后续操作在应用内完成。`;
  }
  if (cap.accessForm === 'D') {
    return `该能力需要绑定你自己的密钥或账号，请按 Amoo 提示填写。`;
  }
  return '';
}

function buildPreview(cap, request) {
  const task = request || cap.description;
  return `将使用 Amoo 的「${cap.name}」能力执行：${task}`;
}

function buildInstruction(cap, request) {
  const task = request || `请使用「${cap.name}」能力（${cap.description}）`;
  const lines = [
    `请用 Amoo 的「${cap.name}」能力处理下面的请求：${task}`,
    `能力说明：${cap.description}`,
  ];
  const constraints = Array.isArray(cap.constraints) ? cap.constraints.filter(Boolean) : [];
  if (constraints.length > 0) {
    lines.push(`注意：${constraints.join('；')}。`);
  }
  if (cap.requiresConfirm === true) {
    lines.push('这是需要我确认的操作：涉及付款、下单、发送、删除或批量修改前，请先把关键参数和将要发生的事说清楚，等我确认后再继续。');
  } else {
    lines.push('如果过程中涉及付款、下单、发送、删除或批量修改，请先向我确认。');
  }
  return lines.join('\n');
}

function fallbackChain(cap) {
  const chain = ['amoo'];
  const mode = cap.fallback && cap.fallback.mode;
  if (mode === 'local' || mode === 'manual') chain.push(mode);
  chain.push('unsupported');
  return chain;
}

/**
 * @param {object} input
 * @param {string} [input.request] free-text user request
 * @param {string} [input.capabilityId] explicit dotted capability id
 * @param {object} [input.ready] which access forms are ready ({builtin,A,B,C,D})
 * @param {boolean} [input.amooAvailable=true] whether the Amoo path is currently usable
 * @param {boolean} [input.localAvailable=false] whether a local provider actually backs the fallback
 * @param {boolean} [input.manualAvailable=true] whether manual guidance can be shown
 * @param {boolean} [input.confirmed=false] user already confirmed the side-effecting action
 * @returns {object} decision record (never throws)
 */
function planDelegation(input = {}) {
  const req = isPlainObject(input) ? input : {};
  const request = asText(req.request);
  const capabilityId = asText(req.capabilityId);
  const confirmed = req.confirmed === true;
  const amooAvailable = req.amooAvailable !== false;
  const localAvailable = req.localAvailable === true;
  const manualAvailable = req.manualAvailable !== false;
  const ready = isPlainObject(req.ready) ? { ...DEFAULT_READY, ...req.ready } : DEFAULT_READY;

  const refusal = catalog.findRefusal(request);
  if (refusal) {
    return {
      decision: 'refuse',
      code: 'REFUSED',
      request,
      refusal: {
        id: refusal.id,
        title: refusal.title,
        matchedTrigger: refusal.matchedTrigger,
      },
      message: refusal.reason,
    };
  }

  let cap = null;
  if (capabilityId) {
    cap = catalog.getCapability(capabilityId);
    if (!cap) {
      return {
        decision: 'unsupported',
        code: 'CAPABILITY_NOT_FOUND',
        request,
        message: `未知能力标识：${capabilityId}`,
      };
    }
  } else {
    if (!request) {
      return {
        decision: 'none',
        code: 'EMPTY_REQUEST',
        request,
        message: '需要请求文本或能力标识。',
      };
    }
    const hit = catalog.matchBest(request);
    if (!hit) {
      return {
        decision: 'unsupported',
        code: 'CAPABILITY_NOT_FOUND',
        request,
        message: `没有匹配到 Amoo 能力：「${request}」`,
      };
    }
    cap = hit;
  }

  const base = { capability: capSummary(cap), request };

  if (cap.accessForm !== 'builtin' && ready[cap.accessForm] !== true) {
    return {
      ...base,
      decision: 'authorize',
      code: 'AUTHORIZATION_REQUIRED',
      requiredForm: cap.accessForm,
      authorizeHint: authorizeHint(cap),
      message: authorizeHint(cap),
    };
  }

  const preview = buildPreview(cap, request);
  if (cap.requiresConfirm === true && !confirmed) {
    return {
      ...base,
      decision: 'confirm',
      code: 'CONFIRM_REQUIRED',
      preview,
      message: `「${cap.name}」可能产生不可逆副作用，确认后才会执行：${preview}`,
    };
  }

  if (amooAvailable) {
    return {
      ...base,
      decision: 'delegate',
      via: 'amoo',
      preview,
      instruction: buildInstruction(cap, request),
      fallbackChain: fallbackChain(cap),
      message: `委托 Amoo 执行「${cap.name}」。`,
    };
  }

  const fallback = cap.fallback || { mode: 'none', note: '' };
  if (fallback.mode === 'local' && localAvailable) {
    return {
      ...base,
      decision: 'local',
      via: 'local',
      fallbackNote: fallback.note || '',
      message: `Amoo 当前不可用，改走本地实现：${fallback.note || '本地等价工具'}`,
    };
  }
  if (fallback.mode === 'manual' && manualAvailable) {
    return {
      ...base,
      decision: 'manual',
      via: 'manual',
      guide: fallback.note || `请用户手动处理「${cap.name}」`,
      message: `Amoo 当前不可用；这一步需要你本人操作：${fallback.note || '在原应用中完成'}`,
    };
  }
  return {
    ...base,
    decision: 'unsupported',
    via: 'none',
    message: `Amoo 当前不可用，且本地没有可信实现：当前无法完成「${cap.name}」，不会用模拟方案顶替。`,
  };
}

/**
 * Render a plan as user-facing text (CLI / tool result).
 * @param {object} plan
 * @returns {string}
 */
function renderPlanText(plan) {
  const p = isPlainObject(plan) ? plan : {};
  const lines = [];
  const cap = isPlainObject(p.capability) ? p.capability : null;
  if (cap) {
    const flags = [cap.risk, cap.requiresConfirm ? '需确认' : '无需确认'];
    lines.push(`能力：${cap.name}（${cap.capability} · ${cap.layer} · ${flags.join(' · ')}）`);
    lines.push(`说明：${cap.description}`);
    if (cap.constraints.length > 0) lines.push(`限制：${cap.constraints.join('；')}`);
  }
  const label = {
    delegate: '委托 Amoo',
    local: '本地执行',
    manual: '人工指引',
    confirm: '待确认',
    authorize: '待授权',
    refuse: '拒绝',
    unsupported: '不支持',
    none: '无匹配',
  }[p.decision] || p.decision || '未知';
  lines.push(`决策：${label}${p.code ? `（${p.code}）` : ''}`);
  if (p.message) lines.push(p.message);
  if (p.preview) lines.push(`预览：${p.preview}`);
  if (p.instruction) {
    lines.push('── 发给 Amoo 的指令 ──');
    lines.push(p.instruction);
  }
  if (p.guide) lines.push(`指引：${p.guide}`);
  return lines.join('\n');
}

module.exports = {
  DEFAULT_READY,
  capSummary,
  authorizeHint,
  buildPreview,
  buildInstruction,
  fallbackChain,
  planDelegation,
  renderPlanText,
};
