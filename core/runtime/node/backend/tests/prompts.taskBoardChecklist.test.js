'use strict';

/**
 * prompts.taskBoardChecklist.test.js — T-047 项③ 提示词补一句。
 *
 * 背景（用户实测三断之主断「数据没产生」）:TodoWriteTool.shouldDefer 默认 true,工具
 * 定义不进模型上下文;模型不调 TaskCreate/TodoWrite 则双存储恒空,面板永远无货。
 * 最小步（不改 defer 默认值）是在提示词里把「多步任务先建清单」说死。
 *
 * 放置理由（为何挂 getExecutionDisciplineSection 而非 using_your_tools 的任务工具段）:
 * 那个段按 enabledTools 门控,而 TodoWrite/TaskCreate 正是 shouldDefer 延迟工具——
 * 门控句在最需要它的场合反而最不出现。执行纪律段是常驻静态前缀,每轮在场。
 */

const prompts = require('../src/constants/prompts');

const SENTENCE =
  'When a request needs three or more steps, establish the checklist with TodoWrite or TaskCreate before starting work';

describe('任务看板清单纪律（T-047 项③）', () => {
  test('执行纪律段含「≥3 步先建清单」句', () => {
    const section = prompts.getExecutionDisciplineSection();
    expect(section).toContain(SENTENCE);
    // 段内语言一致（英文,与其他条目同款）。
    expect(section).toContain('keep it current as steps complete');
  });

  test('装配探针:新句在最终系统提示词里（静态前缀,CACHE BOUNDARY 之前）', async () => {
    const { getSystemPrompt, assembleSystemPrompt, clearSectionCache } = prompts;
    clearSectionCache();
    const sections = await getSystemPrompt({});
    const assembled = assembleSystemPrompt(sections);
    expect(assembled).toContain(SENTENCE);
    const at = assembled.indexOf(SENTENCE);
    const boundary = assembled.indexOf(prompts.SYSTEM_PROMPT_DYNAMIC_BOUNDARY);
    if (boundary >= 0) {
      expect(at).toBeLessThan(boundary);
    }
    // 只出现一次:同一屏幕里重复同一纪律是噪音。
    expect(assembled.split(SENTENCE).length - 1).toBe(1);
  });
});
