'use strict';

/**
 * 同目录测试（entry-buffer 晋级判据：新代码须有同名同目录测试）。
 * 与 tests/tui/terminalStructure.test.js 同一组契约；此处保证 src/ 单元自洽。
 */

const { describeTool } = require('./terminalStructure');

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
});
