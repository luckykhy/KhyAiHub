'use strict';

function createExecutePlan(getContext) {
  let ctx;
  return async (plan) => {
    if (!ctx) ctx = getContext();
    
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const ai = require('../../ai');
      const notice = (content, role = 'notice') =>
        ctx.query.setMessages((m) => [...m, { role, content, timestamp: Date.now() }]);
      ctx.setPlanPhase('executing');

      // Seed the persistent task panel (above the input box) from the approved plan
      // so progress is visible Claude-Code-style, not just as scrolling notices.
      // executePlanSteps gets a stub renderer here (no stdout/_taskStore writes), so
      // we drive taskPanelState directly from the step callbacks. TaskListPanel merges
      // it and the nowTick heartbeat repaints. Gated by KHY_PLAN_TASK_PANEL (default on).
      const planPanelOn = process.env.KHY_PLAN_TASK_PANEL !== '0';
      const panelState = require('../../../../../core/runtime/node/backend/src/services/taskPanelState');
      const idxByStepId = new Map();
      if (planPanelOn) {
        try {
          const activeSteps = (plan.steps || []).filter((s) => s.status !== 'skipped');
          panelState.setTasks(
            activeSteps.map((s) => ({ description: s.description, status: 'pending' }))
          );
          activeSteps.forEach((s, i) => idxByStepId.set(s.id, i));
        } catch {
          /* best effort — panel is auxiliary */
        }
      }

      try {
        const results = await planModeService.executePlanSteps(plan, {
          ai,
          renderer: ctx.makeStubRenderer(),
          onStepStart: ({ step, index, total }) => {
            if (planPanelOn) {
              try {
                panelState.updateTask(index, 'in_progress');
              } catch {
                /* ignore */
              }
            }
            notice(`▶ 第 ${step.id} 步（${index + 1}/${total}）：${step.description}`);
          },
          onStepResult: ({ step, result }) => {
            const ok = step.status === 'completed';
            if (planPanelOn) {
              try {
                const idx = idxByStepId.has(step.id) ? idxByStepId.get(step.id) : -1;
                if (idx >= 0) {
                  panelState.updateTask(idx, ok ? 'completed' : 'error');
                }
              } catch {
                /* ignore */
              }
            }
            notice(
              ok
                ? `✓ 第 ${step.id} 步完成`
                : `✗ 第 ${step.id} 步失败：${(result && result.error) || ''}`,
              ok ? 'notice' : 'error'
            );
            if (result && result.reply) {
              notice(result.reply, 'assistant');
            }
          },
        });
        const okCount = results.filter((r) => r.step && r.step.status === 'completed').length;
        notice(`计划执行完成：${okCount}/${results.length} 步成功`);
        // [IMPL-DOC-001 §12.7] 步骤锚点的**只读面**：把「已保存哪些步骤完成态」报给用户。
        // S1 观察者 ⇒ 只报事实，不提供还原入口、也不自动还原。投影真源只有
        // planModeService.formatAnchorSummary() 一处（TUI 与 REPL 共用，避免两套漂移）。
        try {
          const anchorLine = planModeService.formatAnchorSummary();
          if (anchorLine) {
            notice(anchorLine);
          }
        } catch {
          /* best effort —— 摘要不得影响计划收尾 */
        }
      } catch (err) {
        notice('计划执行异常：' + (err.message || err), 'error');
      } finally {
        // Let the final ✓/✗ checklist linger briefly, then clear; nowTick drops the panel.
        if (planPanelOn) {
          setTimeout(() => {
            try {
              panelState.clearTasks();
            } catch {
              /* ignore */
            }
          }, 1500);
        }
        ctx.setPlanPhase(null);
        ctx.setCurrentPlan(null);
        ctx.setPlanGenText('');
        try {
          planModeService.reset();
        } catch {
          /* ignore */
        }
        ctx.restorePermissionDefault();
      }
    
  };
}

