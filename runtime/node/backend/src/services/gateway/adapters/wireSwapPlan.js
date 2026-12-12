'use strict';

/**
 * wireSwapPlan — 纯叶子:上游 400 点名「内容形状不对」时，换一条线格式重试的决策。
 *
 * 背景(2026-12-08 实录):卡片声明为 OpenAI 线、端点实际只吃 Anthropic 线(或反之)时，
 * 上游回 `400 Invalid input / messages.N.content`，请求内容本身没坏，坏的是线格式。
 * 此前该 400 直接抛给用户；relayApiAdapter 已有的两条 400 自愈(剥 tools / 剥可选参数)
 * 覆盖不到这种情形。本叶子只回答「该不该换线、换成哪条」，不做 IO。
 *
 * 判据(保守，宁放过不误伤):
 *   - 报文必须**同时**出现内容形状信号(shape signal)与错误类信号(400/invalid/unsupported)；
 *   - 只允许结构可互转的组合:openai↔anthropic、openai↔responses、anthropic↔responses;
 *     不碰 gemini(消息结构与前三条差异过大，换线也救不回)；
 *   - 一次请求只换一次(由调用方记录 attemptedWires 保证，本叶子只判可用性)。
 *
 * 契约:零 IO、确定性、绝不抛；门控 KHY_WIRE_SWAP 默认开，关掉返回 null(调用方不换线)。
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

const ENV_NAME = 'KHY_WIRE_SWAP';

const WIRES = Object.freeze({
  OPENAI: 'openai',
  ANTHROPIC: 'anthropic',
  RESPONSES: 'responses',
});

/** 允许的换线对(对称)。gemini 不在表内。 */
const SWAPPABLE_PAIRS = Object.freeze([
  [WIRES.OPENAI, WIRES.ANTHROPIC],
  [WIRES.OPENAI, WIRES.RESPONSES],
  [WIRES.ANTHROPIC, WIRES.RESPONSES],
]);

/** 上游「内容形状不对」的措辞信号(小写子串)。 */
const SHAPE_SIGNALS = Object.freeze([
  'messages.', // 参数定位形如 messages.152.content
  'invalid input',
  'unrecognized chat message',
  'content must be',
  'content is not',
  'is not a valid',
  'not a valid content',
  'invalid content',
  'bad request: content',
  'content type',
  'blocks',
  'message content',
]);

/** 错误类信号(与形状信号同时出现才触发，避免把普通业务 400 当换线理由)。 */
const ERROR_SIGNALS = Object.freeze([
  'invalid',
  'unsupported',
  'unexpected',
  'unrecognized',
  'bad request',
  '400',
]);

function isEnabled(env = process.env) {
  try {
    return require('../../flagRegistry').isFlagEnabled(ENV_NAME, env || process.env);
  } catch {
    /* fall through to local */
  }
  try {
    const raw = (env || process.env)[ENV_NAME];
    if (raw == null || raw === '') {
      return true;
    }
    return !_FALSY.has(String(raw).trim().toLowerCase());
  } catch {
    return true;
  }
}

function _normalizeWire(raw) {
  const w = String(raw || '')
    .trim()
    .toLowerCase();
  if (w === 'openai_chat' || w === 'chat' || w === 'openai') {
    return WIRES.OPENAI;
  }
  if (w === 'anthropic' || w === 'messages') {
    return WIRES.ANTHROPIC;
  }
  if (w === 'responses' || w === 'openai_responses' || w === 'openai-responses') {
    return WIRES.RESPONSES;
  }
  return '';
}

function _pairAllowed(from, to) {
  if (!from || !to || from === to) {
    return false;
  }
  return SWAPPABLE_PAIRS.some(
    ([a, b]) => (a === from && b === to) || (a === to && b === from)
  );
}

/**
 * @param {object} input
 * @param {string} input.errorText   上游错误报文(错误消息或原始体片段)
 * @param {string} input.currentWire 本次请求实际用的线(openai|anthropic|responses|gemini)
 * @param {string[]} [input.attempted] 本次请求已尝试过的线(防循环)
 * @param {string[]} [input.allowed]   允许换到的线(缺省=另外两条可互转的线)
 * @param {object} [input.env]
 * @returns {{wire:string, reason:string}|null}
 */
function planWireSwap(input = {}) {
  try {
    if (!isEnabled(input.env)) {
      return null;
    }
    const text = String(input.errorText == null ? '' : input.errorText).toLowerCase();
    if (!text) {
      return null;
    }
    const shapeHit = SHAPE_SIGNALS.some((sig) => text.includes(sig));
    if (!shapeHit) {
      return null;
    }
    const errorHit = ERROR_SIGNALS.some((sig) => text.includes(sig));
    if (!errorHit) {
      return null;
    }
    const current = _normalizeWire(input.currentWire);
    if (!current) {
      return null;
    }
    const attempted = new Set(
      (Array.isArray(input.attempted) ? input.attempted : []).map(_normalizeWire).filter(Boolean)
    );
    attempted.add(current);
    const allowed = Array.isArray(input.allowed) && input.allowed.length > 0
      ? input.allowed.map(_normalizeWire).filter(Boolean)
      : [WIRES.OPENAI, WIRES.ANTHROPIC, WIRES.RESPONSES];
    for (const target of allowed) {
      if (attempted.has(target)) {
        continue;
      }
      if (!_pairAllowed(current, target)) {
        continue;
      }
      return {
        wire: target,
        reason: `上游 400 点名内容形状与当前 ${current} 线不匹配，换 ${target} 线重试一次`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

module.exports = {
  ENV_NAME,
  WIRES,
  SWAPPABLE_PAIRS,
  SHAPE_SIGNALS,
  ERROR_SIGNALS,
  isEnabled,
  planWireSwap,
};
