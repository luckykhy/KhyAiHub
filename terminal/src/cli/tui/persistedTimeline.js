'use strict';

/**
 * persistedTimeline — 把持久化会话里的「过程」证据投影回 TUI 的 live timeline。
 *
 * 背景（2026-12-06 用户实测）：`khy resume` 只回放答复文本，工具调用 / 思考链
 * 全部消失 —— 恢复出的会话像「只看得到结论，看不到怎么做的」。
 *
 * 两路来源，按保真度排序，输出同一形状：
 *   1. `_timeline` + `_toolCalls`（TUI 回合产物，`queryBridgeTimeline.buildTurnArtifacts`）：
 *      保住**真实交错顺序**、每拍状态与耗时。首选。
 *   2. content blocks（老会话 / 外部写入的 transcript 只剩这一路）：
 *      assistant 的 `text` / `thinking` / `tool_use`，配对下一条 user 的 `tool_result`。
 *      顺序按模型侧块序，状态由 `is_error` 给出 —— 仍然是真事实，只是没有耗时。
 *
 * 输出 = live `msg.timeline` 形状：{type:'text'|'thinking'|'tool', ...}。
 * `transcriptLines._timelineLines` 与 `Transcript` 的 `ProcessGroup` 直接消费它，
 * 所以恢复后的工具卡 / 过程组 / 思考折叠与实时回合走**同一条渲染路径**
 * （[DESIGN-ARCH-102] P8「一条路径胜过两条」）。
 *
 * 纯叶子：不读 env、不写盘、绝不抛；任何异常 → null / []，调用方回落旧行为。
 */

// 单条工具结果上屏（展开可见）的正文上限。持久化只存摘要，结果正文来自 content
// blocks；给一个诚实上限，避免恢复一个长会话时把全部工具输出搬进内存。
const RESULT_TEXT_CAP = 4000;

/**
 * Adapt a PERSISTED turn timeline (msg._timeline, the light projection written
 * by queryBridgeTimeline.buildTurnArtifacts) into the live-timeline shape that
 * ProcessGroup.groupTimeline understands. Pure & fail-soft: any unexpected
 * shape → null → the caller keeps the legacy render path byte-identical.
 *
 * Persisted entries: {type:'text',text} | {type:'thinking',text,durationMs?} |
 * {type:'tools',tools:[{name,paramsSummary,status}]}. groupTimeline only
 * recognises per-tool {type:'tool',tool} entries, so each persisted group is
 * EXPANDED back into consecutive tool entries; each light descriptor becomes a
 * render-ready pseudo tool (paramsSummary → input string; status → a result
 * object so the row shows ✓/✗ instead of a forever-pending ◆). durationMs and
 * error text are joined IN ORDER from msg._toolCalls with a name guard — real
 * recorded values only; missing stays missing (the header omits the tag).
 */
function adaptPersistedTimeline(tl, toolCalls) {
  if (!Array.isArray(tl) || tl.length === 0) {
    return null;
  }
  try {
    const calls = Array.isArray(toolCalls) ? toolCalls : [];
    let callIdx = 0;
    const out = [];
    for (const e of tl) {
      if (!e || typeof e !== 'object') {
        continue;
      }
      if (e.type === 'text' || e.type === 'thinking') {
        out.push(e);
        continue;
      }
      if (e.type === 'tools' && Array.isArray(e.tools)) {
        for (const light of e.tools) {
          if (!light || typeof light !== 'object') {
            continue;
          }
          const cand = calls[callIdx];
          callIdx += 1;
          // Name guard: never attribute a duration/error to the wrong tool.
          const call =
            cand && (!light.name || !cand.name || cand.name === light.name) ? cand : null;
          const tool = { name: light.name || (call && call.name) || 'tool' };
          const params = light.paramsSummary || (call && call.paramsSummary) || '';
          if (params) {
            tool.input = String(params);
          }
          const status = light.status || (call && call.status) || '';
          if (status === 'error') {
            tool.result = { isError: true };
            if (call && call.error) {
              tool.result.error = String(call.error);
            }
          } else if (status) {
            tool.result = { success: true };
          }
          if (call && Number(call.durationMs) > 0) {
            tool.durationMs = Number(call.durationMs);
          }
          out.push({ type: 'tool', tool });
        }
        continue;
      }
      // Unknown entry types are skipped (forward-compatible fail-soft).
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** tool_result.content（string | blocks）→ 纯文本。失败 → ''。 */
function toolResultText(content) {
  try {
    const { contentToText } = require('../../../../core/runtime/node/backend/src/services/contentBlockUtils');
    return contentToText(content);
  } catch {
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map((b) => (b && typeof b.text === 'string' ? b.text : ''))
        .filter(Boolean)
        .join('\n');
    }
    return '';
  }
}

function _capResultText(text) {
  const s = String(text == null ? '' : text);
  return s.length > RESULT_TEXT_CAP ? s.slice(0, RESULT_TEXT_CAP) + '\n…（已截断）' : s;
}

/**
 * 全 transcript 扫一遍 tool_result：`tool_use_id → {isError, text}`。
 * 先建索引再投影，是因为 tool_result 永远在下一条 user 消息里；逐条消息到达时
 * 结果还没出现。
 */
function collectToolResults(messages) {
  const map = new Map();
  if (!Array.isArray(messages)) {
    return map;
  }
  for (const m of messages) {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) {
      continue;
    }
    for (const b of m.content) {
      if (!b || b.type !== 'tool_result' || !b.tool_use_id) {
        continue;
      }
      map.set(String(b.tool_use_id), {
        isError: b.is_error === true,
        text: _capResultText(toolResultText(b.content)),
      });
    }
  }
  return map;
}

/**
 * 用户可见文本只取 text blocks。thinking 进过程行，tool_use/tool_result 不进气泡
 * （结果属于它对应的工具卡，混进用户文本会让「谁说的」失真）。
 */
function extractDisplayText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts = [];
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string' && b.text) {
      parts.push(b.text);
    }
  }
  return parts.join('\n\n');
}

