'use strict';

/**
 * 错误路径 salvage 的紧凑形态（P1）。
 *
 * 现场（2026-12-05 桌面端）：汇总轮因通道冷却没发出去，错误路径把 WebFetch 整页
 * markdown（4KB）连同搜索列表贴成了最终答复，用户看到 6KB 的「回答」。
 * 工具结果在上方工具卡片里已经完整展示过，错误路径只该回摘要 / 有限预览。
 *
 * 契约：
 *   - 不传 opts → 旧行为逐字节不变（仍带 `——以下为工具返回的原始内容——`）；
 *   - `{ includeRaw: false }` → 只回确定性摘要，不含原文段；
 *   - 摘要不可用 + `rawPreviewChars` → 只回一段有限预览并指向上方卡片。
 */

const test = require('node:test');
const assert = require('node:assert');

const { _salvageToolResults } = require('../../src/services/tool/loop/salvage');

const RAW_MARKER = '——以下为工具返回的原始内容——';

function makeLog() {
  return [
    {
      tool: 'webSearch',
      result: {
        success: true,
        results: [
          { title: 'LiteLLM 完全指南', url: 'https://example.test/a', snippet: 'A'.repeat(800) },
          { title: '网关横评', url: 'https://example.test/b', snippet: 'B'.repeat(800) },
        ],
      },
    },
    {
      tool: 'webFetch',
      result: { success: true, output: `## Page Structure\n${'- 条目\n'.repeat(200)}` },
    },
  ];
}

test('default opts keep the legacy raw dump (byte-compatible)', () => {
  const out = _salvageToolResults(makeLog(), '对比一下');
  assert.ok(out);
  assert.ok(out.includes(RAW_MARKER), 'legacy shape must be preserved when opts are absent');
});

test('includeRaw:false drops the raw section and shrinks the reply', () => {
  const legacy = _salvageToolResults(makeLog(), '对比一下');
  const compact = _salvageToolResults(makeLog(), '对比一下', { includeRaw: false });
  assert.ok(compact);
  assert.ok(!compact.includes(RAW_MARKER), 'raw section must not be inlined on the error path');
  assert.ok(compact.length < legacy.length, 'compact form must be strictly shorter');
  assert.ok(compact.includes('LiteLLM') || compact.includes('webSearch'), 'summary must survive');
});

test('no summary available → bounded preview that points at the tool cards', () => {
  const prev = process.env.KHY_TOOL_DATA_SUMMARY;
  process.env.KHY_TOOL_DATA_SUMMARY = '0';
  try {
    const out = _salvageToolResults(makeLog(), '对比一下', {
      includeRaw: false,
      rawPreviewChars: 80,
    });
    assert.ok(out);
    assert.ok(!out.includes(RAW_MARKER));
    assert.ok(out.includes('完整内容见上方工具卡片'), 'must tell the user where the full data is');
    assert.ok(out.length < 400, `preview must stay bounded, got ${out.length}`);
  } finally {
    if (prev === undefined) {
      delete process.env.KHY_TOOL_DATA_SUMMARY;
    } else {
      process.env.KHY_TOOL_DATA_SUMMARY = prev;
    }
  }
});
