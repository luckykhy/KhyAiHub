'use strict';

/**
 * contextMicrocompact.js — 微压缩档纯叶子（T-039，对标 zai-org/ZCode compact/microcompact.ts）。
 *
 * 把旧工具结果的内容在本地换成占位符（零模型调用省 token），保角色 / 工具 ID / 结构：
 *   - 按「产生该工具结果的 assistant 工具调用轮次」分组，孤儿结果自成组；
 *   - 最老组先清，保留最近 N 组（默认 5，≥1）；
 *   - 触发双路：token 压力（估算 ≥ 阈值）与闲时（最后助手完成超过配置分钟数，默认 60），
 *     由调用方编排（contextCompressor.compress），本叶子只提供纯判定函数；
 *   - 最小节省（默认 256 token）不满足 → 原样返回并报 below_min_savings；
 *   - 白名单工具（ZCode 九件 + 本仓对等）；未知工具名一律不清（保守）；
 *   - 错误结果默认不清（clearErrorResults 显式开才清）、媒体块不清、已清的不重清。
 *
 * 纯度契约：零 IO、确定性、不 mutate 入参。
 *   - token 估算由调用方注入 estimateTokensFn（这是「IO 由调用方注入」的主接缝；
 *     readContent 为可选第二接缝，供未来把工具结果正文存到会话文件外的调用方注入，
 *     缺省用消息内联字符串，本仓当前所有路径都走缺省）；
 *   - env 读取同样由调用方以 opts.env 注入（compress 传 process.env），叶子自身不碰
 *     process.env —— 这是它可被逐字节确定性单测的前提。
 * 刻意不 require contextCompressor（它 require 本叶子，回引即循环依赖）；
 * base64 媒体检测因此在本文件内自带同形正则而非复用其导出。
 */

const envFlagEnabled = require('../utils/envFlagEnabled');

// ── Constants ───────────────────────────────────────────────────────────

const MICROCOMPACT_PLACEHOLDER = '[旧工具结果已清除]';
const DEFAULT_KEEP_RECENT_GROUPS = 5;
const DEFAULT_MIN_SAVINGS_TOKENS = 256;
const DEFAULT_IDLE_MINUTES = 60;

// 白名单：zai-org/ZCode microcompact 的九件 + 本仓 src/tools/ 的对等注册名
// （读取 / 编辑 / shell / web / git-只读 家族，小写比对）。清单外工具的结果
// 一律保留 —— 微压缩的代价是「正文不可再读」，宁可少省不可误清。
const DEFAULT_CLEARABLE_TOOLS = new Set([
  // zai-org/ZCode 对等
  'read',
  'bash',
  'grep',
  'glob',
  'webfetch',
  'websearch',
  'edit',
  'write',
  'applypatch',
  // 本仓对等
  'readfile',
  'fileread',
  'writefile',
  'filewrite',
  'editfile',
  'fileedit',
  'multiedit',
  'replaceatlocation',
  'listdir',
  'search',
  'cmd',
  'shellcommand',
  'powershell',
  'httprequest',
  'datafetch',
  'gitdiff',
  'gitlog',
  'gitstatus',
  'gitblame',
  'gitbranch',
]);

// KHY 嵌入式工具结果消息头（toolUseLoopHelpers._buildToolResultMessage 的产物
// 与 aiChatCore 旧链路的 '[Tool Result]' 变体）。
const TOOL_RESULTS_HEADER = '[Tool execution results]';
const TOOL_RESULT_LEGACY_HEADER = '[Tool Result]';

// 条目头两种形态：
//   A) `Tool: <name> [tool_use_id=<id>]` 整行（toolUseLoopHelpers 结构化链路；
//      dedup/loop-detected/auto-verify 变体会在行尾追加单个括号状态段，同属条目头）
//   B) `[Tool:<name>]...` 行首前缀（aiChatCore 旧链路，正文可跟在同一行）
const TOOL_ENTRY_LINE_RE =
  /^Tool:\s*([A-Za-z0-9_.\-]{1,64})(?:\s*\[tool_use_id=([^\]]+)\])?(?:\s*\((?:SKIPPED|BLOCKED|auto-verify)[^)]*\))?\s*$/;
