'use strict';

/**
 * autoTierRouter — auto 档「按请求强弱分层」的现场定档纯决策（[DESIGN-ARCH-185] auto 档
 * 的请求级落点）。输入 routeDemand.decide 的产物，输出一个具体档名；零 IO、确定性、绝不抛。
 *
 * 为什么映射是纯 demand.tier 驱动而不是再打一次分：decide 已经把四道 pass（admission
 * 硬约束 / demand 线性打分 / risk 只上抬 / band 收束）收束成一个 0..1 标量和一个 tier，
 * 这里任何重算都会造出「两套判断」，replay 样本无法归因。irreversible / verifyFailed 的
 * 档内升档不在这里重复——交给既有 per-mode escalateOn×rank 的 applyEscalation。
 *
 * **T0 的真实来源**（写事实，不写想象）：decide 的 minHits 抬档止于 T1（high_risk/debug）
 * 与 T2（repo_arch/implement、minTier），从不产生 T0（routeDemand.js 的 pass C）；
 * T0 只来自 demand ≥ 0.72（demand_tier_bands 的 T0 区间）或 hard 短路 admitTier=ceiling
 * （taskScale xlarge/huge、irreversible、ctxRatio ≥ ctxRatioPromote）。故 T0 → 极致
 * （floor==ceiling==T0、thinking=max、成本不设限）是**有意收紧**的产品决策：请求真的
 * 很重时不再藏在性能档的上界里。相对 v1 的 T0→性能是姿态变化，由 route-replay 的
 * 档位占比读数验证后可回调（改本映射或改卡阈值）。
 *
 * 回退契约：任何前置不满足 → null，调用方保持 auto 全域带（绝不 fail a request）。
 */

// tier 方向与 modelTier._TIER_ORDER / routeDemand 一致：T0 最强最重 … T3 最轻。
const _TIER_IDX = { T0: 0, T1: 1, T2: 2, T3: 3 };

// demand.tier → 档名。经济档 band 是 T2–T1：T3 比其 floor 更弱，落进经济即被「只上抬
// 不下调」（与 routeDemand pass A 的 trivial 短路同向）；T1 落性能（band T1–T0）。
const _TIER_TO_MODE = { T0: 'extreme', T1: 'perf', T2: 'economy', T3: 'economy' };

function _num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function _threshold(card, key, dflt) {
  const t = card && card.thresholds ? card.thresholds[key] : null;
  const v = t && typeof t === 'object' ? t.value : t;
  return _num(v, dflt);
}

// 总闸 KHY_ROUTE_DEMAND（flagRegistry {mode:'default-on', parent:'KHY_ROUTING_MODES'}，
// 此前全仓零消费方的幽灵旗标——本模块是第一个消费方；父闸关则子关由 resolver 集中施加）。
// flagRegistry 优先，不可用时本地 CANON 兜底（autoModelSelect.isEnabled 先例）。绝不抛。
function _demandGateOn(env) {
  try {
    return require('../flagRegistry').isFlagEnabled('KHY_ROUTE_DEMAND', env || process.env);
  } catch {
    /* fall through to local CANON */
  }
  try {
    const raw = (env || process.env).KHY_ROUTE_DEMAND;
    if (raw === undefined || raw === null || String(raw).trim() === '') return true;
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
  } catch {
    return true;
  }
}

/**
 * 现场定档。绝不抛；任何前置不满足返回 null（调用方保持 auto 全域带）。
 *
 * 前置刻意**不看** demand.admitted：admitTier 只在 hard/trivial 短路时置值，minTier
 * 分支（会话深度/上下文量）恒 null 但 tier 仍被 _raise 抬过——按 admitted 判会把那一支
 * 漏掉。有效性判据只有 demand 本身与 demand.tier。
 *
 * @param {object} [p] {autoModeCard, demand, options, env}
 * @returns {{tierKey:string, reasons:string[]}|null}
 */
function pickTier({ autoModeCard, demand, options, env } = {}) {
  try {
    if (!_demandGateOn(env)) return null;
    if (!demand || typeof demand !== 'object') return null;
    if (!Number.isFinite(demand.demand)) return null;
    const tier = String(demand.tier || '').trim().toUpperCase();
    if (!Object.prototype.hasOwnProperty.call(_TIER_IDX, tier)) return null;

    let modeKey = _TIER_TO_MODE[tier];
    const reasons = [`demand=${demand.demand}→${tier}→${modeKey}`];

    // 地板上抬（经济→性能）：会话变深 / 上下文变重就不许留在最便宜档（E1 context_rules，
    // 与 routeDemand pass A 同源）。阈值全读卡；取值读 demand.features——那是 decide
    // 实际消费过的有效值（调用方显式值 > routeContextSignals 推导），避免两处各算一套。
    // estCtxTokens 的非调用方值**不做来源承诺**：它可能是首轮主诉估算（routeDemand.js:354-355
    // 注释原文），也可能是 messages 历史推导（routeContextSignals.derive 对整个 messages
    // +system+主诉估算）——多轮请求下标「首轮」就是误标。标注只承诺「未经调用方确认」；
    // 调用方显式给值才算执行状态、不带标注，replay 由此区分两类来源。
    if (modeKey === 'economy') {
      const f = demand.features && typeof demand.features === 'object' ? demand.features : {};
      const deepTurns = _threshold(autoModeCard, 'deepConversationTurns', 4);
      const heavyTokens = _threshold(autoModeCard, 'heavyContextTokens', 2000);
      const ctxPromote = _threshold(autoModeCard, 'ctxRatioPromote', 0.7);
      const turnIndex = _num(f.turnIndex, 0);
      const estCtxTokens = _num(f.estCtxTokens, 0);
      const ctxRatio = _num(f.ctxRatio, 0);
      const callerCtxTokens = options && Number.isFinite(Number(options.estCtxTokens));
      if (turnIndex >= deepTurns) {
        reasons.push(`会话深度 turnIndex=${turnIndex}≥${deepTurns}→地板上抬`);
        modeKey = 'perf';
      }
      if (estCtxTokens >= heavyTokens) {
        reasons.push(
          `上下文 tokens estCtxTokens=${estCtxTokens}≥${heavyTokens}` +
            `${callerCtxTokens ? '' : '(估算值，未经调用方确认)'}→地板上抬`
        );
        modeKey = 'perf';
      }
      if (ctxRatio >= ctxPromote) {
        reasons.push(
          `上下文占用 ctxRatio=${(ctxRatio * 100).toFixed(0)}%≥${(ctxPromote * 100).toFixed(0)}%→地板上抬`
        );
        modeKey = 'perf';
      }
    }
    return { tierKey: modeKey, reasons };
  } catch {
    return null;
  }
}

module.exports = { pickTier };
