'use strict';

const { emitReasoningChunk, reasoningTokensOf } = require('./_reasoningExtract');

/**
 * _geminiHandler.js — Gemini GenerateContent protocol handler.
 *
 * Extracted from _protocolPipeline (changed-file LOC budget). The factory takes
 * the OpenAI handler as an argument instead of requiring _protocolPipeline back,
 * so there is no require cycle.
 */

/**
 * Parse one Gemini SSE/JSON frame into incremental parts.
 *
 * @param {object} frame
 * @param {{onText?:function, onThinking?:function, onToolCall?:function}} sink
 */
function _consumeGeminiFrame(frame, sink) {
  const candidate = Array.isArray(frame?.candidates) ? frame.candidates[0] : null;
  const parts = candidate?.content?.parts || [];
  for (const part of parts) {
    if (part && part.functionCall) {
      sink.onToolCall?.({
        id: part.functionCall.id || null,
        name: part.functionCall.name || '',
        input: part.functionCall.args || {},
      });
    } else if (part && typeof part.text === 'string') {
      if (part.thought) {
        sink.onThinking?.(part.text);
      } else {
        sink.onText?.(part.text);
      }
    }
  }
  return {
    finishReason: candidate?.finishReason || null,
    usage: frame?.usageMetadata
      ? {
          input_tokens: frame.usageMetadata.promptTokenCount || 0,
          output_tokens: frame.usageMetadata.candidatesTokenCount || 0,
          total_tokens: frame.usageMetadata.totalTokenCount || 0,
        }
      : null,
    model: frame?.modelVersion || null,
  };
}

/**
 * @param {string} adapterName
 * @param {function} createOpenAIHandler - _protocolPipeline's OpenAI factory
 * @returns {{ buildRequestBody, parseJsonResponse, parseStreamResponse }}
 */
function createGeminiHandler(adapterName, createOpenAIHandler) {
  const openaiHandler = createOpenAIHandler(adapterName);
  return {
    /**
     * Build a Gemini generateContent request body.
     *
     * Reuses the OpenAI handler for message/tool resolution, then converts via
     * the shared converter (single source of truth for canonical → Gemini).
     *
     * @param {string} prompt
     * @param {object} options - same options as the OpenAI handler
     * @returns {{ body: object, system: string }}
     */
    buildRequestBody(prompt, options = {}) {
      const { body: openaiBody, system } = openaiHandler.buildRequestBody(prompt, options);
      const protocolConverter = require('../protocolConverter');
      const body = protocolConverter.convertRequestBetween(
        openaiBody,
        protocolConverter.PROTOCOLS.OPENAI,
        protocolConverter.PROTOCOLS.GEMINI
      );

      // The shared converter does not map tool_choice to toolConfig.
      const tc = options.toolChoice;
      if (body.tools && tc) {
        if (tc === 'required' || tc?.type === 'any') {
          body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
        } else if (tc === 'none') {
          body.toolConfig = { functionCallingConfig: { mode: 'NONE' } };
        } else if (tc?.type === 'function' && tc.function?.name) {
          body.toolConfig = {
            functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.function.name] },
          };
        } else if (tc?.type === 'tool' && tc.name) {
          body.toolConfig = {
            functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [tc.name] },
          };
        } else if (tc === 'auto' || tc?.type === 'auto') {
          body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
        }
      }
      return { body, system };
    },

    /**
     * Parse a non-streaming generateContent response.
     *
     * @param {object} rawResponse
     * @returns {{ content:string, toolUseBlocks:Array, model:string|null, usage:object|null, stopReason:string|null, thinking:string|null }}
     */
    parseJsonResponse(rawResponse) {
      let content = '';
      let thinking = '';
      const toolUseBlocks = [];
      let minted = 0;
      const meta = _consumeGeminiFrame(rawResponse, {
        onText: (t) => {
          content += t;
        },
        onThinking: (t) => {
          thinking += t;
        },
        onToolCall: (tc) => {
          minted += 1;
          toolUseBlocks.push({
            type: 'tool_use',
            id: tc.id || `call_gemini_${minted}`,
            name: tc.name,
            input: tc.input,
          });
        },
      });
      const stopReason =
        toolUseBlocks.length > 0
          ? 'tool_use'
          : meta.finishReason === 'MAX_TOKENS'
            ? 'length'
            : 'end_turn';
      return {
        content,
        toolUseBlocks,
        model: meta.model,
        usage: meta.usage,
        stopReason,
        thinking: thinking || null,
        reasoning: thinking || null,
        reasoningTokens: reasoningTokensOf(meta.usage),
        reasoningUnreturned: !thinking && reasoningTokensOf(meta.usage) > 0,
      };
    },

    /**
     * Parse a Gemini SSE stream (streamGenerateContent?alt=sse).
     *
     * @param {import('stream').Readable|AsyncIterable} stream
     * @param {function} [onChunk]
     * @param {object} [opts]
     * @returns {Promise<{content:string, toolUseBlocks:Array, model:string|null, finishReason:string|null, usage:object|null}>}
     */
    async parseStreamResponse(stream, onChunk, opts = {}) {
      let buffer = '';
      let content = '';
      let thinking = '';
      let usage = null;
      let finishReason = null;
      let model = null;
      const toolUseBlocks = [];
      let minted = 0;

      const emit = (chunk) => {
        if (typeof onChunk === 'function') {
          try {
            onChunk(chunk);
          } catch {
            /* consumer failure must not abort parsing */
          }
        }
      };

      const handlePayload = (payload) => {
        if (!payload || payload === '[DONE]') {
          return;
        }
        let frame;
        try {
          frame = JSON.parse(payload);
        } catch {
          return;
        }
        const meta = _consumeGeminiFrame(frame, {
          onText: (t) => {
            content += t;
            emit({ type: 'text', text: t });
          },
          onThinking: (t) => {
            thinking += t;
            emitReasoningChunk(emit, t);
          },
          onToolCall: (tc) => {
            minted += 1;
            const block = {
              type: 'tool_use',
              id: tc.id || `call_gemini_${minted}`,
              name: tc.name,
              input: tc.input,
            };
            toolUseBlocks.push(block);
            emit({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
          },
        });
        if (meta.finishReason) {
          finishReason = meta.finishReason;
        }
        if (meta.usage) {
          usage = meta.usage;
        }
        if (meta.model) {
          model = meta.model;
        }
      };

      for await (const rawChunk of stream) {
        if (opts?.signal?.aborted) {
          break;
        }
        buffer += rawChunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).replace(/\r$/, '');
          buffer = buffer.slice(idx + 1);
          if (line.startsWith('data:')) {
            handlePayload(line.slice(5).trim());
          }
        }
      }
      if (buffer.trim().startsWith('data:')) {
        handlePayload(buffer.trim().slice(5).trim());
      }

      if (usage) {
        emit({
          type: 'token_usage',
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
        });
      }

      return {
        content,
        toolUseBlocks,
        model,
        finishReason:
          finishReason === 'STOP' ? 'stop' : finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
        usage,
        thinking: thinking || null,
        reasoning: thinking || null,
        reasoningTokens: reasoningTokensOf(usage),
        reasoningUnreturned: !thinking && reasoningTokensOf(usage) > 0,
      };
    },
  };
}

module.exports = { createGeminiHandler, _consumeGeminiFrame };