const TOOL_ENTRY_INLINE_RE = /^\[Tool:([A-Za-z0-9_.\-]{1,64})\](?:\s*\[tool_use_id=([^\]]+)\])?/;

const TOOL_USE_ID_ANYWHERE_RE = /\[tool_use_id=([^\]]+)\]/g;

// 与 contextCompressor.BASE64_DATA_RE 同形（见头注：回引即循环依赖）。
// 长度阈值 100 与彼处一致，避免把短 base64 串误判成媒体。
const MEDIA_DATA_URL_RE = /data:([^;]+);base64,[A-Za-z0-9+/=]{100,}/;
const MEDIA_BLOCK_TYPES = new Set(['image', 'audio', 'video', 'document']);

// ── env（由调用方注入的 env 对象读取；叶子不碰 process.env） ─────────────

function _intFromEnv(env, key, fallback, { min = 0 } = {}) {
  const raw = Number(env && env[key]);
  if (!Number.isFinite(raw) || raw < min) {
    return fallback;
  }
  return Math.floor(raw);
}

function _boolFromEnv(env, key, fallback) {
  return envFlagEnabled(env && env[key], fallback);
}

function resolveOptions(opts = {}) {
  const env = opts.env || {};
  return {
    estimateTokensFn:
      typeof opts.estimateTokensFn === 'function'
        ? opts.estimateTokensFn
        : (text) => Math.ceil((text || '').length / 4),
    readContent:
      typeof opts.readContent === 'function' ? opts.readContent : null,
    whitelist:
      opts.whitelist instanceof Set
        ? new Set([...opts.whitelist].map((t) => String(t).toLowerCase()))
        : new Set(
            Array.isArray(opts.whitelist)
              ? opts.whitelist.map((t) => String(t).toLowerCase())
              : DEFAULT_CLEARABLE_TOOLS
          ),
    // keepRecentGroups 钳到 ≥1：保留「最近一组」是不可再退的底线，0 = 全清会
    // 让模型失去最后一个可对照的工具上下文。
    keepRecentGroups: Math.max(
      1,
      opts.keepRecentGroups != null
        ? Math.floor(Number(opts.keepRecentGroups) || DEFAULT_KEEP_RECENT_GROUPS)
        : _intFromEnv(env, 'KHY_MICROCOMPACT_KEEP_GROUPS', DEFAULT_KEEP_RECENT_GROUPS, { min: 1 })
    ),
    minSavingsTokens: Math.max(
      0,
      opts.minSavingsTokens != null
        ? Math.floor(Number(opts.minSavingsTokens) || DEFAULT_MIN_SAVINGS_TOKENS)
        : _intFromEnv(env, 'KHY_MICROCOMPACT_MIN_SAVINGS', DEFAULT_MIN_SAVINGS_TOKENS)
    ),
    clearErrorResults:
      opts.clearErrorResults != null
        ? !!opts.clearErrorResults
        : _boolFromEnv(env, 'KHY_MICROCOMPACT_CLEAR_ERRORS', false),
    placeholder:
      typeof opts.placeholder === 'string' && opts.placeholder
        ? opts.placeholder
        : MICROCOMPACT_PLACEHOLDER,
    env,
  };
}

// ── Message classification ──────────────────────────────────────────────

function _textContent(msg, readContent) {
  if (readContent) {
    const v = readContent(msg);
    return typeof v === 'string' ? v : '';
  }
  return msg && typeof msg.content === 'string' ? msg.content : '';
}

