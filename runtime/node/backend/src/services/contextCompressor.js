'use strict';

/**
 * contextCompressor.js — Unified context compression with smart split-point.
 *
 * Replaces the naive tail-greedy cutoff in buildSlidingWindow with a
 * Qwen-inspired 4-phase split-point algorithm, base64 stripping, and
 * conversation bridge synthesis.
 *
 * Key features:
 *   1. findCompressSplitPoint — 4-phase fallback for clean message splits
 *   2. slimForCompression — base64 image stripping + oversized result truncation
 *      (T-041: error results get an extended budget, see ERROR_TOOL_RESULT_CHARS)
 *   3. buildConversationBridge — role alternation repair after split
 *   4. compress — unified entry point orchestrating all steps
 *      (T-039: tries the zero-model-call microcompact tier first —
 *       services/contextMicrocompact.js, gate KHY_CONTEXT_MICROCOMPACT)
 *      (T-043: resume-critical force — a session resumed at/over the trigger
 *       line compresses on the first call instead of deferring, gate
 *       KHY_COMPACT_RESUME_CRITICAL_FORCE)
 *
 * Constants:
 *   COMPRESSION_TOKEN_THRESHOLD = 0.70 (trigger at 70% usage — the degenerate
 *                                      path when no window info / gate off)
 *   COMPRESSION_PRESERVE_RATIO  = 0.30 (keep last 30%)
 *   MIN_COMPRESSION_FRACTION    = 0.05 (at least 5% must be compressed)
 *   TOOL_ROUND_RETAIN_COUNT     = 2    (keep last 2 tool call rounds intact)
 *   IMAGE_DATA_ESTIMATE_CHARS   = 6400 (flat estimate per stripped image)
 *   MAX_TOOL_RESULT_CHARS       = 5000 (truncate tool results beyond this)
 *   COMPACT_OUTPUT_RESERVE_CAP  = 21000 (T-040 output reserve cap)
 *   COMPACT_BUFFER_TOKENS_DEFAULT = 13000 (T-040 trigger-line buffer)
 *   ERROR_TOOL_RESULT_CHARS     = 20000 (T-041 error-result truncation budget)
 */

// ── Constants ───────────────────────────────────────────────────────────

// 退化路径的压缩触发比例线（占上下文窗口）。
// 单一真源：contextRouter.TOOL_LOOP_COMPACT_RATIO（两者语义相同 —— 都是「拿不到
// 预算/有效窗口时的退化比例线」）。此前本文件自定 0.7、contextRouter.js:61 自定
// 0.7，两处各自漂移；现在只从 contextRouter 取值，改一处即改两处。
// 依赖方向安全：contextRouter 仅依赖 contextWasm（零 require 环）。
const { TOOL_LOOP_COMPACT_RATIO } = require('./contextRouter');
const COMPRESSION_TOKEN_THRESHOLD = TOOL_LOOP_COMPACT_RATIO;
const COMPRESSION_PRESERVE_RATIO = 0.3;
const MIN_COMPRESSION_FRACTION = 0.05;
const TOOL_ROUND_RETAIN_COUNT = 2;
const IMAGE_DATA_ESTIMATE_CHARS = 6400;
const MAX_TOOL_RESULT_CHARS = 5000;
// Below this many messages there is no foldable history worth summarizing.
// Named (was a bare `messages.length <= 4`) so the skip notice can state the
// real bound instead of a hardcoded "5" that could drift away from the branch.
const MIN_COMPRESSIBLE_MESSAGES = 5;
// Shortest AI summary worth keeping; below this the reply carries no information
// a manual extract wouldn't (weak models often answer with a single clause).
const MIN_AI_SUMMARY_CHARS = 20;
// Incremental update needs strictly more than this many foldable messages to be
// worth a model round-trip (was a bare `compressCount <= 2`).
const MIN_INCREMENTAL_FOLD_COUNT = 2;
// Char budget for each half of the incremental-update prompt (existing summary
// and newly-added turns). Was a bare `.slice(0, 12000)` repeated twice.
const INCREMENTAL_PROMPT_CHARS = 12000;

// ── T-040: effective window 数学（对标 zai-org/ZCode compact/policy.ts）────
// 触发线不再只有 70% 比例：窗口 − 输出预留 − 缓冲。「输出预留」把压缩后模型
// 仍要作答的空间显式定价（cap 21K，与 ZCode 同值），缓冲是触发线的安全垫。
// 二者均可经 env 覆盖（KHY_COMPACT_OUTPUT_RESERVE / KHY_COMPACT_BUFFER_TOKENS）；
// 70% 比例保留为无窗口信息时的退化路径，语义不变。
const COMPACT_OUTPUT_RESERVE_CAP = 21000;
const COMPACT_BUFFER_TOKENS_DEFAULT = 13000;
// T-041: 错误结果的截断额度。普通结果仍是 MAX_TOOL_RESULT_CHARS。
const ERROR_TOOL_RESULT_CHARS = MAX_TOOL_RESULT_CHARS * 4;

// A5: 反抖动常量
const COMPRESSION_COOLDOWN_MS = 30000; // 两次压缩最小间隔 30s
const LOW_EFFICIENCY_THRESHOLD = 0.1; // 压缩效率低于 10% 视为低效
const MAX_CONSECUTIVE_LOW_EFF = 2; // 连续低效 N 次后跳过

// A5: 反抖动状态
let _lastCompressionTs = 0;
let _consecutiveLowEff = 0;
// A5: session 恢复标记
let _sessionJustResumed = false;

// ── Transparency layer: audit trail + user-visible notices ──────────────
//
// compress() / _incrementalUpdate() together hold a dozen early-return and
// catch paths. Before this layer, most of them returned `noOp` with nothing
// written anywhere and nothing shown to anyone — from the outside, "上下文压缩
// 被跳过" and "上下文压缩成功" looked identical, which is how a session can sit
// at 99% context with auto-compact silently doing nothing.
//
// Two independent channels, both fail-soft, both one-switch disableable:
//   notice → compactionUiPort (CLI self-registers formatters.print*), falling
//            back to the injected logger when no renderer is present.
//   audit  → services/auditLog JSONL, for after-the-fact forensics.
//
// Audit tool naming, so `getModuleStats({module:'context-compress'})` stays
// meaningful instead of counting correct behavior as errors:
//   context-compress          a real compression attempt (success = 摘要已生成)
//   context-compress-skip     deliberately did nothing   (success = true)
//   context-compress-degrade  needed to work, didn't     (success = false)
const AUDIT_TOOL = 'context-compress';
const AUDIT_TOOL_SKIP = `${AUDIT_TOOL}-skip`;
const AUDIT_TOOL_DEGRADE = `${AUDIT_TOOL}-degrade`;

/** Notice lines on/off (default on). `KHY_COMPACT_NOTICE=0` restores silence. */
function _noticeEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_NOTICE, true);
}
/** Audit rows on/off (default on). `KHY_COMPACT_AUDIT=0` stops writing them. */
function _auditEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_AUDIT, true);
}

/**
 * 压缩过程里程碑上报（progress 显示契约）。onPhase 由调用方注入（buildSlidingWindow /
 * toolUseLoopCore → onCompactionPhase → TUI 进度条 / REPL 进度行）。fail-soft：UI 回调
 * 出错绝不能打断它正在报告的压缩。stage/pct 取值面 = cli/compactionDisplay 的
 * STAGE_PCT（starting/pruning/guarding/summarizing/done），两端口径同源。
 *
 * @param {function} [onPhase] - (evt: {stage: string, pct: number}) => void
 * @param {string} stage
 * @param {number} pct
 */
function _phase(onPhase, stage, pct) {
  if (typeof onPhase !== 'function') {
    return;
  }
  try {
    onPhase({ stage, pct });
  } catch {
    /* UI callback errors must never abort the compression they report on */
  }
}

/**
 * 压缩期线索台账(clueVault 便捷出口,fail-soft):确定性抽取「丢了会出错」的线索
 * (约束/决策/锚/未决)。门控 KHY_CLUE_VAULT 关或模块不可用 → '' → 各接缝逐字节回退。
 * S1 观察者:只增不改 —— 本函数绝不改变 splitIndex 或任何既有字段。
 *
 * @param {Array} messages
 * @returns {string}
 */
function _clueVaultDigest(messages) {
  try {
    return require('./clueVault').buildDigest(messages, { env: process.env });
  } catch {
    return '';
  }
}

/**
 * 增量摘要路径的台账(clueVault 便捷出口,fail-soft):承接上一轮摘要里的结构化台账行
 * (来源保真)并并入本轮折叠对话的新线索。门控关/模块不可用 → ''。
 *
 * @param {string} priorText 上一轮摘要文本(仅其台账行被承接,派生正文不参与)
 * @param {Array} messages   本轮被折叠的消息
 * @returns {string}
 */
function _clueVaultDigestWithCarry(priorText, messages) {
  try {
    return require('./clueVault').buildDigestWithCarry(priorText, messages, { env: process.env });
  } catch {
    return '';
  }
}

/**
 * 台账行数(样本计数用:S1 毕业判据的观测面)。格式由 clueVault.renderLedger 锁定。
 * @param {string} digest
 * @returns {number}
 */
function _clueLedgerLineCount(digest) {
  return digest ? digest.split('\n').filter((l) => l.startsWith('- [')).length : 0;
}

/**
 * 把线索台账并入自动摘要块(而不是追加独立消息:压缩结果的消息**条数**被既有代理断言
 * 与下游桥接逻辑依赖,独立消息会改变条数)。压缩后模型仍直接看得到早期约束/决策的原文摘录,
 * 而非只依赖二手摘要。门控关/空 digest → '' → 摘要消息内容逐字节回退。
 *
 * @param {string} digest
 * @returns {string}
 */
function _clueLedgerSection(digest) {
  if (!digest) {
    return '';
  }
  try {
    const cv = require('./clueVault');
    const tag = cv.CLUE_LEDGER_TAG;
    return `\n\n<${tag}>\n[automated] 更早对话「丢了会出错」线索的确定性摘录，压缩后继续有效。\n${digest}\n</${tag}>`;
  } catch {
    return '';
  }
}

// ── 压缩保真：State Capsule / 归档 / 质量门 ─────────────────────────────
//
// 自动压缩是有损摘要，模型漏掉的细节会永久消失。三层确定性补救（都不新增消息
// 条数，全部并入摘要块/摘要文本）：
//   1. capsule  —— 固定槽位的状态账本（目标/最新要求/约束/决策/文件/命令/错误/
//      未决/下一步/产物），同时进摘要提示与摘要结果；跨轮解析旧账本再合并。
//   2. archive  —— 被折叠原文落盘到会话产物目录，摘要附路径，可回读。
//   3. quality  —— 摘要后校验关键块在不在，缺了由确定性内容补齐并记审计。
// 三者各有独立 env 门，默认开；关掉任一门，对应接缝逐字节回退。

/** Gate: KHY_CONTEXT_CAPSULE（默认开）。关 → 账本整体旁路。 */
function _capsuleEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_CONTEXT_CAPSULE, true);
}

/** Gate: KHY_COMPACT_ARCHIVE（默认开）。关 → 不写归档、摘要不带归档指针。 */
function _archiveEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_ARCHIVE, true);
}

/** Gate: KHY_COMPACT_QUALITY_GATE（默认开）。关 → 不做摘要后校验/补齐。 */
function _qualityGateEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_QUALITY_GATE, true);
}

/** Gate: KHY_COMPACT_NO_LOSS（默认开）。关 → 增量摘要失败时恢复旧行为（仍折叠）。 */
function _noLossEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_NO_LOSS, true);
}

/**
 * Gate: KHY_COMPACT_PIN_SPLIT（默认关）。开 → 分割点回避工作集/错误消息，
 * 但最多前移 PIN_SPLIT_MAX_ROLLBACK_RATIO。默认关是落地纪律：它会改变折叠范围，
 * 先观察再默认开。
 */
function _pinSplitEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_PIN_SPLIT, false);
}

/** pin split 的工作集来源（capsule 叶子；不可用时空集，只看错误消息）。 */
function _workingSetForPins(messages) {
  try {
    return require('./contextStateCapsule').extractWorkingSet(messages, { env: process.env });
  } catch {
    return [];
  }
}

/**
 * 账本便捷出口（fail-soft）。priorText 里的旧账本先承接，再并入本轮消息。
 * @param {string} priorText
 * @param {Array} messages
 * @param {object} [extra] 透传给叶子的 opts（如 taskSnapshot）
 * @returns {string}
 */
function _capsuleDigestWithCarry(priorText, messages, extra) {
  if (!_capsuleEnabled()) {
    return '';
  }
  try {
    return require('./contextStateCapsule').mergeCapsule(priorText, messages, {
      env: process.env,
      ...(extra && typeof extra === 'object' ? extra : {}),
    });
  } catch {
    return '';
  }
}

/** 结构化摘要模板指令（capsule 叶子；不可用时返回 ''）。 */
function _capsuleStructureInstruction() {
  try {
    return require('./contextStateCapsule').summaryStructureInstruction();
  } catch {
    return '';
  }
}

/** 把账本并入摘要块（与 clue ledger 同形，不新增消息）。 */
function _capsuleSection(capsuleText) {
  if (!capsuleText) {
    return '';
  }
  try {
    const tag = require('./contextStateCapsule').CAPSULE_TAG;
    return `\n\n<${tag}>\n${capsuleText}\n</${tag}>`;
  } catch {
    return '';
  }
}

/** 归档指针块的起始标记，用于幂等替换。 */
const ARCHIVE_FOOTER_HEAD = '[Compression archive]';

/**
 * 在摘要末尾追加归档指针（幂等）。路径是会话产物目录里的 JSONL 文本，
 * 模型可用 Read 按路径回读被折叠原文。
 * @param {string} summaryText
 * @param {string|null} archivePath
 * @returns {string}
 */
