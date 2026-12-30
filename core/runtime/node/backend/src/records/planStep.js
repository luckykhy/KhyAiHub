'use strict';

/**
 * records/planStep.js — plan_step 状态事件 writer。
 *
 * [DESIGN-ARCH-247] §5.2：一个计划步骤的状态迁移 = 一行 JSONL，按
 * (plan_id, step_id) 归并出最新态；plan.json 仍是聚合根。
 *
 * 目标：<plansDir>/<slug>/steps.jsonl
 */

const { isDualWriteEnabled, hashId, appendEntityRecord } = require('./entityLog');

const ENTITY = 'plan_step';

/**
 * 为一个计划的所有步骤追加状态事件。
 *
 * @param {object} input
 * @param {string} input.dir      该计划的目录（调用方用 plansDir/slug 拼）
 * @param {string} input.slug     计划 slug（也作 plan_id）
 * @param {Array<object>} input.steps plan.steps
 * @param {string} [input.ts]
 * @returns {number} 写入条数（gate 关时为 0）
 */
function appendPlanStepEvents(input) {
  const { dir, slug, steps, ts } = input || {};
  if (!isDualWriteEnabled() || typeof dir !== 'string' || !Array.isArray(steps)) {
    return 0;
  }
  const filePath = require('path').join(dir, 'steps.jsonl');
  let written = 0;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!step || step.id === undefined || step.id === null) {
      continue;
    }
    try {
      appendEntityRecord({
        entity: ENTITY,
        filePath,
        id: hashId('ps', `${slug}\u0000${step.id}`),
        fields: {
          plan_id: slug,
          step_id: String(step.id),
          ordinal: index + 1,
          title: step.description || step.title || '',
          status: step.status || 'pending',
          updated_at: ts || new Date().toISOString(),
          anchor_id: step.anchorId || step.anchor_id || null,
        },
        ts,
      });
      written += 1;
    } catch {
      /* 单条失败不阻断其余步骤 */
    }
  }
  return written;
}

module.exports = {
  ENTITY,
  appendPlanStepEvents,
};
