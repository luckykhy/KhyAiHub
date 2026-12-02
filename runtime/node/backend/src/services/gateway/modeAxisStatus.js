'use strict';

/**
 * modeAxisStatus — 模式轴三条状态行的格式化与受护发射（自 aiGatewayGenerateMethod 抽出，
 * 给其对象 span 减负——该文件的 check-file-ratchet 顶着最大块）。
 *
 * emitStatus 是 generate() 作用域的闭包（尊重 abort 与 onChunk 去重），本模块不持有它：
 * 由调用方传入，try/catch 在本模块内完成，调用点缩成一行（handleChatStreamHttp 的
 * resumeFieldsOf 先例：函数体是 check-file-ratchet 盯着的最大块，往里加行就是 HARD FAIL）。
 * 三条文案逐字节保持抽出前原样。
 *
 * 「显式表态」判定也住这里：观测状态行只在用户/运维**明确表过态**时发（GATEWAY_ROUTING_MODE
 * 已设 / KHY_ROUTE_DEMAND 显式给值 / options.routeMode 传入三者之一）——没表态的人不该为
 * 一个他没启用的功能每轮多一行噪声。钉死档与软失败两条不受此门：它们是 §5.6 的点名义务。
 */

const { routeModeOf } = require('./routeModeOf');

function _emit(emitStatus, text) {
  try {
    emitStatus(text);
  } catch {
    /* 状态行失败不影响路由 */
  }
}

// §5.6 软失败：路由器自己坏了 → 落 fallbackMode（中间档）并点名，绝不静默、绝不落最便宜档。
function emitSoftFail(emitStatus, softFail) {
  if (!softFail) {
    return;
  }
  _emit(emitStatus, `路由降级: ${softFail}｜本档仅按中间档定带，不静默改道`);
}

// 档名拼错/不认识：路由照旧按默认档走，但必须点名。「绝不静默」≠「不认识就落中间档」——
// 那会把一次拼写错误变成一次静默降档。
function emitUnrecognized(emitStatus, mode) {
  if (!mode || !mode.unrecognized) {
    return;
  }
  const avail = Object.keys((mode._card && mode._card.modes) || {}).join('/');
  _emit(
    emitStatus,
    `路由档名未识别: "${mode.requested}"｜不降档，按默认档 ${mode.used} 跑（可用档名: ${avail || '卡不可读'}）`
  );
}

// 判据 A1 的观测状态行文本。S1 阶段它是用户唯一能看见的出口——观测档的意义恰恰是
// 让人在「不改道」阶段看见它本来会选谁。
function observeText(mode, vRanked) {
  const w = vRanked.winner;
  const bandNote = `${mode.floor}–${mode.ceiling}`;
  const costNote =
    vRanked.cost && vRanked.cost.participated
      ? `成本项 λ=${vRanked.cost.lambda}`
      : `成本项未参与(价表可用 ${
          (vRanked.cost && vRanked.cost.coverage && vRanked.cost.coverage.usable) ?? 0
        }/${(vRanked.cost && vRanked.cost.coverage && vRanked.cost.coverage.total) ?? 0})`;
  return `路由(按档名 ${mode.label} 定带 ${bandNote}，本阶段只观测未改道): ${w.adapter}/${w.model} (${w.tier})｜${costNote}`;
}

function emitObserve(emitStatus, mode, vRanked) {
  if (!mode || !vRanked || !vRanked.winner) {
    return;
  }
  _emit(emitStatus, observeText(mode, vRanked));
}

// 三者之一即算显式表态。KHY_ROUTE_DEMAND 显式给值含显式关（运维关闸也表过态，
// 此时的观测行描述的是 auto 全域带，同样是事实）。
function explicitlyExpressed(env = process.env, options = {}) {
  try {
    const e = env || process.env;
    if (String(e.GATEWAY_ROUTING_MODE || '').trim()) {
      return true;
    }
    const rd = e.KHY_ROUTE_DEMAND;
    if (rd !== undefined && rd !== null && String(rd).trim() !== '') {
      return true;
    }
    return Boolean(routeModeOf(options && options.routeMode));
  } catch {
    return false;
  }
}

module.exports = {
  emitSoftFail,
  emitUnrecognized,
  emitObserve,
  observeText,
  explicitlyExpressed,
};