/** assistant 发起工具调用的消息（OpenAI tool_calls / legacy function_call / Anthropic tool_use 块 / 文本 <tool_call>）。 */
function isToolCallMessage(msg) {
  if (!msg) {
    return false;
  }
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    return true;
  }
  if (msg.function_call) {
    return true;
  }
  if (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'tool_use')) {
    return true;
  }
  return typeof msg.content === 'string' && msg.content.includes('<tool_call>');
}

/** 工具结果消息：role tool/function、Anthropic tool_result 块、或 KHY 嵌入式文本头。 */
function isResultMessage(msg, readContent) {
  if (!msg) {
    return false;
  }
  if (msg.role === 'tool' || msg.role === 'function') {
    return true;
  }
  if (Array.isArray(msg.content) && msg.content.some((b) => b && b.type === 'tool_result')) {
    return true;
  }
  const text = _textContent(msg, readContent);
  return text.includes(TOOL_RESULTS_HEADER) || text.includes(TOOL_RESULT_LEGACY_HEADER);
}

/** 收集 assistant 调用消息的 {id, name}（id 用于配对结果，name 用于白名单兜底）。 */
function _callsOf(msg) {
  const calls = [];
  if (!msg) {
    return calls;
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc) {
        continue;
      }
      calls.push({ id: tc.id || null, name: (tc.function && tc.function.name) || tc.name || null });
    }
  }
  if (msg.function_call) {
    calls.push({ id: msg.function_call.id || null, name: msg.function_call.name || null });
  }
  if (Array.isArray(msg.content)) {
    for (const b of msg.content) {
      if (b && b.type === 'tool_use') {
        calls.push({ id: b.id || null, name: b.name || null });
      }
    }
  }
  // 文本 <tool_call> 形态：尽力抽 name，抽不到就空（白名单判定落在结果条目头）。
  const text = typeof msg.content === 'string' ? msg.content : '';
  if (text.includes('<tool_call>') && calls.length === 0) {
    const m = text.match(/<tool_call>\s*\{?"?name"?\s*[:=]\s*"?([A-Za-z0-9_.\-]{1,64})"?/);
    if (m) {
      calls.push({ id: null, name: m[1] });
    }
  }
  return calls;
}

/** 单条消息里的媒体信号：图像等块类型，或正文里的 base64 data URL。 */
function _hasMediaSignal(msg, block, text) {
  if (block && MEDIA_BLOCK_TYPES.has(block.type)) {
    return true;
  }
  if (
    block &&
    Array.isArray(block.content) &&
    block.content.some((b) => b && MEDIA_BLOCK_TYPES.has(b.type))
  ) {
    return true;
  }
  return typeof text === 'string' && MEDIA_DATA_URL_RE.test(text);
}

/**
 * 把一条结果消息拆成可清条目。
 * 返回条目形如：
 *   { kind: 'whole'|'entry'|'block', blockIndex, callId, name, bodyStart, bodyEnd,
 *     body, isError, hasMedia, alreadyCleared }
 * kind='whole'  role=tool/function 的整段正文（工具 ID 挂在消息字段上，替换正文即可）
 * kind='entry'  KHY 嵌入式文本里的单个 `Tool: X` 条目正文（char 偏移，替换保住条目头）
 * kind='block'  Anthropic tool_result 块的字符串 content（替换块 content，保 tool_use_id）
 */