function createStartPlan(getContext) {
  let ctx;
  return async (request) => {
    if (!ctx) ctx = getContext();
    
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const ai = require('../../ai');
      ctx.query.setMessages((m) => [...m, { role: 'user', content: request, timestamp: Date.now() }]);
      ctx.setPlanGenText('');
      ctx.setCurrentPlan(null);
      ctx.setPlanPhase('generating');
      // 计划模式只读提醒：AI 只能读取/分析，不能修改文件或执行命令
      ctx.query.setMessages((m) => [
        ...m,
        {
          role: 'system',
          content: '⚠ 计划模式已开启（只读）：AI 只能读取/分析，不能修改文件或执行命令。计划审批后才会执行写操作。',
          timestamp: Date.now(),
        },
      ]);
      try {
        const res = await planModeService.enterPlanMode(request, ai, {
          onChunk: (chunk) => {
            if (chunk && chunk.type === 'text') {
              ctx.setPlanGenText((t) => t + (chunk.text || ''));
            }
          },
        });
        if (
          !res ||
          res.errorType ||
          !res.plan ||
          !Array.isArray(res.plan.steps) ||
          res.plan.steps.length === 0
        ) {
          ctx.setPlanPhase(null);
          ctx.setPlanGenText('');
          ctx.query.setMessages((m) => [
            ...m,
            {
              role: 'error',
              content:
                '计划生成失败：' +
                ((res && res.rawResponse) || '无有效计划，请重试或更具体地描述需求'),
              timestamp: Date.now(),
            },
          ]);
          return;
        }
        ctx.setCurrentPlan(res.plan);
        ctx.setPlanPhase('reviewing');
      } catch (err) {
        ctx.setPlanPhase(null);
        ctx.setPlanGenText('');
        ctx.query.setMessages((m) => [
          ...m,
          {
            role: 'error',
            content: '计划生成异常：' + (err.message || err),
            timestamp: Date.now(),
          },
        ]);
      }
    
  };
}

function createHandlePlanCommand(getContext) {
  let ctx;
  return (text) => {
    if (!ctx) ctx = getContext();
    
      const planModeService = require('../../../../../core/runtime/node/backend/src/services/planModeService');
      const trimmed = String(text || '').trim();
      const lower = trimmed.toLowerCase();
      const notice = (content) =>
        ctx.query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);

      if (!trimmed || ['y', 'yes', 'ok', '确认', '执行', '继续'].includes(lower)) {
        if (ctx.currentPlan) {
          ctx.executePlan(ctx.currentPlan);
        }
        return;
      }
      if (['n', 'no', '取消', 'abort', 'stop'].includes(lower)) {
        try {
          planModeService.reset();
        } catch {
          /* ignore */
        }
        ctx.setPlanPhase(null);
        ctx.setCurrentPlan(null);
        ctx.setPlanGenText('');
        ctx.restorePermissionDefault();
        notice('已取消计划');
        return;
      }
      if (lower === '?' || lower === 'help' || lower === 'h') {
        notice('示例：skip 2 · edit 1 新的步骤描述 · add after 2 新步骤 · n 取消');
        return;
      }

      if (!ctx.currentPlan) {
        return;
      }
      const plan = { ...ctx.currentPlan, steps: ctx.currentPlan.steps.map((s) => ({ ...s })) };
      const commands = trimmed
        .split(/[;,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const applied = [];
      const invalid = [];
      for (const cmd of commands) {
        const skipMatch = cmd.match(/^(?:skip|跳过)\s+(\d+)$/i);
        const editMatch = cmd.match(/^(?:edit|修改)\s+(\d+)\s+(.+)$/i);
        const addMatch =
          cmd.match(/^(?:add|添加)\s+(?:after\s+)?(\d+)\s+(.+)$/i) ||
          cmd.match(/^在\s*(\d+)\s*后(?:添加)?\s+(.+)$/i);
        if (skipMatch) {
          const idx = ctx.parseInt(skipMatch[1], 10) - 1;
          if (idx >= 0 && idx < plan.steps.length) {
            plan.steps[idx].status = 'skipped';
            applied.push(`跳过 ${skipMatch[1]}`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        if (editMatch) {
          const idx = ctx.parseInt(editMatch[1], 10) - 1;
          if (idx >= 0 && idx < plan.steps.length) {
            plan.steps[idx].description = editMatch[2].trim();
            applied.push(`修改 ${editMatch[1]}`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        if (addMatch) {
          const afterIdx = ctx.parseInt(addMatch[1], 10);
          if (!Number.isNaN(afterIdx) && afterIdx >= 0 && afterIdx <= plan.steps.length) {
            plan.steps.splice(afterIdx, 0, {
              id: afterIdx + 1,
              description: addMatch[2].trim(),
              status: 'pending',
              blocks: [],
              blockedBy: [],
            });
            plan.steps.forEach((s, i) => {
              s.id = i + 1;
            });
            applied.push(`在 ${addMatch[1]} 后新增`);
          } else {
            invalid.push(cmd);
          }
          continue;
        }
        invalid.push(cmd);
      }
      ctx.setCurrentPlan(plan);
      if (applied.length) {
        notice('已更新计划：' + applied.join('、'));
      }
      if (invalid.length) {
        notice(
          '未识别：' +
            invalid.join(' ; ') +
            '（Enter 确认 / skip N / edit N 描述 / add after N 描述 / n）'
        );
      }
    
  };
}

module.exports = {
    createExecutePlan,
    createStartPlan,
    createHandlePlanCommand,
};