function _withArchiveFooter(summaryText, archivePath) {
  if (!archivePath) {
    return summaryText;
  }
  const base = typeof summaryText === 'string' ? summaryText : '';
  const cut = base.indexOf(`\n\n${ARCHIVE_FOOTER_HEAD}`);
  const head = cut >= 0 ? base.slice(0, cut) : base;
  return (
    `${head}\n\n${ARCHIVE_FOOTER_HEAD} ${archivePath}\n` +
    'The summary above is lossy; read this file to recover any detail it omits.'
  );
}

/**
 * 把被折叠的消息原文落盘（best-effort）。失败返回 null，绝不阻断压缩。
 * @param {object} args
 * @returns {string|null} 归档文件路径
 */
function _persistCompressionArchive({
  sessionId,
  mode,
  messages,
  splitIndex,
  summarySource,
  capsuleText,
  trigger,
}) {
  if (!_archiveEnabled() || !Array.isArray(messages) || messages.length === 0) {
    return null;
  }
  try {
    const store = require('./tool/toolOutputStore');
    const rows = [
      {
        type: 'meta',
        mode,
        at: Date.now(),
        splitIndex: splitIndex || 0,
        messageCount: messages.length,
        summarySource: summarySource || '',
        trigger: trigger || '',
      },
      ...messages.map((m) => ({ type: 'message', message: m })),
    ];
    if (capsuleText) {
      rows.push({ type: 'capsule', text: capsuleText });
    }
    const persisted = store.persistToolOutput({
      sessionId,
      toolName: 'context-archive',
      content: rows.map((r) => JSON.stringify(r)).join('\n'),
      kind: 'output',
    });
    return persisted ? persisted.filePath : null;
  } catch {
    return null;
  }
}

/**
 * 最近一条真实用户消息（非工具结果、非派生摘要、去媒体载荷）。
 * 工具结果既可能是结构化 tool_result 块，也可能是 role=user 的
 * `[Tool execution results]` 文本消息，两种都要排除。
 */
function _latestUserRequest(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user' || _isToolResult(m)) {
      continue;
    }
    const raw = typeof m.content === 'string' ? m.content : '';
    if (!raw.trim() || raw.includes('<compressed_context>')) {
      continue;
    }
    if (raw.includes('[Tool execution results]') || raw.includes('[Tool Result]')) {
      continue;
    }
    return stripBase64(raw).text.trim();
  }
  return '';
}

/**
 * 摘要后质量门：关键块缺失时用确定性内容补齐，并回报缺了哪些。
 * @param {string} summaryBody
 * @param {object} args
 * @returns {{ text: string, missing: string[] }}
 */
function _applyQualityGate(summaryBody, { capsuleText, latestRequest }) {
  if (!_qualityGateEnabled()) {
    return { text: summaryBody, missing: [] };
  }
  const missing = [];
  let text = typeof summaryBody === 'string' ? summaryBody : '';
  if (capsuleText && !text.includes('[STATE-CAPSULE v1]')) {
    text += _capsuleSection(capsuleText);
    missing.push('state_capsule');
  }
  if (latestRequest) {
    const probe = latestRequest.replace(/\s+/g, ' ').slice(0, 40);
    if (probe && !text.replace(/\s+/g, ' ').includes(probe)) {
      text += `\n\n[quality-gate] Latest user request (verbatim): ${latestRequest.slice(0, 400)}`;
      missing.push('latest_request');
    }
  }
  // 归档指针由调用方在质量门之后统一追加（_withArchiveFooter 幂等），
  // 本函数只负责摘要正文的缺项。
  return { text, missing };
}

/**
 * Show one line to the user. Returns false only when nobody could be reached.
 *
 * @param {'info'|'success'|'warn'|'error'} level
 * @param {string} text - Must carry 动作 + 目标 + 进度 (AGENTS 规则 2)
 * @param {object} [logger] - Injected logger, used when no CLI renderer exists
 * @returns {boolean}
 */
function _notice(level, text, logger) {
  if (!_noticeEnabled() || !text) {
    return false;
  }
  let shown = false;
  try {
    shown = require('./compactionUiPort').emitCompactionNotice({ level, text });
  } catch {
    shown = false;
  }
  if (!shown && logger) {
    try {
      const fn =
        level === 'error' ? logger.error : level === 'warn' ? logger.warn : logger.info;
      if (typeof fn === 'function') {
        fn.call(logger, text);
        shown = true;
      }
    } catch {
      /* a broken logger must never abort the compression it is reporting on */
    }
  }
  return shown;
}

/**
 * Append one row to the audit trail. Never throws, never blocks compression.
 *
 * @param {string} tool - One of the AUDIT_TOOL* names
 * @param {object} params - Reason + quantities (sanitized by auditLog)
 * @param {object} result - { success, error? }
 * @param {number} elapsed - ms spent before reaching this outcome
 */
function _audit(tool, params, result, elapsed) {
  if (!_auditEnabled()) {
    return;
  }
  try {
    require('./auditLog').logToolExecution({
      tool,
      params,
      result,
      permission: 'allow', // system-initiated maintenance, not a user-gated tool
      elapsed: Math.max(0, elapsed || 0),
    });
  } catch {
    /* audit is evidence, not control flow */
  }
}

/**
 * Report a deliberate skip: one notice line + one audit row.
 *
 * @param {string} reason - Stable machine-readable reason code
 * @param {string} text - 中文 one-liner with 动作 + 目标 + 进度
 * @param {object} facts - Extra quantities for the audit row
 * @param {object} [logger]
 * @param {number} [elapsed]
 * @param {'info'|'warn'} [level='info']
 */
function _reportSkip(reason, text, facts, logger, elapsed, level = 'info') {
  _notice(level, text, logger);
  _audit(AUDIT_TOOL_SKIP, { reason, ...facts }, { success: true }, elapsed);
}

/**
 * Report a degradation: compression was needed and did not fully work.
 * `error` carries the reason so `getModuleStats().recentErrors` surfaces it.
 *
 * @param {string} reason
 * @param {string} text - 中文 one-liner with 动作 + 目标 + 进度
 * @param {object} facts
 * @param {object} [logger]
 * @param {number} [elapsed]
 * @param {'warn'|'error'} [level='warn']
 */
function _reportDegrade(reason, text, facts, logger, elapsed, level = 'warn') {
  _notice(level, text, logger);
  _audit(AUDIT_TOOL_DEGRADE, { reason, ...facts }, { success: false, error: text }, elapsed);
}

/** Integer percent, guarded against a zero/NaN denominator. */
function _pct(part, whole) {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

// ── T-040: effective window helpers ─────────────────────────────────────

/** Gate: KHY_COMPACT_EFFECTIVE_WINDOW（默认开）。关 → 阈值数学整体旁路，70% 比例逐字节回退。 */
function _effectiveWindowEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_EFFECTIVE_WINDOW, true);
}

function _envInt(name, fallback, { min = 0 } = {}) {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw < min) {
    return fallback;
  }
  return Math.floor(raw);
}

/** 输出预留：env 显式覆盖优先；否则 min(maxOutputTokens, 21000)，maxOutputTokens 缺席按 cap。 */
function computeOutputReserveTokens(maxOutputTokens) {
  const envReserve = _envInt('KHY_COMPACT_OUTPUT_RESERVE', NaN, { min: 1 });
  if (Number.isFinite(envReserve)) {
    return envReserve;
  }
  const mot = Number(maxOutputTokens);
  const base = Number.isFinite(mot) && mot > 0 ? mot : COMPACT_OUTPUT_RESERVE_CAP;
  return Math.floor(Math.min(base, COMPACT_OUTPUT_RESERVE_CAP));
}

/** 触发线缓冲（默认 13000，env KHY_COMPACT_BUFFER_TOKENS 可调）。 */
function computeBufferTokens() {
  return _envInt('KHY_COMPACT_BUFFER_TOKENS', COMPACT_BUFFER_TOKENS_DEFAULT, { min: 0 });
}

/**
 * effective window（ZCode policy.ts 对齐的纯公式）：窗口 − 输出预留 − 缓冲。
 * 窗口非法 → null（无窗口信息，调用方退化走 70% 比例路径）。
 */
function computeEffectiveWindowTokens(contextWindowTokens, maxOutputTokens) {
  const w = Number(contextWindowTokens);
  if (!Number.isFinite(w) || w <= 0) {
    return null;
  }
  return w - computeOutputReserveTokens(maxOutputTokens) - computeBufferTokens();
}

/**
 * compress 编排用的触发阈值（绝对 token）：取 legacy 70% 比例线与 effective window
 * 的**较早者**（min）。为什么不全量采用纯公式：外部触发点不可动（toolUseLoopCore 走
 * autoCompactTriggerTokens(budget)=budget×0.75，见其 ：3005 注释的「分母错位即 BUG
 * 形态」），大窗口下纯公式（b−34K）会**晚于** 0.75b 触发，会复刻「触发点与门槛错位
 * → 每轮空跳一次压缩 + 刷跳过通知」；min 保证门槛 ≤ 今日 70% 线。而在 0.7b 触发时
 * 剩余余量 0.3b ≥ 预留+缓冲 34K（b ≥ 113K）本就满足预留不变式——大窗口行为与今日
 * 一致；小/中窗口（公式早于比例线）才真正前移触发点，这正是 T-040 要的方向。
 * 退化路径：门关 / 窗口非法 / 公式退化（effective ≤ 0）→ null → 调用方走 70% 比例。
 */
function resolveCompactTriggerTokens(contextWindowTokens, maxOutputTokens) {
  const w = Number(contextWindowTokens);
  if (!Number.isFinite(w) || w <= 0) {
    return null;
  }
  if (!_effectiveWindowEnabled()) {
    return null;
  }
  const effective = computeEffectiveWindowTokens(w, maxOutputTokens);
  if (effective == null || effective <= 0) {
    return null;
  }
  return Math.min(w * COMPRESSION_TOKEN_THRESHOLD, effective);
}

/** 触发线参数（skip 通知与审计行用）：{ outputReserve, bufferTokens }。 */
function _compactReserveParams(maxOutputTokens) {
  return {
    outputReserve: computeOutputReserveTokens(maxOutputTokens),
    bufferTokens: computeBufferTokens(),
  };
}

// ── T-041: 错误结果判定 ─────────────────────────────────────────────────

/** 消息级错误字段：isError / is_error / exitCode≠0 / error 非空（与 contextMicrocompact 的同名判定语义一致，slim 热路径自持一份免跨模块依赖）。 */
function _hasMessageLevelError(msg) {
  if (!msg) {
    return false;
  }
  if (msg.isError === true || msg.is_error === true) {
    return true;
  }
  const ec = Number(msg.exitCode);
  if (Number.isFinite(ec) && ec !== 0) {
    return true;
  }
  return msg.error !== undefined && msg.error !== null && msg.error !== '';
}

/**
 * 结构化错误结果判定（T-041）。字符串结果的条目级错误启发（首行 Error:/[ERROR:]）
 * 在微压缩叶子（contextMicrocompact._entryBodyIsError）覆盖；slim 层只认结构化
 * 字段 —— 字符串结果无结构化错误标记时维持普通额度，避免把正文里提到 "error"
 * 的正常结果误判成错误而放开截断。
 */
function isErrorToolResultMessage(msg) {
  if (!msg) {
    return false;
  }
  if (_hasMessageLevelError(msg)) {
    return true;
  }
  if (Array.isArray(msg.content)) {
    return msg.content.some((b) => b && (b.is_error === true || b.isError === true));
  }
  return false;
}

// ── T-039: 微压缩编排（compress 前置档） ────────────────────────────────

/** Gate: KHY_CONTEXT_MICROCOMPACT（默认开）。关 → 微压缩档整体跳过，逐字节回退今日行为。 */
function _microcompactEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_CONTEXT_MICROCOMPACT, true);
}

// ── T-043: 恢复后临界强压 ────────────────────────────────────────────────────────────────

/**
 * Gate: KHY_COMPACT_RESUME_CRITICAL_FORCE（默认开）。关 → 恢复后首压缩一律照旧顺延，
 * 行为逐字节回退（临界探针整块短路，连一次额外的 token 估算都不发生）。
 */
function _resumeCriticalForceEnabled() {
  return require('../utils/envFlagEnabled')(process.env.KHY_COMPACT_RESUME_CRITICAL_FORCE, true);
}

/**
 * T-043 判定与消费：「恢复后首压缩顺延」的反抖动对短会话合理，对临界长会话恰好反了
 * ——恢复一条已接近/超过触发线的会话时首压缩被顺延 → 首条请求携带全量历史 → 上游
 * 超限失败。占用已达触发线（resolveCompactTriggerTokens 的 min 线 = T-040 effective
 * 线与 70% 比例线中更严格者；门关/窗口非法退化 70% 线）时：清恢复标志（一次性语义
 * 保持，消费动作从「顺延」变「强压」）并发如实通知，调用方按 force 语义放行本次压缩；
 * 未达临界 → 标志保持原状，落回 compress() 既有恢复跳过分支（行为与今日逐字节一致）。
 * 返回 true 表示本次 compress 应视同手动压缩（旁路冷却/低效/恢复跳过/占用阈值四道
 * 统计门）。抽成模块函数只为 compress() 的 maxFuncLines 不再膨胀（file-ratchet 棘轮），
 * 同 _gateBelowThreshold 先例。
 */
function _resumeCriticalForceActive(
  force,
  messages,
  estimateTokensFn,
  contextWindowTokens,
  maxOutputTokens,
  logger
) {
  if (force || !_sessionJustResumed) {
    return false;
  }
  if (typeof estimateTokensFn !== 'function' || !_resumeCriticalForceEnabled()) {
    return false;
  }
  let totalTokens = 0;
  for (const msg of messages) {
    totalTokens += estimateTokensFn(msg.content || '');
  }
  const line = resolveCompactTriggerTokens(contextWindowTokens, maxOutputTokens);
  const critical =
    line == null
      ? contextWindowTokens > 0 &&
        totalTokens / contextWindowTokens >= COMPRESSION_TOKEN_THRESHOLD
      : totalTokens >= line;
  if (!critical) {
    return false;
  }
  _sessionJustResumed = false;
  _notice(
    'info',
    `[上下文压缩] 恢复后临界强压：会话恢复且占用 ${totalTokens} tokens 已达触发线 ${
      line == null
        ? `${Math.round(contextWindowTokens * COMPRESSION_TOKEN_THRESHOLD)}（70% 退化线）`
        : Math.round(line)
    }（${messages.length} 条消息），取消顺延，本次按手动压缩语义直接压缩`,
    logger
  );
  return true;
}