function _entriesOf(msg, messageIndex, readContent) {
  const entries = [];

  if (msg.role === 'tool' || msg.role === 'function') {
    const text = _textContent(msg, readContent);
    if (!text || text === MICROCOMPACT_PLACEHOLDER) {
      return entries;
    }
    entries.push({
      kind: 'whole',
      messageIndex,
      blockIndex: null,
      callId: msg.tool_call_id || msg.tool_use_id || null,
      name: msg.name || null,
      bodyStart: 0,
      bodyEnd: text.length,
      body: text,
      isError: _messageLevelError(msg),
      hasMedia: _hasMediaSignal(msg, null, text),
      alreadyCleared: false,
    });
    return entries;
  }

  if (Array.isArray(msg.content)) {
    msg.content.forEach((block, blockIndex) => {
      if (!block || block.type !== 'tool_result') {
        return;
      }
      // 块 content 为数组（Anthropic 多块形态）时视作不透明体不清 —— 拆块替换会
      // 改变块结构，收益不值风险。
      if (!block.content || typeof block.content !== 'string') {
        return;
      }
      const text = block.content;
      if (!text || text === MICROCOMPACT_PLACEHOLDER) {
        return;
      }
      entries.push({
        kind: 'block',
        messageIndex,
        blockIndex,
        callId: block.tool_use_id || null,
        name: null,
        bodyStart: null,
        bodyEnd: null,
        body: text,
        isError: block.is_error === true || block.isError === true || _messageLevelError(msg),
        hasMedia: _hasMediaSignal(msg, block, text),
        alreadyCleared: false,
      });
    });
    return entries;
  }

  const text = _textContent(msg, readContent);
  if (!text) {
    return entries;
  }
  const isKhy = text.includes(TOOL_RESULTS_HEADER) || text.includes(TOOL_RESULT_LEGACY_HEADER);
  if (!isKhy) {
    return entries;
  }
  // KHY 嵌入式文本：逐条目扫描。条目 = 条目头行（或行首前缀）到下一个条目头之前。
  const lines = text.split('\n');
  let offset = 0;
  let current = null; // { name, callId, headerEnd (abs), startIndex (abs) }
  const flush = (endAbs) => {
    if (!current) {
      return;
    }
    const body = text.slice(current.headerEnd, endAbs);
    if (body.trim()) {
      entries.push({
        kind: 'entry',
        messageIndex,
        blockIndex: null,
        callId: current.callId,
        name: current.name,
        bodyStart: current.headerEnd,
        bodyEnd: endAbs,
        body,
        isError: _entryBodyIsError(body),
        hasMedia: MEDIA_DATA_URL_RE.test(body),
        alreadyCleared: body === MICROCOMPACT_PLACEHOLDER,
      });
    }
    current = null;
  };
  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = offset + line.length;
    offset = lineEnd + 1; // +1 for the split-away '\n'
    const mLine = TOOL_ENTRY_LINE_RE.exec(line);
    const mInline = mLine ? null : TOOL_ENTRY_INLINE_RE.exec(line);
    if (mLine || mInline) {
      flush(lineStart);
      const name = mLine ? mLine[1] : mInline[1];
      const callId = mLine ? mLine[2] : mInline[2];
      current = {
        name,
        callId: callId || null,
        headerEnd: mLine ? lineEnd : lineStart + mInline[0].length,
      };
    }
  }
  flush(text.length);
  return entries;
}

/** 消息级错误信号（T-041 同族判据）：isError / is_error / exitCode≠0 / error 字段非空。 */
function _messageLevelError(msg) {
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
  if (msg.error !== undefined && msg.error !== null && msg.error !== '') {
    return true;
  }
  return false;
}

/** KHY 条目正文的错误启发：首行 `Error: ...` 或 `[ERROR:code] ...`（_buildToolResultMessage 失败分支的两种产出形态）。 */
function _entryBodyIsError(body) {
  const firstLine = (body || '').split('\n').find((l) => l.trim());
  if (!firstLine) {
    return false;
  }
  return /^\s*(\[ERROR:[^\]]*\]|Error:)/.test(firstLine);
}

// ── Grouping ────────────────────────────────────────────────────────────

/**
 * 按「产生该工具结果的 assistant 工具调用轮次」分组（孤儿结果自成组）。
 * 组序 = 组首消息在数组中的位置（最老在前）。
 *
 * @returns {{ groups: Array, orphanGroupCount: number, resultEntryCount: number }}
 *   group: { startIndex, messageIndices, callIds: Set, idToName: Map, toolNames: string[],
 *            results: entries[], orphan: boolean }
 */
