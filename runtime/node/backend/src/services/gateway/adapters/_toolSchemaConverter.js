'use strict';

/**
 * _toolSchemaConverter.js — Unified tool schema format conversion.
 *
 * Consolidates tool schema conversion logic scattered across adapters:
 *   - relayApiAdapter.convertToolsToOpenAI()
 *   - _anthropicFormat.convertAnthropicTools() (Anthropic → CodeWhisperer)
 *
 * Supports three protocol formats:
 *   - Anthropic: { name, description, input_schema }
 *   - OpenAI:    { type: 'function', function: { name, description, parameters } }
 *   - CW/Q:     { toolSpecification: { name, description, inputSchema: { json } } }
 *
 * Phase 3C of industrial-grade modularization.
 * Dependencies: none.
 */

const OPENAI_DESC_LIMIT = 4096;
const CW_DESC_LIMIT = 10000;

// Default tool names excluded from Anthropic→CW conversion when the caller
// passes no explicit `excludeNames`. Hoisted to a module constant so the
// hot path (every tool-carrying CW/Bedrock request) reuses one Set instead
// of allocating a fresh one per call. Consumed read-only (`.has`); never
// mutated, never returned — safe to share across requests.
const _DEFAULT_CW_EXCLUDE = new Set(['web_search', 'websearch']);

const { toOpenAIVisionBlocks } = require('./_imageCompat');

/**
 * Split a tool_result's content into a plain-text string and any embedded
 * image blocks. OpenAI's `role:'tool'` message only accepts string content,
 * so images are returned separately to be relayed as a follow-up vision
 * message rather than silently degraded to the literal '[Image]'.
 *
 * @param {string|Array|object} content - tool_result.content
 * @returns {{ text: string, images: Array }}
 */
function _splitToolResultContent(content) {
  if (typeof content === 'string') {
    return { text: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: content == null ? '' : JSON.stringify(content), images: [] };
  }
  const textParts = [];
  const images = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      if (typeof b === 'string') {
        textParts.push(b);
      }
      continue;
    }
    if (b.type === 'text') {
      textParts.push(b.text || '');
    } else if (b.type === 'image') {
      images.push(b);
    } else if (b.text) {
      textParts.push(b.text);
    }
  }
  return { text: textParts.join(''), images };
}

// Claude Code 发来的是 Anthropic 内容块；OpenAI 线只认 text / image_url。
// 没有 tool_result 的用户消息从前会原样返回，长会话带图/带文档时因此稳定触发
// HTTP 400 Invalid input (messages.N.content)。这里把非 OpenAI 块就地降级：
//   - image → image_url（今天的修复）；
//   - document / thinking / server_tool_use / web_search_tool_result 等 → 文本占位
//     （保留可读内容，绝不丢弃信息，也不把 Anthropic 专有字段发上线）。
// 纯文本消息逐字节不变。
function _blockToOpenAIPart(block) {
  if (typeof block === 'string') {
    return { type: 'text', text: block };
  }
  if (!block || typeof block !== 'object') {
    return null;
  }
  if (block.type === 'image') {
    const [imagePart] = toOpenAIVisionBlocks([block]);
    return imagePart || { type: 'text', text: '[image omitted: unsupported image source]' };
  }
  if (block.type === 'text') {
    return { type: 'text', text: block.text || '' };
  }
  if (block.type === 'document') {
    const src = block.source || {};
    const label = stringifyDocumentSource(src);
    return { type: 'text', text: `[document] ${label}`.trim() };
  }
  if (block.type === 'thinking') {
    return { type: 'text', text: `[thinking] ${block.thinking || block.text || ''}`.trim() };
  }
  if (block.type === 'server_tool_use') {
    return {
      type: 'text',
      text: `[server tool call: ${block.name || 'unknown'}] ${JSON.stringify(block.input || {})}`,
    };
  }
  if (block.type === 'web_search_tool_result' || block.type === 'server_tool_result') {
    return { type: 'text', text: `[server tool result: ${block.type}]` };
  }
  if (typeof block.text === 'string' && block.text) {
    return { type: 'text', text: block.text };
  }
  // 未知块：保留字段名以便上游/用户看到「这里原本有东西」，而不是静默消失。
  return { type: 'text', text: `[${String(block.type || 'unknown')} content omitted]` };
}

/** document block 的可读摘要（绝不内联整份 base64）。 */
function stringifyDocumentSource(src) {
  if (!src || typeof src !== 'object') {
    return 'unsupported source';
  }
  if (src.type === 'text' && typeof src.data === 'string') {
    return src.data.slice(0, 2000);
  }
  if (src.type === 'base64') {
    return `${src.media_type || 'application/octet-stream'} (${String(src.data || '').length} bytes base64)`;
  }
  if (src.type === 'url' && typeof src.url === 'string') {
    return src.url;
  }
  return `source ${String(src.type || 'unknown')}`;
}

