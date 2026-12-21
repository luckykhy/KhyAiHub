'use strict';

/**
 * _openaiSseStream.js — Unified OpenAI-compatible SSE stream parser.
 *
 * Consolidates SSE parsing logic from:
 *   - relayApiAdapter.parseSSEStream() (207 lines, full tool call support)
 *   - cursor2apiAdapter.parseSSEStream() (36 lines, text-only)
 *
 * Configurable:
 *   - enableToolCalls: accumulate streaming tool_calls (OpenAI format)
 *   - enableStaleDetection: attach StreamStaleDetector
 *   - enableThinking: extract reasoning_content/thinking fields
 *
 * Phase 3A of industrial-grade modularization.
 * Dependencies: _streamStaleDetector (optional), safeJsonParse (lazy).
 */

// 跨 chunk 边界安全的流式 UTF-8 解码器:防中文/emoji 被劈成 U+FFFD(◆)乱码。见 _sseTextDecoder.js。
const { createSseTextDecoder } = require('./_sseTextDecoder');
const {
  createReasoningStreamExtractor,
  emitReasoningChunk,
  reasoningTokensOf,
} = require('./_reasoningExtract');

/**
 * Parse an OpenAI-compatible SSE stream.
 *
 * @param {import('stream').Readable} stream - HTTP response body stream
 * @param {function} [onChunk] - Streaming callback: ({ type, text?, name?, id? }) => void
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - Abort signal
 * @param {boolean} [options.enableToolCalls=true] - Accumulate streaming tool calls
 * @param {boolean} [options.enableThinking=true] - Extract thinking/reasoning content
 * @param {boolean} [options.enableStaleDetection=false] - Enable stale stream detection
 * @param {object} [options.staleOptions] - Options for StreamStaleDetector
 * @returns {Promise<{ content: string, thinking: string, model: string|null, toolUseBlocks: Array, finishReason: string|null, usage: object|null, interrupted?: boolean, interruptError?: string }>}
 */