function groupToolResults(messages, opts = {}) {
  const readContent = typeof opts.readContent === 'function' ? opts.readContent : null;
  const groups = [];
  let current = null;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (isToolCallMessage(msg)) {
      const calls = _callsOf(msg);
      current = {
        startIndex: i,
        messageIndices: [i],
        callIds: new Set(calls.map((c) => c.id).filter(Boolean)),
        idToName: new Map(calls.filter((c) => c.id && c.name).map((c) => [c.id, c.name])),
        toolNames: [...new Set(calls.map((c) => c.name).filter(Boolean))],
        results: [],
        orphan: false,
      };
      groups.push(current);
      continue;
    }
    if (isResultMessage(msg, readContent)) {
      const entries = _entriesOf(msg, i, readContent);
      const ids = [...new Set(entries.map((e) => e.callId).filter(Boolean))];
      let attach = null;
      if (current && ids.length && ids.some((id) => current.callIds.has(id))) {
        attach = current; // id 配对优先：跨过中间文本也能归组
      } else if (current && current.messageIndices[current.messageIndices.length - 1] === i - 1) {
        attach = current; // 紧邻归组：结果连续跟在调用轮次后（KHY 文本协议的常态）
      }
      if (attach) {
        attach.messageIndices.push(i);
        for (const e of entries) {
          if (!e.name && e.callId && attach.idToName.has(e.callId)) {
            e.name = attach.idToName.get(e.callId);
          }
          attach.results.push(e);
        }
      } else {
        const orphan = {
          startIndex: i,
          messageIndices: [i],
          callIds: new Set(ids),
          idToName: new Map(),
          toolNames: [],
          results: entries,
          orphan: true,
        };
        groups.push(orphan);
        current = null; // 孤儿断链：其后无 id 的结果不能再赖给更早的调用轮次
      }
      continue;
    }
    // 其它消息（普通 user/assistant 文本）关闭当前调用轮次
    current = null;
  }

  const resultEntryCount = groups.reduce((s, g) => s + g.results.length, 0);
  return {
    groups,
    orphanGroupCount: groups.filter((g) => g.orphan).length,
    resultEntryCount,
  };
}

// ── Trigger evaluation（纯判定，编排方调用） ─────────────────────────────

/**
 * token 压力触发：估算已用 token ≥ 阈值。阈值来自 T-040 的 effective window 数学，
 * 由编排方（compress）算好传入；本函数不做窗口运算。
 * 阈值缺席/非法（null/undefined/≤0）= 无窗口信息 → 恒不触发（不许拿 0 当阈值抢跑）。
 */
function evaluateTokenPressure({ totalTokens, thresholdTokens } = {}) {
  const used = Number(totalTokens);
  const threshold = Number(thresholdTokens);
  if (!Number.isFinite(used) || !Number.isFinite(threshold) || threshold <= 0) {
    return { triggered: false, reason: null };
  }
  const triggered = used >= threshold;
  return { triggered, reason: triggered ? 'token-pressure' : null };
}

/**
 * 闲时触发：最后助手完成时间距今超过 idleMinutes（默认 60）。
 * lastAssistantCompletedAt 缺席 → 恒不触发（编排方没接线时不产生行为）。
 */
function evaluateIdleTrigger({ lastAssistantCompletedAt, nowMs, idleMinutes, env } = {}) {
  const minutes =
    idleMinutes != null
      ? Math.max(1, Math.floor(Number(idleMinutes) || DEFAULT_IDLE_MINUTES))
      : _intFromEnv(env, 'KHY_MICROCOMPACT_IDLE_MINUTES', DEFAULT_IDLE_MINUTES, { min: 1 });
  const last = Number(lastAssistantCompletedAt);
  if (!Number.isFinite(last) || last <= 0) {
    return { triggered: false, reason: null, idleMinutes: minutes };
  }
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const idleMs = Math.max(0, now - last);
  const triggered = idleMs >= minutes * 60_000;
  return {
    triggered,
    reason: triggered ? 'idle' : null,
    idleMs,
    idleMinutes: minutes,
  };
}

