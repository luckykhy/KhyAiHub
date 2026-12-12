import request from '@/api/request';
import { unwrap } from '@/api/unwrap';

const BASE = '/api/ai';

// 原因码 → 文案。真源是后端 services/feedbackEvolution.REASON_CODES：
// 后端只认那里登记过的码，这里多写一个会落成永远推导不出规则的孤儿标签，
// 少写一个则用户点不到那条原因。改一边必须同步另一边。
export const FEEDBACK_REASONS = Object.freeze([
  { code: 'off_topic', label: '答非所问' },
  { code: 'wrong_fact', label: '事实或结论有误' },
  { code: 'too_verbose', label: '太啰嗦' },
  { code: 'broken_code', label: '代码跑不通' },
  { code: 'refused', label: '该答却拒答' },
  { code: 'too_slow', label: '等太久' },
  { code: 'other', label: '其他' },
]);

/** 写入 / 改判 / 撤销。rating 传 'none' 表示取消。 */
export async function submitMessageFeedback(payload) {
  return unwrap(await request.post(`${BASE}/messages/feedback`, payload));
}

/** 某对话里我点评过的消息（回显）。 */
export async function listMessageFeedback(conversationId) {
  return unwrap(
    await request.get(`${BASE}/messages/feedback`, {
      params: conversationId ? { conversationId } : {},
      silent: true,
    })
  );
}

/** 我的口碑统计 + 当前生效的回答偏好。 */
export async function getFeedbackStats() {
  return unwrap(await request.get(`${BASE}/feedback/stats`, { silent: true }));
}

/** 清空已学到的偏好，从此刻重新计数。 */
export async function resetLearnedPreferences() {
  return unwrap(await request.post(`${BASE}/feedback/learned/reset`));
}

/** 全平台按模型口碑 + 最近负反馈样本（管理员）。 */
export async function getAdminFeedbackStats() {
  return unwrap(await request.get(`${BASE}/feedback/admin/stats`, { silent: true }));
}