/**
 * 压缩前先试微压缩。成功（节省 ≥ 最小节省）→ 返回可应用的压缩结果，调用方跳过
 * 一次模型摘要往返；未触发/无可清/低于最小节省 → null，落回既有全量链路。
 * fail-soft：微压缩的任何异常都不能打断压缩主链路。
 */
function _tryMicrocompact(messages, opts, startedAt) {
  try {
    const mc = require('./contextMicrocompact');
    const {
      estimateTokensFn,
      logger,
      force,
      maxOutputTokens,
      lastAssistantCompletedAt,
      nowMs,
      microcompact: mcOpts,
    } = opts;
    if (typeof estimateTokensFn !== 'function') {
      return null;
    }
    const totalTokens = messages.reduce((s, m) => s + estimateTokensFn(m.content || ''), 0);
    // 双触发（ZCode 对齐）：token 压力 = T-040 的**纯公式** effective window（不是
    // 上方 min 钳位后的摘要触发线——微压缩是零模型调用的便宜动作，早于摘要线触发
    // 只是让它更早尽力而为；不达标会原样落回全量链路）。窗口非法 → 不判定压力，
    // 避免在没有窗口语义时抢跑；闲时触发由 lastAssistantCompletedAt 承载，调用方
    // 未接线时恒不触发。force（/compact）也先试微压缩——清旧结果本来就是压缩的
    // 一部分，不达标自动落回模型摘要。
    const w = Number(opts.contextWindowTokens);
    let mcThreshold = null;
    if (Number.isFinite(w) && w > 0) {
      const eff = computeEffectiveWindowTokens(w, maxOutputTokens);
      if (eff != null && eff > 0) {
        mcThreshold = eff;
      }
    }
    const pressure = mc.evaluateTokenPressure({ totalTokens, thresholdTokens: mcThreshold });
    const idle = mc.evaluateIdleTrigger({ lastAssistantCompletedAt, nowMs, env: process.env });
    const trigger = force ? 'manual' : pressure.reason || idle.reason || null;
    if (!force && !pressure.triggered && !idle.triggered) {
      return null;
    }
    const plan = mc.computeMicrocompactPlan(messages, {
      estimateTokensFn,
      env: process.env,
      nowMs,
      trigger,
      ...(mcOpts && typeof mcOpts === 'object' ? mcOpts : {}),
    });
    if (!plan.changed) {
      return null; // below_min_savings / nothing_clearable → 全量链路照旧
    }
    const compressed = mc.applyMicrocompactPlan(messages, plan);
    // Low-level fix: use plan.savedTokens instead of re-tokenizing the compressed array.
    const newTokens = Math.max(0, totalTokens - plan.savedTokens);
    const freedTokens = Math.max(0, totalTokens - newTokens);

    _notice(
      'info',
      `[上下文压缩] 微压缩生效：清除 ${plan.groupsCleared} 组旧工具结果（${plan.clearedEntries} 条，call_id ${plan.clearedCallIds.length} 个），释放 ${freedTokens} tokens，本轮跳过模型摘要（触发：${trigger}）`,
      logger
    );
    _audit(
      AUDIT_TOOL,
      {
        mode: 'microcompact',
        trigger,
        beforeTokens: totalTokens,
        afterTokens: newTokens,
        freedTokens,
        savedTokens: plan.savedTokens,
        clearedCallCount: plan.clearedCallIds.length,
        clearedEntries: plan.clearedEntries,
        groupsCleared: plan.groupsCleared,
        keptRecentGroups: plan.keepRecentGroups,
        messageCount: messages.length,
      },
      { success: true },
      Date.now() - startedAt
    );
    // 微压缩成功也盖冷却戳：它是一次真实的压缩动作，30s 内不必再试。
    // 刻意不动 _consecutiveLowEff —— 那是模型摘要效率的统计；微压缩省的是
    // 确定性旧结果，与「摘要质量差导致低效」的暂停语义无关。
    _lastCompressionTs = Date.now();

    try {
      require('./compactionUiPort').emitCompactionResult({
        beforeTokens: totalTokens,
        afterTokens: newTokens,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch {
      /* renderer optional */
    }

    return {
      compressed,
      // 调用方契约：summaryGenerated=true = 「结果可应用」。微压缩没生成摘要，
      // 真相记录在 usedMicrocompact / microcompact boundary / 审计行 mode 上。
      summaryGenerated: true,
      freedTokens,
      splitIndex: 0,
      strippedImages: 0,
      usedMicrocompact: true,
      microcompact: {
        strategy: plan.strategy,
        trigger,
        clearedCallIds: plan.clearedCallIds,
        groupsCleared: plan.groupsCleared,
        clearedEntries: plan.clearedEntries,
        keptRecentGroups: plan.keepRecentGroups,
        tokensBefore: plan.tokensBefore,
        tokensAfter: plan.tokensAfter,
        savedTokens: plan.savedTokens,
        minSavingsTokens: plan.minSavingsTokens,
      },
    };
  } catch {
    return null; // fail-soft：微压缩绝不打断压缩主链路
  }
}


/**
 * 占用阈值门（T-040 + legacy 70% 双路径）。返回 { skip, usageRatio }：
 * skip=true 表示已由本函数发出跳过通知，调用方直接 return noOp。
 * 抽成模块函数只为 compress() 的 maxFuncLines 不因双路径报告分支继续膨胀
 * （file-ratchet 棘轮），判定与报告内容与内联版逐字节一致。
 *
 * @param {object} args
 * @returns {{ skip: boolean, usageRatio: number }}
 */
function _gateBelowThreshold(args) {
  const {
    totalTokens,
    contextWindowTokens,
    maxOutputTokens,
    messageCount,
    force,
    logger,
    startedAt,
  } = args;
  const usageRatio = totalTokens / contextWindowTokens;
  // effective window 触发线（窗口 − 输出预留 − 缓冲，与 70% 比例线取较早者，
  // 见 resolveCompactTriggerTokens）。门关/窗口非法/公式退化 → null → 用原 70%
  // 比例表达式，行为逐字节不变。
  const cwThreshold = resolveCompactTriggerTokens(contextWindowTokens, maxOutputTokens);
  const belowThreshold =
    cwThreshold == null ? usageRatio < COMPRESSION_TOKEN_THRESHOLD : totalTokens < cwThreshold;
  // 手动压缩（force）无视占用阈值 —— 用户点名 /compact 就是要压缩，与自动压缩的
  // 「低于触发线不折腾」语义无关；统计门只属于自动链路。
  if (belowThreshold && !force) {
    const cwParams = cwThreshold == null ? null : _compactReserveParams(maxOutputTokens);
    _reportSkip(
      'below-threshold',
      cwThreshold == null
        ? `[上下文压缩] 跳过压缩，当前占用 ${_pct(totalTokens, contextWindowTokens)}%，未达触发线 ${Math.round(COMPRESSION_TOKEN_THRESHOLD * 100)}%（${messageCount} 条消息）`
        : `[上下文压缩] 跳过压缩，当前 ${totalTokens}/${Math.round(cwThreshold)} tokens（占用 ${_pct(totalTokens, contextWindowTokens)}%），未达触发线 ${Math.round(cwThreshold)} tokens（窗口 − 输出预留 ${cwParams.outputReserve} − 缓冲 ${cwParams.bufferTokens}，${messageCount} 条消息）`,
      {
        totalTokens,
        contextWindowTokens,
        usagePercent: _pct(totalTokens, contextWindowTokens),
        thresholdPercent: Math.round(COMPRESSION_TOKEN_THRESHOLD * 100),
        messageCount,
        ...(cwThreshold == null
          ? {}
          : {
              thresholdTokens: Math.round(cwThreshold),
              outputReserve: cwParams.outputReserve,
              bufferTokens: cwParams.bufferTokens,
            }),
      },
      logger,
      Date.now() - startedAt
    );
    return { skip: true, usageRatio };
  }
  return { skip: false, usageRatio };
}

// ── Base64 data URL pattern ──────────────────────────────────────────────

const BASE64_DATA_RE = /data:([^;]+);base64,[A-Za-z0-9+/=]{100,}/g;

// ── Role helpers ──────────────────────────────────────────────────────────

/**
 * Check if a message has tool-call content (assistant requesting a tool).
 */
function _hasToolCall(msg) {
  if (!msg) {
    return false;
  }
  // OpenAI format: tool_calls array
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    return true;
  }
  // KHY/Claude format: function_call field
  if (msg.function_call) {
    return true;
  }
  // Embedded in content as <tool_call> tags
  if (typeof msg.content === 'string' && msg.content.includes('<tool_call>')) {
    return true;
  }
  return false;
}

/**
 * Check if a message is a tool/function result.
 */
function _isToolResult(msg) {
  if (!msg) {
    return false;
  }
  if (msg.role === 'tool' || msg.role === 'function') {
    return true;
  }
  // Anthropic format: role='user' with tool_result content blocks
  if (msg.role === 'user' && Array.isArray(msg.content)) {
    return msg.content.some((b) => b && b.type === 'tool_result');
  }
  return false;
}

/**
 * Check if a message is a user message (clean split boundary).
 */
function _isUserMessage(msg) {
  return msg && msg.role === 'user';
}

// ── findCompressSplitPoint ──────────────────────────────────────────────

/**
 * Find the optimal index to split messages into [old, kept] for compression.
 *
 * 4-phase fallback:
 *   Phase 1: Character estimation → locate target position
 *   Phase 2: Forward scan from target for a clean user-message boundary
 *   Phase 3: Fallback handling for special last-entry roles
 *   Phase 4: splitRetainingTrailingPairs for in-flight tool chains
 *
 * @param {Array} messages - Full message array
 * @param {function} estimateTokensFn - (text: string) => number
 * @param {number} totalTokens - Current total token count
 * @param {number} [targetFraction] - Fraction of messages to compress (0..1)
 * @returns {number} Split index: messages[0..split-1] = old, messages[split..] = kept
 */
function findCompressSplitPoint(messages, estimateTokensFn, totalTokens, targetFraction) {
  const fraction = targetFraction ?? 1 - COMPRESSION_PRESERVE_RATIO;
  const targetTokens = totalTokens * fraction;

  if (messages.length <= 2) {
    return 0;
  }

  // Skip system messages at the start
  let firstNonSystem = 0;
  while (firstNonSystem < messages.length && messages[firstNonSystem].role === 'system') {
    firstNonSystem++;
  }
  if (firstNonSystem >= messages.length - 1) {
    return 0;
  }

  // ── Phase 1: Character estimation to locate target position ────────
  let accum = 0;
  let rawTarget = firstNonSystem;

  for (let i = firstNonSystem; i < messages.length; i++) {
    const tokens = estimateTokensFn(messages[i].content || '');
    accum += tokens;
    if (accum >= targetTokens) {
      rawTarget = i + 1; // split AFTER this message
      break;
    }
  }

  // Clamp: don't compress everything — keep at least a few messages
  const maxSplit =
    messages.length - Math.max(2, Math.ceil(messages.length * COMPRESSION_PRESERVE_RATIO));
  rawTarget = Math.min(rawTarget, maxSplit);
  rawTarget = Math.max(rawTarget, firstNonSystem + 1);

  // ── Phase 2: Scan forward for a clean user-message boundary ────────
  // Avoid splitting in the middle of a tool-call / tool-result pair.
  let splitIdx = rawTarget;

  for (let i = rawTarget; i < maxSplit; i++) {
    if (_isUserMessage(messages[i]) && !_isToolResult(messages[i + 1])) {
      // Clean boundary: user message not immediately followed by a tool result
      splitIdx = i;
      break;
    }
  }

  // If forward scan didn't find a clean boundary, scan backward
  if (splitIdx === rawTarget && !_isUserMessage(messages[rawTarget])) {
    for (let i = rawTarget - 1; i >= firstNonSystem + 1; i--) {
      if (_isUserMessage(messages[i])) {
        splitIdx = i;
        break;
      }
    }
  }

  // ── Phase 3: Handle special cases at the split boundary ────────────
  // If the message just before splitIdx is an assistant with tool_call,
  // include the tool_call AND its tool result(s) on the "old" side.
  if (splitIdx > 0) {
    const beforeSplit = messages[splitIdx - 1];
    if (beforeSplit && _hasToolCall(beforeSplit)) {
      // Walk forward past all consecutive tool results
      let j = splitIdx;
      while (j < messages.length && _isToolResult(messages[j])) {
        j++;
      }
      if (j <= maxSplit) {
        splitIdx = j;
      }
    }
  }

  // ── Phase 4: Retain trailing tool-call pairs ───────────────────────
  // Protect the last N complete tool-call rounds from compression.
  splitIdx = _retainTrailingToolRounds(messages, splitIdx, TOOL_ROUND_RETAIN_COUNT);

  return Math.max(firstNonSystem, Math.min(splitIdx, maxSplit));
}

/**
 * Walk backward from splitIdx and ensure the last N tool-call rounds
 * (assistant+tool_call → tool result(s)) are on the "kept" side.
 *
 * @param {Array} messages
 * @param {number} splitIdx
 * @param {number} retainCount
 * @returns {number} Adjusted split index
 */
function _retainTrailingToolRounds(messages, splitIdx, retainCount) {
  let roundsSeen = 0;
  let adjusted = splitIdx;

  for (let i = messages.length - 1; i >= splitIdx && roundsSeen < retainCount; i--) {
    if (_hasToolCall(messages[i])) {
      roundsSeen++;
      adjusted = Math.min(adjusted, i);
    }
  }

  return adjusted;
}

// ── slimForCompression ──────────────────────────────────────────────────

/**
 * 把消息里的 base64 图片搬进会话产物目录，正文换成「含路径的一行说明」。
 *
 * 为什么单独抽一层（而不是继续内联在 slimForCompression 里）：
 *   1. `_incrementalUpdate` 过去把**原始**消息直接拼进增量摘要提示词，base64
 *      会顺着提示词发给模型 —— 那条路径从来没走过图片剥离。两条路必须调同一个
 *      函数，否则「摘要请求不带图」只是一半成立。
 *   2. 只做图片，**不做截断**：截断额度属压缩策略（MAX_TOOL_RESULT_CHARS /
 *      ERROR_TOOL_RESULT_CHARS），改它等于改策略，本函数刻意不碰。
 *
 * 与原实现的差异只有两点，其余逐字节一致：
 *   - 占位符从 `[image: mime]`（无路径、不可回读）变为带绝对路径的一行说明；
 *   - 落盘失败时**退回**原占位符 `[image: mime]`，绝不因为磁盘问题抛异常。
 *
 * @param {Array} messages
 * @param {object} [opts]
 * @param {string} [opts.sessionId] - 会话 id，决定落盘目录；缺省 → `_unsessioned` 桶
 * @returns {{ messages: Array, movedImages: Array<{mime: string, path: string}>, strippedCount: number }}
 *          movedImages = 本轮真的搬走了的图片（供摘要末尾的资产说明引用）
 */
function stripImagesForSummary(messages, opts = {}) {
  const sessionId = opts && opts.sessionId;
  const movedImages = [];
  let strippedCount = 0;

  const out = messages.map((msg) => {
    if (!msg || typeof msg.content !== 'string') {
      return msg;
    }
    const original = msg.content;
    if (!BASE64_DATA_RE.test(original)) {
      return msg;
    }
    // 正则带 /g，test 会推进 lastIndex —— 用之前先归位。
    BASE64_DATA_RE.lastIndex = 0;

    let content = original.replace(BASE64_DATA_RE, (match, mime) => {
      strippedCount++;
      const comma = match.indexOf(';base64,');
      const payload = comma >= 0 ? match.slice(comma + ';base64,'.length) : '';
      let buf = null;
      try {
        buf = Buffer.from(payload, 'base64');
      } catch {
        buf = null;
      }
      if (buf && buf.length > 0) {
        try {
          const store = require('./tool/toolOutputStore');
          const persisted = store.persistToolOutput({
            sessionId,
            toolName: 'image',
            content: buf,
            kind: 'image',
          });
          if (persisted) {
            movedImages.push({ mime, path: persisted.filePath });
            return (
              `[image: ${mime} — full image saved to ${persisted.filePath}; ` +
              'use the Read tool on that path to view it]'
            );
          }
        } catch {
          /* store unavailable → fall through to the legacy placeholder */
        }
      }
      // 落盘失败：退回搬迁前的占位符。语义不变（不可回读），但不引入新故障形态。
      return `[image: ${mime}]`;
    });

    if (content === original) {
      return msg;
    }
    return { ...msg, content };
  });

  return { messages: out, movedImages, strippedCount };
}

/**
 * 抽取正文里**已经**指向会话产物目录的路径（`<persisted-output path="…">` 与
 * `Full output saved to: …` 两种既有文案）。用于摘要末尾的资产说明：这些产物不是
 * 本轮搬的，但模型同样需要知道它们在哪儿。
 *
 * @param {Array} messages
 * @param {string} [sessionId]
 * @returns {string[]} 去重后的绝对路径
 */
function _existingAssetPaths(messages, sessionId) {
  let outputDir = null;
  try {
    const store = require('./tool/toolOutputStore');
    outputDir = store.getToolOutputDir(sessionId);
  } catch {
    return [];
  }
  const found = new Set();
  for (const msg of messages || []) {
    if (!msg || typeof msg.content !== 'string') continue;
    const re = /<persisted-output path="([^"]+)"|<persisted-output path='([^']+)'|Full output saved to:\s*(\S+)/g;
    let m;
    while ((m = re.exec(msg.content)) !== null) {
      const p = m[1] || m[2] || m[3];
      if (p && p.startsWith(outputDir)) {
        found.add(p);
      }
    }
  }
  return [...found];
}