// ── Plan computation（纯，不改消息） ────────────────────────────────────

/**
 * 计算微压缩计划。changed=false 时绝不产生替换，messages 原样可用。
 *
 * @returns {object} plan:
 *   changed=true 时含 strategy/trigger/replacements/clearedCallIds/tokensBefore/
 *   tokensAfter/savedTokens/groupsCleared/clearedEntries/keepRecentGroups；
 *   changed=false 时含 reason: 'nothing_clearable' | 'below_min_savings' 与诊断量。
 */
function computeMicrocompactPlan(messages, opts = {}) {
  const cfg = resolveOptions(opts);
  const est = cfg.estimateTokensFn;
  const readContent = cfg.readContent;
  const nowMs = opts.nowMs;

  const estText = (t) => est(typeof t === 'string' ? t : '');
  const tokensBefore = messages.reduce(
    (s, m) => s + estText(m && m.content != null ? _textContent(m, readContent) : ''),
    0
  );

  const base = {
    strategy: 'microcompact',
    tokensBefore,
    tokensAfter: tokensBefore,
    savedTokens: 0,
    changed: false,
  };

  const { groups } = groupToolResults(messages, { readContent });
  if (!groups.length) {
    return { ...base, reason: 'nothing_clearable', groupsFound: 0 };
  }

  // 保留最近 N 组（组序即消息序，最老在前）；候选 = 其余全部，最老组先清。
  // keep 的钳位（2026-11-22 人裁定）：组数 > keep → 保留 keep 组；组数 ≤ keep →
  // 保留最近 1 组、清其余（小会话也要能受益于零模型调用省 token）；仅剩 1 组 →
  // 保留全部（那是最后一份可对照的工具上下文，不再动它）。
  // 注意 slice(0, 负) 会翻转语义取尾部，候选数必须显式钳到 ≥0。
  const keepCount = Math.min(cfg.keepRecentGroups, Math.max(1, groups.length - 1));
  const candidateCount = groups.length - keepCount;
  const candidates = groups.slice(0, candidateCount);
  if (!candidates.length) {
    return {
      ...base,
      reason: 'nothing_clearable',
      groupsFound: groups.length,
      keepRecentGroups: keepCount,
    };
  }

  const trigger = opts.trigger || null;
  const replacements = [];
  const clearedCallIds = [];
  const groupsWithClear = new Set();
  let savedTokens = 0;

  for (const g of candidates) {
    // 最老组先清：candidates 已按组首位置升序，逐组逐条目处理即保证顺序。
    for (const entry of g.results) {
      if (entry.alreadyCleared) {
        continue; // 已清的不重清
      }
      if (entry.hasMedia) {
        continue; // 媒体块不清
      }
      if (entry.isError && !cfg.clearErrorResults) {
        continue; // 错误结果默认不清（错误信息往往最关键）
      }
      const name = (entry.name || '').toLowerCase();
      if (!name || !cfg.whitelist.has(name)) {
        continue; // 白名单外 / 名字不可知 → 保守保留
      }
      if (!entry.body || !entry.body.trim()) {
        continue;
      }
      const gain = estText(entry.body) - estText(cfg.placeholder);
      if (gain <= 0) {
        continue;
      }
      replacements.push(entry);
      clearedCallIds.push(entry.callId || entry.name);
      groupsWithClear.add(g.startIndex);
      savedTokens += gain;
    }
  }

  if (!replacements.length) {
    return {
      ...base,
      reason: 'nothing_clearable',
      groupsFound: groups.length,
      keepRecentGroups: keepCount,
      candidateGroups: candidates.length,
    };
  }

  if (savedTokens < cfg.minSavingsTokens) {
    return {
      ...base,
      reason: 'below_min_savings',
      savedTokens,
      minSavingsTokens: cfg.minSavingsTokens,
      groupsFound: groups.length,
      keepRecentGroups: keepCount,
      candidateGroups: candidates.length,
      clearableEntries: replacements.length,
    };
  }

  return {
    ...base,
    changed: true,
    reason: 'ok',
    trigger,
    placeholder: cfg.placeholder,
    replacements,
    clearedCallIds,
    groupsCleared: groupsWithClear.size,
    clearedEntries: replacements.length,
    tokensBefore,
    tokensAfter: Math.max(0, tokensBefore - savedTokens),
    savedTokens,
    keepRecentGroups: keepCount,
    groupsFound: groups.length,
    minSavingsTokens: cfg.minSavingsTokens,
    nowMs: Number.isFinite(Number(nowMs)) ? Number(nowMs) : null,
  };
}

