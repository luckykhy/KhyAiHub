'use strict';

/**
 * outcomeReflection.js — 非侵入式结果反思提示(_buildOutcomeReflectionHint),
 * 自 toolUseLoopCore.js 逐字搬运(T-012 第二十八批,god-file 续拆)。
 *
 * Turn the single-source outcome narration into a CONTEXT REFERENCE the model
 * receives alongside the tool results, rather than forcing a fixed string into
 * the UI. The model is free to adopt it verbatim, rewrite it in its own voice,
 * or ignore it entirely — this avoids the mechanical "fixed ✓ 完成 stamp" feel
 * while still giving silent/weak models something to react to.
 *
 * This is the PRIMARY path; the ink-TUI's flushPendingOutcome (Stage D) is the
 * FALLBACK that only renders when the model stays silent even after this hint.
 * They are non-conflicting by construction: once the model narrates (it now has
 * this reference in context), the TUI's segment gate clears the pending synthetic
 * outcome, so there is never a double. 批2: failure / non-zero-exit steps now also
 * yield a recovery beat from toolOutcomeNarration by default (KHY_TOOL_OUTCOME_FAIL),
 * so the reference can nudge the model to acknowledge a failure and state its next
 * move rather than going silent; set KHY_TOOL_OUTCOME_FAIL=0 to keep failures silent.
 *
 * Returns '' (no hint) when: the voice module is unavailable, KHY_OUTCOME_HINT is
 * disabled, there are no results, or nothing concrete can be said.
 *
 * 唯一外部依赖 _toolPrefaceVoice(cli/toolPrefaceVoice,与 REPL + ink-TUI 渲染路径
 * 共享的单源旁白 Voice)随本模块自带 fail-soft require——原在 core 的同名声明经核对
 * 仅被本函数消费,故一并搬走(core 侧不再加载该模块;净加载时序不变:core require
 * 本模块时即加载)。
 */
const _tryOr = require('../../../utils/tryOr');

// Single-source narration voice (shared with the REPL + ink-TUI render paths).
// Used here ONLY to build a non-invasive "context reference" hint the model may
// adopt / rewrite / ignore — never to render fixed text (see
// _buildOutcomeReflectionHint). Fail-soft: a missing module degrades to no hint.
const _toolPrefaceVoice = _tryOr(() => require('../../../../../../../../terminal/src/cli/toolPrefaceVoice'), null);

function _buildOutcomeReflectionHint(toolResults, env = process.env) {
  if (!_toolPrefaceVoice || typeof _toolPrefaceVoice.toolOutcomeNarration !== 'function') {
    return '';
  }
  const flag = env && env.KHY_OUTCOME_HINT;
  if (flag === '0' || flag === 'false' || flag === 'off') {
    return '';
  }
  if (!Array.isArray(toolResults) || toolResults.length === 0) {
    return '';
  }
  // ── [DESIGN-ARCH-198] W5：旁白 occurrence 接线 ──────────────────────────────
  // 断桥(2026-11-01 实测):此处调 toolOutcomeNarration 时**没传** options.occurrence
  // → occurrence undefined → _voice 恒取 occ=0 → 一批并行同类工具拿到**同一句**旁白
  // (实测 3 路 webSearch → 3 句逐字相同,截图可见「外部查到 10 条… 外部查到 7 条…」
  // 重复三遍)。而 TUI 侧 (queryBridgeTimeline.computeToolOutcome) **传了** occurrence,
  // 轮换正常 —— 同一件事两处实现、两处行为。
  // 修法:按**本批次**内同类工具的出现次数传 occurrence(与 TUI 侧同口径:同工具类共享一个计数,
  // 第一次 0=首发句,之后 1/2/… 轮换续接句)。
  //
  // ── W7：逐字相同的旁白折叠为计数（兜底,不是替代 W5）───────────────────────
  // W5 治「为什么重复」(occurrence 接线),W7 治「万一又重复」。
  const _flagOn = (name) => {
    try {
      const _reg = require('../../../utils/flagRegistry');
      if (typeof _reg.isRegistryEnabled === 'function' && _reg.isRegistryEnabled(env)) {
        return _reg.isFlagEnabled(name, env);
      }
    } catch {
      /* 注册表不可用 → 本地 CANON */
    }
    const _raw = String((env && env[name]) ?? 'true').trim().toLowerCase();
    return !(_raw === '0' || _raw === 'false' || _raw === 'off' || _raw === 'no');
  };
  const _occEnabled = _flagOn('KHY_LOOP_NARRATION_OCCURRENCE');
  const _dedupEnabled = _flagOn('KHY_OUTCOME_HINT_DEDUP');
  const _occCounts = new Map();
  const _occKeyOf = (name) => {
    try {
      return _toolPrefaceVoice && typeof _toolPrefaceVoice.occurrenceKey === 'function'
        ? _toolPrefaceVoice.occurrenceKey(name)
        : String(name || '').toLowerCase();
    } catch {
      return String(name || '').toLowerCase();
    }
  };
  const lines = [];
  const seenLines = new Map(); // 逐字相同 → 出现次数
  for (const tr of toolResults) {
    if (!tr) {
      continue;
    }
    let line = '';
    try {
      const _key = _occKeyOf(tr.tool);
      const _occ = _occCounts.get(_key) || 0;
      _occCounts.set(_key, _occ + 1);
      line = _occEnabled
        ? _toolPrefaceVoice.toolOutcomeNarration(
            tr.tool,
            tr.result || {},
            tr.params || {},
            { occurrence: _occ }
          ) || ''
        : _toolPrefaceVoice.toolOutcomeNarration(tr.tool, tr.result || {}, tr.params || {}) || '';
    } catch {
      line = '';
    }
    if (line) {
      if (_dedupEnabled) {
        const _n = (seenLines.get(line) || 0) + 1;
        seenLines.set(line, _n);
        if (_n > 1) {
          continue; // 重复的那条不再单独成行（末尾如实标出合并数）
        }
      }
      lines.push(line);
    }
  }
  if (lines.length === 0) {
    return '';
  }
  let _tail = lines.join(' ');
  if (_dedupEnabled) {
    // 把被折叠的重复条数如实标出来（不静默丢弃）。
    const _extra = Array.from(seenLines.values()).reduce((acc, n) => acc + (n - 1), 0);
    if (_extra > 0) {
      _tail += `（另有 ${_extra} 条同类旁白已合并，避免重复）`;
    }
  }
  // Framed as an explicit SUGGESTION so the model treats it as reference, not a
  // line to echo. Mirrors the existing [SYSTEM: …] continuation-signal channel.
  return (
    '[SYSTEM: 以下为可选的参考旁白，你可以自然地采用、改写或忽略，用你自己的话' +
    '承接这一步的结果并点出下一步；不要逐字照搬，也不要提及本提示：' +
    _tail +
    ']'
  );
}

module.exports = { _buildOutcomeReflectionHint };