function _resultObject(result) {
  if (!result) {
    return null;
  }
  if (result.isError) {
    const out = { isError: true };
    if (result.text) {
      out.error = result.text;
    }
    return out;
  }
  const out = { success: true };
  if (result.text) {
    out.output = result.text;
  }
  return out;
}

/**
 * 老会话回退：从 content blocks 直接重建过程时间线。
 * 真实块序就是过程顺序（thinking → text → tool_use …），工具结果按 tool_use_id 配。
 */
function timelineFromContentBlocks(blocks, resultsById) {
  if (!Array.isArray(blocks)) {
    return null;
  }
  const out = [];
  let textBuf = '';
  const flushText = () => {
    if (textBuf) {
      out.push({ type: 'text', text: textBuf });
      textBuf = '';
    }
  };
  for (const b of blocks) {
    if (!b || typeof b !== 'object') {
      continue;
    }
    if (b.type === 'text') {
      if (typeof b.text === 'string' && b.text) {
        textBuf += (textBuf ? '\n\n' : '') + b.text;
      }
      continue;
    }
    if (b.type === 'thinking') {
      const t =
        typeof b.thinking === 'string' ? b.thinking : typeof b.text === 'string' ? b.text : '';
      if (t) {
        flushText();
        out.push({ type: 'thinking', text: t });
      }
      continue;
    }
    if (b.type === 'tool_use') {
      flushText();
      const tool = { name: String(b.name || 'tool') };
      if (b.input !== undefined) {
        tool.input = b.input;
      }
      const r = b.id && resultsById ? resultsById.get(String(b.id)) : null;
      const result = _resultObject(r);
      if (result) {
        tool.result = result;
      }
      out.push({ type: 'tool', tool });
    }
    // redacted_thinking / image 等块不产生过程行（不是可读事实）。
  }
  flushText();
  return out.length > 0 ? out : null;
}

/**
 * `_timeline` 投影只有摘要、没有结果正文；若同一消息的 content 还带着 tool_use
 * blocks，就按**顺序 + 名字**把 tool_result 正文补回对应工具卡（只用于展开阅读，
 * 不改状态）。顺序错位/名字不符 → 放弃该条，绝不把结果安到别的工具头上。
 */
function attachResultsToTimeline(timeline, contentBlocks, resultsById) {
  if (!Array.isArray(timeline) || !Array.isArray(contentBlocks) || !resultsById) {
    return timeline;
  }
  const uses = contentBlocks.filter((b) => b && b.type === 'tool_use');
  if (uses.length === 0) {
    return timeline;
  }
  let useIdx = 0;
  for (const e of timeline) {
    if (!e || e.type !== 'tool' || !e.tool) {
      continue;
    }
    if (useIdx >= uses.length) {
      break;
    }
    const cand = uses[useIdx];
    useIdx += 1;
    if (cand.name && e.tool.name && String(cand.name) !== String(e.tool.name)) {
      continue;
    }
    const r = cand.id ? resultsById.get(String(cand.id)) : null;
    if (!r) {
      continue;
    }
    const base = e.tool.result && typeof e.tool.result === 'object' ? e.tool.result : {};
    e.tool.result = Object.assign({}, base, _resultObject(r) || {});
  }
  return timeline;
}

/**
 * 单条 assistant 消息 → live timeline。`_timeline` 优先（真实顺序/耗时），
 * 缺失时从 content blocks 重建。返回 null 表示「这条消息没有可还原的过程」。
 */
function buildRestoredTimeline(msg, resultsById) {
  if (!msg || typeof msg !== 'object') {
    return null;
  }
  const adapted = adaptPersistedTimeline(msg._timeline, msg._toolCalls);
  if (adapted) {
    return attachResultsToTimeline(adapted, msg.content, resultsById);
  }
  return timelineFromContentBlocks(msg.content, resultsById);
}