/** 摘要末尾资产说明块的起始标记，用于幂等替换（增量路径每轮都会重建摘要）。 */
const ASSET_FOOTER_HEAD = '[Session artifact directories';

/**
 * 在摘要末尾追加「会话资产目录说明」。
 *
 * 为什么需要它（而不只靠 slimForCompression 留下的那行路径）：那行路径在**被折叠的
 * 旧消息**里，摘要是模型重写的，它完全可能把路径漏掉。目录说明只有两行 token，
 * 却能保证「模型知道去哪找」这件事不依赖摘要模型的记性。
 *
 * 幂等：先摘掉上一轮的说明块再拼新的 —— `_incrementalUpdate` 每轮都重建摘要，
 * 不摘就会越叠越长。
 *
 * @param {string} summaryText
 * @param {object} args
 * @param {string} [args.sessionId]
 * @param {Array<{mime: string, path: string}>} [args.movedImages]
 * @param {string[]} [args.referencedAssets]
 * @returns {string} 追加后的摘要；store 不可用时原样返回（绝不抛）
 */
function _withAssetFooter(summaryText, { sessionId, movedImages = [], referencedAssets = [] } = {}) {
  let store;
  try {
    store = require('./tool/toolOutputStore');
  } catch {
    return summaryText;
  }
  const images = movedImages.slice();
  for (const p of referencedAssets) {
    images.push({ mime: 'persisted tool output', path: p });
  }
  let footer;
  try {
    footer = store.describeSessionAssets({ sessionId, images });
  } catch {
    return summaryText;
  }
  if (!footer) {
    return summaryText;
  }
  const base = typeof summaryText === 'string' ? summaryText : '';
  const cut = base.indexOf(`\n\n${ASSET_FOOTER_HEAD}`);
  const head = cut >= 0 ? base.slice(0, cut) : base;
  return head + footer;
}

/**
 * Prepare messages for compression by stripping heavy content.
 *
 * - Moves base64 images into the session's reports/tool-outputs/ directory and
 *   leaves a one-line "saved to <path>" note the model can Read back
 *   (2026-11-26: was an unreadable `[image: mime]` placeholder)
 * - Truncates oversized tool results to MAX_TOOL_RESULT_CHARS
 *   (T-041: error results get ERROR_TOOL_RESULT_CHARS — a 4× extended budget —
 *    instead of the flat cap, because error output is usually the most
 *    information-dense content in a folding slice. Not a full skip: the summary
 *    input is bounded downstream (CHUNK_CHARS × MAX_CHUNKS ≈ 24K chars), and one
 *    unbounded error dump would crowd every other message out of that window;
 *    20K retains the exception type / message / stack head of realistic failures.
 *    Gate KHY_COMPACT_KEEP_ERROR_RESULTS restores the flat cap when off.)
 *
 * @param {Array} messages - Messages to slim (typically the "old" slice)
 * @param {object} [opts]
 * @param {string} [opts.sessionId] - Owning session (decides where images land)
 * @returns {{ slimmed: Array, strippedImageCount: number, freedChars: number,
 *            movedImages: Array<{mime: string, path: string}>,
 *            referencedAssets: string[] }}
 *          `movedImages` / `referencedAssets` are additive — existing destructuring
 *          of the first three fields is unaffected.
 */
function slimForCompression(messages, opts = {}) {
  let freedChars = 0;
  const errorKeepEnabled = require('../utils/envFlagEnabled')(
    process.env.KHY_COMPACT_KEEP_ERROR_RESULTS,
    true
  );

  // 图片先搬盘（只做图片，不碰截断额度）。
  const { messages: imageSlimmed, movedImages, strippedCount } = stripImagesForSummary(
    messages,
    opts
  );
  const strippedImageCount = strippedCount;

  const slimmed = imageSlimmed.map((msg) => {
    if (typeof msg.content !== 'string') {
      return msg;
    }

    let content = msg.content;
    const originalLen = content.length;

    // Truncate oversized tool results (error results: extended budget, T-041)
    const isErrorResult = errorKeepEnabled && isErrorToolResultMessage(msg);
    const toolResultLimit = isErrorResult ? ERROR_TOOL_RESULT_CHARS : MAX_TOOL_RESULT_CHARS;
    if (
      content.length > toolResultLimit &&
      (msg.role === 'tool' ||
        msg.role === 'function' ||
        content.includes('[Tool execution results]'))
    ) {
      content =
        content.slice(0, toolResultLimit) +
        `\n... (truncated from ${originalLen} chars for compression${isErrorResult ? '; error result kept at extended budget' : ''})`;
    }

    if (content.length < originalLen) {
      freedChars += originalLen - content.length;
      return { ...msg, content };
    }
    return msg;
  });

  return {
    slimmed,
    strippedImageCount,
    freedChars,
    movedImages,
    referencedAssets: _existingAssetPaths(messages, opts && opts.sessionId),
  };
}

/**
 * Strip base64 data URLs from a single string.
 * Exported for reuse by contextPruner.
 *
 * @param {string} text
 * @returns {{ text: string, strippedCount: number }}
 */
function stripBase64(text) {
  if (!text || typeof text !== 'string') {
    return { text: text || '', strippedCount: 0 };
  }
  let count = 0;
  const result = text.replace(BASE64_DATA_RE, (match, mime) => {
    count++;
    return `[image: ${mime}]`;
  });
  return { text: result, strippedCount: count };
}

// ── buildConversationBridge ─────────────────────────────────────────────

/**
 * Ensure the kept messages start with a valid role sequence.
 *
 * After splitting, the first kept message might be:
 *   - assistant → insert synthetic user message before it
 *   - tool/function → insert synthetic user + assistant messages before it
 *
 * This prevents API errors from role alternation violations.
 *
 * @param {Array} keptMessages
 * @param {string} [summaryHint] - Brief context from the compression summary
 * @returns {Array} Messages with bridge prepended if needed
 */
function buildConversationBridge(keptMessages, summaryHint) {
  if (!keptMessages || keptMessages.length === 0) {
    return keptMessages;
  }

  const first = keptMessages[0];

  // If first message is system or user, no bridge needed
  if (first.role === 'system' || first.role === 'user') {
    return keptMessages;
  }

  const bridgeText = summaryHint
    ? `[Continuing from compressed context: ${summaryHint}]`
    : '[Continue from previous context]';

  if (first.role === 'assistant') {
    // Insert a synthetic user message before the assistant
    return [{ role: 'user', content: bridgeText }, ...keptMessages];
  }

  if (_isToolResult(first)) {
    // Tool result without preceding assistant — insert user + assistant bridge
    return [
      { role: 'user', content: bridgeText },
      { role: 'assistant', content: '[Executing tools from previous context...]' },
      ...keptMessages,
    ];
  }

  return keptMessages;
}

// ── compress (main entry) ───────────────────────────────────────────────

/**
 * Unified context compression.
 *
 * @param {Array} messages - Full conversation messages
 * @param {object} opts
 * @param {function} opts.estimateTokensFn - (text: string) => number
 * @param {function} opts.callModelFn - async (text, opts) => { reply }
 * @param {number} opts.contextWindowTokens - Total context budget
 * @param {object} [opts.logger] - Logger instance
 * @returns {Promise<{
 *   compressed: Array,
 *   summaryGenerated: boolean,
 *   freedTokens: number,
 *   splitIndex: number,
 *   strippedImages: number
 * }>}
 */
