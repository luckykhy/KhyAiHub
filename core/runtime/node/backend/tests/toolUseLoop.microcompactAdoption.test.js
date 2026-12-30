'use strict';

/**
 * toolUseLoop.microcompactAdoption.test.js — locks the loop-level adoption of
 * the T-039 microcompact tier in toolUseLoopCore's auto-compaction block.
 *
 * The gap this pins: compress() returns microcompact results as an EQUAL-LENGTH
 * array (old tool results swapped for placeholders, message count unchanged),
 * but the loop's adoption condition used to be `compressed.length < 原长度`
 * — microcompact results were silently dropped, dead on the production path.
 * The condition now also accepts `_ccResult.usedMicrocompact`, and skips the
 * `currentMessage` rebuild for the micro tier (the last user message is
 * byte-identical — the most recent group is always kept, keep≥1 — while this
 * iteration's decorations, e.g. the diagnostic-grounding prefix, must survive).
 *
 * Zero network/process: counting fake chat + monkeypatched toolCalling.executeTool,
 * same pattern as tests/toolUseLoop.coreContracts.test.js. The mirror is driven
 * into the compaction band (0.7×36k window = 25200 est. tokens; capacityFlow
 * High acts only at ≥28800, seamManager L1 at 48000 — both dormant here) with
 * ~2k-token followups per round, then asserts the placeholder landed in OLD
 * entries and the newest followup stayed intact.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const toolCalling = require('../src/services/toolCalling');
const toolUseLoop = require('../src/services/toolUseLoop');
const mc = require('../src/services/contextMicrocompact');

describe('toolUseLoop 微压缩采纳（T-039 loop 接线）', () => {
  const _saved = {};

  before(() => {
    for (const k of [
      'KHY_TASK_CAPABILITY_GATE',
      'KHY_EXEC_APPROVAL',
      'KHY_TOOL_LOOP_RECOVERY_DELAY_MS',
      'KHY_TOOL_CIRCUIT_BREAKER_THRESHOLD',
      'KHY_COMPACT_AUDIT',
      'KHY_COMPACT_NOTICE',
      'KHY_MICROCOMPACT_MIN_SAVINGS',
    ]) {
      _saved[k] = process.env[k];
    }
    process.env.KHY_TASK_CAPABILITY_GATE = 'false';
    process.env.KHY_EXEC_APPROVAL = 'off';
    process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS = '1';
    process.env.KHY_TOOL_CIRCUIT_BREAKER_THRESHOLD = '500';
    process.env.KHY_COMPACT_AUDIT = '0';
    process.env.KHY_COMPACT_NOTICE = '0';
  });

  after(() => {
    for (const [k, v] of Object.entries(_saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('微压缩达标 → 等长结果被采纳（占位符落进旧轮次），镜像随 loopResult 流出且新轮次不被清', async () => {
    let n = 0;
    const chat = async (_msg, _chatOpts = {}) => {
      n += 1;
      return {
        reply: `Round ${n}: reading the workspace layout.`,
        toolUseBlocks: [{ type: 'tool_use', id: `mc${n}`, name: 'glob', input: { pattern: `w${n}/**` } }],
        stopReason: 'tool_use',
        provider: 'mock',
        model: 'weak-mini',
      };
    };

    // Probe-calibrated scenario (works/data/khy/feedback/T-039-loop-wiring/):
    // 8KB 'x' output keeps the followup at ~8.3K chars (~2.6k est. tokens/round),
    // so the mirror crosses the loop's compaction trigger (0.7×36k = 25200) at
    // iteration ~11 — past keep=5 groups, so old rounds clear. The tool name
    // must NOT be a search tool (websearch retries inflate the followup ~3.6×,
    // pushing the post-tool capacity checkpoint past 0.9 → VerifyReplan wipes
    // the mirror before the assertion). Cap 15 ends the run ~4 rounds after
    // adoption, BEFORE the post-adoption growth re-crosses 0.8×window (High
    // prune) / 0.9×window (VerifyReplan) at iteration ~17+.
    const BIG_OUTPUT = 'x'.repeat(8192);
    toolCalling.executeTool = async () => ({ success: true, output: BIG_OUTPUT });

    const result = await toolUseLoop.runToolUseLoop('遍历仓库结构并汇总', {
      chat,
      maxIterations: 15,
      chatOpts: { contextWindowTokens: 36000 },
    });

    assert.ok(result && Array.isArray(result.conversationMessages), 'loop returns the conversation mirror');
    const PLACEHOLDER = mc.MICROCOMPACT_PLACEHOLDER;

    const placeholderIdx = result.conversationMessages.findIndex(
      (m) => typeof m.content === 'string' && m.content.includes(PLACEHOLDER)
    );
    assert.ok(placeholderIdx >= 0, 'an old entry carries the microcompact placeholder (equal-length result was adopted)');

    const lastUser = [...result.conversationMessages].reverse().find((m) => m.role === 'user');
    assert.ok(lastUser, 'mirror has a trailing user entry');
    assert.equal(
      typeof lastUser.content === 'string' && lastUser.content.includes(PLACEHOLDER),
      false,
      'the newest round is inside the keep window — its results must stay intact'
    );
    assert.ok(placeholderIdx < result.conversationMessages.length - 2, 'cleared entries sit in the old half of the mirror');
  });
});
