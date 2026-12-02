'use strict';

/**
 * toolUseLoopHelpers.coverage.heuristics.test.js
 *
 * Jest 覆盖套件（第二组）：src/services/tool/toolUseLoopHelpers.js
 * 覆盖首组（toolUseLoopHelpers.coverage.test.js）未触及的分类启发式 /
 * 恢复链路 / 脚手架 / patch / nudge / write-diff / 计划解析。
 *
 * 约定：
 *   - jest（describe/it/expect），不用 node:test；
 *   - 零网络 / 零真实进程 / 零真实时钟：恢复链路的 toolCalling 一律注入假实现；
 *   - 真实文件系统只写 os.tmpdir() 下的临时目录；
 *   - 断言落在真实行为上（具体返回值 / 写盘内容）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../../../src/services/tool/toolUseLoopHelpers');
// core 加载即完成 setToolUseLoopHelpersDeps 注入（真实绑定）
const core = require('../../../src/services/tool/toolUseLoopCore');

const _realDeps = {
  _APP_TARGET_PROBE_BINS: require('../../../src/services/tool/loop/toolSets')._APP_TARGET_PROBE_BINS,
  _SEARCH_TERM_STOPWORDS: require('../../../src/services/tool/loop/toolSets')._SEARCH_TERM_STOPWORDS,
  _parsePositiveInt: require('../../../src/services/tool/loop/iterations')._parsePositiveInt,
  _resolveAutoWebSearchMode: core._resolveAutoWebSearchMode,
  _extractToolOutput: require('../../../src/services/tool/loop/toolOutput')._extractToolOutput,
  _getActiveModelContextWindow: require('../../../src/services/tool/loop/toolOutput')
    ._getActiveModelContextWindow,
};

function reset() {
  H.setToolUseLoopHelpersDeps(_realDeps);
}

describe('toolUseLoopHelpers - text stripping', () => {
  afterEach(reset);

  test('_stripToolCalls: empty input -> empty string', () => {
    expect(H._stripToolCalls('')).toBe('');
    expect(H._stripToolCalls(undefined)).toBe('');
  });

  test('_stripToolCalls: bare ToolName(args) line dropped, prose kept', () => {
    const out = H._stripToolCalls('read("a.js")\nkeep this');
    expect(out).not.toContain('read(');
    expect(out).toContain('keep this');
  });

  test('_stripToolCalls: known bare name matched, unknown fn kept', () => {
    expect(H._stripToolCalls('> grep("x")')).toBe('');
    expect(H._stripToolCalls('unknownFn("x")')).toContain('unknownFn');
  });

  test('shell tool -> line/char summary keeps command prefix', () => {
    const log = [
      {
        iteration: 1,
        tool: 'bash',
        params: { command: 'ls -la /very/long/path' },
        result: { output: 'a\nb\nc' + 'z'.repeat(4000) },
      },
    ];
    H._pruneOldToolOutputs(log, 100);
    expect(log[0].result.output).toContain("[shell] 'ls -la /very/long/path'");
    expect(log[0].result.output).toContain('lines, 4003 chars');
    expect(log[0]._pruned).toBe(true);
  });

  test('read tool -> file path summary', () => {
    const log = [
      { iteration: 1, tool: 'read', params: { filePath: 'src/a.js' }, result: { content: 'y'.repeat(4000) } },
    ];
    H._pruneOldToolOutputs(log, 100);
    expect(log[0].result.content).toBe('[read] src/a.js (4000 chars)');
  });

  test('grep tool -> match count summary', () => {
    const log = [{ iteration: 1, tool: 'rg', result: { output: 'm1\nm2\n\nm3' + 'q'.repeat(4000) } }];
    H._pruneOldToolOutputs(log, 100);
    expect(log[0].result.output).toMatch(/^\[grep\] 3 matches, 400\d chars$/);
  });

  test('other tool -> tool-name summary; result/text replaced too', () => {
    const log = [
      { iteration: 1, tool: 'weird_tool', result: { result: 'r'.repeat(4000), text: 't'.repeat(4000) } },
    ];
    H._pruneOldToolOutputs(log, 100);
    expect(log[0].result.result).toBe('[weird_tool] (4000 chars)');
    expect(log[0].result.text).toBe('[weird_tool] (4000 chars)');
  });

  test('already _pruned entry not reprocessed', () => {
    const log = [{ iteration: 1, tool: 'read', result: { output: 'z'.repeat(4000) }, _pruned: true }];
    H._pruneOldToolOutputs(log, 100);
    expect(log[0].result.output).toHaveLength(4000);
  });
});

describe('toolUseLoopHelpers - _buildDeliverySummary', () => {
  test('empty log -> empty string', () => {
    expect(H._buildDeliverySummary([])).toBe('');
    expect(H._buildDeliverySummary(null)).toBe('');
  });

  test('noise entries filtered from display but counted in stats', () => {
    const s = H._buildDeliverySummary([
      { tool: 'read', params: { file_path: 'a.js' }, result: { success: true, output: 'x' }, elapsed: 1200 },
      { tool: 'read', result: { success: true, _deduped: true } },
      { tool: 'read', result: { success: false, _loopDetected: true } },
      { tool: 'bash', result: { success: false, error: '[ToolCallGuardrail] nope' } },
    ]);
    expect(s).toContain('4 次调用');
    expect(s).toContain('1 成功');
    expect(s).toContain('1 失败');
    expect(s).toContain('1.2s');
    expect(s).toContain('未修改任何文件');
  });

  test('write new file -> created row with line count from _khyWriteDiff', () => {
    const s = H._buildDeliverySummary([
      {
        tool: 'write',
        params: { file_path: 'out/new.txt' },
        success: true,
        result: { success: true, _khyWriteDiff: { beforeContent: '', afterContent: 'a\nb\nc' } },
      },
    ]);
    expect(s).toContain('**改动文件 (1)**');
    expect(s).toContain('| `new.txt` | 新建 | 3 行 |');
    expect(s).toContain('**统计**');
  });

  test('write over existing file -> write row, zero lines without diff', () => {
    const s = H._buildDeliverySummary([
      { tool: 'writeFile', params: { path: 'a.txt' }, success: true, result: { success: true } },
    ]);
    expect(s).toContain('| `a.txt` | 写入 |  |');
  });

  test('failed write -> row marked with cross', () => {
    const s = H._buildDeliverySummary([
      { tool: 'write', params: { file_path: 'a.txt' }, success: false, result: { success: false } },
    ]);
    expect(s).toContain('| `a.txt` | 写入 |  ✗ |');
  });

  test('scaffoldFiles -> scaffold row', () => {
    const s = H._buildDeliverySummary([
      {
        tool: 'scaffoldFiles',
        params: { root: 'proj', directories: ['a', 'b'], files: [{ path: 'x' }, { path: 'y' }] },
        success: true,
        result: { success: true },
      },
    ]);
    expect(s).toContain('| `proj` | 脚手架 | 2 目录, 2 文件 |');
  });

  test('edit -> added/removed lines; same file aggregated', () => {
    const s = H._buildDeliverySummary([
      {
        tool: 'edit',
        params: { file_path: 'a.js', old_string: 'x', new_string: 'x\ny\nz' },
        success: true,
        result: { success: true },
      },
      {
        tool: 'edit',
        params: { file_path: 'a.js', old_string: 'a\nb\nc', new_string: 'a' },
        success: true,
        result: { success: true },
      },
    ]);
    expect(s).toContain('| `a.js` | 修改 | +2/-2 |');
    expect(s).not.toContain('修改 (2)');
  });

  test('bash read cmds -> readOps, write cmds -> cmdOps', () => {
    const s = H._buildDeliverySummary([
      { tool: 'bash', params: { command: 'ls -la' }, success: true, result: { success: true } },
      {
        tool: 'shell_command',
        params: { command: 'npm install a-very-long-package-name-that-exceeds-sixty-characters' },
        success: true,
        result: { success: true },
      },
      { tool: 'bash', params: { command: 'touch x' }, success: false, result: { success: false } },
    ]);
    expect(s).toContain('**执行命令 (2)**');
    expect(s).toContain('$ npm install a-very-long-package-name-that-exceeds-sixty-chara...');
    expect(s).toContain('$ touch x ✗');
    expect(s).toContain('2 次读取');
  });

  test('read/glob/grep counted as reads; searches truncated at 3', () => {
    const s = H._buildDeliverySummary([
      { tool: 'read', result: { success: true } },
      { tool: 'glob', result: { success: true } },
      { tool: 'grep', result: { success: true } },
      { tool: 'web_search', params: { query: 'q1' }, result: { success: true } },
      { tool: 'webSearch', params: { url: 'u2' }, result: { success: true } },
      { tool: 'webfetch', params: {}, result: { success: true } },
      { tool: 'web_search', params: { query: 'q4' }, result: { success: true } },
    ]);
    expect(s).toContain('3 次读取');
    expect(s).toContain('**搜索 (3)**');
    expect(s).toContain('+1');
  });

  test('more than 10 changed files collapsed to summary row', () => {
    const log = [];
    for (let i = 0; i < 12; i++) {
      log.push({ tool: 'write', params: { file_path: `f${i}.txt` }, success: true, result: { success: true } });
    }
    const s = H._buildDeliverySummary(log);
    expect(s).toContain('| ... | +2 个文件 | |');
    expect(s).toContain('**改动文件 (12)**');
  });

  test('more than 5 commands collapsed', () => {
    const log = [];
    for (let i = 0; i < 7; i++) {
      log.push({ tool: 'bash', params: { command: `echo ${i}` }, success: true, result: { success: true } });
    }
    expect(H._buildDeliverySummary(log)).toContain('... +2 more');
  });

  test('non-numeric elapsed ignored', () => {
    const s = H._buildDeliverySummary([
      { tool: 'write', params: { file_path: 'a' }, elapsed: 'nope', result: { success: true } },
    ]);
    expect(s).not.toMatch(/\ds\n/);
    expect(s).toContain('1 次调用');
  });
});

describe('toolUseLoopHelpers - conclusion / intent heuristics', () => {
  afterEach(reset);

  test('_looksLikeDeliveryConclusion', () => {
    expect(H._looksLikeDeliveryConclusion('任务已完成')).toBe(true);
    expect(H._looksLikeDeliveryConclusion('All done.')).toBe(true);
    expect(H._looksLikeDeliveryConclusion('')).toBe(false);
    expect(H._looksLikeDeliveryConclusion('正在读取文件')).toBe(false);
  });

  test('_looksLikeUnfulfilledIntent', () => {
    expect(H._looksLikeUnfulfilledIntent('')).toBe(false);
    expect(H._looksLikeUnfulfilledIntent('我' + 'x'.repeat(200) + '我用 Read 读取。')).toBe(false);
    expect(H._looksLikeUnfulfilledIntent('我用 Read 工具读取该文件。')).toBe(true);
    expect(H._looksLikeUnfulfilledIntent('文件已经改好了。')).toBe(false);
  });

  test('_looksLikeProgressOnlyReply', () => {
    expect(H._looksLikeProgressOnlyReply('')).toBe(false);
    expect(H._looksLikeProgressOnlyReply('   ')).toBe(false);
    expect(H._looksLikeProgressOnlyReply('x'.repeat(3001))).toBe(false);
    expect(H._looksLikeProgressOnlyReply('让我检查一下这个文件')).toBe(true);
    expect(H._looksLikeProgressOnlyReply('Let me analyze the code')).toBe(true);
    expect(H._looksLikeProgressOnlyReply('let me look at the file')).toBe(false);
    expect(H._looksLikeProgressOnlyReply('1. 先读配置\n2. 再改代码\n```js\ncode\n```')).toBe(true);
    expect(H._looksLikeProgressOnlyReply('文件已经在桌面上了，让我用图像识别功能查看内容')).toBe(true);
    expect(H._looksLikeProgressOnlyReply('补到 5 条，继续往下整理。')).toBe(true);
    expect(H._looksLikeProgressOnlyReply('已经完成全部修改，共 3 个文件。')).toBe(false);
  });

  test('_looksLikeToolOutputEcho', () => {
    expect(H._looksLikeToolOutputEcho('short', [])).toBe(false);
    const long = '桌面上有这些文件：report.pdf notes.txt';
    expect(H._looksLikeToolOutputEcho(long, [{ result: { success: true, output: long } }])).toBe(true);
    expect(H._looksLikeToolOutputEcho(long, [{ result: { success: true, content: long } }])).toBe(true);
    expect(H._looksLikeToolOutputEcho(long, [{ success: false, output: long }])).toBe(false);
    expect(H._looksLikeToolOutputEcho('x'.repeat(30), 'not-array')).toBe(false);
    expect(H._looksLikeToolOutputEcho('x'.repeat(30), [{ result: { success: true, output: 'tiny' } }])).toBe(false);
    expect(
      H._looksLikeToolOutputEcho('x'.repeat(30), [{ result: { success: true, output: { a: 'y'.repeat(30) } } }])
    ).toBe(false);
  });

// __CHUNK3__