async function compress(messages, opts) {
  // 压缩起点,供结果行报告真实耗时(AI 摘要含一次模型往返)。放在最顶端以覆盖所有
  // 早退路径 —— 各 noOp 分支不发结果行,故只有真正压缩成功时才会用到这个值。
  const _compressStartedAt = Date.now();
  const {
    estimateTokensFn,
    callModelFn,
    contextWindowTokens,
    logger,
    preserveRatioOverride, // Coordination: caller can raise preserve ratio if prior layers already pruned
    onPhase, // ({stage, pct}) => void — 压缩里程碑（pruning → summarizing），进度条数据源
    force, // 手动压缩（/compact）：旁路下方四道自动压缩的统计门（冷却/低效/恢复首跳/占用阈值）
    sessionId, // 会话 id：决定本轮搬走的图片/大输出落在哪个 reports/tool-outputs/<sid>/
  } = opts;
  const effectivePreserveRatio =
    typeof preserveRatioOverride === 'number' && preserveRatioOverride > 0
      ? Math.min(preserveRatioOverride, 0.7)
      : COMPRESSION_PRESERVE_RATIO;

  const noOp = {
    compressed: messages,
    summaryGenerated: false,
    freedTokens: 0,
    splitIndex: 0,
    strippedImages: 0,
  };

  if (!messages || messages.length < MIN_COMPRESSIBLE_MESSAGES) {
    _reportSkip(
      'too-few-messages',
      `[上下文压缩] 跳过压缩，会话仅 ${messages ? messages.length : 0}/${MIN_COMPRESSIBLE_MESSAGES} 条消息，没有可折叠的历史`,
      { messageCount: messages ? messages.length : 0, minMessages: MIN_COMPRESSIBLE_MESSAGES },
      logger,
      Date.now() - _compressStartedAt
    );
    return noOp;
  }

  // ── T-043: 恢复后临界强压（判定/消费见 _resumeCriticalForceActive）：临界时视同手动压缩，未达临界照旧顺延
  const _resumeForce = _resumeCriticalForceActive(force, messages, estimateTokensFn, contextWindowTokens, opts.maxOutputTokens, logger);

  // ── A5: 反抖动 — 冷却期内跳过 ─────────────────────────────────────
  // （T-043：恢复后临界强压放行时 _resumeForce=true，与 force 同样旁路本门）
  const now = Date.now();
  if (!(force || _resumeForce) && _lastCompressionTs && now - _lastCompressionTs < COMPRESSION_COOLDOWN_MS) {
    const waitedMs = now - _lastCompressionTs;
    _reportSkip(
      'cooldown',
      `[上下文压缩] 跳过压缩，距上次压缩 ${Math.round(waitedMs / 1000)}s/${Math.round(COMPRESSION_COOLDOWN_MS / 1000)}s，仍在冷却期内`,
      { waitedMs, cooldownMs: COMPRESSION_COOLDOWN_MS, messageCount: messages.length },
      logger,
      Date.now() - _compressStartedAt
    );
    return noOp;
  }
  // A5: 连续低效跳过
  if (!(force || _resumeForce) && _consecutiveLowEff >= MAX_CONSECUTIVE_LOW_EFF) {
    const streak = _consecutiveLowEff;
    _consecutiveLowEff = 0; // 重置后下次允许尝试
    _reportDegrade(
      'consecutive-low-efficiency',
      `[上下文压缩] 暂停自动压缩，连续 ${streak}/${MAX_CONSECUTIVE_LOW_EFF} 次压缩效率低于 ${Math.round(LOW_EFFICIENCY_THRESHOLD * 100)}%，已重置计数，下一轮将重试一次`,
      {
        consecutiveLowEff: streak,
        maxConsecutiveLowEff: MAX_CONSECUTIVE_LOW_EFF,
        messageCount: messages.length,
      },
      logger,
      Date.now() - _compressStartedAt
    );
    return noOp;
  }

  // ── A5: session 恢复后跳过首次压缩 ────────────────────────────────
  // （T-043：临界时已在上方探针消费标志并置 _resumeForce，本分支只剩非临界路径）
  if (!(force || _resumeForce) && _sessionJustResumed) {
    _sessionJustResumed = false;
    _reportSkip(
      'session-just-resumed',
      `[上下文压缩] 跳过压缩，会话刚恢复（${messages.length} 条消息），本会话第 1 次压缩顺延到下一轮`,
      { messageCount: messages.length },
      logger,
      Date.now() - _compressStartedAt
    );
    return noOp;
  }

  // ── T-039: 微压缩先行（KHY_CONTEXT_MICROCOMPACT，默认开） ─────────────
  // 压缩前先试零模型调用的微压缩档：把旧工具结果本地换成占位符（保角色/工具
  // ID/结构）。双触发 = token 压力（T-040 纯公式 effective window）或闲时
  // （opts.lastAssistantCompletedAt，调用方未接线时恒不触发）；force（/compact）
  // 也先试。节省达标（KHY_MICROCOMPACT_MIN_SAVINGS，默认 256 token）→ 直接返回、
  // 跳过一次模型摘要往返；不达标/无可清 → 落回下方既有全量链路。门关时本块
  // 整体跳过，后续行为逐字节不变。
  if (_microcompactEnabled()) {
    // T-043：临界强压时微压缩档同样按 force 语义触发（与 /compact 一致：force 也先试）。
    const _mcResult = _tryMicrocompact(messages, _resumeForce ? { ...opts, force: true } : opts, _compressStartedAt);
    if (_mcResult) {
      return _mcResult;
    }
  }

  // ── A4: 双重压缩检测 ─────────────────────────────────────────────
  const hasExistingSummary = messages.some(
    (m) =>
      typeof m.content === 'string' &&
      (m.content.includes('[Compressed context summary]') ||
        m.content.includes('[ContextCompact v2'))
  );

  if (hasExistingSummary) {
    if (logger) {
      logger.info('[contextCompressor] 检测到已有摘要，使用增量更新');
    }
    // T-043：临界强压透传增量路径（其下方占用阈值门的 force 旁路依赖这里）。
    const result = await _incrementalUpdate(messages, _resumeForce ? { ...opts, force: true } : opts);
    _lastCompressionTs = Date.now();
    return result;
  }

  // ── Step 1: Estimate current usage ─────────────────────────────────
  let totalTokens = 0;
  for (const msg of messages) {
    totalTokens += estimateTokensFn(msg.content || '');
  }

  // 占用阈值门（T-040 + legacy 70% 双路径，判定与报告见 _gateBelowThreshold）
  const _gate = _gateBelowThreshold({
    totalTokens,
    contextWindowTokens,
    maxOutputTokens: opts.maxOutputTokens,
    messageCount: messages.length,
    force: force || _resumeForce,
    logger,
    startedAt: _compressStartedAt,
  });
  if (_gate.skip) {
    return noOp;
  }
  const usageRatio = _gate.usageRatio;

  if (logger) {
    logger.info(
      `[contextCompressor] Usage ${Math.round(usageRatio * 100)}% — triggering compression`
    );
  }

  // Hook: PreCompact — notify before compression starts
  try {
    const hookSys = require('./domain/extensions/hooks/hookSystem');
    const preHr = await hookSys.trigger('PreCompact', {
      messageCount: messages.length,
      totalTokens,
      usageRatio,
    });
    if (preHr.blocked) {
      _reportSkip(
        'precompact-hook-blocked',
        `[上下文压缩] 压缩被 PreCompact 钩子拒绝，当前占用 ${_pct(totalTokens, contextWindowTokens)}%（${messages.length} 条消息未折叠）`,
        {
          totalTokens,
          usagePercent: _pct(totalTokens, contextWindowTokens),
          messageCount: messages.length,
        },
        logger,
        Date.now() - _compressStartedAt,
        'warn'
      );
      return noOp;
    }
  } catch {
    /* hooks optional */
  }

  // ── Step 2: Find split point ───────────────────────────────────────
  // 里程碑①：分割点搜索 + 旧消息瘦身（清理冗余）。此后所有跳过路径都已排除，
  // 本次压缩确定要跑 —— 这是进度条从 5% 起步后的第一块真地板。
  _phase(onPhase, 'pruning', 15);
  let splitIndex = findCompressSplitPoint(
    messages,
    estimateTokensFn,
    totalTokens,
    1 - effectivePreserveRatio // Coordinated: if prior layers pruned, compress less
  );

  // P2 pin split（默认关）：把工作集/错误消息留在 kept 侧。带最大回退比例，
  // 且回退后仍须满足最小压缩比例，否则宁可不 pin（避免「保护到不压缩」）。
  if (_pinSplitEnabled()) {
    const pinnedIdx = adjustSplitForPins(messages, splitIndex, _workingSetForPins(messages));
    if (pinnedIdx < splitIndex) {
      const pinnedOldTokens = messages
        .slice(0, pinnedIdx)
        .reduce((sum, m) => sum + estimateTokensFn(m.content || ''), 0);
      if (pinnedOldTokens / totalTokens >= MIN_COMPRESSION_FRACTION) {
        _notice(
          'info',
          `[上下文压缩] pin 保护：分割点 ${splitIndex} → ${pinnedIdx}（工作集/错误消息不折叠，回退上限 ${Math.round(
            PIN_SPLIT_MAX_ROLLBACK_RATIO * 100
          )}%）`,
          logger
        );
        splitIndex = pinnedIdx;
      }
    }
  }

  // Check minimum compression fraction
  const oldTokens = messages
    .slice(0, splitIndex)
    .reduce((sum, m) => sum + estimateTokensFn(m.content || ''), 0);
  if (oldTokens / totalTokens < MIN_COMPRESSION_FRACTION) {
    _reportSkip(
      'too-little-to-compress',
      `[上下文压缩] 跳过压缩，可折叠历史仅占 ${_pct(oldTokens, totalTokens)}%，低于最小压缩比例 ${Math.round(MIN_COMPRESSION_FRACTION * 100)}%（分割点 ${splitIndex}/${messages.length}）`,
      {
        oldTokens,
        totalTokens,
        foldablePercent: _pct(oldTokens, totalTokens),
        minFractionPercent: Math.round(MIN_COMPRESSION_FRACTION * 100),
        splitIndex,
        messageCount: messages.length,
      },
      logger,
      Date.now() - _compressStartedAt
    );
    return noOp;
  }

  const oldMessages = messages.slice(0, splitIndex);
  let keptMessages = messages.slice(splitIndex);

  // ── Step 3: Slim the old messages ──────────────────────────────────
  const {
    slimmed,
    strippedImageCount,
    freedChars,
    movedImages,
    referencedAssets,
  } = slimForCompression(oldMessages, { sessionId });

  // ── Step 4: AI summary ─────────────────────────────────────────────
  // For long histories, use chunked extraction: summarize each chunk's key
  // points first, then merge into a single summary. This prevents the old
  // approach of slicing to 8K chars and losing 96%+ of context.
  const CHUNK_CHARS = 12000;
  const MAX_CHUNKS = 4;
  const fullOldText = slimmed
    .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : '[non-text]'}`)
    .join('\n');

  let oldText;
  if (fullOldText.length <= CHUNK_CHARS) {
    oldText = fullOldText;
  } else {
    // Extract key points from each chunk
    const chunkTexts = [];
    for (let i = 0; i < Math.min(MAX_CHUNKS, Math.ceil(fullOldText.length / CHUNK_CHARS)); i++) {
      chunkTexts.push(fullOldText.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS));
    }
    // For each chunk, extract structured bullet points (files changed, decisions, errors, outcomes)
    const keyPoints = [];
    for (const chunk of chunkTexts) {
      // Extract file paths, tool calls, errors, and decisions
      const files = [...new Set((chunk.match(/(?:\/[\w./-]+\.\w+)/g) || []).slice(0, 10))];
      const errors = (chunk.match(/(?:error|failed|exception|ERROR)[^\n]{0,80}/gi) || []).slice(
        0,
        3
      );
      const tools = (chunk.match(/Tool:\s*\w+/g) || []).slice(0, 5);
      if (files.length) {
        keyPoints.push(`Files: ${files.join(', ')}`);
      }
      if (tools.length) {
        keyPoints.push(`Tools used: ${[...new Set(tools)].join(', ')}`);
      }
      if (errors.length) {
        keyPoints.push(`Issues: ${errors.join('; ').slice(0, 200)}`);
      }
    }
    // Combine: first/last chunks for context + extracted key points
    const contextWindow =
      fullOldText.slice(0, CHUNK_CHARS) +
      (fullOldText.length > CHUNK_CHARS * 2
        ? `\n...[${Math.round((fullOldText.length - CHUNK_CHARS * 2) / 1000)}K chars of intermediate conversation omitted]\n` +
          fullOldText.slice(-CHUNK_CHARS)
        : '\n' + fullOldText.slice(CHUNK_CHARS));
    const keyPointsSuffix =
      keyPoints.length > 0 ? '\n\n[Key points from full history]\n' + keyPoints.join('\n') : '';
    oldText = contextWindow.slice(0, CHUNK_CHARS * 2) + keyPointsSuffix;
  }

  // 注入任务快照，确保 AI 摘要包含任务进度
  let taskSnapshot = '';
  try {
    const ts = require('../tools/_taskStore');
    taskSnapshot = ts.snapshot();
  } catch {}
  const oldTextWithTasks = taskSnapshot
    ? oldText + '\n\n[Current tasks]\n' + taskSnapshot
    : oldText;

  // ── Step 4.5: 任务锚点保留 ─────────────────────────────────────────
  // 压缩会把 messages[0..splitIndex) 全部折叠进摘要。复杂任务最初的用户
  // 任务语句(第一条非 system 的 user 消息)一旦只剩摘要转述,模型常常
  // 「失忆」推不动。这里把它原文追加到摘要提示,让 LLM 生成的压缩摘要
  // 明确包含原始任务目标;同时把任务锚点作为独立消息注入压缩结果,
  // 保证压缩后模型仍能看到原始需求(而非仅二手转述)。
  const TASK_ANCHOR_MAX_CHARS = 1500;
  let taskAnchorText = '';
  let taskAnchorMessage = null;
  {
    const anchorMsg = messages.find(
      (m) => m && m.role === 'user' && !_isToolResult(m) && typeof m.content === 'string'
    );
    if (anchorMsg && String(anchorMsg.content).trim()) {
      const raw = String(anchorMsg.content).trim();
      taskAnchorText =
        raw.length > TASK_ANCHOR_MAX_CHARS ? raw.slice(0, TASK_ANCHOR_MAX_CHARS) + '…' : raw;
      taskAnchorMessage = {
        role: 'user',
        content: `<original_task>\nThis is the ORIGINAL task from the user. Keep working toward it even though earlier context was compressed.\n\n${taskAnchorText}\n</original_task>`,
      };
    }
  }

  let summary;
  let summarySource = 'ai'; // 'ai' | 'manual-extract' — reported in the audit row
  // 里程碑②：AI 摘要是压缩全程最长的一段（一次模型往返），发牌后条从此处开始
  // 缓慢追赶。此事件必须先于 callModelFn —— 否则长往返期间条是冻住的。
  _phase(onPhase, 'summarizing', 45);
  // 线索保全(clueVault, S1 只增不改):被折叠的正是「早期决策/约束」——只让摘要模型
  // 泛泛「保留关键信息」会稀释它们。把确定性抽取的线索作为独立段落置于摘要输入。
  // 门控 KHY_CLUE_VAULT 关 → clueDigest='' → summaryInput 与改前逐字节一致。
  const clueDigest = _clueVaultDigest(oldMessages);
  // 状态账本：固定槽位抽取（含旧账本承接），与线索台账并列注入。
  const capsuleDigest = _capsuleDigestWithCarry('', oldMessages, { taskSnapshot });
  try {
    const summaryParts = [];
    if (taskAnchorText) {
      summaryParts.push(`[Original task to preserve]\n${taskAnchorText}`);
    }
    if (clueDigest) {
      summaryParts.push(
        `[Clues that must survive compression — deterministic extract, keep them verbatim in the summary]\n${clueDigest}`
      );
    }
    if (capsuleDigest) {
      const structure = _capsuleStructureInstruction();
      summaryParts.push(
        `[State that must survive compression — deterministic capsule, keep it verbatim in the summary]` +
          `${structure ? `\n${structure}` : ''}\n${capsuleDigest}`
      );
    }
    summaryParts.push(oldTextWithTasks);
    const summaryInput = summaryParts.join('\n\n');
    const result = await callModelFn(summaryInput, { effort: 'medium', _isFollowUp: true });
    summary = result?.reply || result?.content || result;
    if (typeof summary !== 'string') {
      summary = null;
    }
  } catch (err) {
    if (logger) {
      logger.warn('[contextCompressor] AI summary failed:', err?.message);
    }
    // Fallback: manual extraction of key points
    summary = _manualExtract(slimmed);
    summarySource = 'manual-extract';
    const kerr = require('../utils/khyError').toKhyError(err, 'CONTEXT_SUMMARY_FAILED');
    _reportDegrade(
      'ai-summary-call-failed',
      `[上下文压缩] 摘要模型调用失败（${kerr.message.slice(0, 80)}），已降级为本地抽取式摘要，待折叠 ${splitIndex}/${messages.length} 条，占用 ${_pct(totalTokens, contextWindowTokens)}%`,
      {
        errorCode: kerr.code,
        splitIndex,
        messageCount: messages.length,
        usagePercent: _pct(totalTokens, contextWindowTokens),
      },
      logger,
      Date.now() - _compressStartedAt
    );
  }

  if (!summary || summary.length < MIN_AI_SUMMARY_CHARS) {
    const aiChars = typeof summary === 'string' ? summary.length : 0;
    summary = _manualExtract(slimmed);
    // Only report when the model actually answered and the answer was unusable.
    // After a thrown call the degrade line above already said it, and repeating
    // it would double-count the same failure in the audit trail.
    if (summarySource === 'ai') {
      summarySource = 'manual-extract';
      _reportDegrade(
        'ai-summary-too-short',
        `[上下文压缩] 摘要模型输出过短（${aiChars}/${MIN_AI_SUMMARY_CHARS} 字符，弱模型常见），已降级为本地抽取式摘要，待折叠 ${splitIndex}/${messages.length} 条`,
        { aiChars, minChars: MIN_AI_SUMMARY_CHARS, splitIndex, messageCount: messages.length },
        logger,
        Date.now() - _compressStartedAt
      );
    }
  }

  // ── Step 5: Build conversation bridge ──────────────────────────────
  const summaryHint = summary.slice(0, 100);
  keptMessages = buildConversationBridge(keptMessages, summaryHint);

  // ── Step 6: Assemble result ────────────────────────────────────────
  // 修复: 用 user 角色存储摘要，避免 system 角色在 messages 数组中
  // 被适配器过滤掉（Anthropic 要求 system 放在顶层参数而非 messages 中）
  // 线索台账并入摘要块(clueVault, S1 只增不改):门控关 → section='' → 内容逐字节回退。
  // 资产目录说明附在末尾（2026-11-26）：被折叠的图片/大输出已落盘到会话的
  // reports/tool-outputs/，摘要末尾写明 snapshots/ 与该目录，模型才找得回原文。
  // 注意 _withAssetFooter 必须包住**整块**摘要（含摘要正文），不能只包 reply ——
  // 否则 reply 里被模型复读回来的旧说明块会和新块各留一份。
  let summaryBody =
    `<compressed_context>\nThis is an automated summary of earlier conversation that was compressed to save context space. It is NOT a user message.\n\n${summary}${_clueLedgerSection(clueDigest)}${_capsuleSection(capsuleDigest)}\n</compressed_context>`;
  // 资产说明先落地，归档指针最后追加：_withArchiveFooter 只保留最后一个归档标记
  // 之前的内容，顺序反了会把资产说明切掉。
  summaryBody = _withAssetFooter(summaryBody, {
    sessionId,
    movedImages,
    referencedAssets,
  });
  // 被折叠原文落盘：摘要漏掉的细节可以按路径回读，而不是永久消失。
  const archivePath = _persistCompressionArchive({
    sessionId,
    mode: 'full',
    messages: oldMessages,
    splitIndex,
    summarySource,
    capsuleText: capsuleDigest,
    trigger: force ? 'manual' : 'auto',
  });
  const _quality = _applyQualityGate(summaryBody, {
    capsuleText: capsuleDigest,
    latestRequest: _latestUserRequest(oldMessages),
  });
  summaryBody = _withArchiveFooter(_quality.text, archivePath);
  if (_quality.missing.length) {
    _reportDegrade(
      'quality-gate-backfilled',
      `[上下文压缩] 质量门补齐摘要缺项：${_quality.missing.join('、')}（${splitIndex}/${messages.length} 条已折叠）`,
      { missing: _quality.missing, splitIndex, messageCount: messages.length },
      logger,
      Date.now() - _compressStartedAt,
      'warn'
    );
  }
  const summaryMessage = { role: 'user', content: summaryBody };

  // 确保角色交替：如果 keptMessages 首条也是 user，插入 assistant 桥接
  let bridgedKept = keptMessages;
  if (keptMessages.length > 0 && keptMessages[0].role === 'user') {
    bridgedKept = [
      { role: 'assistant', content: '[Context resumed from compression]' },
      ...keptMessages,
    ];
  }

  const compressed = [summaryMessage, ...bridgedKept];

  // 注入任务锚点(原始任务语句原文),确保压缩后模型仍记得任务目标。
  // 放在摘要之后、对话桥接之前;若锚点与摘要内容重复则由后续压缩自然收敛。
  if (taskAnchorMessage) {
    compressed.splice(1, 0, taskAnchorMessage);
  }

  // 注入任务快照为独立消息，确保压缩后 AI 能看到当前任务进度
  if (taskSnapshot) {
    compressed.splice(1, 0, {
      role: 'assistant',
      content: '[Active tasks — resume from here]\n' + taskSnapshot,
    });
  }

  const newTokens = compressed.reduce((sum, m) => sum + estimateTokensFn(m.content || ''), 0);

  if (logger) {
    logger.info(
      `[contextCompressor] Compressed ${messages.length} → ${compressed.length} messages, ` +
        `${totalTokens} → ${newTokens} tokens, ${strippedImageCount} images stripped`
    );
  }

  const freedTokens = totalTokens - newTokens;

  // ── A5: 更新反抖动状态 ────────────────────────────────────────────
  _lastCompressionTs = Date.now();
  const efficiency = totalTokens > 0 ? freedTokens / totalTokens : 0;
  if (efficiency < LOW_EFFICIENCY_THRESHOLD) {
    _consecutiveLowEff++;
    // 低效不是「成功」——再来一次就会触发上面的暂停分支,用户必须提前知道,
    // 否则下一轮压缩静默停摆时他只能看到占用率一路涨到 99%。
    _reportDegrade(
      'low-efficiency',
      `[上下文压缩] 压缩效率偏低，仅释放 ${_pct(freedTokens, totalTokens)}%（低于 ${Math.round(LOW_EFFICIENCY_THRESHOLD * 100)}% 视为低效），连续第 ${_consecutiveLowEff}/${MAX_CONSECUTIVE_LOW_EFF} 次${_consecutiveLowEff >= MAX_CONSECUTIVE_LOW_EFF ? '，下一轮将暂停自动压缩' : ''}`,
      {
        efficiencyPercent: _pct(freedTokens, totalTokens),
        lowEffThresholdPercent: Math.round(LOW_EFFICIENCY_THRESHOLD * 100),
        consecutiveLowEff: _consecutiveLowEff,
        maxConsecutiveLowEff: MAX_CONSECUTIVE_LOW_EFF,
        summarySource,
      },
      logger,
      Date.now() - _compressStartedAt
    );
  } else {
    _consecutiveLowEff = 0;
  }

  // Audit the successful pass. `summarySource` is the field that distinguishes a
  // real AI summary from a silent fall-back to local extraction — the two look
  // identical in the result line, but only one of them actually understood the
  // conversation.
  _audit(
    AUDIT_TOOL,
    {
      beforeTokens: totalTokens,
      afterTokens: newTokens,
      freedTokens,
      efficiencyPercent: _pct(freedTokens, totalTokens),
      messagesBefore: messages.length,
      messagesAfter: compressed.length,
      splitIndex,
      strippedImages: strippedImageCount,
      summarySource,
      // 线索保全 S1 样本计数(门控关时恒 0):台账行数,供 FEATURE-OWNERSHIP 的
      // samples.observed 从审计台账统计(clue-vault 机制毕业判据)。
      clueCount: _clueLedgerLineCount(clueDigest),
      capsuleCount: capsuleDigest
        ? capsuleDigest.split('\n').filter((l) => l.startsWith('- ')).length
        : 0,
      archivePath: archivePath || '',
      qualityGateMissing: _quality.missing.join(','),
      mode: 'full',
      // T-043: 本次压缩由「恢复后临界强压」放行时如实入账；门关/非临界不写字段，
      // 审计行与今日逐字节一致。
      ...(_resumeForce ? { resumeCriticalForce: true } : {}),
    },
    { success: true },
    Date.now() - _compressStartedAt
  );

  // Hook: PostCompact — notify after compression completes
  try {
    const hookSys = require('./domain/extensions/hooks/hookSystem');
    await hookSys.trigger('PostCompact', {
      freedTokens,
      splitIndex,
      summaryGenerated: true,
      strippedImages: strippedImageCount,
    });
  } catch {
    /* hooks optional */
  }

  // Transparency: print compaction result to terminal via the neutral UI port
  // (no reverse require to cli/aiRenderer; DESIGN-ARCH-021, Batch 2). The CLI
  // renderer self-registers on load; headless/test → silent no-op.
  require('./compactionUiPort').emitCompactionResult({
    beforeTokens: totalTokens,
    afterTokens: newTokens,
    // 真实耗时。此前硬编码 0,导致经典 REPL 的压缩结果行永远不显示耗时 ——
    // 而 AI 摘要是一次模型往返,恰恰是用户最想知道「花了多久」的那一步。
    durationMs: Math.max(0, Date.now() - _compressStartedAt),
  });

  return {
    compressed,
    summaryGenerated: true,
    freedTokens,
    splitIndex,
    strippedImages: strippedImageCount,
  };
}

// ── A4: 增量摘要更新 ────────────────────────────────────────────────

/**
 * 当消息中已存在压缩摘要时，只更新摘要而不重新全量压缩。
 * 找到现有摘要 → 提取摘要之后的新消息 → 让 LLM 增量更新摘要 → 替换旧摘要。
 *
 * @param {Array} messages
 * @param {object} opts - 同 compress() 的 opts
 * @returns {Promise<{ compressed, summaryGenerated, freedTokens, splitIndex, strippedImages }>}
 */
async function _incrementalUpdate(messages, opts) {
  const _incStartedAt = Date.now();
  const {
    estimateTokensFn,
    callModelFn,
    contextWindowTokens,
    logger,
    preserveRatioOverride,
    onPhase, // ({stage, pct}) => void — 压缩里程碑（summarizing），与 compress() 同一契约
    force, // 手动压缩旁路：与 compress() 同语义，只旁路统计门（此处仅占用阈值）
    sessionId, // 同 compress()：决定搬走的图片落在哪个 reports/tool-outputs/<sid>/
  } = opts;
  const _preserveRatio =
    typeof preserveRatioOverride === 'number' && preserveRatioOverride > 0
      ? Math.min(preserveRatioOverride, 0.7)
      : COMPRESSION_PRESERVE_RATIO;

  const noOp = {
    compressed: messages,
    summaryGenerated: false,
    freedTokens: 0,
    splitIndex: 0,
    strippedImages: 0,
  };

  // 找到摘要消息索引
  let summaryIdx = -1;
  let existingSummary = '';
  for (let i = 0; i < messages.length; i++) {
    const content = typeof messages[i].content === 'string' ? messages[i].content : '';
    if (
      content.includes('[Compressed context summary]') ||
      content.includes('[ContextCompact v2')
    ) {
      summaryIdx = i;
      existingSummary = content;
      break;
    }
  }

  if (summaryIdx < 0) {
    _reportSkip(
      'incremental-summary-not-found',
      `[上下文压缩] 跳过增量更新，${messages.length} 条消息中未找到既有摘要标记`,
      { messageCount: messages.length, mode: 'incremental' },
      logger,
      Date.now() - _incStartedAt
    );
    return noOp;
  }

  // 摘要之后的消息
  const afterSummary = messages.slice(summaryIdx + 1);
  if (afterSummary.length <= 4) {
    _reportSkip(
      'incremental-too-few-new',
      `[上下文压缩] 跳过增量更新，摘要之后仅新增 ${afterSummary.length}/${MIN_COMPRESSIBLE_MESSAGES} 条消息，不值得重算摘要`,
      {
        newMessageCount: afterSummary.length,
        minMessages: MIN_COMPRESSIBLE_MESSAGES,
        mode: 'incremental',
      },
      logger,
      Date.now() - _incStartedAt
    );
    return noOp;
  } // 太少不值得更新

  // 计算 token
  const totalTokens = messages.reduce((s, m) => s + estimateTokensFn(m.content || ''), 0);
  const usageRatio = totalTokens / contextWindowTokens;
  // T-040: 增量路径与全量路径共用同一根触发线（见 resolveCompactTriggerTokens）。
  // 门关/窗口非法/公式退化 → null → 原 70% 比例表达式，行为逐字节不变。
  const _incThreshold = resolveCompactTriggerTokens(contextWindowTokens, opts.maxOutputTokens);
  const _incBelow =
    _incThreshold == null
      ? usageRatio < COMPRESSION_TOKEN_THRESHOLD
      : totalTokens < _incThreshold;
  if (_incBelow && !force) {
    const _incParams = _incThreshold == null ? null : _compactReserveParams(opts.maxOutputTokens);
    _reportSkip(
      'incremental-below-threshold',
      _incThreshold == null
        ? `[上下文压缩] 跳过增量更新，当前占用 ${_pct(totalTokens, contextWindowTokens)}%，未达触发线 ${Math.round(COMPRESSION_TOKEN_THRESHOLD * 100)}%`
        : `[上下文压缩] 跳过增量更新，当前 ${totalTokens}/${Math.round(_incThreshold)} tokens（占用 ${_pct(totalTokens, contextWindowTokens)}%），未达触发线 ${Math.round(_incThreshold)} tokens（窗口 − 输出预留 ${_incParams.outputReserve} − 缓冲 ${_incParams.bufferTokens}）`,
      {
        totalTokens,
        usagePercent: _pct(totalTokens, contextWindowTokens),
        thresholdPercent: Math.round(COMPRESSION_TOKEN_THRESHOLD * 100),
        mode: 'incremental',
        ...(_incThreshold == null
          ? {}
          : {
              thresholdTokens: Math.round(_incThreshold),
              outputReserve: _incParams.outputReserve,
              bufferTokens: _incParams.bufferTokens,
            }),
      },
      logger,
      Date.now() - _incStartedAt
    );
    return noOp;
  }

  // 找到新增消息中的压缩分割点（保留最后 30%）
  const newMsgTokens = afterSummary.reduce((s, m) => s + estimateTokensFn(m.content || ''), 0);
  const keepCount = Math.max(4, Math.ceil(afterSummary.length * _preserveRatio));
  const compressCount = afterSummary.length - keepCount;
  if (compressCount <= MIN_INCREMENTAL_FOLD_COUNT) {
    _reportSkip(
      'incremental-nothing-to-fold',
      `[上下文压缩] 跳过增量更新，可折叠 ${compressCount}/${afterSummary.length} 条（需 >${MIN_INCREMENTAL_FOLD_COUNT} 条），占用 ${_pct(totalTokens, contextWindowTokens)}%`,
      {
        compressCount,
        newMessageCount: afterSummary.length,
        minFoldCount: MIN_INCREMENTAL_FOLD_COUNT,
        usagePercent: _pct(totalTokens, contextWindowTokens),
        mode: 'incremental',
      },
      logger,
      Date.now() - _incStartedAt,
      // 已经越过触发线却还是一条都折不动 —— 这是「压缩看起来在跑、占用却一直涨」
      // 的真实来源之一,必须按告警级别显示,不能混在普通信息里。
      'warn'
    );
    return noOp;
  }

  const toCompress = afterSummary.slice(0, compressCount);
  const toKeep = afterSummary.slice(compressCount);

  // 线索保全(clueVault, S1 只增不改):承接上一轮台账 + 本轮折叠对话的新线索。
  // 在模型调用前算好供两处用(提示词 + 替换摘要时回流);门控关 → '' → 全部逐字节回退。
  const incClueDigest = _clueVaultDigestWithCarry(existingSummary, toCompress);
  // 状态账本（增量）：旧摘要里的账本承接 + 本轮折叠对话的新状态。
  const incCapsuleDigest = _capsuleDigestWithCarry(existingSummary, toCompress, {});

  // 里程碑②（增量路径同契约）：LLM 更新摘要同样是一次模型往返，进度条不能冻住。
  _phase(onPhase, 'summarizing', 45);
  // 图片先搬盘再拼提示词（2026-11-26）：本路径过去把**原始**消息直接拼进摘要提示词，
  // base64 会顺着提示词发给模型 —— 「摘要请求不携带图片」原来只在全量路径成立。
  // 只搬图片、不截断（截断额度属压缩策略，本路径刻意不引入）。
  const {
    messages: incSlimmed,
    movedImages: incMovedImages,
  } = stripImagesForSummary(toCompress, { sessionId });
  const incReferencedAssets = _existingAssetPaths(toCompress, sessionId);
  // 用 LLM 增量更新摘要
  const newText = incSlimmed
    .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : '[non-text]'}`)
    .join('\n')
    .slice(0, INCREMENTAL_PROMPT_CHARS);

  let updatedSummary = existingSummary;
  let incrementalUpdated = false;
  if (typeof callModelFn === 'function') {
    try {
      const clueSection = incClueDigest
        ? `\n\n[本轮折叠对话的「丢了会出错」线索(确定性抽取,务必并入摘要,原文保留):]\n${incClueDigest}`
        : '';
      const capsuleStructure = incCapsuleDigest ? _capsuleStructureInstruction() : '';
      const capsuleSection = incCapsuleDigest
        ? `\n\n[本轮折叠对话的必保状态(确定性账本,务必并入摘要,原文保留):]` +
          `${capsuleStructure ? `\n${capsuleStructure}` : ''}\n${incCapsuleDigest}`
        : '';
      const prompt = `以下是已有的上下文摘要和新增的对话内容。请更新摘要，合并新信息，保留关键决策和上下文。不要重写，只增量追加重要内容。${clueSection}${capsuleSection}\n\n已有摘要:\n${existingSummary.slice(0, INCREMENTAL_PROMPT_CHARS)}\n\n新增对话:\n${newText}`;
      const result = await callModelFn(prompt, { effort: 'medium', _isFollowUp: true });
      const reply = result?.reply || result?.content || result;
      if (typeof reply === 'string' && reply.length > MIN_AI_SUMMARY_CHARS) {
        // 替换旧摘要时把台账显式回流(承接+新线索):否则上一轮台账随旧文本一起消失。
        // 资产目录说明随之重附(_withAssetFooter 幂等):不重附的话,上轮附过的说明
        // 会跟着旧摘要一起被替换掉,模型从此不知道产物在哪。
        // 同样必须包住**整块**摘要文本 —— 模型经常把旧摘要连说明块一起复读回来。
        const withLedger = `[Compressed context summary]\n${reply}${_clueLedgerSection(incClueDigest)}${_capsuleSection(incCapsuleDigest)}`;
        updatedSummary = _withAssetFooter(withLedger, {
          sessionId,
          movedImages: incMovedImages,
          referencedAssets: incReferencedAssets,
        });
        incrementalUpdated = true;
      } else {
        _reportDegrade(
          'incremental-summary-too-short',
          `[上下文压缩] 增量摘要输出过短（${typeof reply === 'string' ? reply.length : 0}/${MIN_AI_SUMMARY_CHARS} 字符），摘要保持原样，${compressCount}/${afterSummary.length} 条新消息仍被折叠但未并入摘要`,
          {
            compressCount,
            newMessageCount: afterSummary.length,
            usagePercent: _pct(totalTokens, contextWindowTokens),
            mode: 'incremental',
          },
          logger,
          Date.now() - _incStartedAt
        );
      }
    } catch (err) {
      const kerr = require('../utils/khyError').toKhyError(err, 'CONTEXT_SUMMARY_FAILED');
      // 这里曾经只写一条 logger.warn 就继续,而下游仍收到 summaryGenerated: true ——
      // 于是「摘要一个字都没变、被折叠的消息内容直接丢失」被当作压缩成功上报。
      // 折叠行为不在本次改动范围内(属压缩架构),但它绝不能再无声发生。
      _reportDegrade(
        'incremental-summary-failed',
        `[上下文压缩] 增量摘要更新失败（${kerr.message.slice(0, 80)}），摘要保持原样，${compressCount}/${afterSummary.length} 条新消息未并入，占用 ${_pct(totalTokens, contextWindowTokens)}%`,
        {
          errorCode: kerr.code,
          compressCount,
          newMessageCount: afterSummary.length,
          usagePercent: _pct(totalTokens, contextWindowTokens),
          mode: 'incremental',
        },
        logger,
        Date.now() - _incStartedAt,
        'error'
      );
    }
  }

  // 被折叠原文落盘（成败都写：即使摘要成功，模型也可能漏掉细节）。
  const archivePath = _persistCompressionArchive({
    sessionId,
    mode: 'incremental',
    messages: toCompress,
    splitIndex: summaryIdx + compressCount,
    summarySource: incrementalUpdated ? 'ai' : 'deterministic-fallback',
    capsuleText: incCapsuleDigest,
    trigger: force ? 'manual' : 'auto',
  });

  // P0 无静默丢失：模型没更新摘要时，不能再「折叠了新消息、摘要一个字没变、还报成功」。
  // 有确定性账本或归档 → 降级追加账本（细节仍可回读）；两者都没有 → 不折叠。
  let summaryDegraded = false;
  if (!incrementalUpdated) {
    if (!_noLossEnabled()) {
      /* 旧行为：仍折叠（KHY_COMPACT_NO_LOSS=0 的回退路径） */
    } else if (incCapsuleDigest || archivePath) {
      updatedSummary =
        `${existingSummary}\n\n[Compressed segment: ${compressCount} messages folded without an AI summary]\n` +
        `${incCapsuleDigest || '(no capsule content)'}`;
      updatedSummary = _withAssetFooter(updatedSummary, {
        sessionId,
        movedImages: incMovedImages,
        referencedAssets: incReferencedAssets,
      });
      incrementalUpdated = true;
      summaryDegraded = true;
      _reportDegrade(
        'incremental-deterministic-fallback',
        `[上下文压缩] 增量摘要未生成，已用确定性账本降级并入摘要，${compressCount}/${afterSummary.length} 条新消息可经归档回读`,
        {
          compressCount,
          newMessageCount: afterSummary.length,
          capsuleChars: incCapsuleDigest.length,
          hasArchive: !!archivePath,
          mode: 'incremental',
        },
        logger,
        Date.now() - _incStartedAt,
        'warn'
      );
    } else {
      _reportSkip(
        'incremental-no-loss-abort',
        `[上下文压缩] 增量摘要未生成且无账本/归档可降级，${compressCount}/${afterSummary.length} 条新消息本轮不折叠（避免静默丢失）`,
        {
          compressCount,
          newMessageCount: afterSummary.length,
          mode: 'incremental',
        },
        logger,
        Date.now() - _incStartedAt,
        'warn'
      );
      return noOp;
    }
  }
  updatedSummary = _withArchiveFooter(updatedSummary, archivePath);

  // 组装结果
  const summaryMessage = { role: 'user', content: updatedSummary };

  // 角色桥接
  let bridgedKeep = toKeep;
  if (toKeep.length > 0 && toKeep[0].role === 'user') {
    bridgedKeep = [
      { role: 'assistant', content: '[Context resumed from incremental compression]' },
      ...toKeep,
    ];
  } else if (toKeep.length > 0 && toKeep[0].role !== 'assistant') {
    bridgedKeep = [{ role: 'assistant', content: '[continued]' }, ...toKeep];
  }

  // 保留摘要之前的 system 消息
  const preSummary = messages.slice(0, summaryIdx).filter((m) => m.role === 'system');
  const compressed = [...preSummary, summaryMessage, ...bridgedKeep];

  const newTokens = compressed.reduce((s, m) => s + estimateTokensFn(m.content || ''), 0);
  const freedTokens = totalTokens - newTokens;

  if (logger) {
    logger.info(
      `[contextCompressor] 增量更新: ${messages.length} → ${compressed.length} 条, ` +
        `释放 ${freedTokens} tokens`
    );
  }

  _audit(
    AUDIT_TOOL,
    {
      beforeTokens: totalTokens,
      afterTokens: newTokens,
      freedTokens,
      efficiencyPercent: _pct(freedTokens, totalTokens),
      messagesBefore: messages.length,
      messagesAfter: compressed.length,
      newMessageTokens: newMsgTokens,
      compressCount,
      summaryUpdated: incrementalUpdated,
      clueCount: _clueLedgerLineCount(incClueDigest),
      capsuleCount: incCapsuleDigest
        ? incCapsuleDigest.split('\n').filter((l) => l.startsWith('- ')).length
        : 0,
      archivePath: archivePath || '',
      summaryDegraded,
      mode: 'incremental',
    },
    { success: true },
    Date.now() - _incStartedAt
  );

  return {
    compressed,
    summaryGenerated: true,
    freedTokens,
    splitIndex: summaryIdx + compressCount,
    strippedImages: 0,
  };
}