function _normalizeOpenAIUserMessage(msg) {
  if (!msg || !Array.isArray(msg.content)) {
    return msg;
  }
  const hasForeignBlock = msg.content.some(
    (b) => b && typeof b === 'object' && b.type && b.type !== 'text' && b.type !== 'image_url'
  );
  if (!hasForeignBlock) {
    return msg;
  }
  const content = [];
  for (const block of msg.content) {
    const part = _blockToOpenAIPart(block);
    if (part) {
      content.push(part);
    }
  }
  return { ...msg, content };
}

/**
 * Anthropic tool format → OpenAI function-calling format.
 *
 * @param {Array} tools - Array of { name, description, input_schema }
 * @param {object} [options]
 * @param {number} [options.descriptionLimit=4096] - Max description length
 * @returns {Array|undefined} OpenAI tools array or undefined if empty
 */
function anthropicToOpenAI(tools, { descriptionLimit = OPENAI_DESC_LIMIT } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return undefined;
  }

  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: (t.description || '').slice(0, descriptionLimit),
      parameters: t.input_schema || t.parameters || { type: 'object', properties: {} },
    },
  }));
}

/**
 * OpenAI function-calling format → Anthropic tool format.
 *
 * @param {Array} tools - Array of { type: 'function', function: { name, description, parameters } }
 * @returns {Array|undefined} Anthropic tools array or undefined if empty
 */
function openAIToAnthropic(tools) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return undefined;
  }

  return tools
    .filter((t) => t && (t.type === 'function' || t.function))
    .map((t) => {
      const fn = t.function || t;
      return {
        name: fn.name,
        description: fn.description || '',
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    });
}

/**
 * Anthropic tool format → CodeWhisperer/Q Developer format.
 *
 * @param {Array} tools - Array of { name, description, input_schema }
 * @param {object} [options]
 * @param {number} [options.descriptionLimit=10000] - Max description length
 * @param {Set|Array} [options.excludeNames] - Tool names to exclude
 * @returns {Array|undefined} CW tools array or undefined if empty
 */
function anthropicToCW(tools, { descriptionLimit = CW_DESC_LIMIT, excludeNames = null } = {}) {
  if (!Array.isArray(tools) || tools.length === 0) {
    return undefined;
  }

  const excludeSet = excludeNames
    ? excludeNames instanceof Set
      ? excludeNames
      : new Set(excludeNames)
    : _DEFAULT_CW_EXCLUDE;

  const filtered = tools.filter((t) => !excludeSet.has(t.name));
  if (filtered.length === 0) {
    return undefined;
  }

  return filtered.map((t) => ({
    toolSpecification: {
      name: t.name,
      description: (t.description || '').slice(0, descriptionLimit),
      inputSchema: {
        json: t.input_schema || t.parameters || {},
      },
    },
  }));
}

/**
 * Extract tool_use blocks from an OpenAI response choice into
 * Anthropic tool_use format.
 *
 * @param {object} choice - OpenAI response choice with tool_calls
 * @returns {Array} Array of { type: 'tool_use', id, name, input }
 */
