/**
 * 回答点评的状态与提交（AIChat 侧）。
 *
 * 状态放这里而不是塞进 AIChat.vue：那个文件已经在 6.6k 行、且有过「装不下就拆
 * 子组件」的裁决先例（见 RouteModeSelect.vue 模块头）。点评是三条按钮 + 一个
 * 弹窗 + 一个抽屉，逻辑独立，适合整块抽出来。
 *
 * 乐观更新：点赞立刻亮，失败回滚到点之前的判断，并把服务端的话交给调用方提示。
 * 消息 id 是幂等键 —— 同一轮改判（赞→踩→取消）走的是同一条 upsert，不会刷出口碑。
 */
import { reactive, ref } from 'vue';
import {
  submitMessageFeedback,
  listMessageFeedback,
  getFeedbackStats,
  resetLearnedPreferences,
} from '@/api/messageFeedback';

const PROMPT_EXCERPT_MAX = 500;
const REPLY_EXCERPT_MAX = 800;

function clip(text, max) {
  const value = String(text == null ? '' : text);
  return value.length > max ? value.slice(0, max) : value;
}

export function useMessageFeedback() {
  // messageId -> { rating, reasons, comment }
  const byMessage = ref({});
  const busy = ref({});
  const stats = ref(null);
  const statsLoading = ref(false);
  const statsError = ref('');

  function feedbackFor(messageId) {
    return byMessage.value[messageId] || null;
  }

  function _set(messageId, entry) {
    const next = { ...byMessage.value };
    if (entry) next[messageId] = entry;
    else delete next[messageId];
    byMessage.value = next;
  }

  function _setBusy(messageId, value) {
    const next = { ...busy.value };
    if (value) next[messageId] = true;
    else delete next[messageId];
    busy.value = next;
  }

  function isBusy(messageId) {
    return busy.value[messageId] === true;
  }

  /** 回显：把某对话里已点评过的消息灌进内存。失败静默 —— 回显不该挡聊天。 */
  async function loadForConversation(conversationId) {
    if (!conversationId) {
      byMessage.value = {};
      return;
    }
    try {
      const rows = await listMessageFeedback(conversationId);
      const next = {};
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row && row.messageId) {
          next[row.messageId] = {
            rating: row.rating,
            reasons: Array.isArray(row.reasons) ? row.reasons : [],
            comment: row.comment || '',
          };
        }
      }
      byMessage.value = next;
    } catch {
      /* 回显失败不改变当前判断，也不打扰用户 */
    }
  }

  /**
   * 提交一次判断。
   *
   * @param {object} msg assistant 消息对象（取 id / model / elapsedMs）
   * @param {object} context 上下文
   * @param {number|string} [context.conversationId]
   * @param {string} [context.adapter]
   * @param {string} [context.routeMode]
   * @param {string} [context.prompt] 触发这轮的提问原文
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async function submit(msg, rating, context = {}, extra = {}) {
    if (!msg || !msg.id) return { ok: false, error: '消息 id 缺失' };
    const messageId = msg.id;
    const before = feedbackFor(messageId);
    const nextRating = rating === 'none' ? null : rating;

    _setBusy(messageId, true);
    _set(
      messageId,
      nextRating
        ? {
            rating: nextRating,
            reasons: nextRating === 'down' ? extra.reasons || [] : [],
            comment: nextRating === 'down' ? extra.comment || '' : '',
          }
        : null
    );

    try {
      await submitMessageFeedback({
        messageId,
        rating: rating === 'none' ? 'none' : nextRating,
        conversationId: context.conversationId ?? undefined,
        model: msg.model || undefined,
        adapter: context.adapter || undefined,
        routeMode: context.routeMode || undefined,
        reasons: nextRating === 'down' ? extra.reasons || [] : [],
        comment: nextRating === 'down' ? extra.comment || '' : '',
        promptExcerpt: context.prompt ? clip(context.prompt, PROMPT_EXCERPT_MAX) : undefined,
        replyExcerpt: msg.content ? clip(msg.content, REPLY_EXCERPT_MAX) : undefined,
        latencyMs: Number.isFinite(Number(msg.elapsedMs)) ? Number(msg.elapsedMs) : undefined,
      });
      return { ok: true };
    } catch (err) {
      _set(messageId, before);
      return { ok: false, error: err?.message || '提交点评失败' };
    } finally {
      _setBusy(messageId, false);
    }
  }

  async function loadStats() {
    statsLoading.value = true;
    statsError.value = '';
    try {
      stats.value = await getFeedbackStats();
      return stats.value;
    } catch (err) {
      statsError.value = err?.message || '加载反馈统计失败';
      return null;
    } finally {
      statsLoading.value = false;
    }
  }

  async function resetLearned() {
    await resetLearnedPreferences();
    await loadStats();
  }

  return {
    byMessage,
    stats,
    statsLoading,
    statsError,
    feedbackFor,
    isBusy,
    loadForConversation,
    submit,
    loadStats,
    resetLearned,
  };
}
