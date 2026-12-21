'use strict';

/**
 * draftStash — Ctrl+S 暂存/恢复输入草稿的纯判定（Claude Code 同款手势）。
 *
 * 有文本：把当前 {text, offset} 存进 stash，输入框清空。
 * 空输入且有 stash：恢复文本与光标，清掉 stash。
 * 其余：不改输入，给出诚实提示。
 *
 * 零 IO、确定性、绝不抛；调用方负责 setText/clear 与 hint 展示。
 */
function applyDraftStash({ value, offset, stash } = {}) {
  const text = value == null ? '' : String(value);
  const at = Number.isFinite(Number(offset)) ? Number(offset) : text.length;
  if (text.length > 0) {
    return {
      value: '',
      offset: 0,
      stash: { text, offset: at },
      hint: '已暂存草稿（Ctrl+S 恢复）',
    };
  }
  if (stash && typeof stash.text === 'string') {
    const restoreAt = Number.isFinite(Number(stash.offset)) ? Number(stash.offset) : stash.text.length;
    return {
      value: stash.text,
      offset: restoreAt,
      stash: null,
      hint: '已恢复草稿',
    };
  }
  return {
    value: text,
    offset: at,
    stash: stash || null,
    hint: '没有可暂存或恢复的草稿',
  };
}

module.exports = { applyDraftStash };
