'use strict';

/**
 * malformedToolArgs.test.js — 畸形工具参数诊断面的单元回归。
 *
 * 背景（2026-12-08）：弱模型把超长工具参数流到一半截断，旧路径静默吞成
 * `input: {}` 照常下发 tool_use → 客户端只回一句不透明的 "Invalid tool
 * parameters" → 模型看不到原因于是原样重发同一调用（工作流启动死循环）。
 * 修复：解析彻底失败 → 不下发残缺 tool_use，改发可纠正的诊断文本。
 */

const {
  diagnoseMalformedToolArgs,
  isMalformedToolArgsDiagnosisEnabled,
  isUnrecoverableMalformedArgs,
} = require('../../../src/services/gateway/adapters/_malformedToolArgs');
const { openAIToolCallsToAnthropic } = require('../../../src/services/gateway/adapters/_toolSchemaConverter');

describe('_malformedToolArgs 共享叶子', () => {
  test('默认开（未设置时）', () => {
    const previous = process.env.KHY_TOOL_ARGS_DIAGNOSIS;
    delete process.env.KHY_TOOL_ARGS_DIAGNOSIS;
    try {
      expect(isMalformedToolArgsDiagnosisEnabled()).toBe(true);
    } finally {
      if (previous !== undefined) process.env.KHY_TOOL_ARGS_DIAGNOSIS = previous;
    }
  });

  test('关断词 0/off/false/no 均生效', () => {
    for (const value of ['0', 'false', 'off', 'no', 'OFF']) {
      expect(isMalformedToolArgsDiagnosisEnabled({ KHY_TOOL_ARGS_DIAGNOSIS: value })).toBe(false);
    }
    expect(isMalformedToolArgsDiagnosisEnabled({ KHY_TOOL_ARGS_DIAGNOSIS: '1' })).toBe(true);
    expect(isMalformedToolArgsDiagnosisEnabled({})).toBe(true);
  });

  test('诊断文本含工具名、原因长度与修正方法（规则 2.2 模板）', () => {
    const text = diagnoseMalformedToolArgs('my_tool', '{"a":', new Error('Unexpected end of JSON input'));
    expect(text).toContain('my_tool');
    expect(text).toContain('不是合法 JSON');
    expect(text).toContain('Unexpected end of JSON input');
    expect(text).toContain('原始长度 5 字符');
    expect(text).toContain('拆小');
    expect(text).toContain('不要原样重发');
  });

  test('isUnrecoverableMalformedArgs：parse 成功不算畸形，parse 失败 + 空兜底算', () => {
    expect(isUnrecoverableMalformedArgs({}, null)).toBe(false);
    expect(isUnrecoverableMalformedArgs({ a: 1 }, null)).toBe(false);
    expect(isUnrecoverableMalformedArgs({}, new Error('x'))).toBe(true);
    expect(isUnrecoverableMalformedArgs(null, new Error('x'))).toBe(true);
    // parse 失败但修复出非空部分对象 → 不在辖内（保持既有 repair 行为）
    expect(isUnrecoverableMalformedArgs({ script: 'very long' }, new Error('x'))).toBe(false);
  });
});

describe('openAIToolCallsToAnthropic — 非流式畸形参数', () => {
  const choiceWith = (rawArguments) => ({
    message: {
      tool_calls: [{ id: 'call_9', function: { name: 'mcp__khy__audit_workflow', arguments: rawArguments } }],
    },
  });

  test('不可修复的截断参数 → 文本块 + 无残缺 tool_use', () => {
    const blocks = openAIToolCallsToAnthropic(choiceWith('{"script":'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].text).toContain('不是合法 JSON');
    expect(blocks[0].text).toContain('不要原样重发');
  });

  test('诊断关 → 逐字节回退旧行为（tool_use + input {}）', () => {
    const previous = process.env.KHY_TOOL_ARGS_DIAGNOSIS;
    process.env.KHY_TOOL_ARGS_DIAGNOSIS = 'off';
    try {
      const blocks = openAIToolCallsToAnthropic(choiceWith('{"script":'));
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toMatchObject({ type: 'tool_use', id: 'call_9', name: 'mcp__khy__audit_workflow', input: {} });
    } finally {
      if (previous === undefined) delete process.env.KHY_TOOL_ARGS_DIAGNOSIS;
      else process.env.KHY_TOOL_ARGS_DIAGNOSIS = previous;
    }
  });

  test('合法参数 → tool_use 原样，无诊断噪音', () => {
    const blocks = openAIToolCallsToAnthropic(choiceWith('{"script": "short"}'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: 'tool_use', id: 'call_9', input: { script: 'short' } });
  });

  test('对象形态参数（上游已解析）→ tool_use 原样', () => {
    const blocks = openAIToolCallsToAnthropic(choiceWith({ script: 'short' }));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].input).toEqual({ script: 'short' });
  });
});