// ── A5: Session 恢复标记 API ────────────────────────────────────────

/**
 * 标记 session 刚恢复，下次 compress() 调用将跳过一次（T-043：占用已达触发线时改为
 * 按 force 语义当场强压，见 KHY_COMPACT_RESUME_CRITICAL_FORCE；一次性语义不变）。
 */
function markSessionResumed() {
  _sessionJustResumed = true;
}

/**
 * 重置反抖动状态（测试用）。
 */
function resetAntiJitter() {
  _lastCompressionTs = 0;
  _consecutiveLowEff = 0;
  _sessionJustResumed = false;
}

// ── Manual extraction fallback ──────────────────────────────────────────

/**
 * Extract key information when AI summary is unavailable.
 * Takes the last user message and recent assistant decisions.
 *
 * @param {Array} messages
 * @returns {string}
 */
function _manualExtract(messages) {
  const parts = [];
  let lastUserContent = null;

  for (const msg of messages) {
    if (msg.role === 'user' && typeof msg.content === 'string') {
      lastUserContent = msg.content;
    }
    if (msg.role === 'assistant' && typeof msg.content === 'string') {
      // Extract first sentence as a decision point
      const firstSentence = msg.content.split(/[。.!！?\n]/)[0];
      if (firstSentence && firstSentence.length > 10 && firstSentence.length < 200) {
        parts.push(firstSentence);
      }
    }
  }

  if (lastUserContent) {
    const trimmed =
      lastUserContent.length > 300 ? lastUserContent.slice(0, 300) + '...' : lastUserContent;
    parts.unshift(`Last user request: ${trimmed}`);
  }

  if (parts.length === 0) {
    return 'Previous conversation context was compressed. Details are no longer available.';
  }

  // 兜底注入任务快照
  try {
    const ts = require('../tools/_taskStore');
    const s = ts.snapshot();
    if (s) {
      parts.push('[Active tasks]\n' + s);
    }
  } catch {}

  return parts.slice(0, 5).join('\n');
}

