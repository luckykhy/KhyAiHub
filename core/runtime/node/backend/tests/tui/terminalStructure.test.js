'use strict';

/**
 * terminalStructure — 经典 REPL 与 Ink TUI 共用的统一文法。
 * 这里只钉纯数据契约：门控、头行字形、动词/目标、错误肘线。
 */

const { describeTool } = require('../../../../../../terminal/src/cli/terminalStructure');

describe('describeTool 统一头行', () => {
  test('运行中：▸ + 中文动词 + 目标，带 [Enter 展开]', () => {
    const d = describeTool('Read', { file_path: 'src/a.js' }, null, 0);
    expect(d.status).toBe('running');
    expect(d.header).toBe('▸ 读取 src/a.js [Enter 展开]');
    expect(d.elbow).toBe('');
  });

  test('失败：状态 error，原因单独一行（reason），头行不吞掉原因', () => {
    const d = describeTool(
      'Bash',
      { command: 'false' },
      { success: false, error: 'EXIT_1 failed' },
      120
    );
    expect(d.status).toBe('error');
    expect(d.header).toContain('▸ ✗ 执行');
    expect(d.reason).toBe('EXIT_1 failed');
    expect(d.header).not.toContain('EXIT_1 failed');
    expect(d.elbow).toBe('');
  });

  test('成功：头行可携带状态码/结果量与真实耗时，不编造', () => {
    const d = describeTool(
      'Bash',
      { command: 'echo hi' },
      { success: true, output: 'hi\n', exitCode: 0 },
      1234
    );
    expect(d.status).toBe('ok');
    expect(d.header.startsWith('▸ 执行 echo hi')).toBe(true);
    expect(d.header).toContain('0');
    expect(d.header).toContain('1.2s');
    expect(d.header).toContain('[Enter 展开]');
  });
});