// ── 可见文本清洗（从 useQueryBridge 迁入，行为逐字节不变）─────────────────────
//
// Project restored ai._messages into visible <Static> transcript items for a
// `khy resume` relaunch. Two classes of text must never reach the visible
// replay, both verified on a real session (43ce1f83, 2026-11-30):
//
//  1. Internal control directives that were concatenated INTO a user/assistant
//     message and persisted — e.g. the change-watch verdict
//     `[SYSTEM: 我注意到 khy 被改动了…]` landed inside the user's own prompt
//     string. `stripInternalControlText` is the documented SSOT for exactly
//     this ("meant for the model, never the user") but was only ever wired to
//     the tool ✗ line, so the replay showed it verbatim (系统提示词泄露).
//  2. Raw tool-call markup left in an assistant message when the loop's
//     circuit-breaker forced a tools-free closing turn: the reply is persisted
//     as-is (toolUseLoopCore pushes aiResult.reply verbatim) and the next
//     turn's embedded call is dropped by design, so the session keeps a
//     well-formed but never-executed call as plain text (调用过程丢失).
//     `_stripToolCalls` is the display SSOT for that shape; the line-oriented
//     `stripInlineToolCallNoise` misses it because the opener is inline with
//     prose, not alone on its line.
//
// Both strippers are gated and fail-soft; an unavailable/throw path leaves the
// text untouched rather than dropping content.
function cleanRestoredText(text) {
  let out = String(text == null ? '' : text);
  try {
    const { stripInternalControlText } = require('../repl/displayFormatters');
    out = stripInternalControlText(out, { preserveNewlines: true });
  } catch {
    /* display SSOT unavailable → keep the text, never silently drop */
  }
  try {
    const { _stripToolCalls } = require('../../../../core/runtime/node/backend/src/services/tool/toolUseLoopHelpers');
    out = _stripToolCalls(out);
  } catch {
    /* display SSOT unavailable → keep the text, never silently drop */
  }
  return out.trim() ? out : '';
}

function _turnStatsItem(m, ts) {
  try {
    if (!m._turnStats || typeof m._turnStats !== 'object') {
      return null;
    }
    const { buildTurnStatsLine } = require('../turnStats');
    const line = buildTurnStatsLine({
      elapsedMs: m._turnStats.elapsedMs,
      tokens: m._turnStats.tokens,
      toolCount: m._turnStats.toolCount,
    });
    return line ? { role: 'turn-stats', content: line, timestamp: ts, restored: true } : null;
  } catch {
    return null;
  }
}

/**
 * Project restored ai._messages into the visible TUI transcript items.
 *
 * 不再只保留纯文本：assistant 的过程（思考 / 工具调用 / 工具结果 / 回合统计）也
 * 一起还原 —— 只要有一路证据（`_timeline` 或 content blocks）就画过程行。
 * 模型上下文早已在 _messages 里；这里只负责「让用户也看得见」。
 *
 * @param {Array} messages - ai.getConversation() 的快照
 * @param {number} [now] - 注入时钟（测试确定性）
 * @returns {Array<{role:string,content:string,timestamp:number,restored:boolean,timeline?:Array}>}
 */
function buildResumedTranscript(messages, now) {
  const ts = typeof now === 'number' ? now : Date.now();
  if (!Array.isArray(messages)) {
    return [];
  }
  const resultsById = collectToolResults(messages);
  const out = [];
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) {
      continue;
    }
    const cleaned = cleanRestoredText(extractDisplayText(m.content));
    if (m.role === 'user') {
      // tool_result 载体的 user 消息只有结构化块 → 没有可读文本 → 不进气泡。
      if (!cleaned.trim()) {
        continue;
      }
      out.push({ role: 'user', content: cleaned, timestamp: ts, restored: true });
      continue;
    }
    const timeline = buildRestoredTimeline(m, resultsById);
    const hasTimeline = !!(timeline && timeline.length > 0);
    // 纯过程消息（工具结果、思考）也必须活下来 —— 这正是「过程也需要」的本体。
    if (!cleaned.trim() && !hasTimeline) {
      continue;
    }
    const item = { role: 'assistant', content: cleaned, timestamp: ts, restored: true };
    if (hasTimeline) {
      item.timeline = timeline;
    }
    out.push(item);
    const stats = _turnStatsItem(m, ts);
    if (stats) {
      out.push(stats);
    }
  }
  return out;
}

module.exports = {
  adaptPersistedTimeline,
  collectToolResults,
  extractDisplayText,
  timelineFromContentBlocks,
  attachResultsToTimeline,
  buildRestoredTimeline,
  cleanRestoredText,
  buildResumedTranscript,
  RESULT_TEXT_CAP,
};
