/**
 * calibration.js — 视觉阈值标定的纯叶子（T-V12）。
 *
 * 阈值（3 / 2.0 / 0.85）此前是无标定魔数（DESIGN-MATH-010 G-2/G-3）。本模块只做
 * 数学：给定带标签样本（score=连续分量，label=1 期望变化 / 0 不应变化），扫阈值
 * 输出 ROC/PR 读数与推荐阈值。样本采集与落盘由 core/scripts/visual-calibrate.js 负责，
 * 样本不足（<200）时调用方不得回填——这是 PROCESS-008「毕业看样本量」的同一条纪律。
 *
 * 零 IO、确定性、绝不抛。
 */

'use strict';

const MIN_SAMPLES = 200;

/**
 * @param {Array<{score: number, label: 0|1}>} samples
 * @returns {{ok: false, reason: string}|{ok: true, threshold: number, auc: number,
 *           tpr: number, fpr: number, precision: number, recall: number, count: number}}
 */
function calibrate(samples) {
  const list = (Array.isArray(samples) ? samples : [])
    .filter((s) => s && Number.isFinite(Number(s.score)) && (Number(s.label) === 0 || Number(s.label) === 1))
    .map((s) => ({ score: Number(s.score), label: Number(s.label) }));
  if (list.length < MIN_SAMPLES) {
    return { ok: false, reason: `样本不足（${list.length}/${MIN_SAMPLES}）—— 不得回填阈值` };
  }
  const pos = list.filter((s) => s.label === 1).length;
  const neg = list.length - pos;
  if (!pos || !neg) {
    return { ok: false, reason: `单类样本（pos=${pos} neg=${neg}）—— ROC/PR 无定义` };
  }

  // 候选阈值 = 全部唯一 score；以「>= t 判正」扫描。
  const cuts = [...new Set(list.map((s) => s.score))].sort((a, b) => a - b);
  let best = null;
  const points = [];
  for (const t of cuts) {
    let tp = 0;
    let fp = 0;
    for (const s of list) {
      if (s.score >= t) {
        if (s.label === 1) tp += 1;
        else fp += 1;
      }
    }
    const tpr = tp / pos;
    const fpr = fp / neg;
    const precision = tp + fp ? tp / (tp + fp) : 0;
    const recall = tpr;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    points.push({ t, tpr, fpr, precision, recall, f1 });
    if (!best || f1 > best.f1) {
      best = { t, tpr, fpr, precision, recall, f1 };
    }
  }

  // AUC（梯形积分，按 fpr 升序）。
  const sorted = points.slice().sort((a, b) => a.fpr - b.fpr || a.tpr - b.tpr);
  let auc = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    auc += ((sorted[i].fpr - sorted[i - 1].fpr) * (sorted[i].tpr + sorted[i - 1].tpr)) / 2;
  }

  return {
    ok: true,
    threshold: best.t,
    auc,
    tpr: best.tpr,
    fpr: best.fpr,
    precision: best.precision,
    recall: best.recall,
    count: list.length,
  };
}

module.exports = { MIN_SAMPLES, calibrate };
