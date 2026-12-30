'use strict';

/**
 * unfulfilledIntent.js — Unfulfilled-intent tail detection (fake-completion guard),
 * 自 toolUseLoopCore.js 逐字搬运(T-012 第二十八批,god-file 续拆)。
 *
 * Detects a reply whose ENDING is a first-person promise to act ("让我访问
 * 这些页面…" / "Let me fetch those pages…") while the turn issued zero tool
 * calls. Such a promise is not a finished answer no matter how long the text
 * is — without this guard the >=400-char concludeNow short-circuit finalized
 * the promise as the answer and the user got nothing (fake completion).
 * Only the tail (last ~2 sentences, after stripping trailing bare-URL/list
 * lines) is examined, so mid-text narrative like「让我们看…」inside a genuine
 * final answer is never flagged. Pure + fail-soft: never throws.
 *
 * _UNFULFILLED_INTENT_NUDGE_MAX(有界再驱动次数)留在 toolUseLoopCore.js:它只被
 * 循环体消费,不被本判定函数读取。
 */

// Lead-in: first-person immediate commitment.「让我们」is excluded — that is
// inclusive narration ("let us look at…"), not a personal action promise.
const _INTENT_LEAD_RE =
  /(让我(?!们)|我来|我将|我会|我先|我这就|接下来我|下面我|现在我|我打算|\blet me\b|\bi'?ll\b|\bi will\b|\bi'?m going to\b|\bi am going to\b|\bnext,? i\b|\bnow i\b)/i;
// Action-verb continuation that implies a tool call (fetch/visit/check/…).
const _INTENT_VERB_RE =
  /(访问|获取|查询|查看|查找|搜索|检索|抓取|读取|打开|尝试|调用|执行|运行|检查|核实|\bfetch\b|\bvisit\b|\bcheck\b|\bsearch\b|\bbrowse\b|\bretrieve\b|\blook ?up\b|\bopen\b|\bread\b|\baccess\b|\bquery\b|\bverify\b|\btry\b)/i;

function endsWithUnfulfilledIntent(text) {
  try {
    if (typeof text !== 'string') {
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }
    // Strip trailing bare-URL / link-list lines so a promise sentence followed
    // by pasted links ("让我访问这些页面…\n1. https://…") still counts as the tail.
    const lines = trimmed.split('\n');
    while (
      lines.length &&
      /^\s*(?:[-*•]\s*|\d+[.)、:：]\s*)?(?:\[[^\]]*\]\()?https?:\/\/\S+\)?\s*$/i.test(
        lines[lines.length - 1].trim()
      )
    ) {
      lines.pop();
    }
    const body = lines.join('\n').trim();
    if (!body) {
      return false;
    }
    // Examine only the last two sentences within the final 240 chars.
    const tail = body.slice(-240);
    const sentences = tail
      .split(/[。！？!?\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!sentences.length) {
      return false;
    }
    return sentences.slice(-2).some((s) => {
      const m = _INTENT_LEAD_RE.exec(s);
      if (!m) {
        return false;
      }
      // The action verb must follow the lead-in closely (same sentence, near).
      const rest = s.slice(m.index + m[0].length, m.index + m[0].length + 40);
      return _INTENT_VERB_RE.test(rest);
    });
  } catch {
    return false; // fail-soft: detection must never break the loop
  }
}

module.exports = { endsWithUnfulfilledIntent };