// ── Cycle Boundary (B7 — DeepSeek-TUI alignment) ──────────────────────────

/**
 * Cycle boundary threshold in tokens.
 * When active context exceeds this, trigger a full cycle reset with carry-forward.
 * Default: 192K tokens (configurable via KHY_CYCLE_THRESHOLD_TOKENS).
 */
const CYCLE_THRESHOLD_TOKENS = parseInt(process.env.KHY_CYCLE_THRESHOLD_TOKENS, 10) || 192_000;

/**
 * Max carry-forward briefing budget in tokens (~4 chars per token).
 */
const CARRY_FORWARD_BUDGET_TOKENS = 4000;

/**
 * Trigger a cycle boundary: archive the current session and start fresh
 * with a 3-layer carry-forward.
 *
 * Layer 1 (auto-preserved): system prompt, workspace, todos, working set
 * Layer 2 (model-curated briefing): decisions + constraints + hypotheses (≤budget)
 * Layer 3 (archive): full previous cycle saved as JSONL on disk
 *
 * @param {Array} messages - Current conversation messages
 * @param {object} opts
 * @param {function} opts.estimateTokensFn - Token estimator
 * @param {function} [opts.callModelFn]     - AI summarizer
 * @param {string}  [opts.archiveDir]       - Where to save cycle archive
 * @returns {Promise<{ messages: Array, cycleTriggered: boolean, archivePath: string|null }>}
 */
