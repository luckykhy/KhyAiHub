'use strict';

/**
 * requestModelIdentity — 纯叶子：区分「本轮请求要用的模型」与「网关上一次实际应答的模型」。
 *
 * 为什么要有这个叶子（2026-12-05 桌面端实测，同族缺陷已复发）：
 *   `_getModelInfo()`（cli/ai.js）读的是 `gateway.getActiveAdapter()` —— 网关进程里
 *   **上一次实际应答**的活动适配器，进程级、跨会话。它回答「刚才实际跑了什么」是对的；
 *   一旦被当成「本轮要跑什么」，就会产生一串同族问题：
 *     - 上下文信息显示上一轮的模型（输入框选 step-3.7-flash，面板显示
 *       opencode/mimo-v2.6-flash-free，而同轮 narration 明明是 api 通道）；
 *     - 用错模型 tier 选规划模板（T3 紧凑模板按上一次的模型判定）；
 *     - 给系统提示词/引导块注入错模型的描述。
 *   同一天另一处同族：cliFailureEnvelope 的 caller 钉选提示修好了，
 *   buildChannelFailureAdvice 却漏传 pinSource —— 两处各自推导同一事实。
 *
 * 契约（纯函数、零 IO、绝不抛）：
 *   - `requestPreferredModel` 一定是**本轮**的选择（调用方/桌面选择器显式传入），优先；
 *   - `requestPreferredAdapter === 'auto'` 是「让网关自己选」的哨兵，不是通道名，
 *     绝不能当作本轮通道/模型显示；
 *   - 两者都为空时才回落到 `fallback`（活动适配器快照），保持未钉选时的旧行为。
 *
 * 使用面：`cli/aiChatCore.js` 里所有请求级决策（系统提示词、引导块、模型 tier、
 * 上下文信息）都走这里；`_getModelInfo()` 只留给「刚才实际跑的是什么」。
 *
 * @param {{
 *   requestPreferredModel?: string,
 *   requestPreferredAdapter?: string,
 *   fallback?: { model?: string, adapter?: string, provider?: string },
 * }} [input]
 * @returns {{ model: string, adapter: string, provider: string }}
 */
function resolveRequestModelInfo(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const text = (v) => String(v == null ? '' : v).trim();
  const fallback = src.fallback && typeof src.fallback === 'object' ? src.fallback : {};

  const preferredModel = text(src.requestPreferredModel);
  const preferredAdapterRaw = text(src.requestPreferredAdapter);
  const preferredAdapter =
    preferredAdapterRaw && preferredAdapterRaw.toLowerCase() !== 'auto' ? preferredAdapterRaw : '';

  return {
    model: preferredModel || text(fallback.model),
    adapter: preferredAdapter || text(fallback.adapter),
    provider: text(fallback.provider),
  };
}

module.exports = { resolveRequestModelInfo };