function parseOpenAISseStream(stream, onChunk, options = {}) {
  const {
    signal = null,
    enableToolCalls = true,
    enableThinking = true,
    enableStaleDetection = false,
    staleOptions = null,
  } = options;

  return new Promise((resolve, reject) => {
    let content = '';
    // Accumulate reasoning/thinking text. Reasoning-capable models (e.g.
    // deepseek-v4) may emit ONLY reasoning_content with an empty `content`;
    // dropping it (as before) turned such a turn into a bare empty reply →
    // the user-facing "未返回有效回复". We accumulate it and return it so the
    // consumer can route the turn into continuation recovery instead. Mirrors
    // the non-streaming JSON path (_protocolPipeline.parseJsonResponse), which
    // already returns `thinking`.
    let thinking = '';
    // Unified reasoning parser: delta.reasoning_content / reasoning / inline
    // <think> tags (split across chunk boundaries) + reasoning_tokens usage.
    const reasoningExtractor = createReasoningStreamExtractor();
    let model = null;
    let finishReason = null;
    let usage = null;
    let buffer = '';
    const _textDecoder = createSseTextDecoder();

    // Count SSE lines where both JSON.parse and safeJsonParse failed (Task 6).
    // Attached to the end-path result for upstream observability.
    let _parseFailCount = 0;

    // Tool call accumulator: Map<index, { id, name, arguments }>
    const toolCallAccum = enableToolCalls ? new Map() : null;

    // Track whether the stream was actively interrupted (stale detector or abort)
    // vs a clean close. Only force truncation on actual interruption.
    let _interrupted = false;

    // Stale detection
    let staleDetector = null;
    if (enableStaleDetection && staleOptions) {
      try {
        const { StreamStaleDetector } = require('./_streamStaleDetector');
        const _stallPolicy = require('./streamStallPolicy');
        staleDetector = new StreamStaleDetector({
          ...staleOptions,
          onStale: (elapsed) => {
            if (staleOptions.onStale) {
              staleOptions.onStale(elapsed);
            }
            if (_stallPolicy.shouldAbortStaleStream()) {
              _interrupted = true;
              try {
                stream.destroy(
                  _stallPolicy.buildStallError({
                    provider: staleOptions.provider,
                    elapsedMs: elapsed,
                  })
                );
              } catch {
                /* ignore */
              }
            }
          },
        });
        staleDetector.start();
      } catch {
        /* stale detection unavailable */
      }
    }

    // Abort handling
    if (signal) {
      if (signal.aborted) {
        if (staleDetector) {
          staleDetector.stop();
        }
        return reject(new DOMException('Aborted', 'AbortError'));
      }
      signal.addEventListener(
        'abort',
        () => {
          if (staleDetector) {
            staleDetector.stop();
          }
          _interrupted = true;
          try {
            stream.destroy();
          } catch {
            /* ignore */
          }
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true }
      );
    }

    // Finalize accumulated streaming tool_calls into Anthropic-shaped blocks.
    // Shared by the `end` and `error` (partial-salvage) paths.
    const _finalizeToolUseBlocks = () => {
      const blocks = [];
      if (!enableToolCalls || !toolCallAccum || toolCallAccum.size === 0) {
        return blocks;
      }
      const { diagnoseMalformedToolArgs, isMalformedToolArgsDiagnosisEnabled, isUnrecoverableMalformedArgs } =
        require('./_malformedToolArgs');
      const diagnosisEnabled = isMalformedToolArgsDiagnosisEnabled();
      const sorted = [...toolCallAccum.entries()].sort((a, b) => a[0] - b[0]);
      for (const [, tc] of sorted) {
        let input;
        let parseError = null;
        if (tc.arguments) {
          try {
            input = JSON.parse(tc.arguments);
          } catch (error) {
            parseError = error;
            // Try safe JSON parse for truncated arguments
            try {
              const { safeJsonParse } = require('../safeJsonParse');
              input = safeJsonParse(tc.arguments, {});
            } catch {
              input = {};
            }
          }
        } else {
          input = {};
        }
        // 参数彻底解析失败时不再吞成 {} 照常下发（那只会换来客户端一句不透明的
        // "Invalid tool parameters"，模型看不到原因于是原样重发同一超长调用）。
        // 诊断开 → 改发可纠正的文本说明；诊断关 → 逐字节回退旧行为。
        if (parseError !== null && diagnosisEnabled && isUnrecoverableMalformedArgs(input, parseError)) {
          const diagnosis = diagnoseMalformedToolArgs(tc.name, tc.arguments, parseError);
          content += (content ? '\n' : '') + diagnosis;
          _safeOnChunk({ type: 'text', text: diagnosis });
          continue;
        }
        if (input === null || input === undefined) {
          input = {};
        }
        const block = {
          type: 'tool_use',
          id: tc.id || `tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: tc.name,
          input,
        };
        blocks.push(block);
        _safeOnChunk(block);
      }
      return blocks;
    };

    // Self-heal: consumer onChunk callback must not kill the stream pipeline
    const _safeOnChunk = (chunk) => {
      try {
        if (typeof onChunk === 'function') {
          onChunk(chunk);
        }
      } catch {
        /* consumer error — swallow to protect stream integrity */
      }
    };

    // 单个 SSE data 帧的完整处理逻辑。live 路径(stream.on('data'))与收尾路径
    // (stream.on('end') 里无换行的尾帧)必须共用这一份 —— 旧代码收尾时只手工解析
    // content/finish_reason/usage,把尾帧里的 tool_calls / thinking / Responses
    // 事件整帧丢弃,导致「工具调用偶发丢失」「思考文本偶发为空」。收敛到单一真源后
    // 两条路径行为逐字节一致,尾帧不再丢事件。
    const _processPayload = (payload) => {
      if (!payload || payload === '[DONE]') {
        return;
      }
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        try {
          const { safeJsonParse } = require('../safeJsonParse');
          obj = safeJsonParse(payload, null);
        } catch {
          _parseFailCount++;
          return;
        }
        if (!obj) {
          _parseFailCount++;
          return;
        }
      }

      if (obj.model && !model) {
        model = obj.model;
      }
      if (obj.usage) {
        usage = obj.usage;
      }

      const choice = obj.choices?.[0];
      if (!choice) {
        // Anthropic-format fallback: content_block_delta
        if (obj.type === 'content_block_delta' && obj.delta?.text) {
          content += obj.delta.text;
          _safeOnChunk({ type: 'text', text: obj.delta.text });
        }
        // OpenAI Responses API fallback: relay proxies may transparently
        // forward /v1/responses SSE events through a /v1/chat/completions
        // endpoint. Handle the most common Responses event types so content
        // is not silently lost (fixes empty-reply for gpt-5.x-codex models).
        else if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
          content += obj.delta;
          _safeOnChunk({ type: 'text', text: obj.delta });
        } else if (
          (obj.type === 'response.reasoning_summary_text.delta' ||
            obj.type === 'response.reasoning_text.delta') &&
          typeof obj.delta === 'string'
        ) {
          if (enableThinking) {
            thinking += obj.delta;
            emitReasoningChunk(_safeOnChunk, obj.delta);
          }
        } else if (obj.type === 'response.output_item.added' && obj.item) {
          if (obj.item.type === 'function_call' && enableToolCalls && toolCallAccum) {
            const fcIdx = obj.item.output_index ?? toolCallAccum.size;
            if (!toolCallAccum.has(fcIdx)) {
              toolCallAccum.set(fcIdx, {
                id: obj.item.call_id || obj.item.id || '',
                name: obj.item.name || '',
                arguments: '',
              });
            }
          }
        } else if (
          (obj.type === 'response.function_call_arguments.delta' ||
            obj.type === 'response.function_call_arguments.done') &&
          enableToolCalls &&
          toolCallAccum
        ) {
          const fcEntry =
            toolCallAccum.get(obj.output_index ?? 0) || [...toolCallAccum.values()].pop();
          if (fcEntry && typeof obj.delta === 'string') {
            fcEntry.arguments += obj.delta;
          } else if (fcEntry && typeof obj.arguments === 'string') {
            fcEntry.arguments = obj.arguments;
          }
        } else if (
          obj.type === 'response.output_item.done' &&
          enableToolCalls &&
          toolCallAccum &&
          obj.item?.type === 'function_call'
        ) {
          const fcIdx = obj.output_index ?? 0;
          const fcEntry = toolCallAccum.get(fcIdx);
          if (fcEntry) {
            if (obj.item.call_id || obj.item.id) {
              fcEntry.id = obj.item.call_id || obj.item.id;
            }
            if (obj.item.name) {
              fcEntry.name = obj.item.name;
            }
            if (typeof obj.item.arguments === 'string') {
              fcEntry.arguments = obj.item.arguments;
            }
          }
        } else if (
          (obj.type === 'response.completed' ||
            obj.type === 'response.in_progress' ||
            obj.type === 'response.created') &&
          obj.response
        ) {
          if (obj.response.model && !model) {
            model = obj.response.model;
          }
          if (obj.response.usage) {
            usage = obj.response.usage;
          }
          if (obj.type === 'response.completed') {
            finishReason =
              obj.response.status === 'completed' ? 'stop' : obj.response.status || 'stop';
          }
        }
        return;
      }

      const delta = choice.delta;
      if (!delta) {
        return;
      }
      if (choice.finish_reason) {
        finishReason = choice.finish_reason;
      }
      // One unified extraction point for every payload shape: native
      // reasoning_content/reasoning, inline <think> tags (including tags split
      // across chunks) and reasoning_tokens-only markers.
      const rx = reasoningExtractor.push(obj);
      if (rx.content) {
        content += rx.content;
        _safeOnChunk({ type: 'text', text: rx.content });
      }
      if (rx.reasoning && enableThinking) {
        thinking += rx.reasoning;
        emitReasoningChunk(_safeOnChunk, rx.reasoning);
      }
      if (enableToolCalls && Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          if (!toolCallAccum.has(idx)) {
            toolCallAccum.set(idx, { id: '', name: '', arguments: '' });
          }
          const accum = toolCallAccum.get(idx);
          if (tc.id) {
            accum.id = tc.id;
          }
          if (tc.function?.name) {
            accum.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            accum.arguments += tc.function.arguments;
          }
        }
      }
    };

    stream.on('data', (chunk) => {
      const raw = _textDecoder.write(chunk);
      if (staleDetector) {
        staleDetector.touch(raw.length);
      }

      buffer += raw;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data:')) {
          continue;
        }
        _processPayload(line.slice(5).trim());
      }
    });

    stream.on('error', (err) => {
      if (staleDetector) {
        staleDetector.stop();
      }
      // Transient channel interruption (ECONNRESET / premature close) must NOT
      // discard work already streamed to the user. If any content or tool call
      // was accumulated, resolve with the PARTIAL result tagged interrupted so
      // the upstream continuation/maxTokens recovery can resume from it rather
      // than regenerating from scratch (the "半截话" data-loss symptom). Aborts
      // are an explicit user action and still reject. A zero-progress error has
      // nothing to salvage and rejects so the caller can classify it.
      const aborted = err && (err.name === 'AbortError' || (signal && signal.aborted));
      const hasProgress = !!content || (toolCallAccum && toolCallAccum.size > 0);
      if (!aborted && hasProgress) {
        _interrupted = true;
        const reasoningTokens = Math.max(
          reasoningExtractor.getReasoningTokens(),
          reasoningTokensOf(usage)
        );
        resolve({
          content,
          thinking,
          reasoning: thinking || null,
          reasoningTokens,
          reasoningUnreturned: reasoningTokens > 0 && !reasoningExtractor.hasReasoning(),
          model,
          toolUseBlocks: _finalizeToolUseBlocks(),
          // Mark as interrupted (not 'length') so the upstream can distinguish
          // network-truncated partial salvage from a genuine max_tokens cutoff.
          // Auto-continue is suppressed for interrupted results (Task 3).
          finishReason: 'interrupted',
          usage,
          interrupted: true,
          interruptError: err && err.message ? String(err.message) : 'stream error',
        });
        return;
      }
      reject(err);
    });

    stream.on('end', () => {
      if (staleDetector) {
        staleDetector.stop();
      }

      // 冲刷解码器残字节(拼齐最后一个多字节字符);上游中途截断则残留 U+FFFD(不可救)。
      const _tail = _textDecoder.end();
      if (_tail) {
        buffer += _tail;
      }

      // 收尾尾帧(无换行)走与 live 帧完全相同的处理逻辑 —— 不再手工只解析
      // content/finish_reason/usage。否则尾帧里的 tool_calls / thinking /
      // Responses 事件会被整帧静默丢弃(流式丢事件)。
      if (buffer.trim()) {
        const remaining = buffer.trim();
        if (remaining.startsWith('data:')) {
          _processPayload(remaining.slice(5).trim());
        }
      }

      // Finalize tool use blocks
      const toolUseBlocks = _finalizeToolUseBlocks();

      // Flush the reasoning splitter's held tail (<think> cross-chunk state).
      const tailRx = reasoningExtractor.flush();
      if (tailRx.content) {
        content += tailRx.content;
        _safeOnChunk({ type: 'text', text: tailRx.content });
      }
      if (tailRx.reasoning && enableThinking) {
        thinking += tailRx.reasoning;
        emitReasoningChunk(_safeOnChunk, tailRx.reasoning);
      }
      const reasoningTokens = Math.max(
        reasoningExtractor.getReasoningTokens(),
        reasoningTokensOf(usage)
      );

      // Stream ended without an explicit finish_reason. If the stream was
      // ACTIVELY interrupted (stale detector or abort), tag as 'interrupted'
      // (not 'length') so upstream auto-continue is suppressed and a network-
      // interruption hint is shown instead (Task 3). A clean end where a relay
      // proxy stripped the finish_reason should NOT be flagged — the response
      // is likely complete.
      if (_interrupted && !finishReason && content && toolUseBlocks.length === 0) {
        finishReason = 'interrupted';
      }

      resolve({
        content,
        thinking,
        reasoning: thinking || null,
        reasoningTokens,
        reasoningUnreturned: reasoningTokens > 0 && !reasoningExtractor.hasReasoning(),
        model,
        toolUseBlocks,
        finishReason,
        usage,
        parseFailures: _parseFailCount,
        interrupted: _interrupted,
      });
    });
  });
}

module.exports = {
  parseOpenAISseStream,
};