/**
 * 把计划应用到消息上，返回新数组（不 mutate 入参）。
 * plan.changed=false 时原样返回同一引用（调用方据此判断零改动）。
 */
function applyMicrocompactPlan(messages, plan) {
  if (!plan || !plan.changed || !Array.isArray(plan.replacements) || !plan.replacements.length) {
    return messages;
  }
  const placeholder = plan.placeholder || MICROCOMPACT_PLACEHOLDER;
  const out = messages.slice();

  // 按 messageIndex 分组应用，单条消息内按 bodyStart 降序做字符串拼接（条目区间互不重叠）。
  const byMessage = new Map();
  for (const r of plan.replacements) {
    if (!byMessage.has(r.messageIndex)) {
      byMessage.set(r.messageIndex, []);
    }
    byMessage.get(r.messageIndex).push(r);
  }

  for (const [messageIndex, reps] of byMessage) {
    const msg = messages[messageIndex];
    if (!msg) {
      continue;
    }
    const wholeOrEntries = reps.filter((r) => r.kind !== 'block');
    const blockReps = reps.filter((r) => r.kind === 'block');

    let nextMsg = msg;
    if (wholeOrEntries.length) {
      const whole = wholeOrEntries.find((r) => r.kind === 'whole');
      let newContent;
      if (whole) {
        newContent = placeholder;
      } else {
        const text =
          typeof msg.content === 'string' ? msg.content : String(msg.content == null ? '' : msg.content);
        const sorted = wholeOrEntries.slice().sort((a, b) => b.bodyStart - a.bodyStart);
        let built = text;
        for (const r of sorted) {
          built = built.slice(0, r.bodyStart) + placeholder + built.slice(r.bodyEnd);
        }
        newContent = built;
      }
      nextMsg = { ...msg, content: newContent };
    }
    if (blockReps.length && Array.isArray(nextMsg.content)) {
      const arr = nextMsg.content.slice();
      for (const r of blockReps) {
        if (arr[r.blockIndex] && arr[r.blockIndex].type === 'tool_result') {
          arr[r.blockIndex] = { ...arr[r.blockIndex], content: placeholder };
        }
      }
      nextMsg = { ...nextMsg, content: arr };
    }
    out[messageIndex] = nextMsg;
  }

  return out;
}

// ── Exports ─────────────────────────────────────────────────────────────

module.exports = {
  // 纯编排入口
  computeMicrocompactPlan,
  applyMicrocompactPlan,
  groupToolResults,
  // 触发判定（编排方调用；双路：token 压力 / 闲时）
  evaluateTokenPressure,
  evaluateIdleTrigger,
  // 常量与判定（测试 / 调用方复用）
  MICROCOMPACT_PLACEHOLDER,
  DEFAULT_KEEP_RECENT_GROUPS,
  DEFAULT_MIN_SAVINGS_TOKENS,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_CLEARABLE_TOOLS,
  TOOL_RESULTS_HEADER,
  TOOL_RESULT_LEGACY_HEADER,
  isToolCallMessage,
  isResultMessage,
  resolveOptions,
};