async function triggerCycleBoundary(messages, opts) {
  const { estimateTokensFn, callModelFn, archiveDir } = opts;

  const totalTokens = messages.reduce(
    (sum, m) =>
      sum +
      estimateTokensFn(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')),
    0
  );

  if (totalTokens < CYCLE_THRESHOLD_TOKENS) {
    return { messages, cycleTriggered: false, archivePath: null };
  }

  // Layer 1: Auto-preserved (system messages)
  const systemMessages = messages.filter((m) => m.role === 'system');

  // Layer 1b: Last user message (the goal)
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');

  // Layer 2: Model-curated briefing
  let briefing = '';
  const budgetChars = CARRY_FORWARD_BUDGET_TOKENS * 4;
  if (typeof callModelFn === 'function') {
    try {
      const transcript = messages
        .filter((m) => m.role !== 'system')
        .map(
          (m) =>
            `[${m.role}] ${typeof m.content === 'string' ? m.content.slice(0, 300) : '[non-text]'}`
        )
        .join('\n')
        .slice(0, 12000);
      const briefingPrompt = `Summarize the key decisions, constraints, hypotheses, and open questions from this session in ≤${budgetChars} characters. Focus on what matters for continuing the task.\n\n${transcript}`;
      const result = await callModelFn(briefingPrompt, { effort: 'low', _isFollowUp: true });
      briefing = typeof result?.reply === 'string' ? result.reply.slice(0, budgetChars) : '';
    } catch {
      /* fallback to manual */
    }
  }
  if (!briefing) {
    // Manual extraction: last 3 assistant messages summarized
    const assistantMsgs = messages.filter((m) => m.role === 'assistant');
    briefing = assistantMsgs
      .slice(-3)
      .map((m) => {
        const text = typeof m.content === 'string' ? m.content : '';
        return text.split(/[。.!！?\n]/)[0]?.slice(0, 200) || '';
      })
      .filter(Boolean)
      .join('; ')
      .slice(0, budgetChars);
  }

  // 线索保全(clueVault, S1 只增不改):L2 briefing 在无 callModelFn(aiChatCore 3967 即
  // 此形)或模型失败时会退化为「最近 3 条 assistant 首句」——决策与约束正是这样丢的。
  // 确定性台账作为保底追加(两条路径都追加:模型策展是尽力而为,确定性是兜底保证)。
  // 门控关 → '' → briefing 逐字节回退。
  const cycleClueDigest = _clueVaultDigest(messages);
  if (cycleClueDigest) {
    briefing = briefing ? `${briefing}\n\n${cycleClueDigest}` : cycleClueDigest;
  }
  // 状态账本同样兜底：无 callModelFn 时 briefing 只有「最近 3 条 assistant 首句」，
  // 目标/约束/未决/下一步正是这样丢的。
  const cycleCapsule = _capsuleDigestWithCarry('', messages, {});
  if (cycleCapsule) {
    briefing = briefing ? `${briefing}\n\n${cycleCapsule}` : cycleCapsule;
  }

  // Layer 3: Archive to disk
  let archivePath = null;
  if (archiveDir) {
    try {
      const fs = require('fs');
      const path = require('path');
      fs.mkdirSync(archiveDir, { recursive: true });
      archivePath = path.join(archiveDir, `cycle_${Date.now()}.jsonl`);
      const lines = messages.map((m) => JSON.stringify(m)).join('\n');
      fs.writeFileSync(archivePath, lines, 'utf-8');
    } catch {
      /* archive is best-effort */
    }
  }

  // Build new message array
  const newMessages = [
    ...systemMessages,
    {
      role: 'system',
      content: `<cycle_boundary timestamp="${Date.now()}">\nPrevious session context was archived. Key carry-forward:\n\n${briefing || 'No briefing available.'}\n</cycle_boundary>`,
    },
  ];
  if (lastUser) {
    newMessages.push(lastUser);
  }

  return { messages: newMessages, cycleTriggered: true, archivePath };
}

// ── Working-Set Aware Pinning (B8 — DeepSeek-TUI alignment) ────────────

/**
 * Error patterns that indicate messages worth preserving during compression.
 */
const ERROR_PIN_PATTERNS =
  /\b(error|Error|ERROR|panic|PANIC|FAIL|fail|exception|Exception|diff --git|fatal|segfault)\b/;

/**
 * Check if a message mentions files from the working set.
 *
 * @param {object} msg - Message object
 * @param {Set<string>|Array<string>} workingSet - File paths in the working set
 * @returns {boolean}
 */
function _isWorkingSetMention(msg, workingSet) {
  if (!workingSet || !msg) {
    return false;
  }
  const content = typeof msg.content === 'string' ? msg.content : '';
  if (!content) {
    return false;
  }
  const paths = workingSet instanceof Set ? workingSet : new Set(workingSet);
  for (const p of paths) {
    if (content.includes(p)) {
      return true;
    }
    // Also match basename (split on both separators for cross-platform paths)
    const basename = p.split(/[\\/]/).pop();
    if (basename && basename.length > 2 && content.includes(basename)) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a message contains error/patch content worth preserving.
 */
function _isErrorMessage(msg) {
  if (!msg) {
    return false;
  }
  const content = typeof msg.content === 'string' ? msg.content : '';
  return ERROR_PIN_PATTERNS.test(content);
}

/**
 * Deduplicate tool results: keep the latest full result per tool+params hash,
 * replace earlier identical calls with a one-liner summary.
 *
 * @param {Array} messages - Full message array
 * @returns {Array} Deduplicated messages
 */
function deduplicateToolResults(messages) {
  // Track tool result hashes: hash → last index
  const seen = new Map(); // hash → { index, summary }
  const toReplace = new Map(); // index → replacement content

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!_isToolResult(msg)) {
      continue;
    }
    // Extract fingerprint: for structured content, use tool_result block text
    let content;
    if (Array.isArray(msg.content)) {
      content = msg.content
        .filter((b) => b && b.type === 'tool_result')
        .map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content || '')))
        .join('\n');
    } else {
      content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || '');
    }
    // Use first 200 chars as fingerprint (enough to distinguish different results)
    const fingerprint = content.slice(0, 200);
    if (seen.has(fingerprint)) {
      // Replace the earlier occurrence with a one-liner
      const prev = seen.get(fingerprint);
      toReplace.set(prev.index, `[duplicate tool result — see later occurrence]`);
    }
    seen.set(fingerprint, { index: i, summary: content.slice(0, 80) });
  }

  if (toReplace.size === 0) {
    return messages;
  }

  return messages.map((msg, i) => {
    if (!toReplace.has(i)) {
      return msg;
    }
    const replacementText = toReplace.get(i);
    // For structured content (Array<ContentBlock>), replace each tool_result
    // block's inner content while preserving tool_use_id pairing.
    if (Array.isArray(msg.content)) {
      const newContent = msg.content.map((block) => {
        if (block && block.type === 'tool_result') {
          return { ...block, content: replacementText };
        }
        return block;
      });
      return { ...msg, content: newContent };
    }
    return { ...msg, content: replacementText };
  });
}

/** pin split 的最大回退比例：分割点最多前移 splitIdx × ratio，避免几乎不压缩。 */
const PIN_SPLIT_MAX_ROLLBACK_RATIO = 0.5;

/**
 * Enhanced split point that accounts for working-set and error pinning.
 * Messages matching working-set paths or error patterns are "pinned" and
 * should not be compressed away.
 *
 * 2026-12-09：加了最大回退比例（默认 50%）。原实现一路回溯到最早一条 pin，
 * 长会话里第一条报错会把分割点拉到 1，压缩几乎不发生（因此一直零调用方）。
 * 比例 0 = 完全不回退；1 = 旧行为。
 *
 * @param {Array} messages
 * @param {number} splitIdx - Original split index from findCompressSplitPoint
 * @param {Set<string>|Array<string>} [workingSet]
 * @param {object} [opts]
 * @param {number} [opts.maxRollbackRatio=PIN_SPLIT_MAX_ROLLBACK_RATIO] - 0..1
 * @returns {number} Adjusted split index (potentially lower to protect pinned messages)
 */
function adjustSplitForPins(messages, splitIdx, workingSet, opts = {}) {
  const rawRatio = Number(opts.maxRollbackRatio);
  const ratio = Number.isFinite(rawRatio)
    ? Math.max(0, Math.min(1, rawRatio))
    : PIN_SPLIT_MAX_ROLLBACK_RATIO;
  const floor = Math.max(1, splitIdx - Math.floor(splitIdx * ratio));

  // Walk backward from splitIdx, but never past the rollback floor.
  let adjusted = splitIdx;
  for (let i = splitIdx - 1; i >= floor; i--) {
    const msg = messages[i];
    if (_isWorkingSetMention(msg, workingSet) || _isErrorMessage(msg)) {
      adjusted = i; // protect this message by lowering split
    }
  }
  return adjusted;
}

// ── A1: 统一角色交替守卫 ──────────────────────────────────────────

/**
 * 确保消息数组严格遵循 user/assistant 交替规则。
 * 统一替代所有散落的手动桥接修复。
 *
 * 规则：
 * 1. 开头的 system 消息保持不变
 * 2. 对话部分必须以 user 开始
 * 3. user/assistant 严格交替
 * 4. tool 消息前面必须有 assistant
 * 5. 连续同角色中间插入占位消息
 *
 * @param {Array} messages
 * @returns {Array} 修复后的消息数组
 */
function enforceRoleAlternation(messages) {
  if (!messages || messages.length === 0) {
    return messages;
  }

  // 分离开头的 system 消息
  let sysEnd = 0;
  while (sysEnd < messages.length && messages[sysEnd].role === 'system') {
    sysEnd++;
  }
  const systemMsgs = messages.slice(0, sysEnd);
  const conversation = messages.slice(sysEnd);

  if (conversation.length === 0) {
    return messages;
  }

  const fixed = [];

  for (let i = 0; i < conversation.length; i++) {
    const cur = conversation[i];
    const curRole = String(cur.role || '').toLowerCase();

    // 跳过无效消息
    if (!curRole) {
      continue;
    }

    // 将 system/tool 角色归一化
    let effectiveRole = curRole;
    if (curRole === 'system') {
      effectiveRole = 'user';
    }
    if (curRole === 'tool') {
      effectiveRole = 'user';
    }

    const prev = fixed[fixed.length - 1];
    const prevRole = prev ? String(prev.role || '').toLowerCase() : null;
    // tool 也被 _buildStructuredMessages 转为 user，这里用 effective 判断
    const prevEffective = prevRole === 'system' ? 'user' : prevRole === 'tool' ? 'user' : prevRole;

    if (fixed.length === 0) {
      // 对话必须以 user 开头
      if (effectiveRole !== 'user') {
        fixed.push({ role: 'user', content: '[continued]' });
      }
    } else if (prevEffective === effectiveRole) {
      // 连续同角色，插入占位
      if (effectiveRole === 'user') {
        fixed.push({ role: 'assistant', content: '[continued]' });
      } else {
        fixed.push({ role: 'user', content: '[continued]' });
      }
    }

    fixed.push(cur);
  }

  return [...systemMsgs, ...fixed];
}

// ── Exports ─────────────────────────────────────────────────────────────

module.exports = {
  compress,
  findCompressSplitPoint,
  slimForCompression,
  stripImagesForSummary,
  stripBase64,
  buildConversationBridge,
  enforceRoleAlternation,
  // A4+A5: 增量摘要 + 反抖动
  markSessionResumed,
  resetAntiJitter,
  // B7: Cycle Boundary
  triggerCycleBoundary,
  CYCLE_THRESHOLD_TOKENS,
  CARRY_FORWARD_BUDGET_TOKENS,
  // B8: Enhanced pinning & deduplication
  deduplicateToolResults,
  adjustSplitForPins,
  // Constants (for testing / override)
  COMPRESSION_TOKEN_THRESHOLD,
  COMPRESSION_PRESERVE_RATIO,
  MIN_COMPRESSION_FRACTION,
  TOOL_ROUND_RETAIN_COUNT,
  IMAGE_DATA_ESTIMATE_CHARS,
  MAX_TOOL_RESULT_CHARS,
  COMPRESSION_COOLDOWN_MS,
  LOW_EFFICIENCY_THRESHOLD,
  MAX_CONSECUTIVE_LOW_EFF,
  MIN_COMPRESSIBLE_MESSAGES,
  MIN_AI_SUMMARY_CHARS,
  BASE64_DATA_RE,
  // T-040: effective window 阈值数学（无窗口信息 → null → 调用方退化 70% 比例）
  computeOutputReserveTokens,
  computeBufferTokens,
  computeEffectiveWindowTokens,
  resolveCompactTriggerTokens,
  COMPACT_OUTPUT_RESERVE_CAP,
  COMPACT_BUFFER_TOKENS_DEFAULT,
  // T-041: 错误结果保留
  isErrorToolResultMessage,
  ERROR_TOOL_RESULT_CHARS,
  // Transparency layer, shared with khyUpgradeRuntime so the compression chain
  // reports every skip/degrade through one seam instead of two divergent ones.
  reportCompactionSkip: _reportSkip,
  reportCompactionDegrade: _reportDegrade,
  auditCompaction: _audit,
  AUDIT_TOOL,
  AUDIT_TOOL_SKIP,
  AUDIT_TOOL_DEGRADE,
  _internals: { _notice, _pct },
};