function openAIToolCallsToAnthropic(choice) {
  const { diagnoseMalformedToolArgs, isMalformedToolArgsDiagnosisEnabled, isUnrecoverableMalformedArgs } =
    require('./_malformedToolArgs');
  const diagnosisEnabled = isMalformedToolArgsDiagnosisEnabled();
  const toolCalls = choice?.message?.tool_calls || choice?.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return [];
  }

  const blocks = [];
  for (const tc of toolCalls) {
    if (!tc || !tc.function) {
      continue;
    }
    let input;
    let parseError = null;
    if (typeof tc.function.arguments === 'string') {
      try {
        input = JSON.parse(tc.function.arguments);
      } catch (error) {
        parseError = error;
        input = null;
      }
    } else {
      input = tc.function.arguments || {};
    }
    // 参数彻底解析失败时不再吞成 {} 照常下发（那只会换来客户端一句不透明的
    // "Invalid tool parameters"，模型看不到原因于是原样重发同一超长调用）。
    // 诊断开 → 改发可纠正的文本块；诊断关 → 逐字节回退旧行为（input={}）。
    if (parseError !== null && diagnosisEnabled && isUnrecoverableMalformedArgs(input, parseError)) {
      blocks.push({
        type: 'text',
        text: diagnoseMalformedToolArgs(tc.function.name, tc.function.arguments, parseError),
      });
      continue;
    }
    if (input === null || input === undefined) {
      input = {};
    }
    blocks.push({
      type: 'tool_use',
      id: tc.id || `tool_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: tc.function.name,
      input,
    });
  }
  return blocks;
}

/**
 * Convert Anthropic tool_use/tool_result messages to OpenAI format.
 * Used when relaying Anthropic-formatted conversations to OpenAI endpoints.
 *
 * @param {Array} messages - Anthropic-format messages
 * @param {boolean} hasTools - Whether tools are enabled
 * @returns {Array} OpenAI-format messages
 */
function convertMessagesAnthropicToOpenAI(messages, hasTools = true, opts = {}) {
  if (!Array.isArray(messages)) {
    return messages;
  }

  // opts.useToolRole: if false, embed tool results as role:'user' plain text
  // (for weak models that don't support role:'tool')
  const useToolRole = opts.useToolRole !== false;

  return messages
    .map((msg) => {
      if (!msg || !Array.isArray(msg.content)) {
        return msg;
      }

      // Assistant message with tool_use blocks
      if (msg.role === 'assistant') {
        const textParts = [];
        const toolCalls = [];

        for (const block of msg.content) {
          if (block.type === 'text') {
            textParts.push(block.text);
          } else if (block.type === 'tool_use') {
            if (hasTools && useToolRole) {
              toolCalls.push({
                id: block.id,
                type: 'function',
                function: {
                  name: block.name,
                  arguments:
                    typeof block.input === 'string'
                      ? block.input
                      : JSON.stringify(block.input || {}),
                },
              });
            } else {
              // Fallback: embed tool call as text for weak models.
              // Important: this must run even when hasTools=false, because the
              // caller may have decided to strip the top-level `tools` declaration
              // after conversion (small/weak models). Leaving raw tool_use blocks
              // (or a bare tool_calls array without tools) on the wire makes strict
              // OpenAI-compatible providers (stepfun step_plan, etc.) answer
              // HTTP 400 "Unrecognized chat message".
              textParts.push(
                `[Tool Call: ${block.name}(${JSON.stringify(block.input || {}).slice(0, 200)})]`
              );
            }
          }
        }

        const result = { role: 'assistant', content: textParts.join('\n') || null };
        if (toolCalls.length > 0) {
          result.tool_calls = toolCalls;
        }
        return result;
      }

      // User message with tool_result blocks
      if (msg.role === 'user') {
        const toolResults = [];
        const otherBlocks = [];

        for (const block of msg.content) {
          if (block.type === 'tool_result') {
            toolResults.push(block);
          } else {
            otherBlocks.push(block);
          }
        }

        if (toolResults.length === 0) {
          return _normalizeOpenAIUserMessage(msg);
        }

        if (!useToolRole || !hasTools) {
          // Fallback: embed tool results as role:'user' plain text.
          // Also used when hasTools=false — the caller stripped the top-level
          // `tools` declaration after conversion, so emitting role:'tool'
          // messages would make strict OpenAI-compatible providers answer
          // HTTP 400 "Unrecognized chat message".
          const parts = [];
          for (const b of otherBlocks) {
            if (b.type === 'text' && b.text) {
              parts.push(b.text);
            }
          }
          for (const tr of toolResults) {
            const content =
              typeof tr.content === 'string'
                ? tr.content
                : Array.isArray(tr.content)
                  ? tr.content
                      .map((b) => {
                        if (b.type === 'text') {
                          return b.text || '';
                        }
                        if (b.type === 'image') {
                          return '[Image]';
                        }
                        return b.text || '';
                      })
                      .join('')
                  : JSON.stringify(tr.content || '');
            parts.push(`[Tool Result: ${tr.tool_use_id || 'unknown'}]\n${content}`);
          }
          return { role: 'user', content: parts.join('\n\n') };
        }

        // Each tool_result becomes a separate role:'tool' message. Embedded
        // images can't ride in role:'tool' string content, so they are relayed
        // as a follow-up role:'user' vision message (preserved, not '[Image]').
        const expanded = [];
        if (otherBlocks.length > 0) {
          expanded.push(_normalizeOpenAIUserMessage({ ...msg, content: otherBlocks }));
        }
        const deferredImages = [];
        for (const tr of toolResults) {
          const { text, images } = _splitToolResultContent(tr.content);
          const content = typeof tr.content === 'string' ? tr.content : text || '';
          expanded.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: images.length > 0 && !content ? '[see attached image below]' : content,
          });
          if (images.length > 0) {
            deferredImages.push(...images);
          }
        }
        if (deferredImages.length > 0) {
          const visionBlocks = toOpenAIVisionBlocks(deferredImages);
          if (visionBlocks.length > 0) {
            expanded.push({
              role: 'user',
              content: [{ type: 'text', text: 'Tool result image(s):' }, ...visionBlocks],
            });
          }
        }
        return expanded;
      }

      return msg;
    })
    .flat();
}

module.exports = {
  anthropicToOpenAI,
  openAIToAnthropic,
  anthropicToCW,
  openAIToolCallsToAnthropic,
  convertMessagesAnthropicToOpenAI,
  _DEFAULT_CW_EXCLUDE,
};
